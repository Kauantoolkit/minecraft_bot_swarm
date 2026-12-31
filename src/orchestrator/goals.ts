import { basePlan, isReady, Stage, STAGES } from '../domain/value-objects/Blueprint';
import type { StageWork } from '../ipc/messages';
import { isEdible, isFuel, isLog, isRawFood } from '../domain/value-objects/CarryPolicy';

/** Stages of the base go by their own name. */
export type GoalKey =
  | Stage | 'food' | 'wood' | 'stone' | 'cook' | 'charcoal' | 'torches' | 'ore' | 'iron' | 'pickaxe' | 'diamond_pickaxe' | 'bucket' | 'outfit' | 'harvest';

export interface Goal {
  key: GoalKey;
  /** How many bots may work on it at the same time. */
  workers: number;
}

/** What the colony knows about a base when it decides what to do next. */
export interface BaseStatus {
  members: number;
  /** Bots that already own a pickaxe of iron, or a better one. */
  ironPickaxes: number;
  diamondPickaxes: number;
  /** Ingots it still takes for everybody to have shield and armor. */
  ingotsToProtect: number;
  /** Ingots it still takes for everybody to have armor and sword. */
  ingotsToOutfit: number;
  chests: number;
  freeSlots: number;
  /** What is different from the plan, or null while nobody at home has looked. */
  work: Partial<Record<Stage, StageWork>> | null;
  /** The wall was closed once: from then on, whatever is missing was destroyed. */
  isClosed: boolean;
  /** Somebody already emptied the moat today. */
  isHarvested: boolean;
  /** Stacks lying in the moat. */
  litter: number;
  stored(matches: (name: string) => boolean): number;
}

/** Seconds of work at the yard with what is in the chest, and everybody gains from it. */
export const QUICK_JOBS: ReadonlySet<GoalKey> = new Set<GoalKey>(['ladders', 'yard', 'workshop', 'storage', 'light', 'torches', 'charcoal', 'outfit', 'cook']);
/** Digging stone, which by hand takes for ever and drops nothing. */
export const NEED_PICKAXE: ReadonlySet<GoalKey> = new Set<GoalKey>(['stone', 'moat', 'ore', 'waterworks', 'lining', 'upstairs']);
/** What closes the base. While any of it is missing everybody in there is in danger. */
export const DEFENSES: readonly Stage[] = ['yard', 'ladders', 'moat', 'wall', 'gate', 'roof', 'traps', 'light'];
/** With these up a night at home is better than one in a hole outside. The roof is work for that night. */
export const ENCLOSURE: readonly Stage[] = ['yard', 'wall', 'gate', 'light'];
/** Those that can be built from behind the wall. */
export const INDOOR_STAGES: ReadonlySet<GoalKey> = new Set<GoalKey>(['yard', 'workshop', 'storage', 'light', 'wall', 'gate', 'roof', 'storeroom']);

export const COOKED_AT_ONCE = 8;
/** One for each side of the base. */
const MAX_BUILDERS = 4;
/** Less than this is not worth a trip around the wall. */
const WALL_LOAD = 32;
const ROOF_LOAD = 48;
/** Tools and furnaces come first, and there is a lot of ground to change for stone. */
const LINING_LOAD = 96;
const TORCHES = 4;
/** Stacks worth going down for. */
const LITTER = 6;
/** Armor and tools for a few more bots; whoever has nothing else to do digs for it. */
const IRON_RESERVE = 128;
const FURNACES = basePlan().parts.filter(({ name }) => name === 'furnace').length;
const isNamed = (...names: string[]) => (name: string) => names.includes(name);

/**
 * What a base needs now, one stage after the other: a place and a chest, wood
 * and stone, table and furnace, light, cooked food, moat and wall, and then
 * iron: a pickaxe for one miner, a shield for everybody, armor, and the swords last.
 * Nothing is asked for before what it depends on, or past what the next stages use.
 */
