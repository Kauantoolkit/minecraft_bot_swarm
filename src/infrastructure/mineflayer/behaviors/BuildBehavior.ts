import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import type { Item } from 'prismarine-item';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { BaseSite, isInMoat } from '../../../domain/value-objects/BasePlan';
import { basePlan, isReady, judge, laterStageOf, materialFor, Part, Stage, STAGES } from '../../../domain/value-objects/Blueprint';
import { moatBottom } from '../../../domain/value-objects/Waterworks';
import { countWhere } from '../../../domain/value-objects/CarryPolicy';
import type { Inspection } from '../../../ipc/messages';
import { MetaStore } from '../BotMeta';
import { collectDrops } from './drops';
import { applyItem } from './itemUse';
import { goTo, runtimeOf, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { settleHand } from './placement';
import type { ChestSeenFn } from './StorageBehavior';

/** From the eyes to the nearest side of a block, as for any player. */
const REACH = 4.3;
const EYES = 1.62;
const BODY = 0.3;
const HEIGHT = 1.8;
/** How many of the places that need work a path looks at, the nearest first. */
const TARGETS = 24;
const WALK_MS = 25_000;
const STRIKES = 3;
const REST_MS = 20_000;
/** Two at the same block get in the way of each other. */
const ELBOW_ROOM = 3;
/** On top of what the digging takes. */
const ACT_MS = 2_500;
const ANSWER_MS = 200;
/** Taking everything out of a chest. */
const EMPTYING_MS = 15_000;
/** With less room in the bag it takes too many trips. */
const ROOM_TO_EMPTY = 9;
const CENTER_MS = 1_500;
/** Clicking on these opens them. */
const NO_SUPPORT = /chest|crafting_table|furnace|_fence_gate|_trapdoor|ladder|torch/;
/** Stone first where the plan has stone: it is one cell less to change later. */
/** Earth and stone a builder keeps on itself out of what it digs. */
const LOAD = 128;
const GATHERING_MS = 5_000;
const EARTH = ['cobblestone', 'coarse_dirt', 'dirt'];
const AROUND = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].map(([x, y, z]) => new Vec3(x, y, z));
const FACING: Record<string, Vec3> = { east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0), south: new Vec3(0, 0, 1), north: new Vec3(0, 0, -1) };

type Flaw = { part: Part; cell: Vec3; block: Block; stage: Stage };
type Act = 'dig' | 'swap' | 'place' | 'open' | 'plug' | 'empty';

/**
 * Makes a base like its blueprint. There is one loop for everything: see what
 * is different, change what is within reach, walk to the nearest of the rest.
 * What nobody built yet and what a creeper took are the same to it.
 */
export class BuildBehavior {
  constructor(private readonly onChestSeen: ChestSeenFn = () => {}) {}

  /** Null while part of the base is out of sight. */
  inspect(domainBot: Bot, site: BaseSite): Inspection | null {
    const mfBot = this.require(domainBot);
    const found = flawsOf(mfBot, site);
    if (!found) return null;
    const work: Inspection['work'] = {};
    for (const flaw of found) {
      const stage = work[flaw.stage] ??= { cells: 0, items: {} };
      const name = materialFor(flaw.part, flaw.stage);
      stage.cells++;
      if (name !== 'air' && actFor(flaw) !== 'open') stage.items[name] = (stage.items[name] ?? 0) + 1;
    }
    // The springs are there, but the current does not get everywhere
    if (!work.water && !work.moat && !work.waterworks) {
      const dry = moatBottom(site.center).filter(cell => mfBot.blockAt(cell)?.name !== 'water').length;
      if (dry > 0) work.water = { cells: dry, items: {} };
    }
    const standing = (name: string) => basePlan().parts.filter(part => part.name === name && !part.joins).map(part => site.center.plus(part.at))
      .filter(cell => mfBot.blockAt(cell)?.name === name).map(({ x, y, z }) => ({ x, y, z }));
    const litter = Object.values(mfBot.entities).filter(({ name, position }) => name === 'item' && isInMoat(site, position.floored())).length;
    return { work, chests: standing('chest'), furnaces: standing('furnace'), litter };
  }

