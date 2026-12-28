import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { countWhere } from '../../../domain/value-objects/CarryPolicy';
import { isBuiltGround } from '../sites';
import { collectDrops } from './drops';
import { isHunted } from './hunters';
import { isDangerousToOpen } from './MiningBehavior';
import { goTo, runtimeOf, sleep, waitForPeace } from './navigation';
import { isFree, isSolid, STEPS } from './placement';

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
/** What falls with nothing under it: no good for a roof, fine to close a doorway with. */
export const FALLING = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel)$/;
const MIN_DEPTH = 3;
const MAX_DEPTH = 8;
/** One for each half of the doorway. */
const DOOR_BLOCKS = 2;
/** Within reach from the top of the shaft. */
const SAND_RANGE = 3;
/** One can fall where the bot does not pick it up. */
const SPARE_STEPS = 1;
/** A monster this near falls into the shaft before the room is ready. */
const TOO_CLOSE = 16;

/** A shaft with a room for one beside its bottom, under a block that does not fall. */
export interface Niche {
  /** First block of the shaft, at ground level. */
  ground: Vec3;
  /** Lower half of the doorway, which is also the bottom of the shaft. */
  door: Vec3;
  /** Where the bot stands. */
  room: Vec3;
}

/**
 * For somebody with nothing to make a roof of, as in a desert with bare hands:
 * sand does not stay overhead, but it does stay in a doorway.
 */
export function nicheUnder(mfBot: MineflayerBot, ground: Vec3): Niche | null {
  const isDiggable = (cell: Vec3) => {
    const block = mfBot.blockAt(cell);
    return isSolid(block) && block!.diggable && !isBuiltGround(cell) && !isDangerousToOpen(mfBot, cell);
  };
  let sand = 0;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const door = ground.offset(0, -depth, 0);
    if (!isDiggable(door)) return null;
    if (FALLING.test(mfBot.blockAt(door)!.name)) sand++;
    if (depth + 1 < MIN_DEPTH || sand < DOOR_BLOCKS) continue;
    for (const side of SIDES) {
      const room = door.plus(side);
      const cells = [room, room.offset(0, 1, 0)];
      if (!cells.every(isDiggable) || !isFirm(mfBot, room.offset(0, 2, 0))) continue;
      // Natural sand can hang over a cave until somebody touches it
      if (![room, door].every(cell => isFirm(mfBot, cell.offset(0, -1, 0)))) continue;
      const walls = [room, door].flatMap(cell => SIDES.map(s => cell.plus(s))).filter(cell => !cell.equals(room) && !cell.equals(door));
      if (walls.every(wall => isSolid(mfBot.blockAt(wall)) && isSolid(mfBot.blockAt(wall.offset(0, 1, 0))))) {
        return { ground, door, room };
      }
    }
  }
  return null;
}

function isFirm(mfBot: MineflayerBot, cell: Vec3): boolean {
  const block = mfBot.blockAt(cell);
  return isSolid(block) && !FALLING.test(block!.name);
}

/** Digs it and goes in. Whoever calls closes the doorway. */
export async function digNiche(mfBot: MineflayerBot, { ground, door, room }: Niche): Promise<boolean> {
  const top = new goals.GoalBlock(ground.x, ground.y + 1, ground.z);
  if (!await goTo(mfBot, top, 20_000, false)) return false;
  if (!await packSteps(mfBot, { ground, door, room }) || !await goTo(mfBot, top, 10_000, false)) return false;
  if (isHunted(mfBot, TOO_CLOSE)) return false;
  // From here on being quick is the defence. Whoever calls clears it when this fails
  runtimeOf(mfBot).sheltered = true;
  for (let y = ground.y; y >= door.y; y--) {
    // While one jump still gets it out. Further down it is quicker to finish
    if (ground.y - y < 2 && isHunted(mfBot, TOO_CLOSE)) return false;
    if (!await digCell(mfBot, new Vec3(ground.x, y, ground.z))) return false;
    await sleep(500); // fall and pick up the block, which may become the door
  }
  if (!mfBot.entity.position.floored().equals(door)) return false;
  for (const cell of [room.offset(0, 1, 0), room]) if (!await digCell(mfBot, cell)) return false;
  return stepInto(mfBot, room);
}

/**
 * Takes sand from around the shaft until there is a block for every step of the
 * way back up. Sandstone dug by hand drops nothing, so the shaft does not pay
 * for itself. Returns false when it cannot: better no hole than one with no way out.
 */
async function packSteps(mfBot: MineflayerBot, { ground, door }: Niche): Promise<boolean> {
  let fromShaft = 0;
  for (let y = door.y; y <= ground.y; y++) if (FALLING.test(mfBot.blockAt(new Vec3(ground.x, y, ground.z))?.name ?? '')) fromShaft++;
  const wanted = ground.y + 1 - door.y + SPARE_STEPS - fromShaft;
  const missing = () => wanted - countWhere(mfBot.inventory.items(), name => STEPS.includes(name));

  for (let round = 0; round < 3 && missing() > 0; round++) {
    const around: Vec3[] = [];
    for (let dx = -SAND_RANGE; dx <= SAND_RANGE; dx++) {
      for (let dz = -SAND_RANGE; dz <= SAND_RANGE; dz++) {
        // What is next to the shaft or to the room holds them up
        if (Math.max(Math.abs(dx), Math.abs(dz)) <= 2) continue;
        for (const dy of [1, 0, -1]) around.push(ground.offset(dx, dy, dz));
      }
    }
    const sand = around.filter(cell => FALLING.test(mfBot.blockAt(cell)?.name ?? '') && isFree(mfBot.blockAt(cell.offset(0, 1, 0)))
      && !isBuiltGround(cell) && !isDangerousToOpen(mfBot, cell))
      .sort((a, b) => a.distanceTo(ground) - b.distanceTo(ground)).slice(0, missing());
    for (const cell of sand) await digCell(mfBot, cell);
    await collectDrops(mfBot, ground, SAND_RANGE + 2);
  }
  return missing() <= 0;
}

/** Opens the doorway, goes back to the bottom of the shaft. */
export async function leaveNiche(mfBot: MineflayerBot, { door }: Niche): Promise<void> {
  for (const cell of [door.offset(0, 1, 0), door]) await digCell(mfBot, cell);
  await sleep(300);
  await stepInto(mfBot, door);
}

async function digCell(mfBot: MineflayerBot, cell: Vec3): Promise<boolean> {
  // More than once, because what is above may fall into it
  for (let i = 0; i < 6; i++) {
    await waitForPeace(mfBot);
    const block = mfBot.blockAt(cell);
    if (isFree(block)) return true;
    if (!block || !mfBot.canDigBlock(block)) return false;
    const tool = mfBot.pathfinder.bestHarvestTool(block);
    if (tool) await mfBot.equip(tool, 'hand');
    await mfBot.dig(block, true).catch(() => {});
  }
  return isFree(mfBot.blockAt(cell));
}

/** All the way in: half a body in the doorway and nothing can be placed there. */
async function stepInto(mfBot: MineflayerBot, cell: Vec3): Promise<boolean> {
  const middle = cell.offset(0.5, 0, 0.5);
  const deadline = Date.now() + 3_000;
  try {
    while (Date.now() < deadline && mfBot.entity.position.xzDistanceTo(middle) > 0.15) {
      await waitForPeace(mfBot);
      await mfBot.lookAt(middle.offset(0, 1.62, 0), true);
      mfBot.setControlState('forward', true);
      await sleep(50);
    }
  } finally {
    mfBot.setControlState('forward', false);
  }
  await sleep(150);
  return mfBot.entity.position.floored().equals(cell);
}
