import * as fs from 'fs';
import * as path from 'path';
import { mineLevels } from '../domain/value-objects/BasePlan';
import type { MineRecord } from './Mine';
import type { SerializedSite, SerializedVec3 } from '../ipc/messages';

export interface Base {
  label: string;
  center: SerializedVec3;
  /** Places already tried that did not work out. */
  rejected: SerializedVec3[];
  /** What was put in its chests since the last new bot. */
  deliveries?: number;
  /** Set once somebody chose the exact place. The center only moves before that. */
  isPlanned?: boolean;
  /** The operator picked the place, so it is not traded for a better one. */
  isChosen?: boolean;
  /** What cannot be seen by looking at it: that it was once closed, the moat was emptied today. */
  built?: string[];
  mine?: MineRecord;
}

interface SavedColony {
  base?: Base;
  residents?: string[];
  nextSpot?: Spot;
  /** From when there were outposts. The first one was the main base. */
  bases?: Base[];
  homes?: Record<string, string>;
}

export interface Spot { x: number; z: number }
/** What became of a place picked by the operator: the base goes there, or it already stands somewhere. */
export type ChosenFor = 'first' | 'taken';

/** What has to reach the chests before the colony can take in one more bot. */
export const DELIVERIES_PER_BOT = 4;
/** Further than this, a bot is away from home and has to travel back. */
export const HOME_RANGE = 110;

/** A saved base further than this from every bot belongs to some other world. */
const SAME_WORLD_RANGE = 1_000;
const PERSIST_FILE = path.resolve(process.cwd(), 'colony.json');

export function flatDistance(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/** The base all the bots live in. There is only one: what it needs is looked for from there. */
export class Colony {
  private current?: Base;
  private readonly residents = new Set<string>();
  /** Where the operator wants the base, picked before there was one. */
  private nextSpot?: Spot;

  constructor() {
    this.load();
  }

  /** Undefined until the first bot is in the world. */
  base(): Base | undefined { return this.current; }

  /** Makes sure there is a base: where the operator said, or else where the bots are. */
  settle(position: SerializedVec3, spot = this.nextSpot): void {
    const isOnTheWay = this.current?.isChosen && !this.current.isPlanned;
    if (this.current && !isOnTheWay && flatDistance(this.current.center, position) > SAME_WORLD_RANGE) {
      console.log('[Colony] The saved base is nowhere near the bots — starting over');
      this.current = undefined;
      this.residents.clear();
    }
    if (this.current) return;
    this.current = { label: 'base', center: { ...position, ...spot }, rejected: [], isChosen: !!spot };
    this.nextSpot = undefined;
    this.save();
  }

  /** The operator picked a place. What is already built does not move. */
  choose(spot: Spot): ChosenFor {
    if (this.current?.isPlanned) return 'taken';
    if (this.current) {
      this.current.center = { ...this.current.center, ...spot };
      this.current.isChosen = true;
    } else {
      this.nextSpot = spot;
    }
    this.save();
    return 'first';
  }

  /** Nothing is built yet, and there is a better place. */
  relocate(base: Base, center: SerializedVec3): void {
    if (base.isPlanned || base.isChosen) return;
    base.center = center;
    this.save();
  }

  /** How many bots this colony had, counting the ones that came later. */
  population(): number { return this.residents.size; }

  welcome(botId: string): void {
    if (this.residents.has(botId)) return;
    this.residents.add(botId);
    this.save();
  }

  plan(base: Base, center: SerializedVec3): void {
    base.center = center;
    base.isPlanned = true;
    base.built = [];
    this.save();
  }

  /** Gives up on a place where not even the yard works out, to look for another one around it. */
  replan(base: Base): void {
    base.rejected.push(base.center);
    base.isPlanned = false;
    base.built = [];
    this.save();
  }

  /** The planned base, for the bots to know what not to touch. */
  sites(): SerializedSite[] {
    return this.current?.isPlanned ? [{ center: this.current.center, mineLevels: this.current.mine?.started ?? [] }] : [];
  }

  finish(base: Base, part: string): void {
    if (base.built?.includes(part)) return;
    base.built = [...(base.built ?? []), part];
    this.save();
  }

  /** Something that was there is gone, so it has to be made again. */
  lose(base: Base, part: string): void {
    base.built = base.built?.filter(p => p !== part);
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

  // ─── Persistence ───────────────────────────────────────────────────────────

  private load(): void {
    try {
      if (!fs.existsSync(PERSIST_FILE)) return;
      const saved = JSON.parse(fs.readFileSync(PERSIST_FILE, 'utf8')) as SavedColony;
      this.current = saved.base ?? saved.bases?.[0];
      this.nextSpot = saved.nextSpot;
      // From when each part was marked by whoever built it
      if (this.current?.built?.includes('gate')) {
        const depths = this.current.built.includes('mine') ? mineLevels(this.current.center).slice(-1) : [];
        this.current.mine = { started: depths, reached: [...depths] };
        this.current.built = ['closed'];
      }
      for (const botId of saved.residents ?? Object.keys(saved.homes ?? {})) this.residents.add(botId);
      console.log(`[Colony] Loaded ${this.current ? 'the base' : 'no base'} from colony.json`);
    } catch {
      this.current = undefined;
      console.warn('[Colony] Could not load colony.json — starting empty');
    }
  }

  keep(): void { this.save(); }

  private save(): void {
    try {
      const saved: SavedColony = { base: this.current, residents: [...this.residents], nextSpot: this.nextSpot };
      fs.writeFileSync(PERSIST_FILE, JSON.stringify(saved, null, 2));
    } catch {
      console.warn('[Colony] Could not save colony.json');
    }
  }
}
