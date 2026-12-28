import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import type { Vec3 } from 'vec3';
import { createMovements } from '../physics/PhysicsPatch';

/**
 * State shared by everything that moves a bot. Only one goal can be active in
 * the pathfinder, so tasks step aside while combat owns the bot.
 */
export interface BotRuntime {
  inCombat: boolean;
  sheltered: boolean;
  /** Going up for air, which comes before anything else. */
  surfacing: boolean;
  /** Climbing out of the moat, which comes before any fight. */
  leavingMoat: boolean;
  /** Down in the moat on purpose. */
  workingInMoat: boolean;
  /** In the middle of the jump in or out of a base. */
  crossing: boolean;
  /** Fighting a player as part of a hunt: the hands are taken, no eating. */
  hunting: boolean;
  /** The player this bot is hunting, from the approach to the end. */
  prey?: string;
  /** Set while the bot looks for a place to dig in, so that running away is running there. */
  refuge?: {
    /** Where to stand, or null when no place is safe yet. */
    pick(): Vec3 | null;
    /** On the spot, with time to dig in. */
    isReached(): boolean;
    /** There is no way to the one picked. */
    skip(): void;
  };
  cancelled: boolean;
  eatIfNeeded?: () => Promise<void>;
  replacePickaxe?: () => Promise<void>;
  wearArmor?: () => Promise<void>;
}

const runtimes = new WeakMap<MineflayerBot, BotRuntime>();

export function runtimeOf(mfBot: MineflayerBot): BotRuntime {
  let runtime = runtimes.get(mfBot);
  if (!runtime) {
    runtime = {
      inCombat: false, sheltered: false, surfacing: false, leavingMoat: false, workingInMoat: false,
      crossing: false, hunting: false, cancelled: false,
    };
    runtimes.set(mfBot, runtime);
  }
  return runtime;
}

