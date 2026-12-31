import { IBotRepository } from '../domain/repositories/IBotRepository';
import { WorkerCommandAdapter } from '../worker/WorkerCommandAdapter';
import { StorageCache } from '../infrastructure/storage/StorageCache';
import { GlobalState, BotRecord, createGlobalState, applySnapshot } from './GlobalState';
import { DEFENSES, ENCLOSURE, GoalKey, goalsOf, INDOOR_STAGES, NEED_PICKAXE, QUICK_JOBS } from './goals';
import { piecesInTurn, taskForGoal } from './goalTasks';
import { Stock } from './Stock';
import { chestSpots, isAtBottom, isInsideWall, MINE_LANES } from '../domain/value-objects/BasePlan';
import {
  Base, ChosenFor, Colony, DELIVERIES_PER_BOT, flatDistance, HOME_RANGE, Spot,
} from './Colony';
import { Mine } from './Mine';
import { Manhunt } from './Manhunt';
import { ProgressWatch } from './ProgressWatch';
import { Setbacks } from './Setbacks';
import { TerrainMap } from './TerrainMap';
import { SwarmIntel } from '../application/SwarmIntel';
import { Vec3 } from 'vec3';
import {
  countFood, countProvisions, countWhere, FOOD_RESERVE, hasStoneGear, ingotsFor, isEdible, isLog, isPickaxeForDiamond, isRawFood, missingFromSet, missingProtection, surplusOf, FILLERS,
} from '../domain/value-objects/CarryPolicy';
import { isNight, isTimeToReturn } from '../domain/value-objects/DayCycle';
import { AT_SEA, MINE_ENDED, NO_TREES } from '../ipc/messages';
import type { BotSnapshot, Inspection, ItemSummary, SerializedSite, SerializedVec3, Supply, TaskDescriptor, TerrainCell } from '../ipc/messages';

