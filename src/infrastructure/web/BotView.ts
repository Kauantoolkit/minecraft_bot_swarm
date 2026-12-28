import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { Bot as MineflayerBot } from 'mineflayer';
import { Server, Socket } from 'socket.io';
import { Vec3 } from 'vec3';
import { isLocalRequest } from './localRequest';

interface WorldView {
  init(position: Vec3): Promise<void>;
  updatePosition(position: Vec3): Promise<void>;
  listenToBot(bot: MineflayerBot): void;
  removeListenersFromBot(bot: MineflayerBot): void;
}
// The package has no types for its parts, and its own server answers to the whole network
const { WorldView } = require('prismarine-viewer/viewer/lib/worldView') as {
  WorldView: new (world: unknown, viewDistance: number, position: Vec3, socket: Socket) => WorldView;
};

const PUBLIC_DIR = path.join(path.dirname(require.resolve('prismarine-viewer/package.json')), 'public');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
};
/** In chunks. Each one is sent by the thread that also moves the bot. */
const VIEW_DISTANCE = 4;
/** Through the bot's eyes, or from a camera around the place where it is. */
const MODES = ['eyes', 'around'] as const;

/**
 * 3D view of what one bot sees, for the panel. The server only starts when
 * somebody asks for it, and only answers to this machine.
 */
export class BotView {
  private opening: Promise<number> | null = null;

  constructor(private readonly currentBot: () => MineflayerBot | null) {}

  /** Starts it if needed. Returns the port. */
  open(): Promise<number> {
    this.opening ??= new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => this.serveFile(req, res));
      for (const mode of MODES) {
        const io = new Server(server, {
          path: `/${mode}/socket.io`,
          serveClient: false,
          allowRequest: (req, decide) => decide(null, isLocalRequest(req)),
        });
        io.on('connection', socket => this.show(socket, mode === 'eyes'));
      }
      server.once('error', err => { this.opening = null; reject(err); });
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
    return this.opening;
  }

  private show(socket: Socket, throughEyes: boolean): void {
    const bot = this.currentBot();
    if (!bot?.entity) { socket.disconnect(true); return; }
    socket.emit('version', bot.version);

    const view = new WorldView(bot.world, VIEW_DISTANCE, bot.entity.position, socket);
    const sendPosition = (): void => {
      const { position, yaw, pitch } = bot.entity;
      socket.emit('position', throughEyes ? { pos: position, yaw, pitch } : { pos: position, yaw, addMesh: true });
      view.updatePosition(position).catch(() => {});
    };
    view.init(bot.entity.position).catch(() => {});
    view.listenToBot(bot);
    bot.on('move', sendPosition);
    sendPosition();
    // Without the bot in the game, what is on screen is no longer true
    const leave = (): void => { socket.disconnect(true); };
    bot.once('end', leave);

    socket.on('disconnect', () => {
      bot.removeListener('end', leave);
      bot.removeListener('move', sendPosition);
      view.removeListenersFromBot(bot);
    });
  }

  private serveFile(req: http.IncomingMessage, res: http.ServerResponse): void {
    const [, mode, ...rest] = new URL(req.url ?? '/', 'http://localhost').pathname.split('/');
    const file = path.join(PUBLIC_DIR, rest.join('/') || 'index.html');
    const type = TYPES[path.extname(file)];
    const isAllowed = isLocalRequest(req) && req.method === 'GET'
      && (MODES as readonly string[]).includes(mode) && file.startsWith(PUBLIC_DIR + path.sep) && !!type;
    if (!isAllowed) { res.writeHead(404).end(); return; }

    const stream = fs.createReadStream(file);
    stream.once('error', () => res.writeHead(404).end());
    stream.once('open', () => {
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': 'max-age=3600',
        // Only the panel may show it inside its page
        'Content-Security-Policy': 'frame-ancestors http://localhost:* http://127.0.0.1:*',
      });
      stream.pipe(res);
    });
  }
}
