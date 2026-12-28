import { Bot as MineflayerBot, EquipmentDestination } from 'mineflayer';
import type { Item } from 'prismarine-item';

const MATERIALS = ['netherite', 'diamond', 'iron', 'chainmail', 'golden', 'leather'];
/** Piece, where it goes, and its slot in the inventory window. */
const PIECES: Array<[string, EquipmentDestination, number]> = [
  ['helmet', 'head', 5], ['chestplate', 'torso', 6], ['leggings', 'legs', 7], ['boots', 'feet', 8],
];

const rankOf = (name: string) => MATERIALS.findIndex(material => name.startsWith(material));

/** What the bot has on. The list of what it carries leaves these out. */
export function wornBy(mfBot: MineflayerBot): Item[] {
  return PIECES.map(([, , slot]) => mfBot.inventory.slots[slot]).filter((item): item is Item => !!item);
}

/** Puts on whatever it carries that is better than what it has on. */
export async function wearBestArmor(mfBot: MineflayerBot): Promise<void> {
  for (const [piece, destination, slot] of PIECES) {
    const best = mfBot.inventory.items()
      .filter(item => item.name.endsWith(`_${piece}`) && rankOf(item.name) >= 0)
      .sort((a, b) => rankOf(a.name) - rankOf(b.name))[0];
    const worn = mfBot.inventory.slots[slot];
    if (!best || (worn && rankOf(worn.name) <= rankOf(best.name))) continue;
    await mfBot.equip(best, destination).catch(() => {});
  }
}
