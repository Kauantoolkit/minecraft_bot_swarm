import { Vec3 } from 'vec3';
import { chestSpots, furnaceSpot, tableSpot, torchSpots } from '../domain/value-objects/BasePlan';
import { isLog, isRawFood } from '../domain/value-objects/CarryPolicy';
import type { SerializedSite, SerializedVec3, Supply, TaskDescriptor } from '../ipc/messages';
import { COOKED_AT_ONCE, GoalKey } from './goals';
import type { Stock } from './Stock';

const SMELTED_PER_COAL = 8;
const SMELTED_PER_LOG = 1.5;
const IRON_AT_ONCE = 8;

export interface GoalContext {
  id: string;
  label: string;
  site: SerializedSite;
  /** Every chest of the base that can be reached. */
  chests: SerializedVec3[];
  /** Where to leave the result. */
  chestPos: SerializedVec3 | null;
  stock: Stock;
  /** Somebody else is already at this goal. */
  isHelping: boolean;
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

function smelt(ctx: GoalContext, matches: (name: string) => boolean, atMost: number): TaskDescriptor | null {
  const input = ctx.stock.find(ctx.chests, matches, atMost);
  const count = input.reduce((sum, s) => sum + s.count, 0);
  const isCoal = (name: string) => name === 'coal' || name === 'charcoal';
  const fuel = take(ctx, isCoal, Math.ceil(count / SMELTED_PER_COAL)) ?? take(ctx, isLog, Math.ceil(count / SMELTED_PER_LOG));
  if (count === 0 || !fuel || !ctx.chestPos) return null;
  return {
    id: ctx.id, type: 'smelt',
    params: { furnace: plain(furnaceSpot(toVec3(ctx.site.center))), input, fuel, chestPos: ctx.chestPos },
  };
}

function toVec3({ x, y, z }: SerializedVec3): Vec3 { return new Vec3(x, y, z); }

/** The job in the base that brings a goal closer, or null when the materials are not there. */
export function taskForGoal(key: GoalKey, ctx: GoalContext): TaskDescriptor | null {
  const center = toVec3(ctx.site.center);
  const logs = (count: number) => take(ctx, isLog, count);
  const iron = (count: number) => take(ctx, isNamed('iron_ingot'), count);

  switch (key) {
    case 'level':
      return { id: ctx.id, type: 'level_yard', params: { site: ctx.site, fromEnd: ctx.isHelping } };
    case 'chest': {
      const isTaken = (spot: Vec3) => ctx.chests.some(c => c.x === spot.x && c.y === spot.y && c.z === spot.z);
      const spot = chestSpots(center).find(s => !isTaken(s));
      // The first one is made with what its builder gathers
      return place(ctx, 'chest', spot ? [spot] : [], ctx.chests.length === 0 ? [] : logs(3), ctx.label);
    }
    case 'table':     return place(ctx, 'crafting_table', [tableSpot(center)], logs(1));
    case 'furnace':   return place(ctx, 'furnace', [furnaceSpot(center)], take(ctx, isNamed('cobblestone'), 8));
    case 'light':     return place(ctx, 'torch', torchSpots(center), take(ctx, isNamed('torch'), 4));
    case 'torches':   return make(ctx, 'torch', 4, allOf(take(ctx, n => n === 'coal' || n === 'charcoal', 1), logs(1)));
    case 'charcoal':  return logs(4) && smelt(ctx, isLog, 2);
    case 'cook':      return smelt(ctx, isRawFood, COOKED_AT_ONCE);
    case 'iron':      return smelt(ctx, isNamed('raw_iron'), IRON_AT_ONCE);
    case 'pickaxe':   return make(ctx, 'iron_pickaxe', 1, allOf(iron(3), logs(1)), true);
    case 'sword':     return make(ctx, 'iron_sword', 1, allOf(iron(2), logs(1)), true);
    case 'bucket':    return make(ctx, 'bucket', 1, iron(3));
    default:          return null; // gathered outside
  }
}
