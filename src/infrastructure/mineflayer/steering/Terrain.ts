import type { Vec3 } from 'vec3';
import type { Body, Rules } from './Body';

/** What the kind of a block says about moving, the same wherever it is. */
interface Matter {
  /** The body goes through it unharmed. */
  isOpen: boolean;
  /** It holds whoever stands on it. */
  isFloor: boolean;
  isWater: boolean;
  isStill: boolean;
  isLava: boolean;
  isSlab: boolean;
  falls: boolean;
  isReplaceable: boolean;
  isFixture: boolean;
  isDoor: boolean;
  isLadder: boolean;
}

type BlockClass = {
  fromStateId(state: number, biome: number): {
    name: string; boundingBox: string; shapes: number[][]; getProperties(): Record<string, unknown>;
  };
};

const HARMFUL = /^(fire|soul_fire|cobweb|sweet_berry_bush|wither_rose|powder_snow|end_portal|nether_portal|bubble_column)$/;
const HARMFUL_FLOOR = /^(magma_block|cactus|campfire|soul_campfire)$/;
const ALWAYS_WET = /^(water|kelp|kelp_plant|seagrass|tall_seagrass)$/;
const FALLING = /^(sand|red_sand|gravel|.*_concrete_powder|.*anvil)$/;
const REPLACEABLE = /^(air|cave_air|void_air|water|short_grass|grass|tall_grass|fern|large_fern|dead_bush|seagrass|tall_seagrass|vine)$/;
const FIXTURE = /(chest|barrel|furnace|crafting_table|_bed|shulker_box|spawner)$/;

const PASSAGE: Matter = {
  isOpen: true, isFloor: false, isWater: false, isStill: false, isLava: false,
  isSlab: false, falls: false, isReplaceable: false, isFixture: true, isDoor: true, isLadder: false,
};

const matters = new Map<number, Matter>();

function describe(Block: BlockClass, state: number): Matter {
  const known = matters.get(state);
  if (known) return known;
  const block = Block.fromStateId(state, 0);
  const { name, shapes } = block;
  const properties = block.getProperties();
  const top = shapes.reduce((height, shape) => Math.max(height, shape[4]), 0);
  const coversTop = shapes.some(([x1, , z1, x2, height, z2]) => height === top && x2 - x1 > 0.8 && z2 - z1 > 0.8);
  const isWater = ALWAYS_WET.test(name) || String(properties.waterlogged) === 'true';
  const matter: Matter = {
    isOpen: (top <= 0.1 || name === 'ladder') && !HARMFUL.test(name) && name !== 'lava',
    isFloor: coversTop && top > 0.4 && top <= 1 && !HARMFUL_FLOOR.test(name),
    isWater,
    isStill: isWater && (name !== 'water' || Number(properties.level) === 0),
    isLava: name === 'lava',
    isSlab: coversTop && top > 0.4 && top <= 0.5,
    falls: FALLING.test(name),
    isReplaceable: REPLACEABLE.test(name),
    isFixture: FIXTURE.test(name),
    isDoor: /_(fence_gate|trapdoor)$/.test(name),
    isLadder: name === 'ladder',
  };
  matters.set(state, matter);
  return matter;
}

export const IMPOSSIBLE = Infinity;
const BREAK_PENALTY = 2;
const PLACE_COST = 20;
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** The world as somebody who is going to walk through it sees it. Good for one moment: it remembers what it looked up. */
export class Terrain {
  private readonly digging = new Map<number, number>();
  private readonly seen = new Map<number, Matter | null>();

  constructor(private readonly body: Body, private readonly Block: BlockClass, private readonly rules: Rules) {}

