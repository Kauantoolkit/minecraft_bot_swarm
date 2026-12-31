import { Bot as MineflayerBot } from 'mineflayer';
import { Entity } from 'prismarine-entity';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { MetaStore } from '../BotMeta';
import { createMovements } from '../physics/PhysicsPatch';
import { moatTop } from '../../../domain/value-objects/BasePlan';
import { avenueHome, entranceBefore, footingFor, isBehindWallFrom, isMineDoor, isMoat, mineAround, mineDoorsNear } from '../sites';
import { isGate } from './gates';
import { isSolid } from './placement';
import type { Pilot } from '../steering/Pilot';
import { ts } from '../utils';
import { HOSTILE_MOBS, AERIAL_MOBS, CREEPER_FLEE_RADIUS, SHOOTERS, SHOT_RANGE } from './constants';
import { bearing, groundTowards, isAnyAhead, standStill, stepAround, stepTowards, tooCloseAt, wayOut } from './footwork';
import { huntersAround } from './hunters';
import { runtimeOf } from './navigation';
import { FLEE_HEALTH, pursuerFrom, pursuersAround, SHOT, standsUpTo, Surroundings } from './threats';
import { nearestHole, SEAL_BLOCKS } from './refuge';
import { Shield } from './shield';
import { attackDelayMs, blowsSeenBy, equipBestWeapon, hasWeapon } from './weapons';

/** With nobody around. Being hurt does not wait for it. */
const WATCH_EVERY_TICKS = 30;
const SCAN_EVERY_TICKS = 5;
const MELEE_RANGE = 3.2;
const FLEE_DISTANCE = 20;
/** How far a bot chases a mob from where it last had one close. */
const MAX_CHASE_DIST = 14;
/** Without getting to it for this long, the mob is somewhere the bot cannot reach. */
const OUT_OF_REACH_MS = 8_000;
/** From here on the bot moves by itself and not along a path. */
const FOOTWORK_RANGE = 4.5;
/** On the same ground, and not on a ledge above or in a hole below. */
const SAME_LEVEL = 1.5;
/** Steps away. The first one is not alone when the others are this close behind. */
const PACK_RANGE = 20;
/** Further than this, running home is a longer way than getting away. */
const HOME_RANGE = 48;
/** Right behind the gate of a tunnel, where who comes after the bot can still get in. */
const DOORSTEP = 3;
/** Further than it fights from: the second one arrives in the middle of the fight with the first. */
const CROWD_RANGE = 20;
const FRIEND_RANGE = 12;
/** What made the bot run has to be this much further before it stops, or it turns around at every step. */
const FLEE_MARGIN = 8;
/** With bare hands there is no fighting later either: far enough to dig in before they arrive. */
const UNARMED_MARGIN = 12;
/** Whoever is this far still counts when choosing where to run. */
const FLEE_SIGHT = 32;
const IGNORE_MS = 30_000;
const HURT_MEMORY_MS = 3_000;
const TICK_MS = 50;
const CLOSING_BLOCKS = 2;

type DefendState = 'idle' | 'fleeing' | 'attacking';

export class DefendBehavior {
  constructor(
    private readonly meta: MetaStore,
    private readonly isEnemy: (username: string) => boolean,
  ) {}

