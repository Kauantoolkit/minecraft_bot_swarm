import type { BotSnapshot, TaskStatus, SerializedVec3 } from '../ipc/messages';

export type Role =
  | 'miner'
  | 'hauler'
  | 'builder'
  | 'farmer'
  | 'settler'            // main base: whatever it needs next
  | 'unassigned';

/** Full view of a single bot maintained by the Orchestrator. */
export interface BotRecord extends BotSnapshot {
  role: Role;
  base: string | null;  // label of the base it lives in
  failCount: number;    // consecutive task failures — used for role rebalancing
  lastTaskAt: number;   // epoch ms
}

/** Shared colony state — lives in the main thread only. */
export interface GlobalState {
  bots:          Map<string, BotRecord>;
  storagePos:    SerializedVec3 | null;
  threats:       Set<string>;          // hostile player usernames
}

export function createGlobalState(): GlobalState {
  return {
    bots:       new Map(),
    storagePos: null,
    threats:    new Set(),
  };
}

/** Merge a fresh BotSnapshot into an existing BotRecord, preserving role/failCount. */
export function applySnapshot(record: BotRecord, snap: BotSnapshot): void {
  // Preserve orchestrator-owned fields — the worker always sends role:'unassigned'
  // and Object.assign would overwrite the role the orchestrator just assigned.
  const { role, failCount, lastTaskAt } = record;
  Object.assign(record, snap);
  record.role        = role;
  record.failCount   = failCount;
  record.lastTaskAt  = lastTaskAt;
}
