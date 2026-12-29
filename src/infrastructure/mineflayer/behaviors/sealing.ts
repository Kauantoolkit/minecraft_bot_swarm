import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { goals } from 'mineflayer-pathfinder';
import { goTo, sleep } from './navigation';
import { fillCell, isSolid } from './placement';

const NEIGHBOURS = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
const LIQUIDS = new Set(['water', 'lava']);
/** Water only runs down and to the sides, so that is where it comes from. */
const UPSTREAM = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
const REACH = 3;
/** What is left of a stream after it is cut takes a while to run off. */
const DRAINING_MS = 8_000;
/** One plug can be what the next one goes against. */
const MAX_PASSES = 3;

export function isLiquid(mfBot: MineflayerBot, cell: Vec3): boolean {
  return LIQUIDS.has(mfBot.blockAt(cell)?.name ?? '');
}

/**
 * A cell of the same work where the cave gets in: the next step, or the side
 * of the staircase nobody has dug yet. It is closed too, and dug out again when
 * its turn comes. Left open, monsters came up through it from the cave.
 */
export function isLeaking(mfBot: MineflayerBot, cell: Vec3, isOwn: (cell: Vec3) => boolean): boolean {
  if (isSolid(mfBot.blockAt(cell))) return false;
  return NEIGHBOURS.some(([x, y, z]) => {
    const beyond = cell.offset(x, y, z);
    const block = mfBot.blockAt(beyond);
    return !!block && !isOwn(beyond) && !isSolid(block);
  });
}

/**
 * Every hole around some cells, the floor first: water and lava, or a cave
 * monsters would come in from. `isOwn` tells what is part of the same work and
 * stays open, except to a liquid.
 */
export function openingsAround(mfBot: MineflayerBot, cells: Vec3[], isOwn: (cell: Vec3) => boolean): Vec3[] {
  const openings = new Map<string, Vec3>();
  for (const cell of cells) if (isLiquid(mfBot, cell)) openings.set(cell.toString(), cell);
  for (const [x, y, z] of NEIGHBOURS) {
    for (const cell of cells) {
      const next = cell.offset(x, y, z);
      const block = mfBot.blockAt(next);
      if (!block || cells.some(other => other.equals(next))) continue;
      if (isOwn(next) ? isLiquid(mfBot, next) : !isSolid(block)) openings.set(next.toString(), next);
    }
  }
  return [...openings.values()];
}

/**
 * Makes a step solid where the staircase runs into a cave. In the open there is
 * nothing to put its floor and its walls against, so first the step itself is
 * filled, from the one above, and later dug out like in any other place.
 */
export async function shoreUp(mfBot: MineflayerBot, feet: Vec3): Promise<void> {
  for (const height of [0, -1, 1, 2]) {
    const cell = feet.offset(0, height, 0);
    if (!isSolid(mfBot.blockAt(cell))) await fillCell(mfBot, cell);
  }
}

/**
 * Where the water in these cells gets into the staircase, which can be many
 * steps up: what is running is only the end of it. Closing it down there means
 * closing the staircase, and as soon as the step is dug again it is back.
 */
export function inletsOf(mfBot: MineflayerBot, cells: Vec3[], isStairs: (cell: Vec3) => boolean): Vec3[] {
  const inlets = new Map<string, Vec3>();
  const seen = new Set(cells.map(String));
  const queue = cells.filter(cell => isLiquid(mfBot, cell));
  for (const cell of queue) {
    if (isStill(mfBot, cell)) inlets.set(cell.toString(), cell);
    for (const [x, y, z] of UPSTREAM) {
      const next = cell.offset(x, y, z);
      if (seen.has(next.toString()) || !isLiquid(mfBot, next)) continue;
      seen.add(next.toString());
      if (isStairs(next)) queue.push(next);
      else inlets.set(next.toString(), next);
    }
  }
  return [...inlets.values()].sort((a, b) => b.y - a.y);
}

/** Cuts the water off where it gets in and lets the rest run off. Returns how many blocks it took. */
export async function cutOff(mfBot: MineflayerBot, cells: Vec3[], isStairs: (cell: Vec3) => boolean): Promise<number> {
  let placed = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const inlets = inletsOf(mfBot, cells, isStairs);
    if (inlets.length === 0) break;
    const before = placed;
    for (const inlet of inlets) {
      if (mfBot.entity.position.distanceTo(inlet) > REACH) await goTo(mfBot, new goals.GoalNear(inlet.x, inlet.y, inlet.z, REACH), 15_000);
      if (await fillCell(mfBot, inlet)) placed++;
    }
    if (placed === before) break;
    const deadline = Date.now() + DRAINING_MS;
    while (cells.some(cell => isLiquid(mfBot, cell)) && inletsOf(mfBot, cells, isStairs).length === 0 && Date.now() < deadline) await sleep(250);
  }
  return placed;
}

function isStill(mfBot: MineflayerBot, cell: Vec3): boolean {
  return Number(mfBot.blockAt(cell)?.getProperties().level) === 0;
}

/** Closes the holes around some cells. Returns how many blocks it took, or fails with a liquid still about to come in. */
export async function sealAround(mfBot: MineflayerBot, cells: Vec3[], isOwn: (cell: Vec3) => boolean): Promise<number> {
  let placed = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = placed;
    for (const cell of openingsAround(mfBot, cells, isOwn)) if (await fillCell(mfBot, cell)) placed++;
    if (placed === before) break;
  }
  const leak = openingsAround(mfBot, cells, isOwn).find(cell => isLiquid(mfBot, cell));
  if (leak) throw new Error(`Could not close ${mfBot.blockAt(leak)?.name} off at (${leak.x}, ${leak.y}, ${leak.z})`);
  return placed;
}
