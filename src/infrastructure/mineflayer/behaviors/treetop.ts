import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { isLog } from '../../../domain/value-objects/CarryPolicy';
import { groundAt } from '../surface';
import { digInPeace, goTo, sleep, throwIfCancelled } from './navigation';

/** From lower than this there is always a way down that does not hurt. */
const HIGH_UP = 6;
const TRUNK_RANGE = 10;
const REACH_TRUNK_MS = 20_000;
const CLIMB_DOWN_MS = 180_000;
const FALL_MS = 2_000;
/** Logs missing at the foot of the trunk that one can still drop through. */
const SAFE_FALL = 3;

const isTree = (name = ''): boolean => isLog(name) || name.endsWith('_leaves');

function isUpATree(mfBot: MineflayerBot): boolean {
  const feet = mfBot.entity.position.floored();
  const ground = groundAt(mfBot, feet.x, feet.z);
  return !!ground && feet.y - ground.y > HIGH_UP && isTree(mfBot.blockAt(feet.offset(0, -1, 0))?.name);
}

/** The closest trunks that go from around here all the way to the ground, as the cell to stand on them. */
function trunksAround(mfBot: MineflayerBot): Vec3[] {
  const feet = mfBot.entity.position.floored();
  const nameAt = (x: number, y: number, z: number) => mfBot.blockAt(new Vec3(x, y, z), false)?.name ?? '';
  const trunks: Vec3[] = [];
  for (let x = feet.x - TRUNK_RANGE; x <= feet.x + TRUNK_RANGE; x++) {
    for (let z = feet.z - TRUNK_RANGE; z <= feet.z + TRUNK_RANGE; z++) {
      const ground = groundAt(mfBot, x, z);
      if (!ground || ground.isLiquid) continue;
      let bottom = ground.y + 1;
      while (bottom <= ground.y + SAFE_FALL && !isLog(nameAt(x, bottom, z))) bottom++;
      let top = bottom;
      while (top < feet.y && isLog(nameAt(x, top, z))) top++;
      if (top - ground.y > HIGH_UP) trunks.push(new Vec3(x, top, z));
    }
  }
  return trunks.sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet));
}

/**
 * Whoever starts on top of a tall tree has no path to the ground: it comes
 * down by digging the trunk under its feet, and arrives with the wood.
 */
export async function climbDownTree(mfBot: MineflayerBot): Promise<void> {
  if (!isUpATree(mfBot)) return;
  console.log(`[Navigation] ${mfBot.username}: coming down the tree from y=${Math.floor(mfBot.entity.position.y)}`);
  for (const { x, y, z } of trunksAround(mfBot).slice(0, 4)) {
    if (!await goTo(mfBot, new goals.GoalBlock(x, y, z), REACH_TRUNK_MS)) continue;
    await digDown(mfBot);
    return;
  }
}

async function digDown(mfBot: MineflayerBot): Promise<void> {
  const deadline = Date.now() + CLIMB_DOWN_MS;
  while (Date.now() < deadline) {
    throwIfCancelled(mfBot);
    const { x, y, z } = mfBot.entity.position;
    const below = mfBot.blockAt(new Vec3(x, Math.round(y) - 1, z).floored());
    if (!below || !isTree(below.name)) return;
    await digInPeace(mfBot, below);
    const falling = Date.now() + FALL_MS;
    do await sleep(100); while (!mfBot.entity.onGround && Date.now() < falling);
  }
}
