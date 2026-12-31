import { Vec3 } from 'vec3';

/**
 * Where everything goes in a base. The center is where the feet of a bot
 * standing in the middle of the yard are. Whoever builds follows this, and
 * nobody else digs or leaves blocks there.
 */
export interface BaseSite {
  center: Vec3;
  /** The level of the mine to work at, when it is not the deepest. */
  mineDepth?: number;
  /** Every level that has been dug at. */
  mineLevels?: number[];
}

interface Position { x: number; y: number; z: number }
type MineSite = { center: Position; mineDepth?: number; mineLevels?: number[] };

export const YARD_RADIUS = 5;
/** The ceiling of the yard, and the floor of the storeroom over it. */
export const FLOOR_HEIGHT = 3;
/** The roof of the storeroom. */
export const ATTIC_HEIGHT = 7;
export const YARD_HEIGHT = ATTIC_HEIGHT + 2;
/** The outer and the inner side of the staircase, and of the tunnel it ends in. */
export const MINE_LANES = 2;
/** How far from the pillar in the middle the staircase goes. */
const SHAFT_RADIUS = 2;
/** Each of the four arms of a turn goes this much down. */
const ARM_FALL = 2;
const TURN_FALL = ARM_FALL * 4;
const TUNNEL_LENGTH = 240;
/** At the bottom, one tunnel to each side every so many blocks: far enough apart to not see the same ore. */
const GALLERY_PAIRS = 12;
const FIRST_GALLERY = 8;
const GALLERY_SPACING = 14;
const GALLERY_LENGTH = 40;
export const GALLERIES = GALLERY_PAIRS * 2;

export const WALL_RADIUS = YARD_RADIUS + 1;
const MOAT_WIDTH = 2;
export const MOAT_DEPTH = 3;
/** The last blocks of the base, on the outer side of the moat. */
export const GROUNDS_RADIUS = WALL_RADIUS + MOAT_WIDTH;
/** Two side by side, so that one goes out while another comes in. */
const GATE_LANES = [0, 1];

const PROTECTED_RADIUS = GROUNDS_RADIUS;
/** The current of water dies out after this many blocks, unless it falls. */
/**
 * How far from a spring the moat goes one block down. Water runs straight for a
 * fall four blocks away or less, so with the first one any closer it would never
 * turn into the strip along the wall. From a fall it covers both strips anyway.
 */
const FALLS = [7, 13];
const MAX_FALLS = FALLS.length;
/** Down to the floor of the rooms the moat is watched from. */
const PROTECTED_DEPTH = MOAT_DEPTH + MAX_FALLS + 2;
/** Where iron is most common. From here on the mine goes straight ahead. */
const DEEPEST = 16;
const HEADROOM = 3;
/** Where a gate goes: with a block over it, nothing fits through the half block that is left. */
const DOORWAY = 2;
const ARM_LENGTH = 3;
/** How far from what the colony dug a bot can end up after an ore. */
const CAVE_REACH = 10;
/** Its tunnels go out under the moat and the channel of its water. */
const SHALLOWEST = 24;

const SIDES = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)];

/** The halves of the chests that go first, and the ones bots go by. */
export function chestSpots(center: Vec3): Vec3[] {
  const yard = [-4, 4].flatMap(z => [0, -2, 2, -4, 4].map(x => center.offset(x, 0, z)));
  const storeroom = [0, 3, -5].flatMap(z => [2, -1, 4, -3].map(x => center.offset(x, FLOOR_HEIGHT + 1, z)));
  return [...yard, ...storeroom];
}

/**
 * The other halves, in the same order. In the yard each row grows away from the
 * end where the stairs to the kill room behind it start (see Waterworks).
 */
export function chestHalves(center: Vec3): Vec3[] {
  return chestSpots(center).map(spot => spot.offset(spot.y === center.y && spot.z < center.z ? 1 : -1, 0, 0));
}

export function tableSpot(center: Vec3): Vec3 { return center.offset(-4, 0, 1); }
/** The first is made as soon as there is stone, and the others when everybody has tools. */
export function furnaceSpots(center: Vec3): Vec3[] { return [-1, 0, -2, -3].map(z => center.offset(-4, 0, z)); }

