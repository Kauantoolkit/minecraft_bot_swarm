import { Vec3 } from 'vec3';

/** After this many tries by any bot, the block is left behind. */
const MAX_ATTEMPTS = 3;

/** The blocks of a cuboid, handed out in small batches to the bots digging it. */
export class QuarryQueue {
  readonly total: number;
  private readonly fresh: Iterator<Vec3>;
  private issued = 0;
  private returned: Vec3[] = [];
  private readonly attempts = new Map<string, number>();
  private abandoned = 0;

  constructor(from: Vec3, to: Vec3) {
    const min = from.min(to);
    const max = from.max(to);
    this.total = (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
    this.fresh = topDown(min, max);
  }

  /** The next blocks to dig. Empty when there is nothing left to hand out. */
  take(count: number): Vec3[] {
    const batch: Vec3[] = [];
    while (batch.length < count) {
      const next = this.fresh.next();
      if (next.done) break;
      this.issued++;
      batch.push(next.value);
    }
    // Blocks nobody could dig wait for the end, when their surroundings have changed
    return batch.length > 0 ? batch : this.returned.splice(0, count);
  }

  /** Blocks a bot tried and could not dig. */
  reportMissed(positions: Vec3[]): void {
    for (const pos of positions) {
      const key = pos.toString();
      const attempts = (this.attempts.get(key) ?? 0) + 1;
      this.attempts.set(key, attempts);
      if (attempts < MAX_ATTEMPTS) this.returned.push(pos);
      else this.abandoned++;
    }
  }

  /** Blocks of a bot that left before finishing its batch. */
  giveBack(positions: Vec3[]): void {
    this.returned.push(...positions);
  }

  /** Blocks that nobody dug: not handed out, returned or given up on. */
  get remaining(): number {
    return this.total - this.issued + this.returned.length + this.abandoned;
  }
}

/** Layer by layer from the top, so no bot digs the floor under the others. */
function* topDown(min: Vec3, max: Vec3): Generator<Vec3> {
  for (let y = max.y; y >= min.y; y--) {
    for (let x = min.x; x <= max.x; x++) {
      for (let z = min.z; z <= max.z; z++) yield new Vec3(x, y, z);
    }
  }
}
