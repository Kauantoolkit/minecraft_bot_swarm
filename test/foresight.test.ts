import assert from 'node:assert/strict';
import test from 'node:test';
import { Vec3 } from 'vec3';
import { Ground, playOut, plugFor, Pursuer, stepsTo } from '../src/infrastructure/mineflayer/steering/foresight';
import type { Move } from '../src/infrastructure/mineflayer/steering/moves';

/** Solid rock with these cells dug out, each of them two blocks high. */
function rockWith(cells: Array<[number, number]>): Ground {
  const open = new Set(cells.flatMap(([x, z]) => [`${x},30,${z}`, `${x},31,${z}`]));
  const isOpen = (x: number, y: number, z: number) => open.has(`${x},${y},${z}`);
  return { isOpen, isGround: (x, y, z) => !isOpen(x, y, z) };
}
const line = (from: number, to: number, z = 0): Array<[number, number]> =>
  Array.from({ length: to - from + 1 }, (_, i) => [from + i, z]);
const walk = (cells: Array<[number, number]>): Move[] => cells.slice(1).map(([x, z], i) => ({
  kind: 'walk', from: new Vec3(cells[i][0], 30, cells[i][1]), to: new Vec3(x, 30, z), cost: 5,
}));
const mob = (name: string, x: number, z = 0): Pursuer => ({
  id: x, name, at: new Vec3(x + 0.5, 30, z + 0.5), ticksPerBlock: 8, reach: name === 'creeper' ? 3 : 1, shot: name === 'skeleton' ? 15 : 0,
});
const start = new Vec3(0, 30, 0);

test('a zombie at the end of the tunnel is met half way', () => {
  const met = playOut(rockWith(line(0, 40)), start, walk(line(0, 40)), () => 5, [mob('zombie', 26)]);
  assert.ok(met);
  assert.ok(met.at.x > 10 && met.at.x < 20, `met at ${met.at.x}`);
  assert.ok(met.trail.length > 5);
});

test('one that is shut in behind the wall is never met', () => {
  const ground = rockWith([...line(0, 40), ...line(18, 21, 2)]);
  assert.equal(playOut(ground, start, walk(line(0, 40)), () => 5, [mob('zombie', 19, 2)]), null);
  assert.equal(stepsTo(ground, start, 60).has('19,30,2'), false);
});

test('digging into the wall is no escape while the way stays open behind', () => {
  const ground = rockWith(line(0, 40));
  const path = walk([[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [0, 6]]);
  const slowly = () => 28;
  assert.ok(playOut(ground, start, path, slowly, [mob('zombie', 14)]));
  const plug = plugFor(ground, path);
  assert.deepEqual(plug, { after: 1, cells: [new Vec3(0, 30, 1), new Vec3(0, 31, 1)] });
  assert.equal(playOut(ground, start, path, slowly, [mob('zombie', 14)], plug!), null);
});

test('digging into a cave with somebody inside is met there', () => {
  const ground = rockWith([...line(0, 10), ...line(0, 6, 5)]);
  const path = walk([[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [1, 5]]);
  const met = playOut(ground, start, path, () => 10, [mob('zombie', 5, 5)], plugFor(ground, path)!);
  assert.ok(met);
  assert.ok(met.at.z >= 3);
});

test('an archer does not have to arrive', () => {
  const met = playOut(rockWith(line(0, 40)), start, walk(line(0, 6)), () => 5, [mob('skeleton', 13)]);
  assert.ok(met);
  assert.ok(met.ticks <= 30);
});

test('whoever comes behind the first one counts too', () => {
  const met = playOut(rockWith(line(0, 40)), start, walk(line(0, 40)), () => 5, [mob('zombie', 20), mob('zombie', 23), mob('zombie', 39)]);
  assert.equal(met?.mobs.length, 2);
});
