import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Bot } from 'mineflayer';
import 'mineflayer-pathfinder'; // adds the pathfinder to the type of the bot
import type { Entity } from 'prismarine-entity';
import { tooCloseAt } from '../src/infrastructure/mineflayer/behaviors/footwork';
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
