import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { BaseSite, isInMoat, MOAT_DEPTH } from '../../../domain/value-objects/BasePlan';
import { besideSpring, Catch, CATCHES, catchSpot, killRoom, ledge, moatBottom, springSpots } from '../../../domain/value-objects/Waterworks';
import { MetaStore } from '../BotMeta';
import { isMoat } from '../sites';
import { HOSTILE_MOBS } from './constants';
import { applyItem } from './itemUse';
import { goTo, runtimeOf, sleep, throwIfCancelled, waitForPeace } from './navigation';
import type { TravelBehavior } from './TravelBehavior';
import { isBehindGap, swingThroughGap } from './weapons';

const WATER_RANGE = 96;
const WAYS_TO_WATER = 5;
const NEAR_HOME = 24;
const WALK_MS = 4_000;
const CLIMB_OUT_MS = 40_000;
/** The current takes about this long to bring somebody from the gates. */
const KILLING_MS = 90_000;
const QUIET_MS = 3_000;
const COLLECTING_MS = 2_500;
/** From a spring to the corner where the currents meet. */
const FLOODING_MS = 20_000;
const DRAINING_MS = 8_000;
const REACH = 6;

/** The current at the bottom of the moat, and the room where it brings everything to. */
export class WaterBehavior {
  constructor(private readonly travel: TravelBehavior) {}

