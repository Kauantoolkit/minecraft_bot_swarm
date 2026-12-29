/**
 * Physics patches for mineflayer 1.21.
 *
 * Mineflayer occasionally produces NaN/Inf velocity vectors on 1.21 servers,
 * which crashes the internal physics simulation and freezes the bot in place.
 * These patches intercept velocity at three layers to prevent that:
 *
 *   1. Velocity property setter on the entity object — clamps on assignment.
 *   2. fixVelocityPackets — the source of the NaN: the protocol data names the
 *      field `velocity`, mineflayer reads `velocityX/Y/Z`.
 *   3. Watchdog setInterval — detects and corrects NaN velocity every 50 ms.
 *
 * It also fixes climbing by placing blocks (fixTowering) and bots that get
 * stuck against a block (fixWallContact).
 */

import { Bot as MineflayerBot } from 'mineflayer';
import { Movements } from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { ts } from '../utils';
import { isGate } from '../behaviors/gates';
import { caveCheck } from '../surface';
import { isBuiltGround, isGateSpot, isJumpOverMoat, isKeptFree, isMoat, isNearEntrance, isNextToMoat } from '../sites';

// ─── Pure helpers ─────────────────────────────────────────────────────────────

export function clampVelocity(vec: Vec3): Vec3 {
  return new Vec3(
    isNaN(vec.x) || !isFinite(vec.x) ? 0 : vec.x,
    isNaN(vec.y) || !isFinite(vec.y) ? 0 : vec.y,
    isNaN(vec.z) || !isFinite(vec.z) ? 0 : vec.z,
  );
}

export function vecIsNaN(vec: Vec3): boolean {
  return isNaN(vec.x) || isNaN(vec.y) || isNaN(vec.z);
}

// ─── Movement factory ─────────────────────────────────────────────────────────

// Blocks that are always impassable regardless of movement mode.
const FATAL_BLOCK_NAMES = [
  'lava', 'flowing_lava',
  'fire', 'soul_fire',
  'magma_block',
  'cactus',
  'sweet_berry_bush',
  'wither_rose',
  'cobweb',
];

// Additional blocks treated as impassable in "dry" mode (mining navigation).
const WATER_BLOCK_NAMES = ['water', 'flowing_water'];
const WATER_PLANTS = ['kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'];

// Blocks the bot can place as scaffolding to climb up (checked against inventory).
const SCAFFOLDING_BLOCK_NAMES = [
  'dirt', 'cobblestone', 'stone', 'gravel', 'sand',
  'netherrack', 'cobbled_deepslate', 'andesite', 'diorite', 'granite',
];

/** The pathfinder gives up on any move that costs more than 100. */
const FORBIDDEN = 1_000;
const AFLOAT_DIG_FACTOR = 5;
const EDGE_COST = 4;
const WATERFALL_COST = 30;
const CACTUS_COST = 8;
const CACTUS_SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

type McData = { blocksByName: Record<string, { id: number } | undefined>; itemsByName: Record<string, { id: number } | undefined> };

/** Whether the water of a cell runs over an edge right next to it, with a fall that hurts. */
function isNextToWaterfall(mfBot: MineflayerBot, cell: Vec3): boolean {
  return CACTUS_SIDES.some(side => [0, -1, -2, -3, -4].every(down => {
    const block = mfBot.blockAt(cell.offset(side.x, down, side.z), false);
    return !!block && block.boundingBox === 'empty' && (down === 0 || block.name !== 'water' || Number(block.metadata) >= 8);
  }));
}