export function goalsOf(base: BaseStatus): Goal[] {
  const { work, members, stored } = base;
  const goals: Goal[] = [];
  const lacks = (stage: Stage) => !work || !!work[stage];
  const isStage = (key: GoalKey): key is Stage => (STAGES as readonly GoalKey[]).includes(key);
  const want = (key: GoalKey, workers: number, isNeeded: boolean) => {
    if (isNeeded && (!isStage(key) || (work && lacks(key) && isReady(key, lacks)))) goals.push({ key, workers });
  };
  const missing = (stage: Stage, name: string) => (work ? work[stage]?.items[name] ?? 0 : Infinity);

  // Before anything else, what a creeper took
  if (base.isClosed) for (const stage of DEFENSES) want(stage, 2, true);
  else want('yard', 2, true);

  const hasTable = missing('workshop', 'crafting_table') === 0;
  // A chest placed before the ground is level can end up buried in it
  if (base.chests === 0) {
    // The table goes first, and the chest is made on it
    want('workshop', 1, !lacks('yard') && !hasTable);
    want('storage', 1, !lacks('yard') && hasTable);
    want('wood', members, true);
    return goals;
  }

  const food = stored(isEdible);
  const raw = stored(isRawFood);
  const logs = stored(isLog);
  const stone = stored(isNamed('cobblestone'));
  const coal = stored(isNamed('coal', 'charcoal'));
  const torches = stored(isNamed('torch'));
  const rawIron = stored(isNamed('raw_iron'));
  const ingots = stored(isNamed('iron_ingot'));
  const buckets = stored(name => name.endsWith('bucket'));
  const hasFurnace = missing('workshop', 'furnace') < FURNACES;
  const isLit = !lacks('light');
  const hasFuel = stored(isFuel) >= 6;

  // Until there is a wall the wood is for other things
  want('storage', 1, (base.isClosed || base.freeSlots < 8) && logs >= 3);
  want('workshop', 1, hasTable ? !hasFurnace && stone >= 8 : logs >= 1);
  want('light', 1, torches >= TORCHES);
  want('torches', 1, !isLit && torches < TORCHES && coal >= 1 && logs >= 1);
  want('charcoal', 1, hasFurnace && !isLit && torches < TORCHES && coal === 0 && logs >= 4);
  // One down in the mine, one at the trees and the others at the moat, until there is a furnace and light.
  // Everybody starts with a full stomach, so the food can wait
  want('stone', isLit ? 2 : 1, stone < 24);
  want('food', Math.ceil(members / 4), hasFurnace && food + raw < members * 2);
  want('wood', isLit ? 2 : 1, logs < 16);
  // Nobody eats it raw, so with nothing else to eat even one piece is worth the fire
  want('cook', 1, hasFurnace && stored(isFuel) >= 1 && raw >= (food < members ? 1 : COOKED_AT_ONCE));
  want('ladders', 1, logs >= 2);
  if (!isLit) {
    want('moat', 2, true);
    // With everybody at work and still a pair of hands left
    want('wood', 2, logs < 32);
    want('stone', 2, stone < 48);
    want('moat', MAX_BUILDERS, true);
    return goals;
  }

  want('workshop', 1, hasFurnace && missing('workshop', 'furnace') > 0 && stone >= 32);

  want('moat', MAX_BUILDERS, true);
  // What was dug is what the wall is made of, and it is gone in five minutes
  want('harvest', 1, !lacks('moat') && !lacks('ladders') && (base.litter >= LITTER || (base.isClosed && !base.isHarvested)));
  want('wall', 2, stone >= WALL_LOAD);
  want('gate', 1, logs >= 2);
  want('roof', 1, stone >= ROOF_LOAD);
  want('traps', 1, logs >= 3);

  const isFort = DEFENSES.every(stage => !lacks(stage));
  // A colony with nowhere to put things stops, and all it digs out is what the floor is made of
  want('upstairs', 2, isFort && stone >= WALL_LOAD);
  want('attic', 2, isFort && stone >= ROOF_LOAD);
  want('storeroom', 1, isFort && logs >= 3);

  want('waterworks', 2, isFort && stone >= WALL_LOAD);
  want('water', 1, isFort && buckets > 0);

  want('iron', 1, rawIron >= 3 && hasFuel);
  want('bucket', 1, ingots >= 3 && buckets === 0 && lacks('water') && base.ironPickaxes > 0);
  want('diamond_pickaxe', 1, stored(isNamed('diamond')) >= 3 && logs >= 1 && base.diamondPickaxes < members);
  // Iron digs only the diamonds, so one miner with it is enough until nobody lacks a shield or armor
  want('pickaxe', 1, ingots >= 3 && logs >= 1 && base.ironPickaxes < (base.ingotsToProtect > 0 ? 1 : members));
  want('outfit', 2, ingots >= 1 && logs >= 1 && base.ingotsToOutfit > 0);
  const ironWanted = (members - base.ironPickaxes) * 3 + base.ingotsToOutfit + (buckets === 0 ? 3 : 0);
  want('ore', Math.max(2, members - 3), rawIron + ingots < ironWanted);

  want('lining', 2, isFort && !lacks('waterworks') && stone >= LINING_LOAD);

  // The channel under the moat is stone too, and has to be dug anyway
  want('waterworks', 2, !isFort);

  // Reserves for whoever arrives and for the next constructions
  want('wood', 2, logs < 64);
  want('stone', members, stone < 160);
  want('food', 2, food < members * 6);
  want('ore', members, rawIron + ingots < IRON_RESERVE);
  return goals;
}