export function throwIfCancelled(mfBot: MineflayerBot): void {
  if (runtimeOf(mfBot).cancelled) throw new Error('cancelled');
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function isTaken({ inCombat, surfacing, leavingMoat, crossing }: BotRuntime): boolean {
  return inCombat || surfacing || leavingMoat || crossing;
}

/** Waits until nothing urgent (combat, lack of air, the moat) owns the bot. Throws if the task is cancelled meanwhile. */
export async function waitForPeace(mfBot: MineflayerBot): Promise<void> {
  throwIfCancelled(mfBot);
  while (isTaken(runtimeOf(mfBot))) {
    await sleep(200);
    throwIfCancelled(mfBot);
  }
  // Between two steps nothing else uses the hands, so a meal is not interrupted
  await runtimeOf(mfBot).eatIfNeeded?.();
  await runtimeOf(mfBot).replacePickaxe?.();
  await runtimeOf(mfBot).wearArmor?.();
  await clearHead(mfBot);
  throwIfCancelled(mfBot);
}

/** Digs a block, and starts over after a fight that came in the middle of it. */
export async function digInPeace(mfBot: MineflayerBot, block: Block): Promise<void> {
  for (;;) {
    await waitForPeace(mfBot);
    const now = mfBot.blockAt(block.position);
    if (now?.type !== block.type) return;
    if (!mfBot.canDigBlock(now)) throw new Error(`Pushed away from ${block.name}`);
    const tool = mfBot.pathfinder.bestHarvestTool(now);
    if (tool) await mfBot.equip(tool, 'hand');
    try {
      return await mfBot.dig(now, true);
    } catch (err) {
      if (!isTaken(runtimeOf(mfBot))) throw err;
    }
  }
}

/**
 * Digs the block a buried bot has its head in (fallen gravel, a tunnel that closed).
 * The pathfinder does not look at the cell it starts from, so it would keep
 * trying to jump out through that block forever.
 */
async function clearHead(mfBot: MineflayerBot): Promise<void> {
  const head = mfBot.blockAt(mfBot.entity.position.offset(0, 1, 0));
  // Only full cubes: standing in a doorway or next to a fence is not being buried
  const isFullCube = head?.shapes.length === 1 && head.shapes[0].every((side, i) => side === (i < 3 ? 0 : 1));
  if (!head || !isFullCube || !mfBot.canDigBlock(head)) return;

  mfBot.pathfinder.setGoal(null);
  console.log(`[Navigation] ${mfBot.username}: buried in ${head.name}, digging out`);
  const tool = mfBot.pathfinder.bestHarvestTool(head);
  if (tool) await mfBot.equip(tool, 'hand').catch(() => {});
  await mfBot.dig(head, true).catch(() => {});
}

type LegResult = 'reached' | 'noPath' | 'timeout' | 'interrupted' | 'cancelled';

/**
 * Walks to a goal. Returns false when there is no path or time runs out.
 * If combat interrupts the walk, it resumes afterwards with the time it had left,
 * unless `resumes` is false: for places that are only good while nobody is there.
 */
export async function goTo(mfBot: MineflayerBot, goal: goals.Goal, timeoutMs = 30_000, resumes = true): Promise<boolean> {
  let remaining = timeoutMs;
  while (remaining > 0) {
    await waitForPeace(mfBot);
    const startedAt = Date.now();
    await riseToSurface(mfBot);
    const result = await walkLeg(mfBot, goal, remaining);
    remaining -= Date.now() - startedAt;

    if (result === 'cancelled') throw new Error('cancelled');
    if (result === 'interrupted') {
      if (resumes) continue;
      await waitForPeace(mfBot);
      return false;
    }
    // setGoal(null) and not stop(): stop() is deferred and would kill the next goal
    mfBot.pathfinder.setGoal(null);
    return result === 'reached';
  }
  return false;
}

/** With water at the feet and under them. */
export function isInDeepWater(mfBot: MineflayerBot): boolean {
  const feet = mfBot.entity.position.floored();
  return [0, -1].every(up => mfBot.blockAt(feet.offset(0, up, 0))?.name === 'water');
}

const RISE_MS = 8_000;
const RISE_STEP_MS = 300;

/** A path planned from under the water goes along the bottom, so it starts at the top. Under a ceiling it stays where it is. */
async function riseToSurface(mfBot: MineflayerBot): Promise<void> {
  const isUnder = () => mfBot.blockAt(mfBot.entity.position.offset(0, 1.62, 0))?.name === 'water';
  if (!isUnder() || isTaken(runtimeOf(mfBot))) return;
  mfBot.pathfinder.setGoal(null);
  const deadline = Date.now() + RISE_MS;
  mfBot.setControlState('jump', true);
  await sleep(RISE_STEP_MS); // it may still be sinking
  while (isUnder() && Date.now() < deadline && !runtimeOf(mfBot).cancelled) {
    const { y } = mfBot.entity.position;
    await sleep(RISE_STEP_MS);
    if (mfBot.entity.position.y - y < 0.05) break;
  }
  mfBot.setControlState('jump', false);
}

function walkLeg(mfBot: MineflayerBot, goal: goals.Goal, timeoutMs: number): Promise<LegResult> {
  const emitter = mfBot as unknown as NodeJS.EventEmitter;
  const runtime = runtimeOf(mfBot);

  return new Promise<LegResult>(resolve => {
    const finish = (result: LegResult) => {
      clearTimeout(timer);
      clearInterval(poll);
      emitter.removeListener('goal_reached', onReached);
      emitter.removeListener('path_update', onPathUpdate);
      emitter.removeListener('end', onEnd);
      resolve(result);
    };
    const onReached = () => finish('reached');
    let isOutOfTime = false;
    const onPathUpdate = (r: { status: string }) => {
      isOutOfTime = r.status === 'timeout';
      if (r.status === 'noPath') finish('noPath');
    };
    const onEnd = () => finish('cancelled');
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    const poll = setInterval(() => {
      if (runtime.cancelled) finish('cancelled');
      else if (isTaken(runtime)) finish('interrupted');
      // At the end of the best it found in the time it had: the pathfinder would just stand there
      else if (isOutOfTime && !mfBot.pathfinder.isMoving()) finish('noPath');
    }, 100);

    emitter.on('goal_reached', onReached);
    emitter.on('path_update', onPathUpdate);
    emitter.on('end', onEnd);
    mfBot.pathfinder.setMovements(createMovements(mfBot));
    mfBot.pathfinder.setGoal(goal);
  });
}
