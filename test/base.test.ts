import assert from 'node:assert/strict';
import test from 'node:test';
import { Vec3 } from 'vec3';
import {
  avenueLength, chestHalves, chestSpots, flightCells, FLOOR_HEIGHT, furnaceSpots, isStairwell, gateSpots, isInMoat, landingOf, isInsideWall, isNearAvenue, isStairCell, mineDoorAt, mineDoors, mineLength, mineLevels, mineStep, moatDepthAt, moatLadders, moatTraps, roofCells, tableSpot, torchSpots,
} from '../src/domain/value-objects/BasePlan';
import { basePlan, judge, materialFor, Part, STAGES, Standing } from '../src/domain/value-objects/Blueprint';
import { CATCHES, catchSpot, killGaps, killRoom, springSpots } from '../src/domain/value-objects/Waterworks';
import { countWhere, hasStoneGear, missingFromSet } from '../src/domain/value-objects/CarryPolicy';
import type { ItemSummary, StageWork } from '../src/ipc/messages';
import { piecesInTurn, taskForGoal, GoalContext } from '../src/orchestrator/goalTasks';
import { BaseStatus, DEFENSES, goalsOf } from '../src/orchestrator/goals';
import { isHeadUnderWater } from '../src/infrastructure/mineflayer/behaviors/BreathBehavior';
import { inletsOf } from '../src/infrastructure/mineflayer/behaviors/sealing';
import { Setbacks } from '../src/orchestrator/Setbacks';
import { Mine, MineOwner } from '../src/orchestrator/Mine';
import { Stock } from '../src/orchestrator/Stock';

const O = new Vec3(0, 0, 0);
const plan = basePlan();
const at = (name: string) => plan.parts.filter(part => part.name.endsWith(name)).map(part => part.at.toString()).sort();
const spots = (cells: Vec3[]) => cells.map(String).sort();
const block = (name: string, properties: Record<string, unknown> = {}, isSolid = true): Standing =>
  ({ name, boundingBox: isSolid ? 'block' : 'empty', getProperties: () => properties });

test('the schematic has everything where the bots look for it', () => {
  assert.deepEqual(at('chest'), spots([...chestSpots(O), ...chestHalves(O)]));
  assert.deepEqual(spots(plan.parts.filter(part => part.joins).map(part => part.at)), spots(chestHalves(O)));
  assert.deepEqual(at('furnace'), spots(furnaceSpots(O)));
  assert.deepEqual(at('crafting_table'), spots([tableSpot(O)]));
  assert.deepEqual(at('torch'), spots(torchSpots(O)));
  assert.deepEqual(at('_fence_gate'), spots(gateSpots(O)));
  assert.deepEqual(at('ladder'), spots(moatLadders(O).map(piece => piece.cell)));
  assert.deepEqual(at('_trapdoor'), spots(moatTraps(O).map(piece => piece.cell)));
  assert.deepEqual(at('water'), spots(springSpots(O)));
  for (const cell of roofCells(O)) assert.equal(plan.wantedAt(cell)?.name, 'cobblestone');
});

test('the steps lead up to the storeroom, with room for the head all the way', () => {
  const open = (x: number, y: number, z: number) => /^(air|torch)$/.test(plan.wantedAt(new Vec3(x, y, z))?.name ?? 'air');
  for (let i = 0; i <= FLOOR_HEIGHT; i++) {
    const [x, feet, z] = [4 - i, i + 1, -3];
    assert.ok(plan.isSolidAt(new Vec3(x, feet - 1, z)), `nothing to step on at ${x},${feet}`);
    for (const up of [0, 1]) assert.ok(open(x, feet + up, z), `no room at ${x},${feet + up},${z}`);
    assert.ok(open(x + 1, feet + 1, z), `the head hits something on the way to ${x},${feet}`);
  }
  for (const cell of flightCells(O)) assert.ok(!isStairwell(cell));
});

