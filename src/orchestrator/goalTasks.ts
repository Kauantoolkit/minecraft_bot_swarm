import { Stage, STAGES } from '../domain/value-objects/Blueprint';
import { IRON_SET, isLog, isRawFood } from '../domain/value-objects/CarryPolicy';
import type { FurnaceLoad, Inspection, SerializedSite, SerializedVec3, Supply, TaskDescriptor } from '../ipc/messages';
import { buildTask } from './buildTask';
import type { GoalKey } from './goals';
import type { Stock } from './Stock';

const SMELTED_PER_COAL = 8;
const SMELTED_PER_LOG = 1.5;
/** With less than this in it, one more furnace saves no time worth its coal. */
const SMALLEST_LOAD = 4;

export interface GoalContext {
  id: string;
  site: SerializedSite;
  /** Every chest of the base that can be reached. */
  chests: SerializedVec3[];
  /** Where to leave the result. */
  chestPos: SerializedVec3 | null;
  stock: Stock;
  /** What the base still lacks. */
  work: Inspection['work'];
  /** How much the bot has of something. */
  carried(matches: (name: string) => boolean): number;
  /** It is night, and nobody goes out of the wall. */
  isIndoors: boolean;
  /** Those that are standing and that nobody is using. */
  freeFurnaces: SerializedVec3[];
  /** Armor and sword the bot does not have yet. */
  missingPieces: string[];
}

const isStage = (key: GoalKey): key is Stage => (STAGES as readonly string[]).includes(key);
const isNamed = (name: string) => (other: string) => other === name;

/** Exactly `count` of one kind, or null when the chests do not have it. */
function take({ stock, chests }: GoalContext, matches: (name: string) => boolean, count: number): Supply[] | null {
  const supplies = stock.find(chests, matches, count);
  return supplies.reduce((sum, s) => sum + s.count, 0) === count ? supplies : null;
}

function allOf(...parts: Array<Supply[] | null>): Supply[] | null {
  return parts.every(part => part !== null) ? (parts as Supply[][]).flat() : null;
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

/** For the sticks of the sword, and with the shield also for its planks. */
const LOGS_FOR_SET = 1;
const LOGS_WITH_SHIELD = 3;

/** As many pieces as the iron in the chests is enough for. Without wood for the shield the others do not wait for it. */
function outfit(ctx: GoalContext): TaskDescriptor | null {
  let left = ctx.stock.count(ctx.chests, isNamed('iron_ingot'));
  const hasWood = ctx.stock.count(ctx.chests, isLog) >= LOGS_WITH_SHIELD;
  const pieces = ctx.missingPieces.filter(piece => {
    if (IRON_SET[piece] > left || (piece === 'shield' && !hasWood)) return false;
    left -= IRON_SET[piece];
    return true;
  });
  const ingots = pieces.reduce((sum, piece) => sum + IRON_SET[piece], 0);
  const logs = take(ctx, isLog, pieces.includes('shield') ? LOGS_WITH_SHIELD : LOGS_FOR_SET);
  const supplies = allOf(take(ctx, isNamed('iron_ingot'), ingots), logs);
  return pieces.length > 0 && supplies ? { id: ctx.id, type: 'outfit', params: { pieces, supplies } } : null;
}

/** The job in the base that brings a goal closer, or null when the materials are not there. */
export function taskForGoal(key: GoalKey, ctx: GoalContext): TaskDescriptor | null {
  const logs = (count: number) => take(ctx, isLog, count);
  const iron = (count: number) => take(ctx, isNamed('iron_ingot'), count);

  switch (key) {
    case 'water': {
      const bucket = take(ctx, name => name.endsWith('bucket'), 1);
      return bucket && { id: ctx.id, type: 'flood_moat', params: { site: ctx.site, supplies: bucket } };
    }
    case 'harvest':   return { id: ctx.id, type: 'harvest_moat', params: { site: ctx.site, hasWater: !ctx.work.water } };
    case 'outfit':    return outfit(ctx);
    case 'torches':   return make(ctx, 'torch', 4, allOf(take(ctx, n => n === 'coal' || n === 'charcoal', 1), logs(1)));
    case 'charcoal':  return logs(4) && smelt(ctx, isLog, 2);
    case 'cook':      return smelt(ctx, isRawFood);
    case 'iron':      return smelt(ctx, isNamed('raw_iron'));
    case 'pickaxe':   return make(ctx, 'iron_pickaxe', 1, allOf(iron(3), logs(1)), true);
    case 'bucket':    return make(ctx, 'bucket', 1, iron(3));
    default:          return isStage(key) ? buildTask(ctx, key) : null; // the others are gathered outside
  }
}
