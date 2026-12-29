import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { countWhere } from '../../../domain/value-objects/CarryPolicy';
import { GROUNDS_RADIUS } from '../../../domain/value-objects/BasePlan';
import { isBuiltGround, siteNear } from '../sites';
import { SHOOTERS } from './constants';
import { HARMFUL, surfaceAt } from './footwork';
import { huntersAround } from './hunters';
import { Niche, nicheUnder } from './niche';
import { isFree, isSolid } from './placement';

export const SEAL_BLOCKS = ['dirt', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'sandstone', 'red_sandstone'];
export const SHELTER_DEPTH = 3;
/** What leaves something for the roof when dug, by hand or only with a pickaxe. Sand falls on the head. */
const EARTH = /^(dirt|grass_block|podzol|mycelium)$/;
const ROCK = /^(stone|cobblestone|deepslate|cobbled_deepslate|andesite|diorite|granite|sandstone|red_sandstone)$/;
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

const RANGE = 40;
/** Nobody digs in next to a base: the holes and the earth left there end up in everybody's way. */
const HOLES_FROM = GROUNDS_RADIUS + 6;
/** To know which way to run, when there is nothing within range. */
const FAR = 75;
/** Every column near the bot, fewer further out. */
const NEAR = 10;
/** Blocks per second. The bot also runs, and that is the slack. */
const BOT_SPEED = 4.3;
const MOB_SPEED = 2.6;
/** To dig one block, fall and pick it up. */
const SECONDS_PER_BLOCK = 1.5;
const NICHE_SECONDS = 30;
/** Monsters lose sight of the bot at about this distance, so no refuge needs more. */
const LOST_SIGHT = 36;
/** An archer does not have to arrive. */
const SHOT_LENGTH = 15;
/** Room to pass by a monster. */
const BERTH = 3;
const PATH_STEP = 4;
const ROUGH_SECONDS = 3;
const CLIFF = 5;
const TALL_ENOUGH = 10;
const NICHES_TRIED = 60;

/** Where to spend the night: a hole with a roof, or a niche where nothing holds overhead. */
export interface Refuge {
  ground: Vec3;
  niche: Niche | null;
}

/**
 * The refuge the bot is inside of soonest, among those where it gets there and
 * digs in before any monster does, without crossing the way of one.
 */
export function findRefuge(mfBot: MineflayerBot, isSkipped: (ground: Vec3) => boolean): Refuge | null {
  const feet = mfBot.entity.position.floored();
  let best: Refuge | null = null;
  let bestSeconds = Infinity;
  let nichesTried = 0;
  for (const column of columnsAround(feet)) {
    const walk = column.xzDistanceTo(feet) / BOT_SPEED;
    if (walk + digSeconds(false) >= bestSeconds) break; // the rest is further still
    if (!isAhead(mfBot, column, walk, false)) continue;
    const surface = surfaceAt(mfBot, column, feet.y);
    if (!surface || Math.abs(surface.y - feet.y) > TALL_ENOUGH) continue;
    const ground = new Vec3(column.x, surface.y - 1, column.z);
    if (isSkipped(ground) || !isOpenGround(mfBot, ground)) continue;

    const isHole = hasRoof(mfBot, ground) && isEnclosed(mfBot, ground);
    let niche: Niche | null = null;
    if (!isHole) {
      if (walk + digSeconds(true) >= bestSeconds || nichesTried >= NICHES_TRIED || !isAhead(mfBot, ground, walk, true)) continue;
      nichesTried++;
      niche = nicheUnder(mfBot, ground);
      if (!niche) continue;
    }
    const arrival = secondsTo(mfBot, ground);
    if (arrival === null || !isAhead(mfBot, ground, arrival, !!niche)) continue;
    const seconds = arrival + digSeconds(!!niche);
    if (seconds < bestSeconds) {
      best = { ground, niche };
      bestSeconds = seconds;
    }
  }
  return best;
}

/** The nearest place for a hole, monsters or not: where to go around them to. */
export function nearestHole(mfBot: MineflayerBot): Vec3 | null {
  const feet = mfBot.entity.position.floored();
  for (const column of columnsAround(feet, FAR)) {
    const surface = surfaceAt(mfBot, column, feet.y);
    if (!surface) continue;
    const ground = new Vec3(column.x, surface.y - 1, column.z);
    if (isOpenGround(mfBot, ground) && hasRoof(mfBot, ground) && isEnclosed(mfBot, ground)) return ground;
  }
  return null;
}

/** The nearest first. */
function columnsAround(feet: Vec3, range = RANGE): Vec3[] {
  const columns: Vec3[] = [];
  for (let dx = -range; dx <= range; dx++) {
    for (let dz = -range; dz <= range; dz++) {
      const away = Math.max(Math.abs(dx), Math.abs(dz));
      const step = away <= NEAR ? 1 : away <= RANGE ? 2 : 3;
      if (dx % step !== 0 || dz % step !== 0) continue;
      columns.push(feet.offset(dx, 0, dz));
    }
  }
  return columns.sort((a, b) => a.xzDistanceTo(feet) - b.xzDistanceTo(feet));
}

