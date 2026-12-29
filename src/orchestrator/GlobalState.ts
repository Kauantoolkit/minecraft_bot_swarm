import type { BotSnapshot, SerializedVec3 } from '../ipc/messages';

/** Full view of a single bot maintained by the Orchestrator. */
export interface BotRecord extends BotSnapshot {
  base: string | null;  // label of the base it lives in
  failCount: number;    // consecutive task failures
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

/** Merge a fresh BotSnapshot into an existing BotRecord. */
export function applySnapshot(record: BotRecord, snap: BotSnapshot): void {
  Object.assign(record, snap);
}
