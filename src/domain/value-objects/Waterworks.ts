import { Vec3 } from 'vec3';
import { GROUNDS_RADIUS, isPillar, MOAT_DEPTH, moatDepthAt, moatTop, WALL_RADIUS, YARD_RADIUS } from './BasePlan';

/**
 * The water at the bottom of the moat. It is poured at two opposite corners and
 * runs both ways from each, over the whole width of the moat, which goes one
 * block down wherever the current would end. The currents meet at the other two
 * corners, where a bot waits behind a gap for what they bring.
 */
const CHANNEL_RADIUS = WALL_RADIUS + 1;
const STAIR_HEADROOM = 3;
const ROOM_HEADROOM = 2;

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

/** The bottom of the moat, all of which the current has to cover: on a dry place monsters just stand there. */
export function moatBottom(center: Vec3): Vec3[] {
  return moatTop(center).map(top => top.offset(0, 1 - moatDepthAt(top.minus(center)), 0));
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
  ].map(from => (isPillar(from) ? from.offset(-Math.sign(from.x), 0, -Math.sign(from.z)) : from))
    .map(from => center.plus(from).offset(0, -moatDepthAt(from), 0));
}

/**
 * From the yard down to the room behind the gap, in the order they are dug. Its
 * floor is one block under the bottom of the moat, so that the eyes of somebody
 * sneaking there are level with the feet of what the water brought.
 */
export function killRoom(center: Vec3, side: Catch): DugPlace[] {
  const depth = center.y - catchSpot(center, side).y + 1;
  const place = (x: number, down: number, headroom: number): DugPlace => {
    const feet = center.offset(side * x, -down, side * YARD_RADIUS);
    return { feet, cells: Array.from({ length: headroom }, (_, i) => feet.offset(0, headroom - 1 - i, 0)) };
  };
  const steps = Array.from({ length: depth }, (_, i) => place(depth - YARD_RADIUS - i, i + 1, STAIR_HEADROOM));
  return [...steps, place(-YARD_RADIUS, depth, ROOM_HEADROOM)];
}

/**
 * Between the room and the moat, each a slab with half a block open under it. A
 * sword goes through; a monster does not, and with its eyes over the slab it sees
 * nobody to shoot at or to blow up. The slab also keeps the water out.
 */
export function killGaps(center: Vec3, side: Catch): Vec3[] {
  const { y } = catchSpot(center, side);
  return [[WALL_RADIUS, YARD_RADIUS], [WALL_RADIUS, WALL_RADIUS], [YARD_RADIUS, WALL_RADIUS]]
    .map(([x, z]) => new Vec3(center.x - side * x, y, center.z + side * z));
}

/** Where the water leaves what falls in. */
export function catchSpot(center: Vec3, side: Catch): Vec3 {
  const from = new Vec3(-side * CHANNEL_RADIUS, 0, side * CHANNEL_RADIUS);
  return center.plus(from).offset(0, -moatDepthAt(from), 0);
}