function buildMovements(mfBot: MineflayerBot, avoidWater: boolean, scaffold = false): Movements {
  const mcData = require('minecraft-data')(mfBot.version) as McData;
  const movements = new Movements(mfBot);

  // Counted down to the block it lands on, so this is a fall of 3, which does not hurt
  movements.maxDropDown = 4;
  // Swimming is slow and bots drown: only cross water when going around is much longer
  (movements as Movements & { liquidCost: number }).liquidCost = 6; // missing in the typings
  
  // Walking around is better than leaving blocks behind, which also close the way back
  (movements as Movements & { placeCost: number }).placeCost = 10;

  // 2. Garanta que o bot possa quebrar folhas para chegar no tronco
  movements.canDig = true;

  const avoid = avoidWater
    ? [...FATAL_BLOCK_NAMES, ...WATER_BLOCK_NAMES]
    : FATAL_BLOCK_NAMES;

  for (const name of avoid) {
    const block = mcData.blocksByName[name];
    if (block) movements.blocksToAvoid.add(block.id);
  }

  // Always full of water, but the pathfinder takes them for dry land and plans a walk on the bottom
  for (const name of WATER_PLANTS) {
    const block = mcData.blocksByName[name];
    if (block) movements.liquids.add(block.id);
  }
  const isInCave = caveCheck(mfBot);
  // Nobody goes down there, and whoever fell in has to be able to move
  const isInTheMoat = !!mfBot.entity && isMoat(mfBot.entity.position.floored());
  // The body floats, so a path under the surface can never be followed
  const underwater = (block: { position: Vec3; liquid?: boolean }): number =>
    (block.liquid && ['water', ...WATER_PLANTS].includes(mfBot.blockAt(block.position.offset(0, 1, 0), false)?.name ?? '') ? 30 : 0);
  (movements as unknown as { exclusionAreasStep: Array<typeof underwater> }).exclusionAreasStep.push(
    underwater, block => (!isInTheMoat && isMoat(block.position) ? FORBIDDEN : 0),
    block => (block.position && isInCave(block.position) ? FORBIDDEN : 0),
    // The current takes whoever comes close over the edge
    block => (block.position && block.liquid && isNextToWaterfall(mfBot, block.position) ? WATERFALL_COST : 0),
    // Around the base, not along the edge of the moat
    block => (isNextToMoat(block.position) ? EDGE_COST : 0),
    // Brushing against one hurts, and the body is not in the middle of the path when it runs.
    // Where the world has not loaded yet, the pathfinder makes up a block without a position
    block => (block.position && CACTUS_SIDES.some(side => mfBot.blockAt(block.position.plus(side), false)?.name === 'cactus') ? CACTUS_COST : 0),
  );

  // The pathfinder asks about the cells it goes through, but not about the one where a fall ends
  const planner = movements as unknown as { getNeighbors(node: Vec3): Array<{ x: number; y: number; z: number }> };
  const getNeighbors = planner.getNeighbors.bind(movements);
  let isAfloat = false;
  planner.getNeighbors = node => {
    const feet = new Vec3(node.x, node.y, node.z).floored();
    isAfloat = [0, -1].every(up => mfBot.blockAt(feet.offset(0, up, 0), false)?.name === 'water');
    const isDown = isMoat(feet);
    return getNeighbors(node).filter(({ x, y, z }) => {
      const cell = new Vec3(x, y, z).floored();
      return !isInCave(cell) && (isDown || !isMoat(cell));
    });
  };
  // With no ground under the feet digging takes 5 times as long, which the pathfinder does not count
  const digger = movements as unknown as { safeOrBreak(block: Block, toBreak: Vec3[]): number };
  const safeOrBreak = digger.safeOrBreak.bind(movements);
  digger.safeOrBreak = (block, toBreak) => {
    const alreadyBreaking = toBreak.length;
    const cost = safeOrBreak(block, toBreak);
    return isAfloat && toBreak.length > alreadyBreaking ? cost * AFLOAT_DIG_FACTOR : cost;
  };

  // The gate of a base opens for whoever comes close (see gates.ts), so for a path it is not there
  const looker = movements as unknown as {
    getBlock(pos: Vec3, dx: number, dy: number, dz: number): Block & { safe: boolean; physical: boolean; height: number };
  };
  const getBlock = looker.getBlock.bind(movements);
  looker.getBlock = (pos, dx, dy, dz) => {
    const block = getBlock(pos, dx, dy, dz);
    if (block.position && isGate(block) && isGateSpot(block.position)) {
      block.safe = true;
      block.physical = false;
      block.height = pos.y + dy;
    }
    // The open trapdoors over the moat hold nobody
    if (block.position && block.name.endsWith('_trapdoor') && isMoat(block.position)) {
      block.safe = true;
      block.physical = false;
      block.height = pos.y + dy;
    }
    return block;
  };

  // The moat is crossed with a running jump; anywhere else bots only run when a task turns it on
  let planned: boolean | null = null;
  let isRunning = false;
  Object.defineProperty(movements, 'allowSprinting', {
    get: () => planned ?? (isRunning || (!!mfBot.entity && isNearEntrance(mfBot.entity.position))),
    set: (value: boolean) => { isRunning = value; },
  });
  type Dir = { x: number; z: number };
  const jumper = movements as unknown as { getMoveParkourForward(node: Vec3, dir: Dir, neighbors: unknown[]): void };
  const parkour = jumper.getMoveParkourForward.bind(movements);
  jumper.getMoveParkourForward = (node, dir, neighbors) => {
    planned = isJumpOverMoat(node, dir);
    parkour(node, dir, neighbors);
    planned = null;
  };

  // What the colony built is walked on, never dug or filled in by somebody passing by
  const areas = movements as unknown as Record<
    'exclusionAreasBreak' | 'exclusionAreasPlace', Array<(block: { position: Vec3 }) => number>
  >;
  areas.exclusionAreasBreak.push(block => (isBuiltGround(block.position) ? FORBIDDEN : 0));
  areas.exclusionAreasPlace.push(block => (isKeptFree(block.position) || isMoat(block.position) ? FORBIDDEN : 0));

  // 3. Melhore a lógica de Scaffold para não depender apenas do inventário atual
  if (scaffold) {
    movements.allow1by1towers = true;
    
    // Em vez de filtrar o inventário agora, passe os IDs de blocos que 
    // o bot SABE usar como scaffold (ele vai tentar usar se tiver).
    const scaffoldIds = SCAFFOLDING_BLOCK_NAMES
      .map(name => mcData.itemsByName[name]?.id)
      .filter((id): id is number => id !== undefined);
      
    movements.scafoldingBlocks = scaffoldIds;
  }

  return movements;
}

