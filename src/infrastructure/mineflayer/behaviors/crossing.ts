import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { landingOf } from '../../../domain/value-objects/BasePlan';
import { gatesNear } from '../sites';
import { isGate } from './gates';
import { runtimeOf } from './navigation';

const RANGE = 5;
const TICK_MS = 50;
const LINE_UP_MS = 2_000;
const GATE_MS = 1_500;
const JUMP_MS = 2_000;
const RETRY_MS = 500;
/** From the middle of the block it jumps from: how far back the run starts, and where it jumps. */
const RUN_UP_OUT = 1.9;
const RUN_UP_IN = 0.8;
const TAKE_OFF = 0.2;

interface Crossing {
  gate: Vec3;
  /** 1 to leave the base, -1 to come in. */
  way: 1 | -1;
}

/**
 * Takes over from the pathfinder at the entrance of a base, to jump over the
 * moat the same way every time: in line, with the gate already open and with a
 * run. The pathfinder starts the jump from wherever it is, and one in ten ended
 * down in the moat.
 */
export function watchCrossings(mfBot: MineflayerBot): void {
  const runtime = runtimeOf(mfBot);
  let path: Vec3[] = [];
  let nextTryAt = 0;
  // The pathfinder removes from this same list the places it has been to
  const onPath = (result: { path: Vec3[] }): void => { path = result.path; };

  const check = async (): Promise<void> => {
    if (!mfBot.entity || runtime.crossing || runtime.leavingMoat || Date.now() < nextTryAt || !mfBot.entity.onGround) return;
    if (!mfBot.pathfinder.goal) return;
    const crossing = crossingAhead(mfBot, path);
    if (!crossing) return;

    const { goal } = mfBot.pathfinder;
    runtime.crossing = true;
    mfBot.pathfinder.setGoal(null);
    path = [];
    try {
      await cross(mfBot, crossing);
    } finally {
      mfBot.clearControlStates();
      runtime.crossing = false;
      nextTryAt = Date.now() + RETRY_MS;
      if (!mfBot.pathfinder.goal && !runtime.cancelled) mfBot.pathfinder.setGoal(goal, goal instanceof goals.GoalFollow);
    }
  };
  mfBot.on('path_update', onPath as never);
  const timer = setInterval(() => { check().catch(() => {}); }, TICK_MS);
  mfBot.once('end', () => clearInterval(timer));
}

/** The jump over the moat, when it is the next thing on the path. */
function crossingAhead(mfBot: MineflayerBot, path: Vec3[]): Crossing | null {
  const own = mfBot.entity.position;
  for (const gate of gatesNear(own, RANGE)) {
    const landing = landingOf(gate);
    if (Math.abs(own.y - gate.y) > 0.6) continue;
    const isNext = (spot: Vec3) => path.slice(0, 2).some(node => node.floored().x === spot.x && node.floored().z === spot.z);
    if (own.x < gate.x + 1.3 && isNext(landing)) return { gate, way: 1 };
    if (own.x > landing.x - 0.3 && isNext(gate)) return { gate, way: -1 };
  }
  return null;
}

async function cross(mfBot: MineflayerBot, { gate, way }: Crossing): Promise<void> {
  const from = (way === 1 ? gate : landingOf(gate)).offset(0.5, 0, 0.5);
  const start = from.offset(-way * (way === 1 ? RUN_UP_OUT : RUN_UP_IN), 0, 0);
  if (!await lineUp(mfBot, start)) return;
  if (!await openGate(mfBot, gate)) return;

  await mfBot.look(Math.atan2(-way, 0), 0, true);
  const progress = () => (mfBot.entity.position.x - from.x) * way;
  mfBot.setControlState('sprint', true);
  mfBot.setControlState('forward', true);
  // Every tick counts here: a timer can be late by the whole width of the edge
  await everyTick(mfBot, () => {
    if (progress() >= TAKE_OFF) mfBot.setControlState('jump', true);
    if (progress() > 1) mfBot.setControlState('jump', false);
    return progress() > 1.5 && mfBot.entity.onGround;
  }, JUMP_MS);
}

/** To the exact spot, walking, and still when it gets there. */
async function lineUp(mfBot: MineflayerBot, spot: Vec3): Promise<boolean> {
  const isThere = () => mfBot.entity.position.xzDistanceTo(spot) < 0.15;
  await everyTick(mfBot, () => {
    const { x, z } = spot.minus(mfBot.entity.position);
    mfBot.look(Math.atan2(-x, -z), 0, true).catch(() => {});
    mfBot.setControlState('forward', !isThere());
    mfBot.setControlState('sneak', Math.hypot(x, z) < 0.7); // slow enough to stop on it
    return isThere();
  }, LINE_UP_MS);
  mfBot.clearControlStates();
  return isThere();
}

async function openGate(mfBot: MineflayerBot, spot: Vec3): Promise<boolean> {
  const isOpen = () => {
    const gate = mfBot.blockAt(spot);
    return !isGate(gate) || String(gate!.getProperties().open) === 'true';
  };
  if (!isOpen()) {
    await mfBot.activateBlock(mfBot.blockAt(spot)!).catch(() => {});
    await everyTick(mfBot, isOpen, GATE_MS);
  }
  return isOpen();
}

/** Runs `step` on every tick of the bot until it returns true or time runs out. */
function everyTick(mfBot: MineflayerBot, step: () => boolean, timeoutMs: number): Promise<void> {
  return new Promise(resolve => {
    const finish = (): void => {
      clearTimeout(timer);
      mfBot.removeListener('physicsTick', onTick);
      resolve();
    };
    const onTick = (): void => { if (step()) finish(); };
    const timer = setTimeout(finish, timeoutMs);
    mfBot.on('physicsTick', onTick);
  });
}
