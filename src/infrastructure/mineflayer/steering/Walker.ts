import { Vec3 } from 'vec3';
import { Body, Keys, NO_RULES, Rules } from './Body';
import type { Destination } from './destinations';
import { Meeting, playOut, Plug, plugFor, Pursuer } from './foresight';
import { cellsToClear, cellToFill, costNow, Move } from './moves';
import { Path, Search } from './Search';
import { Terrain } from './Terrain';

export type Progress = 'thinking' | 'walking' | 'paused' | 'arrived' | 'noPath';

const REST: Keys = { forward: false, jump: false, sprint: false, sneak: false };
const THINK_MS = 15;
/** Over what a move was expected to take. */
const PATIENCE_TICKS = 100;
/** What a dig or a jump that did not work out takes from that patience. */
const FAILURE_TICKS = 25;
const OFF_PATH_TICKS = 10;
const LOOKAHEAD = 5;
/** Plans the next stretch while there is still this much of the path left. */
const PLAN_AHEAD_TICKS = 150;
const STUCK_TICKS = 1_200;
const STUCK_PENALTY = 40;
const MAX_SETBACKS = 4;
/** Whole ways to compare when there are monsters on the first one, and how far around them to look for the next. */
const DETOURS = [
  { berth: 3, effort: 0.25, greed: 1 },
  // Nothing open leads there: through the rock, where each block takes as long as eight of walking
  { berth: 20, effort: 0.25, greed: 8 },
  { berth: 8, effort: 0.25, greed: 8 },
];
/** For each cell where they can walk too. More than digging through stone. */
const EXPOSED_COST = 60;
/** At the end of a path that stops half way, for everybody who is behind to arrive. */
const LINGER_TICKS = 200;
/** Monsters do not wait for the bot to get there. */
const REVIEW_TICKS = 30;
/** To get to work once it is there. */
const ARRIVAL_TICKS = 40;
const PLUG_BLOCKS = 2;
const MAX_PLUG_TRIES = 4;

/**
 * Takes a body to a destination. There is one path at a time, and it is only
 * dropped when it stops being possible: never because something changed nearby,
 * and never in the middle of a jump or over an edge.
 */
export class Walker {
  private destination: Destination | null = null;
  private path: Path | null = null;
  private search: Search | null = null;
  private index = 0;
  private ticksOnMove = 0;
  private ticksOffPath = 0;
  private hasStarted = false;
  private setbacks = 0;
  private closest = Infinity;
  private tickCount = 0;
  private work: Promise<void> | null = null;
  private isPaused = false;
  /** The destination moved while it was walking: the path still serves until there is a better one. */
  private isOutdated = false;
  private isRefreshing = false;
  private rules: Rules;
  canRun = true;
  /** The best way so far, and what it costs with the fights on it. */
  private draft: { path: Path; total: number } | null = null;
  private avoided: Vec3[] = [];
  private compared: string[] = [];
  private lastReport = '';
  private detours = 0;
  private plugTries = 0;
  private readonly stuckAt = new Map<string, number>();

  constructor(
    private readonly body: Body,
    private readonly Block: ConstructorParameters<typeof Terrain>[1],
    /** Asked again for each path, because what is allowed depends on where the body is. */
    private readonly rulesNow: () => Rules = () => NO_RULES,
    /** Told what it compared, each time there were monsters to get around. */
    private readonly report: (decision: string) => void = () => {},
  ) {
    this.rules = rulesNow();
  }

  goTo(destination: Destination): void {
    this.destination = destination;
    this.setbacks = 0;
    this.closest = Infinity;
    if (!this.path) this.search = null;
    else if (!this.path.reaches || !endsAt(this.path, destination)) this.isOutdated = true;
  }

  get isMoving(): boolean { return this.path !== null; }
  /** Standing there, still looking for a way. */
  get isThinking(): boolean { return this.path === null && this.search !== null; }

