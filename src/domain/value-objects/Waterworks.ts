import { Vec3 } from 'vec3';
import { GROUNDS_RADIUS, MOAT_DEPTH, moatDepthAt, WALL_RADIUS } from './BasePlan';

/**
 * The water at the bottom of the moat. It runs in a channel along the wall,
 * from one corner both ways around to the opposite one, and the channel goes
 * one block down wherever the current would end. Whatever falls in is carried
 * to that last corner, where a bot waits behind a narrow window.
 */
const CHANNEL_RADIUS = WALL_RADIUS + 1;
const STAIR_HEADROOM = 3;
const ROOM_HEADROOM = 2;
/** Where the stairs down to the window start, along the wall and apart from the shaft of the mine. */
const FIRST_STEP_X = 1;
const ROOM_Z = WALL_RADIUS - 1;

export interface DugPlace {
  feet: Vec3;
  /** Blocks to remove, from top to bottom. */
  cells: Vec3[];
}

/** The one place where water is poured. */
export function springSpot(center: Vec3): Vec3 {
  return center.offset(CHANNEL_RADIUS, -MOAT_DEPTH, -CHANNEL_RADIUS);
}

/** Dry places to stand on, on the outer side of the channel, one after the other all the way around. */
export function ledge(center: Vec3): Vec3[] {
  const r = GROUNDS_RADIUS;
  const side = Array.from({ length: r * 2 }, (_, i) => i - r);
  return [
    ...side.map(i => center.offset(r, -MOAT_DEPTH, i)),
    ...side.map(i => center.offset(-i, -MOAT_DEPTH, r)),
    ...side.map(i => center.offset(-r, -MOAT_DEPTH, -i)),
    ...side.map(i => center.offset(i, -MOAT_DEPTH, -r)),
  ];
}

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

/** The column of the channel next to a place of the ledge: what to dig, and what has to be solid around it. */
export function channelBy(center: Vec3, spot: Vec3): { dig: Vec3[]; shell: Vec3[] } {
  const from = spot.minus(center);
  const [x, z] = [clamp(from.x, CHANNEL_RADIUS), clamp(from.z, CHANNEL_RADIUS)];
  const depth = moatDepthAt(new Vec3(x, 0, z));
  const dig: Vec3[] = [];
  const shell = [center.offset(x, -depth - 1, z), center.offset(from.x, -MOAT_DEPTH - 1, from.z)];
  for (let y = -MOAT_DEPTH - 1; y >= -depth; y--) {
    dig.push(center.offset(x, y, z));
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const isChannel = Math.max(Math.abs(x + dx), Math.abs(z + dz)) === CHANNEL_RADIUS;
      if (!isChannel) shell.push(center.offset(x + dx, y, z + dz));
    }
  }
  const [slot] = killWindow(center);
  return { dig, shell: shell.filter(cell => !cell.equals(slot)) };
}

/** From the yard down to the window, in the order they are dug. */
export function killRoom(center: Vec3): DugPlace[] {
  const bottom = center.y - catchSpot(center).y;
  const place = (x: number, depth: number, z: number, headroom: number): DugPlace => {
    const feet = center.offset(x, -depth, z);
    return { feet, cells: Array.from({ length: headroom }, (_, i) => feet.offset(0, headroom - 1 - i, 0)) };
  };
  const steps = Array.from({ length: bottom }, (_, i) => place(FIRST_STEP_X - i, i + 1, ROOM_Z, STAIR_HEADROOM));
  const lastX = FIRST_STEP_X - bottom;
  return [...steps, place(lastX, bottom, ROOM_Z, ROOM_HEADROOM)];
}

/** Where everything ends up. */
export function catchSpot(center: Vec3): Vec3 {
  return center.offset(-CHANNEL_RADIUS, -moatDepthAt(new Vec3(-CHANNEL_RADIUS, 0, CHANNEL_RADIUS)), CHANNEL_RADIUS);
}

/**
 * The two blocks between the room and the end of the channel. The lower one is
 * a slab on the upper half: a sword goes through the gap, a monster does not.
 */
export function killWindow(center: Vec3): [Vec3, Vec3] {
  const bottom = center.y - catchSpot(center).y;
  const slot = center.offset(-WALL_RADIUS, -bottom, ROOM_Z);
  return [slot, slot.offset(0, 1, 0)];
}
