import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import type { TerrainCell } from '../../ipc/messages';

/** Side of a map cell, in blocks. */
export const CELL_SIZE = 4;
const VIEW_CELLS = 8;
/** Keeps the cost per second low; the map fills in as the bot walks. */
const CELLS_PER_SCAN = 24;
const SCAN_ABOVE = 90;
const SCAN_BELOW = 50;

/** Looks at the ground around a bot, one sample per cell, to draw the map of the panel. */
export class TerrainScout {
  private readonly seen = new Set<string>();

  scan(mfBot: MineflayerBot): TerrainCell[] {
    const position = mfBot.entity?.position;
    if (!position) return [];
    const centerX = Math.floor(position.x / CELL_SIZE);
    const centerZ = Math.floor(position.z / CELL_SIZE);

    const found: TerrainCell[] = [];
    for (let ring = 0; ring <= VIEW_CELLS; ring++) {
      for (let dx = -ring; dx <= ring; dx++) {
        for (let dz = -ring; dz <= ring; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
          const cell = this.sample(mfBot, centerX + dx, centerZ + dz, position.y);
          if (cell) found.push(cell);
          if (found.length >= CELLS_PER_SCAN) return found;
        }
      }
    }
    return found;
  }

  private sample(mfBot: MineflayerBot, cellX: number, cellZ: number, fromY: number): TerrainCell | null {
    const key = `${cellX},${cellZ}`;
    if (this.seen.has(key)) return null;
    const x = cellX * CELL_SIZE + CELL_SIZE / 2;
    const z = cellZ * CELL_SIZE + CELL_SIZE / 2;
    for (let y = Math.floor(fromY) + SCAN_ABOVE; y > fromY - SCAN_BELOW; y--) {
      const block = mfBot.blockAt(new Vec3(x, y, z), false);
      if (!block) continue;
      if (block.boundingBox === 'empty' && block.name !== 'water' && block.name !== 'lava') continue;
      this.seen.add(key);
      return { x: cellX, z: cellZ, y, block: block.name };
    }
    return null;
  }
}
