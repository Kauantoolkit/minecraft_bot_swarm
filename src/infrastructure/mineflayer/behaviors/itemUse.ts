import { Bot as MineflayerBot } from 'mineflayer';

type Hand = 'main' | 'off';

/**
 * Uses what is in a hand towards where the bot looks. activateItem() tells the
 * server that it looks south and level: a bucket misses, a shield covers the wrong side.
 */
export function applyItem(mfBot: MineflayerBot, hand: Hand = 'main'): void {
  const { yaw, pitch } = mfBot.entity;
  mfBot._client.write('use_item', {
    hand: hand === 'off' ? 1 : 0, sequence: 0, rotation: { x: toDegrees(Math.PI - yaw), y: toDegrees(-pitch) },
  });
}

function toDegrees(radians: number): number { return radians * 180 / Math.PI; }