  stop(): void {
    const isLeaping = this.work !== null && this.path?.moves[this.index]?.kind === 'leap';
    if (this.work) this.body.stopDigging();
    this.destination = null;
    this.drop();
    if (!isLeaping) this.body.press(REST); // nobody stops in the air
  }

  /** Something more urgent needs the body. The path stays, to go on from the same place. */
  pause(): void { this.isPaused = true; }
  resume(): void { this.isPaused = false; }

  /** Whether the body can be left alone right now. */
  isSafeToStop(): boolean {
    return !this.work && (this.body.onGround || this.terrain().isWater(...tuple(this.feet())));
  }

  /** The cells still ahead, for whoever wants to show or judge them. */
  ahead(): readonly Move[] { return this.path?.moves.slice(this.index) ?? []; }

  tick(): Progress {
    this.tickCount++;
    if (!this.destination) return 'arrived';
    if (this.work) return 'walking';
    if (this.isPaused && this.isSafeToStop()) {
      this.body.press(REST);
      return 'paused';
    }
    this.think();
    if (!this.path) return this.search ? this.wait() : this.giveUp();
    return this.follow();
  }

  // ─── Planning ──────────────────────────────────────────────────────────────

  private think(): void {
    if (!this.search) {
      const isRefreshing = this.isOutdated && this.path !== null;
      const from = isRefreshing ? this.placeToStart() : this.placeToPlanFrom();
      if (!from) return;
      this.isRefreshing = isRefreshing;
      this.isOutdated = false;
      this.forgetDrafts();
      this.rules = this.rulesNow();
      this.search = new Search(this.terrain(), from, this.destination!, 2 ** this.setbacks); // each time it thinks harder
    }
    this.search.work(THINK_MS);
    const { result } = this.search;
    if (result === undefined) return;
    const isWholeWay = !this.path || this.isRefreshing;
    const chosen = this.weigh(result, isWholeWay ? null : this.path);
    if (chosen === undefined) return; // there may be a better way
    this.search = null;
    if (isWholeWay) {
      this.isRefreshing = false;
      this.path = chosen;
      this.plugTries = 0;
      this.index = 0;
      this.begin();
      return;
    }
    if (chosen) {
      this.path!.moves.push(...chosen.moves);
      this.path!.reaches = chosen.reaches;
    } else {
      this.path!.reaches = true; // as far as anybody can get: at the end of it, it looks again
    }
  }

  /**
   * Plays the way found out to the end, with the monsters coming after the bot.
   * If they get to it, looks for another one away from them, and in the end takes
   * the cheapest with its fights included. Undefined while it is still looking.
   * The next stretch of a long way, after `walking`, is played from where the bot is now.
   */
  private weigh(path: Path | null, walking: Path | null): Path | null | undefined {
    const { pursuers } = this.rules;
    if (pursuers.length === 0) return path;
    const { start } = this.search!;
    if (path) {
      const from = walking ? this.feet() : start;
      const moves = [...(walking ? this.ahead() : []), ...path.moves];
      const pending = walking && this.pendingPlug();
      const terrain = this.bareTerrain();
      const ticksOf = (move: Move) => { const ticks = costNow(terrain, move); return ticks < Infinity ? ticks : move.cost; };
      const { x, y, z } = path.moves[path.moves.length - 1]?.to ?? start;
      const ticks = moves.reduce((sum, move) => sum + ticksOf(move), 0) + (path.reaches ? 0 : this.destination!.estimate(x, y, z));
      const linger = path.reaches ? 0 : LINGER_TICKS;
      const open = playOut(terrain, from, moves, ticksOf, pursuers, pending, linger);
      const plug = open && !walking && this.body.spareBlocks() >= PLUG_BLOCKS ? plugFor(terrain, path.moves) : null;
      const closed = plug && playOut(terrain, from, moves, ticksOf, pursuers, plug, linger);
      const priceOf = (met: typeof open) => (met ? this.rules.priceOf(met) : 0);
      const isWorthClosing = !!plug && priceOf(closed) < priceOf(open);
      const total = ticks + (isWorthClosing ? priceOf(closed) : priceOf(open));
      this.compared.push(describe(moves, ticks, isWorthClosing ? closed : open, isWorthClosing, path.reaches));
      if (total < (this.draft?.total ?? Infinity)) this.draft = { path: isWorthClosing ? { ...path, plug: plug! } : path, total };
      if (!open) { // nobody on it, and every moment spent on looking for a better one they are closer
        return this.settleOn(this.draft!.path);
      }
      this.avoided.push(open.at, ...open.trail.filter((_, i) => i % 3 === 0));
    }
    if (this.avoided.length > 0 && this.detours < DETOURS.length) {
      const { berth, effort, greed } = DETOURS[this.detours++];
      this.search = new Search(this.terrain(berth), start, this.destination!, effort, greed);
      return undefined;
    }
    return this.settleOn(this.draft?.path ?? null);
  }

