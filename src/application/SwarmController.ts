import { IBotRepository } from '../domain/repositories/IBotRepository';
import { ISwarmService } from '../domain/services/ISwarmService';
import { IBotAdapter } from '../infrastructure/mineflayer/IBotAdapter';
import { QuarryQueue } from '../infrastructure/mining/QuarryQueue';
import { StorageCache } from '../infrastructure/storage/StorageCache';
import { SwarmIntel } from './SwarmIntel';
import { PlayerRelationshipStore } from '../domain/value-objects/PlayerRelationship';
import { Bot } from '../domain/entities/Bot';
import { Vec3 } from 'vec3';

export type BotTarget = string[] | undefined; // usernames / IDs, undefined = all

export class SwarmController implements ISwarmService {
  private readonly quarryQueue = new QuarryQueue();
  readonly intel     = new SwarmIntel();
  readonly relations = new PlayerRelationshipStore();

  constructor(
    private readonly repository: IBotRepository,
    private readonly adapter: IBotAdapter,
    readonly storage: StorageCache,
  ) {}

  /**
   * Resolve target to online bot list.
   * If target is undefined → all online bots.
   * If target is a string array → filter by username or id.
   */
  private resolve(target?: BotTarget): Bot[] {
    const all = this.repository.findAll().filter(b => b.isOnline());
    if (!target || target.length === 0) return all;
    return all.filter(b => target.includes(b.username) || target.includes(b.id));
  }

  private log(action: string, bots: Bot[]): void {
    console.log(`[Swarm] ${action} → ${bots.length} bot(s): ${bots.map(b => b.username).join(', ')}`);
  }

  // ─── Movement ─────────────────────────────────────────────────────────────

  async moveAllTo(x: number, y: number, z: number, target?: BotTarget): Promise<void> {
    const bots = this.resolve(target);
    this.log(`move(${x},${y},${z})`, bots);
    await Promise.allSettled(
      bots.map(bot =>
        this.adapter.moveTo(bot, x, y, z).catch(err =>
          console.warn(`[Swarm] ${bot.username} move failed: ${err.message}`),
        ),
      ),
    );
  }

