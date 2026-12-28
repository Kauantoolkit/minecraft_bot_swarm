import mineflayer, { Bot as MineflayerBot } from 'mineflayer';
import { pathfinder } from 'mineflayer-pathfinder';
import type { BotView } from '../web/BotView';
import type { Cargo, Supply } from '../../ipc/messages';
import { Bot } from '../../domain/entities/Bot';
import { BotState } from '../../domain/value-objects/BotState';
import { ConnectionOptions } from '../network/NetworkProvider';
import { SwarmIntel } from '../../application/SwarmIntel';
import { hasStoneGear } from '../../domain/value-objects/CarryPolicy';
import { PlayerRelationshipStore, RelationshipData } from '../../domain/value-objects/PlayerRelationship';
import { BotMeta, MetaStore } from './BotMeta';
import { ts } from './utils';
import { installPhysicsPatches, createMovements, fixVelocityPackets } from './physics/PhysicsPatch';
import { MovementBehavior } from './behaviors/MovementBehavior';
import { CombatBehavior } from './behaviors/CombatBehavior';
import { GuardBehavior } from './behaviors/GuardBehavior';
import { DefendBehavior } from './behaviors/DefendBehavior';
import { AvoidBehavior } from './behaviors/AvoidBehavior';
import { FarmBehavior } from './behaviors/FarmBehavior';
import { ExploreBehavior } from './behaviors/ExploreBehavior';
import { InventoryBehavior } from './behaviors/InventoryBehavior';
import { MiningBehavior, DepositFn } from './behaviors/MiningBehavior';
import { ChestSeenFn, StorageBehavior } from './behaviors/StorageBehavior';
import { BaseBehavior } from './behaviors/BaseBehavior';
import type { BaseSite } from '../../domain/value-objects/BasePlan';
import { CraftingBehavior } from './behaviors/CraftingBehavior';
import { SurvivalBehavior } from './behaviors/SurvivalBehavior';
import { watchBreath } from './behaviors/BreathBehavior';
import { TravelBehavior } from './behaviors/TravelBehavior';
import { ChaseBehavior } from './behaviors/ChaseBehavior';
import { runtimeOf } from './behaviors/navigation';
import { Vec3 } from 'vec3';
import type { IBotAdapter } from './IBotAdapter';

export class MineflayerAdapter implements IBotAdapter {
  private readonly metaStore = new MetaStore();
  private readonly movementBehavior  = new MovementBehavior(this.metaStore);
  private readonly combatBehavior    = new CombatBehavior(this.metaStore);
  private readonly guardBehavior     = new GuardBehavior(this.metaStore);
  private readonly relations         = new PlayerRelationshipStore();
  private readonly defendBehavior    = new DefendBehavior(
    this.metaStore, username => this.relations.getRelationship(username) === 'enemy',
  );
  private readonly avoidBehavior     = new AvoidBehavior(this.metaStore);
  private readonly farmBehavior      = new FarmBehavior(this.metaStore);
  private readonly exploreBehavior   = new ExploreBehavior(this.metaStore);
  private readonly inventoryBehavior = new InventoryBehavior();
  private readonly miningBehavior    = new MiningBehavior();
  private readonly baseBehavior      = new BaseBehavior();
  private readonly storageBehavior: StorageBehavior;
  private readonly craftingBehavior  = new CraftingBehavior();
  private readonly survivalBehavior  = new SurvivalBehavior(
    this.miningBehavior, this.craftingBehavior, this.inventoryBehavior,
  );
  private readonly travelBehavior    = new TravelBehavior();
  private readonly chaseBehavior     = new ChaseBehavior();
  private readonly views             = new Map<string, BotView>();

  constructor(onChestSeen?: ChestSeenFn) {
    this.storageBehavior = new StorageBehavior(onChestSeen);
  }

  private getMeta(bot: Bot): BotMeta {
    return this.metaStore.get(bot);
  }

  getMode(bot: Bot): string {
    const meta = this.metaStore.get(bot);
    if (!meta) return 'idle';
    const mfBot = bot.handle as MineflayerBot | null;
    if (mfBot && runtimeOf(mfBot).sheltered) return 'sheltered';
    const primary = meta.activeMode || 'idle';
    const hasDefend = !!(meta as { defendListener?: unknown }).defendListener;
    return hasDefend && !primary.startsWith('defend') ? `${primary}+defend` : primary;
  }