  private settleOn(chosen: Path | null): Path | null {
    const [end] = chosen?.moves.slice(-1) ?? [];
    const report = `${this.compared.join(' | ')} => ${end ? `goes to ${end.to}` : 'no way worth it'}`;
    // With one way and nobody on it there was nothing to decide. The same thing twice in a row says nothing new
    if (this.compared.length > 1 && report !== this.lastReport) this.report(report);
    this.lastReport = report;
    this.forgetDrafts();
    return chosen;
  }

  private forgetDrafts(): void {
    this.draft = null;
    this.avoided = [];
    this.compared = [];
    this.detours = 0;
  }

  /** On a path where nobody gets to it. */
  isClear(): boolean { return this.path !== null && !this.search && !this.meetingAhead(this.rulesNow().pursuers, ARRIVAL_TICKS); }

  /** Whether somebody the bot cannot deal with gets to it on what is left of the path. */
  private leadsIntoTrouble(): boolean {
    const { pursuers, priceOf } = this.rulesNow();
    const met = this.meetingAhead(pursuers);
    return !!met && priceOf(met) === Infinity;
  }

  private meetingAhead(pursuers: readonly Pursuer[], linger = 0): Meeting | null {
    if (pursuers.length === 0) return null;
    const terrain = this.bareTerrain();
    return playOut(terrain, this.feet(), this.ahead(), move => Math.min(costNow(terrain, move), move.cost), pursuers, this.pendingPlug(), linger);
  }

  /** Counting from the next move. */
  private pendingPlug(): Plug | null {
    const { plug } = this.path!;
    return plug && plug.after >= this.index ? { ...plug, after: plug.after - this.index } : null;
  }

  private placeToPlanFrom(): Vec3 | null {
    if (!this.path) return this.placeToStart();
    if (this.path.reaches) return null;
    const left = this.path.moves.slice(this.index).reduce((sum, { cost }) => sum + cost, 0);
    return left < PLAN_AHEAD_TICKS ? this.path.moves[this.path.moves.length - 1].to : null;
  }

  private placeToStart(): Vec3 | null { return this.body.onGround || this.isWet() ? this.feet() : null; }

  private wait(): Progress {
    this.body.press({ ...REST, jump: this.isWet() });
    return 'thinking';
  }

  private giveUp(): Progress {
    if (!this.body.onGround && !this.isWet()) return this.wait(); // still in the air
    this.stop();
    return 'noPath';
  }

  private drop(): void {
    this.path = null;
    this.search = null;
    this.isOutdated = false;
    this.isRefreshing = false;
    this.index = 0;
    this.begin();
  }

  /** The path does not work any more. Going nowhere time after time means there is no way. */
  private replan(blame?: Move): Progress {
    if (blame) this.stuckAt.set(keyOf(blame.to), this.tickCount + STUCK_TICKS);
    const { x, y, z } = this.feet();
    const left = this.destination!.estimate(x, y, z);
    if (left < this.closest - 5) { this.closest = left; this.setbacks = 0; }
    this.drop();
    if (++this.setbacks > MAX_SETBACKS) return this.giveUp();
    return this.wait();
  }

  // ─── Following ─────────────────────────────────────────────────────────────

