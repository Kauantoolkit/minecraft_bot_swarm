import type { Bot as MineflayerBot } from 'mineflayer';
import type { Item } from 'prismarine-item';
import { Vec3 } from 'vec3';
import { HOSTILE_MOBS } from '../behaviors/constants';
import { Body, Keys, NO_RULES, Rules } from './Body';
import type { Destination } from './destinations';
import { Terrain } from './Terrain';
import { Walker } from './Walker';

/** What bridges and towers are made of, starting with what is worth the least. */
const SPARE_BLOCKS = [
  'dirt', 'netherrack', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'stone',
];
const PLACE_TIMEOUT_MS = 1_000;
const TICK_MS = 50;
const LONGEST_NAP = 20;
const MOB_RANGE = 8;
/** Ticks of detour a cell is worth, right next to a monster. */
const MOB_FEAR = 24;

type BlockClass = ConstructorParameters<typeof Terrain>[1];
type Column = { getBlockStateId(at: Vec3): number };

/** The body of a bot that is in a game. */
export class GameBody implements Body {
  private readonly digTimes = new Map<string, number>();
  private readonly at = new Vec3(0, 0, 0);

  constructor(private readonly mfBot: MineflayerBot, private readonly Block: BlockClass) {}

  get position(): Vec3 { return this.mfBot.entity.position; }
  get velocity(): Vec3 { return this.mfBot.entity.velocity; }
  get onGround(): boolean { return this.mfBot.entity.onGround; }

  stateAt(x: number, y: number, z: number): number | null {
    const { minY = -64, height = 384 } = this.mfBot.game as unknown as { minY?: number; height?: number };
    if (y < minY || y >= minY + height) return 0;
    const world = this.mfBot.world as unknown as { getColumn(x: number, z: number): Column | null };
    const column = world.getColumn(x >> 4, z >> 4);
    if (!column) return null;
    this.at.set(x & 15, y, z & 15);
    return column.getBlockStateId(this.at);
  }

  digTicks(state: number): number {
    const tools = this.tools();
    const key = `${state}:${tools.map(({ type }) => type).join()}`;
    let ticks = this.digTimes.get(key);
    if (ticks === undefined) this.digTimes.set(key, ticks = this.bestToolFor(state, tools).ticks);
    return ticks;
  }

  spareBlocks(): number {
    return this.mfBot.inventory.items().reduce((sum, { name, count }) => sum + (SPARE_BLOCKS.includes(name) ? count : 0), 0);
  }

  press(keys: Keys): void {
    for (const key of ['forward', 'jump', 'sprint', 'sneak'] as const) this.mfBot.setControlState(key, keys[key]);
  }

  look(yaw: number, pitch: number): void { void this.mfBot.look(yaw, pitch, true); }

  async dig(cell: Vec3): Promise<void> {
    const block = this.mfBot.blockAt(cell);
    if (!block) return;
    const { tool } = this.bestToolFor(block.stateId!, this.tools());
    if (tool && this.mfBot.heldItem?.type !== tool.type) await this.mfBot.equip(tool, 'hand');
    await this.mfBot.dig(block, true);
  }

  stopDigging(): void { this.mfBot.stopDigging(); }

