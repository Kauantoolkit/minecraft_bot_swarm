import fs from 'fs';
import http from 'http';
import path from 'path';
import { IBotRepository } from '../../domain/repositories/IBotRepository';
import { SwarmController } from '../../application/SwarmController';
import { IBotAdapter } from '../mineflayer/IBotAdapter';
import { CELL_SIZE } from '../mineflayer/TerrainScout';
import { recent as recentLogs } from '../LogBuffer';
import { isLocalRequest } from './localRequest';
import type { Orchestrator } from '../../orchestrator/Orchestrator';

const PUBLIC_DIR = path.resolve(__dirname, '../../../public');
const PAGES: Record<string, { file: string; type: string }> = {
  '/':              { file: 'index.html',    type: 'text/html; charset=utf-8' },
  '/dashboard.css': { file: 'dashboard.css', type: 'text/css; charset=utf-8' },
  '/dashboard.js':  { file: 'dashboard.js',  type: 'text/javascript; charset=utf-8' },
  '/map.js':        { file: 'map.js',        type: 'text/javascript; charset=utf-8' },
};
const PLAYER_NAME = /^\w{1,16}$/;

/**
 * Control panel. Whoever reaches it commands the bots, so it only answers to
 * this machine, and only to its own page: other sites open in the same browser
 * cannot use it.
 */
export class WebServer {
  private readonly server: http.Server;

