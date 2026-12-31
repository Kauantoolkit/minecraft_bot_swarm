/** What a bot keeps for itself. Everything above these amounts goes to the chest. */

export interface CarriedItem {
  name: string;
  count: number;
}

const GEAR = /(pickaxe|_axe|shovel|_hoe|sword|helmet|chestplate|leggings|boots|shield|bow|fishing_rod|shears)$/;

/** Nothing raw: chicken is poison, and any other meat is worth three times as much out of the furnace. */
const EDIBLE = new Set([
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_rabbit',
  'cooked_cod', 'cooked_salmon', 'bread', 'apple', 'carrot', 'baked_potato', 'potato',
  'sweet_berries', 'melon_slice', 'cookie', 'pumpkin_pie', 'golden_apple',
]);

export const FOOD_RESERVE = 5;

const RESERVES: Record<string, number> = {
  crafting_table: 1,
  furnace: 1,
  chest: 1,
  dirt: 16,
  cobblestone: 16,
  stick: 8,
};

export function isLog(name: string): boolean {
  return /_log$|^(crimson|warped)_stem$/.test(name); // other stems are plants
}

/** Earth and plain stone: what closes a hole and is worth nothing else. */
export const FILLERS: readonly string[] = ['dirt', 'coarse_dirt', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite'];

export function isFuel(name: string): boolean {
  return name === 'coal' || name === 'charcoal' || isLog(name);
}

export function isRawFood(name: string): boolean {
  return EDIBLE.has(`cooked_${name}`);
}

export function isEdible(name: string): boolean {
  return EDIBLE.has(name);
}

export function countWhere(items: CarriedItem[], matches: (name: string) => boolean): number {
  return items.reduce((total, item) => (matches(item.name) ? total + item.count : total), 0);
}

export function countFood(items: CarriedItem[]): number {
  return countWhere(items, isEdible);
}

/** Also what still has to be cooked: what a hunt brings back. */
export function countProvisions(items: CarriedItem[]): number {
  return countWhere(items, name => isEdible(name) || isRawFood(name));
}

/** A pickaxe that gets diamonds. */
export function isPickaxeForDiamond(name: string): boolean {
  return /^(iron|diamond|netherite)_pickaxe$/.test(name);
}

/** A pickaxe to spend on stone. The one of iron is kept for what stone cannot get. */
export function isPickaxeForStone(name: string): boolean {
  return name.endsWith('_pickaxe') && name !== 'iron_pickaxe';
}

export function hasStoneGear(items: CarriedItem[]): boolean {
  const owns = (tool: string) => items.some(({ name }) => name.endsWith(tool) && !name.startsWith('wooden_') && !name.startsWith('golden_')
    && (tool !== '_pickaxe' || isPickaxeForStone(name)));
  return owns('_pickaxe') && owns('_sword') && owns('_axe') && owns('_shovel');
}

/** What a bot wears and wields to fight, and the ingots each piece takes. What helps most comes first. */
export const IRON_SET: Record<string, number> = {
  shield: 1,
  iron_chestplate: 8,
  iron_leggings: 7,
  iron_helmet: 5,
  iron_boots: 4,
  iron_sword: 2,
};

/** Pieces of the set a bot does not have, neither on nor in its bag. */
export function missingFromSet(items: CarriedItem[]): string[] {
  return Object.keys(IRON_SET).filter(piece => !items.some(item => item.name === piece));
}

/** What keeps it alive. The sword is not in it: the stone one does until then. */
export function missingProtection(items: CarriedItem[]): string[] {
  return missingFromSet(items).filter(piece => piece !== 'iron_sword');
}

export function ingotsFor(pieces: string[]): number {
  return pieces.reduce((total, piece) => total + IRON_SET[piece], 0);
}

/** Items to hand over, already discounting what the bot keeps. */
export function surplusOf(items: CarriedItem[]): CarriedItem[] {
  const totals = new Map<string, number>();
  for (const item of items) totals.set(item.name, (totals.get(item.name) ?? 0) + item.count);

  let foodToKeep = FOOD_RESERVE;
  // Cooked food first, so the reserve is made of the best the bot has
  const names = [...totals.keys()].sort((a, b) => Number(b.startsWith('cooked_')) - Number(a.startsWith('cooked_')));

  const surplus: CarriedItem[] = [];
  for (const name of names) {
    if (GEAR.test(name)) continue;
    const total = totals.get(name)!;
    let keep = RESERVES[name] ?? 0;
    // Either will do to close a hole or climb out of one, and the base has no use for the earth
    if (name === 'cobblestone') keep = Math.max(0, keep - (totals.get('dirt') ?? 0));
    if (isEdible(name)) {
      keep = Math.min(foodToKeep, total);
      foodToKeep -= keep;
    }
    if (total > keep) surplus.push({ name, count: total - keep });
  }
  return surplus;
}
