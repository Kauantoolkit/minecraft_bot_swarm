import type { RelationshipData } from '../domain/value-objects/PlayerRelationship';

// ── Shared types ─────────────────────────────────────────────────────────────

export interface SerializedVec3 {
  x: number;
  y: number;
  z: number;
}

export interface ItemSummary {
  name: string;
  count: number;
}

/** Top block of one cell of the map. `x` and `z` count cells, not blocks. */
export interface TerrainCell {
  x: number;
  z: number;
  y: number;
  block: string;
}

export type TaskStatus = 'idle' | 'running' | 'complete' | 'failed';

export interface BotSnapshot {
  botId: string;
  username: string;
  health: number;
  food: number;
  position: SerializedVec3 | null;
  inventory: ItemSummary[];
  mode: string;
  role: string;
  currentTaskId: string | null;
  taskStatus: TaskStatus;
  connected: boolean;
  /** Minecraft ticks, 0–23999. */
  timeOfDay: number;
}

// ── Worker bootstrap data ─────────────────────────────────────────────────────

export interface BotWorkerData {
  botId: string;
  username: string;
  /** Proxy URL in socks5://[user:pass@]host:port format — matches ProxyConfig.url */
  proxyUrl?: string;
  server: {
    host: string;
    port: number;
    version: string | false;
  };
}

// ── Task descriptors (serialisable across thread boundary) ────────────────────

/** What goes from the chest of one base to the chest of another. */
export type Cargo = 'food' | 'materials';
/** Why a haul failed when the chest had none of the cargo. */
export const NOTHING_TO_CARRY = 'Nothing to carry';
/** Water, lava or the end of the staircase: the mine has to go another way. */
export const MINE_BLOCKED = 'The mine cannot go on this way';

/** Something to take from a chest before starting a job. */
export interface Supply {
  chestPos: SerializedVec3;
  itemName: string;
  count: number;
}

export interface SerializedSite {
  center: SerializedVec3;
  mineSide: number;
}

export type TaskDescriptor =
  | { id: string; type: 'idle';         params: { durationMs?: number } }
  | { id: string; type: 'gear';         params: { /** What the base already has for it. */ supplies: Supply[] } }
  | { id: string; type: 'hunt';         params: { count: number; grounds: SerializedVec3; /** Try the food stored here first. */ chestPos?: SerializedVec3 } }
  | { id: string; type: 'chase';        params: { target: string; /** Side of the target this bot takes, in radians. */ bearing: number } }
  | { id: string; type: 'shelter';      params: Record<string, never> }
  | { id: string; type: 'wander';       params: { home: SerializedVec3; radius: number } }
  | { id: string; type: 'travel';       params: { destination: SerializedVec3; radius: number } }
  | { id: string; type: 'pack_chest';   params: { supplies: Supply[] } }
  | { id: string; type: 'mine';         params: { blockName: string; count: number; chestPos?: SerializedVec3 } }
  | { id: string; type: 'dig_mine';     params: { site: SerializedSite; /** Which side of the staircase. */ lane: number; count: number } }
  | { id: string; type: 'survey';       params: { near: SerializedVec3 } }
  | { id: string; type: 'level_yard';   params: { site: SerializedSite; /** Starts from the other end, to meet whoever began first. */ fromEnd: boolean } }
  | { id: string; type: 'inspect';      params: { chestPos: SerializedVec3 } }
  | { id: string; type: 'make';         params: { itemName: string; count: number; supplies: Supply[]; /** Where the result goes, unless the bot keeps it. */ chestPos?: SerializedVec3 } }
  | { id: string; type: 'place';        params: { itemName: string; spots: SerializedVec3[]; center: SerializedVec3; supplies: Supply[]; /** For chests: what to register them under. */ storageLabel?: string } }
  | { id: string; type: 'smelt';        params: { furnace: SerializedVec3; input: Supply[]; fuel: Supply[]; chestPos: SerializedVec3 } }
  | { id: string; type: 'recover';      params: { at: SerializedVec3 } }
  | { id: string; type: 'collect_wood'; params: { count: number; chestPos?: SerializedVec3; /** Where the colony last found trees. */ forest?: SerializedVec3 } }
  | { id: string; type: 'deposit';      params: { chestPos: SerializedVec3 } }
  | { id: string; type: 'haul';         params: { pickup: SerializedVec3; dropoff: SerializedVec3; cargo: Cargo; /** Fail instead of walking with nothing. */ required: boolean } }
  | { id: string; type: 'guard';      params: { x: number; y: number; z: number; radius: number } }
  | { id: string; type: 'farm';         params: { centerX: number; centerZ: number; radius: number } }
  | { id: string; type: 'explore';      params: { direction: 'north' | 'south' | 'east' | 'west' | 'auto' } }
  | { id: string; type: 'craft';         params: { itemName: string; count: number } };

