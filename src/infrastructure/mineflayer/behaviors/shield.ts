import { Bot as MineflayerBot } from 'mineflayer';
import type { Item } from 'prismarine-item';

export const OFF_HAND_SLOT = 45;
const OFF_HAND = 1;
/** Out of 336. A blow of a zombie takes 4, and the shield must not break in the middle of a fight. */
const LEAST_LEFT = 50;

export function isWornOut(item: Item): boolean {
  return item.name === 'shield' && item.maxDurability - (item.durabilityUsed ?? 0) < LEAST_LEFT;
}

/** The one in the off hand, if it still takes blows. */
export function shieldOf(mfBot: MineflayerBot): Item | null {
  const held = mfBot.inventory?.slots[OFF_HAND_SLOT];
  return held?.name === 'shield' && !isWornOut(held) ? held : null;
}

/** Up between two blows, and down for each of them: nobody hits from behind a shield. */
export class Shield {
  private isUp = false;

  constructor(private readonly mfBot: MineflayerBot) {}

  raise(): void {
    if (this.isUp || !shieldOf(this.mfBot)) return;
    this.isUp = true;
    const { yaw, pitch } = this.mfBot.entity;
    // activateItem() tells the server that the bot looks south, and the shield only covers the front
    this.mfBot._client.write('use_item', {
      hand: OFF_HAND, sequence: 0, rotation: { x: toDegrees(Math.PI - yaw), y: toDegrees(-pitch) },
    });
  }

  lower(): void {
    if (!this.isUp) return;
    this.isUp = false;
    this.mfBot.deactivateItem();
  }

  /** Dying lets go of it. */
  forget(): void { this.isUp = false; }
}

function toDegrees(radians: number): number { return radians * 180 / Math.PI; }
