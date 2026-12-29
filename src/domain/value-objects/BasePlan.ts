import { Vec3 } from 'vec3';

/**
 * Where everything goes in a base. The center is where the feet of a bot
 * standing in the middle of the yard are. Whoever builds follows this, and
 * nobody else digs or leaves blocks there.
 */
export interface BaseSite {
  center: Vec3;
}

interface Position { x: number; y: number; z: number }

export const YARD_RADIUS = 5;
export const YARD_HEIGHT = 6;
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
const WALL_HEIGHT = 3;
const MOAT_WIDTH = 2;
export const MOAT_DEPTH = 3;
/** The last blocks of the base, on the outer side of the moat. */
export const GROUNDS_RADIUS = WALL_RADIUS + MOAT_WIDTH;
/** Two side by side, so that one goes out while another comes in. */
const GATE_LANES = [0, 1];

const PROTECTED_RADIUS = GROUNDS_RADIUS;
/** The current of water dies out after this many blocks, unless it falls. */
const CURRENT = 7;
const MAX_FALLS = 3;
const PROTECTED_DEPTH = MOAT_DEPTH + MAX_FALLS + 1;
/** Where iron is most common. From here on the mine goes straight ahead. */
const DEEPEST = 16;
const HEADROOM = 3;

const SIDES = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)];

/** Apart from each other, or they would join in pairs. */
export function chestSpots(center: Vec3): Vec3[] {
  return [-4, 4].flatMap(z => [0, -2, 2, -4, 4].map(x => center.offset(x, 0, z)));
}

export function tableSpot(center: Vec3): Vec3 { return center.offset(-4, 0, 1); }
/** The first is made as soon as there is stone, and the others when everybody has tools. */
export function furnaceSpots(center: Vec3): Vec3[] { return [-1, 0, -2, -3].map(z => center.offset(-4, 0, z)); }

/** With one in each corner no monster spawns in the yard. */
export function torchSpots(center: Vec3): Vec3[] {
  return [[-5, -5], [5, -5], [-5, 5], [5, 5]].map(([x, z]) => center.offset(x, 0, z));
}

/** The strip the wall stands on, in the order of somebody walking around the base. */
export function wallColumns(center: Vec3): Vec3[] {
  const side = Array.from({ length: WALL_RADIUS * 2 }, (_, i) => i - WALL_RADIUS);
  return [
    ...side.map(i => center.offset(WALL_RADIUS, 0, i)),
    ...side.map(i => center.offset(-i, 0, WALL_RADIUS)),
    ...side.map(i => center.offset(-WALL_RADIUS, 0, -i)),
    ...side.map(i => center.offset(i, 0, -WALL_RADIUS)),
  ];
}

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