test('nothing in the yard is walled off: every corner of it, and the way down to both kill rooms', () => {
  const open = (at: Vec3) => [0, 1].every(up => /^(air|torch|oak_fence_gate)$/.test(plan.wantedAt(at.offset(0, up, 0))?.name ?? 'air'));
  const isFloor = (at: Vec3) => plan.isSolidAt(at.offset(0, -1, 0)) && open(at);
  const seen = new Map<string, Vec3>();
  const queue = [new Vec3(5, 0, 0)];
  for (let at = queue.pop(); at; at = queue.pop()) {
    if (seen.has(String(at))) continue;
    seen.set(String(at), at);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1, -1]) {
      const next = at.offset(dx, dy, dz);
      if (Math.max(Math.abs(next.x), Math.abs(next.z)) <= 5 && isFloor(next)) queue.push(next);
    }
  }
  for (const side of CATCHES) for (const { feet } of killRoom(O, side)) assert.ok(seen.has(String(feet)), `no way down to ${feet}`);
  for (const spot of [...furnaceSpots(O), tableSpot(O)]) assert.ok(seen.has(String(spot.offset(1, 0, 0))), `no way to ${spot}`);
  chestSpots(O).forEach((spot, i) => {
    const isInReach = [...seen.values()].some(at => [spot, chestHalves(O)[i]].some(half => at.distanceTo(half) <= 1.5));
    assert.ok(isInReach, `no way to the chest at ${spot}`);
  });
});

test('the roof of the yard is slabs until it is a floor, and a chest has to be able to join', () => {
  const floor = plan.wantedAt(new Vec3(0, FLOOR_HEIGHT, 0)) as Part;
  assert.equal(materialFor(floor, 'roof'), 'cobblestone_slab');
  assert.equal(materialFor(floor, 'upstairs'), 'cobblestone');
  assert.equal(judge(floor, block('cobblestone_slab', { type: 'bottom' })), 'serves');
  assert.equal(judge(floor, block('cobblestone')), 'right');
  const [first] = chestSpots(O);
  const [one, other] = [first, first.offset(-1, 0, 0)].map(cell => plan.wantedAt(cell) as Part);
  assert.equal(judge(one, block('chest', { facing: 'north', type: 'single' })), 'right');
  assert.equal(judge(one, block('chest', { facing: 'east', type: 'single' })), 'wrong');
  assert.equal(judge(other, block('chest', { facing: 'north', type: 'single' })), 'wrong');
  assert.equal(judge(other, block('chest', { facing: 'north', type: 'left' })), 'right');
});

test('the moat of the schematic is the one bots stay out of', () => {
  for (const { at: cell, name } of plan.parts) {
    const isHole = isInMoat({ center: O }, cell);
    if (isHole) assert.match(name, /^(air|water|ladder)$|_trapdoor$/, `${cell} is ${name}`);
  }
});

test('the moat goes down across its whole width, from the springs to the two corners with a gap', () => {
  const depths = (cells: Array<[number, number]>) => cells.map(([x, z]) => moatDepthAt(new Vec3(x, 0, z))).join('');
  const along = Array.from({ length: 17 }, (_, i) => i - 8);
  for (const z of [-8, -7]) assert.equal(depths(along.map(x => [x, z])), z === -8 ? '33333334444445550' : '33333334444445555');
  for (const x of [8, 7]) assert.equal(depths(along.map(z => [x, -z])), x === 8 ? '33333334444445550' : '33333334444445555');
  for (const side of CATCHES) {
    const { x, y, z } = catchSpot(O, side);
    assert.ok(y === -5 && plan.wantedAt(new Vec3(x, y, z))?.name === 'air');
    const room = killRoom(O, side);
    for (const { feet, cells } of room) {
      for (const cell of cells) if (cell.y < 0) assert.equal(plan.wantedAt(cell)?.name, 'air', `${cell}`);
      assert.ok(plan.isSolidAt(feet.offset(0, -1, 0)), `nothing under ${feet}`);
    }
    assert.equal(room[room.length - 1].feet.y, y - 1);
    for (const gap of killGaps(O, side)) {
      assert.deepEqual(plan.wantedAt(gap)?.properties, { type: 'top' });
      for (const up of [-1, 1]) assert.ok(plan.isSolidAt(gap.offset(0, up, 0)), `open around ${gap}`);
    }
    for (let down = 1; down <= 6; down++) assert.ok(plan.isSolidAt(new Vec3(-8 * side, -down, 8 * side)));
  }
});