  async place(cell: Vec3, against: Vec3): Promise<void> {
    const items = this.mfBot.inventory.items();
    const spare = SPARE_BLOCKS.map(name => items.find(item => item.name === name)).find(Boolean);
    const support = this.mfBot.blockAt(against);
    if (!spare || !support) throw new Error('Nothing to place');
    if (this.mfBot.heldItem?.type !== spare.type) await this.mfBot.equip(spare, 'hand');
    const face = cell.minus(against);
    await this.mfBot.lookAt(against.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5)), true);
    // The server refuses a block where it still believes the body to be, and only hears about a tick after it
    await new Promise<void>(resolve => this.mfBot.once('physicsTick', () => { setImmediate(resolve); }));
    const { _placeBlockWithOptions: place } = this.mfBot as unknown as {
      _placeBlockWithOptions(reference: unknown, face: Vec3, options: object): Promise<void>;
    };
    const placing = place(support, face, { swingArm: 'right', forceLook: 'ignore' });
    placing.catch(() => {}); // when it answers after the time is up
    let timer: NodeJS.Timeout | undefined;
    const refusal = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Block refused')), PLACE_TIMEOUT_MS);
    });
    await Promise.race([placing, refusal]).finally(() => clearTimeout(timer));
  }

  private tools(): Item[] { return this.mfBot.inventory.items().filter(({ name }) => /_(pickaxe|axe|shovel|hoe)$|^shears$/.test(name)); }

  private bestToolFor(state: number, tools: Item[]): { tool: Item | null; ticks: number } {
    const block = this.Block.fromStateId(state, 0) as unknown as {
      diggable: boolean;
      digTime(tool: number | null, creative: boolean, inWater: boolean, notOnGround: boolean, enchantments: unknown[], effects: object): number;
    };
    let best: { tool: Item | null; ticks: number } = { tool: null, ticks: Infinity };
    if (!block.diggable) return best;
    for (const tool of [null, ...tools]) {
      const ticks = Math.ceil(block.digTime(tool?.type ?? null, false, false, false, tool?.enchants ?? [], {}) / TICK_MS);
      if (ticks < best.ticks) best = { tool, ticks };
    }
    return best;
  }
}

/** Keeps a distance from monsters: a longer way around is better than a fight. */
export function wary(mfBot: MineflayerBot, rules: Rules): Rules {
  let mobs: Vec3[] = [];
  let seenAt = 0;
  const look = (): Vec3[] => {
    if (Date.now() - seenAt > TICK_MS * LONGEST_NAP) {
      seenAt = Date.now();
      mobs = Object.values(mfBot.entities).filter(({ name }) => HOSTILE_MOBS.has(name ?? '')).map(({ position }) => position);
    }
    return mobs;
  };
  return {
    mayBreak: (x, y, z) => rules.mayBreak(x, y, z),
    mayPlace: (x, y, z) => rules.mayPlace(x, y, z),
    mayEnter: (x, y, z) => rules.mayEnter(x, y, z),
    penalty: (x, y, z) => look().reduce((sum, mob) => {
      const distance = Math.hypot(mob.x - x, mob.y - y, mob.z - z);
      return distance < MOB_RANGE ? sum + MOB_FEAR * (1 - distance / MOB_RANGE) : sum;
    }, rules.penalty(x, y, z)),
  };
}

/** The legs of a bot: one walker for as long as it is connected. */
export class Legs {
  readonly walker: Walker;
  private settle: ((hasArrived: boolean) => void) | null = null;

  constructor(private readonly mfBot: MineflayerBot, rules: Rules = NO_RULES) {
    const Block = require('prismarine-block')(mfBot.registry) as BlockClass;
    this.walker = new Walker(new GameBody(mfBot, Block), Block, wary(mfBot, rules));
    mfBot.on('physicsTick', () => this.tick());
    mfBot.on('death', () => this.stop());
    mfBot.once('end', () => this.stop());
  }

  /** Whether it got there. A new destination, or a stop, leaves the one before unanswered for. */
  goTo(destination: Destination): Promise<boolean> {
    this.stop();
    this.walker.goTo(destination);
    return new Promise(resolve => { this.settle = resolve; });
  }

  stop(): void {
    if (!this.settle) return;
    this.walker.stop();
    this.finish(false);
  }

  private tick(): void {
    if (!this.settle) return;
    const progress = this.walker.tick();
    if (progress === 'arrived' || progress === 'noPath') this.finish(progress === 'arrived');
  }

  private finish(hasArrived: boolean): void {
    const { settle } = this;
    this.settle = null;
    settle?.(hasArrived);
  }
}
