import { Bot as MineflayerBot, Furnace } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import type { FurnaceLoad } from '../../../ipc/messages';
import { BaseSite, GROUNDS_RADIUS, isStairCell, YARD_HEIGHT, YARD_RADIUS } from '../../../domain/value-objects/BasePlan';
import { MetaStore } from '../BotMeta';
import { Ground, groundAt, hollowsUnder, isOutdoors } from '../surface';
import { collectDrops } from './drops';
import { goTo, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { clearPlant, fillCell, isSolid } from './placement';

const SURVEY_STEP = 3;
const SURVEY_RADIUS = SURVEY_STEP * 13; // so that the place itself is one of those it looks at
/** Room for the yard, the wall, the moat and a way around them. */
const FLAT_RADIUS = GROUNDS_RADIUS + 1;
const TREE_COST = 3;
/** The first tools, the table and the ladders take about this many trees. */
const TREES_NEEDED = 6;
const WOOD_RANGE = 16;
/** For each block further than that: somebody walks it there and back for every load. */
const WALK_COST = 1.5;
/** The moat with its steps, and the block it stands on. */
const DIGGING_DEPTH = 7;
/** A spawner works with somebody within 16 blocks, day and night. This far, nobody at the base or in its mine wakes it up. */
const SPAWNER_RANGE = 34;
const HAUNTED_COST = 2_000;
const SMELT_MS = 10_000;
const FIXTURES = /chest|crafting_table|furnace|torch/;

/** Ground where a base can be dug, and how much of it is missing because of caves. */
interface Land extends Ground { hollows: number }

/** Building a base: choosing the place, the yard, and what stands in it. */
export class BaseBehavior {
  /** The flattest dry place around. Returns where the feet go in the middle of it. */
  survey(domainBot: Bot, near: Vec3, isExact: boolean, rejected: Vec3[]): Vec3 | null {
    const mfBot = this.require(domainBot);
    const columns = new Map<string, Land | null>();
    const columnAt = (x: number, z: number): Land | null => {
      const key = `${x},${z}`;
      let column = columns.get(key);
      if (column === undefined) columns.set(key, column = this.landAt(mfBot, x, z));
      return column;
    };

    const spawners = mfBot.findBlocks({ matching: mfBot.registry.blocksByName.spawner.id, maxDistance: SURVEY_RADIUS * 2, count: 16 });
    const places: Array<{ center: Vec3; cost: number }> = [];
    for (let dx = -SURVEY_RADIUS; dx <= SURVEY_RADIUS; dx += SURVEY_STEP) {
      for (let dz = -SURVEY_RADIUS; dz <= SURVEY_RADIUS; dz += SURVEY_STEP) {
        const [x, z] = [near.x + dx, near.z + dz];
        if (rejected.some(place => Math.hypot(place.x - x, place.z - z) < FLAT_RADIUS)) continue;
        const area: Land[] = [];
        let isUsable = true;
        for (let ox = -FLAT_RADIUS; ox <= FLAT_RADIUS && isUsable; ox++) {
          for (let oz = -FLAT_RADIUS; oz <= FLAT_RADIUS && isUsable; oz++) {
            const column = columnAt(x + ox, z + oz);
            if (column) area.push(column); else isUsable = false;
          }
        }
        if (!isUsable) continue;
        const level = area.map(c => c.y).sort((a, b) => a - b)[Math.floor(area.length / 2)];
        const work = area.reduce((sum, c) => sum + Math.abs(c.y - level) + (c.hasTree ? TREE_COST : 0) + c.hollows, 0);
        // In water or over a cliff it is the closest place there is
        const isHaunted = spawners.some(at => Math.hypot(at.x - x, at.y - level, at.z - z) < SPAWNER_RANGE);
        const cost = isExact ? Math.hypot(dx, dz) : work + Math.hypot(dx, dz) / 2 + (isHaunted ? HAUNTED_COST : 0);
        places.push({ center: new Vec3(x, level + 1, z), cost });
      }
    }
    // All of the land has been looked at by now, so the trees are known
    const trees = [...columns].filter(([, column]) => column?.hasTree).map(([key]) => key.split(',').map(Number));
    const farFromWood = ({ x, z }: Vec3): number => {
      const distances = trees.map(([tx, tz]) => Math.hypot(tx - x, tz - z)).sort((a, b) => a - b);
      return Math.max(0, (distances[TREES_NEEDED - 1] ?? SURVEY_RADIUS * 2) - WOOD_RANGE);
    };
    if (!isExact) for (const place of places) place.cost += farFromWood(place.center) * WALK_COST;
    const best = places.reduce<{ center: Vec3; cost: number } | null>((a, b) => (a && a.cost <= b.cost ? a : b), null);
    if (!best) return null; // water all around
    console.log(`[Base] ${domainBot.username}: the base goes at ${best.center} (cost ${Math.round(best.cost)})`);
    return best.center;
  }

  /** Null for water, ice over it, land not loaded or the bottom of a chasm. */
  private landAt(mfBot: MineflayerBot, x: number, z: number): Land | null {
    const ground = groundAt(mfBot, x, z);
    if (!ground || ground.isLiquid || !isOutdoors(mfBot, new Vec3(x, ground.y, z), ground)) return null;
    const hollows = hollowsUnder(mfBot, x, ground.y, z, DIGGING_DEPTH);
    return hollows === null ? null : { ...ground, hollows };
  }

  /**
   * Clears what sticks out of the yard and fills its holes. Two bots can do it
   * from opposite ends; each one only does what it still finds undone.
   */
  async levelYard(domainBot: Bot, site: BaseSite, fromEnd: boolean): Promise<void> {
    const mfBot = this.require(domainBot);
    const columns: Vec3[] = [];
    for (let x = -YARD_RADIUS; x <= YARD_RADIUS; x++) {
      for (let z = -YARD_RADIUS; z <= YARD_RADIUS; z++) columns.push(site.center.offset(x, 0, x % 2 ? -z : z));
    }
    if (fromEnd) columns.reverse();

    let previous = Infinity;
    for (;;) {
      const holes = columns.filter(column => this.needsFloor(mfBot, site, column)).length;
      await this.gatherEarth(mfBot, site, holes);
      for (const column of columns) await this.levelColumn(mfBot, site, column);
      const undone = columns.filter(column => !this.isLevel(mfBot, site, column)).length;
      if (undone === 0) break;
      if (undone >= previous) throw new Error(`${undone} columns of the yard cannot be leveled`);
      previous = undone;
    }
    console.log(`[Base] ${domainBot.username}: the yard is level`);
  }

  /** Earth for the holes of the yard, from where the moat is going to be dug anyway. */
  private async gatherEarth(mfBot: MineflayerBot, site: BaseSite, needed: number): Promise<void> {
    const carried = () => mfBot.inventory.items().filter(i => i.name === 'dirt').reduce((sum, i) => sum + i.count, 0);
    for (let along = -YARD_RADIUS; along <= YARD_RADIUS && carried() < needed; along++) {
      for (const cell of [site.center.offset(along, -1, GROUNDS_RADIUS), site.center.offset(along, -1, -GROUNDS_RADIUS)]) {
        throwIfCancelled(mfBot);
        const block = mfBot.blockAt(cell);
        if (carried() >= needed || !block || !/^(dirt|grass_block)$/.test(block.name)) continue;
        if (!await goTo(mfBot, new goals.GoalNear(cell.x, cell.y + 1, cell.z, 2), 10_000)) continue;
        await waitForPeace(mfBot);
        await mfBot.dig(block, true).catch(() => {});
        await collectDrops(mfBot, cell, 3, 2_000);
      }
    }
  }

  private obstaclesIn(mfBot: MineflayerBot, column: Vec3): Vec3[] {
    const cells: Vec3[] = [];
    for (let height = YARD_HEIGHT - 1; height >= 0; height--) {
      const cell = column.offset(0, height, 0);
      const block = mfBot.blockAt(cell);
      if (isSolid(block) && !FIXTURES.test(block!.name)) cells.push(cell);
    }
    return cells;
  }

  private needsFloor(mfBot: MineflayerBot, site: BaseSite, column: Vec3): boolean {
    const floor = column.offset(0, -1, 0);
    return !isSolid(mfBot.blockAt(floor)) && !isStairCell(site, floor);
  }

  private isLevel(mfBot: MineflayerBot, site: BaseSite, column: Vec3): boolean {
    return this.obstaclesIn(mfBot, column).length === 0 && !this.needsFloor(mfBot, site, column);
  }

  private async levelColumn(mfBot: MineflayerBot, site: BaseSite, column: Vec3): Promise<void> {
    throwIfCancelled(mfBot);
    if (mfBot.blockAt(column) && this.isLevel(mfBot, site, column)) return;
    await goTo(mfBot, new goals.GoalNear(column.x, column.y, column.z, 3), 15_000);
    for (const cell of this.obstaclesIn(mfBot, column)) {
      await waitForPeace(mfBot);
      const block = mfBot.blockAt(cell);
      if (!block || !isSolid(block) || !mfBot.canDigBlock(block)) continue;
      const tool = mfBot.pathfinder.bestHarvestTool(block);
      if (tool) await mfBot.equip(tool, 'hand');
      await mfBot.dig(block, true).catch(() => {});
    }
    if (this.needsFloor(mfBot, site, column)) await fillCell(mfBot, column.offset(0, -1, 0));
  }

  /** Puts something the bot carries exactly where the plan says. */
  async placeAt(domainBot: Bot, itemName: string, spot: Vec3, center: Vec3): Promise<void> {
    const mfBot = this.require(domainBot);
    // Never two of the same side by side, so the cell towards the center is always free
    const toCenter = center.minus(spot);
    const beside = Math.abs(toCenter.z) >= Math.abs(toCenter.x)
      ? spot.offset(0, 0, Math.sign(toCenter.z))
      : spot.offset(Math.sign(toCenter.x), 0, 0);

    for (let attempt = 0; attempt < 3; attempt++) {
      if (mfBot.blockAt(spot)?.name === itemName) return;
      if (!await goTo(mfBot, new goals.GoalBlock(beside.x, beside.y, beside.z))) {
        await goTo(mfBot, new goals.GoalNear(spot.x, spot.y, spot.z, 2));
      }
      await waitForPeace(mfBot);
      // Also above it: a chest under a block does not open
      for (const cell of [spot.offset(0, 1, 0), spot]) {
        const inTheWay = mfBot.blockAt(cell);
        if (inTheWay && isSolid(inTheWay)) await mfBot.dig(inTheWay, true).catch(() => {});
      }
      await clearPlant(mfBot, spot);
      const item = mfBot.inventory.items().find(i => i.name === itemName);
      if (!item) throw new Error(`No ${itemName} to place`);
      const ground = mfBot.blockAt(spot.offset(0, -1, 0));
      if (!isSolid(ground)) await fillCell(mfBot, spot.offset(0, -1, 0));
      await mfBot.equip(item, 'hand');
      // The confirmation can be lost even when the block was placed; the next round checks
      await mfBot.placeBlock(mfBot.blockAt(spot.offset(0, -1, 0))!, new Vec3(0, 1, 0)).catch(() => {});
      await sleep(300);
    }
    if (mfBot.blockAt(spot)?.name !== itemName) throw new Error(`Could not place ${itemName} at ${spot}`);
  }

  /** Smelts what the bot carries, in all the furnaces at the same time, and waits for it. */
  async smelt(domainBot: Bot, loads: FurnaceLoad[], input: string, fuel: string): Promise<void> {
    const mfBot = this.require(domainBot);
    const idOf = (name: string) => mfBot.registry.itemsByName[name].id;
    for (const { furnace: at, count, fuelCount } of loads) {
      const furnace = await this.openFurnace(mfBot, at);
      try {
        // Left by somebody who had to go; what does not match would keep the new load out
        if (furnace.outputItem()) await furnace.takeOutput();
        if (furnace.inputItem() && furnace.inputItem().name !== input) await furnace.takeInput();
        if (furnace.fuelItem() && furnace.fuelItem().name !== fuel) await furnace.takeFuel();
        await furnace.putFuel(idOf(fuel), null, fuelCount);
        await furnace.putInput(idOf(input), null, count);
      } finally {
        furnace.close();
      }
    }
    for (const { furnace: at, count } of loads) {
      const furnace = await this.openFurnace(mfBot, at);
      try {
        const deadline = Date.now() + (count + 2) * SMELT_MS;
        while ((furnace.outputItem()?.count ?? 0) < count && Date.now() < deadline) {
          throwIfCancelled(mfBot);
          await sleep(500);
        }
        const output = furnace.outputItem();
        if (!output) throw new Error(`Nothing came out of the furnace from ${input}`);
        await furnace.takeOutput();
        console.log(`[Base] ${domainBot.username}: ${output.count}x ${output.name} out of the furnace`);
      } finally {
        furnace.close();
      }
    }
  }

  private async openFurnace(mfBot: MineflayerBot, at: { x: number; y: number; z: number }): Promise<Furnace> {
    await goTo(mfBot, new goals.GoalNear(at.x, at.y, at.z, 2));
    await waitForPeace(mfBot);
    const block = mfBot.blockAt(new Vec3(at.x, at.y, at.z));
    if (block?.name !== 'furnace') throw new Error('The furnace is gone');
    return mfBot.openFurnace(block);
  }

  private require(domainBot: Bot): MineflayerBot {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    return mfBot;
  }
}
