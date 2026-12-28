import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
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
  /** Fighting a player as part of a hunt: the hands are taken, no eating. */
  hunting: boolean;
  /** The player this bot is hunting, from the approach to the end. */
  prey?: string;
  cancelled: boolean;
  eatIfNeeded?: () => Promise<void>;
  replacePickaxe?: () => Promise<void>;
}

const runtimes = new WeakMap<MineflayerBot, BotRuntime>();

export function runtimeOf(mfBot: MineflayerBot): BotRuntime {
  let runtime = runtimes.get(mfBot);
  if (!runtime) {
    runtime = { inCombat: false, sheltered: false, surfacing: false, hunting: false, cancelled: false };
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

/** Waits until nothing urgent (combat, lack of air) owns the bot. Throws if the task is cancelled meanwhile. */
export async function waitForPeace(mfBot: MineflayerBot): Promise<void> {
  throwIfCancelled(mfBot);
  while (runtimeOf(mfBot).inCombat || runtimeOf(mfBot).surfacing) {
    await sleep(200);
    throwIfCancelled(mfBot);
  }
  // Between two steps nothing else uses the hands, so a meal is not interrupted
  await runtimeOf(mfBot).eatIfNeeded?.();
  await runtimeOf(mfBot).replacePickaxe?.();
  await clearHead(mfBot);
  throwIfCancelled(mfBot);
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

type LegResult = 'reached' | 'noPath' | 'timeout' | 'combat' | 'cancelled';

/**
 * Walks to a goal. Returns false when there is no path or time runs out.
 * If combat interrupts the walk, it resumes afterwards with the time it had left.
 */
export async function goTo(mfBot: MineflayerBot, goal: goals.Goal, timeoutMs = 30_000): Promise<boolean> {
  let remaining = timeoutMs;
  while (remaining > 0) {
    await waitForPeace(mfBot);
    const startedAt = Date.now();
    const result = await walkLeg(mfBot, goal, remaining);
    remaining -= Date.now() - startedAt;

    if (result === 'cancelled') throw new Error('cancelled');
    if (result === 'combat') continue;
    // setGoal(null) and not stop(): stop() is deferred and would kill the next goal
    mfBot.pathfinder.setGoal(null);
    return result === 'reached';
  }
  return false;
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
    const onPathUpdate = (r: { status: string }) => { if (r.status === 'noPath') finish('noPath'); };
    const onEnd = () => finish('cancelled');
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    const poll = setInterval(() => {
      if (runtime.cancelled) finish('cancelled');
      else if (runtime.inCombat || runtime.surfacing) finish('combat');
    }, 100);

    emitter.on('goal_reached', onReached);
    emitter.on('path_update', onPathUpdate);
    emitter.on('end', onEnd);
    mfBot.pathfinder.setMovements(createMovements(mfBot));
    mfBot.pathfinder.setGoal(goal);
  });
}
