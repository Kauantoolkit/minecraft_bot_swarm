import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { isMoat, isNextToMoat } from '../sites';
import { isSolid } from './placement';

/** A player hits from 3 blocks away and a zombie was seen biting from up to 1.8: between the two only the bot hits. */
const TOO_CLOSE = 2.4;
const TOO_FAR = 2.9;
const BITE_RANGE = 1.9;
const WALK_PER_TICK = 0.12;
export const HARMFUL =/water|lava|fire|cactus|magma|berry_bush|cobweb|wither_rose|powder_snow/;

const KEYS = ['forward', 'back', 'left', 'right'] as const;
/** A key counts from this much of the way it pushes, so that two of them make a diagonal. */
const DIAGONAL = 0.38;

/** Going across is what makes an arrow miss and a group bunch up. With APPROACH it comes closer in a curve. */
const CROSSING = 3;
const APPROACH = 1.5;
/** For every radian less between the first of them and the last. */
const GATHERING = 4;
const GATHERING_STEP = 3;
/** Turning back on itself is standing still: only a wall is worth it. */
const KEEP_GOING_AROUND = 2;
const NO_ROOM = 1.2;
const LOOK_AHEAD = [2, 3];
const BITERS = 8;
const BITERS_RANGE = 3.2;
/** Under this there is no going around, as in a tunnel. */
const LEAST_CROSSING = 0.5;
/** Measured running across the arrows: at 12 blocks none hit, at 8 half of them, at 5 all. */
const DODGING_RANGE = 11;
const CHARGE_RANGE = 7;
/** Archers within this arc are one group, and the ones behind are in each other's way. */
const ONE_SIDE = Math.PI / 3;

/**
 * How close a mob may come before the bot gives ground: what it walks until the
 * next blow pushes it back. Stepping back from every one ends with the back against a wall.
 */
export function tooCloseAt(ticksToNextBlow: number): number {
  return Math.min(TOO_CLOSE, BITE_RANGE + WALK_PER_TICK * ticksToNextBlow);
}

export interface Opponent { at: Vec3; shoots: boolean }

/** Who the bot is fighting, the nearest first, and what is around it. */
export interface Ring {
  own: Vec3;
  opponents: readonly Opponent[];
  /** How close the nearest one may come. */
  tooClose: number;
  lastAngle: number | null;
  /** How much the ground goes up that way, or null when it is no place to step. */
  groundTowards(angle: number, distance: number): number | null;
}

export interface Step {
  angle: number;
  climbs: boolean;
  /** With no ground left to give, the way is past all of them, and half way there is the worst place to change its mind. */
  isThrough?: boolean;
}

export const bearing = (from: Vec3, to: Vec3): number => Math.atan2(to.z - from.z, to.x - from.x);

/** The narrowest arc, in radians, with all of them in it. */
export function arcOf(from: Vec3, mobs: readonly Vec3[]): number {
  if (mobs.length < 2) return 0;
  const angles = mobs.map(mob => bearing(from, mob)).sort((a, b) => a - b);
  const gaps = angles.map((angle, i) => (i + 1 < angles.length ? angles[i + 1] : angles[0] + 2 * Math.PI) - angle);
  return 2 * Math.PI - Math.max(...gaps);
}

/**
 * Around all of them. From zombies at the distance where the bot reaches them
 * and they do not reach it. From archers far enough for the arrows to miss, until
 * they are all on one side; close to one there is no dodging, so it goes straight in.
 * Null is to stay: in place, and with no side to go to.
 */
export function stepAround({ own, opponents, tooClose, lastAngle, groundTowards: ground }: Ring): Step | null {
  const [nearest] = opponents;
  if (!nearest) return null;
  const places = opponents.map(({ at }) => at);
  const distance = own.xzDistanceTo(nearest.at);
  const arc = arcOf(own, places);
  const ways = Array.from({ length: HEADINGS }, (_, i) => {
    const angle = (i / HEADINGS) * 2 * Math.PI;
    const crossing = places.reduce((sum, at) => sum + Math.abs(Math.sin(angle - bearing(own, at))), 0) / places.length;
    return { angle, crossing, rise: ground(angle, 1) };
  }).filter(({ rise }) => rise !== null);
  const isNarrow = ways.every(({ crossing }) => crossing < LEAST_CROSSING);
  const isCharging = nearest.shoots && (distance < CHARGE_RANGE || isNarrow);
  let pull = distance > TOO_FAR ? 1 : distance < tooClose ? -1 : 0;
  if (isCharging) pull = distance > BITE_RANGE ? 1 : 0;
  else if (nearest.shoots && arc > ONE_SIDE) pull = distance < DODGING_RANGE ? -1 : 0;
  if (pull === 0 && (isCharging || isNarrow)) return null;
  const towards = ({ angle }: { angle: number }) => Math.cos(angle - bearing(own, nearest.at));
  if (pull < 0 && isNarrow && ways.length > 0 && ways.every(way => towards(way) > 0)) {
    const { angle, rise } = ways.reduce((a, b) => (towards(b) > towards(a) ? b : a));
    return { angle, climbs: rise! > 0, isThrough: true };
  }

  let best: Step | null = null;
  let bestScore = -Infinity;
  for (const { angle, crossing, rise } of ways) {
    const next = own.offset(Math.cos(angle) * GATHERING_STEP, 0, Math.sin(angle) * GATHERING_STEP);
    let score = APPROACH * pull * Math.cos(angle - bearing(own, nearest.at));
    if (!isCharging && !isNarrow) {
      score += CROSSING * crossing + GATHERING * (arc - arcOf(next, places));
      if (lastAngle !== null) score += KEEP_GOING_AROUND * Math.cos(angle - lastAngle);
    }
    for (const ahead of LOOK_AHEAD) if (ground(angle, ahead) === null) score -= NO_ROOM;
    for (const { at, shoots } of opponents) {
      const closeness = 1 - own.xzDistanceTo(at) / BITERS_RANGE;
      if (!shoots && closeness > 0) score -= BITERS * closeness * Math.cos(angle - bearing(own, at));
    }
    if (score <= bestScore) continue;
    bestScore = score;
    best = { angle, climbs: rise! > 0 };
  }
  return best;
}

