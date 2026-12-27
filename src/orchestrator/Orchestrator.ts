import { IBotRepository } from '../domain/repositories/IBotRepository';
import { WorkerCommandAdapter } from '../worker/WorkerCommandAdapter';
import { StorageCache } from '../infrastructure/storage/StorageCache';
import { Vec3 } from 'vec3';
import {
  GlobalState, BotRecord, ColonyPhase,
  createGlobalState, applySnapshot,
} from './GlobalState';
import { assignRoles, mineTargetForPhase } from './RoleSystem';
import { countFood, countWhere, FOOD_RESERVE, hasStoneGear, surplusOf } from '../domain/value-objects/CarryPolicy';
import { isNight } from '../domain/value-objects/DayCycle';
import type { BotSnapshot, SerializedVec3, TaskDescriptor } from '../ipc/messages';

const TICK_MS    = 2_000;  // how often the Orchestrator wakes up
const MAX_FAILS  = 3;      // look for resources elsewhere after N consecutive failures
const MIN_FOOD   = 3;
const DEPOSIT_THRESHOLD = 12;
const FOOD_TO_SHARE = 5;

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
 * The bot re-enters autonomous mode after a configurable quiet period.
 */
export class Orchestrator {
  private readonly state: GlobalState = createGlobalState();
  private ticker: ReturnType<typeof setInterval> | null = null;
  private taskCounter = 0;

  /** Bots whose autonomous assignment is suspended (manual override active). */
  private readonly paused = new Map<string, ReturnType<typeof setTimeout>>();

  /** Where somebody last hunted with success. */
  private huntingGrounds: SerializedVec3 | null = null;

  /** Last task given to each bot. */
  private readonly activeTasks = new Map<string, TaskDescriptor>();
  /** Chests that are full or that nobody manages to get to. */
  private readonly unusableChests = new Set<string>();
  private readonly chestMisses = new Map<string, number>();