/** The place in the yard next to a column of the wall. */
export function insideOf({ center }: BaseSite, column: Vec3): Vec3 {
  const from = column.minus(center);
  return center.offset(clamp(from.x, YARD_RADIUS), 0, clamp(from.z, YARD_RADIUS));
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

/** What has to be empty for the jump, from the gate to where the run starts outside. */
export function entranceRoom(center: Vec3): Vec3[] {
  const cells: Vec3[] = [];
  for (let height = JUMP_ROOM - 1; height >= 0; height--) {
    for (const z of GATE_LANES) for (let x = WALL_RADIUS; x <= GROUNDS_RADIUS + 2; x++) cells.push(center.offset(x, height, z));
  }
  return cells;
}

/** The ground they jump from and land on, on both sides, down to the bottom of the moat, from the bottom up. */
export function entranceFloor(center: Vec3): Vec3[] {
  const cells: Vec3[] = [];
  for (let depth = MOAT_DEPTH; depth > 0; depth--) {
    for (const x of [GROUNDS_RADIUS + 2, GROUNDS_RADIUS + 1, WALL_RADIUS]) for (const z of GATE_LANES) cells.push(center.offset(x, -depth, z));
  }
  return cells;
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

/** The columns of the moat dug from one place of the strip, the nearest first. */
export function moatColumnsBy({ center }: BaseSite, column: Vec3): Vec3[] {
  const from = column.minus(center);
  const reach = (value: number) => (Math.abs(value) === WALL_RADIUS
    ? Array.from({ length: MOAT_WIDTH + 1 }, (_, i) => value + Math.sign(value) * i)
    : [value]);
  return reach(from.x).flatMap(x => reach(from.z).map(z => center.offset(x, 0, z)))
    .filter(outer => !outer.equals(column))
    .sort((a, b) => a.distanceTo(column) - b.distanceTo(column));
}

/** What has to be empty in a column of the moat, from top to bottom. */
export function moatCells(column: Vec3): Vec3[] {
  const cells: Vec3[] = [];
  for (let height = YARD_HEIGHT - 1; height >= -MOAT_DEPTH; height--) cells.push(column.offset(0, height, 0));
  return cells;
}

/** What has to be built in a column of the wall, from the foundation up. Nothing over a gate, for the jump. */
export function wallCells({ center }: BaseSite, column: Vec3): Vec3[] {
  const isGateway = gateSpots(center).some(spot => spot.equals(column));
  const heights = isGateway ? [] : Array.from({ length: WALL_HEIGHT }, (_, i) => i);
  return [-1, ...heights].map(height => column.offset(0, height, 0));
}

/**
 * The roof, on top of the wall, from the edge to the middle. Phantoms come for
 * whoever has not slept for three days and is under the open sky. Open over
 * the gates, or bots would hit their heads when they jump.
 */
export function roofCells(center: Vec3): Vec3[] {
  const isOverGate = (x: number, z: number) => x === WALL_RADIUS && GATE_LANES.includes(z);
  const cells: Vec3[] = [];
  for (let radius = WALL_RADIUS; radius >= 0; radius--) {
    for (let x = -radius; x <= radius; x++) {
      for (let z = -radius; z <= radius; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) === radius && !isOverGate(x, z)) cells.push(center.offset(x, WALL_HEIGHT, z));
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
 * the wall and the gate ahead.
 */
export function moatLadders(center: Vec3): MoatPiece[] {
  return SIDES.flatMap(outward => {
    const along = new Vec3(-outward.z, 0, outward.x);
    const top = center.plus(outward.scaled(GROUNDS_RADIUS)).plus(along.scaled(LADDER_AT));
    return Array.from({ length: MOAT_DEPTH }, (_, i) => ({
      cell: top.offset(0, -1 - i, 0),
      support: top.plus(outward).offset(0, -1 - i, 0),
      face: outward.scaled(-1),
      stand: top.plus(outward),
    }));
  });
}

/** The outer side of the moat, from the ground down. */
export function moatBank(center: Vec3): Vec3[] {
  const edge = GROUNDS_RADIUS + 1;
  const ring = SIDES.flatMap(outward => {
    const along = new Vec3(-outward.z, 0, outward.x);
    return Array.from({ length: GROUNDS_RADIUS * 2 + 1 }, (_, i) =>
      center.plus(outward.scaled(edge)).plus(along.scaled(i - GROUNDS_RADIUS)));
  });
  return ring.flatMap(column => Array.from({ length: MOAT_DEPTH }, (_, i) => column.offset(0, -1 - i, 0)));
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

/** The columns right behind the outer bank, where a hole would catch the monsters before the moat does. */
export function aroundMoat(center: Vec3): Vec3[] {
  const from = GROUNDS_RADIUS + 2;
  const to = from + 2;
  const columns: Vec3[] = [];
  for (let x = -to; x <= to; x++) {
    for (let z = -to; z <= to; z++) if (Math.max(Math.abs(x), Math.abs(z)) >= from) columns.push(center.offset(x, 0, z));
  }
  return columns;
}

/** Every place level with the ground over the moat, where only the planned trapdoors go. */
export function moatTop(center: Vec3): Vec3[] {
  const cells: Vec3[] = [];
  for (let x = -GROUNDS_RADIUS; x <= GROUNDS_RADIUS; x++) {
    for (let z = -GROUNDS_RADIUS; z <= GROUNDS_RADIUS; z++) {
      if (Math.max(Math.abs(x), Math.abs(z)) > WALL_RADIUS) cells.push(center.offset(x, -1, z));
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
 * How deep a column of the moat is, `from` the center of the base. The outer half
 * is level; the one along the wall is the channel of the water (see Waterworks),
 * with a fall at the end of each current. On the side of the gates the fall comes one
 * block early: under a fall nothing is pushed, and that is where monsters land.
 */
export function moatDepthAt(from: Vec3): number {
  const channel = WALL_RADIUS + 1;
  if (Math.max(Math.abs(from.x), Math.abs(from.z)) !== channel) return MOAT_DEPTH;
  const travelled = Math.abs(from.x - channel) + Math.abs(from.z + channel);
  const isGateArm = travelled > 0 && (from.x === channel || from.z === channel);
  return MOAT_DEPTH + Math.min(MAX_FALLS, Math.floor((travelled + (isGateArm ? 1 : 0)) / CURRENT));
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
function bottomOf(center: Position): number {
  return Math.max(1, Math.floor((center.y - DEEPEST) / ARM_FALL)) * ARM_FALL;
}

export function isAtBottom(center: Position, pos: Position): boolean {
  return center.y - pos.y >= bottomOf(center) - 1;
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
export function mineLength({ center }: BaseSite, lane: number): number {
  return pathOf(bottomOf(center), lane).length;
}

export function mineStep({ center }: BaseSite, lane: number, index: number): MineStep {
  const feet = center.plus(pathOf(bottomOf(center), lane)[index]);
  const cells: Vec3[] = [];
  for (let height = HEADROOM - 1; height >= 0; height--) cells.push(feet.offset(0, height, 0));
  return { feet, cells };
}

/** How deep the first turn of the staircase is in each column around the pillar. */
const FIRST_TURN = new Map<string, number>(SIDES.flatMap((_, arm) => [0, 1, 2].flatMap(along => [1, 2].map(out => {
  const { x, z } = onArm(arm, along, out, 0);
  return [`${x},${z}`, arm * ARM_FALL + Math.min(along + 1, ARM_FALL)] as [string, number];
}))));

/** How high above the floor of the mine a position is, for each part of it that is over or under. */
function heightsOverStairs({ center }: BaseSite, pos: Vec3): number[] {
  const from = pos.minus(center);
  const bottom = bottomOf(center);
  const heights: number[] = [];
  const first = FIRST_TURN.get(`${from.x},${from.z}`);
  if (first !== undefined) for (let depth = first; depth <= bottom; depth += TURN_FALL) heights.push(from.y + depth);

  const forward = SIDES[lastArmOf(bottom) % SIDES.length];
  const along = from.x * forward.x + from.z * forward.z;
  const out = from.x * forward.z - from.z * forward.x;
  if (along > SHAFT_RADIUS && along <= TUNNEL_LENGTH && isTunnel(along, out)) heights.push(from.y + bottom);
  return heights;
}

function isTunnel(along: number, out: number): boolean {
  if (out >= 1 && out <= SHAFT_RADIUS) return true;
  const fromFirst = along - FIRST_GALLERY;
  return out > -GALLERY_LENGTH && out <= SHAFT_RADIUS + GALLERY_LENGTH
    && fromFirst >= 0 && fromFirst % GALLERY_SPACING === 0 && fromFirst / GALLERY_SPACING < GALLERY_PAIRS;
}

export function isStairCell(site: BaseSite, pos: Vec3): boolean {
  return heightsOverStairs(site, pos).some(height => height >= 0 && height < HEADROOM);
}

/** The pillar and the walls that keep the turns of the staircase apart. */
function isInShaft({ center }: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(center);
  return Math.max(Math.abs(from.x), Math.abs(from.z)) <= SHAFT_RADIUS + 1 && from.y < 0 && from.y >= -bottomOf(center) - 1;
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

export function mustNotBreak(site: BaseSite, pos: Vec3): boolean {
  return isInYard(site, pos) || isMoatBank(site, pos) || isInShaft(site, pos) || heightsOverStairs(site, pos).includes(-1);
}

export function mustNotPlace(site: BaseSite, pos: Vec3): boolean {
  return isInYard(site, pos) || isOverBase(site, pos) || isEntrance(site, pos) || isStairCell(site, pos);
}