  private begin(): void {
    this.ticksOnMove = 0;
    this.ticksOffPath = 0;
    this.hasStarted = false;
  }

  private follow(): Progress {
    const { moves } = this.path!;
    const feet = this.feet();
    this.settle(feet);
    if (this.isClosingBehind(feet)) return 'walking';
    if (this.tickCount % REVIEW_TICKS === 0 && !this.search && this.leadsIntoTrouble()) this.isOutdated = true;
    const move = moves[this.index];
    if (!move) return this.finish(feet);

    const terrain = this.terrain();
    if (!this.hasStarted) {
      if (!this.isStillPossible(terrain)) return this.replan();
      this.hasStarted = true;
    }
    if (++this.ticksOnMove > move.cost + PATIENCE_TICKS) return this.replan(move);
    if (belongsTo(move, feet)) this.ticksOffPath = 0;
    else if ((this.body.onGround || this.isWet()) && ++this.ticksOffPath > OFF_PATH_TICKS) return this.replan();

    this.take(move, terrain, feet);
    return 'walking';
  }

  /** Closes the way it dug, so that nobody comes in after it. */
  private isClosingBehind(feet: Vec3): boolean {
    const { plug, moves } = this.path!;
    if (!plug || this.index !== plug.after + 1 || !feet.equals(moves[plug.after].to)) return false;
    const terrain = this.terrain();
    const cell = plug.cells.find(({ x, y, z }) => terrain.isOpen(x, y, z));
    if (!cell || this.plugTries > MAX_PLUG_TRIES) return false;
    const { x, z } = this.offsetTo(feet);
    const isCentered = Math.hypot(x, z) < 0.2;
    if (!isCentered) this.body.look(Math.atan2(-x, -z), 0);
    this.body.press({ ...REST, forward: !isCentered });
    const support = terrain.support(cell.x, cell.y, cell.z);
    if (!isCentered || !support) return !!support;
    this.plugTries++;
    this.start(this.body.place(cell, new Vec3(...support)));
    return true;
  }

  private finish(feet: Vec3): Progress {
    const { x, y, z } = feet;
    if (this.destination!.isThere(x, y, z)) {
      this.stop();
      return 'arrived';
    }
    if (this.search || this.isOutdated) return this.wait();
    return this.replan();
  }

  /** Counts as done whatever move the body is already past, also when it was pushed along or back. */
  private settle(feet: Vec3): void {
    const { moves } = this.path!;
    const isDone = (i: number) => moves[i].to.equals(feet) && (this.body.onGround || this.isWet());
    let done = -1;
    for (let i = this.index; i < Math.min(moves.length, this.index + LOOKAHEAD); i++) if (isDone(i)) done = i;
    const current = moves[this.index];
    if (done < 0 && current && !belongsTo(current, feet)) {
      for (let i = this.index - 1; i >= 0 && done < 0; i--) if (isDone(i)) done = i;
    }
    if (done < 0 || done + 1 === this.index) return;
    this.index = done + 1;
    this.begin();
  }

  /** The next few moves, up to the first one that depends on digging or building that is yet to be done. */
  private isStillPossible(terrain: Terrain): boolean {
    for (const move of this.path!.moves.slice(this.index, this.index + LOOKAHEAD)) {
      if (costNow(terrain, move) === Infinity) return false;
      const fill = cellToFill(move);
      if (fill && !terrain.holds(fill.x, fill.y, fill.z)) return true;
      if (cellsToClear(move).some(({ x, y, z }) => !terrain.isOpen(x, y, z))) return true;
    }
    return true;
  }

  // ─── Moving ────────────────────────────────────────────────────────────────

