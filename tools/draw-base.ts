/** Draws schematics/base.schem. Run it after changing the plan here: npx ts-node tools/draw-base.ts */
import * as fs from 'fs';
import * as path from 'path';
import { gzipSync } from 'zlib';
import { Vec3 } from 'vec3';
import {
  chestSpots, furnaceSpots, gateSpots, isEntrance, isStairCell, moatDepthAt, moatLadders, moatTraps, roofCells, tableSpot, torchSpots,
} from '../src/domain/value-objects/BasePlan';
import { killRoom, killWindow, springSpot } from '../src/domain/value-objects/Waterworks';

const [EDGE, BANK, LEDGE, CHANNEL, WALL] = [11, 9, 8, 7, 6];
const [LOWEST, HIGHEST, WALL_HEIGHT, LEDGE_FLOOR] = [-7, 6, 3, -4];
const STONE = 'cobblestone';
const O = new Vec3(0, 0, 0);
/** The mine goes down from here, and at height 0 there would be nowhere to go. */
const AT_SEA_LEVEL = new Vec3(0, 64, 0);
const SIDE = new Map([['1,0', 'east'], ['-1,0', 'west'], ['0,1', 'south'], ['0,-1', 'north']]);
const facing = ({ x, z }: Vec3) => SIDE.get(`${x},${z}`)!;

const cells = new Map<string, string>();
const set = (x: number, y: number, z: number, block: string) => cells.set(`${x},${y},${z}`, block);
const put = ({ x, y, z }: Vec3, block: string) => set(x, y, z, block);

for (let x = -EDGE; x <= EDGE; x++) {
  for (let z = -EDGE; z <= EDGE; z++) {
    const radius = Math.max(Math.abs(x), Math.abs(z));
    if (radius <= BANK) for (let y = 0; y < HIGHEST; y++) set(x, y, z, radius === WALL && y < WALL_HEIGHT ? STONE : 'air');
    if (radius > BANK) for (const y of [-1, -2]) set(x, y, z, 'dirt');
    // Room for the run before the jump, also with a hill right behind the moat
    if (radius > BANK) for (let y = 0; y < HIGHEST; y++) if (isEntrance({ center: O }, new Vec3(x, y, z))) set(x, y, z, 'air');
    if (radius === BANK) for (let y = -1; y >= LEDGE_FLOOR; y--) set(x, y, z, STONE);
    if (radius === LEDGE) {
      for (let y = -1; y > LEDGE_FLOOR; y--) set(x, y, z, 'air');
      set(x, LEDGE_FLOOR, z, STONE);
    }
    if (radius < WALL) set(x, -1, z, isStairCell({ center: AT_SEA_LEVEL }, AT_SEA_LEVEL.offset(x, -1, z)) ? 'air' : STONE);
  }
}
for (let x = -CHANNEL; x <= CHANNEL; x++) {
  for (let z = -CHANNEL; z <= CHANNEL; z++) {
    if (Math.max(Math.abs(x), Math.abs(z)) !== CHANNEL) continue;
    const depth = moatDepthAt(new Vec3(x, 0, z));
    for (let y = -1; y >= -depth; y--) {
      set(x, y, z, 'air');
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const radius = Math.max(Math.abs(x + dx), Math.abs(z + dz));
        if (radius === WALL || (radius === LEDGE && y <= LEDGE_FLOOR)) set(x + dx, y, z + dz, STONE);
      }
    }
    set(x, -depth - 1, z, STONE);
  }
}
for (let i = -WALL; i <= WALL; i++) for (const [x, z] of [[i, WALL], [i, -WALL], [WALL, i], [-WALL, i]]) set(x, -1, z, STONE);
for (const cell of roofCells(O)) put(cell, 'cobblestone_slab[type=bottom]');
for (const cell of gateSpots(O)) {
  put(cell, 'oak_fence_gate[facing=east]');
  for (const up of [1, 2]) put(cell.offset(0, up, 0), 'air');
}
put(tableSpot(O), 'crafting_table');
for (const cell of furnaceSpots(O)) put(cell, 'furnace[facing=east]');
for (const cell of chestSpots(O)) put(cell, `chest[facing=${cell.z < 0 ? 'south' : 'north'}]`);
for (const cell of torchSpots(O)) put(cell, 'torch');
for (const { cell, face } of moatLadders(O)) put(cell, `ladder[facing=${facing(face)}]`);
for (const { cell, face } of moatTraps(O)) put(cell, `oak_trapdoor[facing=${facing(face)},half=top,open=true]`);

const room = killRoom(O).flatMap(place => place.cells);
const [slot, lintel] = killWindow(O);
for (const cell of room) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [0, 1, 0]]) {
    const next = cell.offset(dx, dy, dz);
    if (next.y < 0 && !room.some(other => other.equals(next)) && cells.get(`${next.x},${next.y},${next.z}`) !== 'air') put(next, STONE);
  }
}
for (const cell of room) if (cell.y < 0) put(cell, 'air');
put(slot, 'cobblestone_slab[type=top]');
put(lintel, STONE);
put(springSpot(O), 'water[level=0]');

const size = [EDGE * 2 + 1, HIGHEST - LOWEST, EDGE * 2 + 1];
const palette = new Map<string, number>();
const data: number[] = [];
for (let y = LOWEST; y < HIGHEST; y++) for (let z = -EDGE; z <= EDGE; z++) for (let x = -EDGE; x <= EDGE; x++) {
  const block = `minecraft:${cells.get(`${x},${y},${z}`) ?? 'structure_void'}`;
  if (!palette.has(block)) palette.set(block, palette.size);
  data.push(palette.get(block)!); // under 128 kinds, so one byte each
}
const int = (value: number) => ({ type: 'int', value });
const short = (value: number) => ({ type: 'short', value });
const nbt = {
  type: 'compound', name: 'Schematic', value: {
    Version: int(2), DataVersion: int(3955), Width: short(size[0]), Height: short(size[1]), Length: short(size[2]),
    Offset: { type: 'intArray', value: [-EDGE, LOWEST, -EDGE] },
    PaletteMax: int(palette.size), Palette: { type: 'compound', value: Object.fromEntries([...palette].map(([name, id]) => [name, int(id)])) },
    BlockData: { type: 'byteArray', value: data },
    BlockEntities: { type: 'list', value: { type: 'compound', value: [] } },
  },
};
const file = path.resolve(__dirname, '../schematics/base.schem');
fs.writeFileSync(file, gzipSync(require('prismarine-nbt').writeUncompressed(nbt)));
console.log(`${file}: ${size.join(' x ')}, ${palette.size} kinds of block`);