/**
 * General-purpose movements: avoids fatal blocks, water is costly but passable.
 * Used for follow, guard, explore, and all non-mining travel.
 */
export function createMovements(mfBot: MineflayerBot): Movements {
  return buildMovements(mfBot, false);
}

/**
 * Scaffolding movements: same as general but the pathfinder will place dirt/
 * cobblestone/etc. from inventory to climb up to blocks that are otherwise
 * out of reach (like upper tree logs).
 */
export function createScaffoldMovements(mfBot: MineflayerBot): Movements {
  return buildMovements(mfBot, false, true);
}

/**
 * Dry movements: water is completely impassable, same as lava.
 * Used by mining navigation — if no dry path exists the pathfinder returns
 * noPath and the mining loop skips to the next candidate block.
 */
export function createDryMovements(mfBot: MineflayerBot): Movements {
  return buildMovements(mfBot, true);
}

// ─── Patch installer ──────────────────────────────────────────────────────────

interface VelocityPacket {
  velocity?: { x: number; y: number; z: number };
  velocityX?: number;
  velocityY?: number;
  velocityZ?: number;
}

/** Must be called right after createBot, so it runs before mineflayer's own handlers. */
export function fixVelocityPackets(mfBot: MineflayerBot): void {
  const fill = (packet: VelocityPacket): void => {
    if (!packet.velocity || packet.velocityX !== undefined) return;
    packet.velocityX = packet.velocity.x;
    packet.velocityY = packet.velocity.y;
    packet.velocityZ = packet.velocity.z;
  };
  const client = mfBot._client as unknown as NodeJS.EventEmitter;
  client.prependListener('entity_velocity', fill);
  client.prependListener('spawn_entity', fill);
}

const JUMP_TIMEOUT_MS = 1_500;
const PLACE_TIMEOUT_MS = 1_000;

/**
 * Climbing by placing blocks under the feet. The pathfinder places as soon as
 * the bot leaves the ground, with its body still in the way: the server refuses,
 * and the bot jumps in place for the 5 s mineflayer waits for an answer.
 */
function fixTowering(mfBot: MineflayerBot): void {
  const place = mfBot.placeBlock.bind(mfBot);
  mfBot.placeBlock = async (reference, face) => {
    const spot = reference.position.plus(face);
    const feet = mfBot.entity.position;
    const isInTheWay = Math.abs(feet.x - spot.x - 0.5) < 0.8
      && Math.abs(feet.z - spot.z - 0.5) < 0.8
      && feet.y < spot.y + 1
      && feet.y > spot.y - 1;
    if (face.y !== 1 || !isInTheWay) return place(reference, face);

    await mfBot.look(mfBot.entity.yaw, -Math.PI / 2, true);
    try {
      await jumpAbove(mfBot, spot.y + 1);
    } finally {
      mfBot.setControlState('jump', false); // one jump per block
    }
    const { _placeBlockWithOptions } = mfBot as unknown as {
      _placeBlockWithOptions(reference: unknown, face: Vec3, options: object): Promise<void>;
    };
    const placing = _placeBlockWithOptions(reference, face, { swingArm: 'right', forceLook: 'ignore' });
    await Promise.race([
      placing,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Block refused')), PLACE_TIMEOUT_MS)),
    ]);
  };
}

/** Resolves near the top of a jump, once the server also knows the feet are above `height`. */
function jumpAbove(mfBot: MineflayerBot, height: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let ticksAbove = 0;
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      mfBot.removeListener('physicsTick', onTick);
      settle();
    };
    const onTick = () => {
      ticksAbove = mfBot.entity.position.y >= height ? ticksAbove + 1 : 0;
      // The position of a tick is only sent after this event
      if (ticksAbove >= 2) finish(resolve);
    };
    const timer = setTimeout(() => finish(() => reject(new Error('No room to jump'))), JUMP_TIMEOUT_MS);
    mfBot.on('physicsTick', onTick);
    mfBot.setControlState('jump', true);
  });
}