  private take(move: Move, terrain: Terrain, feet: Vec3): void {
    const { kind, from, to } = move;
    if (kind === 'leap') {
      this.body.press(REST);
      if (feet.equals(from) && this.body.onGround) this.start(this.rules.leap(from, to));
      return;
    }
    // Under water it digs standing whenever there is ground: floating takes five times as long
    const isAfloat = this.isWet() && !terrain.isGround(feet.x, feet.y - 1, feet.z);
    const isInPlace = this.body.onGround || isAfloat;
    const obstacle = feet.equals(from) && cellsToClear(move).find(({ x, y, z }) => !terrain.isOpen(x, y, z));
    if (obstacle) {
      this.body.press({ ...REST, jump: isAfloat });
      if (isInPlace) this.start(this.body.dig(obstacle));
      return;
    }
    const fill = cellToFill(move);
    if (fill && !terrain.holds(fill.x, fill.y, fill.z)) return this.build(move, fill, terrain);

    const offset = this.offsetTo(to);
    const distance = Math.hypot(offset.x, offset.z);
    if (distance > 0.05) this.body.look(Math.atan2(-offset.x, -offset.z), 0);
    const jump = this.isWet() && this.body.position.y < to.y + 0.6;
    switch (kind) {
      case 'walk':
      case 'diagonal':
        return this.body.press({ ...REST, forward: true, sprint: this.canRun && !this.isWet() && this.mayRun(terrain, move), jump: jump || feet.y < to.y });
      case 'climb': {
        const alongX = from.x !== to.x;
        const aside = Math.abs(alongX ? offset.z : offset.x);
        const isLinedUp = distance < 1.2 && aside < 0.2;
        return this.body.press({ ...REST, forward: true, jump: jump || (feet.y === from.y && isLinedUp) });
      }
      case 'drop': {
        // Slowly over the edge, and then straight down
        const { x, z } = this.body.velocity;
        const isFast = Math.hypot(x, z) > (from.y - to.y > 1 ? 0.08 : 0.15);
        return this.body.press({ ...REST, forward: distance > 0.1 && (!isFast || !feet.equals(from)) });
      }
      case 'scale': // straight at the wall: at an angle it slides off
        this.body.look(Math.atan2(from.x - to.x, from.z - to.z), 0);
        return this.body.press({ ...REST, forward: true });
      default:
        return this.body.press({ ...REST, forward: distance > 0.15, jump: kind === 'rise' });
    }
  }

  /** Running carries the body past the end of a move, so there has to be somewhere to end up. */
  private mayRun(terrain: Terrain, { from, to }: Move): boolean {
    const beyond = to.plus(to.minus(from));
    return terrain.holds(beyond.x, beyond.y - 1, beyond.z) || !terrain.isOpen(beyond.x, beyond.y, beyond.z);
  }

  private build(move: Move, fill: Vec3, terrain: Terrain): void {
    const { from, to } = move;
    if (move.kind === 'tower') {
      const { x, z } = this.offsetTo(from);
      const isCentered = Math.hypot(x, z) < 0.2;
      if (!isCentered) this.body.look(Math.atan2(-x, -z), 0);
      this.body.press({ ...REST, forward: !isCentered, jump: isCentered });
      if (this.body.position.y >= from.y + 1.02) this.start(this.body.place(fill, from.offset(0, -1, 0)));
      return;
    }
    const { x, z } = this.offsetTo(to);
    const distance = Math.max(Math.abs(x), Math.abs(z));
    const own = from.offset(0, -1, 0);
    const support = terrain.support(fill.x, fill.y, fill.z);
    const isBackwards = !!support && move.kind === 'walk' && own.equals(new Vec3(...support));
    // Leaning over the edge, to reach the side of the block it stands on
    if (isBackwards && distance > 0.75) {
      this.body.look(Math.atan2(-x, -z), 0);
      return this.body.press({ ...REST, forward: true, sneak: true });
    }
    // The body does not fit where the block goes
    if (move.kind === 'climb' && distance < 0.81) {
      this.body.look(Math.atan2(x, z), 0);
      return this.body.press({ ...REST, forward: true, sneak: true });
    }
    this.body.press({ ...REST, sneak: true });
    if (support && this.body.onGround) this.start(this.body.place(fill, new Vec3(...support)));
  }

  private start(work: Promise<void>): void {
    const own = work.catch(() => { this.ticksOnMove += FAILURE_TICKS; }).then(() => { if (this.work === own) this.work = null; });
    this.work = own;
  }

