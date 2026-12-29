import { IBotRepository } from '../domain/repositories/IBotRepository';
import { WorkerCommandAdapter } from '../worker/WorkerCommandAdapter';
import { StorageCache } from '../infrastructure/storage/StorageCache';
import { GlobalState, BotRecord, createGlobalState, applySnapshot } from './GlobalState';
import { GoalKey, goalsOf, NEED_PICKAXE, QUICK_JOBS } from './goals';
import { taskForGoal } from './goalTasks';
import { CHEST_SLOTS, Stock } from './Stock';
import { furnaceSpots, GALLERIES, isAtBottom, isInsideWall, MINE_LANES } from '../domain/value-objects/BasePlan';
import {
  Base, ChosenFor, Colony, DELIVERIES_PER_BOT, DELIVERIES_PER_LOAD, flatDistance, HOME_RANGE, MIN_BASE_SIZE, PARTY_SIZE, Spot, Trade,
} from './Colony';
import { Manhunt } from './Manhunt';
import { ProgressWatch } from './ProgressWatch';
import { Setbacks } from './Setbacks';
import { TerrainMap } from './TerrainMap';
import { assignOutpostRoles } from './RoleSystem';
import { SwarmIntel } from '../application/SwarmIntel';
import { Vec3 } from 'vec3';
import {
  countFood, countWhere, FOOD_RESERVE, hasStoneGear, ingotsFor, isEdible, isLog, missingFromSet, surplusOf,
} from '../domain/value-objects/CarryPolicy';
import { isNight, isTimeToReturn } from '../domain/value-objects/DayCycle';
import { AT_SEA, MINE_ENDED, MOAT_UNFINISHED, NO_TREES, NOTHING_TO_CARRY, ROOF_UNFINISHED, WALL_UNFINISHED, WATER_LOST } from '../ipc/messages';
import type { BotSnapshot, ItemSummary, SerializedSite, SerializedVec3, Supply, TaskDescriptor, TerrainCell } from '../ipc/messages';