  /**
   * Works on those stages with what it carries, until there is nothing left it
   * can do. Returns how many cells it changed.
   */
  async build(domainBot: Bot, site: BaseSite, stages: readonly Stage[], isIndoors = false): Promise<number> {
    const mfBot = this.require(domainBot);
    const runtime = runtimeOf(mfBot);
    const strikes = new Map<string, { count: number; until: number }>();
    const isResting = ({ cell }: Flaw) => (strikes.get(cell.toString())?.until ?? 0) > Date.now();
    const strike = ({ cell }: Flaw) => {
      const count = (strikes.get(cell.toString())?.count ?? 0) + 1;
      strikes.set(cell.toString(), { count, until: count >= STRIKES ? Infinity : Date.now() + REST_MS });
    };
    // Once it has begun it goes on: a hole one of the others is about to close is no setback
    const begun = new Set<Stage>();
    let done = 0;
    let failedWalks = 0;
    let hasDug = false;
    try {
      for (;;) {
        await waitForPeace(mfBot);
        const found = flawsOf(mfBot, site);
        if (!found) {
          const { x, y, z } = site.center;
          if (!await goTo(mfBot, new goals.GoalNear(x, y, z, 6), 60_000)) throw new Error('Could not get to the base');
          continue;
        }
        const left = new Set(found.map(({ stage }) => stage));
        // The ladders are the way out of there
        runtime.workingInMoat = !isIndoors && begun.has('waterworks') && stages.some(stage => ['moat', 'waterworks', 'lining', 'water'].includes(stage));
        for (const stage of STAGES) if (isReady(stage, earlier => left.has(earlier))) begun.add(stage);
        const work = found.filter(flaw => stages.includes(flaw.stage) && begun.has(flaw.stage)
          && (!isIndoors || isInside(flaw.part)) && canDo(mfBot, flaw));
        const fresh = work.filter(flaw => !isResting(flaw));
        if (fresh.length === 0) {
          const isWorthWaiting = work.some(({ cell }) => strikes.get(cell.toString())!.until !== Infinity);
          if (!isWorthWaiting) break;
          await sleep(500);
          continue;
        }
        const stage = STAGES.find(name => fresh.some(flaw => flaw.stage === name))!;
        const now = fresh.filter(flaw => flaw.stage === stage);
        const own = now.filter(flaw => !isTakenByOther(mfBot, flaw.cell));
        const next = nearby(mfBot, own.length > 0 ? own : now);
        if (next) {
          if (await this.act(mfBot, next)) { done++; hasDug ||= /dig|swap|empty/.test(actFor(next)); } else strike(next);
          continue;
        }
        if (hasDug) {
          // What the next stages are made of, and it is gone in five minutes. Not from the bottom of a moat with no ladder yet
          hasDug = false;
          const { position } = mfBot.entity;
          if (loadOf(mfBot) < LOAD) await collectDrops(mfBot, position, 5, GATHERING_MS, position.y - 1.5);
          continue;
        }
        const targets = [...(own.length > 0 ? own : now)].sort((a, b) => distanceTo(mfBot, a.cell) - distanceTo(mfBot, b.cell)).slice(0, TARGETS);
        const hasArrived = await goTo(mfBot, new GoalReach(targets, mfBot), WALK_MS);
        if (hasArrived) await standInTheMiddle(mfBot);
        // A walk that leads to no work counts as a failure, or it would be repeated for ever
        if (hasArrived && nearby(mfBot, targets)) failedWalks = 0;
        else {
          targets.forEach(strike);
          if (++failedWalks > 8) break;
        }
      }
    } finally {
      runtime.workingInMoat = false;
    }
    return done;
  }