  /** Pours the water into the moat, which has to be finished: through a hole it would all go down a cave. */
  async flood(domainBot: Bot, site: BaseSite): Promise<void> {
    const mfBot = this.require(domainBot);
    for (const spring of springSpots(site.center)) {
      if (!isSource(mfBot, spring)) await this.fetchWater(domainBot, site.center);
      else if (dryPlaces(mfBot, site) === 0) continue;
      await this.inMoat(mfBot, site, besideSpring(site.center, spring), async () => {
        // Water that is already running does not look for new ways: it has to start again
        if (isSource(mfBot, spring)) await this.takeBack(mfBot, spring, site.center);
        await this.pour(mfBot, spring, site.center);
      });
    }
    const deadline = Date.now() + FLOODING_MS;
    while (dryPlaces(mfBot, site) > 0 && Date.now() < deadline) await sleep(500);
    if (dryPlaces(mfBot, site) > 0) throw new Error(`The current leaves ${dryPlaces(mfBot, site)} places of the moat dry`);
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
    const isTaken = () => monstersIn(mfBot, site).length > 0;
    const count = () => mfBot.inventory.items().reduce((sum, item) => sum + item.count, 0);
    if (isTaken() || !Object.values(mfBot.entities).some(isLeft)) return;

    const before = count();
    const [entrance] = springSpots(site.center).sort((a, b) => a.distanceTo(mfBot.entity.position) - b.distanceTo(mfBot.entity.position));
    await this.inMoat(mfBot, site, besideSpring(site.center, entrance), async () => {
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

  /** Kills through the gaps of both corners what the water brought and, with nobody left in the moat, goes in for what they dropped. */
  async harvest(domainBot: Bot, site: BaseSite): Promise<void> {
    for (const side of CATCHES) await this.harvestAt(domainBot, site, side);
    for (const side of CATCHES) await this.collect(domainBot, site, side);
  }

  private async harvestAt(domainBot: Bot, site: BaseSite, side: Catch): Promise<void> {
    const mfBot = this.require(domainBot);
    const { x, y, z } = killRoom(site.center, side).slice(-1)[0].feet;
    if (!await goTo(mfBot, new goals.GoalBlock(x, y, z), 40_000)) throw new Error('Could not get to the gap of the moat');
    const corner = catchSpot(site.center, side);

    const caught = (): Entity[] => monstersIn(mfBot, site).filter(e => e.position.distanceTo(mfBot.entity.position) < REACH);
    let kills = 0;
    const onDead = (entity: Entity): void => { if (entity.position.distanceTo(mfBot.entity.position) < REACH) kills++; };
    mfBot.on('entityDead', onDead);
    const deadline = Date.now() + KILLING_MS;
    let quietSince = Date.now();
    try {
      mfBot.setControlState('sneak', true); // it takes the eyes down to the gap
      while (Date.now() < deadline && Date.now() - quietSince < QUIET_MS) {
        throwIfCancelled(mfBot);
        const near = caught();
        if (near.length > 0) quietSince = Date.now();
        const target = near.find(mob => isBehindGap(mfBot, mob));
        if (target) swingThroughGap(mfBot, target);
        else await mfBot.lookAt(corner.offset(0.5, 0, 0.5), true);
        mfBot.setControlState('forward', !target); // up against the slabs
        await sleep(50);
      }
    } finally {
      mfBot.clearControlStates();
      mfBot.removeListener('entityDead', onDead);
    }
    console.log(`[Base] ${domainBot.username}: ${kills} killed through the gap of the moat`);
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
      applyItem(mfBot);
      await sleep(600);
      if (holds('water_bucket')) return true;
    }
    return false;
  }

  private async takeBack(mfBot: MineflayerBot, spring: Vec3, center: Vec3): Promise<void> {
    const beside = besideSpring(center, spring);
    if (!await walkTo(mfBot, beside)) throw new Error('Could not get to the spring of the moat');
    const bucket = mfBot.inventory.items().find(item => item.name === 'bucket');
    if (!bucket) throw new Error('No empty bucket');
    await mfBot.equip(bucket, 'hand');
    await mfBot.lookAt(spring.offset(0.5, 0.5, 0.5), true);
    applyItem(mfBot);
    const deadline = Date.now() + DRAINING_MS;
    while (mfBot.blockAt(beside)?.name === 'water' && Date.now() < deadline) await sleep(200);
    await sleep(DRAINING_MS / 2); // the rest of the way to the first fall
  }

  private async pour(mfBot: MineflayerBot, spring: Vec3, center: Vec3): Promise<void> {
    if (!await walkTo(mfBot, besideSpring(center, spring))) throw new Error('Could not get to the spring of the moat');
    const bucket = mfBot.inventory.items().find(item => item.name === 'water_bucket');
    if (!bucket) throw new Error('No water in the bucket');
    await mfBot.equip(bucket, 'hand');
    await mfBot.lookAt(spring.offset(0.5, 0, 0.5), true);
    applyItem(mfBot);
    await sleep(600);
    if (!isSource(mfBot, spring)) throw new Error('The water did not stay in the moat');
  }

  /** Jumps down from the outer edge next to that place, works there and leaves by a ladder. */
  private async inMoat(mfBot: MineflayerBot, { center }: BaseSite, down: Vec3, work: () => Promise<void>): Promise<void> {
    const runtime = runtimeOf(mfBot);
    const edge = new Vec3(down.x, center.y, down.z + Math.sign(down.z - center.z));
    // Right on it: the ground out there can be a block higher, and from behind it nobody gets to the moat
    if (!await goTo(mfBot, new goals.GoalXZ(edge.x, edge.z), 60_000)) throw new Error('Could not get to the edge of the moat');
    runtime.workingInMoat = true;
    try {
      await walkTo(mfBot, down);
      if (mfBot.entity.position.y > center.y - MOAT_DEPTH + 0.5) throw new Error('Could not get down into the moat');
      await work();
    } finally {
      await this.leaveMoat(mfBot, center);
    }
  }

  /** From here on watchMoat takes it out. */
  private async leaveMoat(mfBot: MineflayerBot, center: Vec3): Promise<void> {
    const runtime = runtimeOf(mfBot);
    runtime.workingInMoat = false;
    const deadline = Date.now() + CLIMB_OUT_MS;
    while (mfBot.entity.position.y < center.y - 0.5 && Date.now() < deadline && !runtime.cancelled) await sleep(200);
  }

  /** Down to the corner from the outer edge right over it, where the current holds what they dropped. */
  private async collect(domainBot: Bot, site: BaseSite, side: Catch): Promise<void> {
    const mfBot = this.require(domainBot);
    const corner = catchSpot(site.center, side);
    const hasDrops = Object.values(mfBot.entities).some(e => e.name === 'item' && e.position.distanceTo(corner) < 4);
    if (!hasDrops || monstersIn(mfBot, site).length > 0) return;
    await this.inMoat(mfBot, site, corner.offset(0, 0, side), async () => {
      await walkTo(mfBot, corner);
      await sleep(COLLECTING_MS);
    });
  }

  private require(domainBot: Bot): MineflayerBot {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    return mfBot;
  }
}

function dryPlaces(mfBot: MineflayerBot, { center }: BaseSite): number {
  return moatBottom(center).filter(cell => mfBot.blockAt(cell)?.name !== 'water').length;
}

function monstersIn(mfBot: MineflayerBot, site: BaseSite): Entity[] {
  return Object.values(mfBot.entities).filter(e => HOSTILE_MOBS.has(e.name ?? '') && e.isValid !== false && isInMoat(site, e.position.floored()));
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
    mfBot.setControlState('jump', spot.y - mfBot.entity.position.y > 0.5); // the bottom goes up in steps towards the springs
    // Slow, to stop on the spot; but sneaking would keep it from dropping down to it
    mfBot.setControlState('sneak', Math.hypot(x, z) < 0.6 && mfBot.entity.position.y - spot.y < 0.5);
    await sleep(50);
  }
  for (const control of ['forward', 'jump', 'sneak'] as const) mfBot.setControlState(control, false);
  return isThere();
}
