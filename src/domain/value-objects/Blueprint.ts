import * as fs from 'fs';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { Vec3 } from 'vec3';
import { ATTIC_HEIGHT, chestHalves, chestSpots, FLOOR_HEIGHT, isPillar, isStairwell } from './BasePlan';

/** In this order, because each one needs what comes before it. */
export const STAGES = ['yard', 'workshop', 'storage', 'light', 'ladders', 'moat', 'wall', 'gate', 'roof', 'traps', 'waterworks', 'lining', 'water', 'upstairs', 'attic', 'storeroom'] as const;
export type Stage = typeof STAGES[number];

/**
 * What a cell can be filled with. Under the ground earth holds just as well as
 * stone, until there is stone to spare for the lining. Over the yard slabs keep
 * the sky out, until somebody is going to walk on it.
 */
export function materialFor({ name, at }: Pick<Part, 'name' | 'at'>, stage: Stage): string {
  if (name === 'cobblestone' && stage === 'roof') return 'cobblestone_slab';
  return name === 'cobblestone' && at.y < 0 && stage !== 'lining' ? 'dirt' : name;
}

/** What has to stand before a stage starts. */
const AFTER: Partial<Record<Stage, Stage[]>> = {
  ladders: ['yard'], // from the edge, so whoever digs the moat or falls in it has a way out
  wall: ['moat'], // it stands on the strip the moat is dug from
  gate: ['wall'],
  roof: ['wall'],
  traps: ['moat', 'ladders'], // a trap nobody can leave catches bots too
  waterworks: ['moat', 'ladders'],
  lining: ['moat', 'ladders', 'wall', 'roof'],
  water: ['moat', 'waterworks', 'lining'],
  upstairs: ['yard', 'wall', 'roof', 'light'],
  attic: ['upstairs'],
  storeroom: ['upstairs', 'attic'],
};

/** The order of the work, the same for whoever gives it and for whoever does it. */
export function isReady(stage: Stage, lacks: (stage: Stage) => boolean): boolean {
  return (AFTER[stage] ?? []).every(earlier => !lacks(earlier));
}

/** What the plan wants in one cell. */
export interface Part {
  /** Relative to the center of the base. */
  at: Vec3;
  name: string;
  properties: Record<string, string>;
  stage: Stage;
  /** A ladder or a torch is on it, and falls when it is taken out: any block that holds is left where it is. */
  isHolding?: boolean;
  /** The other half of this chest, which goes first. */
  joins?: Vec3;
}

/** As much of a block of the world as it takes to compare it. */
export interface Standing { name: string; boundingBox: string; getProperties(): Record<string, unknown> }

const FILE = path.resolve(__dirname, '../../../schematics/base.schem');
const YARD = 5;
const WALL = 6;
const BANK = 9;
const LEDGE = -4;
/** Which way a ladder faces, away from its wall. */
const OUTWARD: Record<string, Vec3> = { east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0), south: new Vec3(0, 0, 1), north: new Vec3(0, 0, -1) };
const FALLING = /^(sand|red_sand|gravel)$/;
/** Any wood will do. */
const kindOf = (name: string) => name.replace(/^\w+_(fence_gate|trapdoor)$/, '$1');

/**
 * The base, block by block, out of a Sponge schematic that any editor opens.
 * It is the only description there is: building is making the world like it,
 * and so is mending. Cells it leaves as structure voids are nobody's business.
 */
export class Blueprint {
  private readonly cells = new Map<number, Part>();
  readonly parts: readonly Part[];
  /** The deepest anybody has to stand, from the center. */
  readonly lowest: number;

  constructor(file = FILE) {
    const { value } = require('prismarine-nbt').parseUncompressed(gunzipSync(fs.readFileSync(file)));
    const root = value.Schematic?.value ?? value;
    const names = new Map(Object.entries(root.Palette.value as Record<string, { value: number }>).map(([name, { value: id }]) => [id, name]));
    const [width, height, length] = ['Width', 'Height', 'Length'].map(key => root[key].value as number);
    const [ox, oy, oz] = root.Offset.value.value ?? root.Offset.value;
    const data = root.BlockData.value as number[];
    let cursor = 0;
    const next = (): number => {
      for (let id = 0, shift = 0; ; shift += 7) {
        const byte = data[cursor++];
        id |= (byte & 127) << shift;
        if ((byte & 128) === 0) return id;
      }
    };
    for (let y = 0; y < height; y++) for (let z = 0; z < length; z++) for (let x = 0; x < width; x++) {
      const [, name, inside] = /^(?:minecraft:)?(\w+)(?:\[(.*)\])?$/.exec(names.get(next())!)!;
      if (name === 'structure_void') continue;
      const at = new Vec3(x + ox, y + oy, z + oz);
      const properties = Object.fromEntries((inside ?? '').split(',').filter(Boolean).map(pair => pair.split('=')));
      this.cells.set(keyOf(at), { at, name, properties, stage: stageOf(at, name) });
    }
    // What a ladder hangs from comes with it, or after an explosion there is nothing to put it on
    for (const { at, name, properties } of [...this.cells.values()]) {
      const support = name === 'ladder' && this.cells.get(keyOf(at.minus(OUTWARD[properties.facing])));
      if (support) support.stage = 'ladders';
      const holder = support || (name === 'torch' && this.cells.get(keyOf(at.offset(0, -1, 0))));
      if (holder) holder.isHolding = true;
    }
    const origin = new Vec3(0, 0, 0);
    const first = chestSpots(origin);
    chestHalves(origin).forEach((half, i) => { this.cells.get(keyOf(half))!.joins = first[i]; });
    this.parts = [...this.cells.values()];
    this.lowest = Math.min(...this.parts.map(({ at }) => at.y));
  }