  /**
   * One change, with a time limit: the answer of the server can get lost, above
   * all when somebody else is faster at the same block. What counts is how the
   * cell is afterwards.
   */
  private async act(mfBot: MineflayerBot, flaw: Flaw): Promise<boolean> {
    const { cell, block } = flaw;
    mfBot.pathfinder.setGoal(null);
    const act = actFor(flaw);
    const digs = act === 'dig' || act === 'swap';
    const tool = digs ? mfBot.pathfinder.bestHarvestTool(block) : null;
    const digMs = digs ? block.digTime(tool?.type ?? null, false, false, false, tool?.enchants ?? []) : 0;
    const work = this.change(mfBot, flaw, act, tool);
    work.catch(() => {});
    await Promise.race([work.catch(() => {}), sleep(digMs + (act === 'empty' ? EMPTYING_MS : ACT_MS))]);
    if (digs && mfBot.targetDigBlock) mfBot.stopDigging();
    throwIfCancelled(mfBot);
    return mfBot.blockAt(cell)?.stateId !== block.stateId;
  }

  private async change(mfBot: MineflayerBot, { cell, part, block, stage }: Flaw, act: Act, tool: Item | null): Promise<void> {
    if (act === 'empty') {
      await this.takeOut(mfBot, cell, block);
    } else if (act === 'dig' || act === 'swap') {
      if (tool) await mfBot.equip(tool, 'hand');
      await mfBot.dig(block, true);
      // At once, or for the others it would be one more hole
      if (act === 'swap') await put(mfBot, cell, part, stage);
    } else if (act === 'open') {
      await mfBot.activateBlock(block);
      await sleep(ANSWER_MS);
    } else {
      await put(mfBot, cell, act === 'plug' ? { ...part, name: 'dirt', properties: {} } : part, stage);
    }
  }

  /** A chest that stands the wrong way. It only goes once there is nothing left in it. */
  private async takeOut(mfBot: MineflayerBot, cell: Vec3, block: Block): Promise<void> {
    const chest = await mfBot.openContainer(block);
    let left = Infinity;
    try {
      for (const { type, count } of chest.containerItems()) {
        if (mfBot.inventory.emptySlotCount() === 0) break;
        await chest.withdraw(type, null, count);
      }
    } catch {
      // It did not fit after all: what counts is what is left
    } finally {
      const items = chest.containerItems();
      left = items.length;
      this.onChestSeen(cell, items.map(({ name, count }) => ({ name, count })), chest.inventoryStart - items.length);
      chest.close();
    }
    if (left === 0) await mfBot.dig(block, true);
  }

  private require(domainBot: Bot): MineflayerBot {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    return mfBot;
  }
}

// ─── What is different ───────────────────────────────────────────────────────

type Column = { getBlockStateId(at: Vec3): number };
const kinds = new Map<number, Block>();

function flawsOf(mfBot: MineflayerBot, { center }: BaseSite): Flaw[] | null {
  const world = mfBot.world as unknown as { getColumn(x: number, z: number): Column | null };
  const flaws: Flaw[] = [];
  const at = new Vec3(0, 0, 0);
  for (const part of basePlan().parts) {
    const cell = center.plus(part.at);
    const column = world.getColumn(cell.x >> 4, cell.z >> 4);
    if (!column) return null;
    const state = column.getBlockStateId(at.set(cell.x & 15, cell.y, cell.z & 15));
    let kind = kinds.get(state);
    if (!kind) kinds.set(state, kind = mfBot.blockAt(cell)!);
    const verdict = judge(part, kind);
    if (verdict === 'right') continue;
    const block = mfBot.blockAt(cell)!;
    flaws.push({ part, cell, block, stage: verdict === 'serves' ? laterStageOf(part) : part.stage });
  }
  return flaws;
}

function isLiquid(block: Block | null): boolean { return block?.name === 'water' || block?.name === 'lava'; }
function isStill(block: Block): boolean { return isLiquid(block) && Number(block.getProperties().level) === 0; }

