import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { landingOf } from '../../../domain/value-objects/BasePlan';
import { gatesNear } from '../sites';
import { isGate } from './gates';
import { runtimeOf } from './navigation';

const LINE_UP_MS = 2_000;
const GATE_MS = 1_500;
const ANSWER_MS = 300;
const JUMP_MS = 2_000;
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
 * Over the moat, from the gate or back to it, the same way every time: in line,
 * with the gate already open and with a run. A jump that starts from wherever
 * the bot happens to be ends down in the moat one time in ten.
 */
export async function crossMoat(mfBot: MineflayerBot, from: Vec3, to: Vec3): Promise<void> {
  const runtime = runtimeOf(mfBot);
  const isOut = to.x > from.x;
  const gate = isOut ? from : to;
  if (!gatesNear(gate, 1).length) throw new Error('No gate here');
  runtime.crossing = true;
  try {
    if (!await cross(mfBot, { gate, way: isOut ? 1 : -1 })) throw new Error('Could not take the jump');
  } finally {
    mfBot.clearControlStates();
    runtime.crossing = false;
  }
}

/** Returns whether it is on the other side. */
async function cross(mfBot: MineflayerBot, { gate, way }: Crossing): Promise<boolean> {
  const from = (way === 1 ? gate : landingOf(gate)).offset(0.5, 0, 0.5);
  const start = from.offset(-way * (way === 1 ? RUN_UP_OUT : RUN_UP_IN), 0, 0);
  if (!await lineUp(mfBot, start)) return false;
  if (!await openGate(mfBot, gate)) return false;

  await mfBot.look(Math.atan2(-way, 0), 0, true);
  const progress = () => (mfBot.entity.position.x - from.x) * way;
  mfBot.setControlState('sprint', true);
  mfBot.setControlState('forward', true);
  // Every tick counts here: a timer can be late by the whole width of the edge
  await everyTick(mfBot, () => {
    // Each press leaves a jump waiting for the ground, so none once it is in the air
    mfBot.setControlState('jump', progress() >= TAKE_OFF && progress() <= 1);
    return progress() > 1.5 && mfBot.entity.onGround;
  }, JUMP_MS);
  return progress() > 1.5;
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
  // It may have been opened from afar a moment ago, with the answer still on its way
  if (!isOpen()) await everyTick(mfBot, isOpen, ANSWER_MS);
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
