import { Vec3 } from 'vec3';
import { GROUNDS_RADIUS, MOAT_DEPTH, moatDepthAt, WALL_RADIUS, YARD_RADIUS } from './BasePlan';

/**
 * The water at the bottom of the moat. It is poured at two opposite corners and
 * runs both ways from each, over the whole width of the moat, which goes one
 * block down wherever the current would end. The currents meet at the other two
 * corners, where a bot waits on a perch for what they bring.
 */
const CHANNEL_RADIUS = WALL_RADIUS + 1;
const STAIR_HEADROOM = 3;
const ROOM_HEADROOM = 2;
/** How far over the bottom a bot kills from. */
const PERCH_HEIGHT = 2;

/** The corners everything ends up at: the southwest one, and the northeast one, which is the same turned half around. */
export const CATCHES = [1, -1] as const;
export type Catch = typeof CATCHES[number];

export interface DugPlace {
  feet: Vec3;
  /** Blocks to remove, from top to bottom. */
  cells: Vec3[];
}

/** The two places where water is poured. */
export function springSpots(center: Vec3): Vec3[] {
  return [-GROUNDS_RADIUS, GROUNDS_RADIUS].map(at => center.offset(at, -MOAT_DEPTH, at));
}

/** Where to stand to pour one of them, and where to get down to it: one block along the bank from it. */
export function besideSpring(center: Vec3, spring: Vec3): Vec3 {
  return spring.offset(-Math.sign(spring.x - center.x), 0, 0);
}

/** Places at the bottom along the outer bank, one after the other all the way around. */
export function ledge(center: Vec3): Vec3[] {
  const r = GROUNDS_RADIUS;
  const side = Array.from({ length: r * 2 }, (_, i) => i - r);
  return [
    ...side.map(i => new Vec3(r, 0, i)),
    ...side.map(i => new Vec3(-i, 0, r)),
    ...side.map(i => new Vec3(-r, 0, -i)),
    ...side.map(i => new Vec3(i, 0, -r)),
  ].map(from => center.plus(from).offset(0, -moatDepthAt(from), 0));
}

/**
 * From the yard down to the perch, in the order they are dug. The last two are
 * under the corner of the wall and open to the moat, two blocks over its bottom:
 * a sword reaches down to the corner, and nothing down there reaches up or climbs in.
 */
export function killRoom(center: Vec3, side: Catch): DugPlace[] {
  const depth = center.y - catchSpot(center, side).y - PERCH_HEIGHT;
  const place = (x: number, z: number, down: number, headroom: number): DugPlace => {
    const feet = center.offset(side * x, -down, side * z);
    return { feet, cells: Array.from({ length: headroom }, (_, i) => feet.offset(0, headroom - 1 - i, 0)) };
  };
  const steps = Array.from({ length: depth }, (_, i) => place(depth - YARD_RADIUS - i, YARD_RADIUS, i + 1, STAIR_HEADROOM));
  const ways = [[-YARD_RADIUS, YARD_RADIUS], [-WALL_RADIUS, YARD_RADIUS], [-WALL_RADIUS, WALL_RADIUS]];
  return [...steps, ...ways.map(([x, z]) => place(x, z, depth, ROOM_HEADROOM))];
}

/** Where the water leaves what falls in. */
export function catchSpot(center: Vec3, side: Catch): Vec3 {
  const from = new Vec3(-side * CHANNEL_RADIUS, 0, side * CHANNEL_RADIUS);
  return center.plus(from).offset(0, -moatDepthAt(from), 0);
}
