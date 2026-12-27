import { Bot as MineflayerBot } from 'mineflayer';

const MATERIALS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];

const WEAPONS = [
  ...MATERIALS.map(m => `${m}_sword`),
  ...MATERIALS.map(m => `${m}_axe`),
];

/** Since 1.9 a swing only deals full damage after the weapon recharges. */
export function attackDelayMs(mfBot: MineflayerBot): number {
  const held = mfBot.heldItem?.name ?? '';
  if (held.endsWith('_sword')) return 650;
  if (held.endsWith('_axe')) return 1250;
  if (held.endsWith('_pickaxe') || held.endsWith('_shovel')) return 900;
  return 300;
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
