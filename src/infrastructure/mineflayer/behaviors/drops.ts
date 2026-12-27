import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { goTo, sleep } from './navigation';

/** Items are picked up on their own at this distance. */
const PICKUP_RANGE = 1.2;

/** Walks over the items lying around a position, until none is left or time runs out. */
export async function collectDrops(mfBot: MineflayerBot, around: Vec3, radius = 5, maxMs = 6_000): Promise<void> {
  const deadline = Date.now() + maxMs;
  const unreachable = new Set<number>();
  await sleep(300); // drops take a moment to appear and to land

  while (Date.now() < deadline) {
    const drop = Object.values(mfBot.entities)
      .filter(e => e.name === 'item' && !unreachable.has(e.id) && e.position.distanceTo(around) < radius)
      .sort((a, b) => a.position.distanceTo(mfBot.entity.position) - b.position.distanceTo(mfBot.entity.position))[0];
    if (!drop) return;

    if (drop.position.distanceTo(mfBot.entity.position) > PICKUP_RANGE) {
      const { x, y, z } = drop.position.floored();
      const reached = await goTo(mfBot, new goals.GoalNear(x, y, z, 1), Math.min(3_000, deadline - Date.now()));
      if (!reached) { unreachable.add(drop.id); continue; }
    }
    await sleep(350);
    if (mfBot.entities[drop.id]) unreachable.add(drop.id);
  }
}
