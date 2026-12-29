import type { GoalKey } from './goals';

/**
 * The same work going wrong for this many bots is not bad luck. One that fails
 * at everything is stuck somewhere, and says nothing about the work.
 */
const WITNESSES = 2;
const REST_MS = 120_000;

/**
 * What is not working out in each base. Without it the colony gives the same
 * order over and over, to whoever is free, for as long as it keeps failing.
 */
export class Setbacks {
  private readonly failed = new Map<string, Set<string>>();
  private readonly restingUntil = new Map<string, number>();

  /** Returns true when it is time to change the plan instead of trying again. */
  report(base: string, goal: GoalKey, botId: string, members: number): boolean {
    const key = `${base}/${goal}`;
    const bots = (this.failed.get(key) ?? new Set<string>()).add(botId);
    this.failed.set(key, bots);
    if (bots.size < Math.min(WITNESSES, members)) return false;
    this.failed.delete(key);
    this.restingUntil.set(key, Date.now() + REST_MS);
    return true;
  }

  clear(base: string, goal: GoalKey): void {
    this.failed.delete(`${base}/${goal}`);
    this.restingUntil.delete(`${base}/${goal}`);
  }

  /** Left alone for a while, for the bots to do something else meanwhile. */
  isResting(base: string, goal: GoalKey): boolean {
    return (this.restingUntil.get(`${base}/${goal}`) ?? 0) > Date.now();
  }
}
