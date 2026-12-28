import type { BotRecord } from './GlobalState';
import type { TaskDescriptor } from '../ipc/messages';

/** Tasks in a row from the same spot, with nothing to show for them. */
const MAX_IDLE_TASKS = 4;
/** One long task standing still, like a walk with no path. */
const MAX_STILL_MS = 60_000;
const SAME_PLACE = 3;
/** Standing still is what these are about. */
const STILL_TASKS = new Set<TaskDescriptor['type']>(['idle', 'shelter', 'keep_watch', 'smelt', 'harvest_moat']);

interface Mark {
  at: { x: number; y: number; z: number };
  carried: string;
  since: number;
  tasks: number;
}

/**
 * Notices who is getting nowhere. It looks at what changed in the world, not at
 * whether tasks succeed: a bot can alternate for ever between one that fails
 * and one that ends at once.
 */
export class ProgressWatch {
  private readonly marks = new Map<string, Mark>();

  /** Called on every tick. */
  observe(rec: BotRecord, task: TaskDescriptor | undefined): void {
    if (!rec.position) return;
    const mark = this.marks.get(rec.botId);
    const carried = rec.inventory.map(item => `${item.name}:${item.count}`).sort().join();
    const isResting = rec.taskStatus === 'running' && !!task && STILL_TASKS.has(task.type);
    if (mark && !isResting && mark.carried === carried && this.distance(mark.at, rec.position) <= SAME_PLACE) return;
    this.marks.set(rec.botId, { at: { ...rec.position }, carried, since: Date.now(), tasks: 0 });
  }

  countTask(botId: string): void {
    const mark = this.marks.get(botId);
    if (mark) mark.tasks++;
  }

  isStuck(botId: string): boolean {
    const mark = this.marks.get(botId);
    return !!mark && (mark.tasks >= MAX_IDLE_TASKS || Date.now() - mark.since > MAX_STILL_MS);
  }

  /** Gives it another chance, and time to use it. */
  forget(botId: string): void {
    this.marks.delete(botId);
  }

  private distance(a: Mark['at'], b: Mark['at']): number {
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  }
}