/** With one in each corner no monster spawns in there. */
export function torchSpots(center: Vec3): Vec3[] {
  return [0, FLOOR_HEIGHT + 1].flatMap(y => [[-5, -5], [5, -5], [-5, 5], [5, 5]].map(([x, z]) => center.offset(x, y, z)));
}

/** Along the chests across from the gate side. A second flight would cut the yard in two around the mine. */
const FLIGHT_AT = -YARD_RADIUS + 2;
const FIRST_STEP = 4;

/** The steps up to the storeroom, solid down to the ground. The last one is the floor itself. */
export function flightCells(center: Vec3): Vec3[] {
  return Array.from({ length: FLOOR_HEIGHT }, (_, i) =>
    Array.from({ length: i + 1 }, (_, y) => center.offset(FIRST_STEP - i, y, FLIGHT_AT))).flat();
}

/** Where the floor over them stays open, for the heads. */
export function isStairwell({ x, y, z }: Vec3): boolean {
  return y === FLOOR_HEIGHT && z === FLIGHT_AT && x <= FIRST_STEP && x > FIRST_STEP - FLOOR_HEIGHT;
}

export function gateSpots(center: Vec3): Vec3[] {
  return GATE_LANES.map(z => center.offset(WALL_RADIUS, 0, z));
}

/**
 * Where the guard stands at night, in full view through the gate. Monsters only
 * come for somebody they see: with everybody behind the wall or down in the
 * mine, none of them would ever step on the trapdoors.
 */
export function watchPost(center: Vec3): Vec3 { return center.offset(WALL_RADIUS - 2, 0, 0); }

/** Where whoever jumps out over the moat lands: the ground across from a gate. */
export function landingOf(gate: Vec3): Vec3 { return gate.offset(MOAT_WIDTH + 1, 0, 0); }

/** How far out from where they land the way in has to stay clear. */
const APPROACH = 3;
const JUMP_ROOM = 3;

/** Where nothing may ever stand: one block over a gate, and nobody gets in or out. */
export function isEntrance({ center }: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(center);
  const margin = from.x === WALL_RADIUS ? 0 : 1; // the wall goes on next to the gates
  return from.x >= YARD_RADIUS && from.x <= GROUNDS_RADIUS + 1 + APPROACH
    && from.z >= GATE_LANES[0] - margin && from.z <= GATE_LANES[1] + margin
    && from.y >= 0 && from.y < JUMP_ROOM;
}

/** A running jump over the moat, between a gate and the ground across from it. */
export function isMoatJump(center: Vec3, from: Vec3, dir: { x: number; z: number }): boolean {
  if (dir.z !== 0) return false;
  return gateSpots(center).some(gate => {
    const start = dir.x > 0 ? gate : landingOf(gate);
    return start.x === from.x && start.z === from.z && Math.abs(start.y - from.y) <= 1;
  });
}

/** Close enough to the entrance to be taking the run for the jump, or in the air. */
export function isAtEntrance(center: Position, pos: Position): boolean {
  const across = pos.x - center.x - WALL_RADIUS;
  return across > -1.5 && across < MOAT_WIDTH + 3 && Math.abs(pos.z - center.z - 1) < 1.5 && Math.abs(pos.y - center.y) < 2.5;
}

/**
 * The roof of the yard, on top of the wall, from the edge to the middle.
 * Phantoms come for whoever has not slept for three days and is under the open
 * sky. Open over the gates, or bots would hit their heads when they jump. It is
 * slabs first, the least stone it takes, and whole blocks once it is a floor.
 */
export function roofCells(center: Vec3): Vec3[] {
  const isOverGate = (x: number, z: number) => x === WALL_RADIUS && GATE_LANES.includes(z);
  const cells: Vec3[] = [];
  for (let radius = WALL_RADIUS; radius >= 0; radius--) {
    for (let x = -radius; x <= radius; x++) {
      for (let z = -radius; z <= radius; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) === radius && !isOverGate(x, z) && !isStairwell(new Vec3(x, FLOOR_HEIGHT, z))) cells.push(center.offset(x, FLOOR_HEIGHT, z));
      }
    }
  }
  return cells;
}

