import { MineflayerAdapter } from '../infrastructure/mineflayer/MineflayerAdapter';
import { Bot } from '../domain/entities/Bot';
import { type BaseSite, YARD_RADIUS } from '../domain/value-objects/BasePlan';
import { NO_TREES, SerializedSite, Supply, TaskDescriptor, TaskStatus, SerializedVec3 } from '../ipc/messages';
import { Progress } from '../infrastructure/mineflayer/behaviors/Progress';
import { SwarmIntel } from '../application/SwarmIntel';
import { Vec3 } from 'vec3';

export const DEFEND_RADIUS = 12;
const SINGLE_PATH_RANGE = 48;
/** The mine, the moat and the ways out of trouble. Nothing else is worth going into a cave for. */
const UNDERGROUND_TASKS = new Set<TaskDescriptor['type']>([
  'dig_mine', 'build', 'flood_moat', 'harvest_moat', 'keep_watch', 'shelter', 'break_free', 'chase',
]);
/**
 * After a fight these are taken up again from the beginning: by then the block may be gone, or the way there.
 * The others have the monsters as part of the task, or lose too much by starting over.
 */
const TASKS_TO_TAKE_UP_AGAIN = new Set<TaskDescriptor['type']>([
  'gear', 'hunt', 'mine', 'collect_wood', 'dig_mine', 'build', 'outfit', 'make', 'smelt', 'deposit', 'travel', 'recover', 'inspect', 'scout',
]);

/**
 * Per-worker task executor.
 *
 * Runs inside the bot's worker thread. Receives serialisable TaskDescriptors
 * from the Orchestrator and executes them via the local MineflayerAdapter.
 * One task at a time: cancel() makes the running one reject with 'cancelled',
 * and the next only starts after it has really let go of the bot.
 */
export class TaskRunner {
  private _currentTaskId: string | null = null;
  private _status: TaskStatus = 'idle';
  private _cancelResolve: (() => void) | null = null;
  private _abandon: (() => void) | null = null;
  private running: Promise<void> = Promise.resolve();
  private occupied = false;

  constructor(
    private readonly adapter: MineflayerAdapter,
    private readonly bot: Bot,
    /** What the rest of the swarm knows about the player being hunted. */
    private readonly intel: SwarmIntel,
    private readonly mayStrike: () => boolean,
    private readonly onSiteFound: (center: Vec3) => void,
  ) {}

  get currentTaskId(): string | null { return this._currentTaskId; }
  get status(): TaskStatus             { return this._status; }
  get isBusy(): boolean                { return this.occupied; }

  cancel(): void {
    if (this.occupied) this.adapter.setCancelled(this.bot, true);
    // Not stop(): at dusk everybody changes tasks, and a zombie does not wait for that
    this.adapter.stopWork(this.bot);
    this._cancelResolve?.();
  }

  /** For when the connection drops: whatever was running may never settle by itself. */
  abandon(): void {
    this.cancel();
    this.adapter.stop(this.bot);
    this._abandon?.();
  }

  run(descriptor: TaskDescriptor): Promise<unknown> {
    return this.occupy(descriptor.id, async () => {
      // A mode the operator left on (guard, follow...) would fight the task for the bot
      this.adapter.stopWork(this.bot);
      // The operator may have turned it off, and no task should run without it
      this.adapter.startDefend(this.bot, DEFEND_RADIUS);
      this.adapter.stayOutdoors(this.bot, !UNDERGROUND_TASKS.has(descriptor.type));
      if (TASKS_TO_TAKE_UP_AGAIN.has(descriptor.type)) return this.keepAt(descriptor);
      return this.attempt(descriptor, new Progress());
    });
  }

  /** Until it is done or cannot be done. A fight takes the bot from it, and once safe it looks at it as if it were new. */
  private async keepAt(descriptor: TaskDescriptor): Promise<void> {
    const progress = new Progress();
    for (let fights = 0; ; fights++) {
      await this.adapter.untilSafe(this.bot);
      if (fights > 0) console.log(`[Tasks] ${this.bot.username}: safe, back to ${descriptor.type} (interrupted ${fights}x, ${progress.gathered} gathered)`);
      this.adapter.setStartsOver(this.bot, true);
      try {
        return await this.attempt(descriptor, progress, fights > 0);
      } catch (err) {
        // Whatever it failed with, it was in the middle of a fight
        if (!this.adapter.wasInterrupted(this.bot)) throw err;
      } finally {
        this.adapter.setStartsOver(this.bot, false);
      }
    }
  }

  private async attempt(descriptor: TaskDescriptor, progress: Progress, isAgain = false): Promise<void> {
    if (descriptor.type !== 'idle') await this.adapter.climbDownTree(this.bot);
    await this.execute(descriptor, progress, isAgain);
  }

  /** Runs an operator command with the bot to itself, after the current task lets go. */
  runCommand<T>(command: () => Promise<T>): Promise<T> {
    this.adapter.stayOutdoors(this.bot, false); // wherever the operator says
    return this.occupy(null, command);
  }