const TICK_MS    = 2_000;  // how often the Orchestrator wakes up
const MAX_FAILS  = 3;      // look for resources elsewhere after N consecutive failures
const MIN_FOOD   = 3;
const PECKISH    = 17;     // out of 20
const DEPOSIT_THRESHOLD = 12;
const FOOD_TO_SHARE = 5;
const LAST_DEPARTURE = 6_000; // noon: leaving later would mean arriving at night
const LAST_BIRTH = 9_000;     // a new bot needs daylight to make its tools
const LAST_HAUL = 9_000;      // there and back before dark
const ARRIVAL_RADIUS = 16;
const TRAVEL_HEALTH = 14;
const CHEST_RETRY_MS = 120_000;
const LOST_ITEMS_MS = 240_000; // they vanish after 5 minutes, and somebody has to walk there
const RECOVER_RANGE = 80;
const RECOVER_DEPTH = 8; // further down it is in a cave, with whatever killed the owner
const DEADLY_RADIUS = 24;
/** For a pickaxe and the sticks of the other tools. */
const LOGS_FOR_TOOLS = 3;
const VALUABLES = new Set(['raw_iron', 'iron_ingot', 'coal']);
/** How many bots the iron for armor goes to at a time: the size of a hunting pack. */
const ARMED_FIRST = 4;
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
const PLUGS = 16; // earth or stone, for the caves the mine runs into
const TORCHES_DOWN = 12; // enough for the staircase
const TORCH_COAL = 3; // to make them when there are none in the chests
const ORE_TRIP = 128; // it is a long way down, so it stays as long as the bag allows
/** Closer than this, there is time to get home at dusk. */
const HOME_BEFORE_DARK = 48;
const HOME_BY_STAIRS = 100;
/** Already going somewhere safe, or busy with getting out of trouble. */
const ON_THE_WAY: ReadonlySet<TaskDescriptor['type']> = new Set<TaskDescriptor['type']>(['travel', 'deposit', 'recover', 'break_free', 'chase']);
/** Deeper than any valley around the base. */
const DEEP = 12;
const HOME_RADIUS = 4;
/** Below the base by this much, a bot in the mine is in its tunnel and not on the way up. */
const MINE_DEPTH = 4;
/** Free slots a chest needs to take most loads whole. */
const ROOM_FOR_A_LOAD = 6;
/** A while before dusk, or the trips to the mine would leave the gate with nobody. */
const WATCH_FROM = 10_500;
const WATCH_HEALTH = 12;
/** What goes on at night in a base with a wall. */
const INDOOR_TASKS = new Set<TaskDescriptor['type']>([
  'idle', 'keep_watch', 'harvest_moat', 'dig_mine', 'deposit', 'inspect', 'make', 'outfit', 'place', 'raise_roof', 'raise_wall', 'smelt', 'travel',
]);
/** What each placed item means for the base. */
const PARTS: Record<string, string> = { crafting_table: 'table', furnace: 'furnace', torch: 'light' };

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
  /** Who lived in each base when its roles were handed out. */
  private readonly staffing = new Map<string, string>();
  /** Bots making the chest their group will take to the next base. */
  private readonly packers = new Set<string>();
  /** The base a new bot is on its way to. */
  private awaited: Base | null = null;

  /** Last task given to each bot. */
  private readonly activeTasks = new Map<string, TaskDescriptor>();
  /** The goal of the base each bot is working on. */
  private readonly goalOf = new Map<string, GoalKey>();
  private readonly lastGoalOf = new Map<string, GoalKey>();
  private readonly progress = new ProgressWatch();
  private readonly stock = new Stock();
  private readonly fullChests = new Set<string>();
  private wasDark = false;
  /** Tunnels of the mine of each base that are finished. */
  private readonly endedLanes = new Map<string, Set<number>>();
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
          role:       'unassigned',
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
      this.reviewArrival(botId);
      const task = this.activeTasks.get(botId);
      if (rec && task) this.reviewBuilding(this.baseOf(rec), task);
      if (rec?.position && task?.type === 'dig_mine' && isAtBottom(this.baseOf(rec).center, rec.position)) {
        this.colony.finish(this.baseOf(rec), 'mine');
      }
      if (rec?.position && (task?.type === 'collect_wood' || task?.type === 'scout')) {
        this.reviewForest(this.baseOf(rec), this.toBlockPos(rec.position));
      }
      const chest = this.deliveredTo(task);
      if (chest) {
        const receiver = this.colony.nearestTo(chest);
        if (receiver) this.colony.countDelivery(receiver);
      }
      if (task?.type === 'haul' && rec) this.reviewLoad(rec, task.params.pickup);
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
      if (rec && task?.type === 'haul' && error === NOTHING_TO_CARRY) {
        this.reviewLoad(rec, task.params.pickup);
        return; // goes back to gathering
      }
      if ([WALL_UNFINISHED, MOAT_UNFINISHED, ROOF_UNFINISHED].includes(error)) return; // it did its part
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
      if (rec && error === MINE_ENDED && task?.type === 'dig_mine') {
        const ended = this.endedLanes.get(rec.base!) ?? new Set<number>();
        this.endedLanes.set(rec.base!, ended.add(task.params.lane));
        return; // the rest of the mine is fine
      }
      if (rec && error === WATER_LOST) this.colony.lose(this.baseOf(rec), 'water');
      if (rec && error === 'The furnace is gone') {
        for (const part of ['furnace', 'furnaces']) this.colony.lose(this.baseOf(rec), part);
      }
      if (rec) rec.failCount++;
      if (rec) this.reportSetback(rec);
      // From a treetop nothing can be reached, and that says nothing about the chest
      if (!this.progress.isStuck(botId)) this.reviewChest(error);
      this.reviewFounding(botId);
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

    adapter.on('chest_seen', (position: SerializedVec3, items: ItemSummary[], usedSlots: number) => {
      this.stock.see(position, items, usedSlots);
      this.retryChestAt.delete(this.positionKey(position));
      if (usedSlots < CHEST_SLOTS) this.fullChests.delete(this.positionKey(position));
    });

    adapter.on('site_found', (botId: string, center: SerializedVec3) => {
      const rec = this.state.bots.get(botId);
      if (!rec) return;
      const base = this.baseOf(rec);
      this.colony.plan(base, center);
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
    reached: boolean;
    chests: SerializedVec3[];
    members: string[];
    /** Null for the main base, which does a bit of everything. */
    trade: Trade | null;
    deliveriesToGrow: number | null;
  }> {
    return this.colony.list().map(base => ({
      label: base.label,
      center: base.center,
      reached: base.reached,
      chests: this.chestsOf(base),
      members: this.membersOf(base).map(rec => rec.username),
      trade: base.trade ?? null,
      deliveriesToGrow: base === this.colony.main() ? this.deliveriesToGrow() : null,
    }));
  }

  // ── Tick loop ─────────────────────────────────────────────────────────────

  private tick(): void {
    if (!this.autonomousMode) return;

    const onlineBots = this.repository.findAll().filter(b => b.isOnline());
    if (onlineBots.length === 0) return;
    if (!this.housePopulation()) return;
    for (const base of this.colony.list()) this.assignBaseRoles(base);
    this.reviewWalls();
    this.reviewExpansion();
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
        if (current !== 'break_free' && this.progress.isStuck(bot.id)) this.adapter.cancelTask(bot.id);
        const joinedOrLeftHunt = !isNight(rec.timeOfDay) && (current === 'chase') !== !!this.manhunt.assignmentOf(bot.id);
        const isLateOutside = this.isDueHome(rec) && !!current && !ON_THE_WAY.has(current);
        if (lateForShelter || joinedOrLeftHunt || isLateOutside) this.adapter.cancelTask(bot.id);
        continue;
      }

      const task = this.selectTask(rec);
      rec.taskStatus = 'running';
      rec.lastTaskAt = Date.now();
      this.activeTasks.set(bot.id, task);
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

  /** Gives every bot a base to live in. Returns false while nobody has a position yet. */
  private housePopulation(): boolean {
    const records = Array.from(this.state.bots.values());
    const position = records.find(r => r.position)?.position;
    if (!position) return false;
    if (this.colony.list().length === 0 || records.every(r => !r.base)) {
      this.colony.settleFirst(this.toBlockPos(position), this.growth.firstBase);
    }
    for (const rec of records) {
      if (rec.base || !rec.position) continue;
      if (this.awaited && !this.colony.hasHome(rec.botId)) this.colony.moveTo(rec.botId, this.awaited);
      rec.base = this.colony.homeOf(rec.botId, rec.position).label;
    }
    return true;
  }

  private baseOf(rec: BotRecord): Base {
    return this.colony.homeOf(rec.botId, rec.position);
  }

  private membersOf(base: Base): BotRecord[] {
    return Array.from(this.state.bots.values()).filter(rec => rec.base === base.label);
  }

  private isInhabited(base: Base): boolean {
    return this.membersOf(base).length > 0;
  }

  /**
   * In the main base everybody does what it needs next. In an outpost they all
   * gather the same thing, except for the one that takes it to the main base.
   */
  private assignBaseRoles(base: Base): void {
    const members = this.membersOf(base);
    const staff = members.map(rec => rec.botId).join(',');
    if (this.staffing.get(base.label) === staff) return;
    this.staffing.set(base.label, staff);
    const roles = base.trade ? assignOutpostRoles(base.trade, members.length) : [];
    members.forEach((rec, i) => {
      rec.role = roles[i] ?? 'settler';
      console.log(`[Orchestrator] ${rec.username} → role: ${rec.role} (${base.label})`);
    });
  }

  /** Chests around a base. Each chest belongs to the base closest to it. */
  private chestsOf(base: Base): SerializedVec3[] {
    return this.storage.list()
      .map(({ pos }) => ({ x: pos.x, y: pos.y, z: pos.z }))
      .filter(pos => flatDistance(pos, base.center) <= HOME_RANGE && this.colony.nearestTo(pos) === base);
  }

  private isSettled(base: Base): boolean {
    return base.reached && this.chestsOf(base).length > 0;
  }

  private isAwayFrom(base: Base, rec: BotRecord): boolean {
    return !base.reached || (!!rec.position && flatDistance(rec.position, base.center) > HOME_RANGE);
  }

  /** Deliveries the main base still needs for one more bot, or null when the colony cannot grow. */
  private deliveriesToGrow(): number | null {
    const main = this.colony.main();
    if (!this.isSettled(main) || !this.hasPlenty(main) || this.repository.count() >= this.growth.limit) return null;
    return Math.max(0, DELIVERIES_PER_BOT - (main.deliveries ?? 0));
  }

  /** A base takes in or sends out people only after it is lit, with food and wood for their tools. */
  private hasPlenty(base: Base): boolean {
    return !!base.built?.includes('light')
      && this.stock.count(this.chestsOf(base), isLog) >= 3
      && this.stock.count(this.chestsOf(base), isEdible) >= this.membersOf(base).length;
  }

  /** What reaches the main base brings new bots, who start with nothing. No base has a maximum size. */
  private reviewGrowth(): void {
    if (this.awaited || this.deliveriesToGrow() !== 0) return; // one at a time
    const hour = Array.from(this.state.bots.values()).find(rec => rec.connected)?.timeOfDay ?? 0;
    if (hour > LAST_BIRTH) return;

    const main = this.colony.main();
    // The main base grows twice as much as each outpost
    const crowding = (base: Base) => this.membersOf(base).length / (base === main ? 2 : 1);
    const base = this.colony.list()
      .filter(b => b === main || (this.isInhabited(b) && this.isSettled(b)))
      .sort((a, b) => crowding(a) - crowding(b))[0];
    this.colony.spendDeliveries(main);
    this.awaited = base;
    console.log(`[Orchestrator] Supplies for one more bot, who will live in ${base.label}`);
    this.growth.addBot()
      .catch((err: Error) => console.warn(`[Orchestrator] No new bot: ${err.message}`))
      // Leaves time for its first report, which is when it gets its home
      .finally(() => setTimeout(() => { this.awaited = null; }, 10_000));
  }

  // ── Nights behind the wall ────────────────────────────────────────────────

  private hasWall(base: Base): boolean { return !!base.built?.includes('gate'); }

  /** What it is doing keeps it behind the wall or in the mine. */
  private isSafeAtNight(rec: BotRecord): boolean {
    const task = this.activeTasks.get(rec.botId);
    if (!task || !this.hasWall(this.baseOf(rec))) return false;
    // Making tools at the table, and not out there cutting the wood for them
    if (task.type === 'gear') return !!rec.position && isInsideWall(this.baseOf(rec).center, rec.position);
    return INDOOR_TASKS.has(task.type) || (task.type === 'hunt' && !!task.params.chestPos);
  }

  /** Each morning somebody checks the wall and the moat, which a creeper may have opened or filled in. */
  private reviewWalls(): void {
    const hour = Array.from(this.state.bots.values()).find(rec => rec.connected)?.timeOfDay ?? 0;
    const isDark = isNight(hour);
    if (this.wasDark && !isDark) {
      for (const base of this.colony.list()) {
        if (!this.hasWall(base)) continue;
        // Not the moat: it is dug from where the wall is now, and looked after from outside with the traps
        for (const part of ['wall', 'roof', 'traps', 'harvest']) this.colony.lose(base, part);
      }
    }
    this.wasDark = isDark;
  }

  /** Work for the night at home, or null when the bot has to dig a shelter where it is. */
  private nightTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    if (!this.hasWall(base) || !rec.position) return null;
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
    if ((rec.timeOfDay ?? 0) < WATCH_FROM || !this.hasWall(base) || missingFromSet(rec.inventory).length > 0) return null;
    if (rec.health < WATCH_HEALTH || this.busyAt(rec, base, (_, task) => task.type === 'keep_watch').length > 0) return null;
    return { id, type: 'keep_watch', params: { site: this.siteOf(base) } };
  }

  /**
   * In the morning, a main base with people to spare sends a group to found
   * another outpost. Each one makes it wait to be bigger before the next.
   */
  private reviewExpansion(): void {
    this.packers.clear();
    const inhabited = this.colony.list().filter(base => this.isInhabited(base));
    if (inhabited.some(base => !this.isSettled(base))) return; // one at a time

    const main = this.colony.main();
    const outposts = inhabited.filter(base => base !== main).length;
    const members = this.membersOf(main).filter(rec => rec.connected);
    if (members.length < MIN_BASE_SIZE + PARTY_SIZE + outposts || !this.hasPlenty(main)) return;
    // The wall and the iron come before the next outpost, or there would be nobody left to dig for them
    const hasIron = members.some(rec => countWhere(rec.inventory, name => name === 'iron_pickaxe') > 0);
    if (!this.hasWall(main) || !hasIron) return;

    const ready = members.filter(rec => this.isReadyToLeave(rec, main));
    if (ready.length < PARTY_SIZE) return;

    const founder = ready.find(rec => countWhere(rec.inventory, name => name === 'chest') > 0);
    if (!founder) {
      this.packers.add(ready[0].botId);
      return;
    }
    const others = ready
      .filter(rec => rec !== founder)
      .sort((a, b) => countFood(b.inventory) - countFood(a.inventory))
      .slice(0, PARTY_SIZE - 1);
    this.sendParty(main, [founder, ...others]);
  }

  private isReadyToLeave(rec: BotRecord, base: Base): boolean {
    return rec.timeOfDay < LAST_DEPARTURE
      && !this.paused.has(rec.botId)
      && !this.isAwayFrom(base, rec)
      && rec.health >= TRAVEL_HEALTH
      && hasStoneGear(rec.inventory)
      && countFood(rec.inventory) >= MIN_FOOD;
  }

  private sendParty(from: Base, party: BotRecord[]): void {
    // An outpost that lost its people is taken back before founding another
    const vacant = this.colony.list().find(b => b !== from && this.isSettled(b) && !this.isInhabited(b));
    const base = vacant ?? this.colony.found(from, party.map(rec => rec.botId));
    if (vacant) for (const rec of party) this.colony.moveTo(rec.botId, vacant);
    const { x, z } = base.center;
    const purpose = vacant ? 'take back' : 'found';
    console.log(`[Orchestrator] ${party.map(rec => rec.username).join(', ')} leave ${from.label} to ${purpose} ${base.label} near (${x}, ${z})`);
    for (const rec of party) {
      rec.base = base.label;
      rec.failCount = 0;
      if (rec.taskStatus === 'running') this.adapter.cancelTask(rec.botId); // they leave together
    }
  }

  /** The first one to arrive decides the exact spot of the base. */
  private reviewArrival(botId: string): void {
    const rec = this.state.bots.get(botId);
    if (this.activeTasks.get(botId)?.type !== 'travel' || !rec?.position) return;
    const base = this.baseOf(rec);
    if (base.reached) return;
    this.colony.arrive(base, this.toBlockPos(rec.position));
    console.log(`[Orchestrator] ${rec.username} reached ${base.label} at (${base.center.x}, ${base.center.y}, ${base.center.z})`);
  }

  private reviewFounding(botId: string): void {
    const rec = this.state.bots.get(botId);
    const task = this.activeTasks.get(botId)?.type;
    if (!rec || (task !== 'travel' && task !== 'survey')) return;
    const base = this.baseOf(rec);
    if (base === this.colony.list()[0] || this.isSettled(base)) return;
    if (this.colony.reportFailure(base)) {
      console.log(`[Orchestrator] ${base.label} moves on to (${base.center.x}, ${base.center.z})`);
    }
  }

  /** Whoever leaves only at dusk is caught half way, with no place to hide. */
  private isDueHome(rec: BotRecord): boolean {
    const base = this.baseOf(rec);
    if (!base.reached || !base.isPlanned || !rec.position || this.woodless.has(base.label)) return false;
    if (rec.position.y < base.center.y - DEEP) return false; // down in the mine it is always dark
    const distance = flatDistance(rec.position, base.center);
    return distance > HOME_BEFORE_DARK && isTimeToReturn(rec.timeOfDay, distance);
  }

  // ── Links between the main base and the outposts ──────────────────────────

  /**
   * The hauler of an outpost takes what was gathered there to the main base,
   * and comes back with food for the ones who stayed. Returns null when there
   * is no trip to make.
   */
  private haulTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    const main = this.colony.main();
    if (rec.role !== 'hauler' || base === main || !base.reached || !rec.position) return null;
    const homeChest = this.resolveChest(rec, base);
    const mainChest = this.resolveChest(rec, main);
    if (!homeChest || !mainChest) return null;

    const isCloserToMain = flatDistance(rec.position, main.center) < flatDistance(rec.position, base.center);
    if (this.isAwayFrom(base, rec) && isCloserToMain) {
      if (countWhere(surplusOf(rec.inventory), name => !isEdible(name)) >= DEPOSIT_THRESHOLD) {
        return { id, type: 'deposit', params: { chestPos: mainChest } }; // the night caught it on the way
      }
      if (base.trade === 'food') return null;
      return { id, type: 'haul', params: { pickup: mainChest, dropoff: homeChest, cargo: 'food', required: false } };
    }

    const hasLoad = (base.deliveries ?? 0) >= DELIVERIES_PER_LOAD;
    if (!hasLoad || rec.timeOfDay > LAST_HAUL || this.isAwayFrom(base, rec)) return null;
    const cargo = base.trade === 'food' ? 'food' : 'materials';
    return { id, type: 'haul', params: { pickup: homeChest, dropoff: mainChest, cargo, required: true } };
  }

  /** The load of an outpost left, or there was none after all. */
  private reviewLoad(rec: BotRecord, pickup: SerializedVec3): void {
    const base = this.baseOf(rec);
    if (this.colony.nearestTo(pickup) === base) this.colony.spendDeliveries(base);
  }

  /** The chest a finished task put things in, if any. */
  private deliveredTo(task: TaskDescriptor | undefined): SerializedVec3 | null {
    if (task?.type === 'deposit') return task.params.chestPos;
    // Food brought from the main base is not something the outpost gathered
    if (task?.type === 'haul' && task.params.required) return task.params.dropoff;
    return null;
  }

  /** Another base to eat at when there is nothing at home: one that hunts for all, or the main one. */
  private larderElsewhere(rec: BotRecord, base: Base): SerializedVec3 | undefined {
    const position = rec.position;
    if (!position) return undefined;
    const main = this.colony.main();
    const suppliers = this.colony.list()
      .filter(b => b !== base && (b === main || b.trade === 'food') && this.isSettled(b));
    const nearest = this.colony.nearestTo(position, suppliers);
    return (nearest && this.resolveChest(rec, nearest)) ?? undefined;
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

  /** The second time the same work goes wrong, the plan changes: another place for the base, or something else for a while. */
  private reportSetback(rec: BotRecord): void {
    const goal = this.goalOf.get(rec.botId);
    if (!goal) return;
    const base = this.baseOf(rec);
    if (!this.setbacks.report(base.label, goal)) return;
    if (goal === 'level' && !base.isChosen && this.chestsOf(base).length === 0) {
      console.warn(`[Orchestrator] ${base.label} does not work at (${base.center.x}, ${base.center.y}, ${base.center.z}): looking for another place`);
      this.setbacks.clear(base.label, goal);
      this.colony.replan(base);
      return;
    }
    console.warn(`[Orchestrator] ${goal} is not working out in ${base.label}: leaving it for a while`);
  }

  /** Marks what a finished task added to the base. */
  private reviewBuilding(base: Base, task: TaskDescriptor): void {
    if (task.type === 'level_yard') this.colony.finish(base, 'yard');
    if (task.type === 'dig_moat') this.colony.finish(base, 'moat');
    if (task.type === 'raise_wall') this.colony.finish(base, 'wall');
    if (task.type === 'raise_roof') this.colony.finish(base, 'roof');
    if (task.type === 'fit_moat') this.colony.finish(base, 'traps');
    if (task.type === 'flood_moat') this.colony.finish(base, 'water');
    if (task.type === 'harvest_moat') this.colony.finish(base, 'harvest');
    if (task.type !== 'place') return;
    if (task.params.itemName.endsWith('_fence_gate')) this.colony.finish(base, 'gate');
    const isMore = task.params.itemName === 'furnace' && task.params.spots.length > 1;
    const part = isMore ? 'furnaces' : PARTS[task.params.itemName];
    if (part) this.colony.finish(base, part);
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
    return countFood(surplus) >= FOOD_TO_SHARE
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
    let base = this.baseOf(rec);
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
    if (!base.isPlanned && base === this.colony.main() && rec.failCount < MAX_FAILS) {
      const wood = this.gatheringTask('wood', rec, id, base);
      if (wood) return wood;
    }
    if (rec.failCount >= MAX_FAILS) {
      // Whatever it is trying does not work here: go somewhere else and try again
      rec.failCount = 0;
      const away = this.isAwayFrom(base, rec);
      if (away && base.reached) {
        // It cannot get back, so it moves in with whoever is closer
        base = this.colony.joinNearest(rec.botId, rec.position);
        rec.base = base.label;
      }
      const around = away && rec.position ? this.toBlockPos(rec.position) : home;
      return { id, type: 'wander', params: { home: around, radius: 48 } };
    }
    const gear = this.gearTask(rec, id, base);
    if (gear) return gear;
    const recovery = this.recoverTask(rec, id);
    if (recovery) return recovery;
    const trip = countFood(rec.inventory) >= MIN_FOOD || this.isAwayFrom(base, rec) ? this.haulTask(rec, id, base) : null;
    if (trip) return trip;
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
      const [stored] = this.stock.find(this.reachableChestsOf(base), isEdible, FOOD_RESERVE);
      const larder = stored?.chestPos ?? (rec.failCount > 1 ? this.larderElsewhere(rec, base) : undefined);
      return this.huntTask(id, base, larder);
    }
    if (this.packers.has(rec.botId)) return { id, type: 'pack_chest', params: { supplies: this.spare(base, isLog, 3) } };
    if (chestPos && this.hasMuchToDeposit(rec)) return { id, type: 'deposit', params: { chestPos } };

    return this.colonyWork(rec, id, base);
  }

  /**
   * The tools a bot is missing, as soon as the base has what they take. A wooden
   * pickaxe is enough to start on the base; the rest waits for the first stone out
   * of its mine. At night only with everything in the chest, as nobody goes out for it.
   */
  private gearTask(rec: BotRecord, id: string, base: Base, indoorsOnly = false): TaskDescriptor | null {
    if (!this.isSettled(base) || hasStoneGear(rec.inventory)) return null;
    const isStone = (name: string) => name === 'cobblestone';
    const stoneShort = Math.max(0, STONE_FOR_TOOLS - countWhere(rec.inventory, isStone));
    const hasPickaxe = countWhere(rec.inventory, name => name.endsWith('_pickaxe')) > 0;
    const storedStone = this.spare(base, isStone, stoneShort);
    const canUpgrade = storedStone.reduce((sum, { count }) => sum + count, 0) === stoneShort;
    // Tools are made at the table of the base, from the wood in its chest. Until then there is
    // work for bare hands: the yard, the table, the chest and the wood itself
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
    if (chosenFor === 'first' && this.colony.main()) {
      for (const rec of this.state.bots.values()) if (rec.taskStatus === 'running') this.adapter.cancelTask(rec.botId);
    }
    return chosenFor;
  }

  private siteOf(base: Base): SerializedSite {
    return { center: base.center };
  }

  /** The mine has room for one bot on each side of the staircase, and one in each gallery once it gets to the bottom. */
  private mineTask(rec: BotRecord, id: string, base: Base, count: number): TaskDescriptor | null {
    const taken = this.busyAt(rec, base, (_, task) => task.type === 'dig_mine')
      .map(other => (this.activeTasks.get(other.botId) as Extract<TaskDescriptor, { type: 'dig_mine' }>).params.lane);
    const lanes = MINE_LANES + (base.built?.includes('mine') ? GALLERIES : 0);
    for (let lane = 0; lane < lanes; lane++) {
      if (taken.includes(lane) || this.endedLanes.get(base.label)?.has(lane)) continue;
      return { id, type: 'dig_mine', params: { site: this.siteOf(base), lane, count, supplies: [...this.plugSupplies(rec, base), ...this.torchSupplies(rec, base)] } };
    }
    return null;
  }

  /** Something to close caves and water off with, for whoever goes down without any. */
  private plugSupplies(rec: BotRecord, base: Base): Supply[] {
    const isAtHome = !!rec.position && isInsideWall(base.center, rec.position);
    const carried = countWhere(rec.inventory, name => name === 'dirt' || name === 'cobblestone');
    return isAtHome && carried < PLUGS ? this.spare(base, name => name === 'dirt' || name === 'cobblestone', PLUGS) : [];
  }

  /** Torches for the way down, or what they are made of. Nobody comes back from the bottom just for it. */
  private torchSupplies(rec: BotRecord, base: Base): Supply[] {
    const isAtHome = !!rec.position && isInsideWall(base.center, rec.position) && Math.abs(rec.position.y - base.center.y) < 3;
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

    return this.nextGoalTask(rec, id, base) ?? this.tradeTask(rec, id, base) ?? patrol;
  }

  /** The most urgent thing the base needs that this bot can start now. */
  private nextGoalTask(rec: BotRecord, id: string, base: Base, indoorsOnly = false): TaskDescriptor | null {
    const chests = this.reachableChestsOf(base);
    const members = this.membersOf(base);
    const hasPickaxe = (m: BotRecord) => countWhere(m.inventory, name => name === 'iron_pickaxe') > 0;
    const goals = goalsOf({
      members: members.length,
      ironPickaxes: members.filter(hasPickaxe).length,
      ingotsToOutfit: members.reduce((sum, m) => sum + ingotsFor(missingFromSet(m.inventory)), 0),
      bringsChest: !!base.trade,
      chests: this.chestsOf(base).length,
      freeSlots: this.stock.freeSlots(chests),
      built: new Set(base.built),
      stored: matches => this.stock.count(chests, matches),
    }).filter(({ key }) => !base.trade || key === 'level' || key === 'chest');

    // Whoever knows the way down the mine goes on with it for as long as the base needs stone,
    // but not before using what is already in the chest
    const isResumed = (key: GoalKey) => key === 'stone' && this.lastGoalOf.get(rec.botId) === key;
    const turnOf = (key: GoalKey) => (QUICK_JOBS.has(key) ? 0 : isResumed(key) ? 1 : 2);
    goals.sort((a, b) => turnOf(a.key) - turnOf(b.key));

    const canDigStone = countWhere(rec.inventory, name => name.endsWith('_pickaxe')) > 0;
    for (const { key, workers } of goals) {
      if (this.setbacks.isResting(base.label, key) || (NEED_PICKAXE.has(key) && !canDigStone)) continue;
      const others = this.busyAt(rec, base, other => this.goalOf.get(other.botId) === key).length;
      if (others >= workers) continue;
      if (key === 'pickaxe' && hasPickaxe(rec)) continue;
      // With no stone to be had, a moat dug by hand is still better than none
      const isGearComing = !this.setbacks.isResting(base.label, 'stone');
      if (NEED_GEAR.has(key) && !hasStoneGear(rec.inventory) && (key === 'food' || isGearComing)) continue;
      if (key === 'food' && (rec.health < HUNT_HEALTH || rec.timeOfDay > LAST_HUNT)) continue;
      if (key === 'outfit' && !this.isNextToOutfit(rec, members)) continue;
      const task = this.gatheringTask(key, rec, id, base) ?? taskForGoal(key, {
        id, label: base.label, site: this.siteOf(base), chests, chestPos: this.resolveChest(rec, base),
        stock: this.stock, helpers: others, freeFurnaces: this.freeFurnaces(base), missingPieces: missingFromSet(rec.inventory),
      });
      if (!task || (indoorsOnly && !INDOOR_TASKS.has(task.type))) continue;
      this.goalOf.set(rec.botId, key);
      this.lastGoalOf.set(rec.botId, key);
      return task;
    }
    return null;
  }

  /** Two at the same furnace would take out what the other one put in. */
  private freeFurnaces(base: Base): SerializedVec3[] {
    const standing = base.built?.includes('furnaces') ? undefined : base.built?.includes('furnace') ? 1 : 0;
    const used = this.membersOf(base).flatMap(({ botId, taskStatus }) => {
      const task = this.activeTasks.get(botId);
      return taskStatus === 'running' && task?.type === 'smelt' ? task.params.loads.map(load => load.furnace) : [];
    });
    return furnaceSpots(new Vec3(base.center.x, base.center.y, base.center.z)).slice(0, standing)
      .filter(spot => !used.some(({ x, y, z }) => spot.equals(new Vec3(x, y, z))))
      .map(spot => this.toBlockPos(spot));
  }

  /** The iron goes to a few until they have it all: one helmet each would leave nobody ready to fight. */
  private isNextToOutfit(rec: BotRecord, members: BotRecord[]): boolean {
    const missing = (m: BotRecord) => ingotsFor(missingFromSet(m.inventory));
    if (missing(rec) === 0) return false;
    const inLine = [...members].sort((a, b) => missing(a) - missing(b));
    return inLine.indexOf(rec) < ARMED_FIRST || inLine.slice(0, ARMED_FIRST).every(m => missing(m) === 0);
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
      return { id, type: 'collect_wood', params: { count: isFar ? FAR_WOOD : base.built?.includes('furnace') ? WOOD_TRIP : FIRST_WOOD_TRIP, forest: start } };
    }
    if (key === 'ore') return this.mineTask(rec, id, base, ORE_TRIP);
    // On a long trip the chest stays empty, and the others go on waiting for their tools
    const isEverybodyGeared = this.membersOf(base).every(member => hasStoneGear(member.inventory));
    const stoneTrip = base.built?.includes('furnace') && isEverybodyGeared ? STONE_TRIP : FIRST_STONE_TRIP;
    return key === 'stone' ? this.mineTask(rec, id, base, stoneTrip) : null;
  }

  private tradeTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    if (!base.trade || (base.trade === 'food' && rec.timeOfDay > LAST_HUNT)) return null;
    return this.gatheringTask(base.trade, rec, id, base);
  }
}