  /**
   * Background self-defense. Runs alongside the current task and takes over the
   * pathfinder only while there is a threat (see `runtimeOf(bot).inCombat`).
   *
   *   1. Creeper close by, or low health → get away from it, or fight if there is no way out
   *   2. A mob with a way to the bot, or an enemy player in sight, within radius → fight
   *   3. Nothing → leave the task alone
   */
  start(domainBot: Bot, radius: number): void {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;
    const meta = this.meta.get(domainBot);
    // Starting over would forget the fight it is in. After a reconnection the listener is on the old connection
    const isRunning = !!meta.defendListener && mfBot.listeners('physicsTick').includes(meta.defendListener);
    if (isRunning && meta.defendRadius === radius) return;
    this.stop(domainBot);

    const runtime = runtimeOf(mfBot);
    const steering = mfBot.pathfinder as unknown as Pilot;
    const blows = blowsSeenBy(mfBot);
    const shield = new Shield(mfBot);
    const ignoredUntil = new Map<number, number>();

    let state: DefendState = 'idle';
    let threatId: number | null = null;
    let stance = '';
    let withinReachAt = 0;
    let lastHealth = mfBot.health ?? 0;
    let hurtAt = 0;
    let fightOrigin: Vec3 | null = null;
    let nextSwingAt = 0;
    let nextFleeAt = 0;
    let refugeTriedFrom: Vec3 | null = null;
    /** With no way out it fights until it is over. */
    let isCornered = false;
    /** Ways to get away that turned out not to be there. */
    let triedExits = 0;
    /** Behind the gate of a tunnel, once it is running there. */
    let intoAvenue: goals.Goal | null = null;
    let scanTick = 0;
    /** The ones it goes around, and the way it is going. */
    let opponents: Entity[] = [];
    let lastAngle: number | null = null;
    /** The way it is running past all of them, from a wall it had its back against. */
    let through: number | null = null;

    const enter = (next: DefendState, mob: Entity | null): void => {
      if (state !== next) {
        const detail = mob ? ` "${mob.username ?? mob.name}" dist=${Math.floor(mob.position.distanceTo(mfBot.entity.position))}m` : '';
        console.log(`[${ts()}][Defend] ${domainBot.username}: ${state}→${next}${detail} hp=${Math.round(mfBot.health)}`);
      }
      if (state === 'idle' && next !== 'idle') {
        // Stone by hand takes seven seconds, and a zombie hits every one of them
        if (!runtime.sheltered) {
          mfBot.stopDigging();
          runtime.interrupted = runtime.startsOver;
        }
      }
      // Also after running away, or it gives up on a mob that it has only just turned to
      if (state !== 'attacking' && next === 'attacking') {
        withinReachAt = Date.now();
        fightOrigin = mfBot.entity.position.clone();
      }
      if (next !== 'attacking' && stance === 'close') {
        standStill(mfBot);
        stance = '';
      }
      if (next !== 'attacking') shield.lower();
      if (next === 'idle') isCornered = false;
      state = next;
      threatId = mob?.id ?? null;
      runtime.inCombat = next !== 'idle' && !runtime.sheltered;
      runtime.isFighting = next === 'attacking';
    };

    const backToIdle = (): void => {
      if (state === 'idle') return;
      enter('idle', null);
      if (!runtime.sheltered) mfBot.pathfinder.setGoal(null);
      meta.resumeCallback?.();
    };

    const isThreat = (e: Entity): boolean => {
      if (e.type !== 'player') return e.name !== undefined && HOSTILE_MOBS.has(e.name);
      // Guards and hunters have their own way of dealing with players
      const isHandled = !!meta.guardListener || runtime.prey === e.username;
      return !isHandled && !!e.username && this.isEnemy(e.username);
    };

    const lookAtMob = (mob: Entity): void => {
      mfBot.lookAt(mob.position.offset(0, (mob.height ?? 1.8) * 0.8, 0), true).catch(() => {});
    };

    /** Chosen again for every blow: who was the nearest one a moment ago has just been pushed away. */
    const nearestInReach = (): Entity | null => {
      const distanceTo = (e: Entity) => e.position.distanceTo(mfBot.entity.position);
      return Object.values(mfBot.entities)
        .filter(e => isThreat(e) && !blows.isDying(e) && distanceTo(e) < MELEE_RANGE)
        .sort((a, b) => distanceTo(a) - distanceTo(b))[0] ?? null;
    };

    /** Without `turns` it pushes back what is in reach and keeps going the way out. */
    const swing = (turns: boolean): void => {
      // Half a tick early is on time: the clock and the ticks do not match exactly
      if (Date.now() < nextSwingAt - TICK_MS / 2) return;
      const mob = nearestInReach();
      if (!mob) return;
      // A blow it does not feel yet would leave the hand recharging when it does
      const immuneMs = blows.immuneMs(mob);
      if (immuneMs > 0 && immuneMs < attackDelayMs(mfBot)) return;
      // Swinging before the weapon recharges deals almost no damage
      nextSwingAt = Date.now() + attackDelayMs(mfBot);
      if (turns) lookAtMob(mob);
      shield.lower();
      mfBot.attack(mob);
    };

    const goAround = (): void => {
      const own = mfBot.entity.position;
      const distanceTo = (e: Entity) => e.position.distanceTo(own);
      const mobs = opponents.filter(e => e.isValid !== false && !blows.isDying(e)).sort((a, b) => distanceTo(a) - distanceTo(b));
      const [nearest] = mobs;
      if (through !== null) {
        const climb = groundTowards(mfBot, through);
        if (climb !== null && isAnyAhead(own, through, mobs.map(e => e.position))) {
          mfBot.look(Math.atan2(-Math.cos(through), -Math.sin(through)), 0, true).catch(() => {});
          return stepTowards(mfBot, { angle: through, climbs: climb > 0 }, through);
        }
        through = null;
      }
      if (!nearest) return standStill(mfBot);
      const ticksToNextBlow = Math.max(nextSwingAt - Date.now(), blows.immuneMs(nearest), 0) / TICK_MS;
      const tooClose = blows.isThrown(nearest) ? 0 : tooCloseAt(ticksToNextBlow);
      const step = stepAround({
        own, tooClose, lastAngle,
        opponents: mobs.map(e => ({ at: e.position, shoots: SHOOTERS.has(e.name ?? '') })),
        groundTowards: (angle, distance) => groundTowards(mfBot, angle, distance),
      });
      if (step?.isThrough) {
        through = step.angle;
        shield.lower();
        return;
      }
      const isInReach = distanceTo(nearest) < MELEE_RANGE;
      if (isInReach || !step) lookAtMob(nearest);
      else mfBot.look(Math.atan2(-Math.cos(step.angle), -Math.sin(step.angle)), 0, true).catch(() => {});
      if (step) stepTowards(mfBot, step, isInReach ? bearing(own, nearest.position) : step.angle);
      else standStill(mfBot);
      lastAngle = step?.angle ?? null;
      // Nobody runs behind a shield, so it is up only for who is about to bite, or with nowhere to go
      if (!step || distanceTo(nearest) < tooClose) shield.raise();
      else shield.lower();
    };

    const fleeFrom = (mob: Entity): void => {
      if (Date.now() < nextFleeAt || steering.isThinking() || (triedExits === 0 && steering.isClear())) return;
      nextFleeAt = Date.now() + 2000;
      const own = mfBot.entity.position;
      if (refugeTriedFrom && own.distanceTo(refugeTriedFrom) < 2) runtime.refuge?.skip();
      const movements = createMovements(mfBot);
      movements.allowSprinting = true;
      mfBot.pathfinder.setMovements(movements);

      // Out of the mine by the avenue it came from: closed on every side, and with a gate behind it
      const exits: goals.Goal[] = [];
      const mine = avenueHome(own.floored());
      if (mine && mob.position.y <= own.y + SAME_LEVEL) {
        const { x, y, z } = mine.center;
        // Through the gate first, and clear of it for it to close. The way home is long, and nobody works it out with a zombie at the heels
        const range = mineAround(own.floored()) ? DOORSTEP : HOME_RANGE;
        const doors = mineDoorsNear(own, range).filter(({ gate }) => isGate(mfBot.blockAt(gate)));
        const [door] = doors.sort((a, b) => a.gate.distanceTo(own) - b.gate.distanceTo(own));
        if (door && !door.inside.equals(own.floored())) {
          intoAvenue = new goals.GoalBlock(door.inside.x, door.inside.y, door.inside.z);
          exits.push(intoAvenue);
        }
        exits.push(new goals.GoalNear(x, y, z, 3));
      }

      // Nothing on foot crosses the moat, so home is safer than running around the countryside
      const home = entranceBefore(own, huntersAround(mfBot, FLEE_SIGHT).map(e => e.position), HOME_RANGE);
      if (home && isMoatDug(mfBot, home.center)) {
        const { x, y, z } = home.center;
        exits.push(new goals.GoalNear(x, y, z, 3));
      }

      const refuge = runtime.refuge?.pick() ?? null;
      refugeTriedFrom = refuge && own.clone();
      if (refuge) exits.push(new goals.GoalBlock(refuge.x, refuge.y, refuge.z));
      const others = huntersAround(mfBot, FLEE_SIGHT).map(e => e.position);
      const to = wayOut(mfBot, [mob.position, ...others], FLEE_DISTANCE, runtime.refuge ? nearestHole(mfBot) : null);
      exits.push(new goals.GoalNearXZ(to.x, to.z, 4));
      if (canCloseItselfIn(mfBot)) exits.push(new GoalInsideRock(mfBot));
      if (triedExits < exits.length) mfBot.pathfinder.setGoal(exits[triedExits]);
      else isCornered = true;
    };

    const onPathUpdate = ({ status }: { status: string }): void => {
      if (state !== 'fleeing' || status !== 'noPath') return;
      triedExits++;
      nextFleeAt = 0;
    };

    const scan = (): void => {
      if (runtime.surfacing) return;
      const now = Date.now();
      const distanceTo = (e: Entity) => e.position.distanceTo(mfBot.entity.position);
      // Creepers are never worth fighting: ignored from afar, and once the bot
      // starts to run it only stops well out of reach
      const isFleeing = state === 'fleeing';
      // In the doorway nobody seems to be after it any more, and stopping there keeps the gate from closing
      const isEntering = isFleeing && intoAvenue !== null && mfBot.pathfinder.goal === intoAvenue && mfBot.pathfinder.isMoving();
      const ownCell = mfBot.entity.position.floored();
      if (isEntering && (isMineDoor(ownCell) || mineAround(ownCell))) return;
      const margin = isFleeing ? FLEE_MARGIN : 0;
      const creeperRange = CREEPER_FLEE_RADIUS + margin;
      const isShotAt = state !== 'idle' || now - hurtAt < HURT_MEMORY_MS || !hasWeapon(mfBot);
      const shooterRange = (isShotAt ? SHOT_RANGE : SHOT) + margin;
      const crowdMargin = isFleeing && !hasWeapon(mfBot) ? UNARMED_MARGIN : margin;
      const reach = radius + crowdMargin;
      const around = new Surroundings(mfBot, Math.max(reach, PACK_RANGE + margin));
      const company = pursuersAround(mfBot).filter(({ id }) => around.stepsFrom(mfBot.entities[id]) <= PACK_RANGE + margin).length;
      // It takes time to get away from a group, or to close itself in
      const groupReach = company > standsUpTo(mfBot) ? Math.max(reach, PACK_RANGE + margin) : reach;
      const isShooter = (e: Entity) => SHOOTERS.has(e.name ?? '');
      // On foot only who has a way to the bot. Behind a wall, in the next cave, there are always some
      const canGetToIt = (e: Entity): boolean => {
        if (e.type === 'player' || AERIAL_MOBS.has(e.name ?? '')) return canSee(mfBot, e);
        // An arrow may be all there is to notice it by
        if (isShooter(e) && (now - hurtAt < HURT_MEMORY_MS || around.isInLine(e))) return true;
        return around.stepsFrom(e) <= (e.name === 'creeper' ? creeperRange : groupReach);
      };
      // Whatever is hitting the bot is a threat, seen or not, ignored before or not
      const isHitting = (e: Entity) => now - hurtAt < HURT_MEMORY_MS && distanceTo(e) < MELEE_RANGE;
      const threats = Object.values(mfBot.entities)
        .filter(e => isThreat(e) && e.isValid !== false && !blows.isDying(e))
        .filter(e => (ignoredUntil.get(e.id) ?? 0) < now || isHitting(e))
        // Going into the water after a mob is how bots drown
        .filter(e => isFleeing || distanceTo(e) < MELEE_RANGE || !isInWater(mfBot, e))
        // What the moat caught stays there, and going after it is how bots die
        .filter(e => !isMoat(e.position.floored()))
        // Out of its reach, or it goes on shooting whoever stopped running
        .filter(e => distanceTo(e) < (e.name === 'creeper' ? creeperRange : isShooter(e) ? shooterRange : groupReach))
        .filter(e => isHitting(e) || canGetToIt(e))
        .sort((a, b) => distanceTo(a) - distanceTo(b));

      if (threats.length === 0) return backToIdle();
      if (state === 'idle' && now - hurtAt > HURT_MEMORY_MS) {
        // The way it is going was chosen knowing about them
        if (mfBot.pathfinder.isMoving() && steering.isClear()) return;
        // Half a block dug is a block to dig again
        const arrival = Math.min(...threats.map(e => (isShooter(e) ? 0 : around.stepsFrom(e) * pursuerFrom(e).ticksPerBlock)));
        const block = mfBot.targetDigBlock;
        if (block && arrival < Infinity && mfBot.digTime(block) / TICK_MS + WATCH_EVERY_TICKS < arrival) return;
      }

      // Inside a shelter the bot only hits what reaches it, never opens the walls
      if (runtime.sheltered) return enter('attacking', threats[0]);

      const creeper = threats.find(e => e.name === 'creeper');
      // Twenty blows with the fist, with an arrow every two: nobody wins that
      const shooter = threats.find(e => SHOOTERS.has(e.name ?? ''));
      const isOutgunned = !!shooter && !hasWeapon(mfBot);
      // Backing off from one is walking into the other. Running is faster than any of them
      const near = (e: Entity) => distanceTo(e) < CROWD_RANGE + crowdMargin;
      // Once running nobody counts on the others, who may be far or running too
      const friends = isFleeing ? 0 : Object.values(mfBot.entities)
        .filter(e => e.type === 'player' && e.id !== mfBot.entity.id && !isThreat(e) && distanceTo(e) < FRIEND_RANGE).length;
      // The ones behind a dune are coming too
      const crowd = Math.max(threats.filter(near).length, huntersAround(mfBot, CROWD_RANGE + crowdMargin).length);
      const isOutnumbered = !hasWeapon(mfBot) && crowd > standsUpTo(mfBot) * (friends + 1);
      // An archer in a cave is not worth leaving the stairs for, and on them there is no cover
      const isShotInMine = !!shooter && distanceTo(shooter) > FOOTWORK_RANGE && mineAround(mfBot.entity.position.floored()) !== null;
      // Against a pack every blow taken is one more in reach
      // An arrow makes every archer around a suspect. The ones behind a wall are nobody to fight
      const pack = Math.max(company, threats.filter(e => around.stepsFrom(e) < Infinity || isHitting(e) || canSee(mfBot, e)).length);
      const isPack = pack > (isFleeing ? 1 : standsUpTo(mfBot)) * (friends + 1);
      const isTooMuch = creeper || isOutgunned || isOutnumbered || isPack || isShotInMine || mfBot.health <= FLEE_HEALTH;
      // They got here before it knew where to go
      if (isFleeing && steering.isThinking() && distanceTo(threats[0]) < MELEE_RANGE) isCornered = true;
      if (isTooMuch && !isCornered) {
        const mob = creeper ?? shooter ?? threats[0];
        // There, and with time to dig in: running on would only bring them along
        if (runtime.refuge?.isReached()) return backToIdle();
        if (state !== 'fleeing') {
          nextFleeAt = 0;
          triedExits = 0;
          refugeTriedFrom = null;
        }
        enter('fleeing', mob);
        fleeFrom(mob);
        if (!isCornered) return;
        console.log(`[${ts()}][Defend] ${domainBot.username}: no way out, fighting`);
      }

      // Got away: nobody turns around to go after what is still far behind
      if (state === 'fleeing' && distanceTo(threats[0]) > radius) return backToIdle();

      // Giving up is for a mob that keeps away, never for one that is right here
      opponents = threats.filter(e => (isShooter(e) ? around.isInLine(e) : distanceTo(e) < FOOTWORK_RANGE));
      const isClose = opponents.length > 0;
      // Nor for an archer that sees the bot, or it gets shot in the back
      if (distanceTo(threats[0]) < MELEE_RANGE || opponents.some(isShooter)) withinReachAt = now;
      if (isClose) fightOrigin = mfBot.entity.position.clone();
      const drifted = fightOrigin !== null && state === 'attacking' &&
        mfBot.entity.position.distanceTo(fightOrigin) > MAX_CHASE_DIST;
      const outOfReach = state === 'attacking' && now - withinReachAt > OUT_OF_REACH_MS;
      if (drifted || outOfReach) {
        for (const mob of threats) ignoredUntil.set(mob.id, now + IGNORE_MS);
        return backToIdle();
      }

      const target = opponents[0] ?? threats.find(e => e.id === threatId) ?? threats[0];
      // One blow next to the moat and the bot is down there: it lets the mob come instead
      const footing = footingFor(mfBot.entity.position.floored());
      const isWaiting = !footing && (footingFor(target.position.floored()) !== null
        // Nor off the stairs of the mine and into a cave
        || (mineAround(mfBot.entity.position.floored()) !== null && mineAround(target.position.floored()) === null)
        // Nobody goes out through the gate after a monster: it is the one that has the moat to cross
        || (target.type !== 'player' && isBehindWallFrom(mfBot.entity.position, target.position)));
      const isOnFoot = isClose && !AERIAL_MOBS.has(target.name ?? '') && !isInWater(mfBot, mfBot.entity)
        && Math.abs(target.position.y - mfBot.entity.position.y) < SAME_LEVEL;
      const nextStance = footing ? 'back off' : isWaiting ? 'wait' : isOnFoot ? 'close' : 'follow';
      const isLost = nextStance === 'follow' && !mfBot.pathfinder.goal && !AERIAL_MOBS.has(target.name ?? '');
      const isSame = state === 'attacking' && stance === nextStance && (threatId === target.id || stance === 'close') && !isLost;
      enter('attacking', target);
      if (isSame) return;
      if (stance === 'close') {
        standStill(mfBot);
        shield.lower();
      }
      stance = nextStance;

      equipBestWeapon(mfBot).catch(() => {});
      if (footing) {
        mfBot.pathfinder.setMovements(createMovements(mfBot));
        mfBot.pathfinder.setGoal(new goals.GoalNearXZ(footing.x, footing.z, 1));
      } else if (isWaiting || isOnFoot || AERIAL_MOBS.has(target.name ?? '')) {
        mfBot.pathfinder.setGoal(null);
      } else {
        mfBot.pathfinder.setMovements(createMovements(mfBot));
        mfBot.pathfinder.setGoal(new goals.GoalFollow(target, 1), true);
      }
    };

    const tick = (): void => {
      if (!mfBot.entity?.position) return;
      const isHurt = mfBot.health < lastHealth;
      if (isHurt) {
        hurtAt = Date.now();
        ignoredUntil.clear();
      }
      lastHealth = mfBot.health;
      if (runtime.leavingMoat || runtime.crossing) return swing(false);
      // Half way past them any other plan is worse than getting to the other side
      if (through !== null && !runtime.sheltered && !runtime.surfacing) return goAround();
      through = null;
      if (++scanTick % (state === 'idle' ? WATCH_EVERY_TICKS : SCAN_EVERY_TICKS) === 0 || (isHurt && state === 'idle')) scan();
      const mob = threatId !== null ? mfBot.entities[threatId] : undefined;
      if (!mob || state === 'idle') return;
      swing(state === 'attacking');
      if (state === 'attacking' && stance === 'close' && !runtime.sheltered && !runtime.surfacing) goAround();
    };

    // The entity list is reset on death, so the fight has to be forgotten too
    const onDeath = (): void => { shield.forget(); isCornered = false; through = null; state = 'idle'; stance = ''; threatId = null; runtime.inCombat = false; runtime.isFighting = false; };

    mfBot.on('physicsTick', tick);
    mfBot.on('death', onDeath);
    (mfBot as unknown as NodeJS.EventEmitter).on('path_update', onPathUpdate);
    meta.defendListener = tick;
    meta.defendRadius = radius;
    meta._defendDeathListener = onDeath;
    meta._defendPathListener = onPathUpdate;
  }

