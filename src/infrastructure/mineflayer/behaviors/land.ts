import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { goTo } from './navigation';
import { isFree, isSolid } from './placement';

const GROUND = ['grass_block', 'dirt', 'sand', 'stone', 'podzol', 'snow_block'];

/** Swims to the nearest dry land. Returns false when there is none in sight. */
export async function reachLand(mfBot: MineflayerBot): Promise<boolean> {
  const feet = mfBot.entity.position.floored();
  if (isSolid(mfBot.blockAt(feet.offset(0, -1, 0))) && mfBot.blockAt(feet)?.name !== 'water') return true;
  const land = mfBot.findBlocks({
    matching: b => GROUND.includes(b.name),
    maxDistance: 64,
    count: 2_000, // most of what is near a lake is its bottom
  }).find(p => isFree(mfBot.blockAt(p.offset(0, 1, 0))) && isFree(mfBot.blockAt(p.offset(0, 2, 0))));
  return !!land && goTo(mfBot, new goals.GoalBlock(land.x, land.y + 1, land.z), 60_000);
}
