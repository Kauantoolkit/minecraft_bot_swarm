import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { siteNear } from '../sites';
import { goTo } from './navigation';
import { isSolid } from './placement';

const TREE = /_(leaves|log)$|mushroom/;
const ROOF_HEIGHT = 48;
/** Layers of ground overhead. Fewer can be a tree or a ledge. */
const THICK_ROOF = 3;
/** The tunnels of the mine get this far from the yard. */
const MINE_RANGE = 160;
const COME_UP_MS = 180_000;

/** With ground overhead, and not just under a tree or a ledge. */
export function isUnderground(mfBot: MineflayerBot, feet = mfBot.entity.position.floored()): boolean {
  let roof = 0;
  for (let y = 2; y < ROOF_HEIGHT && roof < THICK_ROOF; y++) {
    const block = mfBot.blockAt(feet.offset(0, y, 0));
    if (block && isSolid(block) && !TREE.test(block.name)) roof++;
  }
  return roof >= THICK_ROOF;
}

/**
 * Out of a cave or a mine. It is a walk like any other: the path knows what digging takes
 * with what the bot carries, and goes by whatever is already open when that is less.
 */
export async function comeUp(mfBot: MineflayerBot): Promise<boolean> {
  const feet = mfBot.entity.position.floored();
  if (!isUnderground(mfBot)) return true;
  const home = siteNear(feet, MINE_RANGE)?.center;
  return goTo(mfBot, home && home.y > feet.y ? new goals.GoalNear(home.x, home.y, home.z, 3) : new GoalOpenAir(mfBot, feet), COME_UP_MS);
}

/** Anywhere under the sky. */
class GoalOpenAir extends goals.Goal {
  private readonly surface: number;

  constructor(private readonly mfBot: MineflayerBot, from: Vec3) {
    super();
    let height = 0;
    for (let y = 2; y < ROOF_HEIGHT; y++) if (isSolid(mfBot.blockAt(from.offset(0, y, 0)))) height = y + 1;
    this.surface = from.y + height;
  }

  heuristic(node: { y: number }): number { return Math.max(0, this.surface - node.y); }
  isEnd(node: { x: number; y: number; z: number }): boolean { return !isUnderground(this.mfBot, new Vec3(node.x, node.y, node.z)); }
  hasChanged(): boolean { return false; }
  isValid(): boolean { return true; }
}