  stop(domainBot: Bot): void {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;
    const meta = this.meta.get(domainBot);
    if (meta.defendListener) mfBot.removeListener('physicsTick', meta.defendListener);
    if (meta._defendDeathListener) mfBot.removeListener('death', meta._defendDeathListener);
    if (meta._defendPathListener) (mfBot as unknown as NodeJS.EventEmitter).removeListener('path_update', meta._defendPathListener);
    delete meta._defendPathListener;
    delete meta.defendListener;
    delete meta._defendDeathListener;
    runtimeOf(mfBot).inCombat = false;
    runtimeOf(mfBot).isFighting = false;
  }
}

function isInWater(mfBot: MineflayerBot, entity: Entity): boolean {
  return mfBot.blockAt(entity.position)?.name === 'water';
}

/** Without this the bot would dig its way to mobs that are in caves under it. */
function canSee(mfBot: MineflayerBot, entity: Entity): boolean {
  const eye = mfBot.entity.position.offset(0, 1.62, 0);
  const target = entity.position.offset(0, (entity.height ?? 1.8) * 0.8, 0);
  const direction = target.minus(eye);
  const distance = direction.norm();
  if (distance < 1.5) return true;
  const world = mfBot.world as unknown as { raycast(from: Vec3, direction: Vec3, range: number): unknown };
  return !world.raycast(eye, direction.normalize(), distance);
}