/** Whether a refuge chosen before is still worth running to. */
export function isStillGood(mfBot: MineflayerBot, { ground, niche }: Refuge): boolean {
  if (!isOpenGround(mfBot, ground)) return false;
  const arrival = secondsTo(mfBot, ground);
  return arrival !== null && isAhead(mfBot, ground, arrival, !!niche);
}

/** Whether a bot standing on it can still dig in before anybody comes. */
export function hasTimeToDig(mfBot: MineflayerBot, { ground, niche }: Refuge, blocksDug = 0): boolean {
  return isAhead(mfBot, ground, 0, !!niche, blocksDug);
}

function digSeconds(isNiche: boolean, blocksDug = 0): number {
  return isNiche ? NICHE_SECONDS : (SHELTER_DEPTH - blocksDug) * SECONDS_PER_BLOCK + 0.5;
}

/** Whether everybody is still away when the bot, there after `arrival` seconds, has closed the hole. */
function isAhead(mfBot: MineflayerBot, spot: Vec3, arrival: number, isNiche: boolean, blocksDug = 0): boolean {
  return huntersAround(mfBot, RANGE * 2).every(mob => {
    const lead = Math.min(LOST_SIGHT, digSeconds(isNiche, blocksDug) * MOB_SPEED + BERTH);
    const reach = SHOOTERS.has(mob.name ?? '') ? SHOT_LENGTH : 0;
    // One that is too far to have noticed the bot does not come closer
    const isComing = mob.position.distanceTo(mfBot.entity.position) < LOST_SIGHT;
    return mob.position.xzDistanceTo(spot) - (isComing ? arrival * MOB_SPEED : 0) > Math.max(lead, reach);
  });
}

/** How long the straight way there takes, or null when a monster can cut it. */
function secondsTo(mfBot: MineflayerBot, spot: Vec3): number | null {
  const own = mfBot.entity.position;
  const distance = own.xzDistanceTo(spot);
  const mobs = huntersAround(mfBot, RANGE * 2).map(mob => mob.position);
  let rough = 0;
  let height = Math.floor(own.y);
  for (let walked = PATH_STEP; walked < distance; walked += PATH_STEP) {
    const share = walked / distance;
    const at = new Vec3(own.x + (spot.x - own.x) * share, 0, own.z + (spot.z - own.z) * share);
    const elapsed = walked / BOT_SPEED + rough;
    if (mobs.some(mob => mob.xzDistanceTo(at) - elapsed * MOB_SPEED < BERTH)) return null;
    const surface = surfaceAt(mfBot, at, height);
    if (!surface || Math.abs(surface.y - height) > CLIFF || HARMFUL.test(surface.name)) rough += ROUGH_SECONDS;
    height = surface?.y ?? height;
  }
  return distance / BOT_SPEED + rough;
}

/** Where a hole can start: open above and away from the others. */
function isOpenGround(mfBot: MineflayerBot, ground: Vec3): boolean {
  return !isBuiltGround(ground)
    && !siteNear(ground, HOLES_FROM)
    && isSolid(mfBot.blockAt(ground))
    && isFree(mfBot.blockAt(ground.offset(0, 1, 0)))
    && isFree(mfBot.blockAt(ground.offset(0, 2, 0)))
    && !Object.values(mfBot.entities).some(e => e.type === 'player' && e.id !== mfBot.entity.id
      && e.position.xzDistanceTo(ground.offset(0.5, 0, 0.5)) < 4);
}

/** Whether the bot will have a block to close the hole with by the time it is down there. */
function hasRoof(mfBot: MineflayerBot, ground: Vec3): boolean {
  const items = mfBot.inventory.items();
  if (items.some(item => SEAL_BLOCKS.includes(item.name) || item.name.endsWith('_planks'))) return true;
  const hasPickaxe = items.some(item => item.name.endsWith('_pickaxe'));
  for (let depth = 0; depth < SHELTER_DEPTH; depth++) {
    const name = mfBot.blockAt(ground.offset(0, -depth, 0))?.name ?? '';
    if (EARTH.test(name) || (hasPickaxe && ROCK.test(name))) return true;
  }
  return false;
}

/** Solid earth below and on every side, so the hole has no openings. */
function isEnclosed(mfBot: MineflayerBot, ground: Vec3): boolean {
  // One block goes on top; the others can fill gaps in the walls
  let spare = countWhere(mfBot.inventory.items(), name => SEAL_BLOCKS.includes(name)) - 1;
  for (let depth = 0; depth <= SHELTER_DEPTH; depth++) {
    const level = ground.offset(0, -depth, 0);
    if (!isSolid(mfBot.blockAt(level))) return false;
    if (depth === SHELTER_DEPTH) break;
    for (const side of SIDES) {
      const wall = mfBot.blockAt(level.plus(side));
      if (isSolid(wall)) continue;
      // Water would flood the hole before the bot could close it
      if (!isFree(wall) || spare-- <= 0) return false;
    }
  }
  return true;
}
