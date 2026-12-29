/**
 * What a task has done so far, for when it starts over after a fight.
 * Only what cannot be told from the world or from the bag of the bot.
 */
export class Progress {
  private readonly done = new Set<string>();
  /** Blocks out of the ones it was sent for. */
  gathered = 0;

  /** Does a step of the task, unless it was already finished before the fight. */
  async once(step: string, work: () => Promise<void>): Promise<void> {
    if (this.done.has(step)) return;
    await work();
    this.done.add(step);
  }
}
