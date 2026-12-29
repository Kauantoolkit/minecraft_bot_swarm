import { Bot as MineflayerBot, Furnace } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import type { FurnaceLoad } from '../../../ipc/messages';
import { GROUNDS_RADIUS } from '../../../domain/value-objects/BasePlan';
import { MetaStore } from '../BotMeta';
import { Ground, groundAt, hollowsUnder, isOutdoors } from '../surface';
import { goTo, sleep, throwIfCancelled, waitForPeace } from './navigation';
import type { Progress } from './Progress';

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

/** Where the feet go in the middle of a base, and about how many blocks have to be moved for it. */
export interface Place { center: Vec3; cost: number }

/** Ground where a base can be dug, and how much of it is missing, because of caves or sand. */
interface Land extends Ground { hollows: number }

/** Choosing the place for a base, and working at its furnaces. */
export class BaseBehavior {
  /** The flattest dry place around. */
  survey(domainBot: Bot, near: Vec3, isExact: boolean, rejected: Vec3[]): Place | null {
    const mfBot = this.require(domainBot);
    const columns = new Map<string, Land | null>();
    const columnAt = (x: number, z: number): Land | null => {
      const key = `${x},${z}`;
      let column = columns.get(key);
      if (column === undefined) columns.set(key, column = this.landAt(mfBot, x, z));
      return column;
    };

    const spawners = mfBot.findBlocks({ matching: mfBot.registry.blocksByName.spawner.id, maxDistance: SURVEY_RADIUS * 2, count: 16 });
    const places: Place[] = [];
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
    const best = places.reduce<Place | null>((a, b) => (a && a.cost <= b.cost ? a : b), null);
    if (!best) return null; // water all around
    return best;
  }

  /** Null for water, ice over it, land not loaded or the bottom of a chasm. */
  private landAt(mfBot: MineflayerBot, x: number, z: number): Land | null {
    const ground = groundAt(mfBot, x, z);
    if (!ground || ground.isLiquid || !isOutdoors(mfBot, new Vec3(x, ground.y, z), ground)) return null;
    const hollows = hollowsUnder(mfBot, x, ground.y, z, DIGGING_DEPTH);
    return hollows === null ? null : { ...ground, hollows };
  }

  /** Smelts what the bot carries, in all the furnaces at the same time, and waits for it. */
  async smelt(domainBot: Bot, loads: FurnaceLoad[], input: string, fuel: string, progress: Progress): Promise<void> {
    const mfBot = this.require(domainBot);
    const idOf = (name: string) => mfBot.registry.itemsByName[name].id;
    for (const [i, { furnace: at, count, fuelCount }] of loads.entries()) await progress.once(`load ${i}`, async () => {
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
    });
    for (const [i, { furnace: at, count }] of loads.entries()) await progress.once(`empty ${i}`, async () => {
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
    });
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
