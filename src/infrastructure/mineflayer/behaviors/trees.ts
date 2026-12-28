import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { countWhere, isLog } from '../../../domain/value-objects/CarryPolicy';
import { isOutdoors } from '../surface';
import { STEPS } from './placement';

const AROUND = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
/** From the ground to the leaves, in the tallest trees that grow on their own. */
const TRUNK_HEIGHT = 12;
const EYES = 1.62;
/** From the eyes to the middle of the block, with a little to spare. */
const ARM = 4.3;
/** How far up from the feet a log can still be cut. */
const REACH_UP = Math.floor(EYES + ARM - 0.5);
/** Whoever is this close to a trunk is working on it, or about to. */
const WORKPLACE = 10;
/** Closer than this to each other, both are at the tree. */
const TIE = 1.5;

/**
 * Whether a log is part of a tree: following the trunk up there are leaves,
 * also when somebody already took a piece from the middle. Shipwrecks, houses
 * and old mines far below are made of logs too.
 */
export function isTrunk(mfBot: MineflayerBot, log: Vec3): boolean {
  const nameAt = (at: Vec3) => mfBot.blockAt(at)?.name ?? '';
  for (let height = 0; height < TRUNK_HEIGHT; height++) {
    const at = log.offset(0, height, 0);
    if (!isLog(nameAt(at)) && nameAt(at) !== 'air') return false;
    // Seen through the rock, from a cave or into one, it is no use to anybody
    if (AROUND.some(([x, y, z]) => nameAt(at.offset(x, y, z)).endsWith('_leaves'))) return isOutdoors(mfBot, log);
  }
  return false;
}

/** From the ground, or with `climbs` also from on top of the blocks the bot carries. */
export function canCut(mfBot: MineflayerBot, log: Vec3, climbs = true): boolean {
  // The stone is for the base
  const steps = climbs ? countWhere(mfBot.inventory.items(), name => STEPS.includes(name) && name !== 'cobblestone') : 0;
  for (let height = 0; height <= REACH_UP + steps; height++) {
    const under = mfBot.blockAt(log.offset(0, -height - 1, 0));
    if (under?.boundingBox === 'block' && !isLog(under.name) && !under.name.endsWith('_leaves')) return true;
  }
  return false;
}

/** Two at the same tree get in each other's way: it belongs to whoever is closer. */
export function isTaken(mfBot: MineflayerBot, log: Vec3): boolean {
  const own = mfBot.entity.position.xzDistanceTo(log);
  return Object.values(mfBot.entities).some(other => {
    if (other.type !== 'player' || other.id === mfBot.entity.id || Math.abs(other.position.y - log.y) > WORKPLACE) return false;
    // On top of the tree nobody cuts it: it is there by accident, and cutting the tree helps it down
    if (other.position.y > log.y + REACH_UP) return false;
    const distance = other.position.xzDistanceTo(log);
    if (distance > WORKPLACE) return false;
    if (Math.abs(distance - own) < TIE) return (other.username ?? '') < mfBot.username;
    return distance < own;
  });
}

const SURFACE_SEARCH = 12;

/** Whether there is a river or a lake on the straight way to a place. */
export function isAcrossWater(mfBot: MineflayerBot, to: Vec3): boolean {
  const from = mfBot.entity.position;
  const steps = Math.floor(from.xzDistanceTo(to) / 2);
  let wet = 0;
  for (let i = 1; i < steps; i++) {
    const at = from.plus(to.minus(from).scaled(i / steps)).floored();
    for (let y = SURFACE_SEARCH; y > -SURFACE_SEARCH; y--) {
      const name = mfBot.blockAt(at.offset(0, y, 0), false)?.name ?? 'air';
      if (name === 'air' || isLog(name) || name.endsWith('_leaves')) continue;
      if (name === 'water') wet++;
      break;
    }
  }
  return wet >= 2; // a puddle is nothing
}

/** Anywhere the block can be dug from, instead of right next to it. */
export class GoalWithinReach extends goals.GoalGetToBlock {
  heuristic(node: { x: number; y: number; z: number }): number {
    return Math.max(0, this.distanceFrom(node) - ARM);
  }

  isEnd(node: { x: number; y: number; z: number }): boolean {
    return this.distanceFrom(node) <= ARM;
  }

  private distanceFrom(node: { x: number; y: number; z: number }): number {
    return Math.hypot(node.x - this.x, node.y + EYES - this.y - 0.5, node.z - this.z);
  }
}
