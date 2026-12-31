import { Bot as MineflayerBot } from 'mineflayer';
import type { Block } from 'prismarine-block';
import { Vec3 } from 'vec3';
import { gatesNear, isGateSpot, mineDoorsNear } from '../sites';
import type { Pilot } from '../steering/Pilot';
import { runtimeOf } from './navigation';

const CHECK_MS = 150;
/** Closer than this a bot is about to go through, or still in the way. */
const PASSING_RANGE = 1.9;
/** From across the moat it has to be open before the jump. */
const JUMPING_RANGE = 4;
const BODY_RANGE = 0.9;
const REACH = 5;
/** The server takes a moment to answer; acting again before that would undo it. */
const SETTLE_MS = 600;
/** For whoever is close to a gate of the mine to get through, before it is closed on them. */
const COURTESY_MS = 3_000;
/** The closest one opens it. When it does not, because it has work right there, the next one does. */
const TURN_MS = 450;

export function isGate(block: Block | null): boolean {
  return !!block && block.name.endsWith('_fence_gate');
}

/**
 * Opens the gate of the base for a bot that is walking through and closes it
 * behind the last one. Paths are planned as if gates were always open.
 */
export function watchGates(mfBot: MineflayerBot): void {
  const nextUseAt = new Map<string, number>();
  const openSince = new Map<string, number>();
  const turnAt = new Map<string, number>();
  /** Gates of the mine this bot was in, and has not closed yet. */
  const passed = new Set<string>();

  const check = (): void => {
    if (!mfBot.entity || mfBot.health <= 0) return;
    for (const spot of [...gatesNear(mfBot.entity.position, REACH), ...mineDoorsNear(mfBot.entity.position, REACH).map(({ gate }) => gate)]) {
      const key = spot.toString();
      const gate = mfBot.blockAt(spot);
      if (!gate || !isGate(gate)) continue;
      const isOpen = String(gate.getProperties().open) === 'true';
      if (!isOpen) {
        openSince.delete(key);
        passed.delete(key);
      } else {
        if (!openSince.has(key)) openSince.set(key, Date.now());
        if (isInside(spot, mfBot.entity.position)) passed.add(key);
      }
      if (Date.now() < (nextUseAt.get(key) ?? 0)) continue;
      // The avenues pass right next to theirs, and it is not for everybody on the way to another place
      const isGoingThrough = isGateSpot(spot) ? mfBot.pathfinder.isMoving() : (mfBot.pathfinder as unknown as Pilot).isHeadedThrough(spot);
      const isPassing = isInTheWay(spot, mfBot.entity.position) && isGoingThrough
        && !runtimeOf(mfBot).crossing; // the jump opens it by itself, and twice is closed again
      // Somebody next to it may be about to go through, and so may this bot while it looks for another way
      const isAwaited = !isGateSpot(spot) && Date.now() - openSince.get(key)! < COURTESY_MS
        && (others(mfBot).some(position => isInTheWay(spot, position)) || (!passed.has(key) && isInTheWay(spot, mfBot.entity.position)));
      const shouldUse = isOpen ? isClear(mfBot, spot) && (isGateSpot(spot) || (!isGoingThrough && !isAwaited)) : isPassing;
      if (!shouldUse) {
        turnAt.delete(key);
        continue;
      }
      // Two bots using it at once would leave it as it was, and two just as far would do so time after time
      if (!turnAt.has(key)) turnAt.set(key, Date.now() + TURN_MS * (1 + Math.random()));
      if (!isClosest(mfBot, spot) && Date.now() < turnAt.get(key)!) continue;
      turnAt.delete(key);
      nextUseAt.set(key, Date.now() + SETTLE_MS);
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
  return [mfBot.entity.position, ...others(mfBot)].every(position => !(isGateSpot(spot) ? isInTheWay(spot, position) : isInside(spot, position)));
}

function isInTheWay(spot: Vec3, position: Vec3): boolean {
  const isAcross = isGateSpot(spot) && position.x > spot.x + 1 && Math.abs(position.z - spot.z - 0.5) < 1.5;
  return distanceTo(spot, position) < (isAcross ? JUMPING_RANGE : PASSING_RANGE);
}

/** Past the gate of a mine every step counts: whoever is after the bot is right behind. */
function isInside(spot: Vec3, position: Vec3): boolean {
  return distanceTo(spot, position) < BODY_RANGE;
}

function isClosest(mfBot: MineflayerBot, spot: Vec3): boolean {
  const own = distanceTo(spot, mfBot.entity.position);
  return others(mfBot).every(position => distanceTo(spot, position) > own);
}