test('the builder never closes what the miner opens', () => {
  for (const height of [50, 63, 64, 71, 90]) {
    const center = new Vec3(10, height, -10);
    for (const mineDepth of mineLevels(center)) for (const lane of [0, 1, 2, 3]) {
      for (let index = 0; index < mineLength({ center, mineDepth }, lane); index++) {
        for (const cell of mineStep({ center, mineDepth }, lane, index).cells) {
          const wanted = plan.wantedAt(cell.minus(center))?.name ?? 'air';
          assert.equal(wanted, 'air', `${cell.minus(center)} at height ${height}, lane ${lane}`);
        }
      }
    }
  }
});

test('stone comes from under the yard, iron from the bottom, and a lake ends what is below it', () => {
  const colony: MineOwner = { center: { x: 0, y: 64, z: 0 } };
  const mine = new Mine();
  assert.deepEqual(mineLevels(colony.center), [24, 32, 40, 48]);
  assert.deepEqual(mine.next(colony, [], false), { depth: 24, lane: 0 });
  // Both sides of the staircase are taken, whatever the level they lead to
  const onStairs = [{ depth: 24, lane: 0 }, { depth: 48, lane: 1 }];
  assert.equal(mine.next(colony, onStairs, false), null);
  mine.reach(colony, 24);
  assert.deepEqual(mine.next(colony, onStairs, false), { depth: 24, lane: 2 });
  assert.deepEqual(mine.next(colony, [], true), { depth: 48, lane: 0 });
  assert.ok(mine.stopAbove(colony, 21));
  assert.deepEqual(mine.next(colony, [], true), { depth: 32, lane: 0 });
  mine.end({ depth: 24, lane: 2 });
  assert.deepEqual(mine.next(colony, onStairs, false), { depth: 24, lane: 3 });
  // Water over the first level is something to close, not the end of the only stone there is
  assert.ok(mine.stopAbove(colony, 46));
  assert.ok(!mine.stopAbove(colony, 46));
  assert.deepEqual(mine.next(colony, [], true), { depth: 24, lane: 3 });

  // A level it already got to is not lost to a leak that runs down the stairs later on
  const open = { center: colony.center, mine: { started: [24, 48], reached: [24, 48] } };
  assert.ok(new Mine().stopAbove(open, 21)); // the ones in between, that nobody opened
  assert.deepEqual(new Mine().next(open, [], true), { depth: 48, lane: 2 });
});

test('the water in the staircase is followed up to where it gets in', () => {
  // A stream down three steps, with a lake behind the wall of the first
  const water = new Map([['0,3,0', 8], ['0,2,0', 8], ['1,2,0', 1], ['1,1,0', 8], ['-1,3,0', 0]]);
  const world = { blockAt: (at: Vec3) => {
    const level = water.get(`${at.x},${at.y},${at.z}`);
    return { name: level === undefined ? 'stone' : 'water', getProperties: () => ({ level }) };
  } } as unknown as Parameters<typeof inletsOf>[0];
  assert.deepEqual(inletsOf(world, [new Vec3(1, 1, 0)], cell => cell.x >= 0).map(String), ['(-1, 3, 0)']);
});

test('no level of the mine is closed by whoever digs another one', () => {
  const center = new Vec3(0, 64, 0);
  for (const own of [24, 48]) {
    const site = { center, mineDepth: own, mineLevels: [24, 48] };
    for (const mineDepth of [24, 48]) for (const lane of [0, 1, 2, 3]) {
      for (let index = 0; index < avenueLength({ center, mineDepth }, lane); index++) {
        for (const cell of mineStep({ center, mineDepth }, lane, index).cells) if (cell.y < 64) assert.ok(isStairCell(site, cell), String(cell));
      }
    }
  }
});

