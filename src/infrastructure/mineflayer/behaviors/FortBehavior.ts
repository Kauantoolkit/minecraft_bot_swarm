import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Entity } from 'prismarine-entity';
import { Bot } from '../../../domain/entities/Bot';
import { BaseSite, edgeOver, isInMoat, watchPost } from '../../../domain/value-objects/BasePlan';
import { MetaStore } from '../BotMeta';
import { goTo, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { swingAt } from './weapons';

/** What stays down there. Creepers are left alone: they would blow up the edge. */
const PIT_MOBS = new Set(['zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray']);
const CLEARING_MS = 60_000;
const STRIKING_MS = 8_000;
const WATCH_MS = 30_000;

/** Defending the base from the gate and from the edge of the moat. Building it is for BuildBehavior. */
export class FortBehavior {
  /** A turn at the gate, looking out: whoever comes for the guard finds the moat first. */
  async keepWatch(domainBot: Bot, site: BaseSite): Promise<void> {
    const mfBot = this.require(domainBot);
    const post = watchPost(site.center);
    if (!await goTo(mfBot, new goals.GoalBlock(post.x, post.y, post.z), 90_000)) throw new Error('Could not get to the gate');
    const endsAt = Date.now() + WATCH_MS;
    while (Date.now() < endsAt) {
      await waitForPeace(mfBot);
      if (mfBot.entity.position.floored().distanceTo(post) > 1) return; // had to run from something
      await mfBot.lookAt(post.offset(10, 1, 0.5)).catch(() => {});
      await sleep(1_000);
    }
  }

  /**
   * Kills what is down in the moat from the edge, where it cannot hit back.
   * Zombies pick up what falls there, and the ones with a helmet outlive the morning.
   */
  async clearMoat(domainBot: Bot, site: BaseSite): Promise<void> {
    const mfBot = this.require(domainBot);
    const isCaught = (e: Entity) => PIT_MOBS.has(e.name ?? '') && e.isValid !== false && isInMoat(site, e.position.floored());
    const deadline = Date.now() + CLEARING_MS;
    while (Date.now() < deadline) {
      const own = mfBot.entity.position;
      const mob = Object.values(mfBot.entities).filter(isCaught)
        .sort((a, b) => a.position.distanceTo(own) - b.position.distanceTo(own))[0];
      if (!mob) return;
      const { x, y, z } = edgeOver(site, mob.position.floored());
      if (!await goTo(mfBot, new goals.GoalBlock(x, y, z), 8_000)) return;
      const giveUpAt = Date.now() + STRIKING_MS;
      while (isCaught(mob) && Date.now() < giveUpAt) {
        throwIfCancelled(mfBot);
        swingAt(mfBot, mob);
        await sleep(100);
      }
    }
  }

  private require(domainBot: Bot): MineflayerBot {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    return mfBot;
  }
}
