import { IBotRepository } from '../domain/repositories/IBotRepository';
import { WorkerCommandAdapter } from '../worker/WorkerCommandAdapter';
import { StorageCache } from '../infrastructure/storage/StorageCache';
import {
  GlobalState, BotRecord, ColonyPhase,
  createGlobalState, applySnapshot,
} from './GlobalState';
import {
  Base, Colony, DELIVERIES_PER_BOT, DELIVERIES_PER_LOAD, flatDistance, HOME_RANGE, MIN_BASE_SIZE, PARTY_SIZE, Trade,
} from './Colony';
import { Manhunt } from './Manhunt';
import { TerrainMap } from './TerrainMap';
import { assignOutpostRoles, assignRoles, mineTargetForPhase } from './RoleSystem';
import { SwarmIntel } from '../application/SwarmIntel';
import { Vec3 } from 'vec3';
import { countFood, countWhere, FOOD_RESERVE, hasStoneGear, isEdible, surplusOf } from '../domain/value-objects/CarryPolicy';
import { isNight } from '../domain/value-objects/DayCycle';
import { NOTHING_TO_CARRY } from '../ipc/messages';
import type { BotSnapshot, SerializedVec3, TaskDescriptor, TerrainCell } from '../ipc/messages';

const TICK_MS    = 2_000;  // how often the Orchestrator wakes up
const MAX_FAILS  = 3;      // look for resources elsewhere after N consecutive failures
const MIN_FOOD   = 3;
const DEPOSIT_THRESHOLD = 12;
const FOOD_TO_SHARE = 5;
const LAST_DEPARTURE = 6_000; // noon: leaving later would mean arriving at night
const LAST_BIRTH = 9_000;     // a new bot needs daylight to make its tools
const LAST_HAUL = 9_000;      // there and back before dark
const ARRIVAL_RADIUS = 16;
const TRAVEL_HEALTH = 14;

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
  /** Who lived in each base when its roles were handed out. */
  private readonly staffing = new Map<string, string>();
  /** Bots making the chest their group will take to the next base. */
  private readonly packers = new Set<string>();
  /** The base a new bot is on its way to. */
  private awaited: Base | null = null;

  /** Last task given to each bot. */
  private readonly activeTasks = new Map<string, TaskDescriptor>();
  /** Chests that are full or that nobody manages to get to. */
  private readonly unusableChests = new Set<string>();
  private readonly chestMisses = new Map<string, number>();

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
      const chest = this.deliveredTo(task);
      if (chest) {
        this.chestMisses.delete(this.positionKey(chest));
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
      if (rec) rec.failCount++;
      this.reviewChest(botId, error);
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

  setPhase(phase: ColonyPhase): void {
    this.state.phase = phase;
    console.log(`[Orchestrator] Colony phase → ${phase}`);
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
   * The main base has a mix of roles. In an outpost everybody gathers the same
   * thing, except for the one that takes it to the main base.
   */
  private assignBaseRoles(base: Base): void {
    const members = this.membersOf(base);
    const staff = members.map(rec => rec.botId).join(',');
    if (this.staffing.get(base.label) === staff) return;
    this.staffing.set(base.label, staff);
    const roles = base.trade ? assignOutpostRoles(base.trade, members.length) : assignRoles(members.length);
    members.forEach((rec, i) => {
      rec.role = roles[i] ?? 'miner';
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
    if (!this.isSettled(main) || this.repository.count() >= this.growth.limit) return null;
    return Math.max(0, DELIVERIES_PER_BOT - (main.deliveries ?? 0));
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
    if (members.length < MIN_BASE_SIZE + PARTY_SIZE + outposts) return;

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
    if (!rec || (task !== 'travel' && task !== 'build_storage')) return;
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
    return this.chestsOf(base)
      .filter(pos => !this.unusableChests.has(this.positionKey(pos)))
      .sort((a, b) => flatDistance(a, from) - flatDistance(b, from))[0] ?? null;
  }

  /** Learns from failed deliveries which chests are full and which no longer exist. */
  private reviewChest(botId: string, error: string): void {
    const task = this.activeTasks.get(botId);
    let chests: SerializedVec3[] = [];
    if (task?.type === 'deposit') chests = [task.params.chestPos];
    if (task?.type === 'haul') chests = [task.params.pickup, task.params.dropoff];
    // The error says which one
    const chestPos = chests.find(chest => error.includes(`(${this.positionKey(chest)})`));
    if (!chestPos) return;
    const key = this.positionKey(chestPos);
    if (error.includes('not a chest')) this.storage.removeAt(chestPos);
    if (error.includes('chest full')) this.unusableChests.add(key);
    if (error.includes('could not reach')) {
      const misses = (this.chestMisses.get(key) ?? 0) + 1;
      this.chestMisses.set(key, misses);
      if (misses >= MAX_FAILS) this.unusableChests.add(key);
    }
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
    return countFood(surplus) >= FOOD_TO_SHARE || countWhere(surplus, () => true) >= DEPOSIT_THRESHOLD;
  }

  private positionKey(pos: SerializedVec3): string {
    return `${pos.x},${pos.y},${pos.z}`;
  }

  private isDesignatedStorageBuilder(rec: BotRecord): boolean {
    const base = this.baseOf(rec);
    const connected = this.membersOf(base).filter(r => r.connected);
    // Whoever brought a chest places it, even if the others got there first
    const carrier = connected.find(r => countWhere(r.inventory, name => name === 'chest') > 0);
    if (carrier) return carrier === rec;

    const present = connected.filter(r => !this.isAwayFrom(base, r));
    return (present.find(r => r.role === 'builder') ?? present[0]) === rec;
  }

  /**
   * Each bot looks after itself first (night, tools, food) and only then works
   * for the colony. That way nobody stands still waiting for somebody else.
   */
  private selectTask(rec: BotRecord): TaskDescriptor {
    const id = this.nextId();
    let base = this.baseOf(rec);
    const home = base.center;

    if (isNight(rec.timeOfDay)) return { id, type: 'shelter', params: {} };
    const hunt = this.manhunt.assignmentOf(rec.botId);
    if (hunt) return { id, type: 'chase', params: hunt };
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
    if (!hasStoneGear(rec.inventory)) return { id, type: 'gear', params: {} };
    const trip = countFood(rec.inventory) >= MIN_FOOD || this.isAwayFrom(base, rec) ? this.haulTask(rec, id, base) : null;
    if (trip) return trip;
    if (this.isAwayFrom(base, rec)) {
      return { id, type: 'travel', params: { destination: home, radius: ARRIVAL_RADIUS } };
    }

    const chestPos = this.resolveChest(rec);
    if (!chestPos && this.isDesignatedStorageBuilder(rec)) {
      return {
        id,
        type: 'build_storage',
        params: { storageLabel: base.label, centerX: home.x, centerY: home.y, centerZ: home.z, chestCount: 1 },
      };
    }
    if (countFood(rec.inventory) < MIN_FOOD) {
      // Bots that find no animals live off what the others brought home
      let larder: SerializedVec3 | undefined;
      if (rec.failCount === 1) larder = chestPos ?? undefined;
      if (rec.failCount > 1) larder = this.larderElsewhere(rec, base) ?? chestPos ?? undefined;
      return this.huntTask(id, base, larder);
    }
    if (this.packers.has(rec.botId)) return { id, type: 'pack_chest', params: {} };
    if (chestPos && this.hasMuchToDeposit(rec)) return { id, type: 'deposit', params: { chestPos } };

    return this.colonyWork(rec, id, base);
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

  /** Each member digs its own staircase, so they do not get in each other's way. */
  private mineTask(rec: BotRecord, id: string, base: Base): TaskDescriptor {
    return { id, type: 'dig_mine', params: { base: base.center, lane: this.membersOf(base).indexOf(rec), count: 24 } };
  }

  private colonyWork(rec: BotRecord, id: string, base: Base): TaskDescriptor {
    switch (rec.role) {
      case 'farmer':
        return this.huntTask(id, base);
      case 'soldier':
        // Self-defense is always on, so walking around the base keeps it clear of mobs
        return { id, type: 'wander', params: { home: base.center, radius: 16 } };
      case 'hauler':
        // Between trips it helps with the trade of its outpost
        if (base.trade === 'food') return this.huntTask(id, base);
        if (base.trade === 'wood') return { id, type: 'collect_wood', params: { count: 16 } };
        return this.mineTask(rec, id, base);
      case 'builder':
        return { id, type: 'collect_wood', params: { count: 16 } };
      default: {
        if (base.trade === 'stone') return this.mineTask(rec, id, base);
        if (this.state.phase !== 'bootstrap') {
          return { id, type: 'mine', params: { blockName: mineTargetForPhase(this.state.phase), count: 16 } };
        }
        return this.taskCounter % 2 === 0
          ? { id, type: 'collect_wood', params: { count: 16 } }
          : this.mineTask(rec, id, base);
      }
    }
  }
}