/** Whether any of them is still ahead that way, or so little behind that it bites whoever turns around. */
export function isAnyAhead(own: Vec3, angle: number, mobs: readonly Vec3[]): boolean {
  return mobs.some(({ x, z }) => (x - own.x) * Math.cos(angle) + (z - own.z) * Math.sin(angle) > -BITE_RANGE);
}

/** Goes one way while looking another. Only looking where it goes it runs. */
export function stepTowards(mfBot: MineflayerBot, { angle, climbs }: Step, facing: number): void {
  const ahead = Math.cos(angle - facing);
  const right = Math.sin(angle - facing);
  mfBot.setControlState('forward', ahead > DIAGONAL);
  mfBot.setControlState('back', ahead < -DIAGONAL);
  mfBot.setControlState('right', right > DIAGONAL);
  mfBot.setControlState('left', right < -DIAGONAL);
  mfBot.setControlState('sprint', ahead > 1 - DIAGONAL);
  mfBot.setControlState('jump', climbs);
}

export function standStill(mfBot: MineflayerBot): void {
  for (const key of [...KEYS, 'jump', 'sprint'] as const) mfBot.setControlState(key, false);
}

const HEADINGS = 16;
const LEG = 5;
/** Further than this from a monster is as good as any other place. */
const FAR_ENOUGH = 16;
/** Wading is slower than a zombie walks. */
const WADING_COST = 6;
const CLIFF_COST = 8;

/** Turning around is running into whoever comes behind. */
const KEEP_GOING = 10;
/** For every block it gets closer to where the bot would rather be. */
const PULL = 0.8;
const RUNNING = 0.05;

/**
 * Where to run to: not only away from the nearest one, but not into the others
 * nor into the water either. Among ways as good, the one that leads `towards`.
 */
export function wayOut(mfBot: MineflayerBot, mobs: Vec3[], distance: number, towards: Vec3 | null = null): Vec3 {
  const own = mfBot.entity.position;
  const { x: vx, z: vz } = mfBot.entity.velocity;
  const speed = Math.hypot(vx, vz);
  const options = Array.from({ length: HEADINGS }, (_, i) => {
    const angle = (i / HEADINGS) * Math.PI * 2;
    let score = speed > RUNNING ? KEEP_GOING * (Math.cos(angle) * vx + Math.sin(angle) * vz) / speed : 0;
    if (towards) {
      const end = own.offset(Math.cos(angle) * distance, 0, Math.sin(angle) * distance);
      score += PULL * (own.xzDistanceTo(towards) - end.xzDistanceTo(towards));
    }
    let height = Math.floor(own.y);
    for (let walked = LEG; walked <= distance; walked += LEG) {
      const at = own.offset(Math.cos(angle) * walked, 0, Math.sin(angle) * walked);
      score += Math.min(FAR_ENOUGH, ...mobs.map(mob => mob.xzDistanceTo(at)));
      const surface = surfaceAt(mfBot, at, height);
      if (!surface || Math.abs(surface.y - height) > LEG) score -= CLIFF_COST;
      else if (HARMFUL.test(surface.name)) score -= WADING_COST;
      height = surface?.y ?? height;
    }
    return { score, at: own.offset(Math.cos(angle) * distance, 0, Math.sin(angle) * distance) };
  });
  return options.reduce((best, option) => (option.score > best.score ? option : best)).at.floored();
}

export function surfaceAt(mfBot: MineflayerBot, at: Vec3, height: number): { y: number; name: string } | null {
  for (let y = height + 8; y >= height - 8; y--) {
    const block = mfBot.blockAt(new Vec3(at.x, y, at.z));
    if (block && !block.name.endsWith('_leaves') && (isSolid(block) || HARMFUL.test(block.name))) return { y: y + 1, name: block.name };
  }
  return null;
}

/** How much the ground goes up (1) or down (0, -1) some blocks that way, or null when it is no place to step. */
export function groundTowards(mfBot: MineflayerBot, angle: number, distance = 1): number | null {
  const next = mfBot.entity.position.offset(Math.cos(angle) * distance, 0.1, Math.sin(angle) * distance).floored();
  const at = (y: number) => mfBot.blockAt(next.offset(0, y, 0));
  if (isMoat(next) || isNextToMoat(next) || isSolid(at(1))) return null;
  const rise = [1, 0, -1].find(up => isSolid(at(up - 1)));
  if (rise === undefined || (rise === 1 && isSolid(at(2)))) return null;
  // What it stands on and what it stands in. The water under the ice is no harm
  const touched = [rise - 1, rise, rise + 1].map(at);
  return touched.every(block => block && !HARMFUL.test(block.name)) ? rise : null;
}