  constructor(
    private readonly repository: IBotRepository,
    private readonly controller: SwarmController,
    private readonly adapter: IBotAdapter,
    private readonly dispatch: (cmd: string) => void,
    private readonly port: number = 3000,
    private readonly orchestrator?: Orchestrator,
  ) {
    this.server = http.createServer((req, res) => {
      try { this.handle(req, res); }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[WebServer] ${req.method} ${req.url} → 500: ${msg}`);
        if (!res.headersSent) this.json(res, 500, { error: msg });
      }
    });
  }

  start(): void {
    this.server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`[WebServer] Port ${this.port} already in use — the panel will not be available`);
      } else {
        console.error('[WebServer] Server error:', err.message);
      }
    });
    this.server.listen(this.port, '127.0.0.1', () =>
      console.log(`[WebServer] Panel → http://localhost:${this.port}`),
    );
  }

  // ─── Router ───────────────────────────────────────────────────────────────

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!isLocalRequest(req)) return this.json(res, 403, { error: 'This panel only answers to its own page' });

    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method ?? 'GET'} ${url.pathname}`;

    if (route === 'GET /api/status')   return this.apiStatus(res);
    if (route === 'GET /api/log')      return this.json(res, 200, recentLogs(this.count(url, 'n', 150)));
    if (route === 'GET /api/orch')     return this.apiOrchGet(res);
    if (route === 'GET /api/map')      return this.apiMap(res, this.count(url, 'from', 0));
    if (route === 'POST /api/command') return this.readBody(req, res, body => this.apiCommand(res, body));
    if (route === 'POST /api/orch')    return this.readBody(req, res, body => this.apiOrchPost(res, body));
    if (route === 'POST /api/view')    return this.readBody(req, res, body => this.apiView(res, body));

    const page = req.method === 'GET' ? PAGES[url.pathname] : undefined;
    if (!page) return this.json(res, 404, { error: 'Not found' });
    const content = fs.readFileSync(path.join(PUBLIC_DIR, page.file));
    res.writeHead(200, { 'Content-Type': page.type, 'Cache-Control': 'no-cache' });
    res.end(content);
  }

  private count(url: URL, name: string, fallback: number): number {
    const value = parseInt(url.searchParams.get(name) ?? '', 10);
    return value >= 0 ? value : fallback;
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private readBody(req: http.IncomingMessage, res: http.ServerResponse, use: (body: Record<string, unknown>) => void): void {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try {
        use(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        if (!res.headersSent) this.json(res, 400, { error: 'Invalid JSON body' });
      }
    });
  }

  // ─── Endpoints ────────────────────────────────────────────────────────────

  private apiStatus(res: http.ServerResponse): void {
    const bots = this.repository.findAll().map(bot => ({
      id: bot.id,
      username: bot.username,
      state: String(bot.state),
      mode: this.adapter.getMode(bot),
      online: bot.isOnline(),
    }));
    this.json(res, 200, {
      online: bots.filter(b => b.online).length,
      total: bots.length,
      bots,
      friends: this.controller.relations.getFriends(),
      enemies: this.controller.relations.getEnemies(),
      storages: this.controller.storage.list().map(({ label, pos }) => ({ label, x: pos.x, y: pos.y, z: pos.z })),
    });
  }

  private apiMap(res: http.ServerResponse, from: number): void {
    this.json(res, 200, { cellSize: CELL_SIZE, cells:this.orchestrator?.terrain.since(from) ?? [] });
  }

  private apiOrchGet(res: http.ServerResponse): void {
    const { orchestrator } = this;
    if (!orchestrator) return this.json(res, 200, { available: false });

    const state = orchestrator.getState();
    const pausedIds = orchestrator.pausedBotIds();
    const bots = Array.from(state.bots.entries()).map(([id, rec]) => ({
      id,
      username: rec.username,
      connected: rec.connected,
      role: rec.role,
      base: rec.base,
      task: rec.taskStatus === 'running' ? orchestrator.taskOf(id) : null,
      mode: rec.mode,
      taskStatus: rec.taskStatus,
      failCount: rec.failCount,
      paused: pausedIds.includes(id),
      health: rec.health,
      food: rec.food,
      position: rec.position,
      inventory: rec.inventory,
    }));

    this.json(res, 200, {
      available: true,
      autonomous: orchestrator.isAutonomous(),
      timeOfDay: Array.from(state.bots.values()).find(rec => rec.connected)?.timeOfDay ?? null,
      storagePos: state.storagePos,
      bases: orchestrator.bases(),
      targets: [...state.threats],
      sightings: orchestrator.sightings(),
      hunt: orchestrator.currentHunt(),
      bots,
      pausedIds,
    });
  }

  private apiOrchPost(res: http.ServerResponse, body: Record<string, unknown>): void {
    const { orchestrator } = this;
    if (!orchestrator) return this.json(res, 503, { error: 'Orchestrator not available' });

    const { action, botId, durationMs, username } = body as {
      action: string;
      botId?: string;
      durationMs?: number;
      username?: string;
    };

    switch (action) {
      case 'choose_base': {
        const { x, z } = body;
        if (!Number.isInteger(x) || !Number.isInteger(z)) return this.json(res, 400, { error: 'x and z must be whole numbers' });
        return this.json(res, 200, { ok: true, chosenFor: orchestrator.chooseBase({ x: x as number, z: z as number }) });
      }
      case 'mark_target':
        if (!username || !PLAYER_NAME.test(username) || !orchestrator.addThreat(username)) {
          return this.json(res, 400, { error: 'username must be a player outside the swarm' });
        }
        break;
      case 'unmark_target':     if (username) orchestrator.removeThreat(username); break;
      case 'pause_all':         orchestrator.disableAutonomous(); break;
      case 'resume_all':        orchestrator.enableAutonomous(); break;
      case 'pause_bot':         if (botId) orchestrator.pauseBot(botId, durationMs ?? 300_000); break;
      case 'resume_bot':        if (botId) orchestrator.resumeBot(botId); break;
      case 'clear_storage_pos': orchestrator.clearStoragePos(); break;
      default:
        return this.json(res, 400, { error: `Unknown action: ${action}` });
    }
    this.json(res, 200, { ok: true });
  }

  /** Starts the 3D view of a bot and says in which port it is. */
  private apiView(res: http.ServerResponse, body: Record<string, unknown>): void {
    const bot = this.repository.findAll().find(b => b.id === body.botId);
    if (!bot) return this.json(res, 400, { error: 'Unknown bot' });
    this.adapter.openView(bot)
      .then(port => this.json(res, 200, { port }))
      .catch((err: Error) => this.json(res, 503, { error: err.message }));
  }

  private apiCommand(res: http.ServerResponse, body: Record<string, unknown>): void {
    const { command } = body;
    if (typeof command !== 'string' || !command.trim()) {
      return this.json(res, 400, { error: '"command" string required' });
    }
    this.dispatch(command.trim());
    this.json(res, 200, { ok: true, command: command.trim() });
  }
}
