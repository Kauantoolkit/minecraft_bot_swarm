import { isLog } from '../domain/value-objects/CarryPolicy';
import { affordable, logsFor, recipeOf, stoneFor } from '../domain/value-objects/Recipes';
import type { Stage } from '../domain/value-objects/Blueprint';
import type { Supply, TaskDescriptor } from '../ipc/messages';
import type { GoalContext } from './goalTasks';

/** What fits in a bag next to everything else. */
const STONE_LOAD = 128;
const SLAB_LOAD = 96;
/** Chests one builder makes and places at a time. */
const CHEST_LOAD = 4;
/** With less stone than this one furnace is enough, and the rest is for tools. */
const MORE_FURNACES_STONE = 32;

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
    const recipe = recipeOf(name);
    // Any wood will do, so what it has may have another name
    const kind = /_(trapdoor|fence_gate)$/.exec(name)?.[0];
    const owned = Math.min(wanted, carried(other => (kind ? other.endsWith(kind) : other === name)));
    if (name === 'torch') { // the goal for torches comes before the light
      const found = stock.find(chests, other => other === name, wanted - owned);
      supplies.push(...found);
      pieces += owned + total(found);
    } else if (recipe && !recipe.cobblestone) {
      const count = name === 'chest' ? Math.min(wanted, chests.length === 0 ? 1 : CHEST_LOAD) : wanted;
      if (owned >= count) { pieces += owned; continue; }
      if (chests.length === 0) { // the first ones are made with what the builder gathers
        makes.push({ itemName: name, count });
        pieces += count;
        continue;
      }
      const possible = affordable(count - owned, total(stock.find(chests, isLog, logsFor(count, recipe))), pieces => logsFor(pieces, recipe));
      if (possible > 0) {
        const logs = stock.find(chests, isLog, logsFor(possible, recipe));
        const wood = logs[0].itemName.replace('stripped_', '').replace(/_(log|stem)$/, '');
        supplies.push(...logs);
        makes.push({ itemName: kind ? `${wood}${kind}` : name, count: owned + possible });
      }
      pieces += owned + possible;
    } else if (recipe) {
      const limit = name === 'cobblestone_slab' ? SLAB_LOAD : stoneLeft >= MORE_FURNACES_STONE ? wanted : 1;
      const possible = affordable(Math.min(limit, wanted) - owned, stoneLeft, pieces => stoneFor(pieces, recipe));
      if (possible > 0) {
        takeStone(stoneFor(possible, recipe));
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
    }
  }
  if (stoneTaken > 0) supplies.push(...stock.find(chests, name => name === 'cobblestone', stoneTaken));

  const itemsWanted = Object.values(work.items).reduce((sum, count) => sum + count, 0);
  // What comes out of the moat is what the holes of the yard are filled with. Out of rock, only with a pickaxe
  const takesFromMoat = stage === 'yard' && !ctx.isIndoors;
  const canDigForIt = takesFromMoat && !!ctx.work.moat && carried(name => name.endsWith('_pickaxe')) > 0;
  if (pieces === 0 && work.cells <= itemsWanted && !canDigForIt) return null; // nothing to dig either
  const stages: Stage[] = takesFromMoat ? ['yard', 'moat'] : [stage];
  return { id: ctx.id, type: 'build', params: { site: ctx.site, stages, supplies, makes, isIndoors: ctx.isIndoors } };
}