test('an avenue has a gate at each of its holes, and what is behind it is nobody\'s', () => {
  const site = { center: new Vec3(0, 64, 0), mineDepth: 24, mineLevels: [24, 48] };
  for (const lane of [2, 3, 24, 25]) {
    const mouth = mineStep(site, lane, avenueLength(site, lane));
    assert.equal(mouth.cells.length, 2);
    for (const cell of mouth.cells) assert.deepEqual(mineDoorAt(site, cell), mouth.feet);
    const { feet } = mineStep(site, lane, avenueLength(site, lane) + 1);
    assert.ok(!isStairCell(site, feet) && !mineDoorAt(site, feet));
    assert.ok(isNearAvenue(site, feet));
  }
  assert.equal(mineDoors(site).every(({ gate, inside }) => mineDoorAt(site, gate)?.equals(gate) && isStairCell(site, inside)), true);
  assert.ok(!isNearAvenue(site, new Vec3(30, 64, 5)));
  const colony: MineOwner = { center: site.center };
  const mine = new Mine();
  mine.reach(colony, 24);
  assert.equal(mine.next(colony, [], false)?.lane, 2);
  assert.equal(mine.next(colony, [], false, false)?.lane, 0);
});

test('only what the plan asks for is right', () => {
  const part = (cell: Vec3) => plan.wantedAt(cell) as Part;
  const wall = part(new Vec3(-6, 1, 0));
  assert.equal(judge(wall, block('cobblestone')), 'right');
  assert.equal(judge(wall, block('dirt')), 'wrong');
  assert.equal(judge(wall, block('air', {}, false)), 'wrong');
  const bank = part(new Vec3(-9, -2, 0));
  assert.equal(judge(bank, block('stone')), 'serves');
  assert.equal(judge(bank, block('sand')), 'wrong');
  // Taking it out for the lining dropped the ladder on it
  const ladder = plan.parts.find(({ name }) => name === 'ladder') as Part;
  const behind = plan.parts.filter(({ isHolding, at }) => isHolding && at.distanceTo(ladder.at) === 1);
  assert.equal(behind.length > 0, true);
  behind.forEach(holder => assert.equal(judge(holder, block('dirt')), 'right'));
  const [trap] = moatTraps(O).map(piece => part(piece.cell));
  assert.equal(judge(trap, block('spruce_trapdoor', { open: true, half: 'top' })), 'right');
  assert.equal(judge(trap, block('spruce_trapdoor', { open: false, half: 'top' })), 'wrong');
});

const everything = (): Partial<Record<typeof STAGES[number], StageWork>> => {
  const work: Partial<Record<typeof STAGES[number], StageWork>> = {};
  for (const { stage, name } of plan.parts) {
    const entry = work[stage] ??= { cells: 0, items: {} };
    entry.cells++;
    if (name !== 'air') entry.items[name] = (entry.items[name] ?? 0) + 1;
  }
  return work;
};
const base = (stored: ItemSummary[], over: Partial<BaseStatus> = {}): BaseStatus => ({
  members: 6, ironPickaxes: 0, diamondPickaxes: 0, ingotsToProtect: 88, ingotsToOutfit: 100, chests: 1, freeSlots: 20, work: everything(), isClosed: false, isHarvested: true, litter: 0,
  stored: matches => countWhere(stored, matches), ...over,
});
const keys = (status: BaseStatus) => goalsOf(status).map(goal => goal.key);

test('a new base starts with the yard, and the table goes before the chest', () => {
  assert.equal(keys(base([], { chests: 0 }))[0], 'yard');
  const { yard, ...leveled } = everything();
  assert.ok(yard);
  assert.deepEqual(keys(base([], { chests: 0, work: leveled })), ['workshop', 'wood']);
  const { crafting_table: _, ...furnaces } = leveled.workshop!.items;
  const withTable = { ...leveled, workshop: { cells: 4, items: furnaces } };
  assert.deepEqual(keys(base([], { chests: 0, work: withTable })), ['storage', 'wood']);
});