  // ─── Senses ────────────────────────────────────────────────────────────────

  private terrain(berth = 0): Terrain {
    const terrain: Terrain = new Terrain(this.body, this.Block, {
      ...this.rules,
      penalty: (x, y, z) => this.rules.penalty(x, y, z)
        + ((this.stuckAt.get(`${x},${y},${z}`) ?? 0) > this.tickCount ? STUCK_PENALTY : 0)
        + (berth > 0 && isExposed(terrain, x, y, z) && this.avoided.some(at => Math.hypot(at.x - x, at.y - y, at.z - z) < berth) ? EXPOSED_COST : 0),
    });
    return terrain;
  }

  /** The world as it is, with no fear nor rules: for monsters, and for how long things really take. */
  private bareTerrain(): Terrain { return new Terrain(this.body, this.Block, { ...this.rules, penalty: () => 0, isPassage: () => false }); }

  /** The cell the feet are in. On half a block it is the one above, as for the moves. */
  feet(): Vec3 {
    const { x, y, z } = this.body.position;
    const cell = new Vec3(Math.floor(x), Math.floor(y + 0.1251), Math.floor(z));
    const terrain = new Terrain(this.body, this.Block, this.rules);
    return this.body.onGround && terrain.isSlab(cell.x, cell.y, cell.z) ? cell.offset(0, 1, 0) : cell;
  }

  private isWet(): boolean {
    const { x, y, z } = this.body.position;
    return new Terrain(this.body, this.Block, this.rules).isWater(Math.floor(x), Math.floor(y + 0.1251), Math.floor(z));
  }

  private offsetTo(cell: Vec3): { x: number; z: number } {
    return { x: cell.x + 0.5 - this.body.position.x, z: cell.z + 0.5 - this.body.position.z };
  }
}

/** One of the ways it compared, in a few words. */
function describe(moves: readonly Move[], ticks: number, met: Meeting | null, isClosed: boolean, reaches: boolean): string {
  const seconds = (time: number) => `${Math.round(time / 20)}s`;
  const fate = met ? `${met.mobs.map(({ name }) => name).join('+')} at ${met.at} in ${seconds(met.ticks)}` : 'clear';
  return `${moves.length} moves, ${seconds(ticks)}${reaches ? '' : ' (part of the way)'}${isClosed ? ', closing behind' : ''}: ${fate}`;
}

/** Where they walk too, or right next to it: only two blocks into the rock does the bot have a way of its own. */
function isExposed(terrain: Terrain, x: number, y: number, z: number): boolean {
  if (terrain.isOpen(x, y - 1, z) || terrain.isOpen(x, y + 2, z)) return true; // they fall in from above
  return [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => terrain.isOpen(x + dx, y, z + dz) || terrain.isOpen(x + dx, y + 1, z + dz));
}

/** Cells the body goes through while it makes a move. */
function belongsTo({ kind, from, to }: Move, feet: Vec3): boolean {
  if (feet.equals(from) || feet.equals(to)) return true;
  const isOver = (cell: Vec3) => feet.x === cell.x && feet.z === cell.z;
  switch (kind) {
    case 'climb': case 'tower': case 'rise': case 'drop': case 'sink': case 'scale':
      return (isOver(from) || isOver(to)) && feet.y >= Math.min(from.y, to.y) && feet.y <= Math.max(from.y, to.y) + 1;
    case 'diagonal':
      return feet.y === from.y && (feet.x === from.x || feet.x === to.x) && (feet.z === from.z || feet.z === to.z);
    default:
      return false;
  }
}

function endsAt({ moves }: Path, destination: Destination): boolean {
  const end = moves[moves.length - 1]?.to;
  return !!end && destination.isThere(end.x, end.y, end.z);
}

function tuple({ x, y, z }: Vec3): [number, number, number] { return [x, y, z]; }
function keyOf({ x, y, z }: Vec3): string { return `${x},${y},${z}`; }
