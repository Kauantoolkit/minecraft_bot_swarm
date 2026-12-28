import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { isFree, isSolid } from './placement';

/** Monsters only appear in the dark; torches this far apart leave none of it in a tunnel. */
const LIT_RANGE = 7;
const TORCHES = new Set(['torch', 'wall_torch']);
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

function torchIn(mfBot: MineflayerBot) { return mfBot.inventory.items().find(item => item.name === 'torch'); }

export function isLit(mfBot: MineflayerBot, at: Vec3): boolean {
  return mfBot.findBlocks({ matching: block => TORCHES.has(block.name), maxDistance: LIT_RANGE, count: 1, point: at }).length > 0;
}

/** Whether the bot has a torch for a place that has none nearby. */
export function shouldLight(mfBot: MineflayerBot, at: Vec3): boolean {
  return !!torchIn(mfBot) && !isLit(mfBot, at);
}

/** Puts a torch where the bot stands: on a wall, out of the way, or on the ground of an open cave. */
export async function lightUp(mfBot: MineflayerBot): Promise<void> {
  const feet = mfBot.entity.position.floored();
  if (!shouldLight(mfBot, feet)) return;

  for (const cell of [feet.offset(0, 1, 0), feet]) {
    if (!isFree(mfBot.blockAt(cell))) continue;
    for (const side of SIDES) {
      if (isSolid(mfBot.blockAt(cell.plus(side))) && await placeTorch(mfBot, cell, side.scaled(-1))) return;
    }
  }
  for (const side of SIDES) {
    const cell = feet.plus(side);
    // Too close and the bot would have to jump for it
    if (cell.offset(0.5, 0, 0.5).xzDistanceTo(mfBot.entity.position) < 0.8 || !isFree(mfBot.blockAt(cell))) continue;
    if (isSolid(mfBot.blockAt(cell.offset(0, -1, 0))) && await placeTorch(mfBot, cell, new Vec3(0, 1, 0))) return;
  }
}

/** `face` is the side of the supporting block that the torch goes on. */
async function placeTorch(mfBot: MineflayerBot, cell: Vec3, face: Vec3): Promise<boolean> {
  const support = mfBot.blockAt(cell.minus(face));
  const torch = torchIn(mfBot);
  if (!support || !torch) return false;
  await mfBot.equip(torch, 'hand');
  // The confirmation can be lost even when the torch was placed
  await mfBot.placeBlock(support, face).catch(() => {});
  return TORCHES.has(mfBot.blockAt(cell)?.name ?? '');
}
