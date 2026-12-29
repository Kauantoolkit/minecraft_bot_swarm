import { isEdible, isFuel, isLog, isRawFood } from '../domain/value-objects/CarryPolicy';

export type GoalKey =
  | 'level' | 'chest' | 'food' | 'wood' | 'stone' | 'table' | 'furnace' | 'furnaces' | 'cook' | 'charcoal' | 'torches' | 'light'
  | 'roof' | 'traps' | 'moat' | 'wall' | 'gate' | 'ore' | 'iron' | 'pickaxe' | 'bucket' | 'outfit'
  | 'water' | 'harvest';

export interface Goal {
  key: GoalKey;
  /** How many bots may work on it at the same time. */
  workers: number;
}

/** What the colony knows about a base when it decides what to do next. */
export interface BaseStatus {
  members: number;
  /** Bots that already own an iron pickaxe. */
  ironPickaxes: number;
  /** Ingots it still takes for everybody to have armor and sword. */
  ingotsToOutfit: number;
  /** The founders of an outpost bring theirs, and never make a table there. */
  bringsChest: boolean;
  chests: number;
  freeSlots: number;
  built: ReadonlySet<string>;
  stored(matches: (name: string) => boolean): number;
}

/** Seconds of work at the yard with what is in the chest, and everybody gains from it. */
export const QUICK_JOBS: ReadonlySet<GoalKey> = new Set<GoalKey>(['level', 'table', 'chest', 'furnace', 'furnaces', 'light', 'torches', 'charcoal']);
/** Digging stone, which by hand takes for ever and drops nothing. */
export const NEED_PICKAXE: ReadonlySet<GoalKey> = new Set<GoalKey>(['stone', 'moat', 'ore']);

export const COOKED_AT_ONCE = 8;
/** One for each bot that fits in the mine, before the iron goes to armor. */
const MINERS = 2;
/** One for each side of the base. */
export const MAX_BUILDERS = 4;
/** Less than this is not worth a trip around the wall. */
export const WALL_LOAD = 32;
/** Stone for the slabs of half a roof. */
export const ROOF_LOAD = 48;
/** For the window over the moat and the holes of the channel. */
export const WATER_STONE = 24;
const TORCHES = 4;
/** Three furnaces, and something left for tools. */
const MORE_FURNACES_STONE = 32;
/** Wood for all the ladders and trapdoors of a moat, and a table to make them on. */
export const TRAP_LOGS = 14;
/** Armor and tools for a few more bots; whoever has nothing else to do digs for it. */
const IRON_RESERVE = 128;
const isNamed = (...names: string[]) => (name: string) => names.includes(name);

/**
 * What a base needs now, one stage after the other: a place and a chest, wood
 * and stone, table and furnace, light, cooked food, moat and wall, and then
 * iron: tools for the miners, armor and sword for everybody.
 * Nothing is asked for before what it depends on, or past what the next stages use.
 */
export function goalsOf(base: BaseStatus): Goal[] {
  const { built, members, stored } = base;
  const goals: Goal[] = [];
  const want = (key: GoalKey, workers: number, isNeeded: boolean) => { if (isNeeded) goals.push({ key, workers }); };

  want('level', 2, !built.has('yard'));
  // A chest placed before the ground is level can end up buried in it
  if (base.chests === 0) {
    // The table goes first, and the chest is made on it
    want('table', 1, built.has('yard') && !built.has('table'));
    want('chest', 1, built.has('yard') && (built.has('table') || base.bringsChest));
    want('wood', members, true);
    return goals;
  }

  const food = stored(isEdible);
  const logs = stored(isLog);
  const stone = stored(isNamed('cobblestone'));
  const coal = stored(isNamed('coal', 'charcoal'));
  const torches = stored(isNamed('torch'));
  const rawIron = stored(isNamed('raw_iron'));
  const ingots = stored(isNamed('iron_ingot'));
  const buckets = stored(name => name.endsWith('bucket'));
  const hasFurnace = built.has('furnace');
  const isLit = built.has('light');
  const hasFuel = stored(isFuel) >= 6;

  want('chest', 1, base.freeSlots < 8 && logs >= 3);
  want('table', 1, !built.has('table') && logs >= 1);
  want('furnace', 1, !hasFurnace && built.has('table') && stone >= 8);
  want('light', 1, !isLit && torches >= TORCHES);
  want('torches', 1, !isLit && torches < TORCHES && coal >= 1 && logs >= 1);
  want('charcoal', 1, hasFurnace && !isLit && torches < TORCHES && coal === 0 && logs >= 4);
  // One down in the mine, one at the trees and the others at the moat, until there is a furnace and light.
  // Everybody starts with a full stomach, so the food can wait
  want('stone', isLit ? 2 : 1, stone < 24);
  want('food', Math.ceil(members / 4), hasFurnace && food < members * 2);
  want('wood', isLit ? 2 : 1, logs < 16);
  want('cook', 1, hasFurnace && hasFuel && stored(isRawFood) >= COOKED_AT_ONCE);
  if (!isLit) {
    want('moat', 2, !built.has('moat'));
    // With everybody at work and still a pair of hands left
    want('wood', 2, logs < 32);
    want('stone', 2, stone < 48);
    return goals;
  }

  want('furnaces', 1, hasFurnace && !built.has('furnaces') && stone >= MORE_FURNACES_STONE);

  // The wall stands on the strip the moat is dug from, so the moat comes first
  const hasMoat = built.has('moat');
  want('moat', MAX_BUILDERS, !hasMoat);
  // Before the wall: until the ladders are there, nobody who falls in gets out
  want('traps', 1, hasMoat && !built.has('traps') && logs >= TRAP_LOGS);
  want('wall', 2, hasMoat && !built.has('wall') && stone >= WALL_LOAD);
  want('gate', 1, hasMoat && !built.has('gate') && built.has('wall') && logs >= 3);

  want('roof', 1, built.has('wall') && built.has('gate') && !built.has('roof') && stone >= ROOF_LOAD);

  const hasWater = built.has('water');
  want('harvest', 1, hasWater && !built.has('harvest'));
  want('water', 1, built.has('traps') && built.has('gate') && !hasWater && buckets > 0 && stone >= WATER_STONE);

  want('iron', 1, rawIron >= 3 && hasFuel);
  want('bucket', 1, ingots >= 3 && buckets === 0 && !hasWater && base.ironPickaxes > 0);
  // These make the rest of the iron come faster
  want('pickaxe', 1, ingots >= 3 && logs >= 1 && base.ironPickaxes < Math.min(MINERS, members));
  want('outfit', 2, ingots >= 2 && logs >= 1 && base.ingotsToOutfit > 0);
  want('pickaxe', 1, ingots >= 3 && logs >= 1 && base.ironPickaxes < members);
  const ironWanted = (members - base.ironPickaxes) * 3 + base.ingotsToOutfit + (buckets === 0 ? 3 : 0);
  want('ore', Math.max(2, members - 3), rawIron + ingots < ironWanted);

  // Reserves for whoever arrives and for the next constructions
  want('wood', 2, logs < 64);
  want('stone', 2, stone < 160);
  want('food', 2, food < members * 6);
  want('ore', members, rawIron + ingots < IRON_RESERVE);
  return goals;
}
