import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';
import { SwarmIntel } from '../../../application/SwarmIntel';
import { Bot } from '../../../domain/entities/Bot';
import { bearingFrom, RING_RADIUS, ringSpot, turnBetween } from '../../../domain/value-objects/HuntRing';
import { MetaStore } from '../BotMeta';
import { createMovements } from '../physics/PhysicsPatch';
import { siteNear } from '../sites';
import { isUnderground } from './climb';
import { goTo, runtimeOf, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { attackDelayMs, equipBestWeapon } from './weapons';

const MELEE_RANGE = 3.2;
/** Closer than this the bot fights, even if the others are not in place yet. */
const ENGAGE_RANGE = 5;
/** Shorter than the view distance, so the path is planned over loaded terrain. */
const LEG = 40;
/** How far around the ring a hunter walks per leg, so it goes around the target and not past it. */
const MAX_TURN = Math.PI / 4;
/** With more height than this between them, a hunter is of no help to the others. */
const MAX_HEIGHT_GAP = 16;
const CLIMB_RANGE = 18;
const CLIMB_MS = 20_000;
/** Beyond this, a bot runs to where the target will be and not to where it is. */
const INTERCEPT_RANGE = 8;
const INTERCEPT_EVERY_MS = 1_000;
const MAX_LEAD_SECONDS = 5;
const RUN_SPEED = 5.6; // blocks per second
/** Two more hits of a good sword: enough to get away alive. */
const RETREAT_HEALTH = 10;
const RETREAT_DISTANCE = 28;
const RETREAT_MS = 10_000;

/** Farther down than this is a cave under the place, and not the place. */
const MAX_DROP = 8;
const STAIRCASE_RANGE = 120;
const STAIRCASE_MS = 90_000;

/** Close to a point of the map, without counting the caves under it. */
class GoalNearAbove extends goals.GoalNearXZ {
  constructor(x: number, z: number, range: number, private readonly lowest: number) { super(x, z, range); }

  isEnd(node: Parameters<goals.GoalNearXZ['isEnd']>[0]): boolean {
    return node.y >= this.lowest && super.isEnd(node);
  }
}

/** Hunting one player together with other bots. */
export class ChaseBehavior {
  /**
   * Closes in from its own side, waits for the order to attack and fights.
   * Resolves when the target dies; rejects when the bot has to give up.
   */
  async chase(
    domainBot: Bot,
    target: string,
    bearing: number,
    intel: SwarmIntel,
    mayStrike: () => boolean,
  ): Promise<void> {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot?.entity) throw new Error('Bot not connected');

    let killed = false;
    const onDead = (entity: Entity) => { if (entity.username === target) killed = true; };
    mfBot.on('entityDead', onDead);
    runtimeOf(mfBot).prey = target;
    try {
      await equipBestWeapon(mfBot);
      while (!killed) {
        throwIfCancelled(mfBot);
        const entity = mfBot.players[target]?.entity;
        const position = entity?.position ?? intel.getLastSighting(target)?.position;
        if (!position) throw new Error('Lost the target');
        if (mfBot.health <= RETREAT_HEALTH) {
          await this.retreat(mfBot, position.clone());
          throw new Error('Too hurt to keep fighting');
        }

        const engage = position.distanceTo(mfBot.entity.position) <= ENGAGE_RANGE
          || (mayStrike() && position.xzDistanceTo(mfBot.entity.position) <= LEG);
        if (entity && engage) {
          runtimeOf(mfBot).hunting = true;
          await this.fight(mfBot, target, () => killed, mayStrike).finally(() => { runtimeOf(mfBot).hunting = false; });
        } else await this.closeIn(mfBot, position, mayStrike() ? null : bearing);
      }
      console.log(`[Chase] ${domainBot.username}: ${target} is down`);
    } finally {
      runtimeOf(mfBot).prey = undefined;
      mfBot.removeListener('entityDead', onDead);
      mfBot.pathfinder.setGoal(null);
    }
  }

  /** One leg towards the bot's own side of the target, or straight to it without a side. */
  private async closeIn(mfBot: MineflayerBot, target: Vec3, bearing: number | null): Promise<void> {
    await waitForPeace(mfBot);
    const self = mfBot.entity.position;
    const home = siteNear(self, STAIRCASE_RANGE);
    if (home && target.y - self.y > MAX_DROP && isUnderground(mfBot)) {
      // The place over its head cannot be reached from down there: out by the staircase of the base first
      const { x, y, z } = home.center;
      if (await goTo(mfBot, new goals.GoalNear(x, y, z, 3), STAIRCASE_MS)) return;
    }
    let spot: { x: number; z: number } = target;
    if (bearing !== null) {
      const current = bearingFrom(target, self);
      const turn = turnBetween(current, bearing);
      const isFar = self.xzDistanceTo(target) >= RING_RADIUS * 2;
      spot = ringSpot(target, isFar ? bearing : current + Math.max(-MAX_TURN, Math.min(MAX_TURN, turn)));
    }
    const distance = Math.hypot(spot.x - self.x, spot.z - self.z);
    if (Math.abs(target.y - self.y) > MAX_HEIGHT_GAP && self.xzDistanceTo(target) < RING_RADIUS * 2) {
      // In a mine, or its side of the ring is at the foot of a cliff: up first, by any side
      const goal = new goals.GoalNear(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z), CLIMB_RANGE);
      await goTo(mfBot, goal, CLIMB_MS);
    } else if (distance > 4) {
      const share = Math.min(1, LEG / distance);
      const x = Math.floor(self.x + (spot.x - self.x) * share);
      const z = Math.floor(self.z + (spot.z - self.z) * share);
      // Short, because the target moves
      await goTo(mfBot, new GoalNearAbove(x, z, 3, Math.min(self.y, target.y) - MAX_DROP), 6_000);
    }
    await sleep(250);
  }

  /** Follows and hits the target until it dies, gets away, the pack regroups or the bot is badly hurt. */
  private async fight(
    mfBot: MineflayerBot,
    target: string,
    isDead: () => boolean,
    mayStrike: () => boolean,
  ): Promise<void> {
    const runtime = runtimeOf(mfBot);
    await equipBestWeapon(mfBot);
    const movements = createMovements(mfBot);
    movements.allowSprinting = true; // a player that runs is faster than a bot that walks
    let goal: goals.Goal | null = null;
    let intercepting = false;
    let nextInterceptAt = 0;
    let nextSwingAt = 0;
    let seen: { at: number; position: Vec3 } | null = null;

    while (!isDead() && mfBot.health > RETREAT_HEALTH) {
      throwIfCancelled(mfBot);
      const entity = mfBot.players[target]?.entity;
      if (!entity) return;
      const distance = entity.position.distanceTo(mfBot.entity.position);
      // Height left out: being right under the target is the time to climb, not to walk on
      const flatDistance = entity.position.xzDistanceTo(mfBot.entity.position);
      if (flatDistance > LEG || (!mayStrike() && distance > ENGAGE_RANGE)) return;

      // A mob or the lack of air took over; go back to the target afterwards
      if (runtime.inCombat || runtime.surfacing) {
        goal = null;
        await sleep(100);
        continue;
      }
      const now = Date.now();
      if (flatDistance > INTERCEPT_RANGE) {
        if (now >= nextInterceptAt) {
          const elapsed = seen ? (now - seen.at) / 1_000 : 0;
          const speed = seen && elapsed < 3 ? entity.position.minus(seen.position).scaled(1 / elapsed) : new Vec3(0, 0, 0);
          const lead = Math.min(MAX_LEAD_SECONDS, flatDistance / RUN_SPEED);
          const ahead = entity.position.plus(speed.scaled(lead));
          seen = { at: now, position: entity.position.clone() };
          nextInterceptAt = now + INTERCEPT_EVERY_MS;
          intercepting = true;
          goal = new goals.GoalNearXZ(Math.floor(ahead.x), Math.floor(ahead.z), 2);
          mfBot.pathfinder.setMovements(movements);
          mfBot.pathfinder.setGoal(goal);
        }
      } else if (!goal || intercepting || mfBot.pathfinder.goal !== goal) {
        intercepting = false;
        goal = new goals.GoalFollow(entity, 2);
        mfBot.pathfinder.setMovements(movements);
        mfBot.pathfinder.setGoal(goal, true);
      }
      if (distance <= MELEE_RANGE && Date.now() >= nextSwingAt) {
        // Swinging before the weapon recharges deals almost no damage
        await equipBestWeapon(mfBot);
        nextSwingAt = Date.now() + attackDelayMs(mfBot);
        await mfBot.lookAt(entity.position.offset(0, (entity.height ?? 1.8) * 0.8, 0), true);
        mfBot.attack(entity);
      }
      await sleep(50);
    }
  }

  private async retreat(mfBot: MineflayerBot, from: Vec3): Promise<void> {
    const self = mfBot.entity.position;
    const away = self.minus(from);
    const length = Math.hypot(away.x, away.z) || 1;
    const movements = createMovements(mfBot);
    movements.allowSprinting = true;
    mfBot.pathfinder.setMovements(movements);
    // Not goTo(): it would stop to eat right in front of the target
    mfBot.pathfinder.setGoal(new goals.GoalNearXZ(
      Math.floor(self.x + (away.x / length) * RETREAT_DISTANCE),
      Math.floor(self.z + (away.z / length) * RETREAT_DISTANCE),
      4,
    ));
    const deadline = Date.now() + RETREAT_MS;
    while (Date.now() < deadline && mfBot.health > 0 && mfBot.pathfinder.goal) {
      throwIfCancelled(mfBot);
      await sleep(200);
    }
  }
}