  /** What goes in a cell, given from the center of the base. */
  wantedAt(from: Vec3): Part | null { return this.cells.get(keyOf(from)) ?? null; }

  /** Part of the base, or of the ground that holds it. */
  isSolidAt(from: Vec3): boolean {
    const part = this.wantedAt(from);
    return !!part && part.name !== 'air' && part.name !== 'water';
  }
}

let plan: Blueprint | undefined;
export function basePlan(): Blueprint { return plan ??= new Blueprint(); }

/** Only for what is within 63 blocks of the center. */
function keyOf({ x, y, z }: Vec3): number { return ((x + 64) * 128 + (z + 64)) * 128 + y + 64; }

function stageOf({ x, y, z }: Vec3, name: string): Stage {
  const radius = Math.max(Math.abs(x), Math.abs(z));
  if (name === 'water') return 'water';
  const isUpstairs = radius <= WALL && y > FLOOR_HEIGHT;
  if (name === 'chest') return isUpstairs ? 'storeroom' : 'storage';
  if (radius <= WALL && y === ATTIC_HEIGHT) return 'attic';
  if (name === 'torch') return isUpstairs ? 'upstairs' : 'light';
  if (name === 'ladder') return 'ladders';
  if (name.endsWith('_trapdoor')) return 'traps';
  if (name.endsWith('_fence_gate')) return 'gate';
  if (/^(crafting_table|furnace)$/.test(name)) return 'workshop';
  if (name === 'cobblestone_slab') return 'waterworks';
  if (isStairwell(new Vec3(x, y, z))) return 'upstairs';
  if (name === 'cobblestone' && y >= 0) return y === FLOOR_HEIGHT ? 'roof' : isUpstairs || radius <= YARD ? 'upstairs' : 'wall';
  if (isUpstairs && y === ATTIC_HEIGHT - 1) return 'upstairs';
  if (y < 0 && isPillar(new Vec3(x, 0, z))) return 'waterworks';
  if (y >= 0) return radius <= YARD ? 'yard' : 'moat';
  if (radius <= YARD) return y === -1 && name !== 'air' ? 'yard' : 'waterworks';
  if (radius === WALL) return name === 'air' ? 'waterworks' : 'moat';
  // What is deeper than the springs is dug from down there
  return y < LEDGE || (y === LEDGE && name === 'air') ? 'waterworks' : 'moat';
}

/**
 * How a cell is: as planned, serving for now (earth where stone goes, until
 * there is stone to spare; slabs over the yard, until it is a floor), or wrong.
 */
export function judge(part: Part, block: Standing): 'right' | 'serves' | 'wrong' {
  const { name, properties } = part;
  const isEmpty = block.boundingBox === 'empty' && block.name !== 'water' && block.name !== 'lava';
  if (name === 'air') {
    const isInMoat = part.at.y < 0 && Math.max(Math.abs(part.at.x), Math.abs(part.at.z)) > WALL;
    // One the operator put there, with things inside
    return isEmpty || block.name === 'chest' || (isInMoat && block.name === 'water') ? 'right' : 'wrong';
  }
  if (name === 'water') return block.name === 'water' && Number(block.getProperties().level) === 0 ? 'right' : 'wrong';
  if (name === 'dirt') return block.boundingBox === 'block' ? 'right' : 'wrong';
  if (kindOf(block.name) !== kindOf(name)) {
    if (part.stage === 'roof' && block.name === 'cobblestone_slab') return 'serves';
    const isGround = name === 'cobblestone' && part.at.y < 0 && Math.max(Math.abs(part.at.x), Math.abs(part.at.z)) <= BANK;
    return isGround && isFullCube(block) && !FALLING.test(block.name) ? (part.isHolding ? 'right' : 'serves') : 'wrong';
  }
  const own = block.getProperties();
  // Turned to the side it cannot join the one next to it, and alone it is half a chest
  if (name === 'chest') return isAcross(String(own.facing)) || (part.joins && own.type === 'single') ? 'wrong' : 'right';
  if (name.endsWith('_fence_gate')) return isAcross(String(own.facing)) === isAcross(properties.facing) ? 'right' : 'wrong';
  const matters = name === 'ladder' ? ['facing'] : name.endsWith('_slab') ? ['type'] : name.endsWith('_trapdoor') ? ['open', 'half'] : [];
  return matters.every(key => String(own[key]) === properties[key]) ? 'right' : 'wrong';
}

/** What replaces something that serves for now. */
export function laterStageOf(part: Part): Stage { return part.stage === 'roof' ? 'upstairs' : 'lining'; }

function isAcross(facing: string): boolean { return facing === 'east' || facing === 'west'; }

function isFullCube(block: Standing): boolean {
  const { shapes } = block as unknown as { shapes?: number[][] };
  return block.boundingBox === 'block' && (!shapes || (shapes.length === 1 && shapes[0].join() === '0,0,0,1,1,1'));
}
