import { Bot as MineflayerBot } from 'mineflayer';
import { Entity } from 'prismarine-entity';

const MATERIALS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];

const WEAPONS = [
  ...MATERIALS.map(m => `${m}_sword`),
  ...MATERIALS.map(m => `${m}_axe`),
  // Three times what a fist does
  ...MATERIALS.map(m => `${m}_pickaxe`),
  ...MATERIALS.map(m => `${m}_shovel`),
];

/** Since 1.9 a swing only deals full damage after the weapon recharges. */
export function attackDelayMs(mfBot: MineflayerBot): number {
  const held = mfBot.heldItem?.name ?? '';
  if (held.endsWith('_sword')) return 650;
  if (held.endsWith('_axe')) return 1250;
  if (held.endsWith('_pickaxe') || held.endsWith('_shovel')) return 900;
  return 520; // whoever was just hit takes nothing for half a second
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

/** Hits the target if it is within reach and the weapon has recharged. Safe to call every tick. */
export function swingAt(mfBot: MineflayerBot, target: Entity): void {
  if (Date.now() < (nextSwingAt.get(mfBot) ?? 0)) return;
  if (target.position.distanceTo(mfBot.entity.position) > MELEE_RANGE) return;
  nextSwingAt.set(mfBot, Infinity); // until this swing is over
  const swing = async (): Promise<void> => {
    await equipBestWeapon(mfBot);
    await mfBot.lookAt(target.position.offset(0, (target.height ?? 1.8) * 0.8, 0), true);
    mfBot.attack(target);
  };
  swing().catch(() => {}).finally(() => nextSwingAt.set(mfBot, Date.now() + attackDelayMs(mfBot)));
}