  spawn(domainBot: Bot, options: ConnectionOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      domainBot.setState(BotState.CONNECTING);

      const mfBot: MineflayerBot = mineflayer.createBot({
        host: options.host,
        port: options.port,
        ...(options.version !== false && { version: options.version }),
        username: options.username,
        agent: options.agent,
        hideErrors: false,
      });

      fixVelocityPackets(mfBot);
      mfBot.loadPlugin(pathfinder);
      domainBot.attachHandle(mfBot);

      const physicsGuard = setInterval(() => {
        if (!mfBot.physicsEnabled) {
          mfBot.physicsEnabled = true;
          console.warn(`[${domainBot.username}] physicsEnabled was false — forced true`);
        }
      }, 500);
      mfBot.once('end', () => clearInterval(physicsGuard));

      let resolved = false;

      mfBot.on('spawn', () => {
        // Configurações de Pathfinder e Physics
        mfBot.physicsEnabled = true;
        mfBot.pathfinder.tickTimeout = 100;
        // It limits the cost of a path, not its length, and crossing a river costs a lot
        (mfBot.pathfinder as any).searchRadius = 300;
        
        mfBot.clearControlStates();
        mfBot.pathfinder.setGoal(null);
        mfBot.pathfinder.setMovements(createMovements(mfBot));
        this.defendBehavior.start(domainBot, 12);

        // 'spawn' also fires on every respawn; these are once per connection
        if (!resolved) {
          installPhysicsPatches(domainBot);
          watchBreath(mfBot);
          mfBot.on('path_update', () => {
            const meta = this.getMeta(domainBot);
            if (meta.activeMode === 'defending') meta.isInterrupted = true;
          });
        }

        domainBot.setState(BotState.CONNECTED);
        if (!resolved) {
          resolved = true;
          console.log(`[MineflayerAdapter] ${domainBot.username} spawned`);
          resolve();
        } else {
          console.log(`[MineflayerAdapter] ${domainBot.username} respawned`);
        }
      });

      mfBot.on('death', () => {
        console.warn(`[MineflayerAdapter] ${domainBot.username} died — respawning in 1.5 s`);
        setTimeout(() => {
          try { mfBot.respawn(); } catch { /* ignore if already respawned */ }
        }, 1500);
      });

      mfBot.once('error', (err: Error) => {
        domainBot.setState(BotState.ERROR);
        console.error(`[MineflayerAdapter] ${domainBot.username} error: ${err.message}`);
        if (!resolved) { resolved = true; reject(err); }
      });

      mfBot.once('kicked', (reason: unknown) => {
        domainBot.setState(BotState.DISCONNECTED);
        console.warn(`[MineflayerAdapter] ${domainBot.username} kicked: ${JSON.stringify(reason)}`);
      });

      const eatIfNeeded = async (): Promise<void> => {
        // Regenerating needs a nearly full food bar, so a hurt bot eats earlier
        const shouldEat = mfBot.food <= 14 || (mfBot.health < 14 && mfBot.food < 18);
        if (mfBot.health > 0 && shouldEat) await this.eat(domainBot).catch(() => {});
      };
      runtimeOf(mfBot).eatIfNeeded = eatIfNeeded;
      runtimeOf(mfBot).replacePickaxe = () => this.survivalBehavior.replacePickaxe(domainBot);
      mfBot.on('health', () => {
        // For when no task is running; tasks eat between their own steps
        const busy = runtimeOf(mfBot).inCombat || runtimeOf(mfBot).hunting || mfBot.targetDigBlock || mfBot.pathfinder.isMoving();
        if (!busy) void eatIfNeeded();
      });

      mfBot.once('end', (reason: string) => {
        domainBot.setState(BotState.DISCONNECTED);
        console.warn(`[MineflayerAdapter] ${domainBot.username} disconnected: ${reason}`);
      });
    });
  }

  disconnect(domainBot: Bot): void {
    this.stop(domainBot);
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;
    mfBot.quit();
    domainBot.setState(BotState.DISCONNECTED);
  }

  moveTo(domainBot: Bot, x: number, y: number, z: number): Promise<void> {
    return this.movementBehavior.moveTo(domainBot, x, y, z);
  }

  follow(domainBot: Bot, targetUsername: string): void {
    this.movementBehavior.follow(domainBot, targetUsername);
  }

  stop(domainBot: Bot): void {
    this.stopPvp(domainBot);
    this.stopGuard(domainBot);
    this.stopDefend(domainBot);
    this.stopAvoid(domainBot);
    this.stopFarm(domainBot);
    this.stopExplore(domainBot);
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;
    mfBot.physicsEnabled = true;
    // Not stop(): it is deferred and would cancel the goal set right after this
    mfBot.pathfinder.setGoal(null);
    mfBot.clearControlStates();
    domainBot.setState(BotState.CONNECTED);
    this.getMeta(domainBot).activeMode = 'idle';
  }

  say(domainBot: Bot, message: string): void {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;
    mfBot.chat(message);
  }

  attack(domainBot: Bot, targetUsername: string): void {
    this.combatBehavior.attack(domainBot, targetUsername);
  }

  shareRelations(relations: RelationshipData): void {
    this.relations.replaceWith(relations);
  }

  pvp(domainBot: Bot, targetUsernames: string[]): void {
    this.combatBehavior.pvp(domainBot, targetUsernames, undefined, this.relations);
  }

  stopPvp(domainBot: Bot): void {
    this.combatBehavior.stopPvp(domainBot);
  }

  guard(domainBot: Bot, x: number, y: number, z: number, radius: number, excludeUsernames: string[]): void {
    this.guardBehavior.guard(domainBot, x, y, z, radius, excludeUsernames, this.relations);
  }

  stopGuard(domainBot: Bot): void {
    this.guardBehavior.stopGuard(domainBot);
  }

  bodyguard(domainBot: Bot, protectedUsername: string, radius: number, swarmUsernames: string[]): void {
    this.guardBehavior.bodyguard(domainBot, protectedUsername, radius, swarmUsernames, this.relations);
  }

  startDefend(domainBot: Bot, radius: number): void {
    this.defendBehavior.start(domainBot, radius);
  }

  stopDefend(domainBot: Bot): void {
    this.defendBehavior.stop(domainBot);
  }

  collect(domainBot: Bot, blockName: string, count: number, chestPos?: Vec3): Promise<void> {
    return this.miningBehavior.collect(domainBot, blockName, count, this.depositTo(chestPos));
  }

  digStairs(domainBot: Bot, site: BaseSite, lane: number, count: number): Promise<void> {
    return this.miningBehavior.digStairs(domainBot, site, lane, count);
  }

  // ── Building the base ─────────────────────────────────────────────────────

  survey(domainBot: Bot, near: Vec3): Vec3 {
    return this.baseBehavior.survey(domainBot, near);
  }

  levelYard(domainBot: Bot, site: BaseSite, fromEnd: boolean): Promise<void> {
    return this.baseBehavior.levelYard(domainBot, site, fromEnd);
  }

  placeAt(domainBot: Bot, itemName: string, spot: Vec3, center: Vec3): Promise<void> {
    return this.baseBehavior.placeAt(domainBot, itemName, spot, center);
  }

  smelt(domainBot: Bot, furnace: Vec3, input: string, fuel: string, count: number, fuelCount: number): Promise<void> {
    return this.baseBehavior.smelt(domainBot, furnace, input, fuel, count, fuelCount);
  }

  make(domainBot: Bot, itemName: string, count: number): Promise<void> {
    return this.survivalBehavior.make(domainBot, itemName, count);
  }

  findWood(domainBot: Bot): Promise<string> {
    return this.survivalBehavior.findWood(domainBot);
  }

  recover(domainBot: Bot, at: Vec3): Promise<void> {
    return this.survivalBehavior.recover(domainBot, at);
  }

  inspectChest(domainBot: Bot, chestPos: Vec3): Promise<void> {
    return this.storageBehavior.inspect(domainBot, chestPos);
  }

  fetch(domainBot: Bot, supplies: Supply[]): Promise<void> {
    return this.storageBehavior.fetch(domainBot, supplies);
  }

  collectVein(domainBot: Bot, blockName: string, count: number, chestPos?: Vec3): Promise<void> {
    return this.miningBehavior.collectVein(domainBot, blockName, count, this.depositTo(chestPos));
  }

  async quarry(domainBot: Bot, positions: Vec3[], chestPos?: Vec3): Promise<Vec3[]> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    // Tools wear out, and stone dug by hand drops nothing
    if (mfBot && !hasStoneGear(mfBot.inventory.items())) await this.gearUp(domainBot);
    return this.miningBehavior.quarry(domainBot, positions, this.depositTo(chestPos));
  }

  private depositTo(chestPos?: Vec3): DepositFn | undefined {
    return chestPos && (bot => this.depositAll(bot, chestPos));
  }

  depositAll(domainBot: Bot, chestPos: Vec3): Promise<void> {
    return this.storageBehavior.depositAll(domainBot, chestPos);
  }

  withdraw(domainBot: Bot, chestPos: Vec3, itemName: string, count: number): Promise<number> {
    return this.storageBehavior.withdraw(domainBot, chestPos, itemName, count);
  }

  equip(domainBot: Bot, itemName: string): Promise<void> {
    return this.inventoryBehavior.equip(domainBot, itemName);
  }

  eat(domainBot: Bot): Promise<void> {
    return this.inventoryBehavior.eat(domainBot);
  }

  farm(domainBot: Bot, centerX: number, centerZ: number, radius: number): Promise<void> {
    return this.farmBehavior.farm(domainBot, centerX, centerZ, radius);
  }

  stopFarm(domainBot: Bot): void {
    this.farmBehavior.stopFarm(domainBot);
  }

  explore(domainBot: Bot, direction: 'north' | 'south' | 'east' | 'west' | 'auto'): Promise<void> {
    return this.exploreBehavior.explore(domainBot, direction);
  }

  stopExplore(domainBot: Bot): void {
    this.exploreBehavior.stopExplore(domainBot);
  }

  avoid(domainBot: Bot, targetUsernames: string[], triggerRadius: number): void {
    this.avoidBehavior.avoid(domainBot, targetUsernames, triggerRadius);
  }

  stopAvoid(domainBot: Bot): void {
    this.avoidBehavior.stopAvoid(domainBot);
  }

  craftItem(domainBot: Bot, itemName: string, count: number): Promise<void> {
    return this.craftingBehavior.craft(domainBot, itemName, count);
  }

  scanNearbyChests(domainBot: Bot, x: number, y: number, z: number, radius: number): Promise<Array<{ x: number; y: number; z: number }>> {
    return this.storageBehavior.scanNearbyChests(domainBot, x, y, z, radius);
  }

  // ── Survival ──────────────────────────────────────────────────────────────

  gearUp(domainBot: Bot): Promise<void> {
    return this.survivalBehavior.gearUp(domainBot);
  }

  withdrawFood(domainBot: Bot, chestPos: Vec3, count: number): Promise<number> {
    return this.storageBehavior.withdrawFood(domainBot, chestPos, count);
  }

  loadCargo(domainBot: Bot, chestPos: Vec3, cargo: Cargo): Promise<number> {
    return this.storageBehavior.loadCargo(domainBot, chestPos, cargo);
  }

  hunt(domainBot: Bot, count: number, grounds: Vec3): Promise<void> {
    return this.survivalBehavior.hunt(domainBot, count, grounds);
  }

  shelterUntilDay(domainBot: Bot): Promise<void> {
    return this.survivalBehavior.shelterUntilDay(domainBot);
  }

  wander(domainBot: Bot, home: Vec3, radius: number): Promise<void> {
    return this.survivalBehavior.wander(domainBot, home, radius);
  }

  packChest(domainBot: Bot): Promise<void> {
    return this.survivalBehavior.packChest(domainBot);
  }

  travelTo(domainBot: Bot, destination: Vec3, radius: number): Promise<void> {
    return this.travelBehavior.travelTo(domainBot, destination, radius);
  }

  chase(domainBot: Bot, target: string, bearing: number, intel: SwarmIntel, mayStrike: () => boolean): Promise<void> {
    return this.chaseBehavior.chase(domainBot, target, bearing, intel, mayStrike);
  }

  async openView(domainBot: Bot): Promise<number> {
    if (!domainBot.isOnline()) throw new Error('bot offline');
    let view = this.views.get(domainBot.id);
    if (!view) {
      // Loaded only now: it is heavy, and most of the time nobody is watching
      const { BotView } = await import('../web/BotView');
      view = new BotView(() => domainBot.handle as MineflayerBot | null);
      this.views.set(domainBot.id, view);
    }
    return view.open();
  }

  positionOf(domainBot: Bot): Vec3 | null {
    return (domainBot.handle as MineflayerBot | null)?.entity?.position ?? null;
  }

  /** Where a player is, if this bot can see them from here. */
  locate(domainBot: Bot, username: string): Vec3 | null {
    const mfBot = domainBot.handle as MineflayerBot | null;
    return mfBot?.players?.[username]?.entity?.position ?? null;
  }

  /** Makes the routine that is running give up at its next step. */
  setCancelled(domainBot: Bot, cancelled: boolean): void {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (mfBot) runtimeOf(mfBot).cancelled = cancelled;
  }
}