  at(x: number, y: number, z: number): Matter | null {
    // Unique as long as everything it looks at is less than 2048 blocks apart
    const key = ((x & 2047) * 2048 + (z & 2047)) * 512 + ((y + 64) & 511);
    let matter = this.seen.get(key);
    if (matter === undefined) {
      const state = this.body.stateAt(x, y, z);
      matter = state === null ? null : describe(this.Block, state);
      if (matter?.isDoor && this.rules.isPassage(x, y, z)) matter = PASSAGE;
      this.seen.set(key, matter);
    }
    return matter;
  }

  isLoaded(x: number, y: number, z: number): boolean { return this.at(x, y, z) !== null; }
  isOpen(x: number, y: number, z: number): boolean { return !!this.at(x, y, z)?.isOpen; }
  isWater(x: number, y: number, z: number): boolean { return !!this.at(x, y, z)?.isWater; }

  /** Holds the feet of whoever is in the cell above: ground, or deep water, where the body floats. */
  holds(x: number, y: number, z: number): boolean {
    const matter = this.at(x, y, z);
    return !!matter && (matter.isFloor || (matter.isWater && this.isWater(x, y + 1, z)));
  }

  isGround(x: number, y: number, z: number): boolean { return !!this.at(x, y, z)?.isFloor; }
  isLadder(x: number, y: number, z: number): boolean { return !!this.at(x, y, z)?.isLadder; }
  isSlab(x: number, y: number, z: number): boolean { return !!this.at(x, y, z)?.isSlab; }

  /**
   * Ticks to make a cell passable: none when it already is. Never next to lava,
   * and next to water only for who is already wet, because then it is already in.
   * `wetness` is 0 for who is dry, and otherwise how many times longer it takes from the water.
   */
  clearing(x: number, y: number, z: number, wetness: number, withWhatFalls = false): number {
    const matter = this.at(x, y, z);
    if (!matter || matter.isLava) return IMPOSSIBLE;
    if (matter.isOpen) return 0;
    if (matter.isFixture || !this.rules.mayBreak(x, y, z)) return IMPOSSIBLE;
    const isWet = wetness > 0;
    if (this.letsLiquidIn(x, y + 1, z, isWet) || SIDES.some(([dx, dz]) => this.letsLiquidIn(x + dx, y, z + dz, isWet))) return IMPOSSIBLE;
    let ticks = this.digTicks(this.body.stateAt(x, y, z)!) + BREAK_PENALTY;
    if (withWhatFalls) {
      for (let up = y + 1; this.at(x, up, z)?.falls; up++) ticks += this.digTicks(this.body.stateAt(x, up, z)!) + BREAK_PENALTY;
    }
    return ticks * Math.max(1, wetness);
  }

  private letsLiquidIn(x: number, y: number, z: number, isWet: boolean): boolean {
    const matter = this.at(x, y, z);
    return !matter || matter.isLava || (matter.isWater && !isWet);
  }

  private digTicks(state: number): number {
    let ticks = this.digging.get(state);
    if (ticks === undefined) this.digging.set(state, ticks = this.body.digTicks(state));
    return ticks;
  }

  placing(x: number, y: number, z: number): number {
    const matter = this.at(x, y, z);
    return matter?.isReplaceable && this.body.spareBlocks() > 0 && this.rules.mayPlace(x, y, z) ? PLACE_COST : IMPOSSIBLE;
  }

  /** Extra ticks for having the body in a cell, or impossible. */
  presence(x: number, y: number, z: number): number {
    return this.rules.mayEnter(x, y, z) ? this.rules.penalty(x, y, z) : IMPOSSIBLE;
  }

  leapsFrom(x: number, y: number, z: number): Vec3[] { return this.rules.leapsFrom(x, y, z); }

  /** The solid neighbor a block placed in a cell would lean on. */
  support(x: number, y: number, z: number): [number, number, number] | null {
    if (this.isGround(x, y - 1, z)) return [x, y - 1, z];
    const side = SIDES.find(([dx, dz]) => this.isGround(x + dx, y, z + dz));
    return side ? [x + side[0], y, z + side[1]] : null;
  }
}
