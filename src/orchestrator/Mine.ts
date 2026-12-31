import { GALLERIES, MINE_LANES, mineLevels } from '../domain/value-objects/BasePlan';
import type { SerializedSite, SerializedVec3 } from '../ipc/messages';

/** What is known of the mine of a base, and saved with it. */
export interface MineRecord {
  /** Depths where somebody was sent to dig. */
  started: number[];
  /** Depths the staircase got to, where the galleries are open. */
  reached: number[];
  /** There is a lake under this one. */
  deepest?: number;
}

export interface MineOwner { center: SerializedVec3; mine?: MineRecord }

/** One place to dig: a lane of the level at that depth. */
export interface MineSpot { depth: number; lane: number }

const recordOf = (base: MineOwner): MineRecord => (base.mine ??= { started: [], reached: [] });

/**
 * Who digs where. Stone is everywhere, so it comes from the level closest to
 * the yard, where the galleries open early and there is room for everybody.
 * Iron comes from the deepest one there is a dry way to.
 */
export class Mine {
  /** Dug to the end, or up to water. */
  private readonly ended = new Set<string>();

  /** Without a gate for its mouth nobody opens a hole next to an avenue. */
  next(base: MineOwner, taken: readonly MineSpot[], wantsIron: boolean, hasGate = true): MineSpot | null {
    const { reached } = recordOf(base);
    const levels = this.levelsOf(base);
    for (const depth of wantsIron ? [...levels].reverse() : levels) {
      // The galleries first: the two main lanes are also the staircase to every other level
      const galleries = hasGate && reached.includes(depth) ? Array.from({ length: GALLERIES }, (_, i) => MINE_LANES + i) : [];
      const lane = [...galleries, 0, 1].find(candidate => !this.ended.has(keyOf({ depth, lane: candidate }))
        && !taken.some(spot => spot.lane === candidate && (candidate < MINE_LANES || spot.depth === depth)));
      if (lane !== undefined) return { depth, lane };
    }
    return null;
  }

  /** Returns whether that was news. */
  start(base: MineOwner, { depth }: MineSpot): boolean { return add(recordOf(base).started, depth); }
  reach(base: MineOwner, depth: number): boolean { return add(recordOf(base).reached, depth); }

  /** Nothing left there, or a lake in front. */
  end(spot: MineSpot): void { this.ended.add(keyOf(spot)); }

  /** Something in the way of the staircase itself. What is above it is still good. Returns whether that was news. */
  stopAbove(base: MineOwner, obstacle: number): boolean {
    const known = this.levelsOf(base).length;
    const above = this.levelsOf(base).filter(depth => base.center.y - depth > obstacle + 3);
    recordOf(base).deepest = above[above.length - 1] ?? 0;
    return this.levelsOf(base).length < known;
  }

  siteAt(base: MineOwner, depth?: number): SerializedSite {
    return { center: base.center, mineDepth: depth, mineLevels: recordOf(base).started };
  }

  private levelsOf(base: MineOwner): number[] {
    // The first one stays whatever happens: without it there is no stone at all
    // Nor is one it already got to: there the staircase is through, and water on it is a leak from somewhere else
    return mineLevels(base.center).filter((depth, i) => i === 0 || base.mine?.reached.includes(depth) || depth <= (base.mine?.deepest ?? Infinity));
  }
}

function keyOf({ depth, lane }: MineSpot): string { return `${depth}:${lane}`; }

function add(depths: number[], depth: number): boolean {
  if (depths.includes(depth)) return false;
  depths.push(depth);
  return true;
}
