import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { GROUNDS_RADIUS } from '../../domain/value-objects/BasePlan';
import { siteNear } from './sites';

/** Part of a tree, which stands on the ground and is not the ground. */
const TREE = /_(leaves|log|wood)$|mushroom|^bamboo/;
const LIQUIDS = new Set(['water', 'lava', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass', 'bubble_column']);
/** Of lakes and icebergs. It holds a bot, and there is nothing to dig under it. */
const ICE = /(^|_)ice$/;
/** Falls into whatever is dug next to it, so none of it can stay. */
const LOOSE = /sand$|^gravel$/;
/** Below the sea there is only the bottom of ravines and caves open to the sky. */
const LOWEST_LAND = 60;
/** How deep a path may cut into the ground. */
const STEP_CUT = 3;
const SECTION = 16;

export interface Ground {
  /** Height of the block one stands on. */
  y: number;
  isLiquid: boolean;
  hasTree: boolean;
}

interface Column { minY: number; sections: Array<{ solidBlockCount?: number } | null | undefined> }
type Registry = { blocksByStateId: Record<number, { name: string; boundingBox: string }> };

/**
 * The ground of a column, looked for from the sky down. Looking around the
 * height of a bot instead takes the ceiling of a cave, or solid rock, for land.
 * Null where the world is not loaded.
 */
export function groundAt(mfBot: MineflayerBot, x: number, z: number): Ground | null {
  const world = mfBot.world as unknown as {
    getColumn(chunkX: number, chunkZ: number): Column | null;
    getBlockStateId(at: Vec3): number;
  };
  const column = world.getColumn(Math.floor(x / SECTION), Math.floor(z / SECTION));
  if (!column) return null;
  const { blocksByStateId } = mfBot.registry as unknown as Registry;

  let hasTree = false;
  for (let i = column.sections.length - 1; i >= 0; i--) {
    if (!column.sections[i] || column.sections[i]!.solidBlockCount === 0) continue;
    const bottom = column.minY + i * SECTION;
    for (let y = bottom + SECTION - 1; y >= bottom; y--) {
      const block = blocksByStateId[world.getBlockStateId(new Vec3(x, y, z))];
      if (!block) continue;
      if (LIQUIDS.has(block.name)) return { y, isLiquid: true, hasTree };
      if (TREE.test(block.name)) { hasTree ||= !block.name.endsWith('_leaves'); continue; }
      if (block.boundingBox === 'block') return { y, isLiquid: false, hasTree };
    }
  }
  return null;
}

/**
 * What there is to dig into under the ground: null when there is a lake, frozen
 * or not, and otherwise how many of the blocks have to be put there: a cave, or sand.
 */
export function hollowsUnder(mfBot: MineflayerBot, x: number, y: number, z: number, depth: number): number | null {
  const { blocksByStateId } = mfBot.registry as unknown as Registry;
  let hollows = 0;
  for (let i = 0; i < depth; i++) {
    const block = blocksByStateId[mfBot.world.getBlockStateId(new Vec3(x, y - i, z)) as unknown as number];
    if (!block || LIQUIDS.has(block.name) || ICE.test(block.name)) return null;
    if (block.boundingBox !== 'block' || LOOSE.test(block.name)) hollows++;
  }
  return hollows;
}

/** On the ground or above it, and not at the bottom of a chasm. */
export function isOutdoors(mfBot: MineflayerBot, at: Vec3, ground = groundAt(mfBot, at.x, at.z)): boolean {
  // Whoever swims has the feet under the surface
  return !!ground && at.y >= LOWEST_LAND && at.y >= ground.y - (ground.isLiquid ? 1 : 0);
}

/** Within the walls of a base, which can have a roof. */
function isAtHome(at: Vec3): boolean {
  const site = siteNear(at, GROUNDS_RADIUS);
  return !!site && at.y >= site.center.y - 1;
}

const outdoorBots = new WeakSet<MineflayerBot>();

/** While it lasts, no path of this bot goes down into a cave. */
export function stayOutdoors(mfBot: MineflayerBot, isOn: boolean): void {
  if (isOn) outdoorBots.add(mfBot); else outdoorBots.delete(mfBot);
}

/** Tells which cells are off limits for the next path. One that is already in a cave may go through it, but never further down. */
export function caveCheck(mfBot: MineflayerBot): (cell: Vec3) => boolean {
  const feet = mfBot.entity?.position.floored();
  if (!outdoorBots.has(mfBot) || !feet) return () => false;
  const lowest = isOutdoors(mfBot, feet) || isAtHome(feet) ? Infinity : feet.y - 1;
  const grounds = new Map<string, Ground | null>();
  return cell => {
    if (cell.y >= lowest) return false;
    const key = `${cell.x},${cell.z}`;
    let ground = grounds.get(key);
    if (ground === undefined) grounds.set(key, ground = groundAt(mfBot, cell.x, cell.z));
    // A step cut into a steep slope is still outside
    const isInside = cell.y < LOWEST_LAND || !isOutdoors(mfBot, cell.offset(0, STEP_CUT, 0), ground ?? null);
    return !!ground && isInside && !isAtHome(cell);
  };
}
