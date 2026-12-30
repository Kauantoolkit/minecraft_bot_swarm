/** What one round of crafting takes, and how many pieces come out of it: nobody makes a single trapdoor. */
export interface Recipe {
  planks: number;
  sticks: number;
  cobblestone: number;
  gives: number;
}

const PLANKS_IN_LOG = 4;
const recipe = (gives: number, uses: Partial<Omit<Recipe, 'gives'>>): Recipe => ({ planks: 0, sticks: 0, cobblestone: 0, ...uses, gives });

const RECIPES: Array<[RegExp, Recipe]> = [
  [/^crafting_table$/, recipe(1, { planks: 4 })],
  [/^chest$/, recipe(1, { planks: 8 })],
  [/^ladder$/, recipe(3, { sticks: 7 })],
  [/_trapdoor$/, recipe(2, { planks: 6 })],
  [/_fence_gate$/, recipe(1, { planks: 2, sticks: 4 })],
  [/^torch$/, recipe(4, { sticks: 1 })],
  [/^(iron|diamond)_pickaxe$/, recipe(1, { sticks: 2 })],
  [/^iron_sword$/, recipe(1, { sticks: 1 })],
  [/^shield$/, recipe(1, { planks: 6 })],
  [/^furnace$/, recipe(1, { cobblestone: 8 })],
  [/^cobblestone_slab$/, recipe(6, { cobblestone: 3 })],
];

export function recipeOf(name: string): Recipe | null {
  return RECIPES.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

/** Four sticks at a time, out of two planks. */
export function planksForSticks(sticks: number): number { return Math.ceil(sticks / 4) * 2; }

export function logsFor(count: number, { planks, sticks, gives }: Recipe): number {
  const rounds = Math.ceil(count / gives);
  return Math.ceil((rounds * planks + planksForSticks(rounds * sticks)) / PLANKS_IN_LOG);
}

export function stoneFor(count: number, { cobblestone, gives }: Recipe): number { return Math.ceil(count / gives) * cobblestone; }

/** The most of `wanted` that costs no more than there is. */
export function affordable(wanted: number, budget: number, costOf: (count: number) => number): number {
  let count = Math.max(0, wanted);
  while (count > 0 && costOf(count) > budget) count--;
  return count;
}