const HALF_WIDTH = 0.3;
const HAIR = 1e-6;

/**
 * Moves a coordinate a hair away from the block it touches. Against the block
 * that ends at 32 the bot stops at 32.3, but 32.3 - 0.3 is 31.999999999999996:
 * the physics takes it as already inside and walks through, the server puts it
 * back, and the bot pushes against that block forever.
 */
export function keepClear(coordinate: number): number {
  const low = coordinate - HALF_WIDTH;
  const high = coordinate + HALF_WIDTH;
  if (Math.abs(low - Math.round(low)) < HAIR) return Math.round(low) + HALF_WIDTH + HAIR;
  if (Math.abs(high - Math.round(high)) < HAIR) return Math.round(high) - HALF_WIDTH - HAIR;
  return coordinate;
}

function fixWallContact(mfBot: MineflayerBot): void {
  // Runs after the move is computed and before it is sent
  mfBot.on('physicsTick', () => {
    const { position } = mfBot.entity;
    position.x = keepClear(position.x);
    position.z = keepClear(position.z);
  });
}

/**
 * The game slows digging down when the eyes are under water, mineflayer when
 * the feet are: standing in a puddle, it waited 37 s for a stone that takes 7.
 */
export function fixDigTime(mfBot: MineflayerBot): void {
  const digTime = mfBot.digTime.bind(mfBot);
  mfBot.digTime = block => {
    const entity = mfBot.entity as unknown as { isInWater: boolean; position: Vec3 };
    const { isInWater } = entity;
    entity.isInWater = mfBot.blockAt(entity.position.offset(0, 1.62, 0))?.name === 'water';
    try {
      return digTime(block);
    } finally {
      entity.isInWater = isInWater;
    }
  };
}

export function installPhysicsPatches(domainBot: Bot): void {
  const mfBot = domainBot.handle as MineflayerBot;
  if (!mfBot?.entity) return;
  fixTowering(mfBot);
  fixWallContact(mfBot);
  fixDigTime(mfBot);

  const entity = mfBot.entity;

  // Patch 1: Override velocity setter → clamp NaN/Inf on assignment.
  const oldVelocity = Object.getOwnPropertyDescriptor(entity, 'velocity');
  if (oldVelocity?.set) {
    Object.defineProperty(entity, 'velocity', {
      set(v: Vec3) { oldVelocity.set!.call(this, clampVelocity(v)); },
      get: oldVelocity.get,
      configurable: true,
    });
  }

  // Patch 2 lives in fixVelocityPackets(): it has to run before login.

  // Patch 3: Watchdog — corrects NaN velocity/position and stuck physicsEnabled every 50 ms.
  let lastGoodPos: Vec3 | null = null;
  const watchdog = setInterval(() => {
    if (!mfBot.entity?.velocity) return;

    if (!mfBot.physicsEnabled) {
      console.warn(`[${ts()}] PhysicsPatch: Forced physicsEnabled=true → ${mfBot.username}`);
      mfBot.physicsEnabled = true;
    }

    // Position NaN guard — must run before velocity clamp so we have a safe base.
    const pos = mfBot.entity.position;
    if (isNaN(pos.x) || isNaN(pos.y) || isNaN(pos.z)) {
      if (lastGoodPos) {
        pos.x = lastGoodPos.x;
        pos.y = lastGoodPos.y;
        pos.z = lastGoodPos.z;
        mfBot.entity.velocity = new Vec3(0, -0.08, 0);
        mfBot.clearControlStates();
        console.warn(`[${ts()}] PhysicsPatch: Restored NaN position → ${mfBot.username} (${Math.floor(lastGoodPos.x)},${Math.floor(lastGoodPos.y)},${Math.floor(lastGoodPos.z)})`);
      }
    } else {
      lastGoodPos = pos.clone();
    }

    if (vecIsNaN(mfBot.entity.velocity)) {
      mfBot.entity.velocity = clampVelocity(mfBot.entity.velocity);
      mfBot.clearControlStates();
      console.log(`[${ts()}] PhysicsPatch: Clamped NaN velocity → ${mfBot.username}`);

      const below = mfBot.blockAt(mfBot.entity.position.offset(0, -0.5, 0));
      if (!below || below.boundingBox === 'empty') {
        mfBot.entity.velocity = new Vec3(0, -0.08, 0);
      }
    }
  }, 50);
  mfBot.once('end', () => clearInterval(watchdog));

  console.log(`[${ts()}] ✅ PhysicsPatches ACTIVE for ${domainBot.username}`);
}
