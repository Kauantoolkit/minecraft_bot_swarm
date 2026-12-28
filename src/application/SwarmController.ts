import { IBotRepository } from '../domain/repositories/IBotRepository';
import { ISwarmService } from '../domain/services/ISwarmService';
import { IBotAdapter } from '../infrastructure/mineflayer/IBotAdapter';
import { QuarryQueue } from '../infrastructure/mining/QuarryQueue';
import { StorageCache } from '../infrastructure/storage/StorageCache';
import { PlayerRelationshipStore, RELATIONSHIPS_FILE } from '../domain/value-objects/PlayerRelationship';
import { Bot } from '../domain/entities/Bot';
import { Vec3 } from 'vec3';

/** Small enough for a bot that leaves not to hold much back from the others. */
const QUARRY_BATCH = 8;

interface QuarryWorker {
  bot: Bot;
  chestPos?: Vec3;
}

export type BotTarget = string[] | undefined; // usernames / IDs, undefined = all

export class SwarmController implements ISwarmService {
  readonly relations: PlayerRelationshipStore;

  constructor(
    private readonly repository: IBotRepository,
    private readonly adapter: IBotAdapter,
    readonly storage: StorageCache,
  ) {
    this.relations = new PlayerRelationshipStore(RELATIONSHIPS_FILE, data => adapter.shareRelations(data));
    adapter.shareRelations(this.relations.toData());
  }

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
    bots.forEach(bot => this.adapter.pvp(bot, targetUsernames));
  }

  bodyguardAll(protectedUsername: string, radius: number, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`bodyguard(${protectedUsername})`, bots);
    bots.forEach(bot => this.adapter.bodyguard(bot, protectedUsername, radius, this.swarmUsernames()));
  }

  guardAll(x: number, y: number, z: number, radius: number, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`guard(${x},${y},${z} r=${radius})`, bots);
    bots.forEach(bot => this.adapter.guard(bot, x, y, z, radius, this.swarmUsernames()));
  }

  /** Everybody, and not just who got the order: bots never attack each other. */
  private swarmUsernames(): string[] {
    return this.repository.findAll().map(bot => bot.username);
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
      const chestPos = storageLabel ? this.resolveChestPos(storageLabel, bot) : undefined;
      if (chestPos === null) return;
      this.adapter.collect(bot, blockName, count, chestPos).catch(err =>
        console.warn(`[Swarm] ${bot.username} collect error: ${err.message}`),
      );
    });
  }

  collectVeinAll(blockName: string, count: number, storageLabel?: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`collectVein(${blockName} x${count}${storageLabel ? ` →${storageLabel}` : ''})`, bots);
    bots.forEach(bot => {
      const chestPos = storageLabel ? this.resolveChestPos(storageLabel, bot) : undefined;
      if (chestPos === null) return;
      this.adapter.collectVein(bot, blockName, count, chestPos).catch(err =>
        console.warn(`[Swarm] ${bot.username} vein error: ${err.message}`),
      );
    });
  }

  quarryAll(from: Vec3, to: Vec3, storageLabel?: string, target?: BotTarget): void {
    const bots = this.resolve(target);
    this.log(`quarry${storageLabel ? ` →${storageLabel}` : ''}`, bots);
    const crew: QuarryWorker[] = [];
    for (const bot of bots) {
      const chestPos = storageLabel ? this.resolveChestPos(storageLabel, bot) : undefined;
      if (chestPos !== null) crew.push({ bot, chestPos });
    }
    void this.digQuarry(from, to, crew);
  }

  private async digQuarry(from: Vec3, to: Vec3, crew: QuarryWorker[]): Promise<void> {
    let queue = new QuarryQueue(from, to);
    // The second pass removes the blocks that bots placed to climb out with their load,
    // so nobody goes to the chest after it
    for (let pass = 1; pass <= 2 && crew.length > 0; pass++) {
      queue = new QuarryQueue(from, to);
      const stayed = await Promise.all(crew.map(worker => this.digFrom(queue, worker, pass === 1)));
      crew = crew.filter((_, i) => stayed[i]);
    }
    const { remaining, total } = queue;
    console.log(`[Swarm] quarry over: ${remaining > 0 ? `up to ${remaining} of ${total} blocks left` : `all ${total} blocks cleared`}`);
  }

  /** One bot digging until there is nothing left to hand out. Returns false if something took the bot away. */
  private async digFrom(queue: QuarryQueue, { bot, chestPos }: QuarryWorker, deliver: boolean): Promise<boolean> {
    let batch = queue.take(QUARRY_BATCH);
    try {
      while (batch.length > 0) {
        const missed = await this.adapter.quarry(bot, batch, chestPos);
        batch = [];
        queue.reportMissed(missed);
        batch = queue.take(QUARRY_BATCH);
      }
      if (chestPos && deliver) await this.adapter.depositAll(bot, chestPos);
      return true;
    } catch (err) {
      queue.giveBack(batch);
      console.warn(`[Swarm] ${bot.username} left the quarry: ${(err as Error).message}`);
      return false;
    }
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
    const from = this.adapter.positionOf(bot);
    const pos = label === 'nearest'
      ? from && this.storage.getNearest(from)?.pos
      : this.storage.getByLabel(label);
    if (!pos) console.warn(`[Swarm] ${bot.username}: no storage "${label}"`);
    return pos ?? null;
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
