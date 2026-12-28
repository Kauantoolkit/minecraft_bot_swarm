import * as fs from 'fs';
import * as path from 'path';
import { MINE_SIDES } from '../domain/value-objects/BasePlan';
import type { SerializedSite, SerializedVec3 } from '../ipc/messages';

/** What an outpost gathers. The main base has no trade: it does a bit of everything. */
export type Trade = 'food' | 'stone' | 'wood';
const TRADES: Trade[] = ['food', 'stone', 'wood'];

export interface Base {
  label: string;
  trade?: Trade;
  center: SerializedVec3;
  /** False while the group that will found it is still on the way. */
  reached: boolean;
  /** What went wrong since the last choice of place. */
  failures: number;
  /** Places already tried for this base that did not work out. */
  rejected: SerializedVec3[];
  /**
   * Trips to the chest not used yet. The main base uses them to take in a new
   * bot; an outpost, to send a load to the main base.
   */
  deliveries?: number;
  /** Set once somebody chose the exact place. The center only moves before that. */
  isPlanned?: boolean;
  mineSide?: number;
  /** Parts of the plan that are finished: yard, table, furnace, light. */
  built?: string[];
}

interface SavedColony {
  bases: Base[];
  homes: Record<string, string>;
}

/** How many leave together, and how many must stay behind. */
export const PARTY_SIZE = 3;
export const MIN_BASE_SIZE = 3;
/** What has to reach the main base before it can take in one more bot. */
export const DELIVERIES_PER_BOT = 4;
/** What an outpost gathers before somebody takes it to the main base. */
export const DELIVERIES_PER_LOAD = 3;
/** Further than this, a bot is away from home and has to travel back. */
export const HOME_RANGE = 110;

const NEW_BASE_DISTANCE = 160;
const MAX_FAILURES = 3;
/** Saved bases further than this from every bot belong to some other world. */
const SAME_WORLD_RANGE = 1_000;
const PERSIST_FILE = path.resolve(process.cwd(), 'colony.json');

