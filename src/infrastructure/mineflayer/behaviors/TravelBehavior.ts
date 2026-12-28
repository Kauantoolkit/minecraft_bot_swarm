import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { MetaStore } from '../BotMeta';
import { climbOut, isInPit, isOnBuiltGround, isUnderground } from './climb';
import { goTo } from './navigation';
import { reachLand } from './land';
import { swimStraight } from './swimming';

/** Shorter than the view distance, so the path is always planned over loaded terrain. */
const LEG = 40;
/** From farther than this the staircase of the base is not worth looking for. */
const STAIRCASE_RANGE = 120;
/** Directions to try when the straight one is blocked, in turns of a circle. */
const DETOURS = [0, 1 / 8, -1 / 8, 1 / 4, -1 / 4, 3 / 8, -3 / 8];

/** How far to go one way looking for something, before deciding again. */
const SCOUT_RANGE = 240;

/** Long walks, too far for a single path. */
export class TravelBehavior {
  /** Goes one way until what it is looking for is in sight. Returns whether it is. */
  async scout(domainBot: Bot, heading: number, hasFound: () => boolean): Promise<boolean> {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');
    const there = mfBot.entity.position.offset(Math.cos(heading) * SCOUT_RANGE, 0, Math.sin(heading) * SCOUT_RANGE);
    await this.travelTo(domainBot, there, 8, hasFound);
    return hasFound();
  }

  /**
   * Walks to within `radius` of a place, going around what is in the way, and stops
   * on dry land. With a `search` it stops as soon as that says it was found, and anywhere.
   */
  async travelTo(domainBot: Bot, destination: Vec3, radius: number, search?: () => boolean): Promise<void> {
    const isSearching = search !== undefined;
    const hasFound = search ?? (() => false);
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');

    const distance = () => mfBot.entity.position.xzDistanceTo(destination);
    const climb = Math.max(0, destination.y - mfBot.entity.position.y);
    const deadline = Date.now() + 60_000 + distance() * 1_000 + climb * 3_000;
    let detour = 0;
    if (isOnBuiltGround(mfBot) || (isUnderground(mfBot) && distance() < STAIRCASE_RANGE)) {
      // Deep in the mine, or in a cave next to it: the staircase is the way, not a tunnel towards the place
      await goTo(mfBot, new goals.GoalNear(destination.x, destination.y, destination.z, radius), 90_000);
    }
    // A path that only looks at the map leads into caves and gets lost there
    const leaveCave = async () => {
      if (destination.y > mfBot.entity.position.y + 6 || isInPit(mfBot)) await climbOut(mfBot, destination);
    };
    await leaveCave(); // even right under the place
    while (distance() > radius) {
      if (hasFound()) return;
      await leaveCave();
      if (Date.now() > deadline) throw new Error(`Still ${Math.round(distance())} blocks away from the destination`);
      const from = mfBot.entity.position.clone();
      const heading = Math.atan2(destination.z - from.z, destination.x - from.x) + DETOURS[detour] * Math.PI * 2;
      const leg = Math.min(LEG, distance());
      if (await swimStraight(mfBot, heading, distance(), hasFound)) {
        detour = 0;
        continue;
      }
      const x = Math.floor(from.x + Math.cos(heading) * leg);
      const z = Math.floor(from.z + Math.sin(heading) * leg);
      await goTo(mfBot, new goals.GoalNearXZ(x, z, 4), 30_000);

      if (mfBot.entity.position.xzDistanceTo(from) >= LEG / 4) detour = 0;
      else if (++detour >= DETOURS.length) throw new Error('No way forward');
    }
    // In a cave under the place, where the floor of the base is in the way of climbing straight up
    const isBelow = () => destination.y - mfBot.entity.position.y > 3 && isUnderground(mfBot);
    if (isBelow()) {
      const onTop = new goals.GoalNear(destination.x, destination.y, destination.z, Math.min(radius, 3));
      if (!await goTo(mfBot, onTop, 90_000)) throw new Error('No way up to the destination');
    }
    if (isSearching) return; // from here it goes on, over water too
    if (!await reachLand(mfBot)) throw new Error('The destination is under water');
  }
}
