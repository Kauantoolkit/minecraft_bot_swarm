import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { countFood, countWhere, isLog } from '../../../domain/value-objects/CarryPolicy';
import { isKeptFree, isWayIn, siteNear } from '../sites';
import { isNight } from '../../../domain/value-objects/DayCycle';
import { AT_SEA } from '../../../ipc/messages';
import { MetaStore } from '../BotMeta';
import { CraftingBehavior } from './CraftingBehavior';
import { InventoryBehavior } from './InventoryBehavior';
import { MiningBehavior } from './MiningBehavior';
import { climbOut, isInPit } from './climb';
import { collectDrops } from './drops';
import { wayOut } from './footwork';
import { huntersAround, isHunted } from './hunters';
import { reachLand } from './land';
import { digInPeace, goTo, runtimeOf, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { digNiche, FALLING, leaveNiche, Niche } from './niche';
import { fillCell, isSolid, STEPS } from './placement';
import { findRefuge, hasTimeToDig, isStillGood, nearestHole, Refuge, SEAL_BLOCKS, SHELTER_DEPTH } from './refuge';
import { canCut, isAcrossWater, isTaken, isTrunk } from './trees';
import { attackDelayMs, equipBestWeapon } from './weapons';

const ANIMALS = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom']);
const STONE_TOOLS: Array<{ itemName: string; stone: number; sticks: number }> = [
  { itemName: 'stone_sword', stone: 2, sticks: 1 },
  { itemName: 'stone_pickaxe', stone: 3, sticks: 2 },
  { itemName: 'stone_axe', stone: 3, sticks: 2 },
  { itemName: 'stone_shovel', stone: 1, sticks: 2 }, // the moat is mostly earth
];
const WOODEN_PICKAXE = { planks: 3, sticks: 2 };
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const HUNT_RANGE = 80;
/** This far under the base a bot is in the mine. */
const MINE_DEPTH = 4;

const WANDER_CLEARANCE = 40;
const REFUGE_MS = 120_000;
/** Fights interrupt the walk too, so one failure says nothing about the place. */
const REFUGE_TRIES = 3;
const SEARCH_LEG = 50;
/** To notice trees on the horizon. Further than this may not be loaded. */
const FAR_SIGHT = 128;
/** From here on, whoever cuts them finds its own way. */
const CLOSE_TO_WOOD = 24;
const SPARE_STICKS = 4; // two more pickaxes along the way
const PICKAXE_RETRY_MS = 30_000;
const STICKS: Record<string, number> = { iron_pickaxe: 2, iron_sword: 1 };
const TORCHES_PER_STICK = 4;
const LADDERS_AT_ONCE = 3;
const LADDER_STICKS = 7;
const PLANKS: Record<string, number> = { chest: 8, crafting_table: 4 };
const GATE = /^(.+)_fence_gate$/;
const GATE_STICKS = 4;
const GATE_PLANKS = 2;
const TRAPDOOR = /^(.+)_trapdoor$/;
const TRAPDOOR_PLANKS = 3;
const NEEDS_NO_TABLE = new Set(['torch', 'crafting_table']);

const planksOf = (log: string) => log.replace('stripped_', '').replace(/_(log|stem)$/, '_planks');

/** What a bot needs to stay alive on its own: tools, food and a place to spend the night. */
export class SurvivalBehavior {
  private readonly nextPickaxeAt = new WeakMap<MineflayerBot, number>();

  constructor(
    private readonly mining: MiningBehavior,
    private readonly crafting: CraftingBehavior,
    private readonly inventory: InventoryBehavior,
  ) {}

  // ─── Tools ────────────────────────────────────────────────────────────────

  /** Goes from empty hands to stone sword, pickaxe and axe. Resumes from whatever it already has. */
  async gearUp(domainBot: Bot): Promise<void> {
    const mfBot = this.require(domainBot);

    // One that broke its pickaxe usually carries enough stone for another
    const hasStone = this.count(mfBot, 'cobblestone') >= STONE_TOOLS.reduce((total, t) => total + t.stone, 0);
    if (!hasStone && !this.has(mfBot, name => name.endsWith('_pickaxe'))) {
      // All the wood for the stone tools too, in a single visit to the trees
      const stickCount = STONE_TOOLS.reduce((total, t) => total + t.sticks, WOODEN_PICKAXE.sticks + SPARE_STICKS);
      const sticks = Math.max(0, stickCount - this.count(mfBot, 'stick'));
      await this.ensurePlanks(domainBot, this.planksForTable(mfBot) + WOODEN_PICKAXE.planks + Math.ceil(sticks / 4) * 2);
      await this.crafting.craftAll(domainBot, [
        { itemName: 'stick', count: sticks },
        { itemName: 'wooden_pickaxe', count: 1 },
      ], true);
    }

    const missing = STONE_TOOLS.filter(t => !this.has(mfBot, name => name.endsWith(t.itemName.replace('stone', '')) && !name.startsWith('wooden_')));
    if (missing.length === 0) return;

    // All the stone comes from the mine of the base: until there is some, a wooden pickaxe is enough to work there
    if (this.count(mfBot, 'cobblestone') < missing.reduce((total, t) => total + t.stone, 0)) {
      await this.crafting.pickUpTable(domainBot);
      return;
    }

    const sticks = missing.reduce((total, t) => total + t.sticks, SPARE_STICKS) - this.count(mfBot, 'stick');
    const planks = Math.ceil(Math.max(0, sticks) / 4) * 2 + this.planksForTable(mfBot);
    if (planks > 0) await this.ensurePlanks(domainBot, planks);
    await this.crafting.craftAll(domainBot, [
      { itemName: 'stick', count: Math.max(0, sticks) },
      ...missing.map(t => ({ itemName: t.itemName, count: 1 })),
    ]);
    console.log(`[Survival] ${domainBot.username}: geared up`);
  }

  /**
   * Makes another pickaxe on the spot when the last one broke. Without one the
   * bot digs stone by hand, ten times slower, or stays in the hole it is in.
   */
  async replacePickaxe(domainBot: Bot): Promise<void> {
    const mfBot = this.require(domainBot);
    // A wooden one is still good for the stone of the others, which are all made together
    if (this.has(mfBot, name => name.endsWith('_pickaxe'))) return;
    const canMake = this.count(mfBot, 'cobblestone') >= 3 && this.count(mfBot, 'stick') >= 2 && this.count(mfBot, 'crafting_table') > 0;
    if (!canMake || Date.now() < (this.nextPickaxeAt.get(mfBot) ?? 0)) return;
    // Set before crafting, which also waits between steps and would come back here
    this.nextPickaxeAt.set(mfBot, Date.now() + PICKAXE_RETRY_MS);
    await this.crafting.craft(domainBot, 'stone_pickaxe', 1).catch(err => this.rethrowIfCancelled(err));
    console.log(`[Survival] ${domainBot.username}: replaced its pickaxe`);
  }

  /** Makes sure the bot carries a chest. */
  async packChest(domainBot: Bot): Promise<void> {
    const mfBot = this.require(domainBot);
    if (this.count(mfBot, 'chest') > 0) return;
    await this.ensurePlanks(domainBot, PLANKS.chest + this.planksForTable(mfBot));
    await this.crafting.craft(domainBot, 'chest', 1);
  }

  /** Makes something the base needs, with its sticks, planks and table if they are missing. */
  async make(domainBot: Bot, itemName: string, count: number): Promise<void> {
    const mfBot = this.require(domainBot);
    const missing = count - this.count(mfBot, itemName);
    if (missing <= 0) return;
    const gateWood = GATE.exec(itemName)?.[1];
    const sticksUsed = gateWood ? GATE_STICKS * missing
      : itemName === 'torch' ? Math.ceil(missing / TORCHES_PER_STICK)
        : itemName === 'ladder' ? Math.ceil(missing / LADDERS_AT_ONCE) * LADDER_STICKS : STICKS[itemName] ?? 0;
    const sticks = Math.max(0, sticksUsed - this.count(mfBot, 'stick'));
    const table = NEEDS_NO_TABLE.has(itemName) ? 0 : this.planksForTable(mfBot);
    const trapWood = TRAPDOOR.exec(itemName)?.[1];
    const wood = gateWood ?? trapWood;
    const planks = (gateWood ? GATE_PLANKS : trapWood ? TRAPDOOR_PLANKS : PLANKS[itemName] ?? 0) * missing + Math.ceil(sticks / 4) * 2 + table;
    if (planks > 0) await this.ensurePlanks(domainBot, planks, wood && `${wood}_planks`);
    await this.crafting.craftAll(domainBot, [
      { itemName: 'stick', count: sticks },
      { itemName, count: missing },
    ]);
  }

  private planksForTable(mfBot: MineflayerBot): number {
    return this.crafting.hasTable(mfBot) ? 0 : PLANKS.crafting_table;
  }

  /** Walks to where somebody died and picks up what is still there. */
  async recover(domainBot: Bot, at: Vec3): Promise<void> {
    const mfBot = this.require(domainBot);
    if (!await goTo(mfBot, new goals.GoalNear(at.x, at.y, at.z, 3), 60_000)) throw new Error('Could not get to the lost items');
    await collectDrops(mfBot, at, 10, 15_000);
    console.log(`[Survival] ${domainBot.username}: picked up what was lost at ${at}`);
  }

  /** Recipes do not mix wood types, so what counts is the amount of a single type. */
  private async ensurePlanks(domainBot: Bot, needed: number, only?: string): Promise<void> {
    const mfBot = this.require(domainBot);
    let heading = Math.random() * Math.PI * 2;
    for (let attempt = 0; attempt < 8; attempt++) {
      throwIfCancelled(mfBot);
      const totals = new Map<string, { planks: number; logs: number }>();
      for (const item of mfBot.inventory.items()) {
        const wood = isLog(item.name) ? planksOf(item.name) : item.name.endsWith('_planks') ? item.name : null;
        if (!wood || (only && wood !== only)) continue;
        const entry = totals.get(wood) ?? { planks: 0, logs: 0 };
        if (isLog(item.name)) entry.logs += item.count; else entry.planks += item.count;
        totals.set(wood, entry);
      }
      const potential = (e: { planks: number; logs: number }) => e.planks + e.logs * 4;
      const [wood, stock] = [...totals.entries()].sort((a, b) => potential(b[1]) - potential(a[1]))[0] ?? [null, { planks: 0, logs: 0 }];

      if (wood && stock.planks >= needed) return;
      if (wood && potential(stock) >= needed) {
        await this.crafting.craft(domainBot, wood, needed - stock.planks);
        return;
      }

      const logs = Math.ceil((needed - potential(stock)) / 4);
      const preferred = wood ? this.nearestLog(mfBot, name => planksOf(name) === wood) : null;
      const target = preferred ?? this.nearestLog(mfBot, isLog);
      await climbOut(mfBot, mfBot.entity.position);
      if (target) await this.mining.collect(domainBot, target, logs).catch(err => this.rethrowIfCancelled(err));
      else heading = await this.walkOn(mfBot, heading);
    }
    throw new Error('Could not get enough wood');
  }

  /** Walks until there is a tree in sight and returns the kind of wood. */
  async findWood(domainBot: Bot): Promise<string> {
    const mfBot = this.require(domainBot);
    await climbOut(mfBot, mfBot.entity.position);
    let heading = Math.random() * Math.PI * 2;
    for (let leg = 0; leg < 6; leg++) {
      const wood = this.nearestLog(mfBot, isLog);
      if (wood) return wood;
      heading = await this.walkOn(mfBot, heading);
    }
    throw new Error('No wood nearby');
  }

  /** Always the same way, or it would look at the same places again. Turns when something is in front. */
  private async walkOn(mfBot: MineflayerBot, heading: number): Promise<number> {
    const from = mfBot.entity.position.clone();
    const x = Math.floor(from.x + Math.cos(heading) * SEARCH_LEG);
    const z = Math.floor(from.z + Math.sin(heading) * SEARCH_LEG);
    await goTo(mfBot, new goals.GoalNearXZ(x, z, 4), 30_000);
    return mfBot.entity.position.xzDistanceTo(from) > SEARCH_LEG / 2 ? heading : heading + Math.PI / 2;
  }

  seesWood(domainBot: Bot): boolean {
    return this.trees(this.require(domainBot), isLog, FAR_SIGHT).length > 0;
  }

  /** `travel` is for long walks: the trees can be on the horizon, too far for a single path. */
  async walkToWood(domainBot: Bot, travel: (to: Vec3) => Promise<void>): Promise<void> {
    const mfBot = this.require(domainBot);
    const [tree] = this.trees(mfBot, isLog, FAR_SIGHT);
    if (tree && tree.xzDistanceTo(mfBot.entity.position) > CLOSE_TO_WOOD) await travel(tree);
    // With a river in between, those on this side are as good
    if (this.trees(mfBot, isLog).length === 0) throw new Error('No way to the trees');
  }

  private nearestLog(mfBot: MineflayerBot, accepts: (name: string) => boolean): string | null {
    const trees = this.trees(mfBot, accepts).filter(log => canCut(mfBot, log));
    const tree = trees.find(log => !isTaken(mfBot, log)) ?? trees[0];
    return tree ? mfBot.blockAt(tree)!.name : null;
  }

  /** Logs of trees, the nearest first. */
  private trees(mfBot: MineflayerBot, accepts: (name: string) => boolean, range = 64): Vec3[] {
    return mfBot.findBlocks({ matching: b => isLog(b.name) && accepts(b.name), maxDistance: range, count: 256 })
      .filter(log => isTrunk(mfBot, log));
  }

  // ─── Food ─────────────────────────────────────────────────────────────────

  /**
   * Hunts until the bot carries `wanted` food items. With no animals around it
   * goes to `grounds`, and then further and further away from there.
   */
  async hunt(domainBot: Bot, wanted: number, grounds: Vec3): Promise<void> {
    const mfBot = this.require(domainBot);
    const skipped = new Set<number>();
    const startedWith = countFood(mfBot.inventory.items());
    await climbOut(mfBot, grounds); // no animals live in caves

    for (let trips = 0; trips < 3;) {
      throwIfCancelled(mfBot);
      if (countFood(mfBot.inventory.items()) >= wanted) return;
      const prey = Object.values(mfBot.entities)
        .filter(e => e.name && ANIMALS.has(e.name) && !skipped.has(e.id))
        .filter(e => e.position.distanceTo(mfBot.entity.position) < HUNT_RANGE)
        // Going after one in the river costs more than it is worth
        .filter(e => mfBot.blockAt(e.position)?.name !== 'water' && !isAcrossWater(mfBot, e.position))
        .sort((a, b) => a.position.distanceTo(mfBot.entity.position) - b.position.distanceTo(mfBot.entity.position))[0];
      if (!prey) {
        await climbOut(mfBot, grounds);
        const farFromGrounds = mfBot.entity.position.xzDistanceTo(grounds) > HUNT_RANGE;
        if (trips === 0 && farFromGrounds) {
          await goTo(mfBot, new goals.GoalNearXZ(grounds.x, grounds.z, 8), 60_000);
        } else {
          await this.wander(domainBot, grounds, 50 + trips * 30);
        }
        trips++;
        continue;
      }
      if (!(await this.kill(mfBot, prey.id))) skipped.add(prey.id);
    }
    if (countFood(mfBot.inventory.items()) <= startedWith) throw new Error('No animals nearby');
  }

  private async kill(mfBot: MineflayerBot, preyId: number): Promise<boolean> {
    const deadline = Date.now() + 60_000;
    let lastSeen: Vec3 | null = null;
    while (Date.now() < deadline) {
      await waitForPeace(mfBot);
      const prey = mfBot.entities[preyId];
      if (!prey) {
        if (lastSeen) await collectDrops(mfBot, lastSeen);
        return true;
      }
      lastSeen = prey.position.clone();
      if (lastSeen.distanceTo(mfBot.entity.position) > 3) {
        const { x, y, z } = lastSeen.floored();
        // Short legs, because the animal keeps moving
        const from = mfBot.entity.position.clone();
        const near = await goTo(mfBot, new goals.GoalNear(x, y, z, 2), 8_000);
        if (!near && mfBot.entity.position.distanceTo(from) < 4) return false;
        continue;
      }
      await equipBestWeapon(mfBot);
      await mfBot.lookAt(lastSeen.offset(0, (prey.height ?? 1) * 0.6, 0), true);
      mfBot.attack(prey);
      await sleep(attackDelayMs(mfBot));
    }
    return false;
  }

  // ─── Night ────────────────────────────────────────────────────────────────

  /** Digs a hole, closes it on top and stays there until morning. */
  async shelterUntilDay(domainBot: Bot): Promise<void> {
    const mfBot = this.require(domainBot);
    const runtime = runtimeOf(mfBot);
    const inTheDark = () => isNight(mfBot.time.timeOfDay ?? 0);

    let roof: Vec3 | null = null;
    let niche: Niche | null = null;
    for (let attempt = 0; attempt < 5 && !roof && inTheDark(); attempt++) {
      if (!await reachLand(mfBot)) throw new Error(AT_SEA); // no hole to dig there
      await this.leaveBase(mfBot);
      const refuge = await this.reachRefuge(mfBot);
      niche = refuge?.niche ?? null;
      try {
        if (niche) roof = await digNiche(mfBot, niche) && await this.closeOpenings(mfBot) ? niche.ground : null;
        else if (refuge) roof = await this.digIn(mfBot, refuge);
      } finally {
        if (!roof) runtime.sheltered = false;
      }
      if (!roof && isInPit(mfBot)) await climbOut(mfBot, mfBot.entity.position);
      // A random walk with monsters around may well be a walk into them
      if (!roof && !isHunted(mfBot, WANDER_CLEARANCE)) await this.wander(domainBot, mfBot.entity.position, 24);
    }
    if (!roof) {
      if (inTheDark()) throw new Error('Could not dig a shelter');
      return;
    }

    console.log(`[Survival] ${domainBot.username}: sheltered for the night`);
    runtime.sheltered = true;
    try {
      while (inTheDark() && mfBot.health > 0) {
        throwIfCancelled(mfBot);
        // Players see the name of a standing bot through the ground. Every time, because an order clears it
        mfBot.setControlState('sneak', true);
        await this.closeOpenings(mfBot); // a neighbour may have dug through a wall
        if (mfBot.food < 18 || mfBot.health < 14) await this.inventory.eat(domainBot).catch(() => {});
        await sleep(1_000);
      }
    } finally {
      runtime.sheltered = false;
      mfBot.setControlState('sneak', false);
    }
    if (niche) await leaveNiche(mfBot, niche);
    const block = mfBot.blockAt(roof);
    if (block && isSolid(block)) await mfBot.dig(block, true).catch(() => {});
    // Going up on the earth that came out, so no hole is left behind
    const steps = roof.y - Math.floor(mfBot.entity.position.y) + 3;
    for (let i = 0; i < steps && mfBot.entity.position.y < roof.y; i++) {
      await sleep(300); // time to pick up the block of the roof
      await fillCell(mfBot, mfBot.entity.position.floored(), STEPS);
    }
    if (isInPit(mfBot)) await climbOut(mfBot, roof);
    console.log(`[Survival] ${domainBot.username}: left the shelter`);
  }

  /** Nobody digs a hole in the yard or in the mine. */
  private async leaveBase(mfBot: MineflayerBot): Promise<void> {
    const feet = mfBot.entity.position.floored();
    const site = siteNear(feet, HUNT_RANGE);
    if (!site || !isKeptFree(feet)) return;
    const angle = Math.random() * Math.PI * 2;
    const [x, z] = [site.center.x + Math.cos(angle) * 14, site.center.z + Math.sin(angle) * 14];
    await goTo(mfBot, new goals.GoalNear(Math.floor(x), site.center.y, Math.floor(z), 4), 60_000);
  }

  /** Returns the position of the block that closes the hole, or null if it did not work out. */
  private async digIn(mfBot: MineflayerBot, refuge: Refuge): Promise<Vec3 | null> {
    const { ground } = refuge;
    // From here on being quick is the defence: one that stops to fight is caught half way down
    runtimeOf(mfBot).sheltered = true;
    // Digging by hand and not with the pathfinder, which may come in through a wall
    await mfBot.lookAt(ground.offset(0.5, 1, 0.5), true);
    for (let depth = 0; depth < SHELTER_DEPTH; depth++) {
      // While one jump still gets it out. Further down it is quicker to finish
      if (depth < 2 && !hasTimeToDig(mfBot, refuge, depth)) return null;
      await waitForPeace(mfBot);
      const block = mfBot.blockAt(ground.offset(0, -depth, 0));
      if (!block || !mfBot.canDigBlock(block)) return null;
      if (!await digInPeace(mfBot, block).then(() => true, (err: Error) => this.rethrowIfCancelled(err))) return null;
      await sleep(600); // fall and pick up the block, which may become the roof
    }
    if (mfBot.entity.position.floored().y !== ground.y - SHELTER_DEPTH + 1) return null;

    // Not only the roof: a hole with an open wall is no shelter
    return await this.closeOpenings(mfBot) ? ground : null;
  }

  /** Everything a mob could come or shoot through, around the bot and above it. */
  private openingsAround(mfBot: MineflayerBot): Vec3[] {
    const feet = mfBot.entity.position.floored();
    const cells = [feet.offset(0, 2, 0)];
    for (const height of [1, 0]) {
      for (const side of SIDES) cells.push(feet.offset(side.x, height, side.z));
    }
    return cells.filter(cell => !isSolid(mfBot.blockAt(cell)));
  }

  /** Closes the openings around the bot. Returns false when one of them stays open. */
  private async closeOpenings(mfBot: MineflayerBot): Promise<boolean> {
    for (const cell of this.openingsAround(mfBot)) await this.seal(mfBot, cell);

    // A cave beside the bot has nothing to lean a block on: builds that wall up from the floor it stands on
    const feet = mfBot.entity.position.floored();
    for (const side of SIDES) {
      const wall = [-1, 0, 1].map(height => feet.offset(side.x, height, side.z));
      if (wall.slice(1).every(cell => isSolid(mfBot.blockAt(cell)))) continue;
      for (const cell of wall) await this.seal(mfBot, cell);
    }
    return this.openingsAround(mfBot).length === 0;
  }

  /** Puts a block in the cell, against any solid neighbour. */
  private async seal(mfBot: MineflayerBot, cell: Vec3): Promise<void> {
    if (isWayIn(cell)) return; // it would shut everybody else out
    if (isSolid(mfBot.blockAt(cell))) return;
    const items = mfBot.inventory.items();
    const block = items.find(i => SEAL_BLOCKS.includes(i.name) || i.name.endsWith('_planks'))
      // In a doorway sand holds, as long as it has something under it
      ?? (isSolid(mfBot.blockAt(cell.offset(0, -1, 0))) ? items.find(i => FALLING.test(i.name)) : undefined);
    if (!block) return;
    await mfBot.equip(block, 'hand');
    for (const side of [...SIDES, new Vec3(0, -1, 0), new Vec3(0, 1, 0)]) {
      const support = mfBot.blockAt(cell.plus(side));
      if (!support || !isSolid(support)) continue;
      await mfBot.placeBlock(support, side.scaled(-1)).catch(() => {});
      if (isSolid(mfBot.blockAt(cell))) return;
    }
  }

  /**
   * Gets to a place where the bot can dig in before any monster arrives, or
   * returns null when there is none. If the defence takes over on the way, it
   * runs to the same place.
   */
  private async reachRefuge(mfBot: MineflayerBot): Promise<Refuge | null> {
    const runtime = runtimeOf(mfBot);
    const failures = new Map<string, number>();
    let refuge: Refuge | null = null;
    const isAt = ({ ground }: Refuge) => mfBot.entity.position.floored().equals(ground.offset(0, 1, 0));
    const pick = (): Vec3 | null => {
      // The same one while it is good, or the bot turns around at every step
      if (!refuge || !isStillGood(mfBot, refuge)) {
        refuge = findRefuge(mfBot, ground => (failures.get(`${ground}`) ?? 0) >= REFUGE_TRIES);
        if (refuge) console.log(`[Survival] ${mfBot.username}: refuge ${refuge.niche ? 'niche' : 'hole'} at ${refuge.ground}`);
      }
      return refuge?.ground.offset(0, 1, 0) ?? null;
    };
    const isReached = () => !!refuge && isAt(refuge) && hasTimeToDig(mfBot, refuge);
    const fail = (ground: Vec3, times: number) => failures.set(`${ground}`, (failures.get(`${ground}`) ?? 0) + times);
    const skip = () => {
      if (refuge) fail(refuge.ground, REFUGE_TRIES);
      refuge = null;
    };

    const deadline = Date.now() + REFUGE_MS;
    runtime.refuge = { pick, isReached, skip };
    try {
      while (Date.now() < deadline) {
        await waitForPeace(mfBot);
        const spot = pick();
        if (isReached()) return refuge;
        if (!spot) {
          const hunters = huntersAround(mfBot, WANDER_CLEARANCE);
          if (hunters.length === 0) return null;
          const away = wayOut(mfBot, hunters.map(mob => mob.position), 20, nearestHole(mfBot));
          if (!await goTo(mfBot, new goals.GoalNearXZ(away.x, away.z, 4), 10_000, false)) await sleep(250);
          continue;
        }
        const arrived = await goTo(mfBot, new goals.GoalBlock(spot.x, spot.y, spot.z), 20_000, false);
        if (!arrived) fail(spot.offset(0, -1, 0), 1);
      }
      return null;
    } finally {
      runtime.refuge = undefined;
    }
  }

  // ─── Movement ─────────────────────────────────────────────────────────────

  /** Walks to a random point around `home`, to find resources somewhere else. */
  async wander(domainBot: Bot, home: Vec3, radius: number): Promise<void> {
    const mfBot = this.require(domainBot);
    // Points around the base can also be reached through its mine, where there is nothing to see
    if (home.y - mfBot.entity.position.y > MINE_DEPTH) {
      await goTo(mfBot, new goals.GoalNear(home.x, home.y, home.z, 3), 60_000);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const angle = Math.random() * Math.PI * 2;
      const x = Math.floor(home.x + Math.cos(angle) * radius);
      const z = Math.floor(home.z + Math.sin(angle) * radius);
      const from = mfBot.entity.position.clone();
      const arrived = await goTo(mfBot, new goals.GoalNearXZ(x, z, 4), 20_000 + radius * 300);
      // Any real change of place will do
      if (arrived || mfBot.entity.position.distanceTo(from) > radius / 3) return;
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private require(domainBot: Bot): MineflayerBot {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    return mfBot;
  }

  private count(mfBot: MineflayerBot, itemName: string): number {
    return countWhere(mfBot.inventory.items(), name => name === itemName);
  }

  private has(mfBot: MineflayerBot, matches: (name: string) => boolean): boolean {
    return countWhere(mfBot.inventory.items(), matches) > 0;
  }

  private rethrowIfCancelled(err: Error): void {
    if (err.message === 'cancelled') throw err;
  }
}
