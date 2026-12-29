import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { BaseSite, isInMoat, MOAT_DEPTH } from '../../../domain/value-objects/BasePlan';
import { catchSpot, channelBy, killRoom, killWindow, ledge, springSpot } from '../../../domain/value-objects/Waterworks';
import { WATER_LOST } from '../../../ipc/messages';
import { MetaStore } from '../BotMeta';
import { isMoat } from '../sites';
import { HOSTILE_MOBS } from './constants';
import { lightUp } from './lighting';
import { goTo, runtimeOf, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { fillCell, isSolid } from './placement';
import { openingsAround, sealAround } from './sealing';
import type { TravelBehavior } from './TravelBehavior';
import { swingAt } from './weapons';

const SLAB = 'cobblestone_slab';
const WATER_RANGE = 96;
const WAYS_TO_WATER = 5;
const NEAR_HOME = 24;
const WALK_MS = 4_000;
const CLIMB_OUT_MS = 40_000;
/** The current takes about this long to bring somebody from the gates. */
const KILLING_MS = 90_000;
const QUIET_MS = 3_000;
const COLLECTING_MS = 2_500;
const REACH = 6;

/** The current at the bottom of the moat, and the room where it brings everything to. */
export class WaterBehavior {
  constructor(private readonly travel: TravelBehavior) {}

  /** Digs the room and the channel and pours the water. Goes on from where whoever came before stopped. */
  async flood(domainBot: Bot, site: BaseSite): Promise<void> {
    const mfBot = this.require(domainBot);
    await this.digRoom(mfBot, site.center);
    if (!await this.shutWindow(mfBot, site.center)) throw new Error('The window over the moat cannot be closed');
    if (holesInChannel(mfBot, site.center) > 0) await this.inMoat(mfBot, site, () => this.digChannel(mfBot, site.center));
    if (!isSource(mfBot, springSpot(site.center))) {
      await this.fetchWater(domainBot, site.center);
      // Never into a channel with a hole: it would all go down a cave
      if (holesInChannel(mfBot, site.center) > 0) throw new Error(WATER_LOST);
      await this.inMoat(mfBot, site, () => this.pour(mfBot, springSpot(site.center)));
    }
    console.log(`[Base] ${domainBot.username}: the water runs around the base`);
  }

  /**
   * Once around the bottom for the earth and stone left from digging, which the
   * wall is made of. Only with the ladders up, and never next to a monster.
   */
  async sweep(domainBot: Bot, site: BaseSite): Promise<void> {
    const mfBot = this.require(domainBot);
    const isIn = (e: Entity) => e.isValid !== false && isInMoat(site, e.position.floored());
    const isLeft = (e: Entity) => e.name === 'item' && isIn(e);
    const isTaken = () => Object.values(mfBot.entities).some(e => HOSTILE_MOBS.has(e.name ?? '') && isIn(e));
    const count = () => mfBot.inventory.items().reduce((sum, item) => sum + item.count, 0);
    if (isTaken() || !Object.values(mfBot.entities).some(isLeft)) return;

    const before = count();
    await this.inMoat(mfBot, site, async () => {
      const start = mfBot.entity.position;
      const spots = ledge(site.center);
      const nearest = spots.reduce((best, spot, i) => (spot.distanceTo(start) < spots[best].distanceTo(start) ? i : best), 0);
      for (const spot of [...spots.slice(nearest), ...spots.slice(0, nearest)]) {
        if (isTaken() || mfBot.inventory.emptySlotCount() === 0) return;
        if (!await walkTo(mfBot, spot)) return; // both sides of the moat are within reach from there
      }
    });
    console.log(`[Base] ${domainBot.username}: ${count() - before} blocks picked up in the moat`);
  }

  /** Kills through the window what the water brought and, with nobody left, goes in for what they dropped. */
  async harvest(domainBot: Bot, site: BaseSite): Promise<void> {
    const mfBot = this.require(domainBot);
    const rooms = killRoom(site.center);
    const { x, y, z } = rooms[rooms.length - 1].feet;
    if (!await goTo(mfBot, new goals.GoalBlock(x, y, z), 40_000)) throw new Error('Could not get to the window of the moat');

    const caught = (): Entity[] => Object.values(mfBot.entities).filter(e => HOSTILE_MOBS.has(e.name ?? '')
      && e.isValid !== false && isInMoat(site, e.position.floored()) && e.position.distanceTo(mfBot.entity.position) < REACH);
    let kills = 0;
    const onDead = (entity: Entity): void => { if (entity.position.distanceTo(mfBot.entity.position) < REACH) kills++; };
    mfBot.on('entityDead', onDead);
    const deadline = Date.now() + KILLING_MS;
    let quietSince = Date.now();
    while (Date.now() < deadline && Date.now() - quietSince < QUIET_MS) {
      throwIfCancelled(mfBot);
      const [nearest] = caught().sort((a, b) => distance(mfBot, a) - distance(mfBot, b));
      if (nearest) {
        quietSince = Date.now();
        swingAt(mfBot, nearest);
      }
      await sleep(50);
    }
    mfBot.removeListener('entityDead', onDead);
    if (caught().length === 0) await this.collect(mfBot, site.center);
    console.log(`[Base] ${domainBot.username}: ${kills} killed at the window of the moat`);
    if (!isSource(mfBot, springSpot(site.center)) || holesInChannel(mfBot, site.center) > 0) throw new Error(WATER_LOST);
  }

  private async digRoom(mfBot: MineflayerBot, center: Vec3): Promise<void> {
    const places = killRoom(center);
    const own = [...places.flatMap(place => place.cells), ...killWindow(center)];
    const isOwn = (cell: Vec3) => cell.y >= center.y || own.some(other => other.equals(cell));
    let from = center.offset(2, 0, places[0].feet.z - center.z);
    for (const { feet, cells } of places) {
      const work = cells.filter(cell => isSolid(mfBot.blockAt(cell)));
      if (work.length > 0 || openingsAround(mfBot, cells, isOwn).length > 0) {
        if (!await goTo(mfBot, new goals.GoalBlock(from.x, from.y, from.z), 20_000)) throw new Error('Could not get down to the room of the moat');
        await sealAround(mfBot, cells, isOwn);
        for (const cell of work) await dig(mfBot, cell);
        await sealAround(mfBot, cells, isOwn);
      }
      from = feet;
    }
    if (!await goTo(mfBot, new goals.GoalBlock(from.x, from.y, from.z), 20_000)) throw new Error('Could not get down to the room of the moat');
    await lightUp(mfBot);
  }

  /** Leaves the gap a sword goes through. */
  private async shutWindow(mfBot: MineflayerBot, center: Vec3): Promise<boolean> {
    const [slot, lintel] = killWindow(center);
    if (!isSolid(mfBot.blockAt(lintel))) await fillCell(mfBot, lintel);
    const isShut = () => mfBot.blockAt(slot)?.name === SLAB && mfBot.blockAt(slot)!.getProperties().type === 'top';
    if (isShut()) return isSolid(mfBot.blockAt(lintel));
    if (isSolid(mfBot.blockAt(slot))) await dig(mfBot, slot);
    const slab = mfBot.inventory.items().find(item => item.name === SLAB);
    if (!slab || !isSolid(mfBot.blockAt(lintel))) return false;
    await mfBot.equip(slab, 'hand');
    // Against the block over it, or the slab would go on the lower half
    await mfBot.placeBlock(mfBot.blockAt(lintel)!, new Vec3(0, -1, 0)).catch(() => {});
    return isShut();
  }

  /** From the dry ledge, all the way around. Water must not find a way out through an old tunnel or a cave. */
  private async digChannel(mfBot: MineflayerBot, center: Vec3): Promise<void> {
    const start = mfBot.entity.position.floored();
    const spots = ledge(center);
    const nearest = spots.reduce((best, spot, i) => (spot.distanceTo(start) < spots[best].distanceTo(start) ? i : best), 0);
    for (const spot of [...spots.slice(nearest), ...spots.slice(0, nearest)]) {
      const { dig: cells, shell } = channelBy(center, spot);
      if (!await walkTo(mfBot, spot)) throw new Error(`Could not walk along the moat to (${spot.x},${spot.z})`);
      const plug = async () => { for (const cell of shell) if (!isSolid(mfBot.blockAt(cell))) await fillCell(mfBot, cell); };
      await plug(); // while the earth of the channel is still there to put it against
      for (const cell of cells) await dig(mfBot, cell);
      await plug();
    }
    const holes = holesInChannel(mfBot, center);
    if (holes > 0) throw new Error(`The channel of the moat has ${holes} places to finish`);
  }

  /** With none in sight it goes one way after the other, coming back to the base in between. */
  private async fetchWater(domainBot: Bot, center: Vec3): Promise<void> {
    const mfBot = this.require(domainBot);
    if (mfBot.inventory.items().some(item => item.name === 'water_bucket')) return;
    const start = Math.random() * Math.PI * 2;
    for (let way = 0; way < WAYS_TO_WATER; way++) {
      if (waterAround(mfBot).length === 0) {
        const heading = start + (way * Math.PI * 2) / WAYS_TO_WATER;
        await this.travel.scout(domainBot, heading, () => waterAround(mfBot).length > 0).catch(() => throwIfCancelled(mfBot));
      }
      const isFull = await this.fillBucket(mfBot);
      if (mfBot.entity.position.xzDistanceTo(center) > NEAR_HOME) await this.travel.travelTo(domainBot, center, NEAR_HOME);
      if (isFull) return;
    }
    throw new Error('No water to fill the bucket with');
  }

  private async fillBucket(mfBot: MineflayerBot): Promise<boolean> {
    const holds = (name: string) => mfBot.inventory.items().find(item => item.name === name);
    for (const at of waterAround(mfBot).slice(0, 5)) {
      const bucket = holds('bucket');
      if (!bucket) throw new Error('No bucket');
      if (!await goTo(mfBot, new goals.GoalNear(at.x, at.y + 1, at.z, 2), 60_000)) continue;
      await mfBot.equip(bucket, 'hand');
      await mfBot.lookAt(at.offset(0.5, 0.8, 0.5), true);
      mfBot.activateItem();
      await sleep(600);
      if (holds('water_bucket')) return true;
    }
    return false;
  }

  private async pour(mfBot: MineflayerBot, spring: Vec3): Promise<void> {
    if (!await walkTo(mfBot, spring.offset(1, 0, 0))) throw new Error('Could not get to the spring of the moat');
    const bucket = mfBot.inventory.items().find(item => item.name === 'water_bucket');
    if (!bucket) throw new Error('No water in the bucket');
    await mfBot.equip(bucket, 'hand');
    await mfBot.lookAt(spring.offset(0.5, 0, 0.5), true);
    mfBot.activateItem();
    await sleep(600);
    if (!isSource(mfBot, spring)) throw new Error('The water did not stay in the moat');
  }

  /** Jumps down next to the spring, works there and leaves by a ladder. */
  private async inMoat(mfBot: MineflayerBot, { center }: BaseSite, work: () => Promise<void>): Promise<void> {
    const runtime = runtimeOf(mfBot);
    const down = springSpot(center).offset(1, 0, 0);
    const edge = new Vec3(down.x + 1, center.y, down.z);
    // Right on it: the ground out there can be a block higher, and from behind it nobody gets to the moat
    if (!await goTo(mfBot, new goals.GoalXZ(edge.x, edge.z), 60_000)) throw new Error('Could not get to the edge of the moat');
    runtime.workingInMoat = true;
    try {
      await walkTo(mfBot, down);
      if (mfBot.entity.position.y > center.y - MOAT_DEPTH + 0.5) throw new Error('Could not get down into the moat');
      await work();
    } finally {
      runtime.workingInMoat = false; // from here on watchMoat takes it out
      const deadline = Date.now() + CLIMB_OUT_MS;
      while (mfBot.entity.position.y < center.y - 0.5 && Date.now() < deadline && !runtime.cancelled) await sleep(200);
    }
  }

  /** In through the window, to the corner and back, closing it behind. */
  private async collect(mfBot: MineflayerBot, center: Vec3): Promise<void> {
    const runtime = runtimeOf(mfBot);
    const inside = mfBot.entity.position.floored();
    const [slot, lintel] = killWindow(center);
    const corner = catchSpot(center);
    const hasDrops = Object.values(mfBot.entities).some(e => e.name === 'item' && e.position.distanceTo(corner) < 4);
    if (!hasDrops) return;
    runtime.workingInMoat = true;
    try {
      for (const cell of [slot, lintel]) await dig(mfBot, cell);
      await walkTo(mfBot, slot);
      await walkTo(mfBot, new Vec3(corner.x, corner.y, slot.z));
      await walkTo(mfBot, corner);
      await sleep(COLLECTING_MS);
      await walkTo(mfBot, new Vec3(corner.x, corner.y, slot.z));
      await walkTo(mfBot, slot);
      await walkTo(mfBot, inside);
    } finally {
      runtime.workingInMoat = false;
      const isBack = () => !isMoat(mfBot.entity.position.floored());
      if (isBack() && !await this.shutWindow(mfBot, center)) console.warn(`[Base] ${mfBot.username}: the window of the moat stayed open`);
    }
  }

  private require(domainBot: Bot): MineflayerBot {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    return mfBot;
  }
}

function distance(mfBot: MineflayerBot, entity: Entity): number {
  return entity.position.distanceTo(mfBot.entity.position);
}

/** Blocks still to dig or to close for the water to make it all the way around. */
function holesInChannel(mfBot: MineflayerBot, center: Vec3): number {
  return ledge(center).map(spot => channelBy(center, spot)).reduce((sum, { dig: cells, shell }) => sum
    + cells.filter(cell => isSolid(mfBot.blockAt(cell))).length
    + shell.filter(cell => !isSolid(mfBot.blockAt(cell))).length, 0);
}

/** Water under the open sky or in a cave, but never that of the moat. The nearest first. */
function waterAround(mfBot: MineflayerBot): Vec3[] {
  return mfBot.findBlocks({ matching: mfBot.registry.blocksByName.water.id, maxDistance: WATER_RANGE, count: 200 })
    .filter(at => isSource(mfBot, at) && !isMoat(at) && mfBot.blockAt(at.offset(0, 1, 0))?.name === 'air');
}

function isSource(mfBot: MineflayerBot, at: Vec3): boolean {
  const block = mfBot.blockAt(at);
  return block?.name === 'water' && Number(block.getProperties().level) === 0;
}

async function dig(mfBot: MineflayerBot, cell: Vec3): Promise<void> {
  await waitForPeace(mfBot);
  const block = mfBot.blockAt(cell);
  if (!block || !isSolid(block) || !mfBot.canDigBlock(block)) return;
  const tool = mfBot.pathfinder.bestHarvestTool(block);
  if (tool) await mfBot.equip(tool, 'hand');
  await mfBot.dig(block, true).catch(() => {});
}

/** In a straight line and by hand: for the pathfinder the moat is a place to stay out of. */
async function walkTo(mfBot: MineflayerBot, spot: Vec3): Promise<boolean> {
  await waitForPeace(mfBot);
  mfBot.pathfinder.setGoal(null);
  const target = spot.offset(0.5, 0, 0.5);
  // Over it but still falling is not there yet
  const isThere = () => mfBot.entity.position.xzDistanceTo(target) < 0.25 && mfBot.entity.position.y - spot.y < 0.5;
  const deadline = Date.now() + WALK_MS;
  while (!isThere() && Date.now() < deadline) {
    throwIfCancelled(mfBot);
    const { x, z } = target.minus(mfBot.entity.position);
    await mfBot.look(Math.atan2(-x, -z), 0, true);
    mfBot.setControlState('forward', true);
    // Slow, to stop on the spot; but sneaking would keep it from dropping down to it
    mfBot.setControlState('sneak', Math.hypot(x, z) < 0.6 && mfBot.entity.position.y - spot.y < 0.5);
    await sleep(50);
  }
  mfBot.setControlState('forward', false);
  mfBot.setControlState('sneak', false);
  return isThere();
}