/** A trapdoor over the moat or a piece of a ladder down in it. */
export interface MoatPiece {
  cell: Vec3;
  /** The block it hangs from, and the side of it. */
  support: Vec3;
  face: Vec3;
  /** Where to work from, on the outer side of the moat. */
  stand: Vec3;
}

/** How far from the middle of each side its ladder is: out of the way of the gate. */
const LADDER_AT = 4;

/**
 * A ladder on the outer bank of each side of the moat, for bots that fall in.
 * It leads out and not into the base: whatever climbs it still has the moat,
 * the wall and the gate ahead. It starts a jump over the bottom, where the
 * current does not press anybody against it.
 */
export function moatLadders(center: Vec3): MoatPiece[] {
  return SIDES.flatMap(outward => {
    const along = new Vec3(-outward.z, 0, outward.x);
    const from = outward.scaled(GROUNDS_RADIUS).plus(along.scaled(LADDER_AT));
    const top = center.plus(from);
    return Array.from({ length: moatDepthAt(from) - 1 }, (_, i) => ({
      cell: top.offset(0, -1 - i, 0),
      support: top.plus(outward).offset(0, -1 - i, 0),
      face: outward.scaled(-1),
      stand: top.plus(outward),
    }));
  });
}

/**
 * The trapdoors over the moat, level with the ground. Monsters take an open one
 * for solid ground and fall in; without them they see the hole and stay on the
 * edge. They all go in front of the gates, across the whole moat, as if there
 * was a bridge: the guard is only seen from there, so that is where they come.
 */
export function moatTraps(center: Vec3): MoatPiece[] {
  return gateSpots(center).flatMap(gate => {
    const stand = landingOf(gate);
    const hang = (cell: Vec3, face: Vec3): MoatPiece => ({ cell, support: cell.minus(face), face, stand });
    return [
      hang(gate.offset(1, -1, 0), new Vec3(1, 0, 0)),
      hang(stand.offset(-1, -1, 0), new Vec3(-1, 0, 0)),
    ];
  });
}

/** Every place level with the ground over the moat, where only the planned trapdoors go. */
export function moatTop(center: Vec3): Vec3[] {
  const cells: Vec3[] = [];
  for (let x = -GROUNDS_RADIUS; x <= GROUNDS_RADIUS; x++) {
    for (let z = -GROUNDS_RADIUS; z <= GROUNDS_RADIUS; z++) {
      if (Math.max(Math.abs(x), Math.abs(z)) > WALL_RADIUS && !isPillar(new Vec3(x, 0, z))) cells.push(center.offset(x, -1, z));
    }
  }
  return cells;
}

/** The last step before the moat, except where bots land when they jump over it. */
export function isMoatEdge({ center }: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(center);
  const isLanding = from.x > 0 && GATE_LANES.includes(from.z);
  return Math.max(Math.abs(from.x), Math.abs(from.z)) === GROUNDS_RADIUS + 1 && Math.abs(from.y) <= 2 && !isLanding;
}

const FOOTING = 4;

/** Where to fight instead, for somebody outside and so close to the moat that a blow would throw it in. */
export function safeFooting(site: BaseSite, pos: Vec3): Vec3 | null {
  const from = pos.minus(site.center);
  const distance = Math.max(Math.abs(from.x), Math.abs(from.z));
  if (distance <= GROUNDS_RADIUS || distance >= GROUNDS_RADIUS + FOOTING || Math.abs(from.y) > YARD_HEIGHT) return null;
  const { x, z } = edgeOver(site, pos).minus(site.center);
  const scale = (GROUNDS_RADIUS + FOOTING + 1) / (GROUNDS_RADIUS + 1);
  return site.center.offset(Math.round(x * scale), 0, Math.round(z * scale));
}

