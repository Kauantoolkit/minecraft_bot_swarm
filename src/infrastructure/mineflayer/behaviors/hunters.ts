import { Bot as MineflayerBot } from 'mineflayer';
import { Entity } from 'prismarine-entity';
import { AERIAL_MOBS, HOSTILE_MOBS } from './constants';

/** On the surface, and so able to walk up to the bot. The ones in caves are not. */
function isInTheOpen(mfBot: MineflayerBot, mob: Entity): boolean {
  return (mfBot.blockAt(mob.position.offset(0, 1, 0))?.skyLight ?? 0) > 0;
}

/** Whether there is a monster around that can come after the bot, in sight or not. */
export function isHunted(mfBot: MineflayerBot, range: number): boolean {
  return huntersAround(mfBot, range).length > 0;
}

export function huntersAround(mfBot: MineflayerBot, range: number): Entity[] {
  return Object.values(mfBot.entities).filter(e =>
    HOSTILE_MOBS.has(e.name ?? '') && !AERIAL_MOBS.has(e.name ?? '') && e.isValid !== false
    && e.position.distanceTo(mfBot.entity.position) < range && isInTheOpen(mfBot, e));
}
