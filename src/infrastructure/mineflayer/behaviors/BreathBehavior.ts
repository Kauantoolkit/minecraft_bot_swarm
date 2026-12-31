import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { createMovements } from '../physics/PhysicsPatch';
import { isInDeepWater, runtimeOf } from './navigation';

/** Out of 20, with some 10 seconds left: getting out may take digging, which is slow under water. */
const LOW_AIR = 14;
/** Whoever works in the moat goes under all the time, and is always near the edge. */
const LOW_AIR_IN_MOAT = 8;
const SAFE_AIR = 16;
const FULL_AIR = 20;
/** Where an entity keeps its air, in ticks, and how many of them make one of the 20. */
const AIR_KEY = 1;
const TICKS_PER_AIR = 15;
const EYE_HEIGHT = 1.62;
const WATERY = /^(water|bubble_column|seagrass|tall_seagrass|kelp|kelp_plant)$/;
const AROUND_HEAD = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => new Vec3(x, y, z));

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

/** Wherever the head is out of the water, also in a hole it digs into the ceiling of a flooded cave. */
class GoalBreathe extends goals.Goal {
  constructor(private readonly mfBot: MineflayerBot) { super(); }

  heuristic(): number { return 0; }

  isEnd({ x, y, z }: { x: number; y: number; z: number }): boolean {
    const head = new Vec3(x, y + 1, z);
    if (this.isWater(head)) return false;
    // Still rock: it only holds air if no water runs into it
    return this.mfBot.blockAt(head, false)?.boundingBox === 'empty' || !AROUND_HEAD.some(side => this.isWater(head.plus(side)));
  }

  private isWater(cell: Vec3): boolean {
    const block = this.mfBot.blockAt(cell, false);
    return !block || WATERY.test(block.name) || String(block.getProperties().waterlogged) === 'true';
  }
}

/**
 * Brings the bot up for air before it drowns, whatever it is doing. While it
 * lasts, tasks and combat keep their hands off the controls.
 */
export function watchBreath(mfBot: MineflayerBot): void {
  const runtime = runtimeOf(mfBot);
  // Not oxygenLevel: the library fills that in with the air of whoever is around
  let air = FULL_AIR;
  mfBot._client.on('entity_metadata', ({ entityId, metadata }: { entityId: number; metadata: Array<{ key: number; value: unknown }> }) => {
    if (entityId !== mfBot.entity?.id) return;
    const own = metadata.find(({ key }) => key === AIR_KEY);
    if (own) air = Math.round(Number(own.value) / TICKS_PER_AIR);
  });

  const finish = (): void => {
    runtime.surfacing = false;
    mfBot.setControlState('jump', false);
    mfBot.pathfinder.setGoal(null);
  };

  const swimToAir = (): void => {
    mfBot.pathfinder.setMovements(createMovements(mfBot));
    mfBot.pathfinder.setGoal(new GoalBreathe(mfBot));
  };

  // A new body has all its air, but the server never says so. Going up for air on dry
  // land, a bot that had drowned would neither fight nor run until the next swim
  mfBot.on('spawn', () => {
    air = FULL_AIR;
    if (runtime.surfacing) finish();
  });

  mfBot.on('physicsTick', () => {
    if (!mfBot.entity?.position || mfBot.health <= 0) {
      runtime.surfacing = false;
      return;
    }
    const submerged = isHeadUnderWater(mfBot);

    if (!runtime.surfacing) {
      if (!submerged || air > (runtime.workingInMoat ? LOW_AIR_IN_MOAT : LOW_AIR)) return;
      console.log(`[Breath] ${mfBot.username}: out of air, going up`);
      runtime.surfacing = true;
      swimToAir();
    }
    if (!submerged && air >= SAFE_AIR) return finish();
    if (submerged && !mfBot.pathfinder.goal) swimToAir();
    if (!mfBot.pathfinder.isMoving()) mfBot.setControlState('jump', true);
  });
}