/** The place on the outer edge of the moat closest to something down in it. */
export function edgeOver({ center }: BaseSite, pos: Vec3): Vec3 {
  const from = pos.minus(center);
  return Math.abs(from.x) >= Math.abs(from.z)
    ? center.offset(Math.sign(from.x) * (GROUNDS_RADIUS + 1), 0, from.z)
    : center.offset(from.x, 0, Math.sign(from.z) * (GROUNDS_RADIUS + 1));
}

/**
 * The outer corner where two currents meet is left standing: in there what they
 * bring would be out of reach of a sword from the base.
 */
export function isPillar({ x, z }: Vec3): boolean { return Math.abs(x) === GROUNDS_RADIUS && x === -z; }

/**
 * How deep a column of the moat is, `from` the center of the base. Water comes from
 * two opposite corners (see Waterworks), and the whole width goes one block down
 * where each current would end: on a dry strip monsters would just stand there.
 */
export function moatDepthAt({ x, z }: Vec3): number {
  if (isPillar(new Vec3(x, 0, z))) return 0;
  const r = GROUNDS_RADIUS;
  const travelled = Math.min(Math.max(r + x, r + z), Math.max(r - x, r - z));
  return MOAT_DEPTH + FALLS.filter(fall => travelled >= fall).length;
}

/** Down in the moat, where nobody has any business. */
export function isInMoat(site: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(site.center);
  const distance = Math.max(Math.abs(from.x), Math.abs(from.z));
  return distance > WALL_RADIUS && distance <= GROUNDS_RADIUS && from.y < 0 && from.y >= -moatDepthAt(from);
}

/** Behind the wall. */
export function isInsideWall(center: Position, pos: Position): boolean {
  return Math.abs(pos.x - center.x - 0.5) < WALL_RADIUS && Math.abs(pos.z - center.z - 0.5) < WALL_RADIUS
    && pos.y >= center.y - PROTECTED_DEPTH && pos.y <= center.y + YARD_HEIGHT;
}

export interface MineStep {
  /** Where the feet of a bot go. */
  feet: Vec3;
  /** Blocks to remove, from top to bottom. */
  cells: Vec3[];
}

/** Always at the end of an arm, for the tunnel to go on straight from there. */
function bottomOf({ center, mineDepth }: MineSite): number {
  return mineDepth ?? Math.max(1, Math.floor((center.y - DEEPEST) / ARM_FALL)) * ARM_FALL;
}

/** Those there are, and the one being worked at. */
function levelsOf(site: MineSite): number[] {
  return [...(site.mineLevels ?? []), ...(site.mineLevels && !site.mineDepth ? [] : [bottomOf(site)])];
}

/** The depths the mine has tunnels at, from the closest to the yard to the one where most of the iron is. */
export function mineLevels(center: Position): number[] {
  const bottom = bottomOf({ center });
  const levels: number[] = [];
  for (let depth = SHALLOWEST; depth <= bottom - TURN_FALL; depth += TURN_FALL) levels.push(depth);
  return [...levels, bottom];
}

export function isAtBottom(site: MineSite, pos: Position): boolean {
  return site.center.y - pos.y >= bottomOf(site) - 1;
}

/** A place in the frame of one arm: how far along it from the middle, and how far out from the pillar. */
function onArm(arm: number, along: number, out: number, depth: number): Vec3 {
  const forward = SIDES[arm % SIDES.length];
  return new Vec3(forward.x * along + forward.z * out, -depth, forward.z * along - forward.x * out);
}

function lastArmOf(bottom: number): number { return bottom / ARM_FALL - 1; }

const lanePaths = new Map<string, Vec3[]>();

/**
 * Where a lane goes, from the yard down, relative to the center. The staircase
 * winds around a pillar in the middle of the yard, wide enough for one to go up
 * while another goes down, so nothing of the mine passes under the wall and the
 * moat before it is at the bottom. The lanes after the first two leave the
 * tunnel there to one side: up to that point they share its steps.
 */
