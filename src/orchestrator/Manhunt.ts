import { SwarmIntel } from '../application/SwarmIntel';
import { hasStoneGear } from '../domain/value-objects/CarryPolicy';
import { isNight } from '../domain/value-objects/DayCycle';
import { bearingFrom, RING_RADIUS, ringSpot } from '../domain/value-objects/HuntRing';
import type { SerializedVec3 } from '../ipc/messages';
import { flatDistance } from './Colony';
import type { BotRecord } from './GlobalState';

/** Fewer than this is a losing fight; more just get in each other's way. */
const MIN_PACK = 2;
const PACK_SIZE = 4;
const FIT_HEALTH = 14;
const FIT_FOOD = 8;
/** How far a bot goes to join a hunt, and how far from home a hunt may lead it. */
const JOIN_RANGE = 180;
const MAX_FROM_HOME = 220;
/** Hunters closer than this to their place in the ring count as in position. */
const IN_PLACE_RANGE = 9;
/** Hunters this close to the target can take part in the attack. */
const NEARBY_RANGE = RING_RADIUS + 14;
const NEARBY_HEIGHT = 20;
/** Blocks on foot that each block of climbing counts as. */
const CLIMB_COST = 2;
/** How long the first ones nearby wait for the others, who may be coming up from the mine. */
const MUSTER_MS = 60_000;
const MAX_HUNT_MS = 4 * 60_000;
/** How long a target is left alone after winning, and after beating the bots. */
const TRUCE_AFTER_KILL_MS = 5 * 60_000;
const TRUCE_AFTER_LOSS_MS = 2 * 60_000;

interface Pursuit {
  target: string;
  /** Hunter → which side of the target it takes, from 0 to PACK_SIZE - 1. */
  pack: Map<string, number>;
  /** Direction of side 0: where the first hunter comes from. */
  firstBearing: number;
  startedAt: number;
  firstNearbyAt: number | null;
  striking: boolean;
}

/**
 * Decides who hunts a marked player and when to stop. Only players marked by
 * name are ever hunted, one at a time.
 */
export class Manhunt {
  private pursuit: Pursuit | null = null;
  private readonly truceUntil = new Map<string, number>();

  constructor(
    private readonly targets: ReadonlySet<string>,
    private readonly intel: SwarmIntel,
  ) {}

  get striking(): boolean { return this.pursuit?.striking ?? false; }
  get target(): string | null { return this.pursuit?.target ?? null; }

  members(): string[] { return this.pursuit ? [...this.pursuit.pack.keys()] : []; }

  assignmentOf(botId: string): { target: string; bearing: number } | null {
    const side = this.pursuit?.pack.get(botId);
    if (!this.pursuit || side === undefined) return null;
    return { target: this.pursuit.target, bearing: this.bearingOf(this.pursuit, side) };
  }

  /** A hunter that is hurt or lost leaves the pack; the others go on if they are enough. */
  drop(botId: string): void { this.pursuit?.pack.delete(botId); }

  reportKill(): void {
    if (this.pursuit) this.callOff(`${this.pursuit.target} is down`, TRUCE_AFTER_KILL_MS);
  }

  /** Starts, reinforces or ends the hunt. */
  review(bots: BotRecord[], homeOf: (rec: BotRecord) => SerializedVec3): void {
    if (!this.pursuit) this.tryToStart(bots, homeOf);
    const pursuit = this.pursuit;
    if (!pursuit) return;

    const sighting = this.intel.getLastSighting(pursuit.target);
    if (!this.targets.has(pursuit.target)) return this.callOff('the target is no longer marked');
    if (!sighting) return this.callOff(`lost sight of ${pursuit.target}`);
    if (Date.now() - pursuit.startedAt > MAX_HUNT_MS) return this.callOff('it is taking too long', TRUCE_AFTER_LOSS_MS);

    const hunters = bots.filter(rec => pursuit.pack.has(rec.botId));
    for (const rec of hunters) {
      const strayed = flatDistance(homeOf(rec), sighting.position) > MAX_FROM_HOME;
      if (!rec.connected || isNight(rec.timeOfDay) || strayed) this.drop(rec.botId);
    }
    this.recruit(pursuit, this.candidates(bots, homeOf, sighting.position));
    if (pursuit.pack.size < MIN_PACK) return this.callOff('not enough hunters left', TRUCE_AFTER_LOSS_MS);

    this.muster(pursuit, hunters, sighting.position);
  }

