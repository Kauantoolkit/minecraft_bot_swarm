import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { isTaken, runtimeOf, sleep, waitForPeace } from './navigation';
import { isSolid } from './placement';

const STEP_MS = 250;
const LOOK_AROUND_MS = 2_000;
/** Blocks of open water in front that make it worth swimming without a path. */
const CLEAR_AHEAD = 4;
/** Less than this between two looks around means something is in the way. */
const MIN_PROGRESS = 1;

// What the game does to a player who swims, in blocks per tick. The physics of mineflayer only knows how to tread water
const PUSH = 0.0196;
const DRAG = 0.9;
/** With dolphins around, which the server tells with an effect. */
const DRAG_WITH_DOLPHINS = 0.96;
const MAX_RISE = 0.1;
/** Feet within the block at the surface: lying down, the mouth is just out of the water. */
const LYING_HEIGHT = 0.65;
/** Standing, the eyes have to go under for the game to lay the player down. */
const DIVE_DEPTH = 1.4;
const DIVE_MS = 3_000;
/** Too hungry to run is too hungry to swim. */
const MIN_FOOD_TO_RUN = 6;

/**
 * Crosses open water in a straight line: a short dive while running, as a player
 * does, and then lying down at the surface. Following a path block by block takes
 * several times longer. Returns whether it got anywhere; when it did not, a path
 * is what is needed.
 */
export async function swimStraight(
  mfBot: MineflayerBot, heading: number, distance: number, shouldStop: () => boolean,
): Promise<boolean> {
  if (!isOpenWater(mfBot, heading)) return false;
  const start = mfBot.entity.position.clone();
  const surface = surfaceAt(mfBot);
  const canLieDown = mfBot.food > MIN_FOOD_TO_RUN && isDeep(mfBot, surface);
  let height = canLieDown ? surface - DIVE_DEPTH : surface + LYING_HEIGHT;
  let speed = 0;

  // Runs after the move of each tick is computed, so this is what the next one goes by
  const steer = (): void => {
    if (isTaken(runtimeOf(mfBot))) return;
    const { position, velocity } = mfBot.entity;
    speed = speed * (hasDolphins(mfBot) ? DRAG_WITH_DOLPHINS : DRAG) + PUSH;
    velocity.x = Math.cos(heading) * speed;
    velocity.z = Math.sin(heading) * speed;
    velocity.y = Math.max(-MAX_RISE, Math.min(MAX_RISE, (height - position.y) / 2));
  };

  const setControls = (isOn: boolean): void => {
    mfBot.setControlState('forward', isOn);
    mfBot.setControlState(canLieDown ? 'sprint' : 'jump', isOn);
  };

  let [lookAt, last] = [Date.now() + LOOK_AROUND_MS, start];
  const diveEnds = Date.now() + DIVE_MS;
  if (canLieDown) mfBot.on('physicsTick', steer);
  try {
    while (isOpenWater(mfBot, heading) && mfBot.entity.position.xzDistanceTo(start) < distance) {
      await waitForPeace(mfBot);
      await mfBot.look(Math.atan2(-Math.cos(heading), -Math.sin(heading)), 0, true);
      setControls(true);
      await sleep(STEP_MS);
      const isUnder = mfBot.entity.position.y < surface - DIVE_DEPTH + 0.2;
      if (isUnder || Date.now() > diveEnds) height = surface + LYING_HEIGHT;
      if (Date.now() < lookAt) continue;
      if (shouldStop() || mfBot.entity.position.xzDistanceTo(last) < MIN_PROGRESS) break;
      [lookAt, last] = [Date.now() + LOOK_AROUND_MS, mfBot.entity.position.clone()];
    }
  } finally {
    mfBot.removeListener('physicsTick', steer);
    mfBot.clearControlStates();
  }
  return mfBot.entity.position.xzDistanceTo(start) >= CLEAR_AHEAD;
}

function hasDolphins(mfBot: MineflayerBot): boolean {
  return mfBot.entity.effects[mfBot.registry.effectsByName.DolphinsGrace.id] !== undefined;
}

function isWater(mfBot: MineflayerBot, cell: Vec3): boolean {
  return mfBot.blockAt(cell)?.name === 'water';
}

/** Height of the block of water at the top. */
function surfaceAt(mfBot: MineflayerBot): number {
  let cell = mfBot.entity.position.floored();
  if (!isWater(mfBot, cell)) cell = cell.offset(0, -1, 0);
  while (isWater(mfBot, cell.offset(0, 1, 0))) cell = cell.offset(0, 1, 0);
  return cell.y;
}

function isDeep(mfBot: MineflayerBot, surface: number): boolean {
  const { x, z } = mfBot.entity.position.floored();
  return [0, 1, 2].every(depth => !isSolid(mfBot.blockAt(new Vec3(x, surface - depth, z))));
}

function isOpenWater(mfBot: MineflayerBot, heading: number): boolean {
  const { x, y, z } = mfBot.entity.position;
  for (let ahead = 0; ahead <= CLEAR_AHEAD; ahead++) {
    const cell = new Vec3(x + Math.cos(heading) * ahead, y, z + Math.sin(heading) * ahead).floored();
    // It goes up and down with the surface, so the water is where the feet are or right under them
    if (![0, -1].some(up => isWater(mfBot, cell.offset(0, up, 0)))) return false;
    if ([0, 1].some(up => isSolid(mfBot.blockAt(cell.offset(0, up, 0))))) return false;
  }
  return true;
}
