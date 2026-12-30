import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { BaseSite, moatLadders, MoatPiece } from '../../../domain/value-objects/BasePlan';
import { createMovements } from '../physics/PhysicsPatch';
import { moatAround } from '../sites';
import { HOSTILE_MOBS } from './constants';
import { runtimeOf } from './navigation';

const CHECK_MS = 50;
const WALK_MS = 6_000;
const CLIMB_MS = 4_000;
/** From anywhere across the moat from a ladder. */
const NEAR = 1.7;
const RETRY_MS = 100; // standing still down there is death
/** A monster next to a ladder is worth walking this much more to another one. */
const DETOUR = 8;

/**
 * Gets a bot that fell into the moat out of it before anything else, even a
 * fight. The moat is where the monsters are: whoever stays there dies, and
 * they pick up its armor and sword for the next one.
 */
export function watchMoat(mfBot: MineflayerBot): void {
  const runtime = runtimeOf(mfBot);
  let nextTryAt = 0;
  const check = async (): Promise<void> => {
    if (!mfBot.entity || mfBot.health <= 0 || runtime.leavingMoat || runtime.workingInMoat || Date.now() < nextTryAt) return;
    const site = moatAround(mfBot.entity.position.floored());
    if (!site) return;
    const ladder = ladderOut(mfBot, site);
    if (!ladder) return;
    runtime.leavingMoat = true;
    try {
      console.log(`[Base] ${mfBot.username}: fell into the moat, climbing out hp=${Math.round(mfBot.health)}`);
      await climbLadder(mfBot, ladder);
    } finally {
      mfBot.setControlState('forward', false);
      mfBot.setControlState('jump', false);
      runtime.leavingMoat = false;
      nextTryAt = Date.now() + RETRY_MS;
    }
  };
  const timer = setInterval(() => { check().catch(() => {}); }, CHECK_MS);
  mfBot.once('end', () => clearInterval(timer));
}

/** The foot of the best ladder out of the moat, if there is any. */
function ladderOut(mfBot: MineflayerBot, site: BaseSite): MoatPiece | null {
  const feet = mfBot.entity.position.floored();
  const pieces = moatLadders(site.center);
  const isWhole = (piece: MoatPiece) => pieces
    .filter(({ cell }) => cell.x === piece.cell.x && cell.z === piece.cell.z)
    .every(({ cell }) => mfBot.blockAt(cell)?.name === 'ladder');
  const monsters = Object.values(mfBot.entities).filter(e => HOSTILE_MOBS.has(e.name ?? '')).map(e => e.position);
  const costOf = ({ cell }: MoatPiece) => cell.distanceTo(feet)
    + (monsters.some(at => at.distanceTo(cell) < Math.min(3, feet.distanceTo(cell))) ? DETOUR : 0);
  const isFoot = ({ cell }: MoatPiece) => !pieces.some(other => other.cell.equals(cell.offset(0, -1, 0)));
  return pieces
    .filter(piece => isFoot(piece) && isWhole(piece))
    .sort((a, b) => costOf(a) - costOf(b))[0] ?? null;
}

/**
 * Up a ladder and out on the far side of the moat. The last step is by hand,
 * because the pathfinder jumps at the ladder from the side and falls back. The
 * current pushes all along, so the way there is corrected all along too.
 */
async function climbLadder(mfBot: MineflayerBot, { cell, stand, face }: MoatPiece): Promise<void> {
  const foot = cell.offset(0.5, 0, 0.5);
  const distance = () => mfBot.entity.position.xzDistanceTo(foot);
  const movements = createMovements(mfBot);
  movements.allowSprinting = true;
  mfBot.pathfinder.setMovements(movements);
  mfBot.pathfinder.setGoal(new goals.GoalNear(cell.x, cell.y, cell.z, 1));
  await until(() => distance() < NEAR, WALK_MS);
  mfBot.pathfinder.setGoal(null);

  const isOut = () => mfBot.entity.onGround && mfBot.entity.position.y >= stand.y - 0.1;
  const deadline = Date.now() + CLIMB_MS;
  while (!isOut() && distance() < NEAR + 1 && Date.now() < deadline) {
    const { position } = mfBot.entity;
    const isAside = Math.abs((position.x - foot.x) * face.z) + Math.abs((position.z - foot.z) * face.x) > 0.3;
    // In front of it, straight at the wall: at an angle it slides off the ladder on the way up
    const { x, z } = (isAside ? foot : stand.offset(0.5, 0, 0.5)).minus(position);
    await mfBot.look(Math.atan2(-x, -z), 0, true);
    mfBot.setControlState('forward', true);
    mfBot.setControlState('jump', position.y < cell.y + 0.2); // it starts a jump over the bottom
    await new Promise(resolve => setTimeout(resolve, CHECK_MS));
  }
}

async function until(isDone: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!isDone() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, CHECK_MS));
}
