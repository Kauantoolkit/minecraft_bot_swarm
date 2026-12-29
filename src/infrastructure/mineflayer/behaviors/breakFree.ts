import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { isBuiltGround } from '../sites';
import { climbOut } from './climb';
import { goTo, sleep, waitForPeace } from './navigation';
import { isSolid } from './placement';
import { cutOff } from './sealing';

const AWAY = 10;
const DIRECTIONS = 4;
/** Falling this far costs half a heart for each block over 3. */
const MAX_FALL = 7;
const MAX_LAYERS = 12;

/**
 * For a bot that is getting nowhere: walks away from where it is, and when there
 * is no way, digs itself down from a treetop or up from a hole. Throws when nothing works.
 */
export async function breakFree(mfBot: MineflayerBot): Promise<void> {
  const from = mfBot.entity.position.clone();
  if (await walkAway(mfBot, from)) return;
  // A path never opens rock next to water, so in a flooded pocket every wall is closed until the water is
  const feet = from.floored();
  if (isRoofed(mfBot, feet) && await cutOff(mfBot, [feet, feet.offset(0, 1, 0)], () => false) > 0 && await walkAway(mfBot, from)) return;
  await climbOut(mfBot, from.offset(AWAY, 0, 0));
  await digDown(mfBot);
  if (await walkAway(mfBot, from)) return;
  throw new Error('No way out of here');
}

/** Under rock, and not swimming in a lake. */
function isRoofed(mfBot: MineflayerBot, feet: Vec3): boolean {
  return [2, 3, 4].some(height => isSolid(mfBot.blockAt(feet.offset(0, height, 0))));
}

async function walkAway(mfBot: MineflayerBot, from: Vec3): Promise<boolean> {
  const start = Math.random() * Math.PI * 2;
  for (let i = 0; i < DIRECTIONS; i++) {
    const angle = start + (i * Math.PI * 2) / DIRECTIONS;
    const x = Math.floor(from.x + Math.cos(angle) * AWAY);
    const z = Math.floor(from.z + Math.sin(angle) * AWAY);
    await goTo(mfBot, new goals.GoalNearXZ(x, z, 3), 8_000);
    if (mfBot.entity.position.distanceTo(from) > AWAY / 2) return true;
  }
  return false;
}

/** Through the leaves it stands on, as long as the ground is close enough to land on. */
async function digDown(mfBot: MineflayerBot): Promise<void> {
  for (let i = 0; i < MAX_LAYERS; i++) {
    await waitForPeace(mfBot);
    const floor = floorOf(mfBot);
    if (!floor || !/_leaves$|_log$/.test(floor.name) || isBuiltGround(floor.position)) return;
    if (!isSafeBelow(mfBot, floor.position)) return;
    await mfBot.dig(floor, true).catch(() => {});
    await sleep(600);
  }
}

/** What holds the bot, which may be the block next to the one it is over. */
function floorOf(mfBot: MineflayerBot) {
  const { x, y, z } = mfBot.entity.position;
  const below = [[0, 0], [0.3, 0.3], [0.3, -0.3], [-0.3, 0.3], [-0.3, -0.3]]
    .map(([dx, dz]) => mfBot.blockAt(new Vec3(x + dx, y - 0.5, z + dz).floored()));
  return below.find(block => isSolid(block)) ?? null;
}

function isSafeBelow(mfBot: MineflayerBot, floor: Vec3): boolean {
  for (let depth = 1; depth <= MAX_FALL; depth++) {
    const block = mfBot.blockAt(floor.offset(0, -depth, 0));
    if (block?.name === 'lava') return false;
    if (block?.name === 'water' || isSolid(block)) return true;
  }
  return false;
}