const TICK_MS    = 2_000;  // how often the Orchestrator wakes up
const MAX_FAILS  = 3;      // look for resources elsewhere after N consecutive failures
const MIN_FOOD   = 3;
const PECKISH    = 17;     // out of 20
const DEPOSIT_THRESHOLD = 12;
const FOOD_TO_SHARE = 5;
const LAST_BIRTH = 9_000;     // a new bot needs daylight to make its tools
const ARRIVAL_RADIUS = 16;
const TRAVEL_HEALTH = 14;
const CHEST_RETRY_MS = 120_000;
const LOST_ITEMS_MS = 240_000; // they vanish after 5 minutes, and somebody has to walk there
const RECOVER_RANGE = 80;
const RECOVER_DEPTH = 8; // further down it is in a cave, with whatever killed the owner
const DEADLY_RADIUS = 24;
/** For a pickaxe and the sticks of the other tools. */
const LOGS_FOR_TOOLS = 3;
const VALUABLES = new Set(['diamond', 'raw_iron', 'iron_ingot', 'coal']);
const WOOD_TRIP = 16;
/** By hand it is slow, and everybody waits for the first tools. */
const FIRST_WOOD_TRIP = 8;
const FAR_WOOD = 64; // logs worth a walk to another biome
/** Further from the base than this, the trees that are close to the bot are not close to the base. */
const WOOD_RANGE = 48;
/** Errors that mean the trees around are gone, or never were there. */
const NO_WOOD = [NO_TREES, 'No wood nearby', 'Could not get enough wood'];
const SCOUT_TURN = Math.PI * 0.4;
const HUNT_STEP = 80;
const MAX_HUNT_DISTANCE = 480;
const STONE_TRIP = 48;
/** The first ones: tools for whoever dug it, and as much again for the base. */
const FIRST_STONE_TRIP = 24;
/** For the pickaxe, the axe, the sword and the shovel. */
const STONE_FOR_TOOLS = 9;
/** Work outside, or that takes for ever without the right tool: first everybody gets the ones of stone. */
const NEED_GEAR: ReadonlySet<GoalKey> = new Set<GoalKey>(['moat', 'traps', 'wall', 'food']);
const HUNT_HEALTH = 16;
const LAST_HUNT = 9_000;      // the animals can be far, and the night must not catch anybody there
const TORCHES_LEFT = 4; // with fewer, it takes more before going down
const PLUGS = 48; // earth or stone, for the caves the mine runs into
/** With fewer than these it goes all the way back for more: the next hole stays open. */
const LAST_PLUGS = 4;
const isFiller = (name: string) => FILLERS.includes(name);
const TORCHES_DOWN = 12; // enough for the staircase
const TORCH_COAL = 3; // to make them when there are none in the chests
const ORE_TRIP = 128; // it is a long way down, so it stays as long as the bag allows
/** Closer than this, there is time to get home at dusk. */
const HOME_BEFORE_DARK = 48;
const DOORSTEP = 24;
const SHUT_OUT_MS = 60_000;
const HOME_BY_STAIRS = 100;
/** Already going somewhere safe, or busy with getting out of trouble. */
const ON_THE_WAY: ReadonlySet<TaskDescriptor['type']> = new Set<TaskDescriptor['type']>(['travel', 'deposit', 'recover', 'break_free', 'chase']);
/** Deeper than any valley around the base. */
const DEEP = 12;
const HOME_RADIUS = 4;
const WORN_OUT = /^No (tool to mine|blocks left|gate for)/;
const LEAK = /^Could not close (?:water|lava) off at \(-?\d+, (-?\d+),/;
/** Failures of the walk to the material. */
const WALK_FAILED = /^could not reach the chest|^No way up|^Could not get to the base/;
const BASE_LOG_MS = 30_000;
/** Below the base by this much, a bot in the mine is in its tunnel and not on the way up. */
const MINE_DEPTH = 4;
/** Free slots a chest needs to take most loads whole. */
const ROOM_FOR_A_LOAD = 6;
/** A while before dusk, or the trips to the mine would leave the gate with nobody. */
const WATCH_FROM = 10_500;
const WATCH_HEALTH = 12;
/** What goes on at night in a base with a wall. */
const INDOOR_TASKS = new Set<TaskDescriptor['type']>([
  'idle', 'keep_watch', 'harvest_moat', 'dig_mine', 'deposit', 'inspect', 'make', 'outfit', 'smelt', 'travel',
]);
/** Mark of a base that was once complete. */
const CLOSED = 'closed';

/** How the colony gets new bots, and how many it may have. */
export interface Growth {
  limit: number;
  addBot(): Promise<void>;
  /** Where the operator wants a new colony. */
  firstBase?: Spot;
}

/**
 * Central brain — runs in the main thread on a fixed tick interval.
 *
 * Responsibilities:
 *   1. Maintain GlobalState from worker STATE_UPDATE events
 *   2. Assign / rebalance roles
 *   3. Select and dispatch the next task for every idle bot
 *   4. Track failures and cool down thrashing bots
 *
 * The Orchestrator is *paused* whenever the operator manually issues a command
 * (WorkerCommandAdapter fires any operator cmd → Orchestrator.pause(botId)).
 * The bot re-enters autonomous mode after a quiet period, or after `stop` when
 * the command is one that has no end of its own (see holdBot).
 */
export class Orchestrator {
  private readonly state: GlobalState = createGlobalState();
  private ticker: ReturnType<typeof setInterval> | null = null;
  private taskCounter = 0;

  /** Bots whose autonomous assignment is suspended (manual override active). */
  private readonly paused = new Map<string, ReturnType<typeof setTimeout> | null>();

  /** Bots paused only because their connection dropped. */
  private readonly offline = new Set<string>();

  readonly terrain = new TerrainMap();
  private readonly colony = new Colony();
  private readonly intel = new SwarmIntel();
  private readonly manhunt = new Manhunt(this.state.threats, this.intel);

  /** Where somebody of each base last hunted with success. */
  private readonly huntingGrounds = new Map<string, SerializedVec3>();
  private readonly forests = new Map<string, SerializedVec3>();
  /** How many hunts in a row came back with nothing: the next one goes further. */
  private readonly emptyHunts = new Map<string, number>();
  /** Bases where somebody looked for a tree and there was none. */
  private readonly woodless = new Set<string>();
  /** Bots that night fell on with no land in sight. */
  private readonly adrift = new Set<string>();
  /** The way each bot is going to look for one. */
  private readonly scoutHeadings = new Map<string, number>();
  /** A new bot is on its way. */
  private isExpectingBot = false;

  /** Last task given to each bot. */
  private readonly activeTasks = new Map<string, TaskDescriptor>();
  /** The goal of the base each bot is working on. */
  private readonly goalOf = new Map<string, GoalKey>();
  private readonly lastGoalOf = new Map<string, GoalKey>();
  private readonly progress = new ProgressWatch();
  /** The base as somebody who is there last saw it. */
  private seen: Inspection | null = null;
  private loggedBaseAt = 0;
  private lastBaseLog = '';
  private readonly stock = new Stock();
  private readonly fullChests = new Set<string>();
  private wasDark = false;
  private readonly mine = new Mine();
  /** Bots that could not get into the base from right outside. */
  private readonly shutOutUntil = new Map<string, number>();
  /** When to try again a chest somebody could not get to. It still belongs to the base. */
  private readonly retryChestAt = new Map<string, number>();
  /** Where bots died and left what they carried. */
  private lostItems: Array<{ at: SerializedVec3; since: number }> = [];
  private readonly deathPlaces: SerializedVec3[] = [];
  private readonly setbacks = new Setbacks();

  constructor(
    private readonly adapter: WorkerCommandAdapter,
    private readonly repository: IBotRepository,
    private readonly storage: StorageCache,
    private readonly growth: Growth,
    /** If false the Orchestrator only tracks state but never assigns tasks. */
    private autonomousMode = true,
  ) {
    adapter.on('state_update', (botId: string, snap: BotSnapshot) => {
      // Back already: standing around for the rest of the pause is how it dies again
      if (snap.connected && snap.position && this.offline.delete(botId)) this.resumeBot(botId);
      const rec = this.state.bots.get(botId);
      if (rec) {
        applySnapshot(rec, snap);
      } else {
        this.state.bots.set(botId, {
          ...snap,
          base:       null,
          failCount:  0,
          lastTaskAt: 0,
        });
      }
    });

    adapter.on('task_complete', (botId: string, _taskId: string) => {
      const rec = this.state.bots.get(botId);
      if (rec) { rec.taskStatus = 'idle'; rec.failCount = 0; }
      const goal = this.goalOf.get(botId);
      if (rec?.base && goal) this.setbacks.clear(rec.base, goal);
      this.adrift.delete(botId);
      this.reviewHunt(botId, true);
      const task = this.activeTasks.get(botId);
      if (rec && task?.type === 'harvest_moat') this.colony.finish(this.baseOf(rec), 'harvest');
      if (rec?.position && task?.type === 'dig_mine' && isAtBottom(task.params.site, rec.position)) {
        if (this.mine.reach(this.baseOf(rec), task.params.site.mineDepth!)) this.colony.keep();
      }
      if (rec?.position && (task?.type === 'collect_wood' || task?.type === 'scout')) {
        this.reviewForest(this.baseOf(rec), this.toBlockPos(rec.position));
      }
      if (rec && task?.type === 'deposit') this.colony.countDelivery(this.baseOf(rec));
      if (task?.type === 'chase' && this.manhunt.assignmentOf(botId)) this.manhunt.reportKill();
    });

    adapter.on('task_failed', (botId: string, _taskId: string, error: string) => {
      console.warn(`[Orchestrator] ${botId} failed: ${error}`);
      const rec = this.state.bots.get(botId);
      if (rec) rec.taskStatus = 'idle';
      if (this.activeTasks.get(botId)?.type === 'chase') {
        this.manhunt.drop(botId);
        return; // says nothing about how work is going at the base
      }
      const task = this.activeTasks.get(botId);
      this.adrift.delete(botId);
      const cannotHide = error === 'Could not dig a shelter' && !!rec && this.isAwayFrom(this.baseOf(rec), rec);
      if (error === AT_SEA || cannotHide) {
        this.adrift.add(botId);
        return;
      }
      if (rec && NO_WOOD.includes(error)) {
        this.reportNoWood(this.baseOf(rec), rec);
      }
      if (task?.type === 'scout' && error !== NO_TREES) {
        // Water or a cliff in front, so it tries another way
        this.scoutHeadings.set(botId, this.scoutHeadingOf(botId) + SCOUT_TURN);
      }
      if (task?.type === 'scout' || error === NO_TREES) return; // the search goes on
      const leak = LEAK.exec(error);
      if (rec && task?.type === 'dig_mine' && (leak || error === MINE_ENDED)) {
        const { lane, site } = task.params;
        // A lake in front ends a tunnel like its last block does. On the staircase, it ends everything below
        const isOnStairs = !!leak && !!rec.position && !isAtBottom(site, rec.position);
        if (!isOnStairs) this.mine.end({ depth: site.mineDepth!, lane });
        if (!isOnStairs || this.stopMine(this.baseOf(rec), Number(leak[1]))) return; // the rest of the mine is fine
      }
      if (rec) rec.failCount++;
      if (rec && WALK_FAILED.test(error) && this.isShutOut(rec)) this.shutOutUntil.set(botId, Date.now() + SHUT_OUT_MS);
      // Whoever cannot get in, or down from a treetop, or used up its pickaxe or its blocks, says nothing about the work or about the chest: the others go on
      const isItsOwn = !!rec && (WORN_OUT.test(error) || (WALK_FAILED.test(error) && !this.isInside(rec)));
      if (rec && !isItsOwn) this.reportSetback(rec);
      if (!isItsOwn && !this.progress.isStuck(botId)) this.reviewChest(error);
      if (error === 'No animals nearby') this.reviewHunt(botId, false);
    });

    adapter.on('player_spotted', (botId: string, target: string, position: SerializedVec3) => {
      if (!this.state.threats.has(target)) return;
      const spottedBy = this.state.bots.get(botId)?.username ?? botId;
      this.intel.report(spottedBy, target, new Vec3(position.x, position.y, position.z));
      if (this.manhunt.target !== target) return;
      for (const hunter of this.manhunt.members()) {
        this.adapter.relaySighting(hunter, target, position, spottedBy, this.manhunt.striking);
      }
    });

    adapter.on('chest_seen', (position: SerializedVec3, items: ItemSummary[], freeSlots: number) => {
      this.stock.see(position, items, freeSlots);
      this.retryChestAt.delete(this.positionKey(position));
      if (freeSlots > 0) this.fullChests.delete(this.positionKey(position));
    });

    adapter.on('base_seen', (center: SerializedVec3, inspection: Inspection) => this.reviewBase(center, inspection));

    adapter.on('site_found', (botId: string, center: SerializedVec3) => {
      const rec = this.state.bots.get(botId);
      if (!rec) return;
      const base = this.baseOf(rec);
      this.colony.plan(base, center);
      this.seen = null;
      this.callBackWoodcutters(base);
    });

    adapter.on('died', (botId: string, at: SerializedVec3) => {
      console.log(`[Orchestrator] ${botId} died at (${at.x}, ${at.y}, ${at.z})`);
      // Where two of them died nobody goes again, whatever is left there
      const isNear = (other: SerializedVec3) => flatDistance(other, at) < DEADLY_RADIUS;
      if (this.deathPlaces.some(isNear)) this.lostItems = this.lostItems.filter(lost => !isNear(lost.at));
      else this.lostItems.push({ at, since: Date.now() });
      this.deathPlaces.push(at);
    });

    adapter.on('terrain_seen', (cells: TerrainCell[]) => this.terrain.add(cells));

    // When a bot disconnects, mark it idle and pause autonomous assignment
    // until it comes back online. This stops the Orchestrator from queueing
    // tasks into a dead Worker thread.
    adapter.on('disconnected', (botId: string, reason: string) => {
      console.warn(`[Orchestrator] ${botId} disconnected (${reason}) — suspending assignment`);
      const rec = this.state.bots.get(botId);
      if (rec) { rec.taskStatus = 'idle'; rec.failCount = 0; }
      this.offline.add(botId);
      this.pauseBot(botId, 60_000); // hold off for up to 60 s while reconnecting
    });
  }

  // ── Public API ────────────────────────────────────────────────────────────

  start(): void {
    if (this.ticker) return;
    console.log('[Orchestrator] Autonomous mode started');
    this.ticker = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
  }

  enableAutonomous(): void  { this.autonomousMode = true; }
  disableAutonomous(): void { this.autonomousMode = false; }

  setStoragePos(x: number, y: number, z: number): void {
    this.state.storagePos = this.toBlockPos({ x, y, z });
  }

  clearStoragePos(): void {
    this.state.storagePos = null;
    console.log('[Orchestrator] storagePos cleared');
  }

  /**
   * Temporarily suspend autonomous task assignment for a bot.
   * Called when the operator sends a manual command to that bot.
   * After `quietMs` the bot re-enters autonomous mode.
   */
  pauseBot(botId: string, quietMs = 30_000): void {
    const existing = this.paused.get(botId);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => this.paused.delete(botId), quietMs);
    this.paused.set(botId, t);
  }

  /** Like pauseBot, but with no time limit: for orders that last until `stop`. */
  holdBot(botId: string): void {
    this.resumeBot(botId);
    this.paused.set(botId, null);
  }

  resumeBot(botId: string): void {
    const existing = this.paused.get(botId);
    if (existing) clearTimeout(existing);
    this.paused.delete(botId);
  }

  isPaused(botId: string): boolean {
    return this.paused.has(botId);
  }

  pausedBotIds(): string[] {
    return Array.from(this.paused.keys());
  }

  /** Marks a player to be hunted on sight. Bots of the swarm cannot be marked. */
  addThreat(username: string): boolean {
    if (this.repository.findAll().some(bot => bot.username === username)) return false;
    this.state.threats.add(username);
    console.log(`[Orchestrator] ${username} is now a target`);
    return true;
  }

  removeThreat(username: string): void { this.state.threats.delete(username); }

  /** The hunt going on, if any. */
  currentHunt(): { target: string; striking: boolean; hunters: string[] } | null {
    if (!this.manhunt.target) return null;
    return {
      target: this.manhunt.target,
      striking: this.manhunt.striking,
      hunters: this.manhunt.members().map(id => this.state.bots.get(id)?.username ?? id),
    };
  }

  getState(): Readonly<GlobalState> { return this.state; }

  isAutonomous(): boolean { return this.autonomousMode; }

  /** What the orchestrator last told this bot to do. */
  taskOf(botId: string): TaskDescriptor['type'] | null {
    return this.activeTasks.get(botId)?.type ?? null;
  }

  /** Where the marked players were last seen. */
  sightings(): Array<{ target: string; position: SerializedVec3; secondsAgo: number }> {
    return this.intel.getAllSightings()
      .filter(sighting => this.state.threats.has(sighting.targetUsername))
      .map(({ targetUsername, position, timestamp }) => ({
        target: targetUsername,
        position: this.toBlockPos(position),
        secondsAgo: Math.floor((Date.now() - timestamp) / 1000),
      }));
  }

  /** How many bots the colony had when the program last ran. */
  savedPopulation(): number { return this.colony.population(); }

  bases(): Array<{
    label: string;
    center: SerializedVec3;
    chests: SerializedVec3[];
    members: string[];
    deliveriesToGrow: number | null;
  }> {
    const base = this.colony.base();
    return !base ? [] : [{
      label: base.label,
      center: base.center,
      chests: this.chestsOf(base),
      members: this.membersOf(base).map(rec => rec.username),
      deliveriesToGrow: this.deliveriesToGrow(),
    }];
  }

  // ── Tick loop ─────────────────────────────────────────────────────────────

  private tick(): void {
    if (!this.autonomousMode) return;

    const onlineBots = this.repository.findAll().filter(b => b.isOnline());
    if (onlineBots.length === 0) return;
    if (!this.housePopulation()) return;
    this.reviewMorning();
    this.reviewGrowth();
    // Every time, because a worker that restarted no longer knows it
    this.adapter.watchFor([...this.state.threats]);
    this.adapter.shareSites(this.colony.sites());
    this.manhunt.review(
      Array.from(this.state.bots.values()).filter(rec => rec.base && !this.paused.has(rec.botId)),
      rec => this.baseOf(rec).center,
    );

    // Assign tasks to idle bots
    for (const bot of onlineBots) {
      const rec = this.state.bots.get(bot.id);
      if (!rec?.base) continue;
      const current = this.activeTasks.get(bot.id)?.type;
      // Whatever a bot is doing at dusk, shelter comes first
      const lateForShelter = isNight(rec.timeOfDay) && current !== 'shelter' && !this.isSafeAtNight(rec) && !this.adrift.has(bot.id);
      if (this.paused.has(bot.id)) {
        // An order like digging can go on in the morning; one that lasts until `stop` cannot wait
        const isHeld = this.paused.get(bot.id) === null;
        if (lateForShelter && !isHeld && rec.taskStatus === 'running') this.adapter.cancelTask(bot.id);
        continue;
      }
      this.progress.observe(rec, this.activeTasks.get(bot.id));
      if (rec.taskStatus === 'running') {
        if (this.progress.isStuck(bot.id)) this.adapter.cancelTask(bot.id);
        const joinedOrLeftHunt = !isNight(rec.timeOfDay) && (current === 'chase') !== !!this.manhunt.assignmentOf(bot.id);
        const isLateOutside = this.isDueHome(rec) && !!current && !ON_THE_WAY.has(current);
        if (lateForShelter || joinedOrLeftHunt || isLateOutside) this.adapter.cancelTask(bot.id);
        continue;
      }

      const task = this.selectTask(rec);
      rec.taskStatus = 'running';
      rec.lastTaskAt = Date.now();
      this.activeTasks.set(bot.id, task);
      if ('supplies' in task.params) this.stock.promise(task.params.supplies);
      if (task.type === 'smelt') this.stock.promise([...task.params.input, ...task.params.fuel]);
      if (task.type === 'break_free') this.progress.forget(bot.id);
      else this.progress.countTask(bot.id);
      console.log(`[Orchestrator] ${bot.username} → ${task.type}`);
      this.adapter.assignTask(bot.id, task);
    }
  }

  private nextId(): string {
    return `orch_${++this.taskCounter}_${Date.now()}`;
  }

  // ── Bases ─────────────────────────────────────────────────────────────────

  /** Gives every bot a home. Returns false while nobody has a position yet. */
  private housePopulation(): boolean {
    const records = Array.from(this.state.bots.values());
    const position = records.find(r => r.position)?.position;
    if (!position) return false;
    if (!this.colony.base() || records.every(r => !r.base)) this.colony.settle(this.toBlockPos(position), this.growth.firstBase);
    for (const rec of records) {
      if (rec.base || !rec.position) continue;
      this.colony.welcome(rec.botId);
      rec.base = this.colony.base()!.label;
    }
    return true;
  }

  private baseOf(_rec: BotRecord): Base {
    return this.colony.base()!;
  }

  private membersOf(base: Base): BotRecord[] {
    return Array.from(this.state.bots.values()).filter(rec => rec.base === base.label);
  }

  /** Chests around a base. */
  private chestsOf(base: Base): SerializedVec3[] {
    return this.storage.list()
      .map(({ pos }) => ({ x: pos.x, y: pos.y, z: pos.z }))
      .filter(pos => flatDistance(pos, base.center) <= HOME_RANGE);
  }

  private isSettled(base: Base): boolean {
    return this.chestsOf(base).length > 0;
  }

  private isAwayFrom(base: Base, rec: BotRecord): boolean {
    return !!rec.position && flatDistance(rec.position, base.center) > HOME_RANGE;
  }

  /** Deliveries still needed for one more bot, or null when the colony cannot grow. */
  private deliveriesToGrow(): number | null {
    const base = this.colony.base();
    if (!base || !this.isSettled(base) || !this.hasPlenty(base) || this.repository.count() >= this.growth.limit) return null;
    return Math.max(0, DELIVERIES_PER_BOT - (base.deliveries ?? 0));
  }

  /** A base takes in people only after it is lit, with food and wood for their tools. */
  private hasPlenty(base: Base): boolean {
    return !!this.seen && !this.seen.work.light
      && this.stock.count(this.chestsOf(base), isLog) >= 3
      && this.stock.count(this.chestsOf(base), isEdible) >= this.membersOf(base).length;
  }

  /** What reaches the chests brings new bots, who start with nothing. */
  private reviewGrowth(): void {
    if (this.isExpectingBot || this.deliveriesToGrow() !== 0) return; // one at a time
    const hour = Array.from(this.state.bots.values()).find(rec => rec.connected)?.timeOfDay ?? 0;
    if (hour > LAST_BIRTH) return;

    this.colony.spendDeliveries(this.colony.base()!);
    this.isExpectingBot = true;
    console.log('[Orchestrator] Supplies for one more bot');
    this.growth.addBot()
      .catch((err: Error) => console.warn(`[Orchestrator] No new bot: ${err.message}`))
      .finally(() => { this.isExpectingBot = false; });
  }

  // ── Nights behind the wall ────────────────────────────────────────────────

  /** From the first time it was whole. What is destroyed later is mended, and nobody goes to sleep in a hole because of it. */
  private hasWall(base: Base): boolean { return !!base.built?.includes(CLOSED); }

  /** Somewhere to spend the night, finished or not. */
  private isEnclosed(base: Base): boolean {
    return this.hasWall(base) || (!!this.seen && ENCLOSURE.every(stage => !this.seen!.work[stage]));
  }

  /** Compared with the plan: what stands, what is missing, and which chests there are. */
  private reviewBase(center: SerializedVec3, inspection: Inspection): void {
    const base = this.colony.base();
    if (!base?.isPlanned || this.positionKey(base.center) !== this.positionKey(center)) return;
    this.seen = inspection;
    this.logBase(inspection);
    if (DEFENSES.every(stage => !inspection.work[stage])) this.colony.finish(base, CLOSED);
    const isStanding = (spot: SerializedVec3) => inspection.chests.some(chest => this.positionKey(chest) === this.positionKey(spot));
    this.storage.registerMany(base.label, inspection.chests);
    for (const { pos } of this.storage.list()) {
      const isPlanned = chestSpots(new Vec3(center.x, center.y, center.z)).some(spot => spot.equals(pos));
      if (isPlanned && !isStanding(pos)) this.storage.removeAt(pos);
    }
  }

  /** What it is doing keeps it behind the wall or in the mine. */
  private isSafeAtNight(rec: BotRecord): boolean {
    const task = this.activeTasks.get(rec.botId);
    if (!task || !this.isEnclosed(this.baseOf(rec))) return false;
    // Making tools at the table, and not out there cutting the wood for them
    if (task.type === 'gear') return !!rec.position && isInsideWall(this.baseOf(rec).center, rec.position);
    return this.isIndoorTask(task) || (task.type === 'hunt' && !!task.params.chestPos);
  }

  private logBase({ work }: Inspection): void {
    if (Date.now() - this.loggedBaseAt < BASE_LOG_MS) return;
    const summary = Object.entries(work).map(([stage, { cells }]) => `${stage} ${cells}`).join(', ') || 'nothing';
    if (summary === this.lastBaseLog) return;
    this.loggedBaseAt = Date.now();
    this.lastBaseLog = summary;
    console.log(`[Orchestrator] the base lacks: ${summary}`);
  }

  private isIndoorTask(task: TaskDescriptor): boolean {
    return task.type === 'build' ? task.params.isIndoors : INDOOR_TASKS.has(task.type);
  }

  /** Each morning somebody takes what the night left in the moat. */
  private reviewMorning(): void {
    const hour = Array.from(this.state.bots.values()).find(rec => rec.connected)?.timeOfDay ?? 0;
    const isDark = isNight(hour);
    if (this.wasDark && !isDark) {
      const base = this.colony.base();
      if (base) this.colony.lose(base, 'harvest');
    }
    this.wasDark = isDark;
  }

  /** Work for the night at home, or null when the bot has to dig a shelter where it is. */
  private nightTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    if (!this.isEnclosed(base) || !rec.position) return null;
    const isBelow = rec.position.y < base.center.y - DEEP && flatDistance(rec.position, base.center) <= HOME_BY_STAIRS;
    if (rec.failCount >= MAX_FAILS) {
      if (isInsideWall(base.center, rec.position)) {
        rec.failCount = 0;
        return { id, type: 'idle', params: {} };
      }
      // Down there a hole is next to a cave or to water, and the stairs lead home
      const isGivingUp = rec.failCount > MAX_FAILS * 2;
      return isBelow && !isGivingUp ? { id, type: 'travel', params: { destination: base.center, radius: HOME_RADIUS } } : null;
    }
    const isInMine = this.activeTasks.get(rec.botId)?.type === 'dig_mine' && rec.position.y < base.center.y - MINE_DEPTH;
    if (!isInMine && !isInsideWall(base.center, rec.position)) {
      // From the bottom of the mine the way home is the staircase, dark outside or not
      if (!isBelow && flatDistance(rec.position, base.center) > HOME_BEFORE_DARK) return null;
      return { id, type: 'travel', params: { destination: base.center, radius: HOME_RADIUS } };
    }

    const chests = this.reachableChestsOf(base);
    const chestPos = this.resolveChest(rec, base);
    if (chestPos && this.hasMuchToDeposit(rec)) return { id, type: 'deposit', params: { chestPos } };
    if (countFood(rec.inventory) < MIN_FOOD && rec.food < PECKISH) {
      const [stored] = this.stock.find(chests, isEdible, FOOD_RESERVE);
      if (stored) return this.huntTask(id, base, stored.chestPos);
    }
    const watch = this.watchTask(rec, id, base);
    if (watch) return watch;
    const work = hasStoneGear(rec.inventory) ? this.nextGoalTask(rec, id, base, true) : this.gearTask(rec, id, base, true);
    return work ?? { id, type: 'idle', params: {} };
  }

  /** One bot at the gate from before dusk to dawn, dressed in iron because skeletons shoot from outside. */
  private watchTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    if ((rec.timeOfDay ?? 0) < WATCH_FROM || !this.isEnclosed(base) || missingProtection(rec.inventory).length > 0) return null;
    if (rec.health < WATCH_HEALTH || this.busyAt(rec, base, (_, task) => task.type === 'keep_watch').length > 0) return null;
    return { id, type: 'keep_watch', params: { site: this.siteOf(base) } };
  }

  /** Whoever leaves only at dusk is caught half way, with no place to hide. */
  private isDueHome(rec: BotRecord): boolean {
    const base = this.baseOf(rec);
    if (!base.isPlanned || !rec.position || this.woodless.has(base.label)) return false;
    if (rec.position.y < base.center.y - DEEP) return false; // down in the mine it is always dark
    const distance = flatDistance(rec.position, base.center);
    return distance > HOME_BEFORE_DARK && isTimeToReturn(rec.timeOfDay, distance);
  }

  /** The nearest chest of a base that still has room. */
  private resolveChest(rec: BotRecord, base = this.baseOf(rec)): SerializedVec3 | null {
    const from = rec.position ?? { x: 0, y: 64, z: 0 };
    const open = this.reachableChestsOf(base).filter(pos => !this.fullChests.has(this.positionKey(pos)));
    // One with a slot or two fills up halfway through, and the bot goes from chest to chest
    const roomy = open.filter(pos => !this.stock.hasSeen(pos) || this.stock.freeSlots([pos]) >= ROOM_FOR_A_LOAD);
    return (roomy.length > 0 ? roomy : open)
      .sort((a, b) => flatDistance(a, from) - flatDistance(b, from))[0] ?? null;
  }

  private reachableChestsOf(base: Base): SerializedVec3[] {
    return this.chestsOf(base).filter(pos => (this.retryChestAt.get(this.positionKey(pos)) ?? 0) < Date.now());
  }

  /**
   * Learns from the chest named in an error. A chest is only forgotten when it
   * is no longer there: one that is full or hard to get to still has things inside.
   */
  private reviewChest(error: string): void {
    const chest = this.storage.list().map(({ pos }) => pos).find(pos => error.includes(`(${this.positionKey(pos)})`));
    if (!chest) return;
    const key = this.positionKey(chest);
    if (error.includes('not a chest')) this.storage.removeAt(chest);
    if (error.includes('chest full')) this.fullChests.add(key);
    if (error.includes('could not reach')) this.retryChestAt.set(key, Date.now() + CHEST_RETRY_MS);
  }

  /** When the same work goes wrong for two of them, the plan changes: another place for the base, or something else for a while. */
  private reportSetback(rec: BotRecord): void {
    const goal = this.goalOf.get(rec.botId);
    if (!goal) return;
    const base = this.baseOf(rec);
    if (!this.setbacks.report(base.label, goal, rec.botId, this.membersOf(base).length)) return;
    if (goal === 'yard' && !base.isChosen && this.chestsOf(base).length === 0) {
      console.warn(`[Orchestrator] ${base.label} does not work at (${base.center.x}, ${base.center.y}, ${base.center.z}): looking for another place`);
      this.setbacks.clear(base.label, goal);
      this.colony.replan(base);
      return;
    }
    console.warn(`[Orchestrator] ${goal} is not working out in ${base.label}: leaving it for a while`);
  }

  private toBlockPos(pos: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
    return {
      x: Math.floor(pos.x),
      y: Math.floor(pos.y),
      z: Math.floor(pos.z),
    };
  }

  private hasMuchToDeposit(rec: BotRecord): boolean {
    const surplus = surplusOf(rec.inventory);
    return countProvisions(surplus) >= FOOD_TO_SHARE
      || countWhere(surplus, name => VALUABLES.has(name)) >= 3
      || countWhere(surplus, () => true) >= DEPOSIT_THRESHOLD;
  }

  private positionKey(pos: SerializedVec3): string {
    return `${pos.x},${pos.y},${pos.z}`;
  }

  /** Others of the same base that are busy right now with a task that passes the test. */
  private busyAt(rec: BotRecord, base: Base, matches: (other: BotRecord, task: TaskDescriptor) => boolean): BotRecord[] {
    return this.membersOf(base).filter(other => {
      const task = this.activeTasks.get(other.botId);
      return other !== rec && other.taskStatus === 'running' && !!task && matches(other, task);
    });
  }

  /** What a dead bot dropped stays on the ground for 5 minutes, for whoever is close. */
  private recoverTask(rec: BotRecord, id: string): TaskDescriptor | null {
    this.lostItems = this.lostItems.filter(lost => Date.now() - lost.since < LOST_ITEMS_MS);
    if (rec.health < TRAVEL_HEALTH) return null;
    const { center } = this.baseOf(rec);
    const index = this.lostItems.findIndex(({ at }) => rec.position && at.y >= center.y - RECOVER_DEPTH
      && flatDistance(at, rec.position) <= RECOVER_RANGE && Math.abs(at.y - rec.position.y) <= RECOVER_DEPTH);
    if (index < 0) return null;
    const [{ at }] = this.lostItems.splice(index, 1);
    return { id, type: 'recover', params: { at } };
  }

  /**
   * Each bot looks after itself first (night, tools, food) and only then works
   * for the colony. That way nobody stands still waiting for somebody else.
   */
  private selectTask(rec: BotRecord): TaskDescriptor {
    const id = this.nextId();
    const base = this.baseOf(rec);
    const home = base.center;
    this.goalOf.delete(rec.botId);

    if (this.adrift.has(rec.botId)) {
      // With nowhere to hide, swimming on is safer than waiting for the drowned
      if (this.woodless.has(base.label)) return { id, type: 'scout', params: { heading: this.scoutHeadingOf(rec.botId) } };
      return { id, type: 'travel', params: { destination: home, radius: ARRIVAL_RADIUS } };
    }
    if (isNight(rec.timeOfDay)) return this.nightTask(rec, id, base) ?? { id, type: 'shelter', params: {} };
    const hunt = this.manhunt.assignmentOf(rec.botId);
    if (hunt) return { id, type: 'chase', params: hunt };
    if (this.progress.isStuck(rec.botId)) {
      const { x, y, z } = this.toBlockPos(rec.position!);
      console.warn(`[Orchestrator] ${rec.username} is getting nowhere at (${x}, ${y}, ${z}), last at ${this.activeTasks.get(rec.botId)?.type}`);
      this.reportSetback(rec);
      return { id, type: 'break_free', params: {} };
    }
    const scouting = this.scoutTask(rec, id, base);
    if (scouting) return scouting;
    if (this.isDueHome(rec) && rec.failCount < MAX_FAILS) {
      return { id, type: 'travel', params: { destination: home, radius: HOME_RADIUS } };
    }
    // The place comes first, so nobody digs where the base will be
    const isSurveyed = base.isPlanned || this.busyAt(rec, base, (_, task) => task.type === 'survey').length > 0;
    if (!isSurveyed && !this.isAwayFrom(base, rec) && rec.failCount < MAX_FAILS) {
      return { id, type: 'survey', params: { near: home, isExact: !!base.isChosen, rejected: base.rejected } };
    }
    // While one looks for the place, the others bring the first wood
    if (!base.isPlanned && rec.failCount < MAX_FAILS) {
      const wood = this.gatheringTask('wood', rec, id, base);
      if (wood) return wood;
    }
    if (rec.failCount >= MAX_FAILS) {
      // Whatever it is trying does not work here: go somewhere else and try again
      rec.failCount = 0;
      const around = this.isAwayFrom(base, rec) && rec.position ? this.toBlockPos(rec.position) : home;
      return { id, type: 'wander', params: { home: around, radius: 48 } };
    }
    const wayIn = this.wayInTask(rec, id, base);
    if (wayIn) return wayIn;
    const gear = this.gearTask(rec, id, base);
    if (gear) return gear;
    const recovery = this.recoverTask(rec, id);
    if (recovery) return recovery;
    if (this.isAwayFrom(base, rec)) {
      return { id, type: 'travel', params: { destination: home, radius: ARRIVAL_RADIUS } };
    }

    const chestPos = this.resolveChest(rec);
    // Iron goes home before a hunt, which can end badly. The food is in the same place
    if (chestPos && countWhere(rec.inventory, name => name === 'raw_iron') >= 3) {
      return { id, type: 'deposit', params: { chestPos } };
    }
    // With a full stomach the base comes first; the group that hunts for it brings the rest
    if (countFood(rec.inventory) < MIN_FOOD && rec.food < PECKISH) {
      const chests = this.reachableChestsOf(base);
      const [stored] = this.stock.find(chests, isEdible, FOOD_RESERVE);
      // What it hunted is no meal until it has been through the furnace of the base
      if (!stored && chestPos && countWhere(rec.inventory, isRawFood) > 0) return { id, type: 'deposit', params: { chestPos } };
      if (stored || this.stock.count(chests, isRawFood) === 0) return this.huntTask(id, base, stored?.chestPos);
    }
    if (chestPos && this.hasMuchToDeposit(rec)) return { id, type: 'deposit', params: { chestPos } };

    return this.colonyWork(rec, id, base);
  }

  /**
   * The tools a bot is missing, as soon as the base has what they take. A wooden
   * pickaxe is enough to start on the base; the rest waits for the first stone out
   * of its mine. At night only with everything in the chest, as nobody goes out for it.
   */
  private gearTask(rec: BotRecord, id: string, base: Base, indoorsOnly = false): TaskDescriptor | null {
    if (hasStoneGear(rec.inventory)) return null;
    const hasPickaxe = countWhere(rec.inventory, name => name.endsWith('_pickaxe')) > 0;
    if (!this.isSettled(base)) {
      // The first pickaxe waits for nothing: rock dug by hand leaves no block to level the yard with,
      // and without a yard there would never be a table to make it at
      const canMake = !hasPickaxe && !indoorsOnly && base.isPlanned && countWhere(rec.inventory, isLog) >= LOGS_FOR_TOOLS;
      return canMake ? { id, type: 'gear', params: { supplies: [] } } : null;
    }
    const isStone = (name: string) => name === 'cobblestone';
    const stoneShort = Math.max(0, STONE_FOR_TOOLS - countWhere(rec.inventory, isStone));
    const storedStone = this.spare(base, isStone, stoneShort);
    const canUpgrade = storedStone.reduce((sum, { count }) => sum + count, 0) === stoneShort;
    // The others are made at the table of the base, from the wood in its chest
    const logs = this.spare(base, isLog, LOGS_FOR_TOOLS);
    const hasLogs = countWhere(rec.inventory, isLog) + logs.reduce((sum, { count }) => sum + count, 0) >= LOGS_FOR_TOOLS;
    const canStart = indoorsOnly ? canUpgrade && hasLogs : canUpgrade || (!hasPickaxe && hasLogs);
    if (!canStart) return null;
    const forest = indoorsOnly ? undefined : this.forests.get(base.label);
    return { id, type: 'gear', params: { supplies: [...logs, ...storedStone], home: base.center, forest } };
  }

  /** What the base has for a bot's own things. What is missing it gathers by itself. */
  private spare(base: Base, matches: (name: string) => boolean, count: number): Supply[] {
    return this.stock.find(this.reachableChestsOf(base), matches, count);
  }

  /** Whoever finds animals hunts for the others too; the extra goes to the chest. */
  private huntTask(id: string, base: Base, larder?: SerializedVec3): TaskDescriptor {
    const grounds = this.huntingGrounds.get(base.label) ?? this.unknownGrounds(base);
    return {
      id,
      type: 'hunt',
      params: { count: FOOD_RESERVE + FOOD_TO_SHARE, grounds, chestPos: larder },
    };
  }

  /** Around the base first, and further out in any direction for each time there was nothing. */
  private unknownGrounds(base: Base): SerializedVec3 {
    const distance = Math.min((this.emptyHunts.get(base.label) ?? 0) * HUNT_STEP, MAX_HUNT_DISTANCE);
    const angle = Math.random() * Math.PI * 2;
    const { x, y, z } = base.center;
    return this.toBlockPos({ x: x + Math.cos(angle) * distance, y, z: z + Math.sin(angle) * distance });
  }

  /** Keeps track of where the animals are, so everybody goes there. */
  private reviewHunt(botId: string, succeeded: boolean): void {
    const rec = this.state.bots.get(botId);
    if (this.activeTasks.get(botId)?.type !== 'hunt' || !rec?.position || !rec.base) return;
    this.emptyHunts.set(rec.base, succeeded ? 0 : (this.emptyHunts.get(rec.base) ?? 0) + 1);
    if (succeeded) this.huntingGrounds.set(rec.base, this.toBlockPos(rec.position));
    else this.huntingGrounds.delete(rec.base);
  }

  // ── Wood when there is none around ────────────────────────────────────────

  private scoutHeadingOf(botId: string): number {
    const known = this.scoutHeadings.get(botId);
    if (known !== undefined) return known;
    const heading = ((this.scoutHeadings.size * Math.PI * 2) / Math.max(1, this.state.bots.size)) % (Math.PI * 2);
    this.scoutHeadings.set(botId, heading);
    return heading;
  }

  /**
   * With no trees in sight there is no colony: everybody without tools goes a
   * different way until one of them finds some. Later on, only whoever went for wood.
   */
  private scoutTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    if (!this.woodless.has(base.label)) return null;
    const isNeeded = (!base.isPlanned && !base.isChosen) || !hasStoneGear(rec.inventory) || this.scoutHeadings.has(rec.botId);
    if (!isNeeded) return null;
    if (rec.position && rec.food < PECKISH && countFood(rec.inventory) === 0 && this.activeTasks.get(rec.botId)?.type !== 'hunt') {
      return { id, type: 'hunt', params: { count: FOOD_RESERVE, grounds: this.toBlockPos(rec.position) } };
    }
    return { id, type: 'scout', params: { heading: this.scoutHeadingOf(rec.botId) } };
  }

  /** Whoever is still walking around here for a first log stops, and goes far like the others. */
  private reportNoWood(base: Base, rec: BotRecord): void {
    const forest = this.forests.get(base.label);
    // It says nothing about the trees somebody else found far from there
    if (forest && rec.position && flatDistance(forest, rec.position) > HOME_RANGE) return;
    this.forests.delete(base.label);
    if (this.woodless.has(base.label)) return;
    this.woodless.add(base.label);
    for (const rec of this.state.bots.values()) {
      if (rec.base !== base.label || rec.taskStatus !== 'running') continue;
      const isWithoutLogs = countWhere(rec.inventory, isLog) === 0;
      if (this.activeTasks.get(rec.botId)?.type === 'gear' && isWithoutLogs) this.adapter.cancelTask(rec.botId);
    }
  }

  /** They left before the place was known. With little cut so far, it is quicker to start again next to the base. */
  private callBackWoodcutters(base: Base): void {
    for (const rec of this.membersOf(base)) {
      if (rec.taskStatus !== 'running' || this.activeTasks.get(rec.botId)?.type !== 'collect_wood') continue;
      const isFar = !!rec.position && flatDistance(rec.position, base.center) > WOOD_RANGE;
      if (isFar && countWhere(rec.inventory, isLog) < FIRST_WOOD_TRIP / 2) this.adapter.cancelTask(rec.botId);
    }
  }

  /** Somebody found trees: a colony that has nothing yet settles there, and the others stop looking. */
  private reviewForest(base: Base, at: SerializedVec3): void {
    const known = this.forests.get(base.label);
    // Two of them can find trees at the same time, and the group goes to one place only
    const isBetter = !known || flatDistance(at, base.center) < flatDistance(known, base.center);
    if (isBetter) this.forests.set(base.label, at);
    if (!this.woodless.delete(base.label)) return;
    console.log(`[Orchestrator] trees for ${base.label} at (${at.x}, ${at.z})`);
    this.colony.relocate(base, at);
    for (const rec of this.state.bots.values()) {
      if (rec.base !== base.label) continue;
      this.scoutHeadings.delete(rec.botId);
      if (this.activeTasks.get(rec.botId)?.type === 'scout' && rec.taskStatus === 'running') this.adapter.cancelTask(rec.botId);
    }
  }

  /** The operator picked a place for the colony. */
  chooseBase(spot: Spot): ChosenFor {
    const chosenFor = this.colony.choose(spot);
    console.log(`[Orchestrator] the operator picked (${spot.x}, ${spot.z}): ${chosenFor}`);
    if (chosenFor === 'first' && this.colony.base()) {
      for (const rec of this.state.bots.values()) if (rec.taskStatus === 'running') this.adapter.cancelTask(rec.botId);
    }
    return chosenFor;
  }

  private siteOf(base: Base): SerializedSite {
    return this.mine.siteAt(base);
  }

  private mineTask(rec: BotRecord, id: string, base: Base, count: number, wantsIron: boolean): TaskDescriptor | null {
    const taken = this.busyAt(rec, base, (_, task) => task.type === 'dig_mine').map(other => {
      const { lane, site } = (this.activeTasks.get(other.botId) as Extract<TaskDescriptor, { type: 'dig_mine' }>).params;
      return { lane, depth: site.mineDepth! };
    });
    const isGate = (name: string) => name.endsWith('_fence_gate');
    const hasGate = countWhere(rec.inventory, isGate) > 0;
    const forGate = hasGate ? [] : [isGate, isLog].map(kind => this.spare(base, kind, 1)).find(found => found.length > 0) ?? [];
    const spot = this.mine.next(base, taken, wantsIron, hasGate || forGate.length > 0);
    if (!spot) return null;
    if (this.mine.start(base, spot)) {
      this.colony.keep();
      this.adapter.shareSites(this.colony.sites()); // before the task, for the bot to know what is part of it
    }
    const [piece] = spot.lane >= MINE_LANES ? forGate : [];
    const gate = piece && { itemName: piece.itemName.replace('stripped_', '').replace(/_(log|stem)$/, '_fence_gate'), supplies: forGate };
    const supplies = [...this.plugSupplies(rec, base), ...this.torchSupplies(rec, base)];
    return { id, type: 'dig_mine', params: { site: this.mine.siteAt(base, spot.depth), lane: spot.lane, count, supplies, gate } };
  }

  private stopMine(base: Base, obstacle: number): boolean {
    if (!this.mine.stopAbove(base, obstacle)) return false;
    this.colony.keep();
    console.log(`[Orchestrator] water or lava at height ${obstacle}: the mine of ${base.label} stays above it`);
    return true;
  }

  /** Something to close caves and water off with, for whoever goes down without any. */
  private plugSupplies(rec: BotRecord, base: Base): Supply[] {
    const isAtHome = !!rec.position && isInsideWall(base.center, rec.position);
    const carried = countWhere(rec.inventory, isFiller);
    return carried < (isAtHome ? PLUGS : LAST_PLUGS) ? this.spare(base, isFiller, PLUGS) : [];
  }

  /** Torches for the way down, or what they are made of. Nobody comes back from the bottom just for it. */
  private torchSupplies(rec: BotRecord, base: Base): Supply[] {
    const isAtHome = !!rec.position && isInsideWall(base.center, rec.position) && rec.position.y > base.center.y - 3;
    if (!isAtHome || countWhere(rec.inventory, name => name === 'torch') >= TORCHES_LEFT) return [];
    const torches = this.spare(base, name => name === 'torch', TORCHES_DOWN);
    if (torches.reduce((sum, { count }) => sum + count, 0) === TORCHES_DOWN) return torches;
    const coal = this.spare(base, name => name === 'coal' || name === 'charcoal', TORCH_COAL);
    const wood = this.spare(base, isLog, 1);
    const hasAll = coal.reduce((sum, { count }) => sum + count, 0) === TORCH_COAL && wood.length > 0;
    return hasAll ? [...coal, ...wood] : [];
  }

  private colonyWork(rec: BotRecord, id: string, base: Base): TaskDescriptor {
    // Self-defense is always on, so walking around the base keeps it clear of mobs
    const patrol: TaskDescriptor = { id, type: 'wander', params: { home: base.center, radius: 16 } };
    if (!base.isPlanned) return patrol;
    const watch = this.watchTask(rec, id, base);
    if (watch) return watch;

    const unseen = this.reachableChestsOf(base).find(chest => !this.stock.hasSeen(chest)
      && this.busyAt(rec, base, (_, task) => task.type === 'inspect' && task.params.chestPos === chest).length === 0);
    if (unseen) return { id, type: 'inspect', params: { chestPos: unseen } };

    return this.nextGoalTask(rec, id, base) ?? patrol;
  }

  /** The most urgent thing the base needs that this bot can start now. */
  private nextGoalTask(rec: BotRecord, id: string, base: Base, indoorsOnly = false): TaskDescriptor | null {
    const chests = this.reachableChestsOf(base);
    const members = this.membersOf(base);
    const hasPickaxe = (m: BotRecord) => countWhere(m.inventory, isPickaxeForDiamond) > 0;
    const hasDiamond = (m: BotRecord) => countWhere(m.inventory, name => name === 'diamond_pickaxe') > 0;
    // Anybody else walks past the diamonds, so this one is always down there
    const miner = members.find(hasPickaxe);
    const goals = goalsOf({
      members: members.length,
      ironPickaxes: members.filter(hasPickaxe).length,
      diamondPickaxes: members.filter(hasDiamond).length,
      ingotsToProtect: members.reduce((sum, m) => sum + ingotsFor(missingProtection(m.inventory)), 0),
      ingotsToOutfit: members.reduce((sum, m) => sum + ingotsFor(missingFromSet(m.inventory)), 0),
      chests: this.chestsOf(base).length,
      freeSlots: this.stock.freeSlots(chests),
      work: this.seen?.work ?? null,
      isClosed: this.hasWall(base),
      litter: this.seen?.litter ?? 0,
      isHarvested: !!base.built?.includes('harvest'),
      stored: matches => this.stock.count(chests, matches),
    });

    // Whoever knows the way down the mine goes on with it for as long as the base needs stone,
    // but not before using what is already in the chest
    const isResumed = (key: GoalKey) => (key === 'stone' && this.lastGoalOf.get(rec.botId) === key) || (key === 'ore' && rec === miner);
    const isRepair = (key: GoalKey) => this.hasWall(base) && (DEFENSES as readonly GoalKey[]).includes(key);
    const turnOf = (key: GoalKey) => (QUICK_JOBS.has(key) || isRepair(key) ? 0 : isResumed(key) ? 1 : 2);
    goals.sort((a, b) => turnOf(a.key) - turnOf(b.key));

    const canDigStone = countWhere(rec.inventory, name => name.endsWith('_pickaxe')) > 0;
    for (const { key, workers } of goals) {
      if (this.setbacks.isResting(base.label, key) || (NEED_PICKAXE.has(key) && !canDigStone)) continue;
      const others = this.busyAt(rec, base, other => this.goalOf.get(other.botId) === key).length;
      if (others >= workers) continue;
      if (key === 'pickaxe' && hasPickaxe(rec)) continue;
      if (key === 'diamond_pickaxe' && (hasDiamond(rec) || (miner && rec !== miner && !hasDiamond(miner)))) continue;
      // With no stone to be had, a moat dug by hand is still better than none
      const isGearComing = !this.setbacks.isResting(base.label, 'stone');
      if (NEED_GEAR.has(key) && !hasStoneGear(rec.inventory) && (key === 'food' || isGearComing)) continue;
      if (key === 'food' && (rec.health < HUNT_HEALTH || rec.timeOfDay > LAST_HUNT)) continue;
      const task = this.gatheringTask(key, rec, id, base) ?? taskForGoal(key, {
        id, site: this.siteOf(base), chests, chestPos: this.resolveChest(rec, base),
        stock: this.stock, work: this.seen?.work ?? {}, isIndoors: indoorsOnly,
        carried: matches => countWhere(rec.inventory, matches), freeFurnaces: this.freeFurnaces(base),
        missingPieces: piecesInTurn(rec.inventory, members.map(m => m.inventory)),
        othersWithoutShield: members.filter(m => m !== rec && missingFromSet(m.inventory).includes('shield')).length,
      });
      if (!task || (indoorsOnly && (!this.isIndoorTask(task) || (task.type === 'build' && !INDOOR_STAGES.has(key))))) continue;
      this.goalOf.set(rec.botId, key);
      this.lastGoalOf.set(rec.botId, key);
      return task;
    }
    return null;
  }

  /** Outside, but so close that it is the entrance that is wrong and not the way there. */
  private isShutOut(rec: BotRecord): boolean {
    const { center } = this.baseOf(rec);
    return !!rec.position && !this.isInside(rec) && Math.abs(rec.position.y - center.y) < DEEP && flatDistance(rec.position, center) <= DOORSTEP;
  }

  /**
   * Whoever cannot get in mends the moat and the ground around it. Everything
   * else goes through the chests, on the other side, and it would never end.
   */
  private wayInTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    if ((this.shutOutUntil.get(rec.botId) ?? 0) < Date.now() || !this.seen?.work.moat || !this.isShutOut(rec)) return null;
    return { id, type: 'build', params: { site: this.siteOf(base), stages: ['moat'], supplies: [], makes: [], isIndoors: false } };
  }

  private hasFurnace(): boolean { return !!this.seen?.furnaces.length; }

  private isInside(rec: BotRecord): boolean {
    const { center } = this.baseOf(rec);
    return !!rec.position && isInsideWall(center, rec.position);
  }

  /** Two at the same furnace would take out what the other one put in. */
  private freeFurnaces(base: Base): SerializedVec3[] {
    const used = this.membersOf(base).flatMap(({ botId, taskStatus }) => {
      const task = this.activeTasks.get(botId);
      return taskStatus === 'running' && task?.type === 'smelt' ? task.params.loads.map(load => load.furnace) : [];
    });
    return (this.seen?.furnaces ?? []).filter(spot => !used.some(other => this.positionKey(other) === this.positionKey(spot)));
  }

  private gatheringTask(key: GoalKey, rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    if (key === 'food') return this.huntTask(id, base);
    if (key === 'wood') {
      if (this.woodless.has(base.label)) return { id, type: 'scout', params: { heading: this.scoutHeadingOf(rec.botId) } };
      const forest = this.forests.get(base.label);
      const isFar = forest && flatDistance(forest, base.center) > HOME_RANGE;
      // Those who were looking on the other side come to where it was found
      const isBotFar = forest && rec.position && flatDistance(forest, rec.position) > HOME_RANGE;
      const isOutOfRange = base.isPlanned && rec.position && flatDistance(rec.position, base.center) > WOOD_RANGE;
      const start = isFar || isBotFar ? forest : isOutOfRange ? base.center : undefined;
      return { id, type: 'collect_wood', params: { count: isFar ? FAR_WOOD : this.hasFurnace() ? WOOD_TRIP : FIRST_WOOD_TRIP, forest: start } };
    }
    if (key === 'ore') return this.mineTask(rec, id, base, ORE_TRIP, true);
    // On a long trip the chest stays empty, and the others go on waiting for their tools
    const isEverybodyGeared = this.membersOf(base).every(member => hasStoneGear(member.inventory));
    const stoneTrip = this.hasFurnace() && isEverybodyGeared ? STONE_TRIP : FIRST_STONE_TRIP;
    return key === 'stone' ? this.mineTask(rec, id, base, stoneTrip, false) : null;
  }
}
