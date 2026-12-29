import assert from 'node:assert/strict';
import test from 'node:test';
import { SwarmIntel } from '../src/application/SwarmIntel';
import { Bot } from '../src/domain/entities/Bot';
import type { MineflayerAdapter } from '../src/infrastructure/mineflayer/MineflayerAdapter';
import type { Progress } from '../src/infrastructure/mineflayer/behaviors/Progress';
import type { TaskDescriptor } from '../src/ipc/messages';
import { TaskRunner } from '../src/tasks/TaskRunner';

/** Only what the tasks of these tests use, writing down what it was asked for. */
class FakeAdapter {
  readonly calls: string[] = [];
  startsOver = false;
  interrupted = false;
  cancelled = false;
  /** Resolved by whoever ends the fight. */
  safety: Promise<void> = Promise.resolve();
  work: (progress: Progress) => Promise<void> = async () => {};

  stopWork(): void {}
  startDefend(): void {}
  stayOutdoors(): void {}
  async climbDownTree(): Promise<void> {}
  setCancelled(_: Bot, cancelled: boolean): void { this.cancelled = cancelled; }
  setStartsOver(_: Bot, startsOver: boolean): void { this.startsOver = startsOver; this.interrupted = false; }
  wasInterrupted(): boolean { return this.interrupted && !this.cancelled; }
  async untilSafe(): Promise<void> {
    await this.safety;
    if (this.cancelled) throw new Error('cancelled');
  }
  async fetch(): Promise<void> { this.calls.push('fetch'); }
  async depositAll(): Promise<void> { this.calls.push('deposit'); }
  async make(): Promise<void> { this.calls.push('make'); }
  async collect(_: Bot, _name: string, _count: number, _chest: unknown, progress: Progress): Promise<void> {
    this.calls.push('collect');
    await this.work(progress);
  }
  async shelterUntilDay(): Promise<void> { this.calls.push(`shelter ${this.startsOver}`); }

  /** What a fight does to the routine that is running. */
  fight(): never {
    this.interrupted = this.startsOver;
    throw new Error('cancelled');
  }
}

function runnerWith(adapter: FakeAdapter): TaskRunner {
  const bot = { username: 'Bot', handle: { entity: { position: { y: 64, xzDistanceTo: () => 0 } } } } as unknown as Bot;
  return new TaskRunner(adapter as unknown as MineflayerAdapter, bot, {} as SwarmIntel, () => false, () => {});
}
const mine = { id: 'a', type: 'mine', params: { blockName: 'stone', count: 5 } } as unknown as TaskDescriptor;

test('after a fight the task is taken up again, with what it had gathered', async () => {
  const adapter = new FakeAdapter();
  const seen: number[] = [];
  adapter.work = async progress => {
    seen.push(progress.gathered);
    if (seen.length < 3) { progress.gathered += 2; adapter.fight(); }
  };
  await runnerWith(adapter).run(mine);
  assert.deepEqual(seen, [0, 2, 4]);
});

test('what was taken out of the chest is not taken again', async () => {
  const adapter = new FakeAdapter();
  let deposits = 0;
  adapter.depositAll = async () => { if (deposits++ === 0) adapter.fight(); };
  const at = { x: 0, y: 64, z: 0 };
  await runnerWith(adapter).run({
    id: 'a', type: 'make', params: { itemName: 'chest', count: 1, supplies: [{ chestPos: at, itemName: 'oak_planks', count: 8 }], chestPos: at },
  } as unknown as TaskDescriptor);
  assert.deepEqual(adapter.calls, ['fetch', 'make']);
  assert.equal(deposits, 2);
});

test('a real failure goes back to the orchestrator', async () => {
  const adapter = new FakeAdapter();
  adapter.work = async () => { throw new Error('No accessible "stone"'); };
  await assert.rejects(runnerWith(adapter).run(mine), /No accessible/);
  assert.deepEqual(adapter.calls, ['collect']);
});

test('cancelled during the fight it does not go back to the task', async () => {
  const adapter = new FakeAdapter();
  let endFight = () => {};
  adapter.work = async () => {
    adapter.safety = new Promise(resolve => { endFight = resolve; });
    adapter.fight();
  };
  const runner = runnerWith(adapter);
  const running = runner.run(mine);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runner.isBusy, true);
  runner.cancel();
  endFight();
  await assert.rejects(running, /cancelled/);
  assert.deepEqual(adapter.calls, ['collect']);
});

test('digging in for the night goes on while there are monsters around', async () => {
  const adapter = new FakeAdapter();
  await runnerWith(adapter).run({ id: 'a', type: 'shelter', params: {} } as unknown as TaskDescriptor);
  assert.deepEqual(adapter.calls, ['shelter false']);
});
