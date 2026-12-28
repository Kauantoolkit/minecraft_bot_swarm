import { Bot as MineflayerBot } from 'mineflayer';
import { Entity } from 'prismarine-entity';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { MetaStore } from '../BotMeta';
import { createMovements } from '../physics/PhysicsPatch';
import { ts } from '../utils';
import { HOSTILE_MOBS, AERIAL_MOBS, CREEPER_FLEE_RADIUS } from './constants';
import { runtimeOf } from './navigation';
import { attackDelayMs, equipBestWeapon } from './weapons';

const SCAN_EVERY_TICKS = 5;
const MELEE_RANGE = 3.2;
const FLEE_HEALTH = 7;
const FLEE_DISTANCE = 20;
const KEEP_FLEEING_MS = 5_000;
const CREEPER_SAFE_DIST = 14;
/** How far a bot chases a mob from where the fight started. */
const MAX_CHASE_DIST = 14;
/** A fight that takes longer than this is with something the bot cannot reach. */
const MAX_FIGHT_MS = 20_000;
const IGNORE_MS = 30_000;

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
    this.stop(domainBot);

    const meta = this.meta.get(domainBot);
    const runtime = runtimeOf(mfBot);
    const ignoredUntil = new Map<number, number>();

    let state: DefendState = 'idle';
    let threatId: number | null = null;
    let fightStartedAt = 0;
    let fightOrigin: Vec3 | null = null;
    let nextSwingAt = 0;
    let nextFleeAt = 0;
    let threatSeenAt = 0;
    let scanTick = 0;

    const enter = (next: DefendState, mob: Entity | null): void => {
      if (state !== next) {
        const detail = mob ? ` "${mob.username ?? mob.name}" dist=${Math.floor(mob.position.distanceTo(mfBot.entity.position))}m` : '';
        console.log(`[${ts()}][Defend] ${domainBot.username}: ${state}→${next}${detail} hp=${Math.round(mfBot.health)}`);
      }
      if (state === 'idle' && next !== 'idle') {
        fightStartedAt = Date.now();
        fightOrigin = mfBot.entity.position.clone();
      }
      state = next;
      threatId = mob?.id ?? null;
      runtime.inCombat = next !== 'idle' && !runtime.sheltered;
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

    const fleeFrom = (mob: Entity): void => {
      if (Date.now() < nextFleeAt) return;
      nextFleeAt = Date.now() + 1500;
      const self = mfBot.entity.position;
      const away = self.minus(mob.position);
      const length = Math.hypot(away.x, away.z) || 1;
      mfBot.pathfinder.setMovements(createMovements(mfBot));
      mfBot.pathfinder.setGoal(new goals.GoalNearXZ(
        Math.floor(self.x + (away.x / length) * FLEE_DISTANCE),
        Math.floor(self.z + (away.z / length) * FLEE_DISTANCE),
        4,
      ));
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
      const creeperRange = state === 'fleeing' ? CREEPER_SAFE_DIST : CREEPER_FLEE_RADIUS;
      const threats = Object.values(mfBot.entities)
        .filter(e => isThreat(e) && e.isValid !== false)
        .filter(e => (ignoredUntil.get(e.id) ?? 0) < now)
        // Going into the water after a mob is how bots drown
        .filter(e => distanceTo(e) < MELEE_RANGE || !isInWater(mfBot, e))
        .filter(e => distanceTo(e) < (e.name === 'creeper' ? creeperRange : radius) && canSee(mfBot, e))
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
      if (creeper || mfBot.health <= FLEE_HEALTH) {
        const mob = creeper ?? threats[0];
        if (state !== 'fleeing') nextFleeAt = 0;
        enter('fleeing', mob);
        return fleeFrom(mob);
      }

      const drifted = fightOrigin !== null && state === 'attacking' &&
        mfBot.entity.position.distanceTo(fightOrigin) > MAX_CHASE_DIST;
      const tooLong = state === 'attacking' && now - fightStartedAt > MAX_FIGHT_MS;
      if (drifted || tooLong) {
        for (const mob of threats) ignoredUntil.set(mob.id, now + IGNORE_MS);
        return backToIdle();
      }

      const target = threats.find(e => e.id === threatId) ?? threats[0];
      const isNewTarget = state !== 'attacking' || threatId !== target.id;
      enter('attacking', target);
      if (!isNewTarget) return;

      equipBestWeapon(mfBot).catch(() => {});
      if (AERIAL_MOBS.has(target.name ?? '')) {
        mfBot.pathfinder.setGoal(null);
      } else {
        mfBot.pathfinder.setMovements(createMovements(mfBot));
        mfBot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
      }
    };

    const tick = (): void => {
      if (!mfBot.entity?.position) return;
      if (++scanTick % SCAN_EVERY_TICKS === 0) scan();
      const mob = threatId !== null ? mfBot.entities[threatId] : undefined;
      if (mob && state !== 'idle') swingAt(mob);
    };

    // The entity list is reset on death, so the fight has to be forgotten too
    const onDeath = (): void => { state = 'idle'; threatId = null; runtime.inCombat = false; };

    mfBot.on('physicsTick', tick);
    mfBot.on('death', onDeath);
    meta.defendListener = tick;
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
