import { Vec3 } from 'vec3';

/**
 * Where everything goes in a base. The center is where the feet of a bot
 * standing in the middle of the yard are. Whoever builds follows this, and
 * nobody else digs or leaves blocks there.
 */
export interface BaseSite {
  center: Vec3;
  /** Which of the four sides the mine goes out to. */
  mineSide: number;
}

export const YARD_RADIUS = 5;
export const YARD_HEIGHT = 6;
export const MINE_SIDES = 4;
export const MINE_LANES = 2;
export const MAX_STEPS = 300;

const PROTECTED_RADIUS = 7;
const PROTECTED_DEPTH = 4;
const FIRST_STEP = -2;
/** Where iron is most common. From here on the mine goes straight ahead. */
const DEEPEST = 16;
const HEADROOM = 3;

const SIDES = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)];

/** Apart from each other, or they would join in pairs. */
export function chestSpots(center: Vec3): Vec3[] {
  return [-4, 4].flatMap(z => [0, -2, 2, -4, 4].map(x => center.offset(x, 0, z)));
}

export function tableSpot(center: Vec3): Vec3 { return center.offset(-4, 0, 1); }
export function furnaceSpot(center: Vec3): Vec3 { return center.offset(-4, 0, -1); }

/** With one in each corner no monster spawns in the yard. */
export function torchSpots(center: Vec3): Vec3[] {
  return [[-5, -5], [5, -5], [-5, 5], [5, 5]].map(([x, z]) => center.offset(x, 0, z));
}

export interface MineStep {
  /** Where the feet of a bot go. */
  feet: Vec3;
  /** Blocks to remove, from top to bottom. */
  cells: Vec3[];
}

function depthAt(center: Vec3, index: number): number {
  return Math.min(index + 1, Math.max(0, center.y - DEEPEST));
}

/** The one staircase of a base, wide enough for one to go up while another goes down. */
export function mineStep({ center, mineSide }: BaseSite, lane: number, index: number): MineStep {
  const forward = SIDES[mineSide % MINE_SIDES];
  const across = new Vec3(-forward.z, 0, forward.x);
  const feet = center
    .plus(forward.scaled(FIRST_STEP + index))
    .plus(across.scaled(lane))
    .offset(0, -depthAt(center, index), 0);
  const cells: Vec3[] = [];
  for (let height = HEADROOM - 1; height >= 0; height--) cells.push(feet.offset(0, height, 0));
  return { feet, cells };
}

/** How high above the floor of its step a position is, or null when it is not over the staircase. */
function heightOverStairs({ center, mineSide }: BaseSite, pos: Vec3): number | null {
  const forward = SIDES[mineSide % MINE_SIDES];
  const from = pos.minus(center);
  const index = from.x * forward.x + from.z * forward.z - FIRST_STEP;
  const lane = from.z * forward.x - from.x * forward.z;
  if (index < 0 || index >= MAX_STEPS || lane < 0 || lane >= MINE_LANES) return null;
  return from.y + depthAt(center, index);
}

export function isStairCell(site: BaseSite, pos: Vec3): boolean {
  const height = heightOverStairs(site, pos);
  return height !== null && height >= 0 && height < HEADROOM;
}

function isInYard({ center }: BaseSite, pos: Vec3): boolean {
  const from = pos.minus(center);
  return Math.abs(from.x) <= PROTECTED_RADIUS && Math.abs(from.z) <= PROTECTED_RADIUS
    && from.y >= -PROTECTED_DEPTH && from.y <= YARD_HEIGHT;
}

export function mustNotBreak(site: BaseSite, pos: Vec3): boolean {
  return isInYard(site, pos) || heightOverStairs(site, pos) === -1;
}

export function mustNotPlace(site: BaseSite, pos: Vec3): boolean {
  return isInYard(site, pos) || isStairCell(site, pos);
}