  followAll(targetUsername: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`follow(${targetUsername})`, bots);
    bots.forEach(bot => this.adapter.follow(bot, targetUsername));
  }

  stopAll(target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log('stop', bots);
    bots.forEach(bot => this.adapter.stop(bot));
  }

  // ─── Chat ─────────────────────────────────────────────────────────────────

  sayAll(message: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`say("${message}")`, bots);
    bots.forEach(bot => this.adapter.say(bot, message));
  }

  // ─── Combat ───────────────────────────────────────────────────────────────

  attackAll(targetUsername: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`attack(${targetUsername})`, bots);
    bots.forEach(bot => this.adapter.attack(bot, targetUsername));
  }

  pvpAll(targetUsernames: string[], target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`pvp([${targetUsernames.join(', ')}])`, bots);
    bots.forEach(bot => this.adapter.pvp(bot, targetUsernames, this.intel, this.relations));
  }

  bodyguardAll(protectedUsername: string, radius: number, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`bodyguard(${protectedUsername})`, bots);
    const swarmUsernames = bots.map(b => b.username);
    bots.forEach(bot => this.adapter.bodyguard(bot, protectedUsername, radius, swarmUsernames, this.relations, this.intel));
  }

  guardAll(x: number, y: number, z: number, radius: number, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`guard(${x},${y},${z} r=${radius})`, bots);
    const botUsernames = bots.map(b => b.username);
    bots.forEach(bot => this.adapter.guard(bot, x, y, z, radius, botUsernames, this.relations));
  }

  defendAll(radius: number, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`defend(r=${radius})`, bots);
    bots.forEach(bot => this.adapter.startDefend(bot, radius));
  }

  stopDefendAll(target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log('stopDefend', bots);
    bots.forEach(bot => this.adapter.stopDefend(bot));
  }

  avoidAll(targetUsernames: string[], radius: number, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`avoid([${targetUsernames.join(', ')}] r=${radius})`, bots);
    bots.forEach(bot => this.adapter.avoid(bot, targetUsernames, radius));
  }

  // ─── Resources ────────────────────────────────────────────────────────────

  collectAll(blockName: string, count: number, storageLabel?: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`collect(${blockName} x${count}${storageLabel ? ` →${storageLabel}` : ''})`, bots);
    bots.forEach(bot => {
      const onFull = storageLabel ? this.makeDepositFn(storageLabel, bot) : undefined;
      this.adapter.collect(bot, blockName, count, onFull).catch(err =>
        console.warn(`[Swarm] ${bot.username} collect error: ${err.message}`),
      );
    });
  }

  collectVeinAll(blockName: string, count: number, storageLabel?: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`collectVein(${blockName} x${count}${storageLabel ? ` →${storageLabel}` : ''})`, bots);
    bots.forEach(bot => {
      const onFull = storageLabel ? this.makeDepositFn(storageLabel, bot) : undefined;
      this.adapter.collectVein(bot, blockName, count, onFull).catch(err =>
        console.warn(`[Swarm] ${bot.username} vein error: ${err.message}`),
      );
    });
  }

  quarryAll(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, storageLabel?: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.quarryQueue.load(x1, y1, z1, x2, y2, z2);
    this.log(`quarry${storageLabel ? ` →${storageLabel}` : ''}`, bots);
    bots.forEach(bot => {
      const onFull = storageLabel ? this.makeDepositFn(storageLabel, bot) : undefined;
      this.adapter.quarryFromQueue(bot, this.quarryQueue, onFull).catch(err =>
        console.warn(`[Swarm] ${bot.username} quarry error: ${err.message}`),
      );
    });
  }

  depositAll(storageLabel: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    bots.forEach(bot => {
      const chestPos = this.resolveChestPos(storageLabel, bot);
      if (!chestPos) return;
      this.adapter.depositAll(bot, chestPos).catch(err =>
        console.warn(`[Swarm] ${bot.username} deposit error: ${err.message}`),
      );
    });
  }

  withdraw(storageLabel: string, itemName: string, count: number, target?: BotTarget): void {
    const bots = this.resolve(target);
    bots.forEach(bot => {
      const chestPos = this.resolveChestPos(storageLabel, bot);
      if (!chestPos) return;
      this.adapter.withdraw(bot, chestPos, itemName, count).catch(err =>
        console.warn(`[Swarm] ${bot.username} withdraw error: ${err.message}`),
      );
    });
  }

  // ─── Storage helpers ───────────────────────────────────────────────────────

  private resolveChestPos(label: string, bot: Bot): Vec3 | null {
    if (label === 'nearest') {
      const mfBot = bot.handle as { entity?: { position?: Vec3 } } | null;
      const botPos = mfBot?.entity?.position;
      if (!botPos) return null;
      return this.storage.getNearest(botPos)?.pos ?? null;
    }
    const pos = this.storage.getByLabel(label);
    if (!pos) console.warn(`[Swarm] unknown storage label "${label}"`);
    return pos;
  }

  private makeDepositFn(label: string, bot: Bot) {
    return async (domainBot: Bot) => {
      const mfBot = bot.handle as { entity?: { position?: Vec3 } } | null;
      const botPos = mfBot?.entity?.position;
      const chestPos = label === 'nearest' && botPos
        ? this.storage.getNearest(botPos)?.pos
        : this.storage.getByLabel(label);
      if (!chestPos) {
        console.warn(`[Swarm] ${domainBot.username}: no storage for label "${label}" — skipping deposit`);
        return;
      }
      await this.adapter.depositAll(domainBot, chestPos);
    };
  }

  farmAll(centerX: number, centerZ: number, radius: number, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`farm(${centerX},${centerZ} r=${radius})`, bots);
    bots.forEach(bot => {
      this.adapter.farm(bot, centerX, centerZ, radius).catch(err =>
        console.warn(`[Swarm] ${bot.username} farm error: ${err.message}`),
      );
    });
  }

  exploreAll(direction: 'north' | 'south' | 'east' | 'west' | 'auto', target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`explore(${direction})`, bots);
    bots.forEach(bot => {
      this.adapter.explore(bot, direction).catch(err =>
        console.warn(`[Swarm] ${bot.username} explore error: ${err.message}`),
      );
    });
  }

  // ─── Inventory ────────────────────────────────────────────────────────────

  equipAll(itemName: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`equip(${itemName})`, bots);
    bots.forEach(bot => {
      this.adapter.equip(bot, itemName).catch(err =>
        console.warn(`[Swarm] ${bot.username} equip error: ${err.message}`),
      );
    });
  }

  eatAll(target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log('eat', bots);
    bots.forEach(bot => {
      this.adapter.eat(bot).catch(err =>
        console.warn(`[Swarm] ${bot.username} eat error: ${err.message}`),
      );
    });
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  disconnectAll(target?: BotTarget): void {
    const bots = target ? this.resolve(target) : this.repository.findAll();
    this.log('disconnect', bots);
    bots.forEach(bot => this.adapter.disconnect(bot));
  }

  status(): void {
    const bots = this.repository.findAll();
    if (bots.length === 0) { console.log('[Swarm] No bots registered.'); return; }
    bots.forEach(bot => console.log(`  ${bot}`));
    const online = bots.filter(b => b.isOnline()).length;
    console.log(`  Online: ${online}/${bots.length}`);
  }
}
