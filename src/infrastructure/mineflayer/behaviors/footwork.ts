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

type Key = 'forward' | 'back' | 'left' | 'right';
const KEYS: Key[] = ['forward', 'back', 'left', 'right'];
/** Ways to give ground without turning the back, the straightest first. The angle is from the way out. */
const RETREATS: Array<{ keys: Key[]; angle: number }> = [
  { keys: ['back'], angle: 0 },
  { keys: ['back', 'left'], angle: Math.PI / 4 },
  { keys: ['back', 'right'], angle: -Math.PI / 4 },
  { keys: ['left'], angle: Math.PI / 2 },
  { keys: ['right'], angle: -Math.PI / 2 },
];

/**
 * How close a mob may come before the bot gives ground: what it walks until the
 * next blow pushes it back. Stepping back from every one ends with the back against a wall.
 */
export function tooCloseAt(ticksToNextBlow: number): number {
  return Math.min(TOO_CLOSE, BITE_RANGE + WALK_PER_TICK * ticksToNextBlow);
}

/** Moves for one tick to stay where the bot reaches the mob and the mob does not reach it. False when it is already there. */
export function keepDistance(mfBot: MineflayerBot, mob: Vec3, tooClose = TOO_CLOSE): boolean {
  const own = mfBot.entity.position;
  const distance = own.xzDistanceTo(mob);
  let pressed: Key[] = [];
  let isStep = false;
  if (distance < tooClose) {
    const away = Math.atan2(own.z - mob.z, own.x - mob.x);
    for (const { keys, angle } of RETREATS) {
      // Facing the mob, its left is counterclockwise seen from above, where z grows to the south
      const ground = groundTowards(mfBot, away + angle);
      if (ground === null) continue;
      pressed = keys;
      isStep = ground > 0;
      break;
    }
  } else if (distance > TOO_FAR) {
    const ground = groundTowards(mfBot, Math.atan2(mob.z - own.z, mob.x - own.x));
    if (ground !== null) pressed = ['forward'];
    isStep = (ground ?? 0) > 0;
  }
  for (const key of KEYS) mfBot.setControlState(key, pressed.includes(key));
  mfBot.setControlState('jump', isStep && pressed.length > 0);
  return pressed.length > 0;
}

export function standStill(mfBot: MineflayerBot): void {
  for (const key of [...KEYS, 'jump'] as const) mfBot.setControlState(key, false);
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

/** How much the ground goes up (1) or down (0, -1) one block that way, or null when it is no place to step. */
function groundTowards(mfBot: MineflayerBot, angle: number): number | null {
  const next = mfBot.entity.position.offset(Math.cos(angle), 0.1, Math.sin(angle)).floored();
  const at = (y: number) => mfBot.blockAt(next.offset(0, y, 0));
  for (let y = -2; y <= 2; y++) if (!at(y) || HARMFUL.test(at(y)!.name)) return null;
  if (isMoat(next) || isNextToMoat(next)) return null;
  if (isSolid(at(1))) return null;
  if (isSolid(at(0))) return isSolid(at(2)) ? null : 1;
  if (isSolid(at(-1))) return 0;
  return isSolid(at(-2)) ? -1 : null;
}
