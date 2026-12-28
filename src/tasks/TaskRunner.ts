import { MineflayerAdapter } from '../infrastructure/mineflayer/MineflayerAdapter';
import { Bot } from '../domain/entities/Bot';
import { NOTHING_TO_CARRY, TaskDescriptor, TaskStatus, SerializedVec3 } from '../ipc/messages';
import { SwarmIntel } from '../application/SwarmIntel';
import { Vec3 } from 'vec3';

export const DEFEND_RADIUS = 12;
const SINGLE_PATH_RANGE = 48;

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
    /** Called when a build_storage task places chests — main thread registers them. */
    private readonly onChestsPlaced: (label: string, positions: SerializedVec3[]) => void,
    /** What the rest of the swarm knows about the player being hunted. */
    private readonly intel: SwarmIntel,
    private readonly mayStrike: () => boolean,
  ) {}

  get currentTaskId(): string | null { return this._currentTaskId; }
  get status(): TaskStatus             { return this._status; }
  get isBusy(): boolean                { return this.occupied; }

  cancel(): void {
    if (this.occupied) this.adapter.setCancelled(this.bot, true);
    this.adapter.stop(this.bot);
    this._cancelResolve?.();
  }

  /** For when the connection drops: whatever was running may never settle by itself. */
  abandon(): void {
    this.cancel();
    this._abandon?.();
  }

  run(descriptor: TaskDescriptor): Promise<unknown> {
    return this.occupy(descriptor.id, () => {
      // A mode the operator left on (guard, follow...) would fight the task for the bot
      this.adapter.stop(this.bot);
      // stop() also turns self-defense off, and no task should run without it
      this.adapter.startDefend(this.bot, DEFEND_RADIUS);
      return this.execute(descriptor);
    });
  }

  /** Runs an operator command with the bot to itself, after the current task lets go. */
  runCommand<T>(command: () => Promise<T>): Promise<T> {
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

  private async execute(d: TaskDescriptor): Promise<void> {
    switch (d.type) {
      case 'idle':
        await Promise.race([sleep(d.params.durationMs ?? 5000), this.cancellationToken()]);
        break;

      case 'gear':
        await this.adapter.gearUp(this.bot);
        break;

      case 'hunt':
        if (d.params.chestPos) {
          await this.approach(toVec3(d.params.chestPos));
          const taken = await this.adapter.withdrawFood(this.bot, toVec3(d.params.chestPos), d.params.count);
          if (taken > 0) break;
        }
        await this.adapter.hunt(this.bot, d.params.count, toVec3(d.params.grounds));
        break;

      case 'chase':
        await this.adapter.chase(this.bot, d.params.target, d.params.bearing, this.intel, this.mayStrike);
        break;

      case 'shelter':
        await this.adapter.shelterUntilDay(this.bot);
        break;

      case 'wander':
        await this.adapter.wander(this.bot, toVec3(d.params.home), d.params.radius);
        break;

      case 'travel':
        await this.adapter.travelTo(this.bot, toVec3(d.params.destination), d.params.radius);
        break;

      case 'pack_chest':
        await this.adapter.packChest(this.bot);
        break;

      case 'mine': {
        const { blockName, count, chestPos } = d.params;
        await this.adapter.collect(this.bot, blockName, count, chestPos && toVec3(chestPos));
        break;
      }

      case 'dig_mine':
        await this.adapter.digStairs(this.bot, toVec3(d.params.base), d.params.lane, d.params.count);
        break;

      case 'collect_wood': {
        const { count, chestPos } = d.params;
        const log = this.nearestLog();
        if (!log) throw new Error('No wood nearby');
        await this.adapter.collect(this.bot, log, count, chestPos && toVec3(chestPos));
        break;
      }

      case 'deposit':
        await this.approach(toVec3(d.params.chestPos));
        await this.adapter.depositAll(this.bot, toVec3(d.params.chestPos));
        break;

      case 'haul': {
        const { cargo, required } = d.params;
        const [pickup, dropoff] = [toVec3(d.params.pickup), toVec3(d.params.dropoff)];
        await this.approach(pickup);
        const loaded = await this.adapter.loadCargo(this.bot, pickup, cargo);
        if (loaded === 0 && required) throw new Error(NOTHING_TO_CARRY);
        await this.approach(dropoff);
        await this.adapter.depositAll(this.bot, dropoff);
        break;
      }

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

      case 'build_storage': {
        const { storageLabel, centerX, centerY, centerZ, chestCount } = d.params;
        for (let i = 0; i < chestCount; i++) {
          const pos = await this.adapter.placeChest(this.bot, centerX, centerY, centerZ);
          // Reported one by one, so a failure later on does not lose this chest
          this.onChestsPlaced?.(storageLabel, [{ x: pos.x, y: pos.y, z: pos.z }]);
        }
        break;
      }
    }
  }

  /** Chests of other bases are too far for a single path. */
  private async approach(chest: Vec3): Promise<void> {
    const { entity } = this.bot.handle as { entity: { position: Vec3 } };
    if (entity.position.xzDistanceTo(chest) > SINGLE_PATH_RANGE) {
      await this.adapter.travelTo(this.bot, chest, SINGLE_PATH_RANGE / 2);
    }
  }

  private nearestLog(): string | null {
    const mfBot = this.bot.handle as {
      findBlock(options: { matching: (b: { name: string }) => boolean; maxDistance: number }): { name: string } | null;
    };
    return mfBot.findBlock({ matching: b => /_(log|stem)$/.test(b.name), maxDistance: 64 })?.name ?? null;
  }
}

export function toVec3(v: SerializedVec3): Vec3 {
  return new Vec3(v.x, v.y, v.z);
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
