import { Vec3 } from 'vec3';
import { chestSpots, furnaceSpots, gateSpots, tableSpot, torchSpots } from '../domain/value-objects/BasePlan';
import { IRON_SET, isLog, isRawFood } from '../domain/value-objects/CarryPolicy';
import type { FurnaceLoad, SerializedSite, SerializedVec3, Supply, TaskDescriptor } from '../ipc/messages';
import { GoalKey, MAX_BUILDERS, ROOF_LOAD, TRAP_LOGS, WALL_LOAD, WATER_STONE } from './goals';
import type { Stock } from './Stock';

const SMELTED_PER_COAL = 8;
const SMELTED_PER_LOG = 1.5;
/** With less than this in it, one more furnace saves no time worth its coal. */
const SMALLEST_LOAD = 4;
const LOGS_FOR_GATES = 3;

export interface GoalContext {
  id: string;
  label: string;
  site: SerializedSite;
  /** Every chest of the base that can be reached. */
  chests: SerializedVec3[];
  /** Where to leave the result. */
  chestPos: SerializedVec3 | null;
  stock: Stock;
  /** How many others are already at this goal. */
  helpers: number;
  /** Those that are standing and that nobody is using. */
  freeFurnaces: SerializedVec3[];
  /** Armor and sword the bot does not have yet. */
  missingPieces: string[];
}

const plain = ({ x, y, z }: Vec3): SerializedVec3 => ({ x, y, z });
const isNamed = (name: string) => (other: string) => other === name;

/** Exactly `count` of one kind, or null when the chests do not have it. */
function take({ stock, chests }: GoalContext, matches: (name: string) => boolean, count: number): Supply[] | null {
  const supplies = stock.find(chests, matches, count);
  return supplies.reduce((sum, s) => sum + s.count, 0) === count ? supplies : null;
}

function allOf(...parts: Array<Supply[] | null>): Supply[] | null {
  return parts.every(part => part !== null) ? (parts as Supply[][]).flat() : null;
}

function place(ctx: GoalContext, itemName: string, spots: Vec3[], supplies: Supply[] | null, storageLabel?: string): TaskDescriptor | null {
  if (!supplies || spots.length === 0) return null;
  return {
    id: ctx.id, type: 'place',
    params: { itemName, spots: spots.map(plain), center: ctx.site.center, supplies, storageLabel },
  };
}

function make(ctx: GoalContext, itemName: string, count: number, supplies: Supply[] | null, isKept = false): TaskDescriptor | null {
  if (!supplies || !ctx.chestPos) return null;
  return { id: ctx.id, type: 'make', params: { itemName, count, supplies, chestPos: isKept ? undefined : ctx.chestPos } };
}

/** Split among the furnaces, as the bot stands there until the last one is done. */
function smelt(ctx: GoalContext, matches: (name: string) => boolean, atMost = ctx.freeFurnaces.length * SMELTED_PER_COAL): TaskDescriptor | null {
  const input = ctx.stock.find(ctx.chests, matches, atMost);
  const count = input.reduce((sum, s) => sum + s.count, 0);
  if (count === 0 || !ctx.chestPos) return null;
  const isCoal = (name: string) => name === 'coal' || name === 'charcoal';
  // Each furnace burns its own fuel, so with little of it fewer are used
  for (let used = Math.min(ctx.freeFurnaces.length, Math.ceil(count / SMALLEST_LOAD)); used > 0; used--) {
    const loadsWith = (perFuel: number): FurnaceLoad[] => ctx.freeFurnaces.slice(0, used).map((furnace, i) => {
      const share = Math.floor(count / used) + (i < count % used ? 1 : 0);
      return { furnace, count: share, fuelCount: Math.ceil(share / perFuel) };
    });
    for (const [isFuel, perFuel] of [[isCoal, SMELTED_PER_COAL], [isLog, SMELTED_PER_LOG]] as const) {
      const loads = loadsWith(perFuel);
      const fuel = take(ctx, isFuel, loads.reduce((sum, load) => sum + load.fuelCount, 0));
      if (fuel) return { id: ctx.id, type: 'smelt', params: { loads, input, fuel, chestPos: ctx.chestPos } };
    }
  }
  return null;
}

function toVec3({ x, y, z }: SerializedVec3): Vec3 { return new Vec3(x, y, z); }

function woodOf(logs: Supply[] | null): string | undefined {
  return logs?.[0]?.itemName.replace('stripped_', '').replace(/_(log|stem)$/, '');
}

function fitMoat(ctx: GoalContext, supplies: Supply[] | null): TaskDescriptor | null {
  return supplies && { id: ctx.id, type: 'fit_moat', params: { site: ctx.site, trapdoor: `${woodOf(supplies)}_trapdoor`, supplies } };
}