  private async occupy<T>(taskId: string | null, work: () => Promise<T>): Promise<T> {
    while (this.occupied) await this.running;
    this.occupied = true;
    this._currentTaskId = taskId;
    this._status = 'running';
    this.adapter.setCancelled(this.bot, false);

    const abandoned = new Promise<never>((_, reject) => {
      this._abandon = () => reject(new Error('cancelled'));
    });
    const execution = Promise.race([work(), abandoned]);
    this.running = execution.then(() => {}, () => {});
    try {
      const result = await execution;
      this._status = 'complete';
      return result;
    } catch (err) {
      this._status = 'failed';
      throw err;
    } finally {
      this.occupied = false;
      this._currentTaskId = null;
      this._cancelResolve = null;
      this._abandon = null;
    }
  }

  /** Returns a promise that rejects when cancel() is called. */
  private cancellationToken(): Promise<never> {
    return new Promise<never>((_, reject) => {
      this._cancelResolve = () => reject(new Error('cancelled'));
    });
  }

  /** From wherever the bot is, which can be far from the base. */
  private async collectSupplies(supplies: Supply[], progress: Progress, label = 'fetch'): Promise<void> {
    for (const [i, supply] of supplies.entries()) {
      await progress.once(`${label} ${i}`, async () => {
        await this.approach(toVec3(supply.chestPos));
        await this.adapter.fetch(this.bot, [supply]);
      });
    }
  }

  /** The mine goes on even with fewer torches than planned. */
  private async makeTorches(supplies: Supply[], progress: Progress): Promise<void> {
    if (supplies.length === 0) return;
    await this.collectSupplies(supplies, progress)
      .then(() => this.adapter.make(this.bot, 'torch', TORCHES_PER_TRIP))
      .catch((err: Error) => {
        if (err.message === 'cancelled') throw err;
        console.warn(`[Tasks] ${this.bot.username}: fewer torches than planned: ${err.message}`);
      });
  }

