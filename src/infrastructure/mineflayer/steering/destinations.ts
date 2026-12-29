import { JUMP, RUN } from './moves';

/** Where to go. Many ways to say it, and always the same way to get there. */
export interface Destination {
  isThere(x: number, y: number, z: number): boolean;
  /** Ticks it would take with nothing in between. */
  estimate(x: number, y: number, z: number): number;
}

const FALL = 3.7;

function flat(dx: number, dz: number): number {
  const [far, near] = [Math.max(Math.abs(dx), Math.abs(dz)), Math.min(Math.abs(dx), Math.abs(dz))];
  return (far - near + near * Math.SQRT2) * RUN;
}

function height(up: number): number { return up > 0 ? up * JUMP : -up * FALL; }

export function toBlock(x: number, y: number, z: number): Destination {
  return {
    isThere: (cx, cy, cz) => cx === x && cy === y && cz === z,
    estimate: (cx, cy, cz) => flat(x - cx, z - cz) + height(y - cy),
  };
}

export function toNear(x: number, y: number, z: number, radius: number): Destination {
  return {
    isThere: (cx, cy, cz) => (cx - x) ** 2 + (cy - y) ** 2 + (cz - z) ** 2 <= radius ** 2,
    estimate: (cx, cy, cz) => Math.max(0, flat(x - cx, z - cz) + height(y - cy) - radius * RUN),
  };
}

export function toColumn(x: number, z: number, radius: number): Destination {
  return {
    isThere: (cx, _, cz) => Math.hypot(cx - x, cz - z) <= radius,
    estimate: (cx, _, cz) => Math.max(0, flat(x - cx, z - cz) - radius * RUN),
  };
}

/** Whichever is the least work to get to, seen all at once and not one after the other. */
export function toAny(options: Destination[]): Destination {
  return {
    isThere: (x, y, z) => options.some(option => option.isThere(x, y, z)),
    estimate: (x, y, z) => options.reduce((least, option) => Math.min(least, option.estimate(x, y, z)), Infinity),
  };
}
