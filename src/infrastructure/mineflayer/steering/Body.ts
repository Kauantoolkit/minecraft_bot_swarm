import type { Vec3 } from 'vec3';
import type { Meeting, Pursuer } from './foresight';

export interface Keys { forward: boolean; jump: boolean; sprint: boolean; sneak: boolean }

/** What moving takes from a bot. The game has one, and the tests another that runs without a server. */
export interface Body {
  readonly position: Vec3;
  readonly velocity: Vec3;
  readonly onGround: boolean;
  /** Which block is in a cell, or null where the world has not loaded. */
  stateAt(x: number, y: number, z: number): number | null;
  /** Ticks it takes to dig a block with the best tool it carries. Infinity when it cannot. */
  digTicks(state: number): number;
  /** Blocks it carries that nobody misses: what bridges and towers are made of. */
  spareBlocks(): number;
  press(keys: Keys): void;
  look(yaw: number, pitch: number): void;
  dig(cell: Vec3): Promise<void>;
  stopDigging(): void;
  /** Places a spare block in a cell, leaning on a solid neighbor. */
  place(cell: Vec3, against: Vec3): Promise<void>;
}

/** What a colony adds to the laws of the game. */
export interface Rules {
  mayBreak(x: number, y: number, z: number): boolean;
  mayPlace(x: number, y: number, z: number): boolean;
  mayEnter(x: number, y: number, z: number): boolean;
  /** Extra ticks for going through a cell: next to a monster, along an edge. */
  penalty(x: number, y: number, z: number): number;
  /** A gate that will be open by the time it gets there, or a trapdoor that holds nobody. */
  isPassage(x: number, y: number, z: number): boolean;
  /** Where one can jump to from here, over something that cannot be walked. */
  leapsFrom(x: number, y: number, z: number): Vec3[];
  leap(from: Vec3, to: Vec3): Promise<void>;
  /** The monsters to keep in mind for a path. */
  readonly pursuers: readonly Pursuer[];
  /** Ticks it takes to fight a way through a meeting. Infinity when nobody should try. */
  priceOf(meeting: Meeting): number;
}

export const NO_RULES: Rules = {
  mayBreak: () => true, mayPlace: () => true, mayEnter: () => true, penalty: () => 0,
  isPassage: () => false, leapsFrom: () => [], leap: async () => {},
  pursuers: [], priceOf: () => Infinity,
};