test('nothing is built while nobody has seen the base', () => {
  const stages = new Set<string>(STAGES);
  assert.deepEqual(keys(base([{ name: 'cobblestone', count: 500 }, { name: 'oak_log', count: 64 }], { work: null })).filter(key => stages.has(key)), []);
});

test('nothing is asked for before what it stands on', () => {
  const work = { moat: { cells: 3, items: {} }, ladders: { cells: 3, items: { ladder: 3 } }, traps: { cells: 4, items: { oak_trapdoor: 4 } } };
  const asked = keys(base([{ name: 'oak_log', count: 64 }], { isClosed: true, work }));
  assert.ok(asked.includes('moat') && asked.indexOf('ladders') < asked.indexOf('moat') && asked.includes('ladders') && !asked.includes('traps'));
});

test('whoever does not fit in the mine digs the channel while the wall waits for stone', () => {
  const { wall, gate, roof, waterworks, lining, water } = everything();
  const status = base([{ name: 'oak_log', count: 64 }], { work: { wall, gate, roof, waterworks, lining, water } });
  assert.ok(!keys(status).includes('wall'));
  assert.ok(keys(status).includes('waterworks'));
  assert.ok(build('waterworks', context([], { waterworks: waterworks! })));
});

test('what was dug out of the moat is picked up as soon as there is a way out of it', () => {
  const { moat, ladders, ...rest } = everything();
  assert.ok(!keys(base([], { work: { ladders, ...rest }, litter: 40 })).includes('harvest'));
  delete rest.yard;
  delete rest.light;
  assert.ok(keys(base([], { work: rest, litter: 40 })).includes('harvest'));
  assert.ok(!keys(base([], { work: rest })).includes('harvest'));
  assert.ok(moat);
});

test('the same stone is not promised to two bots', () => {
  const chest = { x: 0, y: 0, z: 0 };
  const stock = new Stock();
  stock.see(chest, [{ name: 'cobblestone', count: 100 }], 2);
  stock.promise(stock.find([chest], name => name === 'cobblestone', 80));
  assert.equal(stock.count([chest], () => true), 20);
});

test('what a creeper takes comes before any other work', () => {
  const work = { moat: { cells: 31, items: { cobblestone: 24 } }, traps: { cells: 4, items: { oak_trapdoor: 4 } } };
  const first = (left: object) => keys(base([{ name: 'cobblestone', count: 200 }], { isClosed: true, work: left }))[0];
  assert.equal(first(work), 'moat');
  assert.equal(first({ traps: work.traps }), 'traps'); // they hang over it
});

test('no iron is spent on water before the base is closed', () => {
  const stored = [{ name: 'water_bucket', count: 1 }, { name: 'cobblestone', count: 500 }];
  for (const stage of DEFENSES) assert.ok(!keys(base(stored, { work: { [stage]: { cells: 1, items: {} }, water: { cells: 1, items: {} } } })).includes('water'));
  assert.ok(keys(base(stored, { work: { water: { cells: 1, items: {} } } })).includes('water'));
});

const context = (stored: ItemSummary[], work: GoalContext['work'], bag: ItemSummary[] = []): GoalContext => {
  const chest = { x: 0, y: 0, z: 0 };
  const stock = new Stock();
  stock.see(chest, stored, stored.length);
  return {
    id: 't', site: { center: chest }, chests: [chest], chestPos: chest, stock, work, isIndoors: false, freeFurnaces: [], missingPieces: [], othersWithoutShield: 0,
    carried: matches => countWhere(bag, matches),
  };
};
const build = (stage: typeof STAGES[number], ctx: GoalContext) => {
  const task = taskForGoal(stage, ctx);
  assert.ok(task === null || task.type === 'build');
  return task?.params ?? null;
};

const bagOf = (...names: string[]) => names.map(name => ({ name, count: 1 }));
const DRESSED = ['shield', 'iron_chestplate', 'iron_leggings', 'iron_helmet', 'iron_boots'];

