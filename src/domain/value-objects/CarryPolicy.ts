/** What a bot keeps for itself. Everything above these amounts goes to the chest. */

export interface CarriedItem {
  name: string;
  count: number;
}

const GEAR = /(pickaxe|_axe|shovel|_hoe|sword|helmet|chestplate|leggings|boots|shield|bow|fishing_rod|shears)$/;

const EDIBLE = new Set([
  'beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon',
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

export function hasStoneGear(items: CarriedItem[]): boolean {
  const owns = (tool: string) =>
    items.some(i => i.name.endsWith(tool) && !i.name.startsWith('wooden_') && !i.name.startsWith('golden_'));
  return owns('_pickaxe') && owns('_sword') && owns('_axe');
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
    if (isEdible(name)) {
      keep = Math.min(foodToKeep, total);
      foodToKeep -= keep;
    }
    if (total > keep) surplus.push({ name, count: total - keep });
  }
  return surplus;
}
