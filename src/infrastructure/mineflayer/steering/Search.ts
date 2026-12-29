import { Vec3 } from 'vec3';
import type { Destination } from './destinations';
import type { Plug } from './foresight';
import { Move, MoveKind, movesFrom } from './moves';
import type { Terrain } from './Terrain';

interface Node {
  x: number; y: number; z: number;
  cost: number; left: number; total: number;
  kind: MoveKind | null;
  previous: Node | null;
  /** Place in the queue, or -1 out of it. */
  slot: number;
}

export interface Path { moves: Move[]; reaches: boolean; plug?: Plug }

/** With a whole path not found yet, for how long it is worth going on looking. */
const ENOUGH_MS = 500;
/** With nothing useful found at all. */
const HOPELESS_MS = 2_000;
/** Less than this is not worth getting up for. */
const MIN_LENGTH = 5;
const MAX_EDGE = 50;
const SPAN = 512;
const HEIGHT = 1_024;
/** How much detour to accept in a path that does not get there, trying the straightest first. */
const PATIENCE = [1.5, 2, 2.5, 3, 4, 5, 10];

/** Looks for a path a little at a time, so that the body can go on moving meanwhile. */
export class Search {
  private readonly nodes = new Map<number, Node>();
  private readonly queue: Node[] = [];
  private readonly best: Array<{ node: Node; score: number }>;
  private readonly origin: Node;
  spentMs = 0;
  private edge = 0;
  private isPromising = false;
  result: Path | null | undefined;

  /**
   * `effort` multiplies the time it takes before settling for a path that does not get there. With
   * `greed` it goes straight at the target instead of making sure that there is nothing cheaper.
   */
  constructor(
    private readonly terrain: Terrain, readonly start: Vec3, private readonly destination: Destination, private readonly effort = 1,
    private readonly greed = 1,
  ) {
    this.origin = this.nodeAt(start.x, start.y, start.z)!;
    this.origin.cost = 0;
    this.origin.total = this.origin.left;
    this.best = PATIENCE.map(() => ({ node: this.origin, score: this.origin.left }));
    this.push(this.origin);
  }

  /** Works for some time. Afterwards `result` is a path, null if there is none, or undefined to go on. */
  work(budgetMs: number): void {
    const startedAt = performance.now();
    for (let count = 0; this.result === undefined; count++) {
      if (count % 32 === 31) {
        const elapsed = performance.now() - startedAt;
        const total = this.spentMs + elapsed;
        if (total > HOPELESS_MS * this.effort || (this.isPromising && total > ENOUGH_MS * this.effort)) { this.result = this.bestSoFar(); return; }
        if (elapsed > budgetMs) { this.spentMs = total; return; }
      }
      const node = this.edge < MAX_EDGE ? this.pop() : undefined;
      if (!node) { this.result = this.bestSoFar(); return; }
      if (this.destination.isThere(node.x, node.y, node.z)) { this.result = this.pathTo(node, true); return; }
      this.expand(node);
    }
  }

  get visited(): number { return this.nodes.size; }

  private expand(node: Node): void {
    movesFrom(this.terrain, node.x, node.y, node.z, (kind, x, y, z, price) => {
      const next = this.nodeAt(x, y, z);
      const cost = node.cost + price;
      if (!next || next.cost - cost < 0.01) return;
      next.cost = cost;
      next.total = cost + next.left;
      next.kind = kind;
      next.previous = node;
      if (next.slot < 0) this.push(next); else this.lift(next.slot);
      PATIENCE.forEach((patience, i) => {
        const score = next.left + cost / patience;
        if (this.best[i].score - score > 0.01) this.best[i] = { node: next, score };
      });
      this.isPromising ||= this.farFromStart(next) > MIN_LENGTH;
    });
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      if (!this.terrain.isLoaded(node.x + dx, node.y, node.z + dz)) this.edge++;
    }
  }

  private bestSoFar(): Path | null {
    const found = this.best.find(({ node }) => this.farFromStart(node) > MIN_LENGTH);
    return found ? this.pathTo(found.node, false) : null;
  }

  private farFromStart({ x, y, z }: Node): number { return Math.hypot(x - this.start.x, y - this.start.y, z - this.start.z); }

  private pathTo(end: Node, reaches: boolean): Path {
    const moves: Move[] = [];
    for (let node = end; node.previous; node = node.previous) {
      const { previous } = node;
      moves.push({
        kind: node.kind!, from: new Vec3(previous.x, previous.y, previous.z), to: new Vec3(node.x, node.y, node.z),
        cost: node.cost - previous.cost,
      });
    }
    return { moves: moves.reverse(), reaches };
  }

  private nodeAt(x: number, y: number, z: number): Node | null {
    const [dx, dz] = [x - this.start.x + SPAN, z - this.start.z + SPAN];
    if (dx < 0 || dz < 0 || dx >= 2 * SPAN || dz >= 2 * SPAN) return null;
    const key = (dx * 2 * SPAN + dz) * HEIGHT + y + HEIGHT / 2;
    let node = this.nodes.get(key);
    if (!node) {
      const left = this.destination.estimate(x, y, z) * this.greed;
      node = { x, y, z, cost: Infinity, left, total: Infinity, kind: null, previous: null, slot: -1 };
      this.nodes.set(key, node);
    }
    return node;
  }

  // ─── Queue: the most promising on top ──────────────────────────────────────

  private push(node: Node): void {
    this.queue.push(node);
    node.slot = this.queue.length - 1;
    this.lift(node.slot);
  }

  private pop(): Node | undefined {
    const top = this.queue[0];
    const last = this.queue.pop();
    if (!top || !last) return undefined;
    top.slot = -1;
    if (last !== top) { this.put(last, 0); this.lower(0); }
    return top;
  }

  private put(node: Node, slot: number): void { this.queue[slot] = node; node.slot = slot; }

  private lift(slot: number): void {
    const node = this.queue[slot];
    while (slot > 0) {
      const above = (slot - 1) >> 1;
      if (this.queue[above].total <= node.total) break;
      this.put(this.queue[above], slot);
      slot = above;
    }
    this.put(node, slot);
  }

  private lower(slot: number): void {
    const node = this.queue[slot];
    for (;;) {
      let below = 2 * slot + 1;
      if (below >= this.queue.length) break;
      if (below + 1 < this.queue.length && this.queue[below + 1].total < this.queue[below].total) below++;
      if (this.queue[below].total >= node.total) break;
      this.put(this.queue[below], slot);
      slot = below;
    }
    this.put(node, slot);
  }
}