  private async execute(d: TaskDescriptor, progress: Progress, isAgain: boolean): Promise<void> {
    switch (d.type) {
      case 'idle':
        await Promise.race([sleep(d.params.durationMs ?? 5000), this.cancellationToken()]);
        break;

      case 'gear':
        // From a treetop there is no way to the table in sight, and it would spend the wood on another one
        if (d.params.home) await this.adapter.travelTo(this.bot, toVec3(d.params.home), YARD_RADIUS);
        await this.collectSupplies(d.params.supplies, progress);
        if (d.params.forest && !this.adapter.seesWood(this.bot)) await this.approach(toVec3(d.params.forest));
        await this.adapter.gearUp(this.bot);
        break;

      case 'hunt':
        if (d.params.chestPos) {
          await this.approach(toVec3(d.params.chestPos));
          const taken = await this.adapter.withdrawFood(this.bot, toVec3(d.params.chestPos), d.params.count);
          if (taken > 0) break;
        }
        await this.approach(toVec3(d.params.grounds)).catch((err: Error) => {
          if (err.message === 'cancelled') throw err; // otherwise it hunts from wherever it got to
        });
        await this.adapter.hunt(this.bot, d.params.count, toVec3(d.params.grounds));
        break;

      case 'chase':
        await this.adapter.chase(this.bot, d.params.target, d.params.bearing, this.intel, this.mayStrike);
        break;

      case 'shelter':
        await this.adapter.shelterUntilDay(this.bot);
        break;

      case 'break_free':
        await this.adapter.breakFree(this.bot);
        break;

      case 'wander':
        await this.adapter.wander(this.bot, toVec3(d.params.home), d.params.radius);
        break;

      case 'travel':
        await this.adapter.travelTo(this.bot, toVec3(d.params.destination), d.params.radius);
        break;

      case 'mine': {
        const { blockName, count, chestPos } = d.params;
        await this.adapter.collect(this.bot, blockName, count, chestPos && toVec3(chestPos), progress);
        break;
      }

      case 'dig_mine':
        await progress.once('torches', () => this.makeTorches(d.params.supplies, progress));
        if (d.params.gate) {
          const { itemName, supplies } = d.params.gate;
          await this.collectSupplies(supplies, progress, 'fetch gate');
          const isMade = supplies.some(supply => supply.itemName === itemName);
          if (!isMade) await progress.once('gate', () => this.adapter.make(this.bot, itemName, 1));
        }
        await this.adapter.digStairs(this.bot, toSite(d.params.site), d.params.lane, d.params.count, progress);
        break;

      case 'flood_moat':
        await this.collectSupplies(d.params.supplies, progress);
        await this.adapter.floodMoat(this.bot, toSite(d.params.site));
        break;

      case 'harvest_moat': {
        const site = toSite(d.params.site);
        // The current brings them all to the window; without it they are wherever they fell
        if (d.params.hasWater) await this.adapter.harvestMoat(this.bot, site);
        else {
          await this.adapter.clearMoat(this.bot, site);
          await this.adapter.sweepMoat(this.bot, site);
        }
        break;
      }

      case 'build': {
        const { stages, supplies, makes, isIndoors } = d.params;
        const site = toSite(d.params.site);
        await this.collectSupplies(supplies, progress);
        for (const { itemName, count } of makes) await progress.once(`make ${itemName}`, () => this.adapter.make(this.bot, itemName, count));
        const changed = await this.adapter.build(this.bot, site, stages, isIndoors);
        const seen = this.adapter.inspectBase(this.bot, site);
        // Starting over, what there was to do may have been done before the fight
        if (changed === 0 && !isAgain && stages.some(stage => seen?.work[stage])) throw new Error(`Nothing could be done about the ${stages.join(', ')}`);
        break;
      }

      case 'keep_watch':
        await this.adapter.keepWatch(this.bot, toSite(d.params.site));
        break;

      case 'survey': {
        const { near, isExact, rejected } = d.params;
        if (isExact) await this.approach(toVec3(near));
        else if (!this.adapter.seesWood(this.bot)) throw new Error(NO_TREES); // nothing to build a colony with
        else await this.adapter.goToWood(this.bot); // the base goes next to the trees
        this.onSiteFound(await this.adapter.findSite(this.bot, isExact ? toVec3(near) : null, rejected.map(toVec3)));
        break;
      }

      case 'scout':
        if (!await this.adapter.scoutWood(this.bot, d.params.heading)) throw new Error(NO_TREES);
        break;

      case 'outfit':
        await this.collectSupplies(d.params.supplies, progress);
        for (const piece of d.params.pieces) await progress.once(`make ${piece}`, async () => {
          await this.adapter.make(this.bot, piece, 1);
          await this.adapter.wearArmor(this.bot);
        });
        break;

      case 'inspect':
        await this.adapter.inspectChest(this.bot, toVec3(d.params.chestPos));
        break;

      case 'make': {
        const { itemName, count, supplies, chestPos } = d.params;
        await this.collectSupplies(supplies, progress);
        await progress.once('make', () => this.adapter.make(this.bot, itemName, count));
        if (chestPos) await this.adapter.depositAll(this.bot, toVec3(chestPos));
        break;
      }

      case 'smelt': {
        const { loads, input, fuel, chestPos } = d.params;
        await this.collectSupplies([...input, ...fuel], progress);
        await this.adapter.smelt(this.bot, loads, input[0].itemName, fuel[0].itemName, progress);
        await this.adapter.depositAll(this.bot, toVec3(chestPos));
        break;
      }

      case 'recover':
        await this.adapter.recover(this.bot, toVec3(d.params.at));
        break;

      case 'collect_wood': {
        const { count, chestPos, forest } = d.params;
        // The fight came on the way to the chest
        if (progress.gathered >= count) {
          if (chestPos) await this.adapter.depositAll(this.bot, toVec3(chestPos));
          break;
        }
        if (forest) await this.approach(toVec3(forest));
        // Everybody splits up to look for trees, instead of each one walking in circles
        if (!this.adapter.seesWood(this.bot)) throw new Error(NO_TREES);
        await this.adapter.goToWood(this.bot);
        const log = await this.adapter.findWood(this.bot);
        await this.adapter.collect(this.bot, log, count, chestPos && toVec3(chestPos), progress);
        break;
      }

      case 'deposit':
        await this.approach(toVec3(d.params.chestPos));
        await this.adapter.depositAll(this.bot, toVec3(d.params.chestPos));
        break;

      case 'guard': {
        const { x, y, z, radius } = d.params;
        this.adapter.guard(this.bot, x, y, z, radius, []);
        await this.cancellationToken();
        break;
      }

      case 'farm': {
        const { centerX, centerZ, radius } = d.params;
        await Promise.race([
          this.adapter.farm(this.bot, centerX, centerZ, radius),
          this.cancellationToken(),
        ]);
        break;
      }

      case 'explore':
        await Promise.race([
          this.adapter.explore(this.bot, d.params.direction),
          this.cancellationToken(),
        ]);
        break;

      case 'craft':
        await this.adapter.craftItem(this.bot, d.params.itemName, d.params.count);
        break;
    }
  }

  /** A chest can be too far for a single path. */
  private async approach(chest: Vec3): Promise<void> {
    const { entity } = this.bot.handle as { entity: { position: Vec3 } };
    const isFarBelow = chest.y - entity.position.y > SINGLE_PATH_RANGE / 4;
    if (isFarBelow || entity.position.xzDistanceTo(chest) > SINGLE_PATH_RANGE) {
      await this.adapter.travelTo(this.bot, chest, SINGLE_PATH_RANGE / 2);
    }
  }
}

export function toVec3(v: SerializedVec3): Vec3 {
  return new Vec3(v.x, v.y, v.z);
}

export function toSite({ center, ...mine }: SerializedSite): BaseSite {
  return { center: toVec3(center), ...mine };
}

/** Made from what `mineTask` in the orchestrator asks for. */
const TORCHES_PER_TRIP = 12;

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