function actFor({ part, block, stage }: Flaw): Act {
  if (part.name === 'air') return isLiquid(block) ? 'plug' : 'dig';
  if (part.name.endsWith('_trapdoor') && block.name.endsWith('_trapdoor') && block.getProperties().half === part.properties.half) return 'open';
  if (stage !== part.stage) return 'swap';
  if (part.name === 'chest' && block.name === 'chest') return 'empty';
  if (block.boundingBox === 'block' && !isLiquid(block)) return 'dig';
  if (part.name === 'water') return 'place';
  // Grass and snow make way by themselves; a torch or a flower does not
  return block.boundingBox === 'empty' && !isLiquid(block) && !/air|short_grass|^snow$/.test(block.name) ? 'dig' : 'place';
}

function loadOf(mfBot: MineflayerBot): number { return countWhere(mfBot.inventory.items(), name => EARTH.includes(name)); }

function isInside({ at }: Part): boolean { return Math.max(Math.abs(at.x), Math.abs(at.z)) <= 6 && at.y >= -1; }

function itemFor(mfBot: MineflayerBot, part: Part, stage: Stage): Item | undefined {
  const items = mfBot.inventory.items();
  const name = materialFor(part, stage);
  if (name === 'water') return items.find(item => item.name === 'water_bucket');
  if (name === 'dirt') return (part.name === 'dirt' ? [...EARTH].reverse() : EARTH).map(plug => items.find(item => item.name === plug)).find(Boolean);
  const wood = /_(fence_gate|trapdoor)$/.exec(name)?.[0];
  return items.find(item => item.name === name || (wood && item.name.endsWith(wood) && !/iron|copper/.test(item.name)));
}

function canDo(mfBot: MineflayerBot, flaw: Flaw): boolean {
  const { part, cell, block, stage } = flaw;
  switch (actFor(flaw)) {
    case 'open': return true;
    case 'plug': return isStill(block) && !!itemFor(mfBot, { ...part, name: 'dirt' }, stage);
    case 'empty': return mfBot.inventory.emptySlotCount() >= ROOM_TO_EMPTY;
    case 'swap':
    case 'dig': {
      if (stage !== part.stage && !itemFor(mfBot, part, stage)) return false;
      if (!block.diggable) return false;
      return !AROUND.some(side => isLiquid(mfBot.blockAt(cell.plus(side))) && !isInTheWater(part, side));
    }
    default: return !!itemFor(mfBot, part, stage) && !!supportFor(mfBot, cell, part);
  }
}

/** The water of the moat is where it belongs. */
function isInTheWater({ at }: Part, side: Vec3): boolean {
  const next = basePlan().wantedAt(at.plus(side));
  return !!next && next.at.y < 0 && (next.name === 'water' || next.name === 'air');
}

/** The block to click on, and which side of it. */
function supportFor(mfBot: MineflayerBot, cell: Vec3, { at, name, properties, joins }: Part): Vec3 | null {
  const holds = (side: Vec3) => {
    const block = mfBot.blockAt(cell.plus(side));
    return !!block && block.boundingBox === 'block' && !NO_SUPPORT.test(block.name);
  };
  if (joins) {
    const half = mfBot.blockAt(cell.plus(joins).minus(at));
    const own = half?.name === 'chest' ? half.getProperties() : null;
    return own?.type === 'single' && FACING[String(own.facing)].x === 0 ? joins.minus(at) : null;
  }
  if (name === 'torch' && mfBot.blockAt(cell.offset(0, -1, 0))?.name.endsWith('_slab')) return null; // it would fall off
  if (name === 'torch' || name === 'water') return holds(AROUND[0]) ? AROUND[0] : null;
  if (name === 'ladder' || name.endsWith('_trapdoor')) {
    const side = FACING[properties.facing].scaled(-1);
    return holds(side) ? side : null;
  }
  // From above it would go on the lower half, and from below on the upper one
  const wrongSide = name.endsWith('_slab') ? (properties.type === 'top' ? -1 : 1) : 0;
  return AROUND.find(side => (wrongSide === 0 || side.y !== wrongSide) && holds(side)) ?? null;
}

