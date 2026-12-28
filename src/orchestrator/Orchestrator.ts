import { IBotRepository } from '../domain/repositories/IBotRepository';
import { WorkerCommandAdapter } from '../worker/WorkerCommandAdapter';
import { StorageCache } from '../infrastructure/storage/StorageCache';
import { GlobalState, BotRecord, createGlobalState, applySnapshot } from './GlobalState';
import { GoalKey, goalsOf } from './goals';
import { taskForGoal } from './goalTasks';
import { CHEST_SLOTS, Stock } from './Stock';
import { MINE_LANES, MINE_SIDES } from '../domain/value-objects/BasePlan';
import {
  Base, Colony, DELIVERIES_PER_BOT, DELIVERIES_PER_LOAD, flatDistance, HOME_RANGE, MIN_BASE_SIZE, PARTY_SIZE, Trade,
} from './Colony';
import { Manhunt } from './Manhunt';
import { TerrainMap } from './TerrainMap';
import { assignOutpostRoles } from './RoleSystem';
import { SwarmIntel } from '../application/SwarmIntel';
import { Vec3 } from 'vec3';
import { countFood, countWhere, FOOD_RESERVE, hasStoneGear, isEdible, isLog, surplusOf } from '../domain/value-objects/CarryPolicy';
import { isNight } from '../domain/value-objects/DayCycle';
import { MINE_BLOCKED, NOTHING_TO_CARRY } from '../ipc/messages';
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
const RECOVER_DEPTH = 20; // the bottom of a cave takes longer to reach than the items last
const VALUABLES = new Set(['raw_iron', 'iron_ingot', 'coal']);
/** What each placed item means for the base. */
const PARTS: Record<string, string> = { crafting_table: 'table', furnace: 'furnace', torch: 'light' };

/** How the colony gets new bots, and how many it may have. */
export interface Growth {
  limit: number;
  addBot(): Promise<void>;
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

  readonly terrain = new TerrainMap();
  private readonly colony = new Colony();
  private readonly intel = new SwarmIntel();
  private readonly manhunt = new Manhunt(this.state.threats, this.intel);

  /** Where somebody of each base last hunted with success. */
  private readonly huntingGrounds = new Map<string, SerializedVec3>();
  private readonly forests = new Map<string, SerializedVec3>();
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
  private readonly stock = new Stock();
  private readonly fullChests = new Set<string>();
  /** How many times in a row the mine of each base had to turn. */
  private readonly blockedSides = new Map<string, number>();
  /** When to try again a chest somebody could not get to. It still belongs to the base. */
  private readonly retryChestAt = new Map<string, number>();
  /** Where bots died and left what they carried. */
  private lostItems: Array<{ at: SerializedVec3; since: number }> = [];

