import * as fs from 'fs';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { Vec3 } from 'vec3';

/** In this order, because each one needs what comes before it. */
export const STAGES = ['yard', 'workshop', 'storage', 'light', 'ladders', 'moat', 'wall', 'gate', 'roof', 'traps', 'waterworks', 'lining', 'water'] as const;
export type Stage = typeof STAGES[number];

/**
 * What a cell can be filled with. Under the ground earth holds just as well as
 * stone, until there is stone to spare for the lining.
 */
export function materialFor({ name, at }: Pick<Part, 'name' | 'at'>, stage: Stage): string {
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
    }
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
  if (name === 'chest') return 'storage';
  if (name === 'torch') return 'light';
  if (name === 'ladder') return 'ladders';
  if (name.endsWith('_trapdoor')) return 'traps';
  if (name.endsWith('_fence_gate')) return 'gate';
  if (/^(crafting_table|furnace)$/.test(name)) return 'workshop';
  if (name === 'cobblestone_slab') return y < 0 ? 'waterworks' : 'roof';
  if (y >= 0) return radius === WALL && name !== 'air' ? 'wall' : radius <= YARD ? 'yard' : 'moat';
  if (radius <= YARD) return y === -1 && name !== 'air' ? 'yard' : 'waterworks';
  if (radius === WALL) return name === 'air' ? 'waterworks' : 'moat';
  // The channel goes below the ledge, and is dug from down there
  return y < LEDGE || (y === LEDGE && name === 'air') ? 'waterworks' : 'moat';
}

/**
 * How a cell is: as planned, serving for now (earth where stone goes, until
 * there is stone to spare), or wrong.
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
    const isGround = name === 'cobblestone' && part.at.y < 0 && Math.max(Math.abs(part.at.x), Math.abs(part.at.z)) <= BANK;
    return isGround && isFullCube(block) && !FALLING.test(block.name) ? 'serves' : 'wrong';
  }
  const own = block.getProperties();
  if (name.endsWith('_fence_gate')) return isAcross(String(own.facing)) === isAcross(properties.facing) ? 'right' : 'wrong';
  const matters = name === 'ladder' ? ['facing'] : name.endsWith('_slab') ? ['type'] : name.endsWith('_trapdoor') ? ['open', 'half'] : [];
  return matters.every(key => String(own[key]) === properties[key]) ? 'right' : 'wrong';
}

function isAcross(facing: string): boolean { return facing === 'east' || facing === 'west'; }

function isFullCube(block: Standing): boolean {
  const { shapes } = block as unknown as { shapes?: number[][] };
  return block.boundingBox === 'block' && (!shapes || (shapes.length === 1 && shapes[0].join() === '0,0,0,1,1,1'));
}
