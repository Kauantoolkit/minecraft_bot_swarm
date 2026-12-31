import { Bot as MineflayerBot } from 'mineflayer';
import { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';

const MATERIALS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];

const WEAPONS = [
  ...MATERIALS.map(m => `${m}_sword`),
  ...MATERIALS.map(m => `${m}_axe`),
  // Three times what a fist does
  ...MATERIALS.map(m => `${m}_pickaxe`),
  ...MATERIALS.map(m => `${m}_shovel`),
];

const TICK_MS = 50;
/** Swings a second that still deal full damage. The first that matches counts. */
const SPEEDS: Array<[RegExp, number]> = [
  [/_sword$/, 1.6],
  [/^(wooden|stone)_axe$/, 0.8], [/^iron_axe$/, 0.9], [/_axe$/, 1],
  [/_pickaxe$/, 1.2], [/_shovel$/, 1],
];
const FIST_SPEED = 4;
/** Whoever was just hit takes nothing for half a second. The bot hears of it late, and its next blow takes half a tick to get there. */
const IMMUNE_MS = 475;
/** Pushed back and off its feet. */
const THROWN_MS = 400;

/** Since 1.9 a swing only deals full damage after the weapon recharges. The fist takes a quarter of a second. */
export function attackDelayMs(mfBot: MineflayerBot): number {
  return rechargeTicks(mfBot.heldItem?.name) * TICK_MS;
}

export function rechargeTicks(held = ''): number {
  return Math.ceil(20 / (SPEEDS.find(([pattern]) => pattern.test(held))?.[1] ?? FIST_SPEED));
}

/** What the server says about the blows each mob took. */
export class Blows {
  private readonly hurtAt = new WeakMap<Entity, number>();
  private readonly dying = new WeakSet<Entity>();

  constructor(mfBot: MineflayerBot) {
    mfBot.on('entityHurt', mob => { this.hurtAt.set(mob, Date.now()); });
    mfBot.on('entityDead', mob => { this.dying.add(mob); });
  }

  isThrown(mob: Entity): boolean { return this.sinceHurt(mob) < THROWN_MS; }
  /** Until a blow does something to it again. */
  immuneMs(mob: Entity): number { return Math.max(0, IMMUNE_MS - this.sinceHurt(mob)); }
  /** It stays there falling over for a second, in front of the others. */
  isDying(mob: Entity): boolean { return this.dying.has(mob); }

  private sinceHurt(mob: Entity): number { return Date.now() - (this.hurtAt.get(mob) ?? 0); }
}

const blows = new WeakMap<MineflayerBot, Blows>();

export function blowsSeenBy(mfBot: MineflayerBot): Blows {
  if (!blows.has(mfBot)) blows.set(mfBot, new Blows(mfBot));
  return blows.get(mfBot)!;
}

export function hasWeapon(mfBot: MineflayerBot): boolean {
  return mfBot.inventory.items().some(item => WEAPONS.includes(item.name));
}

export async function equipBestWeapon(mfBot: MineflayerBot): Promise<void> {
  const items = mfBot.inventory.items();
  for (const name of WEAPONS) {
    const weapon = items.find(i => i.name === name);
    if (!weapon) continue;
    if (mfBot.heldItem?.name !== name) await mfBot.equip(weapon, 'hand');
    return;
  }
}

const MELEE_RANGE = 3.2;
const nextSwingAt = new WeakMap<MineflayerBot, number>();
const EYES = 1.62;
const SNEAKING_EYES = 1.27;
const ARM = 2.9;

function isLevelWith(mfBot: MineflayerBot, target: Entity): boolean {
  return target.position.distanceTo(mfBot.entity.position) <= MELEE_RANGE;
}

/** What the game asks for: three blocks from the eyes to the nearest part of the body. For somebody sneaking. */
export function isBehindGap(mfBot: MineflayerBot, { position, width = 0.6, height = 1.8 }: Entity): boolean {
  const { x, y, z } = position.minus(mfBot.entity.position.offset(0, SNEAKING_EYES, 0));
  const beyond = (from: number, to: number) => Math.max(from, -to, 0);
  return Math.hypot(beyond(x - width / 2, x + width / 2), beyond(y, y + height), beyond(z - width / 2, z + width / 2)) <= ARM;
}

/** Hits the target if it is within reach and the weapon has recharged. Safe to call every tick. */
export function swingAt(mfBot: MineflayerBot, target: Entity): void {
  if (isLevelWith(mfBot, target)) swing(mfBot, target, () => target.position.offset(0, (target.height ?? 1.8) * 0.8, 0));
}

/** The same through a gap at the height of the eyes, so straight ahead: the library measures from the eyes of somebody standing. */
export function swingThroughGap(mfBot: MineflayerBot, target: Entity): void {
  if (!isBehindGap(mfBot, target)) return;
  swing(mfBot, target, () => new Vec3(target.position.x, mfBot.entity.position.y + EYES, target.position.z));
}

function swing(mfBot: MineflayerBot, target: Entity, aim: () => Vec3): void {
  if (Date.now() < (nextSwingAt.get(mfBot) ?? 0)) return;
  nextSwingAt.set(mfBot, Infinity); // until this swing is over
  const hit = async (): Promise<void> => {
    await equipBestWeapon(mfBot);
    await mfBot.lookAt(aim(), true);
    mfBot.attack(target);
  };
  hit().catch(() => {}).finally(() => nextSwingAt.set(mfBot, Date.now() + attackDelayMs(mfBot)));
}
