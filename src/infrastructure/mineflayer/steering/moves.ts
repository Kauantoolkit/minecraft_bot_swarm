import { Vec3 } from 'vec3';
import { IMPOSSIBLE, Terrain } from './Terrain';

export type MoveKind = 'walk' | 'diagonal' | 'climb' | 'drop' | 'sink' | 'tower' | 'rise' | 'leap' | 'scale';

export interface Move {
  kind: MoveKind;
  from: Vec3;
  to: Vec3;
  /** Ticks it is expected to take. */
  cost: number;
}

/** Costs are ticks, so walking around, digging through and bridging over can be compared. */
export const WALK = 20 / 4.317;
export const RUN = 20 / 5.612;
const SWIM = 20 / 2.2;
const SNEAK = 20 / 1.3;
export const JUMP = 6;
const JUMP_PENALTY = 2;
const FLOATING_PENALTY = 3;
/** Only for getting out: nobody who can breathe goes under. */
const SUBMERGED_FACTOR = 3;
/** A current takes whoever is in it over the next edge. */
const CURRENT_FACTOR = 2;
/** Up one block of a ladder. */
const LADDER = 8.5;
/** Lining up, waiting for the gate and running. */
const LEAP = 40;
const TO_THE_EDGE = WALK * 0.8;
/** Falling 4 blocks starts to hurt. */
export const MAX_FALL = 3;
/** Digging with the eyes under water, and digging with nothing under the feet: each takes this many times as long. */
const DIG_FACTOR = 5;
const FALL_TICKS = [0, 5, 7.5, 9.5];

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const CORNERS = [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const;

type Visit = (kind: MoveKind, x: number, y: number, z: number, cost: number) => void;

/** Everything that can be done from a cell, with what it costs. */
export function movesFrom(terrain: Terrain, x: number, y: number, z: number, visit: Visit): void {
  const wetness = wetnessAt(terrain, x, y, z);
  const canBreathe = !isOverHead(terrain, x, y, z);
  const offer: Visit = (kind, tx, ty, tz, cost) => {
    if (cost >= IMPOSSIBLE) return;
    // Nobody dives: under the roof of a flooded cave there is no way up
    if (canBreathe && isOverHead(terrain, tx, ty, tz)) return;
    const total = cost + terrain.presence(tx, ty, tz);
    if (total < IMPOSSIBLE) visit(kind, tx, ty, tz, total);
  };
  for (const [dx, dz] of SIDES) {
    offer('walk', x + dx, y, z + dz, walk(terrain, x, y, z, dx, dz, wetness));
    offer('climb', x + dx, y + 1, z + dz, climb(terrain, x, y, z, dx, dz, wetness));
    drop(terrain, x, y, z, dx, dz, wetness, offer);
  }
  for (const [dx, dz] of CORNERS) offer('diagonal', x + dx, y, z + dz, diagonal(terrain, x, y, z, dx, dz, wetness));
  offer('sink', x, y - 1, z, sink(terrain, x, y, z, wetness));
  // Through the ceiling too: water does not go up, so the head comes out into a hole with air
  if (wetness > 0 && terrain.isWater(x, y + 1, z)) offer('rise', x, y + 1, z, SWIM + terrain.clearing(x, y + 2, z, wetness, true));
  else offer('tower', x, y + 1, z, tower(terrain, x, y, z, wetness));
  if (terrain.isLadder(x, y, z)) scale(terrain, x, y, z, offer);
  for (const to of terrain.leapsFrom(x, y, z)) {
    const canLand = terrain.isGround(to.x, to.y - 1, to.z) && terrain.isOpen(to.x, to.y, to.z) && terrain.isOpen(to.x, to.y + 1, to.z);
    if (canLand) offer('leap', to.x, to.y, to.z, LEAP);
  }
}

/** What a move costs now, which is how a path finds out that the world changed. */
export function costNow(terrain: Terrain, { kind, from, to }: Move): number {
  let cost = IMPOSSIBLE;
  movesFrom(terrain, from.x, from.y, from.z, (k, x, y, z, c) => {
    if (k === kind && x === to.x && y === to.y && z === to.z) cost = Math.min(cost, c);
  });
  return cost;
}

/** What has to be out of the way for a move, from the top, where gravel comes from. */
export function cellsToClear({ kind, from, to }: Move): Vec3[] {
  switch (kind) {
    case 'walk': return [to.offset(0, 1, 0), to];
    case 'climb': return [from.offset(0, 2, 0), to.offset(0, 1, 0), to];
    case 'drop': return [1, 0, -1].map(up => new Vec3(to.x, from.y + up, to.z));
    case 'sink': return [to];
    case 'tower': case 'rise': return [from.offset(0, 2, 0)];
    default: return [];
  }
}

/** Where a move needs a block under it, if it does. */
export function cellToFill({ kind, from, to }: Move): Vec3 | null {
  if (kind === 'walk' || kind === 'climb') return to.offset(0, -1, 0);
  return kind === 'tower' ? from : null;
}

/** With nothing there, whoever stands on it got there by placing one: that is how bridges and towers go on. */
function standsOnBlock(terrain: Terrain, x: number, y: number, z: number): boolean {
  return !terrain.isWater(x, y - 1, z) && !terrain.isSlab(x, y - 1, z);
}

/** Still water. What runs down a step is only as deep as the step. */
function isOverHead(terrain: Terrain, x: number, y: number, z: number): boolean {
  return terrain.isWater(x, y, z) && terrain.isWater(x, y + 1, z) && terrain.at(x, y + 1, z)!.isStill;
}

/** How many times longer digging takes from there, or 0 when it is dry. */
function wetnessAt(terrain: Terrain, x: number, y: number, z: number): number {
  if (!terrain.isWater(x, y, z)) return 0;
  return (isOverHead(terrain, x, y, z) ? DIG_FACTOR : 1) * (terrain.isGround(x, y - 1, z) ? 1 : DIG_FACTOR);
}

function wading(terrain: Terrain, x: number, y: number, z: number): number {
  if (!terrain.isWater(x, y, z)) return 0;
  return SWIM * (terrain.isWater(x, y + 1, z) ? SUBMERGED_FACTOR : 1) * (terrain.at(x, y, z)!.isStill ? 1 : CURRENT_FACTOR);
}

function walk(terrain: Terrain, x: number, y: number, z: number, dx: number, dz: number, wetness: number): number {
  const [tx, tz] = [x + dx, z + dz];
  const clearing = terrain.clearing(tx, y, tz, wetness) + terrain.clearing(tx, y + 1, tz, wetness, true);
  if (clearing >= IMPOSSIBLE) return IMPOSSIBLE;
  if (terrain.holds(tx, y - 1, tz)) {
    const swim = wading(terrain, tx, y, tz);
    if (swim > 0) return swim + clearing + (terrain.isGround(tx, y - 1, tz) ? 0 : FLOATING_PENALTY);
    return clearing > 0 ? WALK + clearing : RUN;
  }
  // A bridge: the body leans over the edge, so it has to stand on something
  if (!standsOnBlock(terrain, x, y, z) || terrain.isWater(tx, y, tz)) return IMPOSSIBLE;
  return SNEAK + clearing + terrain.placing(tx, y - 1, tz);
}

function climb(terrain: Terrain, x: number, y: number, z: number, dx: number, dz: number, wetness: number): number {
  const [tx, tz] = [x + dx, z + dz];
  // Not from half a block: the jump is too short
  if (terrain.isSlab(x, y - 1, z) && !terrain.isSlab(tx, y, tz)) return IMPOSSIBLE;
  if (terrain.at(x, y + 3, z)?.falls && !terrain.isOpen(x, y + 2, z)) return IMPOSSIBLE; // it would come down on the head
  let cost = Math.max(JUMP, WALK) + JUMP_PENALTY + wading(terrain, x, y, z);
  if (!terrain.isGround(tx, y, tz)) {
    if (terrain.isWater(tx, y, tz) || !leansOnSomething(terrain, tx, y, tz, x, z)) return IMPOSSIBLE;
    cost += terrain.placing(tx, y, tz);
  }
  return cost + terrain.clearing(x, y + 2, z, wetness)
    + terrain.clearing(tx, y + 1, tz, wetness) + terrain.clearing(tx, y + 2, tz, wetness, true);
}

function leansOnSomething(terrain: Terrain, x: number, y: number, z: number, ownX: number, ownZ: number): boolean {
  return terrain.isGround(x, y - 1, z)
    || SIDES.some(([dx, dz]) => (x + dx !== ownX || z + dz !== ownZ) && terrain.isGround(x + dx, y, z + dz));
}

function drop(terrain: Terrain, x: number, y: number, z: number, dx: number, dz: number, wetness: number, offer: Visit): void {
  const [tx, tz] = [x + dx, z + dz];
  const clearing = terrain.clearing(tx, y - 1, tz, wetness) + terrain.clearing(tx, y, tz, wetness) + terrain.clearing(tx, y + 1, tz, wetness, true);
  if (clearing >= IMPOSSIBLE) return;
  for (let fall = 1; fall <= MAX_FALL; fall++) {
    const ty = y - fall;
    if (!terrain.isOpen(tx, ty, tz) && fall > 1) return;
    if (terrain.holds(tx, ty - 1, tz)) {
      if (fall > 1 && terrain.isSlab(tx, ty - 1, tz)) return;
      return offer('drop', tx, ty, tz, TO_THE_EDGE + FALL_TICKS[fall] + clearing + wading(terrain, tx, ty, tz));
    }
  }
}

function diagonal(terrain: Terrain, x: number, y: number, z: number, dx: number, dz: number, wetness: number): number {
  const [tx, tz] = [x + dx, z + dz];
  if (!terrain.holds(tx, y - 1, tz)) return IMPOSSIBLE;
  for (const [cx, cz] of [[tx, tz], [x, tz], [tx, z]]) {
    if (!terrain.isOpen(cx, y, cz) || !terrain.isOpen(cx, y + 1, cz)) return IMPOSSIBLE;
    if (terrain.presence(cx, y, cz) >= IMPOSSIBLE || terrain.at(cx, y - 1, cz)?.isLava) return IMPOSSIBLE;
  }
  const swim = wading(terrain, tx, y, tz);
  return (swim || (wetness > 0 ? SWIM : RUN)) * Math.SQRT2;
}

function sink(terrain: Terrain, x: number, y: number, z: number, wetness: number): number {
  if (wetness > 0 || !terrain.isGround(x, y - 2, z)) return IMPOSSIBLE; // straight down only onto something it sees
  return FALL_TICKS[1] + terrain.clearing(x, y - 1, z, wetness);
}

/** All the way up a ladder and off it, over the block it hangs from: nobody stops half way. */
function scale(terrain: Terrain, x: number, y: number, z: number, offer: Visit): void {
  let top = y;
  while (terrain.isLadder(x, top + 1, z)) top++;
  if (!terrain.isOpen(x, top + 1, z) || !terrain.isOpen(x, top + 2, z)) return;
  for (const [dx, dz] of SIDES) {
    const [tx, tz] = [x + dx, z + dz];
    if (!terrain.isGround(tx, y, tz) || !terrain.isGround(tx, top, tz)) continue;
    if (terrain.isOpen(tx, top + 1, tz) && terrain.isOpen(tx, top + 2, tz)) offer('scale', tx, top + 1, tz, LADDER * (top + 1 - y) + WALK);
  }
}

function tower(terrain: Terrain, x: number, y: number, z: number, wetness: number): number {
  if (wetness > 0 || !standsOnBlock(terrain, x, y, z)) return IMPOSSIBLE;
  if (terrain.at(x, y + 3, z)?.falls && !terrain.isOpen(x, y + 2, z)) return IMPOSSIBLE;
  return JUMP + JUMP_PENALTY + terrain.placing(x, y, z) + terrain.clearing(x, y + 2, z, wetness);
}