test('everybody gets a shield, a few get armor, and swords wait for the armor and pickaxes of all', () => {
  const dressed = Array.from({ length: 4 }, () => bagOf(...DRESSED.slice(0, 2)));
  const late = bagOf();
  assert.deepEqual(piecesInTurn(late, [...dressed, late]), ['shield']);
  assert.deepEqual(piecesInTurn(dressed[0], [...dressed, late]), DRESSED.slice(2));
  const ready = bagOf(...DRESSED, 'iron_pickaxe');
  assert.deepEqual(piecesInTurn(ready, [ready, bagOf(...DRESSED)]), []);
  assert.deepEqual(piecesInTurn(ready, [ready, bagOf(...DRESSED, 'iron_pickaxe')]), ['iron_sword']);
});

test('one miner gets an iron pickaxe, the others after the armor, and three diamonds make a better one', () => {
  const { light: _, ...work } = everything();
  const asks = (over: Partial<BaseStatus>, diamonds = 0) =>
    keys(base([{ name: 'iron_ingot', count: 9 }, { name: 'oak_log', count: 64 }, { name: 'diamond', count: diamonds }], { work, ...over }));
  const first = asks({});
  assert.ok(first.includes('pickaxe') && first.indexOf('pickaxe') < first.indexOf('outfit'));
  assert.ok(!asks({ ironPickaxes: 1 }).includes('pickaxe'));
  assert.ok(asks({ ironPickaxes: 1, ingotsToProtect: 0 }).includes('pickaxe'));
  assert.ok(!asks({ ironPickaxes: 1 }, 2).includes('diamond_pickaxe') && asks({ ironPickaxes: 1 }, 3).includes('diamond_pickaxe'));
  const task = taskForGoal('diamond_pickaxe', context([{ name: 'diamond', count: 3 }, { name: 'oak_log', count: 1 }], {}));
  assert.ok(task?.type === 'make' && task.params.itemName === 'diamond_pickaxe');
});

test('an iron pickaxe is no replacement for the stone one', () => {
  const others = ['stone_sword', 'stone_axe', 'stone_shovel'];
  assert.ok(!hasStoneGear(bagOf(...others, 'iron_pickaxe')));
  assert.ok(hasStoneGear(bagOf(...others, 'iron_pickaxe', 'stone_pickaxe')) && hasStoneGear(bagOf(...others, 'diamond_pickaxe')));
});

test('the shield comes first, also those of the others, and nothing waits for its wood', () => {
  const pieces = (iron: number, logs: number, bag: string[] = [], othersWithoutShield = 0) => {
    const ctx = context([{ name: 'iron_ingot', count: iron }, { name: 'oak_log', count: logs }], {});
    const task = taskForGoal('outfit', { ...ctx, othersWithoutShield, missingPieces: missingFromSet(bagOf(...bag)) });
    assert.ok(task === null || task.type === 'outfit');
    return task && { made: task.params.pieces, logs: task.params.supplies.filter(s => s.itemName === 'oak_log').reduce((sum, s) => sum + s.count, 0) };
  };
  assert.deepEqual(pieces(1, 5), { made: ['shield'], logs: 3 });
  assert.deepEqual(pieces(9, 5), { made: ['shield', 'iron_chestplate'], logs: 3 });
  assert.deepEqual(pieces(9, 5, ['iron_sword'], 5), { made: ['shield'], logs: 3 });
  assert.deepEqual(pieces(10, 1, [], 5), { made: ['iron_chestplate', 'iron_sword'], logs: 1 });
});

test('builders take what a stage needs, and make it from what there is', () => {
  const ladders = build('ladders', context([{ name: 'spruce_log', count: 20 }], { ladders: { cells: 12, items: { ladder: 12 } } }));
  assert.deepEqual(ladders?.makes, [{ itemName: 'ladder', count: 12 }]);
  assert.equal(ladders?.supplies[0].count, 4);
  const traps = build('traps', context([{ name: 'spruce_log', count: 20 }], { traps: { cells: 4, items: { oak_trapdoor: 4 } } }));
  assert.deepEqual(traps?.makes, [{ itemName: 'spruce_trapdoor', count: 4 }]);
  const roof = build('roof', context([{ name: 'cobblestone', count: 10 }], { roof: { cells: 150, items: { cobblestone_slab: 150 } } }));
  assert.deepEqual(roof?.makes, [{ itemName: 'cobblestone_slab', count: 18 }]); // three stones make six
  assert.equal(roof?.supplies[0].count, 9);
  const trap = build('traps', context([{ name: 'spruce_log', count: 20 }], { traps: { cells: 1, items: { oak_trapdoor: 1 } } }));
  assert.equal(trap?.supplies[0].count, 2); // even for a single one
});