/** The gates are of the same wood as the logs they are made from. */
function placeGates(ctx: GoalContext, logs: Supply[] | null): TaskDescriptor | null {
  const wood = woodOf(logs);
  return wood ? place(ctx, `${wood}_fence_gate`, gateSpots(toVec3(ctx.site.center)), logs) : null;
}

/** As many pieces as the iron in the chests is enough for. */
function outfit(ctx: GoalContext, logs: Supply[] | null): TaskDescriptor | null {
  let left = ctx.stock.count(ctx.chests, isNamed('iron_ingot'));
  const pieces = ctx.missingPieces.filter(piece => {
    if (IRON_SET[piece] > left) return false;
    left -= IRON_SET[piece];
    return true;
  });
  const ingots = pieces.reduce((sum, piece) => sum + IRON_SET[piece], 0);
  const supplies = allOf(take(ctx, isNamed('iron_ingot'), ingots), logs);
  return pieces.length > 0 && supplies ? { id: ctx.id, type: 'outfit', params: { pieces, supplies } } : null;
}

/** The job in the base that brings a goal closer, or null when the materials are not there. */
export function taskForGoal(key: GoalKey, ctx: GoalContext): TaskDescriptor | null {
  const center = toVec3(ctx.site.center);
  const logs = (count: number) => take(ctx, isLog, count);
  const iron = (count: number) => take(ctx, isNamed('iron_ingot'), count);
  const start = ctx.helpers / MAX_BUILDERS; // apart from each other on the way around

  switch (key) {
    case 'level':
      return { id: ctx.id, type: 'level_yard', params: { site: ctx.site, fromEnd: ctx.helpers > 0 } };
    case 'moat':
      return { id: ctx.id, type: 'dig_moat', params: { site: ctx.site, start } };
    case 'wall': {
      const supplies = take(ctx, isNamed('cobblestone'), WALL_LOAD * 2) ?? take(ctx, isNamed('cobblestone'), WALL_LOAD);
      return supplies && { id: ctx.id, type: 'raise_wall', params: { site: ctx.site, start, supplies } };
    }
    case 'gate':      return placeGates(ctx, logs(LOGS_FOR_GATES));
    case 'roof': {
      const supplies = take(ctx, isNamed('cobblestone'), ROOF_LOAD);
      return supplies && { id: ctx.id, type: 'raise_roof', params: { site: ctx.site, supplies } };
    }
    case 'traps':     return fitMoat(ctx, logs(TRAP_LOGS));
    case 'water': {
      const supplies = allOf(take(ctx, n => n.endsWith('bucket'), 1), take(ctx, isNamed('cobblestone'), WATER_STONE));
      const torches = ctx.stock.find(ctx.chests, isNamed('torch'), 2);
      return supplies && { id: ctx.id, type: 'flood_moat', params: { site: ctx.site, supplies: [...supplies, ...torches] } };
    }
    case 'harvest':   return { id: ctx.id, type: 'harvest_moat', params: { site: ctx.site } };
    case 'outfit':    return outfit(ctx, logs(1));
    case 'chest': {
      const isTaken = (spot: Vec3) => ctx.chests.some(c => c.x === spot.x && c.y === spot.y && c.z === spot.z);
      const spot = chestSpots(center).find(s => !isTaken(s));
      // The first one is made with what its builder gathers
      return place(ctx, 'chest', spot ? [spot] : [], ctx.chests.length === 0 ? [] : logs(3), ctx.label);
    }
    case 'table':     return place(ctx, 'crafting_table', [tableSpot(center)], ctx.chests.length === 0 ? [] : logs(1));
    case 'furnace':   return place(ctx, 'furnace', furnaceSpots(center).slice(0, 1), take(ctx, isNamed('cobblestone'), 8));
    case 'furnaces':  return place(ctx, 'furnace', furnaceSpots(center).slice(1), take(ctx, isNamed('cobblestone'), 24));
    case 'light':     return place(ctx, 'torch', torchSpots(center), take(ctx, isNamed('torch'), 4));
    case 'torches':   return make(ctx, 'torch', 4, allOf(take(ctx, n => n === 'coal' || n === 'charcoal', 1), logs(1)));
    case 'charcoal':  return logs(4) && smelt(ctx, isLog, 2);
    case 'cook':      return smelt(ctx, isRawFood);
    case 'iron':      return smelt(ctx, isNamed('raw_iron'));
    case 'pickaxe':   return make(ctx, 'iron_pickaxe', 1, allOf(iron(3), logs(1)), true);
    case 'bucket':    return make(ctx, 'bucket', 1, iron(3));
    default:          return null; // gathered outside
  }
}