function pathOf(bottom: number, lane: number): Vec3[] {
  const key = `${bottom}:${lane}`;
  const known = lanePaths.get(key);
  if (known) return known;

  const isOuter = lane % MINE_LANES === 0;
  const out = isOuter ? SHAFT_RADIUS : SHAFT_RADIUS - 1;
  const lastArm = lastArmOf(bottom);
  const path: Vec3[] = [];
  for (let arm = 0; arm <= lastArm; arm++) {
    const depth = (arm + 1) * ARM_FALL;
    path.push(onArm(arm, 0, out, depth - 1), onArm(arm, 1, out, depth));
    if (!isOuter) continue;
    path.push(onArm(arm, 2, out, depth));
    if (arm < lastArm) path.push(onArm(arm, 2, out - 1, depth)); // around the corner
  }
  const isGallery = lane >= MINE_LANES;
  const pair = Math.floor(lane / MINE_LANES) - 1;
  const end = isGallery ? FIRST_GALLERY + GALLERY_SPACING * pair : TUNNEL_LENGTH;
  for (let along = isOuter ? SHAFT_RADIUS + 1 : SHAFT_RADIUS; along <= end; along++) path.push(onArm(lastArm, along, out, bottom));
  for (let i = 1; isGallery && i <= GALLERY_LENGTH; i++) path.push(onArm(lastArm, end, isOuter ? out + i : out - i, bottom));
  lanePaths.set(key, path);
  return path;
}

/** Steps of a lane, from the yard to where it ends. */
export function mineLength(site: BaseSite, lane: number): number {
  return pathOf(bottomOf(site), lane).length;
}

/**
 * How many of the steps of a lane are the avenue: the staircase and the tunnel
 * it ends in, closed on every side and safe to go home by. What comes after
 * them is only a hole somebody digs for the ore in it.
 */
export function avenueLength(site: BaseSite, lane: number): number {
  return mineLength(site, lane) - (lane >= MINE_LANES ? GALLERY_LENGTH : 0);
}

export function mineStep(site: BaseSite, lane: number, index: number): MineStep {
  const feet = site.center.plus(pathOf(bottomOf(site), lane)[index]);
  const cells: Vec3[] = [];
  // Over the gate it stays closed
  const headroom = lane >= MINE_LANES && index === avenueLength(site, lane) ? DOORWAY : HEADROOM;
  for (let height = headroom - 1; height >= 0; height--) cells.push(feet.offset(0, height, 0));
  return { feet, cells };
}

/** How deep the first turn of the staircase is in each column around the pillar. */
const FIRST_TURN = new Map<string, number>(SIDES.flatMap((_, arm) => [0, 1, 2].flatMap(along => [1, 2].map(out => {
  const { x, z } = onArm(arm, along, out, 0);
  return [`${x},${z}`, arm * ARM_FALL + Math.min(along + 1, ARM_FALL)] as [string, number];
}))));

/** How high above the floor of the mine a position is, for each part of it that is over or under. */
function heightsOverStairs(site: BaseSite, pos: Vec3): number[] {
  const from = pos.minus(site.center);
  const heights: number[] = [];
  const levels = levelsOf(site);
  const first = FIRST_TURN.get(`${from.x},${from.z}`);
  if (first !== undefined) for (let depth = first; depth <= Math.max(...levels); depth += TURN_FALL) heights.push(from.y + depth);

  for (const level of levels) {
    const forward = SIDES[lastArmOf(level) % SIDES.length];
    const along = from.x * forward.x + from.z * forward.z;
    const out = from.x * forward.z - from.z * forward.x;
    if (along > SHAFT_RADIUS && along <= TUNNEL_LENGTH && out >= 1 && out <= SHAFT_RADIUS) heights.push(from.y + level);
  }
  return heights;
}

export interface MineDoor {
  gate: Vec3;
  /** In the avenue, further from the gate than an arm reaches over it. */
  inside: Vec3;
}

/** Where the gates between the avenues and the holes of the miners go, whether those are dug or not. */
export function mineDoors(site: BaseSite): MineDoor[] {
  return levelsOf(site).flatMap(level => Array.from({ length: GALLERIES }, (_, i) => {
    const lane = MINE_LANES + i;
    const own = { center: site.center, mineDepth: level };
    const mouth = avenueLength(own, lane);
    return { gate: mineStep(own, lane, mouth).feet, inside: mineStep(own, lane, mouth - ARM_LENGTH).feet };
  }));
}

