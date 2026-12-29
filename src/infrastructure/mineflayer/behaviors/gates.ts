import { Bot as MineflayerBot } from 'mineflayer';
import type { Block } from 'prismarine-block';
import { Vec3 } from 'vec3';
import { gatesNear } from '../sites';
import { runtimeOf } from './navigation';

const CHECK_MS = 150;
/** Closer than this a bot is about to go through, or still in the way. */
const PASSING_RANGE = 1.9;
/** From across the moat it has to be open before the jump. */
const JUMPING_RANGE = 4;
const REACH = 5;
/** The server takes a moment to answer; acting again before that would undo it. */
const SETTLE_MS = 600;

export function isGate(block: Block | null): boolean {
  return !!block && block.name.endsWith('_fence_gate');
}

/**
 * Opens the gate of the base for a bot that is walking through and closes it
 * behind the last one. Paths are planned as if gates were always open.
 */
export function watchGates(mfBot: MineflayerBot): void {
  const nextUseAt = new Map<string, number>();

  const check = (): void => {
    if (!mfBot.entity || mfBot.health <= 0) return;
    for (const spot of gatesNear(mfBot.entity.position, REACH)) {
      const gate = mfBot.blockAt(spot);
      if (!gate || !isGate(gate) || Date.now() < (nextUseAt.get(spot.toString()) ?? 0)) continue;
      const isOpen = String(gate.getProperties().open) === 'true';
      const isPassing = isInTheWay(spot, mfBot.entity.position) && mfBot.pathfinder.isMoving()
        && !runtimeOf(mfBot).crossing; // the jump opens it by itself, and twice is closed again
      const shouldUse = isOpen ? isClear(mfBot, spot) : isPassing;
      // Two bots using it at once would leave it as it was
      if (!shouldUse || !isClosest(mfBot, spot)) continue;
      nextUseAt.set(spot.toString(), Date.now() + SETTLE_MS);
      mfBot.activateBlock(gate).catch(() => {});
    }
  };
  const timer = setInterval(check, CHECK_MS);
  mfBot.once('end', () => clearInterval(timer));
}

function distanceTo(spot: Vec3, position: Vec3): number {
  return spot.offset(0.5, 0, 0.5).distanceTo(position);
}

function others(mfBot: MineflayerBot): Vec3[] {
  return Object.values(mfBot.entities).filter(e => e.type === 'player' && e !== mfBot.entity).map(e => e.position);
}

function isClear(mfBot: MineflayerBot, spot: Vec3): boolean {
  return [mfBot.entity.position, ...others(mfBot)].every(position => !isInTheWay(spot, position));
}

function isInTheWay(spot: Vec3, position: Vec3): boolean {
  const isAcross = position.x > spot.x + 1 && Math.abs(position.z - spot.z - 0.5) < 1.5;
  return distanceTo(spot, position) < (isAcross ? JUMPING_RANGE : PASSING_RANGE);
}

function isClosest(mfBot: MineflayerBot, spot: Vec3): boolean {
  const own = distanceTo(spot, mfBot.entity.position);
  return others(mfBot).every(position => distanceTo(spot, position) > own);
}