export function flatDistance(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/** The bases of the swarm and which bot lives in each one. */
export class Colony {
  private bases: Base[] = [];
  private readonly homes = new Map<string, string>();

  constructor() {
    this.load();
  }

  list(): readonly Base[] { return this.bases; }

  /** The first base, which all the outposts are linked to. */
  main(): Base { return this.bases[0]; }

  /** Makes sure there is a first base, where the bots are. */
  settleFirst(position: SerializedVec3): void {
    if (this.bases.length > 0 && this.bases.every(b => flatDistance(b.center, position) > SAME_WORLD_RANGE)) {
      console.log('[Colony] Saved bases are nowhere near the bots — starting over');
      this.bases = [];
      this.homes.clear();
    }
    if (this.bases.length > 0) return;
    this.bases.push({ label: 'base', center: position, reached: true, failures: 0, rejected: [] });
    this.save();
  }

  /** The base a bot belongs to. A bot without one joins the nearest. */
  homeOf(botId: string, position: SerializedVec3 | null): Base {
    const known = this.bases.find(b => b.label === this.homes.get(botId));
    return known ?? this.joinNearest(botId, position);
  }

  joinNearest(botId: string, position: SerializedVec3 | null): Base {
    const settled = this.bases.filter(b => b.reached);
    const nearest = position ? this.nearestTo(position, settled) : null;
    const base = nearest ?? this.bases[0];
    this.homes.set(botId, base.label);
    this.save();
    return base;
  }

  nearestTo(position: SerializedVec3, among: readonly Base[] = this.bases): Base | null {
    return [...among].sort((a, b) => flatDistance(a.center, position) - flatDistance(b.center, position))[0] ?? null;
  }

  /** Creates a base for the group to go and found, away from all the others. */
  found(parent: Base, memberIds: string[]): Base {
    let number = this.bases.length;
    while (this.bases.some(b => b.label === `outpost-${number}`)) number++;
    const base: Base = {
      label: `outpost-${number}`,
      trade: this.scarcestTrade(),
      center: this.chooseSpot(parent, []),
      reached: false,
      failures: 0,
      rejected: [],
    };
    this.bases.push(base);
    for (const id of memberIds) this.homes.set(id, base.label);
    this.save();
    return base;
  }

  private scarcestTrade(): Trade {
    const outpostsWith = (trade: Trade) => this.bases.filter(b => b.trade === trade).length;
    return [...TRADES].sort((a, b) => outpostsWith(a) - outpostsWith(b))[0];
  }

  /** The base is wherever the first one of the group managed to arrive. */
  arrive(base: Base, position: SerializedVec3): void {
    base.center = position;
    base.reached = true;
    base.failures = 0;
    this.save();
  }

  /** How many bots this colony had, counting the ones that came later. */
  population(): number { return this.homes.size; }

  hasHome(botId: string): boolean { return this.homes.has(botId); }

  moveTo(botId: string, base: Base): void {
    this.homes.set(botId, base.label);
    this.save();
  }

  plan(base: Base, center: SerializedVec3): void {
    base.center = center;
    base.isPlanned = true;
    base.mineSide = 0;
    base.built = [];
    this.save();
  }

  /** The planned bases, for the bots to know what not to touch. */
  sites(): SerializedSite[] {
    return this.bases.filter(b => b.isPlanned).map(b => ({ center: b.center, mineSide: b.mineSide ?? 0 }));
  }

  finish(base: Base, part: string): void {
    if (!base.built?.includes(part)) base.built = [...(base.built ?? []), part];
    this.save();
  }

  /** Something that was there is gone, so it has to be made again. */
  lose(base: Base, part: string): void {
    base.built = base.built?.filter(p => p !== part);
    this.save();
  }

  turnMine(base: Base): void {
    base.mineSide = ((base.mineSide ?? 0) + 1) % MINE_SIDES;
    this.save();
  }

  countDelivery(base: Base): void {
    base.deliveries = (base.deliveries ?? 0) + 1;
    this.save();
  }

  spendDeliveries(base: Base): void {
    base.deliveries = 0;
    this.save();
  }

  /** After a few failures the group gives up on that place. Returns true if it did. */
  reportFailure(base: Base): boolean {
    if (++base.failures < MAX_FAILURES) return false;
    base.rejected.push(base.center);
    const settled = this.bases.filter(b => b !== base && b.reached);
    base.center = this.chooseSpot(this.nearestTo(base.center, settled) ?? base, base.rejected);
    base.reached = false;
    base.failures = 0;
    this.save();
    return true;
  }

  /** One day's walk from the parent, as far as possible from other bases and rejected places. */
  private chooseSpot(parent: Base, rejected: SerializedVec3[]): SerializedVec3 {
    const avoid = [...this.bases.map(b => b.center), ...rejected];
    const start = Math.random() * Math.PI * 2;
    let best: { spot: SerializedVec3; clearance: number } | null = null;
    for (let i = 0; i < 16; i++) {
      const angle = start + (i * Math.PI) / 8;
      const spot = {
        x: Math.floor(parent.center.x + Math.cos(angle) * NEW_BASE_DISTANCE),
        y: parent.center.y,
        z: Math.floor(parent.center.z + Math.sin(angle) * NEW_BASE_DISTANCE),
      };
      const clearance = Math.round(Math.min(...avoid.map(p => flatDistance(p, spot))));
      if (!best || clearance > best.clearance) best = { spot, clearance };
    }
    return best!.spot;
  }

  // ─── Persistence ───────────────────────────────────────────────────────────

  private load(): void {
    try {
      if (!fs.existsSync(PERSIST_FILE)) return;
      const saved = JSON.parse(fs.readFileSync(PERSIST_FILE, 'utf8')) as SavedColony;
      this.bases = saved.bases;
      // Files from before outposts had a trade
      for (const outpost of this.bases.slice(1)) outpost.trade ??= this.scarcestTrade();
      for (const [botId, label] of Object.entries(saved.homes)) this.homes.set(botId, label);
      console.log(`[Colony] Loaded ${this.bases.length} base(s) from colony.json`);
    } catch {
      this.bases = [];
      console.warn('[Colony] Could not load colony.json — starting empty');
    }
  }

  private save(): void {
    try {
      const saved: SavedColony = { bases: this.bases, homes: Object.fromEntries(this.homes) };
      fs.writeFileSync(PERSIST_FILE, JSON.stringify(saved, null, 2));
    } catch {
      console.warn('[Colony] Could not save colony.json');
    }
  }
}
