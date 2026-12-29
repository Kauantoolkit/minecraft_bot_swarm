import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { createMovements } from '../physics/PhysicsPatch';
import { isInDeepWater, runtimeOf } from './navigation';

/** Out of 20. At this point there are still about 6 seconds of air left. */
const LOW_AIR = 8;
const SAFE_AIR = 16;
const FULL_AIR = 20;
const REPLAN_MS = 4_000;
const EYE_HEIGHT = 1.62;

/**
 * Keeps the bot at the surface of deep water while it thinks or waits. Left
 * alone the body sinks, and the next path goes along the bed of the river,
 * which can lead straight into a cave.
 */
export function keepAfloat(mfBot: MineflayerBot): void {
  const runtime = runtimeOf(mfBot);
  let isHolding = false;
  mfBot.on('physicsTick', () => {
    if (!mfBot.entity?.position) return;
    const isBusy = runtime.surfacing || runtime.workingInMoat || runtime.leavingMoat
      || mfBot.getControlState('sprint') || mfBot.pathfinder.isMoving();
    if (!isBusy && isInDeepWater(mfBot)) {
      isHolding = true;
      mfBot.setControlState('jump', true);
    } else if (isHolding) {
      isHolding = false;
      mfBot.setControlState('jump', false);
    }
  });
}

/**
 * Running water does not fill its block. Taking it for full, a bot with its head
 * out went on rising for air for good, and every task waits for that to end.
 */
export function isHeadUnderWater(mfBot: MineflayerBot): boolean {
  const eyes = mfBot.entity.position.offset(0, EYE_HEIGHT, 0);
  const block = mfBot.blockAt(eyes);
  if (block?.name !== 'water') return false;
  if (mfBot.blockAt(eyes.offset(0, 1, 0))?.name === 'water') return true;
  const level = Number(block.getProperties().level); // 0 is still water, from 8 on it is falling
  const depth = (level >= 8 ? 8 : 8 - level) / 9;
  return eyes.y - Math.floor(eyes.y) < depth;
}

/**
 * Brings the bot up for air before it drowns, whatever it is doing. While it
 * lasts, tasks and combat keep their hands off the controls.
 */
export function watchBreath(mfBot: MineflayerBot): void {
  const runtime = runtimeOf(mfBot);
  let replanAt = 0;

  const finish = (): void => {
    runtime.surfacing = false;
    mfBot.setControlState('jump', false);
    mfBot.pathfinder.setGoal(null);
  };

  const swimToAir = (): void => {
    replanAt = Date.now() + REPLAN_MS;
    // Straight up works in open water; under a ceiling it has to find the way out
    const air = mfBot.findBlock({
      matching: b => b.name === 'air' || b.name === 'cave_air',
      maxDistance: 24,
    });
    if (!air) return;
    mfBot.pathfinder.setMovements(createMovements(mfBot));
    mfBot.pathfinder.setGoal(new goals.GoalNear(air.position.x, air.position.y, air.position.z, 1));
  };

  // A new body has all its air, but the server never says so. Going up for air on dry
  // land, a bot that had drowned would neither fight nor run until the next swim
  mfBot.on('spawn', () => {
    mfBot.oxygenLevel = FULL_AIR;
    if (runtime.surfacing) finish();
  });

  mfBot.on('physicsTick', () => {
    if (!mfBot.entity?.position || mfBot.health <= 0) {
      runtime.surfacing = false;
      return;
    }
    const air = mfBot.oxygenLevel ?? 20;
    const submerged = isHeadUnderWater(mfBot);

    if (!runtime.surfacing) {
      if (!submerged || air > LOW_AIR) return;
      console.log(`[Breath] ${mfBot.username}: out of air, going up`);
      runtime.surfacing = true;
      mfBot.pathfinder.setGoal(null);
      replanAt = Date.now() + REPLAN_MS;
    }
    if (!submerged && air >= SAFE_AIR) return finish();
    if (submerged && Date.now() > replanAt) swimToAir();
    if (!mfBot.pathfinder.isMoving()) mfBot.setControlState('jump', true);
  });
}
