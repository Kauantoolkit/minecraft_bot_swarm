import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { digInPeace, goTo, sleep } from './navigation';

/** Items are picked up on their own at this distance. */
const PICKUP_RANGE = 1.2;
/** Above the feet, out of reach without climbing. */
const OVERHEAD = 1.9;
const HAND_OVER_MS = 600;

/** Digs the leaves or the log that keep an item up in a tree, so that it falls. */
async function knockDown(mfBot: MineflayerBot, drop: Vec3): Promise<boolean> {
  if (drop.y < mfBot.entity.position.y + OVERHEAD) return false;
  const support = mfBot.blockAt(drop.offset(0, -0.3, 0));
  if (!support || !/_(leaves|log)$/.test(support.name) || !mfBot.canDigBlock(support)) return false;
  await digInPeace(mfBot, support);
  await sleep(500);
  return true;
}

/** The server hands it over a moment after the bot is there. */
async function waitUntilGone(mfBot: MineflayerBot, id: number): Promise<void> {
  const until = Date.now() + HAND_OVER_MS;
  while (mfBot.entities[id] && Date.now() < until) await sleep(50);
}

/** Walks over the items lying around a position and not below `lowest`, until none is left or time runs out. */
export async function collectDrops(mfBot: MineflayerBot, around: Vec3, radius = 5, maxMs = 6_000, lowest = -Infinity): Promise<void> {
  const deadline = Date.now() + maxMs;
  const unreachable = new Set<number>();
  await sleep(300); // drops take a moment to appear and to land

  while (Date.now() < deadline) {
    const drop = Object.values(mfBot.entities)
      .filter(e => e.name === 'item' && !unreachable.has(e.id) && e.position.y >= lowest && e.position.distanceTo(around) < radius)
      .sort((a, b) => a.position.distanceTo(mfBot.entity.position) - b.position.distanceTo(mfBot.entity.position))[0];
    if (!drop) return;

    if (await knockDown(mfBot, drop.position)) continue;
    // Next to it is often enough and never a dead end; what is left there takes standing on it
    for (const range of [1, 0]) {
      if (!mfBot.entities[drop.id]) break;
      if (drop.position.distanceTo(mfBot.entity.position) > PICKUP_RANGE || range === 0) {
        const { x, y, z } = drop.position.floored();
        if (!await goTo(mfBot, new goals.GoalNear(x, y, z, range), Math.min(3_000, deadline - Date.now()))) break;
      }
      await waitUntilGone(mfBot, drop.id);
    }
    if (mfBot.entities[drop.id]) unreachable.add(drop.id);
  }
}