test('nobody is sent to build with empty hands', () => {
  const work = { wall: { cells: 40, items: { cobblestone: 40 } } };
  assert.equal(build('wall', context([], work)), null);
  assert.ok(build('wall', context([], work, [{ name: 'cobblestone', count: 12 }])));
  assert.ok(build('moat', context([], { moat: { cells: 90, items: { dirt: 10 } } }))); // there is still a lot to dig
});

test('earth is stone under the ground, and nothing in the wall', () => {
  assert.equal(materialFor(plan.wantedAt(new Vec3(-9, -2, 0)) as Part, 'moat'), 'dirt');
  assert.equal(materialFor(plan.wantedAt(new Vec3(-9, -2, 0)) as Part, 'lining'), 'cobblestone');
  assert.equal(materialFor(plan.wantedAt(new Vec3(-6, 1, 0)) as Part, 'wall'), 'cobblestone');
  const earth = [{ name: 'dirt', count: 64 }];
  assert.equal(build('wall', context(earth, { wall: { cells: 40, items: { cobblestone: 40 } } }, earth)), null);
  assert.ok(build('moat', context([], { moat: { cells: 40, items: { dirt: 40 } } }, earth)));
});

test('from the gate to the wall everything counts as home', () => {
  assert.ok(isInsideWall(O, { x: 5.5, y: 0, z: 0.5 }));
  assert.ok(!isInsideWall(O, { x: 10.5, y: 0, z: 0.5 }));
});

test('a head over running water is out of the water', () => {
  const at = (level: number, y: number, isDeep = false) => isHeadUnderWater({
    entity: { position: new Vec3(0, y, 0) },
    blockAt: (cell: Vec3) => ({ name: cell.y < 2 || isDeep ? 'water' : 'air', getProperties: () => ({ level }) }),
  } as unknown as Parameters<typeof isHeadUnderWater>[0]);
  assert.ok(at(0, 0.2)); // still water, up to the eyes
  assert.ok(!at(3, 0.2));
  assert.ok(!at(0, 0.3));
  assert.ok(at(3, 0.2, true));
});

test('one bot that fails at everything stops nobody else', () => {
  const setbacks = new Setbacks();
  for (let i = 0; i < 5; i++) assert.ok(!setbacks.report('base', 'stone', 'bot_3', 8));
  assert.ok(!setbacks.isResting('base', 'stone'));
  assert.ok(setbacks.report('base', 'stone', 'bot_4', 8));
  assert.ok(setbacks.isResting('base', 'stone'));
});

test('a yard on rock is filled with what comes out of the moat', () => {
  const work = { yard: { cells: 43, items: { dirt: 43 } }, moat: { cells: 800, items: {} } };
  assert.equal(build('yard', context([], work)), null);
  assert.deepEqual(build('yard', context([], work, [{ name: 'wooden_pickaxe', count: 1 }]))?.stages, ['yard', 'moat']);
});

test('a ladder comes with the wall it hangs from', () => {
  for (const { cell, support } of moatLadders(O)) {
    assert.equal(plan.wantedAt(cell)?.stage, 'ladders');
    assert.equal(plan.wantedAt(support)?.stage, 'ladders');
  }
});

test('there is room to run before the jump over the moat', () => {
  for (const gate of gateSpots(O)) {
    const landing = landingOf(gate);
    for (const [out, up] of [[0, 0], [1, 0], [2, 0], [1, 1], [2, 1]]) assert.equal(plan.wantedAt(landing.offset(out, up, 0))?.name, 'air');
    assert.ok(plan.isSolidAt(landing.offset(1, -1, 0)));
  }
});
