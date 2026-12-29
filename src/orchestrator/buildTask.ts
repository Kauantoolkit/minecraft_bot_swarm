import { isLog } from '../domain/value-objects/CarryPolicy';
import type { Stage } from '../domain/value-objects/Blueprint';
import type { Supply, TaskDescriptor } from '../ipc/messages';
import type { GoalContext } from './goalTasks';

/** What fits in a bag next to everything else. */
const STONE_LOAD = 128;
const SLAB_LOAD = 96;
/** With less stone than this one furnace is enough, and the rest is for tools. */
const MORE_FURNACES_STONE = 32;

/** What one round at the table takes, sticks included, and how many pieces come out of it. */
interface Recipe { takes: number; gives: number }
const OF_PLANKS: Array<[RegExp, Recipe]> = [
  [/^crafting_table$/, { takes: 4, gives: 1 }], [/^chest$/, { takes: 8, gives: 1 }], [/^ladder$/, { takes: 4, gives: 3 }],
  [/_trapdoor$/, { takes: 6, gives: 2 }], [/_fence_gate$/, { takes: 4, gives: 1 }],
];
const OF_STONE: Array<[RegExp, Recipe]> = [[/^furnace$/, { takes: 8, gives: 1 }], [/^cobblestone_slab$/, { takes: 3, gives: 6 }]];
const PLANKS_IN_LOG = 4;

const recipeFor = (table: Array<[RegExp, Recipe]>, name: string) => table.find(([pattern]) => pattern.test(name))?.[1];
const costOf = (count: number, { takes, gives }: Recipe) => Math.ceil(count / gives) * takes;
const affordable = (material: number, { takes, gives }: Recipe) => Math.floor(material / takes) * gives;
const total = (supplies: Supply[]) => supplies.reduce((sum, { count }) => sum + count, 0);

/**
 * What it takes to go on with a stage of the base, from what is missing in it
 * and what the chests have. As much as there is for: whoever comes next goes on
 * from there. Null when there is nothing to do it with.
 */
export function buildTask(ctx: GoalContext, stage: Stage): TaskDescriptor | null {
  const work = ctx.work[stage];
  if (!work) return null;
  const supplies: Supply[] = [];
  const makes: Array<{ itemName: string; count: number }> = [];
  const { stock, chests, carried } = ctx;
  let stoneLeft = stock.count(chests, name => name === 'cobblestone');
  let stoneTaken = 0;
  let pieces = 0;
  const takeStone = (count: number) => { stoneLeft -= count; stoneTaken += count; };

  for (const [name, wanted] of Object.entries(work.items)) {
    const planks = recipeFor(OF_PLANKS, name);
    const stones = recipeFor(OF_STONE, name);
    // Any wood will do, so what it has may have another name
    const kind = /_(trapdoor|fence_gate)$/.exec(name)?.[0];
    const owned = Math.min(wanted, carried(other => (kind ? other.endsWith(kind) : other === name)));
    if (planks) {
      const count = name === 'chest' ? 1 : wanted;
      if (owned >= count) { pieces += owned; continue; }
      if (chests.length === 0) { // the first ones are made with what the builder gathers
        makes.push({ itemName: name, count });
        pieces += count;
        continue;
      }
      const possible = Math.min(count - owned, affordable(total(stock.find(chests, isLog, count * planks.takes)) * PLANKS_IN_LOG, planks));
      if (possible > 0) {
        const logs = stock.find(chests, isLog, Math.ceil(costOf(possible, planks) / PLANKS_IN_LOG));
        const wood = logs[0].itemName.replace('stripped_', '').replace(/_(log|stem)$/, '');
        supplies.push(...logs);
        makes.push({ itemName: kind ? `${wood}${kind}` : name, count: owned + possible });
      }
      pieces += owned + possible;
    } else if (stones) {
      const limit = name === 'cobblestone_slab' ? SLAB_LOAD : stoneLeft >= MORE_FURNACES_STONE ? wanted : 1;
      const possible = Math.min(limit - owned, wanted - owned, affordable(stoneLeft, stones));
      if (possible > 0) {
        takeStone(costOf(possible, stones));
        makes.push({ itemName: name, count: owned + possible });
      }
      pieces += owned + Math.max(0, possible);
    } else if (name === 'cobblestone' || name === 'dirt') {
      const serves = (other: string) => other === 'cobblestone' || other === name;
      const needed = Math.min(wanted, STONE_LOAD);
      const inBag = Math.min(needed, carried(serves));
      const earth = name === 'dirt' ? stock.find(chests, other => other === 'dirt', needed - inBag) : [];
      const stone = Math.min(needed - inBag - total(earth), stoneLeft);
      supplies.push(...earth);
      if (stone > 0) takeStone(stone);
      pieces += inBag + total(earth) + stone;
    } else {
      const found = stock.find(chests, other => other === name, wanted - owned);
      supplies.push(...found);
      pieces += owned + total(found);
    }
  }
  if (stoneTaken > 0) supplies.push(...stock.find(chests, name => name === 'cobblestone', stoneTaken));

  const itemsWanted = Object.values(work.items).reduce((sum, count) => sum + count, 0);
  if (pieces === 0 && work.cells <= itemsWanted) return null; // nothing to dig either
  // The earth out of the moat is what the holes of the yard are filled with
  const stages: Stage[] = stage === 'yard' && !ctx.isIndoors ? ['yard', 'moat'] : [stage];
  return { id: ctx.id, type: 'build', params: { site: ctx.site, stages, supplies, makes, isIndoors: ctx.isIndoors } };
}
