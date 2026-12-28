/** Live map of what the bots have seen, drawn the way the game draws its own map item. */

const MIN_ZOOM = 0.4;
const MAX_ZOOM = 12;
const GLIDE_MS = 900; // positions arrive once a second
const FONT = "Bahnschrift, 'DIN Alternate', 'Roboto Condensed', 'Segoe UI', sans-serif";
const INK = '#1b2c28';
const HUNT = '#b3261e';

const WATER = [64, 64, 255];
// First match wins. The colors are the ones of the map item in the game.
const GROUND = [
  [/water|kelp|seagrass/, WATER],
  [/lava/, [255, 90, 0]],
  [/ice/, [160, 160, 255]],
  [/snow/, [255, 255, 255]],
  [/leaves|vine|cactus|azalea/, [0, 124, 0]],
  [/grass_block|moss/, [127, 178, 56]],
  [/sand|birch|end_stone/, [247, 233, 163]],
  [/podzol|mud|spruce/, [129, 86, 49]],
  [/dirt|farmland|path|jungle/, [151, 109, 77]],
  [/clay/, [164, 168, 184]],
  [/terracotta/, [159, 82, 36]],
  [/log|wood|planks|chest|crafting|bamboo/, [143, 119, 72]],
];
const STONE = [112, 112, 112];

function groundColor(cell, north) {
  const [, color] = GROUND.find(([pattern]) => pattern.test(cell.block)) ?? [null, STONE];
  // As in the game: brighter when it rises from the north, darker when it drops
  const flat = !north || color === WATER;
  const rise = flat ? 0 : Math.sign(cell.y - north.y);
  const light = [180, 220, 255][rise + 1] / 255;
  return `rgb(${color.map(channel => Math.round(channel * light)).join(',')})`;
}

export class ColonyMap {
  constructor(canvas, onViewChange) {
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.onViewChange = onViewChange;
    this.cells = new Map();
    this.scene = { bases: [], bots: [], targets: [], hunt: null, night: false };
    this.glides = new Map();
    this.center = { x: 0, z: 0 };
    this.zoom = 3;
    this.following = true;
    this.still = matchMedia('(prefers-reduced-motion: reduce)');
    new ResizeObserver(() => { this.fitIfFollowing(); this.requestDraw(); }).observe(canvas);
    this.listen();
  }

  addTerrain(cells, cellSize) {
    this.cellSize = cellSize;
    for (const cell of cells) this.cells.set(`${cell.x},${cell.z}`, cell);
    if (cells.length) this.requestDraw();
  }

  clearTerrain() {
    this.cells.clear();
  }

  update(scene) {
    const now = performance.now();
    for (const { key, position } of [...scene.bots, ...scene.targets]) {
      const from = this.glides.has(key) ? this.positionOf(key, now) : position;
      this.glides.set(key, { from, to: position, start: now });
    }
    this.scene = scene;
    this.fitIfFollowing();
    this.requestDraw();
  }

  lookAt(position) {
    this.following = false;
    this.center = { x: position.x, z: position.z };
    this.changedView();
  }

  followAll() {
    this.following = true;
    this.fitIfFollowing();
    this.changedView();
  }

