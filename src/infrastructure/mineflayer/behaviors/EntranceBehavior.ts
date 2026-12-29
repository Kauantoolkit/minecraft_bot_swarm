import type { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import type { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { BaseSite, entranceFloor, entranceRoom, gateSpots, GROUNDS_RADIUS, isInsideWall, landingOf } from '../../../domain/value-objects/BasePlan';
import { MetaStore } from '../BotMeta';
import { isBuiltGround, siteNear } from '../sites';
import { collectDrops } from './drops';
import { isGate } from './gates';
import { isHunted } from './hunters';
import { digInPeace, goTo, throwIfCancelled } from './navigation';
import { fillCell, isSolid } from './placement';

const RANGE = 40;
const RETRY_MS = 30_000;
/** Not with a creeper on the way: another explosion is what it would get. */
const CLEARANCE = 16;
const EARTH = ['dirt', 'cobblestone'];
/** Earth is dug this far from the moat, where a hole is in nobody's way. */
const EARTH_FROM = GROUNDS_RADIUS + 8;

/**
 * Keeps the only way into the base open. A creeper takes the ground bots land
 * on, and one block over the gate is enough for nobody to get in. Whoever
 * comes by puts it right before anything else, from either side.
 */
export class EntranceBehavior {
  private readonly nextTryAt = new WeakMap<MineflayerBot, number>();

  async mend(domainBot: Bot): Promise<void> {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity || Date.now() < (this.nextTryAt.get(mfBot) ?? 0)) return;
    const site = siteNear(mfBot.entity.position, RANGE);
    if (!site || !isInUse(mfBot, site) || !isBroken(mfBot, site)) return;
    if (isHunted(mfBot, CLEARANCE) || isSomebodyCloser(mfBot, site)) return;
    this.nextTryAt.set(mfBot, Date.now() + RETRY_MS);

    const isInside = isInsideWall(site.center, mfBot.entity.position);
    const holes = () => entranceFloor(site.center).filter(cell => !isSolid(mfBot.blockAt(cell)));
    if (!isInside) await this.fetchEarth(mfBot, holes().length);
    const stand = (at: Vec3, range: number) => goTo(mfBot, new goals.GoalNear(at.x, at.y, at.z, range), 20_000);
    const [gate] = gateSpots(site.center);
    // The ground first: from out there the gate is too far to reach, and it is on this ground that one stands to clear it
    if (!await stand(isInside ? gate.offset(-1, 0, 0) : landingOf(gate).offset(2, 0, 0), 1)) return;
    const fill = async (): Promise<void> => {
      for (const cell of holes()) {
        throwIfCancelled(mfBot);
        await fillCell(mfBot, cell, EARTH);
      }
    };
    await fill();
    if (!isInside && !await stand(landingOf(gate), 0)) return;
    await fill(); // what was out of reach from further back
    for (const cell of blockers(mfBot, site)) {
      const block = mfBot.blockAt(cell);
      if (block && mfBot.canDigBlock(block)) await digInPeace(mfBot, block);
    }
    console.log(`[Base] ${domainBot.username}: the entrance ${isBroken(mfBot, site) ? 'still needs work' : 'is mended'}`);
  }

  private async fetchEarth(mfBot: MineflayerBot, needed: number): Promise<void> {
    const carried = () => mfBot.inventory.items().reduce((sum, item) => sum + (EARTH.includes(item.name) ? item.count : 0), 0);
    const center = siteNear(mfBot.entity.position, RANGE)!.center;
    const isEarth = (name: string) => name === 'dirt' || name === 'grass_block';
    const isUncovered = (above: Block | null) => above?.boundingBox === 'empty' || above?.name === 'snow';
    const isUsable = ({ position: at }: Block) => at.xzDistanceTo(center) > EARTH_FROM && !isBuiltGround(at)
      && isUncovered(mfBot.blockAt(at.offset(0, 1, 0)));
    const spots = mfBot.findBlocks({ matching: block => isEarth(block.name), useExtraInfo: isUsable as never, maxDistance: 32, count: 64 });
    for (const at of spots) {
      if (carried() >= needed) return;
      if (!await goTo(mfBot, new goals.GoalNear(at.x, at.y + 1, at.z, 2), 10_000)) continue;
      const block = mfBot.blockAt(at);
      if (!block || !isEarth(block.name) || !mfBot.canDigBlock(block)) continue;
      await digInPeace(mfBot, block);
      await collectDrops(mfBot, at, 4, 2_000);
    }
  }
}

/** With the wall up and the moat dug, there is no other way in. */
function isInUse(mfBot: MineflayerBot, { center }: BaseSite): boolean {
  const [gate] = gateSpots(center);
  const inMoat = mfBot.blockAt(gate.offset(1, -2, 0));
  return mfBot.blockAt(gate.offset(0, 0, -1))?.name === 'cobblestone' && !!inMoat && !isSolid(inMoat);
}

function blockers(mfBot: MineflayerBot, { center }: BaseSite): Vec3[] {
  return entranceRoom(center).filter(cell => {
    const block = mfBot.blockAt(cell);
    return isSolid(block) && !isGate(block);
  });
}

function isBroken(mfBot: MineflayerBot, site: BaseSite): boolean {
  const { y } = site.center;
  const lacksFloor = entranceFloor(site.center).some(cell => cell.y === y - 1 && !isSolid(mfBot.blockAt(cell)));
  return lacksFloor || blockers(mfBot, site).length > 0;
}

function isSomebodyCloser(mfBot: MineflayerBot, { center }: BaseSite): boolean {
  const [gate] = gateSpots(center);
  const own = mfBot.entity.position.distanceTo(gate);
  const nameOf = (username = '') => username.replace(/\d+$/, ''); // the bots of the colony only differ in the number
  return Object.values(mfBot.entities).some(other => other.type === 'player' && other.id !== mfBot.entity.id
    && nameOf(other.username) === nameOf(mfBot.username) && other.position.distanceTo(gate) < own);
}
