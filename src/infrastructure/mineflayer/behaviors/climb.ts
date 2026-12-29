import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { isBuiltGround } from '../sites';
import { isDangerousToOpen } from './MiningBehavior';
import { goTo, waitForPeace } from './navigation';
import { fillCell, isSolid } from './placement';

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const TREE = /_(leaves|log)$|mushroom/;
const ROOF_HEIGHT = 48;
const CLIMB_MS = 150_000;
/** How far to go sideways, looking for a roof that can be opened. */
const MAX_ASIDE = 12;

/** With ground overhead, and not just under a tree or a ledge. */
export function isUnderground(mfBot: MineflayerBot): boolean {
  const feet = mfBot.entity.position.floored();
  let roof = 0;
  for (let y = 2; y < ROOF_HEIGHT && roof < 3; y++) {
    const block = mfBot.blockAt(feet.offset(0, y, 0));
    if (block && isSolid(block) && !TREE.test(block.name)) roof++;
  }
  return roof >= 3;
}

const SAFE_FALL = 3;

/** Water, or ground close enough to drop to without getting hurt. */
function isWayDown(mfBot: MineflayerBot, cell: Vec3): boolean {
  for (let depth = 1; depth <= SAFE_FALL + 1; depth++) {
    const block = mfBot.blockAt(cell.offset(0, -depth, 0));
    if (block?.name === 'lava') return false;
    if (block?.name === 'water' || isSolid(block)) return true;
  }
  return false;
}

/**
 * In a hole with no side to walk or jump to. The pathfinder does not dig under
 * sand or gravel, so in the desert it never gets out of one.
 */
export function isInPit(mfBot: MineflayerBot): boolean {
  const feet = mfBot.entity.position.floored();
  const isOpen = (cell: Vec3) => !isSolid(mfBot.blockAt(cell));
  if (mfBot.blockAt(feet)?.name === 'water') return false;
  let walls = 0;
  for (const side of SIDES) {
    const next = feet.plus(side);
    const [below, level, above, top] = [-1, 0, 1, 2].map(y => isOpen(next.offset(0, y, 0)));
    if (above && ((level && !below) || (!level && top))) return false;
    // Down a step or two, or into the water, is a way out as well
    if (above && level && isWayDown(mfBot, next)) return false;
    if (!above) walls++;
  }
  return walls >= 2; // and not on top of a pillar
}

/** On something the colony built, like the staircase of the mine, which already leads out. */
export function isOnBuiltGround(mfBot: MineflayerBot): boolean {
  const feet = mfBot.entity.position.floored();
  return isBuiltGround(feet) || isBuiltGround(feet.offset(0, -1, 0));
}

/**
 * Leaves a cave or a hole by digging a staircase up, towards a place. Looking for
 * the natural way out takes longer than this, when there is one.
 */
export async function climbOut(mfBot: MineflayerBot, towards: Vec3): Promise<void> {
  const isStuck = () => (isUnderground(mfBot) || isInPit(mfBot)) && !isOnBuiltGround(mfBot);
  if (!isStuck()) return;
  console.log(`[Navigation] ${mfBot.username}: digging a way out from y=${Math.floor(mfBot.entity.position.y)}`);

  const deadline = Date.now() + CLIMB_MS;
  let side: Vec3 | null = null;
  let aside = 0;
  while (Date.now() < deadline && isStuck()) {
    await waitForPeace(mfBot);
    const feet = mfBot.entity.position.floored();
    // The same way for as long as it works, or it would go up in circles
    const options: Vec3[] = side ? [side] : [];
    options.push(...SIDES.filter(s => s !== side)
      .sort((a, b) => feet.plus(a).xzDistanceTo(towards) - feet.plus(b).xzDistanceTo(towards)));
    const last = side;
    side = null;
    for (const option of options) {
      if (!await stepUp(mfBot, feet, option)) continue;
      side = option;
      break;
    }
    if (side) continue;
    // With water over the roof there is no way up from here, but there can be one a few blocks away
    for (const option of options) {
      const isBack = last !== null && option.equals(last.scaled(-1));
      if (isBack || aside >= MAX_ASIDE || !await stepAside(mfBot, feet, option)) continue;
      aside++;
      side = option;
      break;
    }
    if (!side) return; // water or lava all around
  }
}

async function stepUp(mfBot: MineflayerBot, feet: Vec3, side: Vec3): Promise<boolean> {
  const next = feet.plus(side).offset(0, 1, 0);
  const floor = next.offset(0, -1, 0);
  if (!await open(mfBot, feet, [feet.offset(0, 2, 0), next.offset(0, 1, 0), next])) return false;
  if (!isSolid(mfBot.blockAt(floor)) && !await fillCell(mfBot, floor)) return false;
  return goTo(mfBot, new goals.GoalBlock(next.x, next.y, next.z), 5_000);
}

async function stepAside(mfBot: MineflayerBot, feet: Vec3, side: Vec3): Promise<boolean> {
  const next = feet.plus(side);
  if (!isSolid(mfBot.blockAt(next.offset(0, -1, 0)))) return false;
  if (!await open(mfBot, feet, [next.offset(0, 1, 0), next])) return false;
  return goTo(mfBot, new goals.GoalBlock(next.x, next.y, next.z), 5_000);
}

/** Digs the cells that are not free yet. Returns false, with nothing dug, when one of them must stay closed. */
async function open(mfBot: MineflayerBot, feet: Vec3, cells: Vec3[]): Promise<boolean> {
  // In a flooded hole every way out is next to water, which is already in
  const isWet = [feet, feet.offset(0, 1, 0)].some(cell => mfBot.blockAt(cell)?.name === 'water');
  if (cells.some(cell => isBuiltGround(cell) || isDangerousToOpen(mfBot, cell, isWet))) return false;

  for (const cell of cells) {
    // More than once, because gravel falls into the hole
    for (let i = 0; i < 6 && isSolid(mfBot.blockAt(cell)); i++) {
      const block = mfBot.blockAt(cell)!;
      if (!mfBot.canDigBlock(block)) return false;
      const tool = mfBot.pathfinder.bestHarvestTool(block);
      if (tool) await mfBot.equip(tool, 'hand');
      await mfBot.dig(block, true).catch(() => {});
      await waitForPeace(mfBot);
    }
  }
  return true;
}
