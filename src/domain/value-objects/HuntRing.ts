/** Where hunters wait for each other: far enough for the target not to run before the ring closes. */
export const RING_RADIUS = 28;

interface Point {
  x: number;
  z: number;
}

export function bearingFrom(center: Point, point: Point): number {
  return Math.atan2(point.z - center.z, point.x - center.x);
}

export function ringSpot(center: Point, bearing: number): Point {
  return {
    x: center.x + Math.cos(bearing) * RING_RADIUS,
    z: center.z + Math.sin(bearing) * RING_RADIUS,
  };
}

/** Difference between two angles, from -PI to PI. */
export function turnBetween(from: number, to: number): number {
  const turn = (to - from) % (Math.PI * 2);
  if (turn > Math.PI) return turn - Math.PI * 2;
  return turn < -Math.PI ? turn + Math.PI * 2 : turn;
}
