import { isEdible, isFuel, isLog, isRawFood } from '../domain/value-objects/CarryPolicy';

export type GoalKey =
  | 'level' | 'chest' | 'food' | 'wood' | 'stone' | 'table' | 'furnace' | 'cook' | 'charcoal' | 'torches' | 'light'
  | 'ore' | 'iron' | 'pickaxe' | 'bucket' | 'sword';

export interface Goal {
  key: GoalKey;
  /** How many bots may work on it at the same time. */
  workers: number;
}

/** What the colony knows about a base when it decides what to do next. */
export interface BaseStatus {
  members: number;
  /** Bots that already own each iron tool. */
  ironPickaxes: number;
  ironSwords: number;
  chests: number;
  freeSlots: number;
  built: ReadonlySet<string>;
  stored(matches: (name: string) => boolean): number;
}

export const COOKED_AT_ONCE = 8;
const TORCHES = 4;
const isNamed = (...names: string[]) => (name: string) => names.includes(name);

/**
 * What a base needs now, one stage after the other: a place and a chest, wood
 * and stone, table and furnace, light, cooked food, and then iron for all.
 * Nothing is asked for before what it depends on, or past what the next stages use.
 */
export function goalsOf(base: BaseStatus): Goal[] {
  const { built, members, stored } = base;
  const goals: Goal[] = [];
  const want = (key: GoalKey, workers: number, isNeeded: boolean) => { if (isNeeded) goals.push({ key, workers }); };

  want('level', 2, !built.has('yard'));
  want('chest', 1, base.chests === 0);
  if (base.chests === 0) return goals;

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
  want('food', Math.ceil(members / 4), food < members * 2);
  want('wood', 2, logs < 16);
  want('stone', 2, stone < 24);
  want('cook', 1, hasFurnace && hasFuel && stored(isRawFood) >= COOKED_AT_ONCE);
  if (!isLit) return goals;

  want('iron', 1, rawIron >= 3 && hasFuel);
  // One pickaxe first: it is what makes the rest of the iron come faster
  want('pickaxe', 1, ingots >= 3 && logs >= 1 && base.ironPickaxes === 0);
  want('bucket', 1, ingots >= 3 && buckets === 0 && base.ironPickaxes > 0);
  want('pickaxe', 1, ingots >= 3 && logs >= 1 && base.ironPickaxes < members);
  want('sword', 1, ingots >= 2 && logs >= 1 && base.ironPickaxes === members && base.ironSwords < members);
  const ironWanted = (members - base.ironPickaxes) * 3 + (members - base.ironSwords) * 2 + (buckets === 0 ? 3 : 0);
  want('ore', 2, rawIron + ingots < ironWanted);

  // Reserves for whoever arrives and for the next constructions
  want('wood', 2, logs < 64);
  want('stone', 2, stone < 160);
  want('food', 2, food < members * 6);
  return goals;
}
