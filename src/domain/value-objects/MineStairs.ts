import { Vec3 } from 'vec3';

/** Leaves room for the chests and whoever walks around them. */
const FIRST_STEP = 5;
const LANE_SPACING = 3;
/** Where iron is most common. From here on the mine goes straight ahead. */
const DEEPEST = 16;
const HEADROOM = 3;

const DIRECTIONS = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)];

export interface MineStep {
  /** Where the feet of a bot go. */
  feet: Vec3;
  /** Blocks to remove, from top to bottom. */
  cells: Vec3[];
}

/**
 * The staircases of a base: each miner has one, going down one block per step
 * from the center outwards. They are walked both ways, so nobody has to fill
 * the way in to get out.
 */
export function mineStep(base: Vec3, lane: number, index: number): MineStep {
  const direction = DIRECTIONS[lane % DIRECTIONS.length];
  const sideways = new Vec3(-direction.z, 0, direction.x).scaled(Math.floor(lane / DIRECTIONS.length) * LANE_SPACING);
  const depth = Math.min(index + 1, Math.max(0, base.y - DEEPEST));
  const feet = base.plus(direction.scaled(FIRST_STEP + index)).plus(sideways).offset(0, -depth, 0);
  const cells: Vec3[] = [];
  for (let height = HEADROOM - 1; height >= 0; height--) cells.push(feet.offset(0, height, 0));
  return { feet, cells };
}