  /**
   * Orders the attack once everybody is in place, or once those nearby have
   * waited enough. With a single hunter left near the target, they regroup.
   */
  private muster(pursuit: Pursuit, hunters: BotRecord[], target: SerializedVec3): void {
    const nearby = hunters.filter(rec =>
      pursuit.pack.has(rec.botId) && rec.position
      && flatDistance(rec.position, target) <= NEARBY_RANGE
      && Math.abs(rec.position.y - target.y) <= NEARBY_HEIGHT);
    if (pursuit.striking) {
      if (nearby.length >= MIN_PACK) return;
      pursuit.striking = false;
      pursuit.firstNearbyAt = null;
      console.log(`[Manhunt] Only ${nearby.length} near ${pursuit.target} — regroup`);
      return;
    }
    if (nearby.length > 0) pursuit.firstNearbyAt ??= Date.now();
    const inPlace = nearby.filter(rec => {
      const spot = ringSpot(target, this.bearingOf(pursuit, pursuit.pack.get(rec.botId)!));
      return flatDistance(rec.position!, spot) <= IN_PLACE_RANGE;
    });
    // Some places in the ring cannot be reached: a cliff, a lake
    const waitedEnough = pursuit.firstNearbyAt !== null && Date.now() - pursuit.firstNearbyAt > MUSTER_MS;
    if (inPlace.length < pursuit.pack.size && !(waitedEnough && nearby.length >= MIN_PACK)) return;
    pursuit.striking = true;
    console.log(`[Manhunt] ${nearby.length} around ${pursuit.target}, ${inPlace.length} in place — attack`);
  }

  private tryToStart(bots: BotRecord[], homeOf: (rec: BotRecord) => SerializedVec3): void {
    for (const target of this.targets) {
      if ((this.truceUntil.get(target) ?? 0) > Date.now()) continue;
      const sighting = this.intel.getLastSighting(target);
      if (!sighting) continue;
      const candidates = this.candidates(bots, homeOf, sighting.position);
      if (candidates.length < MIN_PACK) continue;
      this.pursuit = {
        target,
        pack: new Map(),
        firstBearing: bearingFrom(sighting.position, candidates[0].position!),
        startedAt: Date.now(),
        firstNearbyAt: null,
        striking: false,
      };
      console.log(`[Manhunt] Hunting ${target}, seen by ${sighting.spottedBy}`);
      return;
    }
  }

  /** Bots in shape for a fight, closest to the target first. Whoever is down in the mine takes a while to come up. */
  private candidates(bots: BotRecord[], homeOf: (rec: BotRecord) => SerializedVec3, at: SerializedVec3): BotRecord[] {
    const distance = (rec: BotRecord) => flatDistance(rec.position!, at) + Math.max(0, at.y - rec.position!.y) * CLIMB_COST;
    return bots
      .filter(rec => rec.connected && rec.position && !isNight(rec.timeOfDay))
      .filter(rec => rec.health >= FIT_HEALTH && rec.food >= FIT_FOOD && hasStoneGear(rec.inventory))
      .filter(rec => flatDistance(rec.position!, at) <= JOIN_RANGE && flatDistance(homeOf(rec), at) <= MAX_FROM_HOME)
      .sort((a, b) => distance(a) - distance(b));
  }

  private recruit(pursuit: Pursuit, candidates: BotRecord[]): void {
    for (const rec of candidates) {
      if (pursuit.pack.size >= PACK_SIZE) return;
      if (pursuit.pack.has(rec.botId)) continue;
      const taken = new Set(pursuit.pack.values());
      // Opposite sides first, so that even two bots leave the target no way out
      const side = [0, 2, 1, 3].find(s => !taken.has(s)) ?? 0;
      pursuit.pack.set(rec.botId, side);
      console.log(`[Manhunt] ${rec.username} joins the hunt for ${pursuit.target}`);
    }
  }

  private bearingOf(pursuit: Pursuit, side: number): number {
    return pursuit.firstBearing + (side / PACK_SIZE) * Math.PI * 2;
  }

  private callOff(reason: string, truceMs = 0): void {
    if (!this.pursuit) return;
    console.log(`[Manhunt] Hunt for ${this.pursuit.target} is over: ${reason}`);
    if (truceMs > 0) this.truceUntil.set(this.pursuit.target, Date.now() + truceMs);
    this.pursuit = null;
  }
}
