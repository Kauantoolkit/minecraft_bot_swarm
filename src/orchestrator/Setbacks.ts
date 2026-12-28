import type { GoalKey } from './goals';

/** The same thing going wrong this many times is not bad luck. */
const MAX_TRIES = 2;
const REST_MS = 120_000;

/**
 * What is not working out in each base. Without it the colony gives the same
 * order over and over, to whoever is free, for as long as it keeps failing.
 */
export class Setbacks {
  private readonly tries = new Map<string, number>();
  private readonly restingUntil = new Map<string, number>();

  /** Returns true when it is time to change the plan instead of trying again. */
  report(base: string, goal: GoalKey): boolean {
    const key = `${base}/${goal}`;
    const tries = (this.tries.get(key) ?? 0) + 1;
    if (tries < MAX_TRIES) {
      this.tries.set(key, tries);
      return false;
    }
    this.tries.delete(key);
    this.restingUntil.set(key, Date.now() + REST_MS);
    return true;
  }

  clear(base: string, goal: GoalKey): void {
    this.tries.delete(`${base}/${goal}`);
    this.restingUntil.delete(`${base}/${goal}`);
  }

  /** Left alone for a while, for the bots to do something else meanwhile. */
  isResting(base: string, goal: GoalKey): boolean {
    return (this.restingUntil.get(`${base}/${goal}`) ?? 0) > Date.now();
  }
}
