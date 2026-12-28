import type { TerrainCell } from '../ipc/messages';

/** Ground seen by any bot since the start, in the order it was found. */
export class TerrainMap {
  private readonly cells: TerrainCell[] = [];
  private readonly known = new Set<string>();

  add(cells: TerrainCell[]): void {
    for (const cell of cells) {
      const key = `${cell.x},${cell.z}`;
      if (this.known.has(key)) continue;
      this.known.add(key);
      this.cells.push(cell);
    }
  }

  /** What was found after the first `count` cells, so the panel only asks for what is new. */
  since(count: number): TerrainCell[] {
    return this.cells.slice(count);
  }
}
