import { Bot as MineflayerBot } from 'mineflayer';
import { Entity } from 'prismarine-entity';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { MetaStore } from '../BotMeta';
import { createMovements } from '../physics/PhysicsPatch';
import { moatTop } from '../../../domain/value-objects/BasePlan';
import { entranceBefore, footingFor, isBehindWallFrom, isMoat, mineAround } from '../sites';
import { isSolid } from './placement';
import { ts } from '../utils';
import { HOSTILE_MOBS, AERIAL_MOBS, CREEPER_FLEE_RADIUS, SHOOTERS, SHOT_RANGE } from './constants';
import { keepDistance, standStill, wayOut } from './footwork';
import { huntersAround } from './hunters';
import { runtimeOf } from './navigation';
import { nearestHole } from './refuge';
import { attackDelayMs, equipBestWeapon, hasWeapon } from './weapons';

const SCAN_EVERY_TICKS = 5;
const MELEE_RANGE = 3.2;
const FLEE_HEALTH = 7;
const FLEE_DISTANCE = 20;
const KEEP_FLEEING_MS = 5_000;
const CREEPER_SAFE_DIST = 14;
/** How far a bot chases a mob from where the fight started. */
const MAX_CHASE_DIST = 14;
/** Without getting to it for this long, the mob is somewhere the bot cannot reach. */
const OUT_OF_REACH_MS = 8_000;
/** From here on the bot moves by itself and not along a path. */
const FOOTWORK_RANGE = 4.5;
/** On the same ground, and not on a ledge above or in a hole below. */
const SAME_LEVEL = 1.5;
/** How many monsters one bot takes on with bare hands. It also beats two, but not without being hit. */
const FISTS_AGAINST = 1;
const SWORD_AGAINST = 2;
const HURT_HEALTH = 14;
const PACK_RANGE = 10;
/** Further than this, running home is a longer way than getting away. */
const HOME_RANGE = 48;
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
   *   1. Creeper close by, or low health → flee
   *   2. Visible hostile mob or enemy player within radius → fight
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
    let threatSeenAt = 0;
    let scanTick = 0;

    const enter = (next: DefendState, mob: Entity | null): void => {
      if (state !== next) {
        const detail = mob ? ` "${mob.username ?? mob.name}" dist=${Math.floor(mob.position.distanceTo(mfBot.entity.position))}m` : '';
        console.log(`[${ts()}][Defend] ${domainBot.username}: ${state}→${next}${detail} hp=${Math.round(mfBot.health)}`);
      }
      if (state === 'idle' && next !== 'idle') {
        // Stone by hand takes seven seconds, and a zombie hits every one of them
        if (!runtime.sheltered) mfBot.stopDigging();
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

    const swingAt = (mob: Entity): void => {
      if (Date.now() < nextSwingAt) return;
      if (mob.position.distanceTo(mfBot.entity.position) > MELEE_RANGE) return;
      // Swinging before the weapon recharges deals almost no damage
      nextSwingAt = Date.now() + attackDelayMs(mfBot);
      mfBot.lookAt(mob.position.offset(0, (mob.height ?? 1.8) * 0.8, 0), true).catch(() => {});
      mfBot.attack(mob);
    };

    /** Pushes back what is in reach without turning to it, to keep going the way out. */
    const hitOnTheWay = (): void => {
      if (Date.now() < nextSwingAt) return;
      const mob = Object.values(mfBot.entities)
        .find(e => HOSTILE_MOBS.has(e.name ?? '') && e.position.distanceTo(mfBot.entity.position) < MELEE_RANGE);
      if (!mob) return;
      nextSwingAt = Date.now() + attackDelayMs(mfBot);
      mfBot.attack(mob);
    };

    const fleeFrom = (mob: Entity): void => {
      if (Date.now() < nextFleeAt) return;
      nextFleeAt = Date.now() + 2000;
      const own = mfBot.entity.position;
      if (refugeTriedFrom && own.distanceTo(refugeTriedFrom) < 2) runtime.refuge?.skip();
      const movements = createMovements(mfBot);
      movements.allowSprinting = true;
      mfBot.pathfinder.setMovements(movements);

      // Out of the mine by the stairs: any other way out of there is into the caves
      const mine = mineAround(own.floored());
      if (mine && mob.position.y <= own.y + SAME_LEVEL) {
        const { x, y, z } = mine.center;
        return mfBot.pathfinder.setGoal(new goals.GoalNear(x, y, z, 3));
      }

      // Nothing on foot crosses the moat, so home is safer than running around the countryside
      const home = entranceBefore(own, huntersAround(mfBot, FLEE_SIGHT).map(e => e.position), HOME_RANGE);
      if (home && isMoatDug(mfBot, home.center)) {
        const { x, y, z } = home.center;
        return mfBot.pathfinder.setGoal(new goals.GoalNear(x, y, z, 3));
      }

      const refuge = runtime.refuge?.pick() ?? null;
      refugeTriedFrom = refuge && own.clone();
      if (refuge) return mfBot.pathfinder.setGoal(new goals.GoalBlock(refuge.x, refuge.y, refuge.z));
      const others = huntersAround(mfBot, FLEE_SIGHT).map(e => e.position);
      const to = wayOut(mfBot, [mob.position, ...others], FLEE_DISTANCE, runtime.refuge ? nearestHole(mfBot) : null);
      mfBot.pathfinder.setGoal(new goals.GoalNearXZ(to.x, to.z, 4));
    };

    const isThreat = (e: Entity): boolean => {
      if (e.type !== 'player') return e.name !== undefined && HOSTILE_MOBS.has(e.name);
      // Guards and hunters have their own way of dealing with players
      const isHandled = !!meta.guardListener || runtime.prey === e.username;
      return !isHandled && !!e.username && this.isEnemy(e.username);
    };

    const scan = (): void => {
      if (runtime.surfacing) return;
      const now = Date.now();
      const distanceTo = (e: Entity) => e.position.distanceTo(mfBot.entity.position);
      // Creepers are never worth fighting: ignored from afar, and once the bot
      // starts to run it only stops well out of reach
      const isFleeing = state === 'fleeing';
      const margin = isFleeing ? FLEE_MARGIN : 0;
      const creeperRange = isFleeing ? CREEPER_SAFE_DIST : CREEPER_FLEE_RADIUS;
      const isShotAt = isFleeing || now - hurtAt < HURT_MEMORY_MS || !hasWeapon(mfBot);
      const shooterRange = (isShotAt ? SHOT_RANGE : radius) + margin;
      const crowdMargin = isFleeing && !hasWeapon(mfBot) ? UNARMED_MARGIN : margin;
      const reach = radius + crowdMargin;
      // Whatever is hitting the bot is a threat, seen or not, ignored before or not
      const isHitting = (e: Entity) => now - hurtAt < HURT_MEMORY_MS && distanceTo(e) < MELEE_RANGE;
      const threats = Object.values(mfBot.entities)
        .filter(e => isThreat(e) && e.isValid !== false)
        .filter(e => (ignoredUntil.get(e.id) ?? 0) < now || isHitting(e))
        // Going into the water after a mob is how bots drown
        .filter(e => isFleeing || distanceTo(e) < MELEE_RANGE || !isInWater(mfBot, e))
        // What the moat caught stays there, and going after it is how bots die
        .filter(e => !isMoat(e.position.floored()))
        // Out of its reach, or it goes on shooting whoever stopped running. An arrow may be all there is to notice it by
        .filter(e => distanceTo(e) < (e.name === 'creeper' ? creeperRange : SHOOTERS.has(e.name ?? '') ? shooterRange : reach))
        .filter(e => isHitting(e) || canSee(mfBot, e))
        .sort((a, b) => distanceTo(a) - distanceTo(b));

      if (threats.length === 0) {
        // Losing sight of it for a moment is not being safe: keep running
        if (state === 'fleeing' && now - threatSeenAt < KEEP_FLEEING_MS) return;
        return backToIdle();
      }
      threatSeenAt = now;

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
      const isOutnumbered = !hasWeapon(mfBot) && crowd > FISTS_AGAINST * (friends + 1);
      // An archer in a cave is not worth leaving the stairs for, and on them there is no cover
      const isShotInMine = !!shooter && distanceTo(shooter) > FOOTWORK_RANGE && mineAround(mfBot.entity.position.floored()) !== null;
      // A sword wins against two. Against a pack every blow taken is one more in reach
      const pack = threats.filter(e => distanceTo(e) < PACK_RANGE + margin).length;
      const isPack = pack > (mfBot.health < HURT_HEALTH || isFleeing ? 1 : SWORD_AGAINST) * (friends + 1);
      if (creeper || isOutgunned || isOutnumbered || isPack || isShotInMine || mfBot.health <= FLEE_HEALTH) {
        const mob = creeper ?? shooter ?? threats[0];
        // There, and with time to dig in: running on would only bring them along
        if (runtime.refuge?.isReached()) return backToIdle();
        if (state !== 'fleeing') {
          nextFleeAt = 0;
          refugeTriedFrom = null;
        }
        enter('fleeing', mob);
        return fleeFrom(mob);
      }

      // Got away: nobody turns around to go after what is still far behind
      if (isFleeing && distanceTo(threats[0]) > radius) return backToIdle();

      // Giving up is for a mob that keeps away, never for one that is right here
      const isClose = distanceTo(threats[0]) < FOOTWORK_RANGE;
      if (distanceTo(threats[0]) < MELEE_RANGE) withinReachAt = now;
      const drifted = !isClose && fightOrigin !== null && state === 'attacking' &&
        mfBot.entity.position.distanceTo(fightOrigin) > MAX_CHASE_DIST;
      const outOfReach = state === 'attacking' && now - withinReachAt > OUT_OF_REACH_MS;
      if (drifted || outOfReach) {
        for (const mob of threats) ignoredUntil.set(mob.id, now + IGNORE_MS);
        return backToIdle();
      }

      // Backing off from a zombie in front of a bow is standing still for the bow. Otherwise the nearest one hits next
      const target = shooter ?? (isClose ? threats[0] : threats.find(e => e.id === threatId) ?? threats[0]);
      // One blow next to the moat and the bot is down there: it lets the mob come instead
      const footing = footingFor(mfBot.entity.position.floored());
      const isWaiting = !footing && (footingFor(target.position.floored()) !== null
        // Nor off the stairs of the mine and into a cave
        || (mineAround(mfBot.entity.position.floored()) !== null && mineAround(target.position.floored()) === null)
        // Nobody goes out through the gate after a monster: it is the one that has the moat to cross
        || (target.type !== 'player' && isBehindWallFrom(mfBot.entity.position, target.position)));
      const isOnFoot = distanceTo(target) < FOOTWORK_RANGE && !shooter
        && !AERIAL_MOBS.has(target.name ?? '') && !isInWater(mfBot, mfBot.entity)
        && Math.abs(target.position.y - mfBot.entity.position.y) < SAME_LEVEL;
      const nextStance = footing ? 'back off' : isWaiting ? 'wait' : isOnFoot ? 'close' : 'follow';
      const isLost = nextStance === 'follow' && !mfBot.pathfinder.goal && !AERIAL_MOBS.has(target.name ?? '');
      const isSame = state === 'attacking' && stance === nextStance && (threatId === target.id || stance === 'close') && !isLost;
      enter('attacking', target);
      if (isSame) return;
      if (stance === 'close') standStill(mfBot);
      stance = nextStance;

      equipBestWeapon(mfBot).catch(() => {});
      if (footing) {
        mfBot.pathfinder.setMovements(createMovements(mfBot));
        mfBot.pathfinder.setGoal(new goals.GoalNearXZ(footing.x, footing.z, 1));
      } else if (isWaiting || isOnFoot || AERIAL_MOBS.has(target.name ?? '')) {
        mfBot.pathfinder.setGoal(null);
      } else {
        mfBot.pathfinder.setMovements(createMovements(mfBot));
        mfBot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
      }
    };

    const tick = (): void => {
      if (!mfBot.entity?.position) return;
      if (mfBot.health < lastHealth) hurtAt = Date.now();
      lastHealth = mfBot.health;
      if (runtime.leavingMoat || runtime.crossing) return hitOnTheWay();
      if (++scanTick % SCAN_EVERY_TICKS === 0) scan();
      const mob = threatId !== null ? mfBot.entities[threatId] : undefined;
      if (!mob || state === 'idle') return;
      if (state === 'attacking' && stance === 'close' && !runtime.sheltered && !runtime.surfacing) {
        mfBot.lookAt(mob.position.offset(0, (mob.height ?? 1.8) * 0.8, 0), true).catch(() => {});
        keepDistance(mfBot, mob.position);
      }
      swingAt(mob);
    };

    // The entity list is reset on death, so the fight has to be forgotten too
    const onDeath = (): void => { state = 'idle'; stance = ''; threatId = null; runtime.inCombat = false; runtime.isFighting = false; };

    mfBot.on('physicsTick', tick);
    mfBot.on('death', onDeath);
    meta.defendListener = tick;
    meta.defendRadius = radius;
    meta._defendDeathListener = onDeath;
  }

  stop(domainBot: Bot): void {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;
    const meta = this.meta.get(domainBot);
    if (meta.defendListener) mfBot.removeListener('physicsTick', meta.defendListener);
    if (meta._defendDeathListener) mfBot.removeListener('death', meta._defendDeathListener);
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

/** All the way around: with one place left to walk over, everybody comes in. */
function isMoatDug(mfBot: MineflayerBot, center: Vec3): boolean {
  return moatTop(center).every(cell => {
    const block = mfBot.blockAt(cell);
    return !!block && (!isSolid(block) || block.name.endsWith('_trapdoor'));
  });
}