/** With something to dig stone and to close the hole. */
function canCloseItselfIn(mfBot: MineflayerBot): boolean {
  const items = mfBot.inventory.items();
  const blocks = items.reduce((sum, { name, count }) => sum + (SEAL_BLOCKS.includes(name) ? count : 0), 0);
  return blocks >= CLOSING_BLOCKS && items.some(({ name }) => name.endsWith('_pickaxe'));
}

/** Anywhere with solid blocks all around, which is only got to by digging. */
class GoalInsideRock extends goals.Goal {
  constructor(private readonly mfBot: MineflayerBot) { super(); }
  heuristic(): number { return 0; }
  isEnd({ x, y, z }: { x: number; y: number; z: number }): boolean {
    const cells = [[0, 0, 0], [0, 1, 0], [0, -1, 0], [0, 2, 0], ...[0, 1].flatMap(up => [[1, up, 0], [-1, up, 0], [0, up, 1], [0, up, -1]])];
    return cells.filter(([dx, dy, dz]) => !isSolid(this.mfBot.blockAt(new Vec3(x + dx, y + dy, z + dz)))).length === 0;
  }
}

/** All the way around: with one place left to walk over, everybody comes in. */
function isMoatDug(mfBot: MineflayerBot, center: Vec3): boolean {
  return moatTop(center).every(cell => {
    const block = mfBot.blockAt(cell);
    return !!block && (!isSolid(block) || block.name.endsWith('_trapdoor'));
  });
}
