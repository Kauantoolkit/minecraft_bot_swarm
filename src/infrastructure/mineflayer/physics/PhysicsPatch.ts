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
import type { Movements } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { ts } from '../utils';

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

/** How a bot walks. Each task gets its own, so one that runs does not make the next one run too. */
export function createMovements(_mfBot?: MineflayerBot): Movements {
  return { allowSprinting: false } as unknown as Movements;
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
