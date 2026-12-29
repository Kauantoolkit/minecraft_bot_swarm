import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import {
  aroundMoat, BaseSite, edgeOver, gateSpots, insideOf, isInMoat, landingOf, moatBank, moatCells, moatColumnsBy, moatLadders, MoatPiece, moatTop, moatTraps,
  roofCells, wallCells, wallColumns, watchPost, YARD_HEIGHT,
} from '../../../domain/value-objects/BasePlan';
import { MOAT_UNFINISHED, ROOF_UNFINISHED, WALL_UNFINISHED } from '../../../ipc/messages';
import { MetaStore } from '../BotMeta';
import { isDangerousToOpen } from './MiningBehavior';
import { goTo, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { fillCell, isFree, isSolid } from './placement';
import { swingAt } from './weapons';

const WALL_BLOCK = 'cobblestone';
/** Monsters do not appear on top of slabs. */
const ROOF_BLOCK = 'cobblestone_slab';
const ROOF_TOLERATED = 2;
const LADDER = 'ladder';
/** How deep to look for holes next to the moat. */
const PIT_DEPTH = 5;
/** What stays down there. Creepers are left alone: they would blow up the edge. */
const PIT_MOBS = new Set(['zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray']);
const CLEARING_MS = 60_000;
const STRIKING_MS = 8_000;
const WATCH_MS = 30_000;
/** Water next to the moat or an odd corner is no reason to never call it finished. */
const TOLERATED = 12;
/** Room each one needs to work around the base. */
const ELBOW_ROOM = 3;
const OTHERS_MS = 1_000;

/** Whether another one is already working there, and closer to it. */
function isSomebodyAt(mfBot: MineflayerBot, column: Vec3): boolean {
  const own = mfBot.entity.position.xzDistanceTo(column);
  return Object.values(mfBot.entities).some(other => {
    if (other.type !== 'player' || other.id === mfBot.entity.id || Math.abs(other.position.y - column.y) > ELBOW_ROOM) return false;
    const distance = other.position.xzDistanceTo(column);
    if (distance > ELBOW_ROOM) return false;
    return Math.abs(distance - own) < 0.5 ? (other.username ?? '') < mfBot.username : distance < own;
  });
}

function isGateway(site: BaseSite, column: Vec3): boolean {
  return gateSpots(site.center).some(spot => spot.equals(column));
}

function isTrapdoor(block: Block | null): boolean { return !!block?.name.endsWith('_trapdoor'); }

/** What keeps the base closed: the moat around it and the wall behind the moat. */
export class FortBehavior {
  /**
   * Digs the moat from the strip where the wall will be, before the wall is there.
   * `start` goes from 0 to 1 and says where on the way around to begin, so
   * several bots spread out. Each one only does what it still finds undone.
   */
  async digMoat(domainBot: Bot, site: BaseSite, start: number): Promise<void> {
    const mfBot = this.require(domainBot);
    const columns = this.wayAround(site, start);
    const undoneIn = (column: Vec3) => this.moatWork(mfBot, site, column).length + (this.lacksFloor(mfBot, column) ? 1 : 0);

    await this.untilDone(mfBot, columns, undoneIn, async column => {
      await this.standInside(mfBot, site, column);
      // First the strip itself, which the bot stands on to reach the far side of the moat
      for (const cell of this.stripWork(mfBot, site, column)) await this.dig(mfBot, cell);
      if (this.lacksFloor(mfBot, column)) await fillCell(mfBot, column.offset(0, -1, 0));
      await goTo(mfBot, new goals.GoalBlock(column.x, column.y, column.z), 10_000);
      for (const cell of this.moatWork(mfBot, site, column)) await this.dig(mfBot, cell);
      if (isGateway(site, column) && this.lacksFloor(mfBot, landingOf(column))) {
        await fillCell(mfBot, landingOf(column).offset(0, -1, 0));
      }
    }, TOLERATED);
    // What is next to water was left alone, and too much of that is no moat
    const left = columns.flatMap(column => moatColumnsBy(site, column).flatMap(moatCells))
      .filter(cell => isSolid(mfBot.blockAt(cell)) && !isTrapdoor(mfBot.blockAt(cell)) && mfBot.blockAt(cell)!.name !== LADDER).length;
    if (left > TOLERATED) throw new Error(`${left} blocks of the moat are held by water`);
    console.log(`[Base] ${domainBot.username}: the moat is dug`);
  }

  /** Raises the wall from inside the yard, and closes the holes of one that was damaged. */
  async raiseWall(domainBot: Bot, site: BaseSite, start: number): Promise<void> {
    const mfBot = this.require(domainBot);
    const columns = this.wayAround(site, start);
    await this.untilDone(mfBot, columns, column => this.wallWork(mfBot, site, column).length, async column => {
      await this.standInside(mfBot, site, column);
      for (const cell of this.wallWork(mfBot, site, column)) {
        await waitForPeace(mfBot);
        if (!mfBot.inventory.items().some(item => item.name === WALL_BLOCK)) throw new Error(WALL_UNFINISHED);
        await this.dig(mfBot, cell); // earth of the hill, a branch
        await fillCell(mfBot, cell, [WALL_BLOCK]);
      }
    }, 0);
    console.log(`[Base] ${domainBot.username}: the wall is closed`);
  }

  missingInRoof(domainBot: Bot, site: BaseSite): number {
    const mfBot = this.require(domainBot);
    return roofCells(site.center).filter(cell => !isSolid(mfBot.blockAt(cell))).length;
  }

  /** Lays the roof from below, for as long as the bot has slabs. */
  async raiseRoof(domainBot: Bot, site: BaseSite): Promise<void> {
    const mfBot = this.require(domainBot);
    const before = this.missingInRoof(domainBot, site);
    for (const cell of roofCells(site.center)) {
      if (isSolid(mfBot.blockAt(cell))) continue;
      if (!mfBot.inventory.items().some(item => item.name === ROOF_BLOCK)) break;
      throwIfCancelled(mfBot);
      const { x, y, z } = insideOf(site, cell);
      await goTo(mfBot, new goals.GoalNear(x, y, z, 2), 10_000);
      await waitForPeace(mfBot);
      await fillCell(mfBot, cell, [ROOF_BLOCK]);
    }
    const missing = this.missingInRoof(domainBot, site);
    if (missing > ROOF_TOLERATED) throw new Error(missing < before ? ROOF_UNFINISHED : `${missing} slabs of the roof cannot be laid`);
    console.log(`[Base] ${domainBot.username}: the roof is closed`);
  }

  /** A turn at the gate, looking out: whoever comes for the guard finds the moat first. */
  async keepWatch(domainBot: Bot, site: BaseSite): Promise<void> {
    const mfBot = this.require(domainBot);
    const post = watchPost(site.center);
    if (!await goTo(mfBot, new goals.GoalBlock(post.x, post.y, post.z), 90_000)) throw new Error('Could not get to the gate');
    const endsAt = Date.now() + WATCH_MS;
    while (Date.now() < endsAt) {
      await waitForPeace(mfBot);
      if (mfBot.entity.position.floored().distanceTo(post) > 1) return; // had to run from something
      await mfBot.lookAt(post.offset(10, 1, 0.5)).catch(() => {});
      await sleep(1_000);
    }
  }

  /** How many ladders and trapdoors the moat still takes. */
  missingInMoat(domainBot: Bot, site: BaseSite): { ladders: number; traps: number } {
    const mfBot = this.require(domainBot);
    const count = (pieces: MoatPiece[], itemName: string) => (
      pieces.filter(piece => this.isMissing(mfBot, piece, itemName)).length);
    return { ladders: count(moatLadders(site.center), LADDER), traps: count(moatTraps(site.center), 'trapdoor') };
  }

  /**
   * Fits out the moat from outside, with what the bot has: kills what it caught
   * and closes the holes somebody dug in the bank, hangs the ladders to get out
   * and only then the open trapdoors that make monsters fall in.
   */
  async fitOutMoat(domainBot: Bot, site: BaseSite, trapdoor: string): Promise<void> {
    const mfBot = this.require(domainBot);
    await this.clearMoat(mfBot, site);
    const owns = (itemName: string) => mfBot.inventory.items().some(item => item.name === itemName);
    for (const hole of [...moatBank(site.center).filter(cell => !isSolid(mfBot.blockAt(cell))), ...this.pitsAround(mfBot, site)]) {
      await this.standOutside(mfBot, new Vec3(hole.x, site.center.y, hole.z));
      await fillCell(mfBot, hole);
    }
    let hung = 0;
    const hangAll = async (pieces: MoatPiece[], itemName: string): Promise<void> => {
      for (const piece of pieces) {
        if (!this.isMissing(mfBot, piece, itemName)) continue;
        if (!owns(itemName)) return;
        await this.standOutside(mfBot, piece.stand);
        if (await this.hang(mfBot, piece, itemName)) hung++;
      }
    };
    // Earth left at the top of a ladder keeps it from being hung, and whoever climbs it from getting out
    for (const { stand } of moatLadders(site.center)) {
      const inTheWay = [stand.offset(0, 1, 0), stand].filter(cell => isSolid(mfBot.blockAt(cell)));
      if (inTheWay.length > 0) await this.standOutside(mfBot, stand);
      for (const cell of inTheWay) await this.dig(mfBot, cell);
    }
    await hangAll(moatLadders(site.center), LADDER);
    for (const cell of moatTop(site.center).flatMap(top => [top, top.offset(0, -1, 0), top.offset(0, -2, 0)])) {
      if (!this.isInTheMoatsWay(mfBot, cell)) continue;
      const edge = edgeOver(site, cell);
      await this.standOutside(mfBot, new Vec3(edge.x, site.center.y, edge.z));
      await this.dig(mfBot, cell);
    }
    // A trap nobody can leave catches bots too
    const { ladders } = this.missingInMoat(domainBot, site);
    if (ladders === 0) await hangAll(moatTraps(site.center), trapdoor);
    await this.takeExtraTraps(mfBot, site);
    const { traps } = this.missingInMoat(domainBot, site);
    if (ladders > 0 || traps > 0) {
      throw new Error(hung > 0 ? MOAT_UNFINISHED : `${ladders} ladders and ${traps} trapdoors cannot be hung`);
    }
    console.log(`[Base] ${domainBot.username}: the moat has its trapdoors and ladders`);
  }

  /** What to fill, from the bottom up, in the holes left close to the moat. A slope is not a hole: it is open to some side. */
  private pitsAround(mfBot: MineflayerBot, site: BaseSite): Vec3[] {
    const isOpen = (cell: Vec3) => !isSolid(mfBot.blockAt(cell));
    const isShut = (cell: Vec3) => [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([x, z]) => !isOpen(cell.offset(x, 0, z)));
    return aroundMoat(site.center).flatMap(column => {
      const cells: Vec3[] = [];
      for (let depth = PIT_DEPTH; depth > 0; depth--) {
        const cell = column.offset(0, -depth, 0);
        if (isOpen(cell) && isShut(cell)) cells.push(cell);
      }
      return cells.length >= 2 ? cells : []; // out of one block they climb by themselves
    });
  }

  /** Trapdoors that are not in the plan, like the ones from when it had more of them. */
  private async takeExtraTraps(mfBot: MineflayerBot, site: BaseSite): Promise<void> {
    const planned = new Set(moatTraps(site.center).map(({ cell }) => cell.toString()));
    for (const cell of moatTop(site.center)) {
      if (planned.has(cell.toString()) || !isTrapdoor(mfBot.blockAt(cell))) continue;
      const edge = edgeOver(site, cell);
      await this.standOutside(mfBot, new Vec3(edge.x, site.center.y, edge.z));
      await mfBot.dig(mfBot.blockAt(cell)!, true).catch(() => {});
    }
  }

  /**
   * Kills what is down in the moat from the edge, where it cannot hit back.
   * Zombies pick up what falls there, and the ones with a helmet outlive the morning.
   */
  private async clearMoat(mfBot: MineflayerBot, site: BaseSite): Promise<void> {
    const isCaught = (e: Entity) => PIT_MOBS.has(e.name ?? '') && e.isValid !== false && isInMoat(site, e.position.floored());
    const deadline = Date.now() + CLEARING_MS;
    while (Date.now() < deadline) {
      const own = mfBot.entity.position;
      const mob = Object.values(mfBot.entities).filter(isCaught)
        .sort((a, b) => a.position.distanceTo(own) - b.position.distanceTo(own))[0];
      if (!mob) return;
      const { x, y, z } = edgeOver(site, mob.position.floored());
      if (!await goTo(mfBot, new goals.GoalBlock(x, y, z), 8_000)) return;
      const giveUpAt = Date.now() + STRIKING_MS;
      while (isCaught(mob) && Date.now() < giveUpAt) {
        throwIfCancelled(mfBot);
        swingAt(mfBot, mob);
        await sleep(100);
      }
    }
  }

  private isMissing(mfBot: MineflayerBot, { cell }: MoatPiece, itemName: string): boolean {
    const block = mfBot.blockAt(cell);
    if (itemName === LADDER) return block?.name !== LADDER;
    return isFree(block) || (isTrapdoor(block) && String(block!.getProperties().open) !== 'true');
  }

  private async standOutside(mfBot: MineflayerBot, { x, y, z }: Vec3): Promise<void> {
    throwIfCancelled(mfBot);
    // Where the hill goes on, the ground out there is higher
    if (!await goTo(mfBot, new goals.GoalNear(x, y, z, 1), 15_000)) await goTo(mfBot, new goals.GoalNearXZ(x, z, 1), 15_000);
    await waitForPeace(mfBot);
  }

  private async hang(mfBot: MineflayerBot, piece: MoatPiece, itemName: string): Promise<boolean> {
    if (!isSolid(mfBot.blockAt(piece.support))) await fillCell(mfBot, piece.support);
    const inTheWay = mfBot.blockAt(piece.cell);
    if (itemName === LADDER && isTrapdoor(inTheWay)) await mfBot.dig(inTheWay!, true).catch(() => {});
    const support = mfBot.blockAt(piece.support);
    const item = mfBot.inventory.items().find(i => i.name === itemName);
    if (!item || !isSolid(support)) return false;
    if (isFree(mfBot.blockAt(piece.cell))) {
      await mfBot.equip(item, 'hand');
      const { _placeBlockWithOptions } = mfBot as unknown as {
        _placeBlockWithOptions(reference: unknown, face: Vec3, options: object): Promise<void>;
      };
      // Trapdoors go on the upper half, level with the ground
      await _placeBlockWithOptions(support, piece.face, { swingArm: 'right', half: 'top' }).catch(() => {});
    }
    const placed = mfBot.blockAt(piece.cell);
    if (isTrapdoor(placed) && this.isMissing(mfBot, piece, itemName)) {
      await mfBot.activateBlock(placed!).catch(() => {});
      await sleep(250);
    }
    return !this.isMissing(mfBot, piece, itemName);
  }

  private wayAround(site: BaseSite, start: number): Vec3[] {
    const columns = wallColumns(site.center);
    const first = Math.floor(start * columns.length) % columns.length;
    return [...columns.slice(first), ...columns.slice(0, first)];
  }

  /** Goes around as many times as it helps. Fails when more than `tolerated` blocks are left. */
  private async untilDone(
    mfBot: MineflayerBot, columns: Vec3[], undoneIn: (column: Vec3) => number, work: (column: Vec3) => Promise<void>, tolerated: number,
  ): Promise<void> {
    let previous = Infinity;
    for (;;) {
      let leftToOthers = 0;
      for (const column of columns) {
        if (undoneIn(column) === 0) continue;
        if (isSomebodyAt(mfBot, column)) leftToOthers++; else await work(column);
      }
      const undone = columns.reduce((sum, column) => sum + undoneIn(column), 0);
      if (undone === 0) return;
      if (leftToOthers > 0) {
        await sleep(OTHERS_MS);
        throwIfCancelled(mfBot);
      } else if (undone >= previous) {
        if (undone <= tolerated) return;
        throw new Error(`${undone} blocks around the base cannot be reached`);
      }
      previous = undone;
    }
  }

  private lacksFloor(mfBot: MineflayerBot, column: Vec3): boolean {
    return !isSolid(mfBot.blockAt(column.offset(0, -1, 0)));
  }

  /** What the hill or a tree has where the wall goes. */
  private stripWork(mfBot: MineflayerBot, site: BaseSite, column: Vec3): Vec3[] {
    const lowest = isGateway(site, column) ? 1 : 0; // the gate itself stays
    const cells: Vec3[] = [];
    for (let height = YARD_HEIGHT - 1; height >= lowest; height--) cells.push(column.offset(0, height, 0));
    const isInPlace = (name: string) => name === ROOF_BLOCK || (name === WALL_BLOCK && lowest === 0);
    return cells.filter(cell => isSolid(mfBot.blockAt(cell)) && !isInPlace(mfBot.blockAt(cell)!.name));
  }

  private moatWork(mfBot: MineflayerBot, site: BaseSite, column: Vec3): Vec3[] {
    const landing = landingOf(column);
    const headroom = isGateway(site, column) ? [2, 1, 0].map(height => landing.offset(0, height, 0)) : [];
    return [...headroom, ...moatColumnsBy(site, column).flatMap(moatCells)]
      .filter(cell => this.isInTheMoatsWay(mfBot, cell));
  }

  /** Earth or something left there, and not the ladders and trapdoors that belong in it. */
  private isInTheMoatsWay(mfBot: MineflayerBot, cell: Vec3): boolean {
    const block = mfBot.blockAt(cell);
    return isSolid(block) && !isTrapdoor(block) && block?.name !== LADDER && !isDangerousToOpen(mfBot, cell);
  }

  private wallWork(mfBot: MineflayerBot, site: BaseSite, column: Vec3): Vec3[] {
    return wallCells(site, column).filter(cell => {
      const block = mfBot.blockAt(cell);
      const isFoundation = cell.y < site.center.y;
      return isFoundation ? !isSolid(block) : block?.name !== WALL_BLOCK;
    });
  }

  private async standInside(mfBot: MineflayerBot, site: BaseSite, column: Vec3): Promise<void> {
    throwIfCancelled(mfBot);
    const { x, y, z } = insideOf(site, column);
    if (await goTo(mfBot, new goals.GoalBlock(x, y, z), 20_000)) return;
    await goTo(mfBot, new goals.GoalNear(x, y, z, 1), 10_000);
  }

  private async dig(mfBot: MineflayerBot, cell: Vec3): Promise<void> {
    await waitForPeace(mfBot);
    const block = mfBot.blockAt(cell);
    if (!block || !isSolid(block) || !mfBot.canDigBlock(block)) return;
    const tool = mfBot.pathfinder.bestHarvestTool(block);
    if (tool) await mfBot.equip(tool, 'hand');
    await mfBot.dig(block, true).catch(() => {});
  }

  private require(domainBot: Bot): MineflayerBot {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    return mfBot;
  }
}
