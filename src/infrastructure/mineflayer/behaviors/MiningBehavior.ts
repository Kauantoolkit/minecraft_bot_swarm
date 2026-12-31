import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { BotState } from '../../../domain/value-objects/BotState';
import { createMovements } from '../physics/PhysicsPatch';
import { isInventoryFull } from './StorageBehavior';
import { collectDrops } from './drops';
import { digInPeace, goTo, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { Progress } from './Progress';
import { lightUp, shouldLight } from './lighting';
import { isGate } from './gates';
import { fillCell, isSolid } from './placement';
import { cutOff, isLeaking, openingsAround, sealAround, shoreUp } from './sealing';
import { canCut, GoalWithinReach, isAcrossWater, isTaken, isTrunk } from './trees';
import { isBuiltGround } from '../sites';
import { countWhere, FILLERS, isLog } from '../../../domain/value-objects/CarryPolicy';
import { avenueLength, BaseSite, isAtBottom, isStairCell, mineDoorAt, mineLength, mineStep } from '../../../domain/value-objects/BasePlan';
import { MINE_ENDED, NO_GATE } from '../../../ipc/messages';

/** Called by mining loops when the inventory is full. Implementations deposit to a chest. */
export type DepositFn = (bot: Bot) => Promise<void>;

/**
 * If the bot ended up in water after mining, navigate out before the next block.
 * Uses pathfinder to find the shortest path to a non-water position nearby.
 */
async function escapeWaterIfNeeded(mfBot: MineflayerBot, username: string): Promise<void> {
  const inWater = (mfBot.entity as unknown as { isInWater?: boolean }).isInWater;
  if (!inWater) return;
  console.warn(`[Mining] ${username}: in water after dig — escaping`);
  const pos = mfBot.entity.position;
  mfBot.pathfinder.setMovements(createMovements(mfBot));
  await new Promise<void>(res => {
    const onReach = () => { clearTimeout(timer); res(); };
    const timer = setTimeout(() => { mfBot.off('goal_reached', onReach); res(); }, 6000);
    mfBot.pathfinder.setGoal(new goals.GoalNear(
      Math.floor(pos.x), Math.floor(pos.y) + 3, Math.floor(pos.z), 2,
    ));
    mfBot.once('goal_reached', onReach);
  });
  mfBot.pathfinder.stop();
  mfBot.clearControlStates();
}

/**
 * Returns true if mining this block would require the bot to be submerged.
 * Checks whether the block itself or the block directly above it is water/waterlogged.
 */
const WATER_NAMES = new Set(['water', 'flowing_water']);

/**
 * findBlock first tests the filter against bare block types, with no position,
 * to skip chunk sections. Position checks only make sense in the second round.
 */
function matchesAt(b: { type: number; position: Vec3 | null }, typeId: number, accepts: (pos: Vec3) => boolean): boolean {
  return b.type === typeId && (!b.position || accepts(b.position));
}

function touches(mfBot: MineflayerBot, pos: Vec3, liquid: 'lava' | 'water'): boolean {
  return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
    .some(([x, y, z]) => mfBot.blockAt(pos.offset(x, y, z))?.name === liquid);
}

function touchesLava(mfBot: MineflayerBot, pos: Vec3): boolean {
  return touches(mfBot, pos, 'lava');
}

function isBlockUnderwater(mfBot: MineflayerBot, pos: Vec3 | null): boolean {
  if (!pos) return false;
  const above = mfBot.blockAt(pos.offset(0, 1, 0));
  const self  = mfBot.blockAt(pos);
  
  // Se o bot não conhece o bloco (null), tratamos como inacessível/perigoso
  if (!above || !self) return true; 

  if (WATER_NAMES.has(above.name)) return true;
  if (WATER_NAMES.has(self.name))  return true;
  if (self?.getProperties?.()?.['waterlogged'] === true) return true;
  return false;
}

/**
 * Returns true if the bot can reach this block without digging down.
 * A block is "surface-accessible" when at least one face is exposed:
 * the block above it is not a full solid cube, or one of the 4 sides
 * has a non-solid neighbor at the same or adjacent Y level.
 * This prevents the bot from choosing buried blocks over nearby surface ones.
 */
function isBlockAccessible(mfBot: MineflayerBot, pos: Vec3 | null): boolean {
  if (!pos) return false;

  const above = mfBot.blockAt(pos.offset(0, 1, 0));
  // Se 'above' for null, não sabemos se é seguro
  if (!above) return false; 
  if (above.boundingBox !== 'block') return true;

  const sides = [
    pos.offset(1, 0, 0), pos.offset(-1, 0, 0),
    pos.offset(0, 0, 1), pos.offset(0, 0, -1),
  ];
  for (const side of sides) {
    const b = mfBot.blockAt(side);
    if (b && b.boundingBox !== 'block') return true; // Adicionado check 'b &&'
  }

  return false;
}

/** Worth leaving the staircase for, when this close to it. */
const ORES = new Set(['diamond_ore', 'deepslate_diamond_ore', 'iron_ore', 'deepslate_iron_ore', 'coal_ore', 'deepslate_coal_ore']);
const ORE_RANGE = 6;
/** Steps of the mine walked at once. */
const STRETCH = 16;
/** Coal is everywhere on the way down, and stopping for all of it keeps the mine from the iron. */
const COAL_PER_TRIP = 8;
const LOOSE = /sand$|gravel$/;
const FALLING_MS = 700;
const MAX_FALLS = 12;

/** Lava or water next to it would come in, and what the colony built stays where it is. */
export function isDangerousToOpen(mfBot: MineflayerBot, cell: Vec3, isWaterFine = false): boolean {
  const liquids = isWaterFine ? ['lava'] : ['water', 'lava'];
  const isLiquid = (pos: Vec3) => liquids.includes(mfBot.blockAt(pos)?.name ?? '');
  const sides = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  return sides.some(([x, y, z]) => isLiquid(cell.offset(x, y, z)))
    || /chest|crafting_table|furnace/.test(mfBot.blockAt(cell)?.name ?? '');
}

function hasToolFor(mfBot: MineflayerBot, { harvestTools }: { harvestTools?: Record<string, boolean> }): boolean {
  return !harvestTools || mfBot.inventory.items().some(item => harvestTools[item.type]);
}

/** Tools break halfway through a task. Stone dug without a pickaxe drops nothing and wears out the sword. */
function requireToolFor(mfBot: MineflayerBot, blockType: { name: string; harvestTools?: Record<string, boolean> }): void {
  if (hasToolFor(mfBot, blockType)) return;
  throw new Error(`No tool to mine ${blockType.name}`);
}

/** What is only in the way has to break, not to drop: gold or copper is no reason to end a gallery. */
function requireToolToClear(mfBot: MineflayerBot, block: { name: string; harvestTools?: Record<string, boolean> }): void {
  if (!mfBot.inventory.items().some(item => item.name.endsWith('_pickaxe'))) requireToolFor(mfBot, block);
}

const MISSING_BLOCK_LOG_COOLDOWN_MS = 15_000;
/** After this many unreachable targets it is better to try somewhere else. */
const MAX_FAILED_TARGETS = 6;
/** A walk this long is still better than climbing. */
const EASY_WOOD_RANGE = 24;

export class MiningBehavior {
  private readonly lastMissingBlockLog = new Map<string, number>();

  private logMissingTarget(username: string, blockName: string, detail: string): void {
    const key = `${username}:${blockName}`;
    const now = Date.now();
    const last = this.lastMissingBlockLog.get(key) ?? 0;
    if (now - last < MISSING_BLOCK_LOG_COOLDOWN_MS) return;
    this.lastMissingBlockLog.set(key, now);
    console.warn(`[Mining] ${username}: no "${blockName}" in range (${detail})`);
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  /** Equips the best available tool for the given block. No-op if no tool found. */
  private async autoEquipToolFor(
    mfBot: MineflayerBot,
    block: ReturnType<MineflayerBot['blockAt']>,
  ): Promise<void> {
    if (!block) return;
    // Compares digging times, so it also picks the axe for wood, which can be dug by hand
    const tool = mfBot.pathfinder.bestHarvestTool(block);
    if (tool) await mfBot.equip(tool, 'hand');
  }

  /**
   * Navigate to a block, stop pathfinder, then dig with a fresh reference.
   * Returns true if the block was successfully mined, false if already gone or unreachable.
   */
  private async safeDig(
    mfBot: MineflayerBot,
    username: string,
    pos: Vec3,
    expectedName: string,
  ): Promise<boolean> {
    console.log(
      `[Mining] ${username}: indo até bloco "${expectedName}" em (${pos.x}, ${pos.y}, ${pos.z})`,
    );

    const goal = isLog(expectedName)
      ? new GoalWithinReach(pos.x, pos.y, pos.z)
      : new goals.GoalGetToBlock(pos.x, pos.y, pos.z);
    const goalReached = await goTo(mfBot, goal, 20_000);

    const block = mfBot.blockAt(pos);
    if (!block || block.name !== expectedName) {
      console.warn(
        `[Mining] ${username}: alvo mudou/sumiu antes de quebrar em (${pos.x}, ${pos.y}, ${pos.z})`,
      );
      return false;
    }
    if (!goalReached && block.position.distanceTo(mfBot.entity.position) > 5) {
      console.warn(
        `[Mining] ${username}: parou em "${expectedName}" (${pos.x}, ${pos.y}, ${pos.z}) — não achou caminho a tempo`,
      );
      return false;
    }

    await this.autoEquipToolFor(mfBot, block);

    if (!mfBot.canDigBlock(block)) {
      console.warn(
        `[Mining] ${username}: não consegue quebrar "${expectedName}" em (${pos.x}, ${pos.y}, ${pos.z})`,
      );
      return false;
    }

    mfBot.clearControlStates();

    try {
      console.log(
        `[Mining] ${username}: tentando quebrar "${expectedName}" em (${pos.x}, ${pos.y}, ${pos.z})`,
      );
      await mfBot.dig(block, true);
      await collectDrops(mfBot, pos);
      return true;
    } catch {
      await waitForPeace(mfBot);
      await new Promise(r => setTimeout(r, 300));
      const retry = mfBot.blockAt(pos);
      if (!retry || retry.name !== expectedName || !mfBot.canDigBlock(retry)) return false;
      mfBot.clearControlStates();
      try {
        console.log(
          `[Mining] ${username}: retry quebrar "${expectedName}" em (${pos.x}, ${pos.y}, ${pos.z})`,
        );
        await mfBot.dig(retry, true);
        await collectDrops(mfBot, pos);
        return true;
      } catch {
        throwIfCancelled(mfBot);
        console.warn(
          `[Mining] ${username}: falha ao quebrar "${expectedName}" em (${pos.x}, ${pos.y}, ${pos.z})`,
        );
        return false;
      }
    }
  }

  // ─── Public API ────────────────────────────────────────────────────────────

  async collect(domainBot: Bot, blockName: string, count: number, onFull?: DepositFn, progress = new Progress()): Promise<void> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mcData = require('minecraft-data')(mfBot.version);
    const blockType = mcData.blocksByName[blockName];
    if (!blockType) {
      console.warn(`[Mining] ${domainBot.username}: unknown block "${blockName}"`);
      return;
    }

    const movementsFn = createMovements;

    domainBot.setState(BotState.MOVING);
    mfBot.pathfinder.setMovements(movementsFn(mfBot));

    let collected = progress.gathered;
    // Always taking the nearest stone would dig a shaft that is slow to climb out of
    let lowest = -Infinity;
    const failedPositions = new Set<string>();
    while (collected < count && failedPositions.size < MAX_FAILED_TARGETS) {
      throwIfCancelled(mfBot);
      requireToolFor(mfBot, blockType);
      if (onFull && isInventoryFull(mfBot)) {
        console.log(`[Mining] ${domainBot.username}: inventory full — depositing`);
        await onFull(domainBot);
        mfBot.pathfinder.setMovements(movementsFn(mfBot));
      }

      const find = (accepts: (pos: Vec3) => boolean) => mfBot.findBlock({
        matching: b => matchesAt(b, blockType.id, pos =>
          pos.y >= lowest
          // Next to a river the water comes into the hole, with the bot in it
          && (blockName !== 'stone' || (!isBuiltGround(pos) && !touches(mfBot, pos, 'water')))
          && !failedPositions.has(`${pos.x},${pos.y},${pos.z}`)
          && accepts(pos)
          && !isBlockUnderwater(mfBot, pos)
          && !touchesLava(mfBot, pos)),
        maxDistance: 64,
      });
      const isTree = (pos: Vec3) => canCut(mfBot, pos) && isTrunk(mfBot, pos);
      const block = isLog(blockName)
        // Climbing leaves a tower of earth behind, so first whatever can be cut from the ground
        ? find(pos => pos.distanceTo(mfBot.entity.position) < EASY_WOOD_RANGE
            && !isTaken(mfBot, pos) && canCut(mfBot, pos, false) && isTree(pos) && !isAcrossWater(mfBot, pos))
          ?? find(pos => !isTaken(mfBot, pos) && isTree(pos) && !isAcrossWater(mfBot, pos))
          ?? find(pos => isTree(pos) && !isAcrossWater(mfBot, pos)) ?? find(isTree)
        : find(() => true);
      if (!block) {
        const pos = mfBot.entity?.position;
        const posStr = pos ? `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}` : '?';
        const rawBlock = mfBot.findBlock({ matching: b => b.name.includes('log'), maxDistance: 128 });
        this.logMissingTarget(
          domainBot.username,
          blockName,
          `pos=${posStr}, anyLog=${rawBlock?.name ?? 'none'}@${rawBlock ? `${Math.floor(rawBlock.position.x)},${Math.floor(rawBlock.position.y)},${Math.floor(rawBlock.position.z)}` : '?'}`,
        );
        break;
      }
      // From one lonely tree to the next it ends up far from home, with everybody waiting for what it carries
      const isWorthGoing = collected < count / 2 || block.position.distanceTo(mfBot.entity.position) < EASY_WOOD_RANGE;
      if (isLog(blockName) && !isWorthGoing) break;
      if (blockName === 'stone' && lowest === -Infinity) lowest = block.position.y - 2;
      const mined = await this.safeDig(mfBot, domainBot.username, block.position, blockName);
      if (mined) {
        progress.gathered = ++collected;
        console.log(`[Mining] ${domainBot.username}: ${blockName} ${collected}/${count}`);
        await escapeWaterIfNeeded(mfBot, domainBot.username);
        mfBot.pathfinder.setMovements(movementsFn(mfBot));
      } else {
        failedPositions.add(`${block.position.x},${block.position.y},${block.position.z}`);
      }
    }

    await escapeWaterIfNeeded(mfBot, domainBot.username);

    // Always deposit after a collect run if a chest is configured, even if
    // we collected fewer blocks than requested (ran out of accessible blocks).
    if (collected > 0 && onFull) {
      console.log(`[Mining] ${domainBot.username}: collect done (${collected}/${count}) — depositing`);
      await onFull(domainBot);
    }

    domainBot.setState(BotState.CONNECTED);

    if (collected === 0) {
      throw new Error(`No accessible "${blockName}" found within range`);
    }
  }

  async collectVein(domainBot: Bot, blockName: string, count: number, onFull?: DepositFn): Promise<void> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mcData = require('minecraft-data')(mfBot.version);
    const blockType = mcData.blocksByName[blockName];
    if (!blockType) {
      console.warn(`[Mining] ${domainBot.username}: unknown block "${blockName}"`);
      return;
    }

    domainBot.setState(BotState.MOVING);
    mfBot.pathfinder.setMovements(createMovements(mfBot));

    let collected = 0;
    const veinQueue: Vec3[] = [];

    const tryDigAt = async (pos: Vec3): Promise<boolean> => {
      requireToolFor(mfBot, blockType);
      const mined = await this.safeDig(mfBot, domainBot.username, pos, blockName);
      if (!mined) return false;

      collected++;
      console.log(`[Vein] ${domainBot.username}: ${blockName} ${collected}/${count}`);
      await escapeWaterIfNeeded(mfBot, domainBot.username);
      mfBot.pathfinder.setMovements(createMovements(mfBot));

      // Enqueue all 6 adjacent positions of the same type
      const offsets = [
        new Vec3(1,0,0), new Vec3(-1,0,0),
        new Vec3(0,1,0), new Vec3(0,-1,0),
        new Vec3(0,0,1), new Vec3(0,0,-1),
      ];
      for (const off of offsets) {
        const adj = pos.plus(off);
        const adjBlock = mfBot.blockAt(adj);
        if (adjBlock?.type === blockType.id) veinQueue.push(adj);
      }
      return true;
    };

    while (collected < count) {
      if (onFull && isInventoryFull(mfBot)) {
        console.log(`[Mining] ${domainBot.username}: inventory full — depositing`);
        await onFull(domainBot);
        mfBot.pathfinder.setMovements(createMovements(mfBot));
      }

      while (veinQueue.length > 0 && collected < count) {
        await tryDigAt(veinQueue.shift()!);
      }
      if (collected >= count) break;

      const block = mfBot.findBlock({
        matching: b => matchesAt(b, blockType.id, pos =>
          !isBlockUnderwater(mfBot, pos) && !touchesLava(mfBot, pos)),
        maxDistance: 64,
      });
      if (!block) {
        this.logMissingTarget(domainBot.username, blockName, 'vein mode');
        break;
      }
      await tryDigAt(block.position);
    }

    domainBot.setState(BotState.CONNECTED);

    if (collected === 0) {
      throw new Error(`No accessible "${blockName}" found within range`);
    }
  }

  /** Goes on with a staircase from where it was left, until `count` blocks are out. */
  async digStairs(domainBot: Bot, site: BaseSite, lane: number, count: number, progress = new Progress()): Promise<void> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;

    let dug = 0;
    let sealed = 0;
    let last: Vec3 | null = null;
    let lastCells: Vec3[] = [];
    let reached = 0;
    let isOutOfBlocks = false;
    const isPlanned = (cell: Vec3) => cell.y >= site.center.y || isStairCell(site, cell);
    // A step with the cave in it is a hole like any other until its turn comes
    // An open mouth is closed at the mouth, never by filling the avenue in front of it
    const isPlannedOrMouth = (cell: Vec3) => isPlanned(cell) || mineDoorAt(site, cell) !== null;
    const isBehindGate = (cell: Vec3) => { const door = mineDoorAt(site, cell); return !!door && isGate(mfBot.blockAt(door)); };
    const isOwn = (cell: Vec3) => isBehindGate(cell) || (isPlanned(cell) && (cell.y >= site.center.y || !isLeaking(mfBot, cell, isPlannedOrMouth)));
    const door = avenueLength(site, lane);
    const holes = new Set<string>();
    for (let index = door; index < mineLength(site, lane); index++) for (const cell of mineStep(site, lane, index).cells) holes.add(cell.toString());
    const isDug = (cell: Vec3) => isStairCell(site, cell) || holes.has(cell.toString());
    // Except the one it is about to go on to: closing it only to dig it out right after was most of the work in a cave
    const isOwnFrom = (index: number) => {
      // Past the gate it is only a hole: nothing but its floor is closed, and what would flood it
      if (index > door) return (cell: Vec3) => !cell.equals(mineStep(site, lane, index).feet.offset(0, -1, 0));
      const ahead = index + 1 < mineLength(site, lane) ? mineStep(site, lane, index + 1).cells : [];
      return (cell: Vec3) => ahead.some(other => other.equals(cell)) || isOwn(cell);
    };
    // The first blocks out are earth, and what the base is waiting for is the stone
    const stone = () => mfBot.inventory.items().reduce((sum, i) => (i.name === 'cobblestone' ? sum + i.count : sum), 0);
    const carried = stone() - progress.gathered;
    for (let index = 0; index < mineLength(site, lane) && stone() - carried < count && !isInventoryFull(mfBot); index++) {
      const { feet, cells: planned } = mineStep(site, lane, index);
      const cells = planned.filter(cell => !isGate(mfBot.blockAt(cell)));
      const above = index > 0 ? mineStep(site, lane, index - 1).feet : null;
      if (cells.some(cell => !mfBot.blockAt(cell)) && above) {
        await this.followLane(mfBot, site, lane, index - 1);
        await this.standAt(mfBot, above, feet);
      }
      const isOpen = isOwnFrom(index);
      const lacksGate = index === door && !isGate(mfBot.blockAt(feet));
      if (!lacksGate && !cells.some(cell => isSolid(mfBot.blockAt(cell))) && openingsAround(mfBot, cells, isOpen).length === 0) {
        if (above && shouldLight(mfBot, above) && await this.standAt(mfBot, above, feet)) await lightUp(mfBot);
        continue;
      }

      const gates = mfBot.inventory.items().filter(({ name }) => name.endsWith('_fence_gate')).map(({ name }) => name);
      if (lacksGate && gates.length === 0) throw new Error(NO_GATE);
      await this.followLane(mfBot, site, lane, index - 1);
      if (!await this.standAt(mfBot, above, feet) && !await this.rejoin(mfBot, site, lane, index)) {
        const { x, y, z } = mfBot.entity.position.floored();
        console.warn(`[Mining] ${domainBot.username}: no way from (${x}, ${y}, ${z}) to step ${index} of lane ${lane}, ${feet}`);
        throw new Error('Could not get to the mine');
      }
      // Before opening it, or the water would already be in; and after, for what gravel left when it fell
      sealed += await cutOff(mfBot, cells, isDug);
      // Through a cave it takes floor, walls and roof. Without enough for all of it the way ends here, closed, until the next load
      const openings = openingsAround(mfBot, cells, isOpen).length;
      if (openings > 0 && countWhere(mfBot.inventory.items(), name => FILLERS.includes(name)) < openings + cells.length) {
        isOutOfBlocks = true;
        if (!last && above) { lastCells = mineStep(site, lane, index - 1).cells; reached = index - 1; }
        break;
      }
      sealed += await sealAround(mfBot, cells, isOpen);
      // Around a corner there can be nothing to put a wall against but the step itself
      if (openingsAround(mfBot, cells, isOpen).length > 0) {
        await shoreUp(mfBot, feet);
        sealed += await sealAround(mfBot, cells, isOpen);
      }
      dug += await this.clearStep(mfBot, cells);
      sealed += await sealAround(mfBot, cells, isOpen);
      if (!isSolid(mfBot.blockAt(feet.offset(0, -1, 0)))) throw new Error('Could not put a floor through the cave');
      // Before going on, or what lives in there would come in while it works
      if (lacksGate) {
        if (!await fillCell(mfBot, feet, gates)) throw new Error('Could not put the gate of the tunnel');
        sealed++;
      }
      await collectDrops(mfBot, feet, 3);
      progress.gathered = stone() - carried;
      await lightUp(mfBot);
      // On the way down the walls of the staircase stay whole: ore is for the tunnel, where the iron is
      if (isAtBottom(site, feet)) {
        const ores = await this.digOresAround(mfBot, domainBot.username, feet);
        dug += ores;
        // The hole of an ore is nobody's tunnel, and what lives beyond it stays there
        if (ores > 0 && index <= door && await goTo(mfBot, new goals.GoalBlock(feet.x, feet.y, feet.z), 15_000)) sealed += await sealAround(mfBot, cells, isOpen);
      }
      last = feet;
      lastCells = cells;
      reached = index;
    }
    if (last) {
      // Back from the hole of the last ore: from here the way home is the staircase
      await goTo(mfBot, new goals.GoalBlock(last.x, last.y, last.z), 15_000);
    }
    // The cave stays out while nobody works here
    if (reached < door) sealed += await sealAround(mfBot, lastCells, isOwn);
    console.log(`[Mining] ${domainBot.username}: ${dug} blocks out of the mine`);
    if (sealed > 0) console.log(`[Mining] ${domainBot.username}: closed ${sealed} holes in the mine`);
    if (isOutOfBlocks && !last) throw new Error('No blocks left to go on through the cave');
    if (dug + sealed === 0) throw new Error(MINE_ENDED);
  }

  private async digOresAround(mfBot: MineflayerBot, username: string, feet: Vec3): Promise<number> {
    const coal = mfBot.inventory.items().filter(item => item.name === 'coal').reduce((sum, item) => sum + item.count, 0);
    const isWanted = (name: string) => ORES.has(name) && (coal < COAL_PER_TRIP || !name.endsWith('coal_ore'));
    const positions = mfBot.findBlocks({ matching: b => isWanted(b.name), maxDistance: ORE_RANGE, count: 8, point: feet })
      .filter(pos => !isBuiltGround(pos) && !isDangerousToOpen(mfBot, pos));
    let dug = 0;
    for (const pos of positions) {
      const ore = mfBot.blockAt(pos);
      // Iron takes a stone pickaxe, and diamond one of iron. It stays there for whoever comes with one
      if (!ore || !ORES.has(ore.name) || !hasToolFor(mfBot, ore)) continue;
      if (await this.safeDig(mfBot, username, pos, ore.name)) dug++;
      await lightUp(mfBot); // the ore can be on the wall of a cave
    }
    return dug;
  }

  /**
   * Down the staircase and along the avenue a stretch at a time. The way is known. Asked for
   * the far end at once, the search runs out of time and settles for the dead end of
   * another level that happens to be closer to it.
   */
  private async followLane(mfBot: MineflayerBot, site: BaseSite, lane: number, target: number): Promise<void> {
    const distanceTo = (index: number) => mineStep(site, lane, index).feet.distanceTo(mfBot.entity.position);
    if (target < STRETCH || distanceTo(target) < STRETCH) return;
    let nearest = 0;
    for (let index = 1; index <= target; index++) if (distanceTo(index) < distanceTo(nearest)) nearest = index;
    for (let index = nearest; index < target; index += STRETCH) {
      const { x, y, z } = mineStep(site, lane, index).feet;
      if (!await goTo(mfBot, new goals.GoalNear(x, y, z, 1), 20_000)) return;
    }
  }

  /** On the step above, or wherever it can get to the next one while there is no step yet. */
  private standAt(mfBot: MineflayerBot, above: Vec3 | null, next: Vec3): Promise<boolean> {
    const hasFloor = above && isSolid(mfBot.blockAt(above.offset(0, -1, 0)));
    const goal = hasFloor
      ? new goals.GoalBlock(above.x, above.y, above.z)
      : new goals.GoalNear(next.x, next.y + 1, next.z, 2);
    return goTo(mfBot, goal, 30_000 + mfBot.entity.position.distanceTo(next) * 600);
  }

  /**
   * Back to the staircase from a dip next to it, where it went for an item. A
   * path never digs what belongs to the base, but these steps are the work at hand.
   */
  private async rejoin(mfBot: MineflayerBot, site: BaseSite, lane: number, index: number): Promise<boolean> {
    await sleep(FALLING_MS); // sand on its way down is in the way too
    for (const step of [index - 2, index - 1, index]) {
      if (step < 0) continue;
      for (const cell of mineStep(site, lane, step).cells) {
        const block = mfBot.blockAt(cell);
        if (block && isSolid(block) && !isGate(block) && mfBot.canDigBlock(block) && !isDangerousToOpen(mfBot, cell)) await this.clearCell(mfBot, cell);
      }
    }
    const above = index > 0 ? mineStep(site, lane, index - 1).feet : null;
    return this.standAt(mfBot, above, mineStep(site, lane, index).feet);
  }

  /** Opens a step, from top to bottom. Under sand or gravel it only is open when nothing else comes down. */
  private async clearStep(mfBot: MineflayerBot, cells: Vec3[]): Promise<number> {
    const isLoose = () => LOOSE.test(mfBot.blockAt(cells[0].offset(0, 1, 0))?.name ?? '');
    let removed = 0;
    for (let round = 0; round < MAX_FALLS; round++) {
      const mayFall = isLoose();
      for (const cell of cells) removed += await this.clearCell(mfBot, cell);
      if (!mayFall && !isLoose()) break;
      await sleep(FALLING_MS);
      if (!cells.some(cell => isSolid(mfBot.blockAt(cell)))) break;
    }
    return removed;
  }

  /** More than once, because gravel falls into the hole. Returns how many blocks came out. */
  private async clearCell(mfBot: MineflayerBot, cell: Vec3): Promise<number> {
    let removed = 0;
    while (removed < 10) {
      await waitForPeace(mfBot);
      const block = mfBot.blockAt(cell);
      if (!block || !isSolid(block)) break;
      requireToolToClear(mfBot, block);
      if (!mfBot.canDigBlock(block)) throw new Error(`Cannot reach ${block.name} in the mine`);
      await digInPeace(mfBot, block);
      removed++;
      await sleep(150);
    }
    return removed;
  }

  /** Digs these blocks, skipping what is already empty. Returns the ones it could not dig. */
  async quarry(domainBot: Bot, positions: Vec3[], onFull?: DepositFn): Promise<Vec3[]> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return positions;

    const missed: Vec3[] = [];

    for (const pos of positions) {
      if (onFull && isInventoryFull(mfBot)) {
        console.log(`[Quarry] ${domainBot.username}: inventory full — depositing`);
        await onFull(domainBot);
      }
      if (!mfBot.blockAt(pos)) {
        // Too far away for the server to have sent this part of the world
        const distance = mfBot.entity.position.xzDistanceTo(pos);
        await goTo(mfBot, new goals.GoalNearXZ(pos.x, pos.z, 16), 30_000 + distance * 600);
      }
      const block = mfBot.blockAt(pos);
      if (block && (block.boundingBox === 'empty' || !block.diggable)) continue;

      const isSafe = block && !touchesLava(mfBot, pos) && !isBlockUnderwater(mfBot, pos);
      if (!isSafe || !await this.safeDig(mfBot, domainBot.username, pos, block.name)) missed.push(pos);
      await escapeWaterIfNeeded(mfBot, domainBot.username);
    }
    if (missed.length > 0) console.warn(`[Quarry] ${domainBot.username}: could not dig ${missed.length} of ${positions.length} blocks`);
    return missed;
  }
}