async function put(mfBot: MineflayerBot, cell: Vec3, part: Part, stage: Stage): Promise<void> {
  const item = itemFor(mfBot, part, stage);
  const side = supportFor(mfBot, cell, part);
  if (!item || !side) throw new Error('Nothing to place or to place it on');
  await mfBot.equip(item, 'hand');
  const support = mfBot.blockAt(cell.plus(side))!;
  if (part.name === 'water') {
    await mfBot.lookAt(cell.offset(0.5, 0, 0.5), true);
    applyItem(mfBot);
    await sleep(ANSWER_MS * 3);
    return;
  }
  const { _placeBlockWithOptions: place } = mfBot as unknown as {
    _placeBlockWithOptions(reference: unknown, face: Vec3, options: object): Promise<void>;
  };
  const half = part.properties.type ?? part.properties.half;
  const held = item.count;
  // Crouching, a chest joins the one it is put against instead of opening it
  if (part.joins) mfBot.setControlState('sneak', true);
  // The server turns them by where it last heard the bot was looking
  if (part.name === 'chest' || part.name.endsWith('_fence_gate')) {
    await mfBot.lookAt(cell.offset(0.5, 0, 0.5), true);
    await sleep(ANSWER_MS);
  }
  try {
    await place(support, side.scaled(-1), { swingArm: 'right', half, forceLook: true });
  } finally {
    if (part.joins) mfBot.setControlState('sneak', false);
  }
  await settleHand(mfBot, held);
}

/**
 * The path looks at places from the middle of a cell, so that is where to work
 * from. On the edge a bot also stands on the next block, which nobody can dig then.
 */
async function standInTheMiddle(mfBot: MineflayerBot): Promise<void> {
  const middle = mfBot.entity.position.floored().offset(0.5, 0, 0.5);
  const isThere = () => mfBot.entity.position.xzDistanceTo(middle) < 0.15;
  const until = Date.now() + CENTER_MS;
  try {
    while (!isThere() && Date.now() < until) {
      await mfBot.lookAt(middle.offset(0, EYES, 0), true);
      mfBot.setControlState('sneak', true);
      mfBot.setControlState('forward', true);
      await sleep(50);
    }
  } finally {
    mfBot.setControlState('forward', false);
    mfBot.setControlState('sneak', false);
  }
}

// ─── From where ──────────────────────────────────────────────────────────────

function distanceTo(mfBot: MineflayerBot, cell: Vec3): number { return mfBot.entity.position.distanceTo(cell.offset(0.5, 0.5, 0.5)); }

/** Between the eyes of somebody with the feet there and the nearest point of a block. */
function reachFrom(x: number, y: number, z: number, cell: Vec3): number {
  const gap = (eye: number, low: number) => Math.max(low - eye, 0, eye - low - 1);
  return Math.hypot(gap(x, cell.x), gap(y + EYES, cell.y), gap(z, cell.z));
}

function overlaps(x: number, y: number, z: number, cell: Vec3, height = HEIGHT): boolean {
  return x + BODY > cell.x && x - BODY < cell.x + 1 && z + BODY > cell.z && z - BODY < cell.z + 1 && y + height > cell.y && y < cell.y + 1;
}

/** Whether a flaw can be worked on by somebody standing there. */
function isWorkable(flaw: Flaw, x: number, y: number, z: number): boolean {
  const { cell, part } = flaw;
  if (reachFrom(x, y, z, cell) > REACH) return false;
  const act = actFor(flaw);
  if (act === 'dig' || act === 'swap') return !(cell.y < y && overlaps(x, y - 0.5, z, cell)); // not the ground under the feet
  if (act === 'open' || act === 'empty') return true;
  // A chest turns its front to whoever puts it down
  if (part.name === 'chest' && !part.joins && Math.abs(cell.z + 0.5 - z) < Math.abs(cell.x + 0.5 - x) + 0.5) return false;
  if (part.name !== 'torch' && overlaps(x, y, z, cell)) return false;
  // A gate turns to whoever hangs it
  return !part.name.endsWith('_fence_gate') || Math.abs(cell.x + 0.5 - x) > Math.abs(cell.z + 0.5 - z) + 0.5;
}