// ── Main → Worker messages ────────────────────────────────────────────────────

export type MainToWorkerMsg =
  // Lifecycle
  | { type: 'STOP' }

  // Operator commands — fire-and-forget
  | { type: 'CMD_FOLLOW';       username: string }
  | { type: 'CMD_STOP' }
  | { type: 'CMD_SAY';          message: string }
  | { type: 'CMD_ATTACK';       username: string }
  | { type: 'CMD_PVP';          usernames: string[] }
  | { type: 'CMD_STOP_PVP' }
  | { type: 'CMD_GUARD';        x: number; y: number; z: number; radius: number; excludeUsernames: string[] }
  | { type: 'CMD_STOP_GUARD' }
  | { type: 'CMD_BODYGUARD';    protectedUsername: string; radius: number; swarmUsernames: string[] }
  | { type: 'CMD_DEFEND';       radius: number }
  | { type: 'CMD_STOP_DEFEND' }
  | { type: 'CMD_AVOID';        usernames: string[]; radius: number }
  | { type: 'CMD_STOP_AVOID' }
  | { type: 'CMD_FARM';         centerX: number; centerZ: number; radius: number }
  | { type: 'CMD_STOP_FARM' }
  | { type: 'CMD_EXPLORE';      direction: 'north' | 'south' | 'east' | 'west' | 'auto' }
  | { type: 'CMD_STOP_EXPLORE' }

  // Operator commands — async (carry reqId for response correlation)
  | { type: 'CMD_MOVE_TO';       reqId: string; x: number; y: number; z: number }
  | { type: 'CMD_COLLECT';       reqId: string; blockName: string; count: number; chestPos?: SerializedVec3 }
  | { type: 'CMD_COLLECT_VEIN';  reqId: string; blockName: string; count: number; chestPos?: SerializedVec3 }
  | { type: 'CMD_QUARRY';        reqId: string; positions: SerializedVec3[]; chestPos?: SerializedVec3 }
  | { type: 'CMD_DEPOSIT_ALL';   reqId: string; chestPos: SerializedVec3 }
  | { type: 'CMD_WITHDRAW';      reqId: string; chestPos: SerializedVec3; itemName: string; count: number }
  | { type: 'CMD_EQUIP';         reqId: string; itemName: string }
  | { type: 'CMD_EAT';           reqId: string }

  // Task assignments from Orchestrator
  | { type: 'ASSIGN_TASK'; descriptor: TaskDescriptor }
  | { type: 'CANCEL_TASK' }

  // Intel pushed from Orchestrator to all workers
  | { type: 'RELATIONS';         relations: RelationshipData }
  | { type: 'WATCH_FOR';         usernames: string[] }
  | { type: 'SITES';             sites: SerializedSite[] }
  | { type: 'PLAYER_SPOTTED';    target: string; position: SerializedVec3; reportedBy: string; /** The pack is in place: attack. */ strike: boolean }

  // Storage zone scan
  | { type: 'CMD_SCAN_STORAGE';  reqId: string; x: number; y: number; z: number; radius: number }
  // Not an order: the bot goes on with what it is doing
  | { type: 'OPEN_VIEW';         reqId: string };

// ── Worker → Main messages ────────────────────────────────────────────────────

export type WorkerToMainMsg =
  | { type: 'READY' }
  | { type: 'ERROR';          error: string }
  | { type: 'DISCONNECTED';   reason: string }
  | { type: 'STATE_UPDATE';   snapshot: BotSnapshot }
  | { type: 'TASK_COMPLETE';  taskId: string }
  | { type: 'TASK_FAILED';    taskId: string; error: string; retryable: boolean }
  | { type: 'CMD_RESULT';     reqId: string; success: boolean; error?: string; value?: unknown }
  | { type: 'PLAYER_SPOTTED'; target: string; position: SerializedVec3 }
  | { type: 'HIT_BY_PLAYER';  username: string }
  | { type: 'TERRAIN_SEEN';   cells: TerrainCell[] }
  | { type: 'CHAT_MSG';       username: string; message: string }
  | { type: 'CHESTS_PLACED';  label: string; positions: SerializedVec3[] }
  | { type: 'CHEST_SEEN';     position: SerializedVec3; items: ItemSummary[]; usedSlots: number }
  | { type: 'SITE_FOUND';     center: SerializedVec3 }
  | { type: 'DIED';           position: SerializedVec3 }
  | { type: 'LOG';            level: 'info' | 'warn' | 'error'; message: string };
