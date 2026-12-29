import { MineflayerAdapter } from '../infrastructure/mineflayer/MineflayerAdapter';
import { Bot } from '../domain/entities/Bot';
import { type BaseSite, YARD_RADIUS } from '../domain/value-objects/BasePlan';
import { NO_TREES, NOTHING_TO_CARRY, SerializedSite, Supply, TaskDescriptor, TaskStatus, SerializedVec3 } from '../ipc/messages';
import { SwarmIntel } from '../application/SwarmIntel';
import { Vec3 } from 'vec3';

export const DEFEND_RADIUS = 12;
const SINGLE_PATH_RANGE = 48;
/** The mine, the moat and the ways out of trouble. Nothing else is worth going into a cave for. */
const UNDERGROUND_TASKS = new Set<TaskDescriptor['type']>([
  'dig_mine', 'dig_moat', 'fit_moat', 'flood_moat', 'harvest_moat', 'keep_watch', 'shelter', 'break_free', 'chase',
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
    /** Called when a task places a chest — main thread registers it. */
    private readonly onChestsPlaced: (label: string, positions: SerializedVec3[]) => void,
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
      if (descriptor.type !== 'idle') await this.adapter.climbDownTree(this.bot);
      // Whatever the task is, it goes through there or somebody else's does
      await this.adapter.mendEntrance(this.bot).catch((err: Error) => {
        if (err.message === 'cancelled') throw err;
        console.warn(`[Tasks] ${this.bot.username}: entrance not mended: ${err.message}`);
      });
      return this.execute(descriptor);
    });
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
  private async collectSupplies(supplies: Supply[]): Promise<void> {
    if (supplies.length === 0) return;
    await this.approach(toVec3(supplies[0].chestPos));
    await this.adapter.fetch(this.bot, supplies);
  }

  /** The mine goes on even with fewer torches than planned. */
  private async makeTorches(supplies: Supply[]): Promise<void> {
    if (supplies.length === 0) return;
    await this.collectSupplies(supplies)
      .then(() => this.adapter.make(this.bot, 'torch', TORCHES_PER_TRIP))
      .catch((err: Error) => console.warn(`[Tasks] ${this.bot.username}: fewer torches than planned: ${err.message}`));
  }

  private async execute(d: TaskDescriptor): Promise<void> {
    switch (d.type) {
      case 'idle':
        await Promise.race([sleep(d.params.durationMs ?? 5000), this.cancellationToken()]);
        break;

      case 'gear':
        // From a treetop there is no way to the table in sight, and it would spend the wood on another one
        await this.adapter.travelTo(this.bot, toVec3(d.params.home), YARD_RADIUS);
        await this.collectSupplies(d.params.supplies);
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

      case 'pack_chest':
        await this.collectSupplies(d.params.supplies);
        await this.adapter.packChest(this.bot);
        break;

      case 'mine': {
        const { blockName, count, chestPos } = d.params;
        await this.adapter.collect(this.bot, blockName, count, chestPos && toVec3(chestPos));
        break;
      }

      case 'dig_mine':
        await this.makeTorches(d.params.supplies);
        await this.adapter.digStairs(this.bot, toSite(d.params.site), d.params.lane, d.params.count);
        break;

      case 'raise_roof': {
        const site = toSite(d.params.site);
        await this.collectSupplies(d.params.supplies);
        await this.adapter.make(this.bot, 'cobblestone_slab', Math.min(this.adapter.missingInRoof(this.bot, site), SLABS_AT_ONCE));
        await this.adapter.raiseRoof(this.bot, site);
        break;
      }

      case 'fit_moat': {
        const { trapdoor, supplies } = d.params;
        const site = toSite(d.params.site);
        await this.collectSupplies(supplies);
        // Only what is missing: most mornings that is nothing
        const { ladders, traps } = this.adapter.missingInMoat(this.bot, site);
        await this.adapter.make(this.bot, 'ladder', ladders);
        await this.adapter.make(this.bot, trapdoor, traps);
        await this.adapter.fitOutMoat(this.bot, site, trapdoor);
        // The moat is finished either way, so what stays down there is no reason to do it again
        await this.adapter.sweepMoat(this.bot, site).catch(err => console.warn(`[Tasks] ${this.bot.username}: moat not swept: ${err.message}`));
        break;
      }

      case 'flood_moat':
        await this.collectSupplies(d.params.supplies);
        await this.adapter.make(this.bot, 'cobblestone_slab', 1);
        await this.adapter.floodMoat(this.bot, toSite(d.params.site));
        break;

      case 'harvest_moat':
        await this.adapter.harvestMoat(this.bot, toSite(d.params.site));
        break;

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

      case 'level_yard':
        await this.adapter.levelYard(this.bot, toSite(d.params.site), d.params.fromEnd);
        break;

      case 'dig_moat':
        await this.adapter.digMoat(this.bot, toSite(d.params.site), d.params.start);
        break;

      case 'raise_wall':
        await this.collectSupplies(d.params.supplies);
        await this.adapter.raiseWall(this.bot, toSite(d.params.site), d.params.start);
        break;

      case 'outfit':
        await this.collectSupplies(d.params.supplies);
        for (const piece of d.params.pieces) {
          await this.adapter.make(this.bot, piece, 1);
          await this.adapter.wearArmor(this.bot);
        }
        break;

      case 'inspect':
        await this.adapter.inspectChest(this.bot, toVec3(d.params.chestPos));
        break;

      case 'make': {
        const { itemName, count, supplies, chestPos } = d.params;
        await this.adapter.fetch(this.bot, supplies);
        await this.adapter.make(this.bot, itemName, count);
        if (chestPos) await this.adapter.depositAll(this.bot, toVec3(chestPos));
        break;
      }

      case 'place': {
        const { itemName, spots, supplies, storageLabel } = d.params;
        await this.adapter.fetch(this.bot, supplies);
        await this.adapter.make(this.bot, itemName, spots.length);
        for (const spot of spots) {
          await this.adapter.placeAt(this.bot, itemName, toVec3(spot), toVec3(d.params.center));
          // Reported one by one, so a failure later on does not lose this chest
          if (storageLabel) this.onChestsPlaced(storageLabel, [spot]);
        }
        break;
      }

      case 'smelt': {
        const { loads, input, fuel, chestPos } = d.params;
        await this.adapter.fetch(this.bot, [...input, ...fuel]);
        await this.adapter.smelt(this.bot, loads, input[0].itemName, fuel[0].itemName);
        await this.adapter.depositAll(this.bot, toVec3(chestPos));
        break;
      }

      case 'recover':
        await this.adapter.recover(this.bot, toVec3(d.params.at));
        break;

      case 'collect_wood': {
        const { count, chestPos, forest } = d.params;
        if (forest) await this.approach(toVec3(forest));
        // Everybody splits up to look for trees, instead of each one walking in circles
        if (!this.adapter.seesWood(this.bot)) throw new Error(NO_TREES);
        await this.adapter.goToWood(this.bot);
        const log = await this.adapter.findWood(this.bot);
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
    }
  }

  /** Chests of other bases are too far for a single path. */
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

export function toSite({ center }: SerializedSite): BaseSite {
  return { center: toVec3(center) };
}

/** Made from what `mineTask` in the orchestrator asks for. */
const TORCHES_PER_TRIP = 12;
/** From ROOF_LOAD: three blocks make six slabs. */
const SLABS_AT_ONCE = 96;

function total(supplies: Supply[]): number {
  return supplies.reduce((sum, { count }) => sum + count, 0);
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