  zoomBy(factor, at) {
    const { width, height } = this.canvas.getBoundingClientRect();
    const point = at ?? { x: width / 2, y: height / 2 };
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * factor));
    // The ground under the pointer stays where it is
    this.center.x += (point.x - width / 2) * (1 / this.zoom - 1 / zoom);
    this.center.z += (point.y - height / 2) * (1 / this.zoom - 1 / zoom);
    this.zoom = zoom;
    this.following = false;
    this.changedView();
  }

  listen() {
    const { canvas } = this;
    let last = null;
    canvas.addEventListener('pointerdown', event => {
      canvas.setPointerCapture(event.pointerId);
      last = { x: event.clientX, y: event.clientY };
    });
    canvas.addEventListener('pointermove', event => {
      if (!last) return;
      this.pan(last.x - event.clientX, last.y - event.clientY);
      last = { x: event.clientX, y: event.clientY };
    });
    for (const end of ['pointerup', 'pointercancel']) canvas.addEventListener(end, () => { last = null; });
    canvas.addEventListener('wheel', event => {
      event.preventDefault();
      this.zoomBy(Math.exp(-event.deltaY * 0.0015), { x: event.offsetX, y: event.offsetY });
    }, { passive: false });
    canvas.addEventListener('keydown', event => {
      const move = { ArrowLeft: [-60, 0], ArrowRight: [60, 0], ArrowUp: [0, -60], ArrowDown: [0, 60] }[event.key];
      if (move) this.pan(...move);
      else if (event.key === '+' || event.key === '=') this.zoomBy(1.4);
      else if (event.key === '-') this.zoomBy(1 / 1.4);
      else return;
      event.preventDefault();
    });
  }

  pan(dx, dy) {
    if (!dx && !dy) return;
    this.center.x += dx / this.zoom;
    this.center.z += dy / this.zoom;
    this.following = false;
    this.changedView();
  }

  changedView() {
    this.onViewChange();
    this.requestDraw();
  }

  fitIfFollowing() {
    if (!this.following) return;
    const { width, height } = this.canvas.getBoundingClientRect();
    const points = [
      ...this.scene.bases.map(base => base.center),
      ...this.scene.bots.map(bot => bot.position),
      ...this.scene.targets.map(target => target.position),
    ];
    if (!points.length || !width) return;
    const xs = points.map(point => point.x);
    const zs = points.map(point => point.z);
    const [west, east, north, south] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
    this.center = { x: (west + east) / 2, z: (north + south) / 2 };
    this.zoom = Math.max(MIN_ZOOM, Math.min(5, (width - 180) / (east - west + 32), (height - 160) / (south - north + 32)));
    this.onViewChange();
  }

  positionOf(key, now) {
    const { from, to, start } = this.glides.get(key);
    const done = this.still.matches ? 1 : Math.min(1, (now - start) / GLIDE_MS);
    return { x: from.x + (to.x - from.x) * done, z: from.z + (to.z - from.z) * done };
  }

  requestDraw() {
    if (this.pending) return;
    this.pending = requestAnimationFrame(now => {
      this.pending = null;
      this.draw(now);
      const moving = !this.still.matches && [...this.scene.bots, ...this.scene.targets].some(({ key }) => {
        const { from, to, start } = this.glides.get(key);
        return now - start < GLIDE_MS && (from.x !== to.x || from.z !== to.z);
      });
      if (moving) this.requestDraw();
    });
  }

  draw(now) {
    const { context, canvas } = this;
    const { width, height } = canvas.getBoundingClientRect();
    const ratio = devicePixelRatio;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);

    const toScreen = position => ({
      x: (position.x - this.center.x) * this.zoom + width / 2,
      y: (position.z - this.center.z) * this.zoom + height / 2,
    });

    this.drawGround(toScreen, width, height);
    const target = this.scene.targets.find(({ name }) => name === this.scene.hunt?.target);
    if (target) this.drawHunt(toScreen(this.positionOf(target.key, now)), toScreen, now);
    this.drawRoutes(toScreen);
    for (const base of this.scene.bases) {
      for (const chest of base.chests) this.drawChest(toScreen(chest));
      this.drawBanner(toScreen(base.center), base);
    }
    for (const bot of this.scene.bots) this.drawBot(toScreen(this.positionOf(bot.key, now)), bot);
    for (const prey of this.scene.targets) this.drawTarget(toScreen(this.positionOf(prey.key, now)), prey);
  }

  drawGround(toScreen, width, height) {
    const { context } = this;
    for (const cell of this.cells.values()) {
      const from = toScreen({ x: cell.x * this.cellSize, z: cell.z * this.cellSize });
      const to = toScreen({ x: (cell.x + 1) * this.cellSize, z: (cell.z + 1) * this.cellSize });
      if (to.x < 0 || to.y < 0 || from.x > width || from.y > height) continue;
      // Whole pixels, or the seams between cells show up as a grid
      const x = Math.round(from.x);
      const y = Math.round(from.y);
      context.fillStyle = groundColor(cell, this.cells.get(`${cell.x},${cell.z - 1}`));
      context.fillRect(x, y, Math.round(to.x) - x, Math.round(to.y) - y);
      if (this.scene.night) {
        context.fillStyle = 'rgba(12, 20, 58, .48)';
        context.fillRect(x, y, Math.round(to.x) - x, Math.round(to.y) - y);
      }
    }
  }

  /** What links each inhabited outpost to the main base. */
  drawRoutes(toScreen) {
    const { context } = this;
    const [main, ...outposts] = this.scene.bases;
    if (!main) return;
    const from = toScreen(main.center);
    for (const outpost of outposts.filter(base => base.reached && base.members.length)) {
      const to = toScreen(outpost.center);
      for (const [color, thickness] of [[INK, 6], [outpost.color, 3]]) {
        context.strokeStyle = color;
        context.lineWidth = thickness;
        context.beginPath();
        context.moveTo(from.x, from.y);
        context.lineTo(to.x, to.y);
        context.stroke();
      }
    }
  }

  drawHunt(at, toScreen, now) {
    const { context } = this;
    context.strokeStyle = HUNT;
    context.lineWidth = 2;
    context.setLineDash(this.scene.hunt.striking ? [] : [5, 5]);
    for (const bot of this.scene.bots) {
      if (!this.scene.hunt.hunters.includes(bot.name)) continue;
      const from = toScreen(this.positionOf(bot.key, now));
      context.beginPath();
      context.moveTo(from.x, from.y);
      context.lineTo(at.x, at.y);
      context.stroke();
    }
    context.setLineDash([]);
  }

  drawChest({ x, y }) {
    const { context } = this;
    context.fillStyle = '#a8712a';
    context.strokeStyle = INK;
    context.lineWidth = 1.5;
    context.fillRect(x - 5, y - 4, 10, 8);
    context.strokeRect(x - 5, y - 4, 10, 8);
    context.beginPath();
    context.moveTo(x - 5, y - 1);
    context.lineTo(x + 5, y - 1);
    context.stroke();
  }

  drawBanner({ x, y }, base) {
    const { context } = this;
    context.beginPath();
    context.moveTo(x - 9, y - 34);
    context.lineTo(x + 9, y - 34);
    context.lineTo(x + 9, y - 6);
    context.lineTo(x, y - 13);
    context.lineTo(x - 9, y - 6);
    context.closePath();
    context.fillStyle = base.color;
    context.globalAlpha = base.reached ? 1 : 0.55;
    context.fill();
    context.globalAlpha = 1;
    context.strokeStyle = INK;
    context.lineWidth = 2;
    context.stroke();
    this.drawLabel(base.title, x, y - 42, 17);
  }

  drawBot({ x, y }, bot) {
    const { context } = this;
    context.globalAlpha = bot.connected ? 1 : 0.5;
    context.fillStyle = bot.color;
    context.strokeStyle = bot.selected ? '#fff' : INK;
    context.lineWidth = bot.selected ? 3 : 2;
    context.fillRect(x - 6, y - 6, 12, 12);
    context.strokeRect(x - 6, y - 6, 12, 12);
    this.drawLabel(bot.short, x, y + 21, 13);
    context.globalAlpha = 1;
  }

  drawTarget({ x, y }, prey) {
    const { context } = this;
    context.lineCap = 'round';
    for (const [color, thickness] of [['#fff', 9], [HUNT, 5]]) {
      context.strokeStyle = color;
      context.lineWidth = thickness;
      context.beginPath();
      context.moveTo(x - 8, y - 8);
      context.lineTo(x + 8, y + 8);
      context.moveTo(x + 8, y - 8);
      context.lineTo(x - 8, y + 8);
      context.stroke();
    }
    context.lineCap = 'butt';
    this.drawLabel(prey.name, x, y - 17, 15, HUNT);
  }

  drawLabel(text, x, y, size, color = INK) {
    const { context } = this;
    context.font = `600 ${size}px ${FONT}`;
    context.textAlign = 'center';
    context.lineJoin = 'round';
    context.lineWidth = 4;
    context.strokeStyle = 'rgba(255, 255, 255, .88)';
    context.strokeText(text, x, y);
    context.fillStyle = color;
    context.fillText(text, x, y);
  }
}
