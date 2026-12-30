import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Bot } from 'mineflayer';
import 'mineflayer-pathfinder'; // adds the pathfinder to the type of the bot
import type { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';
import { arcOf, isAnyAhead, Ring, Step, stepAround, tooCloseAt } from '../src/infrastructure/mineflayer/behaviors/footwork';
import { Shield } from '../src/infrastructure/mineflayer/behaviors/shield';
import { blowsSeenBy, rechargeTicks } from '../src/infrastructure/mineflayer/behaviors/weapons';

test('each weapon swings as soon as it deals full damage again', () => {
  assert.equal(rechargeTicks(), 5);
  assert.equal(rechargeTicks('stone_sword'), 13);
  assert.equal(rechargeTicks('stone_axe'), 25);
  assert.equal(rechargeTicks('iron_axe'), 23);
  assert.equal(rechargeTicks('diamond_axe'), 20);
  assert.equal(rechargeTicks('stone_pickaxe'), 17);
  assert.equal(rechargeTicks('stone_shovel'), 20);
});

test('it holds its ground while the next blow comes before the mob', () => {
  assert.ok(tooCloseAt(0) > 1.8 && tooCloseAt(0) < 2.1);
  assert.ok(tooCloseAt(0) < tooCloseAt(4));
  assert.ok(tooCloseAt(100) < 2.9, 'or the bot would back off from where it can still hit');
});

const at = (x: number, z: number) => new Vec3(x, 0, z);
const ring = (over: Partial<Ring>): Ring => ({
  own: at(0, 0), opponents: [], tooClose: 2.4, lastAngle: null, groundTowards: () => 0, ...over,
});

test('it comes to an archer in a curve, keeps its side, and changes it at a wall', () => {
  const opponents = [{ at: at(10, 0), shoots: true }];
  const { angle } = stepAround(ring({ opponents }))!;
  assert.ok(Math.abs(Math.sin(angle)) > 0.7 && Math.cos(angle) > 0.2);
  assert.ok(Math.sin(stepAround(ring({ opponents, lastAngle: 1 }))!.angle) > 0);
  assert.ok(Math.sin(stepAround(ring({ opponents, lastAngle: -1 }))!.angle) < 0);
  const wall = (to: number, distance: number) => (Math.sin(to) * distance > 0.5 ? null : 0);
  assert.ok(Math.sin(stepAround(ring({ opponents, lastAngle: 1, groundTowards: wall }))!.angle) < 0);
});

test('close to an archer it goes straight in, whichever way it was going', () => {
  const opponents = [{ at: at(6, 0), shoots: true }, { at: at(-9, 0), shoots: true }];
  assert.ok(Math.cos(stepAround(ring({ opponents, lastAngle: 2 }))!.angle) > 0.9);
});

test('going around leaves the archers on one side, and far', () => {
  const places = [at(12, 0), at(-6, 10), at(-6, -10)];
  let own = at(1, 1);
  let lastAngle: number | null = null;
  const before = arcOf(own, places);
  for (let i = 0; i < 80; i++) {
    const opponents = places.map(place => ({ at: place, shoots: true }))
      .sort((a, b) => a.at.distanceTo(own) - b.at.distanceTo(own));
    const step: Step | null = stepAround(ring({ own, opponents, lastAngle }));
    assert.ok(step, 'it never stands still');
    lastAngle = step.angle;
    own = own.offset(Math.cos(lastAngle) * 0.28, 0, Math.sin(lastAngle) * 0.28);
  }
  assert.ok(before > Math.PI && arcOf(own, places) < Math.PI, `${before} -> ${arcOf(own, places)}`);
});

test('it does not go around through a zombie', () => {
  const opponents = [{ at: at(0, 1.5), shoots: false }, { at: at(10, 0), shoots: true }];
  assert.ok(Math.sin(stepAround(ring({ opponents, lastAngle: 1 }))!.angle) < 0.2);
});

test('in a tunnel it backs off, and at the end of it runs past all of them', () => {
  const opponents = [{ at: at(1.5, 0), shoots: false }, { at: at(2.5, 0), shoots: false }];
  const tunnelFrom = (end: number) => (to: number, distance: number) =>
    (Math.abs(Math.sin(to) * distance) > 0.5 || Math.cos(to) * distance < end ? null : 0);
  const back = stepAround(ring({ opponents, groundTowards: tunnelFrom(-9) }))!;
  assert.ok(Math.cos(back.angle) < -0.9 && !back.isThrough);
  const past = stepAround(ring({ opponents, groundTowards: tunnelFrom(-0.5) }))!;
  assert.ok(Math.cos(past.angle) > 0.9 && past.isThrough);
  const places = opponents.map(({ at: place }) => place);
  assert.ok(isAnyAhead(at(2, 0), 0, places), 'between the two');
  assert.ok(isAnyAhead(at(3, 0), 0, places), 'it would bite');
  assert.ok(!isAnyAhead(at(5, 0), 0, places));
});

test('the shield covers the side the bot is looking at, and is spared before it breaks', () => {
  const sent: Array<{ hand: number; rotation: { x: number } }> = [];
  const slots: unknown[] = [];
  let lowered = 0;
  const mfBot = {
    inventory: { slots }, entity: { yaw: Math.PI / 2, pitch: 0 }, deactivateItem: () => { lowered++; },
    _client: { write: (_: string, packet: typeof sent[number]) => sent.push(packet) },
  } as unknown as Bot;
  const shield = new Shield(mfBot);
  shield.raise();
  assert.equal(sent.length, 0, 'it has none');
  slots[45] = { name: 'shield', maxDurability: 336, durabilityUsed: 0 };
  shield.raise();
  shield.raise();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].hand, 1);
  assert.equal(sent[0].rotation.x, 90);
  shield.lower();
  shield.lower();
  assert.equal(lowered, 1);
  slots[45] = { name: 'shield', maxDurability: 336, durabilityUsed: 300 };
  shield.raise();
  assert.equal(sent.length, 1, 'worn out');
});

test('a mob just hit is out of the way, and a dying one is no target', () => {
  const mfBot = new EventEmitter() as unknown as Bot;
  const [hit, dead, other] = [{ id: 1 }, { id: 2 }, { id: 3 }] as unknown as Entity[];
  const blows = blowsSeenBy(mfBot);
  assert.equal(blowsSeenBy(mfBot), blows);
  mfBot.emit('entityHurt', hit, null as never);
  mfBot.emit('entityDead', dead);
  assert.ok(blows.isThrown(hit) && blows.immuneMs(hit) > 400);
  assert.ok(!blows.isThrown(other) && blows.immuneMs(other) === 0);
  assert.ok(blows.isDying(dead) && !blows.isDying(hit));
});
