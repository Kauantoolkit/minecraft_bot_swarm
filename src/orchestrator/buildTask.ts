import { isLog } from '../domain/value-objects/CarryPolicy';
import type { Stage } from '../domain/value-objects/Blueprint';
import type { Supply, TaskDescriptor } from '../ipc/messages';
import type { GoalContext } from './goalTasks';

/** What fits in a bag next to everything else. */
const STONE_LOAD = 128;
const SLAB_LOAD = 96;
/** With less stone than this one furnace is enough, and the rest is for tools. */
const MORE_FURNACES_STONE = 32;

/** Planks in each piece, counting its sticks. Ladders come three at a time. */
const PLANKS: Array<[RegExp, number]> = [
  [/^crafting_table$/, 4], [/^chest$/, 8], [/^ladder$/, 4 / 3], [/_trapdoor$/, 3], [/_fence_gate$/, 4],
];
const STONES: Array<[RegExp, number]> = [[/^furnace$/, 8], [/^cobblestone_slab$/, 0.5]];

const unitsOf = (table: Array<[RegExp, number]>, name: string) => table.find(([pattern]) => pattern.test(name))?.[1];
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
    const planks = unitsOf(PLANKS, name);
    const stones = unitsOf(STONES, name);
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
      const inStock = stock.count(chests, isLog);
      const affordable = Math.min(count - owned, Math.floor((inStock * 4) / planks));
      const logs = stock.find(chests, isLog, Math.ceil((affordable * planks) / 4));
      const possible = Math.min(affordable, Math.floor((total(logs) * 4) / planks));
      if (possible > 0) {
        const wood = logs[0].itemName.replace('stripped_', '').replace(/_(log|stem)$/, '');
        supplies.push(...logs);
        makes.push({ itemName: kind ? `${wood}${kind}` : name, count: owned + possible });
      }
      pieces += owned + possible;
    } else if (stones) {
      const limit = name === 'cobblestone_slab' ? SLAB_LOAD : stoneLeft >= MORE_FURNACES_STONE ? wanted : 1;
      const possible = Math.min(limit - owned, wanted - owned, Math.floor(stoneLeft / stones));
      if (possible > 0) {
        takeStone(Math.ceil(possible * stones));
        makes.push({ itemName: name, count: owned + possible });
      }
      pieces += owned + Math.max(0, possible);
    } else if (name === 'cobblestone' || name === 'dirt') {
      const isEarth = (other: string) => other === 'dirt' || (name === 'dirt' && other === 'cobblestone');
      const inBag = Math.min(wanted, STONE_LOAD, carried(other => other === name || (stage !== 'lining' && isEarth(other))));
      const missing = Math.min(wanted, STONE_LOAD) - inBag;
      const earth = stage === 'lining' ? [] : stock.find(chests, other => other === 'dirt', missing);
      const stone = name === 'cobblestone' || total(earth) < missing ? Math.min(missing, stoneLeft) : 0;
      if (stone > 0) takeStone(stone); else supplies.push(...earth);
      pieces += inBag + (stone > 0 ? stone : total(earth));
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
