import { Bot as MineflayerBot } from 'mineflayer';
import { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';
import { Ground, hasClearLine, Meeting, Pursuer, stepsTo } from '../steering/foresight';
import { isMoat } from '../sites';
import { AERIAL_MOBS, HOSTILE_MOBS, SHOOTERS } from './constants';
import { hasWeapon } from './weapons';

type Registry = { blocksByStateId: Record<number, { name: string; boundingBox: string }> };

/** Monsters notice a player from about this far. */
const NOTICE_RANGE = 35;
/** Places to walk to from where the bot is. Any tunnel has less. */
const OPEN_CELLS = 120;
const MAX_PURSUERS = 8;
const SHOT = 15;
const TICKS_PER_BLOCK = 8;
/** Spiders, and baby zombies, which are half as tall. */
const FAST_TICKS_PER_BLOCK = 5.8;
const BABY_HEIGHT = 1.2;
/** It blows up without touching anybody. */
const CREEPER_REACH = 3;

export const FLEE_HEALTH = 7;
/** How many monsters one bot takes on with bare hands. It also beats two, but not without being hit. */
const FISTS_AGAINST = 1;
/** Measured with a stone sword and no armor: against five zombies it never went under 12 of 20. */
const SWORD_AGAINST = 5;
const HURT_HEALTH = 14;
/** To bring one down, from the first blow to the last. */
const FIST_FIGHT_TICKS = 240;
const SWORD_FIGHT_TICKS = 90;

/** Everybody around that would come after the bot, seen or not: a wall hides them, and does not stop them from knowing the way. */
export function pursuersAround(mfBot: MineflayerBot): Pursuer[] {
  const own = mfBot.entity?.position;
  if (!own) return [];
  const distanceTo = (e: Entity) => e.position.distanceTo(own);
  return Object.values(mfBot.entities)
    .filter(e => HOSTILE_MOBS.has(e.name ?? '') && !AERIAL_MOBS.has(e.name ?? '') && e.isValid !== false && distanceTo(e) < NOTICE_RANGE)
    // What the moat caught stays there
    .filter(e => !isMoat(e.position.floored()))
    .sort((a, b) => distanceTo(a) - distanceTo(b))
    .slice(0, MAX_PURSUERS)
    .map(pursuerFrom);
}

export function pursuerFrom(mob: Entity): Pursuer {
  const name = mob.name ?? '';
  const isFast = name.endsWith('spider') || (mob.height < BABY_HEIGHT && !name.endsWith('spider'));
  return {
    id: mob.id, name, at: mob.position.clone(),
    ticksPerBlock: isFast ? FAST_TICKS_PER_BLOCK : TICKS_PER_BLOCK,
    reach: name === 'creeper' ? CREEPER_REACH : 1,
    shot: SHOOTERS.has(name) ? SHOT : 0,
  };
}

/** The blocks around as they are, for somebody who can neither open a gate nor dig. */
export function groundAround(mfBot: MineflayerBot): Ground {
  const { blocksByStateId } = mfBot.registry as unknown as Registry;
  const at = (x: number, y: number, z: number) =>
    blocksByStateId[mfBot.world.getBlockStateId(new Vec3(x, y, z)) as unknown as number];
  return {
    isOpen: (x, y, z) => { const block = at(x, y, z); return block?.boundingBox === 'empty' && block.name !== 'lava'; },
    isGround: (x, y, z) => at(x, y, z)?.boundingBox === 'block',
  };
}

/** What surrounds a bot, for telling who can get to it. */
export class Surroundings {
  private readonly ground: Ground;
  private readonly steps: Map<string, number>;

  constructor(private readonly mfBot: MineflayerBot, range: number) {
    this.ground = groundAround(mfBot);
    this.steps = stepsTo(this.ground, mfBot.entity.position.floored(), range);
  }

  /** Steps a mob has to take to get to the bot, or Infinity when it cannot, or is further than the range. */
  stepsFrom({ position }: Entity): number {
    const { x, y, z } = position.floored();
    // Half way up a jump, or down a step
    return Math.min(...[0, -1, 1].map(up => this.steps.get(`${x},${y + up},${z}`) ?? Infinity));
  }

  isInLine({ position, height }: Entity): boolean {
    return hasClearLine(this.ground, this.mfBot.entity.position.offset(0, 1.62, 0), position.offset(0, (height ?? 1.8) * 0.8, 0));
  }

  /** With room to run, and not in a tunnel. */
  get isOpen(): boolean { return this.steps.size > OPEN_CELLS; }
}

/** How many of them at once a bot stands up to, as it is now. */
export function standsUpTo(mfBot: MineflayerBot): number {
  if (!hasWeapon(mfBot)) return FISTS_AGAINST;
  return mfBot.health < HURT_HEALTH ? 1 : SWORD_AGAINST;
}

/** Ticks to fight a way through a meeting, or Infinity when it is not worth trying. */
export function priceOfMeeting(mfBot: MineflayerBot, { mobs }: Meeting): number {
  const isArmed = hasWeapon(mfBot);
  const isHopeless = mfBot.health <= FLEE_HEALTH || mobs.length > standsUpTo(mfBot)
    || mobs.some(({ name, shot }) => name === 'creeper' || (shot > 0 && !isArmed));
  return isHopeless ? Infinity : mobs.length * (isArmed ? SWORD_FIGHT_TICKS : FIST_FIGHT_TICKS);
}