  constructor(
    private readonly adapter: WorkerCommandAdapter,
    private readonly repository: IBotRepository,
    private readonly storage: StorageCache,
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
          failCount:  0,
          lastTaskAt: 0,
        });
      }
    });

    adapter.on('task_complete', (botId: string, _taskId: string) => {
      const rec = this.state.bots.get(botId);
      if (rec) { rec.taskStatus = 'idle'; rec.failCount = 0; }
      this.reviewHunt(botId, true);
      const task = this.activeTasks.get(botId);
      if (task?.type === 'deposit') this.chestMisses.delete(this.positionKey(task.params.chestPos));
    });

    adapter.on('task_failed', (botId: string, _taskId: string, error: string) => {
      console.warn(`[Orchestrator] ${botId} failed: ${error}`);
      const rec = this.state.bots.get(botId);
      if (rec) { rec.taskStatus = 'idle'; rec.failCount++; }
      this.reviewChest(botId, error);
      if (error === 'No animals nearby') this.reviewHunt(botId, false);
    });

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

  addThreat(username: string): void { this.state.threats.add(username); }
  removeThreat(username: string): void { this.state.threats.delete(username); }

  getState(): Readonly<GlobalState> { return this.state; }

  // ── Tick loop ─────────────────────────────────────────────────────────────

  private tick(): void {
    if (!this.autonomousMode) return;

    const onlineBots = this.repository.findAll().filter(b => b.isOnline());
    if (onlineBots.length === 0) return;
    this.ensureBasePos();

    // Re-assign roles whenever needed
    const roles = assignRoles(onlineBots.length);
    onlineBots.forEach((bot, i) => {
      const rec = this.state.bots.get(bot.id);
      if (rec && rec.role === 'unassigned') {
        rec.role = roles[i] ?? 'miner';
        console.log(`[Orchestrator] ${bot.username} → role: ${rec.role}`);
      }
    });

    // Assign tasks to idle bots
    for (const bot of onlineBots) {
      const rec = this.state.bots.get(bot.id);
      if (!rec) continue;
      if (this.paused.has(bot.id)) continue;
      if (rec.taskStatus === 'running') {
        // Whatever a bot is doing at dusk, shelter comes first
        if (isNight(rec.timeOfDay) && this.activeTasks.get(bot.id)?.type !== 'shelter') {
          this.adapter.cancelTask(bot.id);
        }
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

  /**
   * Resolve the best chest position for a bot.
   * It is the nearest registered chest that still has room.
   */
  private resolveChest(rec: BotRecord): SerializedVec3 | null {
    const from = rec.position ? new Vec3(rec.position.x, rec.position.y, rec.position.z) : new Vec3(0, 64, 0);
    const available = this.storage.list()
      .map(entry => entry.pos)
      .filter(pos => !this.unusableChests.has(this.positionKey(pos)))
      .sort((a, b) => a.distanceTo(from) - b.distanceTo(from));
    const nearest = available[0];
    return nearest ? { x: nearest.x, y: nearest.y, z: nearest.z } : null;
  }

  /** Learns from failed deliveries which chests are full and which no longer exist. */
  private reviewChest(botId: string, error: string): void {
    const task = this.activeTasks.get(botId);
    if (task?.type !== 'deposit') return;
    const { chestPos } = task.params;
    const key = this.positionKey(chestPos);
    if (error.includes('not a chest')) this.storage.removeAt(chestPos);
    if (error.includes('chest full')) this.unusableChests.add(key);
    if (error.includes('could not reach')) {
      const misses = (this.chestMisses.get(key) ?? 0) + 1;
      this.chestMisses.set(key, misses);
      if (misses >= MAX_FAILS) this.unusableChests.add(key);
    }
  }

  private ensureBasePos(): void {
    if (this.state.basePos) return;
    const firstWithPos = Array.from(this.state.bots.values()).find(r => !!r.position)?.position;
    if (!firstWithPos) return;
    this.state.basePos = this.toBlockPos(firstWithPos);
    console.log(`[Orchestrator] basePos set to (${this.state.basePos.x}, ${this.state.basePos.y}, ${this.state.basePos.z})`);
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
    const connected = Array.from(this.state.bots.values()).filter(r => r.connected);
    if (connected.length === 0) return true;

    const builders = connected.filter(r => r.role === 'builder');
    const candidates = (builders.length > 0 ? builders : connected.filter(r => r.role === 'miner'))
      .sort((a, b) => a.botId.localeCompare(b.botId));

    return candidates[0]?.botId === rec.botId;
  }

  /**
   * Each bot looks after itself first (night, tools, food) and only then works
   * for the colony. That way nobody stands still waiting for somebody else.
   */
  private selectTask(rec: BotRecord): TaskDescriptor {
    const id = this.nextId();
    const home = this.state.basePos ?? this.toBlockPos(rec.position ?? { x: 0, y: 64, z: 0 });

    if (isNight(rec.timeOfDay)) return { id, type: 'shelter', params: {} };
    if (rec.failCount >= MAX_FAILS) {
      // Whatever it is trying does not work here: go somewhere else and try again
      rec.failCount = 0;
      return { id, type: 'wander', params: { home, radius: 48 } };
    }
    if (!hasStoneGear(rec.inventory)) return { id, type: 'gear', params: {} };

    const chestPos = this.resolveChest(rec);
    if (!chestPos && this.isDesignatedStorageBuilder(rec)) {
      return {
        id,
        type: 'build_storage',
        params: { storageLabel: 'base', centerX: home.x, centerY: home.y, centerZ: home.z, chestCount: 1 },
      };
    }
    if (countFood(rec.inventory) < MIN_FOOD) {
      // Bots that find no animals live off what the others brought home
      const larder = rec.failCount > 0 && chestPos ? chestPos : undefined;
      return this.huntTask(id, home, larder);
    }
    if (chestPos && this.hasMuchToDeposit(rec)) return { id, type: 'deposit', params: { chestPos } };

    return this.colonyWork(rec, id, home);
  }

  /** Whoever finds animals hunts for the others too; the extra goes to the chest. */
  private huntTask(id: string, home: SerializedVec3, larder?: SerializedVec3): TaskDescriptor {
    return {
      id,
      type: 'hunt',
      params: { count: FOOD_RESERVE + FOOD_TO_SHARE, grounds: this.huntingGrounds ?? home, chestPos: larder },
    };
  }

  /** Keeps track of where the animals are, so everybody goes there. */
  private reviewHunt(botId: string, succeeded: boolean): void {
    const position = this.state.bots.get(botId)?.position;
    if (this.activeTasks.get(botId)?.type !== 'hunt' || !position) return;
    if (succeeded) this.huntingGrounds = this.toBlockPos(position);
    else this.huntingGrounds = null;
  }

  private colonyWork(rec: BotRecord, id: string, home: SerializedVec3): TaskDescriptor {
    switch (rec.role) {
      case 'farmer':
        return this.huntTask(id, home);
      case 'soldier':
        // Self-defense is always on, so walking around the base keeps it clear of mobs
        return { id, type: 'wander', params: { home, radius: 16 } };
      case 'hauler':
        return { id, type: 'mine', params: { blockName: 'stone', count: 16 } };
      case 'builder':
        return { id, type: 'collect_wood', params: { count: 16 } };
      default: {
        if (this.state.phase !== 'bootstrap') {
          return { id, type: 'mine', params: { blockName: mineTargetForPhase(this.state.phase), count: 16 } };
        }
        return this.taskCounter % 2 === 0
          ? { id, type: 'collect_wood', params: { count: 16 } }
          : { id, type: 'mine', params: { blockName: 'stone', count: 16 } };
      }
    }
  }
}