/** The first thing to do from here: digging from the top, building from the ground. */
function nearby(mfBot: MineflayerBot, flaws: Flaw[]): Flaw | null {
  const { x, y, z } = mfBot.entity.position;
  if (!mfBot.entity.onGround) return null;
  const others = Object.values(mfBot.entities).filter(e => e !== mfBot.entity && !/^(object|orb|projectile|other)$/.test(e.type) && !/^(item|arrow)$/.test(e.name ?? ''));
  const isFree = ({ cell, part }: Flaw) => part.name === 'air' || part.name === 'torch'
    || !others.some(({ position: at, height }) => overlaps(at.x, at.y, at.z, cell, height));
  const isStoodOn = ({ cell }: Flaw) => others.some(({ type, position: at }) => type === 'player' && cell.y < at.y && overlaps(at.x, at.y - 0.5, at.z, cell));
  const rank = (flaw: Flaw) => {
    const act = actFor(flaw);
    // Water has to be closed before anything next to it is opened
    if (act === 'plug' || (act === 'place' && isLiquid(flaw.block))) return -1_000;
    return act === 'dig' ? -flaw.cell.y - 500 : flaw.cell.y;
  };
  const candidates = flaws.filter(flaw => isWorkable(flaw, x, y, z) && isFree(flaw) && !(/dig|swap/.test(actFor(flaw)) && isStoodOn(flaw)));
  return candidates.sort((a, b) => rank(a) - rank(b) || distanceTo(mfBot, a.cell) - distanceTo(mfBot, b.cell))[0] ?? null;
}

/** Whether another bot is already there, and closer to it. */
function isTakenByOther(mfBot: MineflayerBot, cell: Vec3): boolean {
  const own = distanceTo(mfBot, cell);
  return Object.values(mfBot.entities).some(other => {
    if (other.type !== 'player' || other === mfBot.entity) return false;
    const distance = other.position.distanceTo(cell.offset(0.5, 0.5, 0.5));
    if (distance > ELBOW_ROOM) return false;
    return Math.abs(distance - own) < 0.5 ? (other.username ?? '') < mfBot.username : distance < own;
  });
}

type Cell = Parameters<goals.Goal['isEnd']>[0];

/** Anywhere from where at least one of them can be worked on. */
class GoalReach extends goals.Goal {
  private readonly lowest: number;

  constructor(private readonly targets: Flaw[], private readonly mfBot: MineflayerBot) {
    super();
    this.lowest = targets[0].cell.y - targets[0].part.at.y + basePlan().lowest;
  }

  isEnd({ x, y, z }: Cell): boolean {
    // Half a block at the feet lifts the eyes, and that only brings them closer to what is above
    // From below it would be a tunnel under the base
    return y >= this.lowest && this.targets.some(flaw => isWorkable(flaw, x + 0.5, y, z + 0.5)) && !this.isTaken(x, y, z);
  }

  heuristic({ x, y, z }: Cell): number {
    let best = Infinity;
    for (const { cell } of this.targets) best = Math.min(best, Math.hypot(cell.x - x, cell.y - y, cell.z - z));
    return Math.max(0, best - REACH);
  }

  isValid(): boolean { return true; }
  hasChanged(): boolean { return false; }

  private isTaken(x: number, y: number, z: number): boolean {
    return Object.values(this.mfBot.entities).some(other => other.type === 'player' && other !== this.mfBot.entity
      && Math.abs(other.position.y - y) < 1.5 && Math.hypot(other.position.x - x - 0.5, other.position.z - z - 0.5) < 0.8);
  }
}
