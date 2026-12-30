import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Bot } from 'mineflayer';
import 'mineflayer-pathfinder'; // adds the pathfinder to the type of the bot
import type { Entity } from 'prismarine-entity';
import { tooCloseAt } from '../src/infrastructure/mineflayer/behaviors/footwork';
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
  assert.ok(tooCloseAt(0) < 1.7);
  assert.ok(tooCloseAt(5) < tooCloseAt(10));
  assert.ok(tooCloseAt(100) < 2.9, 'or the bot would back off from where it can still hit');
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
