import { Bot } from '../../domain/entities/Bot';
import { RelationshipData } from '../../domain/value-objects/PlayerRelationship';
import { ConnectionOptions } from '../network/NetworkProvider';
import { Vec3 } from 'vec3';

/**
 * Abstraction over bot command dispatch.
 *
 * MineflayerAdapter (direct, single-thread) and WorkerCommandAdapter (per-bot
 * worker threads) both implement this interface, allowing the rest of the
 * application to remain unaware of the execution model.
 */
export interface IBotAdapter {
  // Lifecycle
  spawn(bot: Bot, options: ConnectionOptions): Promise<void>;
  disconnect(bot: Bot): void;
  getMode(bot: Bot): string;
  positionOf(bot: Bot): Vec3 | null;
  /** Starts the 3D view of what this bot sees. Returns its local port. */
  openView(bot: Bot): Promise<number>;

  // Movement
  moveTo(bot: Bot, x: number, y: number, z: number): Promise<void>;
  follow(bot: Bot, targetUsername: string): void;
  stop(bot: Bot): void;

  // Chat
  say(bot: Bot, message: string): void;

  // Combat
  attack(bot: Bot, targetUsername: string): void;
  /** Who the bots may attack in the modes below. Applies to the ones already on too. */
  shareRelations(relations: RelationshipData): void;
  pvp(bot: Bot, targetUsernames: string[]): void;
  stopPvp(bot: Bot): void;
  guard(bot: Bot, x: number, y: number, z: number, radius: number, excludeUsernames: string[]): void;
  stopGuard(bot: Bot): void;
  bodyguard(bot: Bot, protectedUsername: string, radius: number, swarmUsernames: string[]): void;
  startDefend(bot: Bot, radius: number): void;
  stopDefend(bot: Bot): void;
  avoid(bot: Bot, targetUsernames: string[], triggerRadius: number): void;
  stopAvoid(bot: Bot): void;

  // Resources. With a chest, the bot empties its bag there and goes on
  collect(bot: Bot, blockName: string, count: number, chestPos?: Vec3): Promise<void>;
  collectVein(bot: Bot, blockName: string, count: number, chestPos?: Vec3): Promise<void>;
  /** Digs these blocks. Returns the ones it could not dig. */
  quarry(bot: Bot, positions: Vec3[], chestPos?: Vec3): Promise<Vec3[]>;
  depositAll(bot: Bot, chestPos: Vec3): Promise<void>;
  withdraw(bot: Bot, chestPos: Vec3, itemName: string, count: number): Promise<number>;

  // Inventory
  equip(bot: Bot, itemName: string): Promise<void>;
  eat(bot: Bot): Promise<void>;

  // Farm / Explore
  farm(bot: Bot, centerX: number, centerZ: number, radius: number): Promise<void>;
  stopFarm(bot: Bot): void;
  explore(bot: Bot, direction: 'north' | 'south' | 'east' | 'west' | 'auto'): Promise<void>;
  stopExplore(bot: Bot): void;
}
