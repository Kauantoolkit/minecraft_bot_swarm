import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { MetaStore } from '../BotMeta';
import { goTo } from './navigation';
import { isFree, isSolid } from './placement';

/** Shorter than the view distance, so the path is always planned over loaded terrain. */
const LEG = 40;
/** Directions to try when the straight one is blocked, in turns of a circle. */
const DETOURS = [0, 1 / 8, -1 / 8, 1 / 4, -1 / 4, 3 / 8, -3 / 8];

/** Long walks, too far for a single path. */
export class TravelBehavior {
  /** Walks to within `radius` of a place, going around what is in the way, and stops on dry land. */
  async travelTo(domainBot: Bot, destination: Vec3, radius: number): Promise<void> {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');

    const distance = () => mfBot.entity.position.xzDistanceTo(destination);
    const deadline = Date.now() + 60_000 + distance() * 1_000;
    let detour = 0;
    while (distance() > radius) {
      if (Date.now() > deadline) throw new Error(`Still ${Math.round(distance())} blocks away from the destination`);
      const from = mfBot.entity.position.clone();
      const heading = Math.atan2(destination.z - from.z, destination.x - from.x) + DETOURS[detour] * Math.PI * 2;
      const leg = Math.min(LEG, distance());
      const x = Math.floor(from.x + Math.cos(heading) * leg);
      const z = Math.floor(from.z + Math.sin(heading) * leg);
      await goTo(mfBot, new goals.GoalNearXZ(x, z, 4), 30_000);

      if (mfBot.entity.position.xzDistanceTo(from) >= LEG / 4) detour = 0;
      else if (++detour >= DETOURS.length) throw new Error('No way forward');
    }
    await this.reachLand(mfBot);
  }

  private async reachLand(mfBot: MineflayerBot): Promise<void> {
    const feet = mfBot.entity.position.floored();
    if (isSolid(mfBot.blockAt(feet.offset(0, -1, 0)))) return;
    const land = mfBot.findBlocks({
      matching: b => ['grass_block', 'dirt', 'sand', 'stone', 'podzol', 'snow_block'].includes(b.name),
      maxDistance: 48,
      count: 200,
    }).find(p => isFree(mfBot.blockAt(p.offset(0, 1, 0))) && isFree(mfBot.blockAt(p.offset(0, 2, 0))));
    if (!land || !(await goTo(mfBot, new goals.GoalBlock(land.x, land.y + 1, land.z), 45_000))) {
      throw new Error('The destination is under water');
    }
  }
}
