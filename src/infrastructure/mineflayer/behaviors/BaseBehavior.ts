import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { BaseSite, GROUNDS_RADIUS, isStairCell, YARD_HEIGHT, YARD_RADIUS } from '../../../domain/value-objects/BasePlan';
import { isLog } from '../../../domain/value-objects/CarryPolicy';
import { MetaStore } from '../BotMeta';
import { goTo, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { clearPlant, fillCell, isSolid } from './placement';

const SURVEY_STEP = 3;
const SURVEY_RADIUS = SURVEY_STEP * 13; // so that the place itself is one of those it looks at
/** Room for the yard, the wall, the moat and a way around them. */
const FLAT_RADIUS = GROUNDS_RADIUS + 1;
const TREE_COST = 3;
const SMELT_MS = 10_000;
const FIXTURES = /chest|crafting_table|furnace|torch/;

interface Column { y: number; hasTree: boolean }

/** Building a base: choosing the place, the yard, and what stands in it. */
export class BaseBehavior {
  /** The flattest dry place around. Returns where the feet go in the middle of it. */
  survey(domainBot: Bot, near: Vec3, isExact: boolean): Vec3 | null {
    const mfBot = this.require(domainBot);
    // Whoever picks a place on the map does not say how high it is
    const height = isExact ? Math.floor(mfBot.entity.position.y) : near.y;
    const columns = new Map<string, Column | null>();
    const columnAt = (x: number, z: number): Column | null => {
      const key = `${x},${z}`;
      let column = columns.get(key);
      if (column === undefined) columns.set(key, column = this.surfaceAt(mfBot, x, height, z));
      return column;
    };

    let best: { center: Vec3; cost: number } | null = null;
    for (let dx = -SURVEY_RADIUS; dx <= SURVEY_RADIUS; dx += SURVEY_STEP) {
      for (let dz = -SURVEY_RADIUS; dz <= SURVEY_RADIUS; dz += SURVEY_STEP) {
        const [x, z] = [near.x + dx, near.z + dz];
        const area: Column[] = [];
        let isUsable = true;
        for (let ox = -FLAT_RADIUS; ox <= FLAT_RADIUS && isUsable; ox++) {
          for (let oz = -FLAT_RADIUS; oz <= FLAT_RADIUS && isUsable; oz++) {
            const column = columnAt(x + ox, z + oz);
            if (column) area.push(column); else isUsable = false;
          }
        }
        if (!isUsable) continue;
        const level = area.map(c => c.y).sort((a, b) => a - b)[Math.floor(area.length / 2)];
        const work = area.reduce((sum, c) => sum + Math.abs(c.y - level) + (c.hasTree ? TREE_COST : 0), 0);
        // In water or over a cliff it is the closest place there is
        const cost = isExact ? Math.hypot(dx, dz) : work + Math.hypot(dx, dz) / 2;
        if (!best || cost < best.cost) best = { center: new Vec3(x, level + 1, z), cost };
      }
    }
    if (!best) return null; // water all around
    console.log(`[Base] ${domainBot.username}: the base goes at ${best.center} (cost ${Math.round(best.cost)})`);
    return best.center;
  }

  /** Height of the ground, looking through trees. Null for water or land not loaded. */
  private surfaceAt(mfBot: MineflayerBot, x: number, nearY: number, z: number): Column | null {
    let hasTree = false;
    for (let y = nearY + 20; y >= nearY - 20; y--) {
      const block = mfBot.blockAt(new Vec3(x, y, z));
      if (!block || block.name === 'water' || block.name === 'lava') return null;
      if (isLog(block.name)) { hasTree = true; continue; }
      if (isSolid(block) && !block.name.endsWith('_leaves')) return { y, hasTree };
    }
    return null;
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
      for (const column of columns) await this.levelColumn(mfBot, site, column);
      const undone = columns.filter(column => !this.isLevel(mfBot, site, column)).length;
      if (undone === 0) break;
      if (undone >= previous) throw new Error(`${undone} columns of the yard cannot be leveled`);
      previous = undone;
    }
    console.log(`[Base] ${domainBot.username}: the yard is level`);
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

  /** Smelts what the bot carries and waits for it. */
  async smelt(domainBot: Bot, at: Vec3, input: string, fuel: string, count: number, fuelCount: number): Promise<void> {
    const mfBot = this.require(domainBot);
    await goTo(mfBot, new goals.GoalNear(at.x, at.y, at.z, 2));
    await waitForPeace(mfBot);
    const block = mfBot.blockAt(at);
    if (block?.name !== 'furnace') throw new Error('The furnace is gone');
    const furnace = await mfBot.openFurnace(block);
    try {
      // Left by somebody who had to go; what does not match would keep the new load out
      if (furnace.outputItem()) await furnace.takeOutput();
      if (furnace.inputItem() && furnace.inputItem().name !== input) await furnace.takeInput();
      if (furnace.fuelItem() && furnace.fuelItem().name !== fuel) await furnace.takeFuel();
      const idOf = (name: string) => mfBot.registry.itemsByName[name].id;
      await furnace.putFuel(idOf(fuel), null, fuelCount);
      await furnace.putInput(idOf(input), null, count);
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

  private require(domainBot: Bot): MineflayerBot {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    return mfBot;
  }
}
