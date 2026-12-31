import { Bot as MineflayerBot } from 'mineflayer';
import type { Block } from 'prismarine-block';
import { Vec3 } from 'vec3';
import { FILLERS } from '../../../domain/value-objects/CarryPolicy';
import { isBuiltGround, isWayIn } from '../sites';
import { sleep } from './navigation';

const REPLACEABLE = new Set(['air', 'cave_air', 'short_grass', 'grass', 'fern', 'dead_bush', 'snow']);

export function isFree(block: Block | null): boolean {
  return block !== null && REPLACEABLE.has(block.name);
}

/** Flowers, petals and tall grass: nothing goes over them, but a touch takes them away. */
function isPlant(block: Block | null): boolean {
  return block !== null && block.boundingBox === 'empty' && block.hardness === 0 && !/torch|fire|rail|redstone|tripwire/.test(block.name);
}

/** Has to come before placing anything where flowers can be. */
export async function clearPlant(mfBot: MineflayerBot, cell: Vec3): Promise<void> {
  const block = mfBot.blockAt(cell);
  if (block && isPlant(block)) await mfBot.dig(block, true).catch(() => {});
}

export function isSolid(block: Block | null): boolean {
  return block !== null && block.boundingBox === 'block';
}


/** To stand on, because these fall when there is nothing under them. */
export const STEPS = [...FILLERS, 'sand', 'red_sand', 'gravel'];

const HAND_MS = 500;

/**
 * Waits for the server to take what was placed out of the hand. The block shows
 * up first, and until then the last one of a stack still seems to be there: the
 * next was placed with an empty hand, and five seconds went by waiting for it.
 */
export async function settleHand(mfBot: MineflayerBot, before: number): Promise<void> {
  const deadline = Date.now() + HAND_MS;
  while ((mfBot.heldItem?.count ?? 0) >= before && Date.now() < deadline) await sleep(10);
}

/** Closes a cell, with plain earth or stone unless told otherwise. Returns false when the bot has none or cannot reach. */
export async function fillCell(mfBot: MineflayerBot, cell: Vec3, blocks = FILLERS): Promise<boolean> {
  if (isWayIn(cell)) return false;
  for (const [x, y, z] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
    const support = mfBot.blockAt(cell.offset(x, y, z));
    if (!support || !isSolid(support)) continue;
    const item = mfBot.inventory.items().find(i => blocks.includes(i.name));
    if (!item) return false;
    await clearPlant(mfBot, cell);
    // Nothing goes over a torch either, and here it is the hole that has to go
    const inside = mfBot.blockAt(cell);
    if (inside && /torch$/.test(inside.name)) await mfBot.dig(inside, true).catch(() => {});
    await mfBot.equip(item, 'hand');
    const held = item.count;
    await mfBot.placeBlock(support, new Vec3(-x, -y, -z)).catch(() => {});
    if (!isSolid(mfBot.blockAt(cell))) continue;
    await settleHand(mfBot, held);
    return true;
  }
  return false;
}

/** Spots around the bot where a block fits: free, on solid ground, nobody standing there. */
function* spotsAround(mfBot: MineflayerBot, needsFreeTop: boolean): Generator<Vec3> {
  const feet = mfBot.entity.position.floored();
  const occupied = new Set(
    Object.values(mfBot.entities)
      .filter(e => e.type === 'player' || e.type === 'mob')
      .flatMap(e => [e.position.floored().toString(), e.position.floored().offset(0, 1, 0).toString()]),
  );

  for (const dy of [0, -1, 1]) {
    for (const radius of [1, 2, 3]) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
          const spot = feet.offset(dx, dy, dz);
          // The bot's hitbox can overlap a neighbour block when it is off-center
          if (spot.offset(0.5, 0, 0.5).xzDistanceTo(mfBot.entity.position) < 1) continue;
          // Not the gate or the stairs. Anywhere else in the base it can be: it goes back in the bag right after
          if (occupied.has(spot.toString()) || isWayIn(spot)) continue;
          const current = mfBot.blockAt(spot);
          if (!(isFree(current) || isPlant(current)) || !isSolid(mfBot.blockAt(spot.offset(0, -1, 0)))) continue;
          if (needsFreeTop && !isFree(mfBot.blockAt(spot.offset(0, 1, 0)))) continue;
          yield spot;
        }
      }
    }
  }
}

/** At the bottom of a narrow hole there is no room for anything: digs into one of the walls. */
async function openNiche(mfBot: MineflayerBot): Promise<void> {
  const feet = mfBot.entity.position.floored();
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const wall = mfBot.blockAt(feet.offset(x, 0, z));
    if (!wall || !isSolid(wall) || !isSolid(mfBot.blockAt(feet.offset(x, -1, z)))) continue;
    if (!mfBot.canDigBlock(wall) || isBuiltGround(wall.position)) continue;
    const tool = mfBot.pathfinder.bestHarvestTool(wall);
    if (tool) await mfBot.equip(tool, 'hand');
    await mfBot.dig(wall, true);
    return;
  }
}

/** Places an item from the inventory on the ground nearby and returns the placed block. */
export async function placeNearby(mfBot: MineflayerBot, itemName: string): Promise<Block> {
  const needsFreeTop = itemName.endsWith('chest'); // or it would not open
  if (!needsFreeTop && spotsAround(mfBot, false).next().done) await openNiche(mfBot);

  let attempts = 0;
  for (const spot of spotsAround(mfBot, needsFreeTop)) {
    const item = mfBot.inventory.items().find(i => i.name === itemName);
    if (!item) throw new Error(`No ${itemName} in inventory`);
    await clearPlant(mfBot, spot);
    await mfBot.equip(item, 'hand');
    try {
      await mfBot.placeBlock(mfBot.blockAt(spot.offset(0, -1, 0))!, new Vec3(0, 1, 0));
    } catch {
      // The confirmation can be lost even when the block was placed; check below
    }
    const placed = mfBot.blockAt(spot);
    if (placed?.name === itemName) return placed;
    if (++attempts >= 4) break;
  }
  throw new Error(`No room to place ${itemName}`);
}