/** Every place an avenue can be left by: the gate of a hole, and the cell over it. Tells where its gate goes. */
export function mineDoorAt(site: BaseSite, pos: Vec3): Vec3 | null {
  const from = pos.minus(site.center);
  for (const level of levelsOf(site)) {
    const height = from.y + level;
    if (height < 0 || height >= DOORWAY) continue;
    const forward = SIDES[lastArmOf(level) % SIDES.length];
    const along = from.x * forward.x + from.z * forward.z - FIRST_GALLERY;
    const out = from.x * forward.z - from.z * forward.x;
    const isMouth = (out === 0 || out === SHAFT_RADIUS + 1) && along >= 0 && along % GALLERY_SPACING === 0 && along / GALLERY_SPACING < GALLERY_PAIRS;
    if (isMouth) return pos.offset(0, -height, 0);
  }
  return null;
}

/** In a hole somebody dug from an avenue, or in a cave next to one: the avenue is the way home. */
export function isNearAvenue(site: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(site.center);
  if (from.y >= -DOORWAY) return false;
  if (Math.max(Math.abs(from.x), Math.abs(from.z)) <= SHAFT_RADIUS + CAVE_REACH) return true;
  return levelsOf(site).some(level => {
    const forward = SIDES[lastArmOf(level) % SIDES.length];
    const along = from.x * forward.x + from.z * forward.z;
    const out = from.x * forward.z - from.z * forward.x;
    return Math.abs(from.y + level) <= CAVE_REACH && along > 0 && along <= TUNNEL_LENGTH + CAVE_REACH && Math.abs(out) <= GALLERY_LENGTH + CAVE_REACH;
  });
}

export function isStairCell(site: BaseSite, pos: Vec3): boolean {
  return heightsOverStairs(site, pos).some(height => height >= 0 && height < HEADROOM);
}

/** The pillar and the walls that keep the turns of the staircase apart. */
function isInShaft(site: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(site.center);
  return Math.max(Math.abs(from.x), Math.abs(from.z)) <= SHAFT_RADIUS + 1 && from.y < 0 && from.y >= -Math.max(...levelsOf(site)) - 1;
}

function isInYard({ center }: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(center);
  return Math.abs(from.x) <= PROTECTED_RADIUS && Math.abs(from.z) <= PROTECTED_RADIUS
    && from.y >= -PROTECTED_DEPTH && from.y <= YARD_HEIGHT;
}

/** At any height: a bridge up there is a way in for everybody, and monsters appear on top of it. */
function isOverBase({ center }: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(center);
  return Math.max(Math.abs(from.x), Math.abs(from.z)) <= GROUNDS_RADIUS + 1 && from.y > YARD_HEIGHT;
}

/** The outer side of the moat: whoever fell in would dig a way out through it, and open one for the monsters. */
function isMoatBank({ center }: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(center);
  return Math.max(Math.abs(from.x), Math.abs(from.z)) === GROUNDS_RADIUS + 1 && from.y < 0 && from.y >= -PROTECTED_DEPTH;
}

/** In the ground of the yard, and not in the mine: a crater somebody was in when the others closed the floor. */
export function isUnderYard(site: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(site.center);
  return Math.max(Math.abs(from.x), Math.abs(from.z)) <= YARD_RADIUS && from.y < 0 && from.y >= -PROTECTED_DEPTH && !isStairCell(site, pos);
}

export function mustNotBreak(site: BaseSite, pos: Vec3): boolean {
  return isInYard(site, pos) || isMoatBank(site, pos) || isInShaft(site, pos) || heightsOverStairs(site, pos).includes(-1) || mineDoorAt(site, pos) !== null;
}

export function mustNotPlace(site: BaseSite, pos: Vec3): boolean {
  return isInYard(site, pos) || isOverBase(site, pos) || isEntrance(site, pos) || isStairCell(site, pos) || mineDoorAt(site, pos) !== null;
}