  constructor(
    private readonly adapter: WorkerCommandAdapter,
    private readonly repository: IBotRepository,
    private readonly storage: StorageCache,
    private readonly growth: Growth,
    /** If false the Orchestrator only tracks state but never assigns tasks. */
    private autonomousMode = true,
  ) {
    adapter.on('state_update', (botId: string, snap: BotSnapshot) => {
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
      this.reviewHunt(botId, true);
      this.reviewArrival(botId);
      const task = this.activeTasks.get(botId);
      if (rec && task) this.reviewBuilding(this.baseOf(rec), task);
      if (rec?.position && task?.type === 'collect_wood') {
        this.forests.set(this.baseOf(rec).label, this.toBlockPos(rec.position));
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
      if (rec && error === MINE_BLOCKED) {
        this.colony.turnMine(this.baseOf(rec));
        this.blockedSides.set(rec.base!, (this.blockedSides.get(rec.base!) ?? 0) + 1);
        console.log(`[Orchestrator] the mine of ${rec.base} goes another way`);
      }
      if (rec && error === 'The furnace is gone') this.colony.lose(this.baseOf(rec), 'furnace');
      if (rec) rec.failCount++;
      this.reviewChest(error);
      this.reviewFounding(botId);
      if (error === 'No animals nearby') this.reviewHunt(botId, false);
      if (rec && error === 'No wood nearby') this.forests.delete(this.baseOf(rec).label);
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
      if (rec) this.colony.plan(this.baseOf(rec), center);
    });

    adapter.on('died', (botId: string, at: SerializedVec3) => {
      console.log(`[Orchestrator] ${botId} died at (${at.x}, ${at.y}, ${at.z})`);
      this.lostItems.push({ at, since: Date.now() });
    });

    adapter.on('terrain_seen', (cells: TerrainCell[]) => this.terrain.add(cells));

    // When a bot disconnects, mark it idle and pause autonomous assignment
    // until it comes back online. This stops the Orchestrator from queueing
    // tasks into a dead Worker thread.
    adapter.on('disconnected', (botId: string, reason: string) => {
      console.warn(`[Orchestrator] ${botId} disconnected (${reason}) — suspending assignment`);
      const rec = this.state.bots.get(botId);
      if (rec) { rec.taskStatus = 'idle'; rec.failCount = 0; }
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
      const lateForShelter = isNight(rec.timeOfDay) && current !== 'shelter';
      if (this.paused.has(bot.id)) {
        // An order like digging can go on in the morning; one that lasts until `stop` cannot wait
        const isHeld = this.paused.get(bot.id) === null;
        if (lateForShelter && !isHeld && rec.taskStatus === 'running') this.adapter.cancelTask(bot.id);
        continue;
      }
      if (rec.taskStatus === 'running') {
        const joinedOrLeftHunt = !isNight(rec.timeOfDay) && (current === 'chase') !== !!this.manhunt.assignmentOf(bot.id);
        if (lateForShelter || joinedOrLeftHunt) this.adapter.cancelTask(bot.id);
        continue;
      }

      const task = this.selectTask(rec);
      rec.taskStatus = 'running';
      rec.lastTaskAt = Date.now();
      this.activeTasks.set(bot.id, task);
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
      this.colony.settleFirst(this.toBlockPos(position));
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
    // Iron comes before the next outpost, or there would be nobody left to dig for it
    if (!members.some(rec => countWhere(rec.inventory, name => name === 'iron_pickaxe') > 0)) return;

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
    return this.reachableChestsOf(base)
      .filter(pos => !this.fullChests.has(this.positionKey(pos)))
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

  /** Marks what a finished task added to the base. */
  private reviewBuilding(base: Base, task: TaskDescriptor): void {
    if (task.type === 'dig_mine') this.blockedSides.delete(base.label);
    if (task.type === 'level_yard') this.colony.finish(base, 'yard');
    if (task.type !== 'place') return;
    const part = PARTS[task.params.itemName];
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
    const index = this.lostItems.findIndex(({ at }) => rec.position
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

    if (isNight(rec.timeOfDay)) return { id, type: 'shelter', params: {} };
    const hunt = this.manhunt.assignmentOf(rec.botId);
    if (hunt) return { id, type: 'chase', params: hunt };
    // The place comes first, so nobody digs where the base will be
    const isSurveyed = base.isPlanned || this.busyAt(rec, base, (_, task) => task.type === 'survey').length > 0;
    if (!isSurveyed && !this.isAwayFrom(base, rec) && rec.failCount < MAX_FAILS) {
      return { id, type: 'survey', params: { near: home } };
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
    if (!hasStoneGear(rec.inventory)) {
      return { id, type: 'gear', params: { supplies: [...this.spare(base, isLog, 3), ...this.spare(base, n => n === 'cobblestone', 8)] } };
    }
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

  /** What the base has for a bot's own things. What is missing it gathers by itself. */
  private spare(base: Base, matches: (name: string) => boolean, count: number): Supply[] {
    return this.stock.find(this.reachableChestsOf(base), matches, count);
  }

  /** Whoever finds animals hunts for the others too; the extra goes to the chest. */
  private huntTask(id: string, base: Base, larder?: SerializedVec3): TaskDescriptor {
    const grounds = this.huntingGrounds.get(base.label) ?? base.center;
    return {
      id,
      type: 'hunt',
      params: { count: FOOD_RESERVE + FOOD_TO_SHARE, grounds, chestPos: larder },
    };
  }

  /** Keeps track of where the animals are, so everybody goes there. */
  private reviewHunt(botId: string, succeeded: boolean): void {
    const rec = this.state.bots.get(botId);
    if (this.activeTasks.get(botId)?.type !== 'hunt' || !rec?.position || !rec.base) return;
    if (succeeded) this.huntingGrounds.set(rec.base, this.toBlockPos(rec.position));
    else this.huntingGrounds.delete(rec.base);
  }

  private siteOf(base: Base): SerializedSite {
    return { center: base.center, mineSide: base.mineSide ?? 0 };
  }

  /** The mine has room for one bot on each side of the staircase. */
  private mineTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    // Water on every side: takes the stone from somewhere else
    if ((this.blockedSides.get(base.label) ?? 0) >= MINE_SIDES) return { id, type: 'mine', params: { blockName: 'stone', count: 16 } };
    const taken = this.busyAt(rec, base, (_, task) => task.type === 'dig_mine')
      .map(other => (this.activeTasks.get(other.botId) as Extract<TaskDescriptor, { type: 'dig_mine' }>).params.lane);
    for (let lane = 0; lane < MINE_LANES; lane++) {
      if (!taken.includes(lane)) return { id, type: 'dig_mine', params: { site: this.siteOf(base), lane, count: 32 } };
    }
    return null;
  }

  private colonyWork(rec: BotRecord, id: string, base: Base): TaskDescriptor {
    // Self-defense is always on, so walking around the base keeps it clear of mobs
    const patrol: TaskDescriptor = { id, type: 'wander', params: { home: base.center, radius: 16 } };
    if (!base.isPlanned) return patrol;

    const unseen = this.reachableChestsOf(base).find(chest => !this.stock.hasSeen(chest)
      && this.busyAt(rec, base, (_, task) => task.type === 'inspect' && task.params.chestPos === chest).length === 0);
    if (unseen) return { id, type: 'inspect', params: { chestPos: unseen } };

    return this.nextGoalTask(rec, id, base) ?? this.tradeTask(rec, id, base) ?? patrol;
  }

  /** The most urgent thing the base needs that this bot can start now. */
  private nextGoalTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    const chests = this.reachableChestsOf(base);
    const members = this.membersOf(base);
    const owners = (tool: string) => members.filter(m => countWhere(m.inventory, name => name === tool) > 0).length;
    const goals = goalsOf({
      members: members.length,
      ironPickaxes: owners('iron_pickaxe'),
      ironSwords: owners('iron_sword'),
      chests: this.chestsOf(base).length,
      freeSlots: this.stock.freeSlots(chests),
      built: new Set(base.built),
      stored: matches => this.stock.count(chests, matches),
    }).filter(({ key }) => !base.trade || key === 'level' || key === 'chest');

    for (const { key, workers } of goals) {
      const others = this.busyAt(rec, base, other => this.goalOf.get(other.botId) === key).length;
      if (others >= workers) continue;
      if ((key === 'pickaxe' || key === 'sword') && countWhere(rec.inventory, name => name === `iron_${key}`) > 0) continue;
      const task = this.gatheringTask(key, rec, id, base) ?? taskForGoal(key, {
        id, label: base.label, site: this.siteOf(base), chests, chestPos: this.resolveChest(rec, base),
        stock: this.stock, isHelping: others > 0,
      });
      if (!task) continue;
      this.goalOf.set(rec.botId, key);
      return task;
    }
    return null;
  }

  private gatheringTask(key: GoalKey, rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    if (key === 'food') return this.huntTask(id, base);
    if (key === 'wood') return { id, type: 'collect_wood', params: { count: 16, forest: this.forests.get(base.label) } };
    return key === 'stone' || key === 'ore' ? this.mineTask(rec, id, base) : null;
  }

  private tradeTask(rec: BotRecord, id: string, base: Base): TaskDescriptor | null {
    return base.trade ? this.gatheringTask(base.trade, rec, id, base) : null;
  }
}
