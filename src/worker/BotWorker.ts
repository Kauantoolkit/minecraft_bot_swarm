/**
 * BotWorker — runs inside a Node.js worker_thread.
 *
 * One instance per bot. Owns:
 *   - The mineflayer connection
 *   - A local MineflayerAdapter
 *   - A TaskRunner for Orchestrator-assigned tasks
 *
 * Communicates with the main thread via parentPort using the typed
 * message protocol defined in src/ipc/messages.ts.
 */
import { parentPort, workerData, isMainThread } from 'worker_threads';
import { Bot as MineflayerBot } from 'mineflayer';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { Bot } from '../domain/entities/Bot';
import { MineflayerAdapter } from '../infrastructure/mineflayer/MineflayerAdapter';
import { StorageBehavior } from '../infrastructure/mineflayer/behaviors/StorageBehavior';
import { wornBy } from '../infrastructure/mineflayer/behaviors/armor';
import { isWornOut } from '../infrastructure/mineflayer/behaviors/shield';
import { TerrainScout } from '../infrastructure/mineflayer/TerrainScout';
import { setSites, siteNear } from '../infrastructure/mineflayer/sites';
import { DEFEND_RADIUS, TaskRunner, toSite, toVec3 } from '../tasks/TaskRunner';
import { SwarmIntel } from '../application/SwarmIntel';
import { Vec3 } from 'vec3';
import type {
  BotWorkerData,
  MainToWorkerMsg,
  WorkerToMainMsg,
  BotSnapshot,
  ItemSummary,
} from '../ipc/messages';

if (isMainThread) {
  throw new Error('BotWorker must be loaded as a Worker thread, not in the main thread.');
}

const data = workerData as BotWorkerData;
const port = parentPort!;

function send(msg: WorkerToMainMsg): void {
  port.postMessage(msg);
}

// Route console output through the log channel so the main thread can prefix
// lines with the bot username and keep stdout coherent.
const origError = console.error.bind(console);

console.log = (...args: unknown[]) =>
  send({ type: 'LOG', level: 'info', message: args.join(' ') });
console.warn = (...args: unknown[]) =>
  send({ type: 'LOG', level: 'warn', message: args.join(' ') });
console.error = (...args: unknown[]) =>
  send({ type: 'LOG', level: 'error', message: args.join(' ') });

const domainBot = new Bot({
  id: data.botId,
  username: data.username,
  proxy: data.proxyUrl ? { url: data.proxyUrl } : undefined,
});
const adapter = new MineflayerAdapter((position, items, usedSlots) =>
  send({ type: 'CHEST_SEEN', position: { x: position.x, y: position.y, z: position.z }, items, usedSlots }));
const storageBehavior = new StorageBehavior();
const terrain = new TerrainScout();
/** Players this bot has to report if it sees them. */
let watchedFor: string[] = [];
const intel = new SwarmIntel();
let strikeOrdered = false;

const tasks = new TaskRunner(
  adapter,
  domainBot,
  intel,
  () => strikeOrdered,
  center => send({ type: 'SITE_FOUND', center: { x: center.x, y: center.y, z: center.z } }),
);

const INSPECTION_RANGE = 40;
const INSPECTION_MS = 3_000;

let readySent = false;
let hasConnectedOnce = false;
let shuttingDown = false;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function snapshot(): BotSnapshot {
  const mfBot = domainBot.handle as MineflayerBot | null;

  const inventory: ItemSummary[] = [];
  // The inventory only exists after login
  if (mfBot?.inventory) {
    for (const item of [...mfBot.inventory.items(), ...wornBy(mfBot)]) {
      if (isWornOut(item)) continue; // as good as none: it is time to make another
      const existing = inventory.find(i => i.name === item.name);
      if (existing) existing.count += item.count;
      else inventory.push({ name: item.name, count: item.count });
    }
  }

  const pos = mfBot?.entity?.position;

  return {
    botId: data.botId,
    username: data.username,
    health: mfBot?.health ?? 0,
    food: mfBot?.food ?? 0,
    position: pos ? { x: pos.x, y: pos.y, z: pos.z } : null,
    inventory,
    mode: adapter.getMode(domainBot),
    currentTaskId: tasks.currentTaskId,
    taskStatus: tasks.status,
    connected: domainBot.isOnline(),
    timeOfDay: mfBot?.time?.timeOfDay ?? 0,
  };
}

function clearReconnectTimer(): void {
  if (!reconnectTimer) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function scheduleReconnect(reason: string): void {
  if (shuttingDown || reconnectTimer) return;

  reconnectAttempt++;
  const delayMs = Math.min(30_000, reconnectAttempt * 2000);

  send({
    type: 'LOG',
    level: 'warn',
    message: `Disconnected (${reason}) - reconnect in ${delayMs}ms (attempt ${reconnectAttempt})`,
  });

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delayMs);
}

function attachRuntimeListeners(mfBot: MineflayerBot): void {
  mfBot.on('chat', (username: string, message: string) => {
    send({ type: 'CHAT_MSG', username, message });
  });

  mfBot.on('entityHurt', (entity, source) => {
    // The source also covers arrows: it is who shot them. Falls and the like have none
    if (entity === mfBot.entity && source?.type === 'player' && source.username) {
      send({ type: 'HIT_BY_PLAYER', username: source.username });
    }
  });

  mfBot.on('death', () => {
    const { x, y, z } = mfBot.entity.position.floored();
    send({ type: 'DIED', position: { x, y, z } });
    tasks.cancel(); // what it was doing is far away now, and its tools with it
  });

  // 'end' always follows 'kicked', and that is where the reconnection starts
  mfBot.once('end', (reason: string) => {
    tasks.abandon();
    send({ type: 'DISCONNECTED', reason: `end: ${reason}` });
    scheduleReconnect(`end: ${reason}`);
  });

  mfBot.on('error', (err: Error) => {
    send({ type: 'LOG', level: 'warn', message: `runtime error: ${err.message}` });
  });
}

async function connect(): Promise<void> {
  try {
    let agent: SocksProxyAgent | undefined;
    if (data.proxyUrl) {
      agent = new SocksProxyAgent(data.proxyUrl);
    }

    await adapter.spawn(domainBot, {
      host: data.server.host,
      port: data.server.port,
      version: data.server.version,
      username: data.username,
      agent,
    });

    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) throw new Error('spawned without mineflayer handle');

    attachRuntimeListeners(mfBot);

    reconnectAttempt = 0;
    hasConnectedOnce = true;

    if (!readySent) {
      readySent = true;
      send({ type: 'READY' });
    } else {
      send({ type: 'LOG', level: 'info', message: 'Reconnected to server' });
    }
  } catch (err) {
    const message = (err as Error).message;
    // Lets the swarm go on with the other bots while this one keeps trying
    if (!hasConnectedOnce) send({ type: 'ERROR', error: message });
    scheduleReconnect(message);
  }
}

function runAsyncCommand(reqId: string, fn: () => Promise<unknown>): void {
  if (!domainBot.isOnline()) {
    send({ type: 'CMD_RESULT', reqId, success: false, error: 'bot offline' });
    return;
  }
  tasks.runCommand(() => {
    // Interrupting the previous task turned self-defense off
    adapter.startDefend(domainBot, DEFEND_RADIUS);
    return fn();
  })
    .then(value => send({ type: 'CMD_RESULT', reqId, success: true, value }))
    .catch((e: Error) =>
      send({ type: 'CMD_RESULT', reqId, success: false, error: e.message }),
    );
}

/** For commands that set a mode and return: the mode stays on after this. */
function runCommand(fn: () => void): void {
  tasks.runCommand(async () => fn())
    .catch((e: Error) => send({ type: 'LOG', level: 'warn', message: `command failed: ${e.message}` }));
}

/** Whoever is at home keeps the main thread up to date about what the base lacks. */
function reportBase(): void {
  const position = (domainBot.handle as MineflayerBot | null)?.entity?.position;
  const site = position && siteNear(position, INSPECTION_RANGE);
  const inspection = site && adapter.inspectBase(domainBot, site);
  if (!site || !inspection) return;
  const { x, y, z } = site.center;
  send({ type: 'BASE_SEEN', center: { x, y, z }, inspection });
}

setInterval(reportBase, INSPECTION_MS);

// Periodic state push even while offline so the main thread can react.
setInterval(() => {
  send({ type: 'STATE_UPDATE', snapshot: snapshot() });
  if (!domainBot.isOnline()) return;
  for (const target of watchedFor) {
    const at = adapter.locate(domainBot, target);
    if (at) send({ type: 'PLAYER_SPOTTED', target, position: { x: at.x, y: at.y, z: at.z } });
  }
  const cells = terrain.scan(domainBot.handle as MineflayerBot);
  if (cells.length > 0) send({ type: 'TERRAIN_SEEN', cells });
}, 1000);

port.on('message', (msg: MainToWorkerMsg) => {
  switch (msg.type) {
    case 'STOP':
      shuttingDown = true;
      clearReconnectTimer();
      tasks.cancel();
      adapter.disconnect(domainBot);
      process.exit(0);
      break;

    // Operator commands — fire and forget
    case 'CMD_FOLLOW':
      runCommand(() => adapter.follow(domainBot, msg.username));
      break;
    case 'CMD_STOP':
      tasks.cancel();
      adapter.stop(domainBot);
      break;
    case 'CMD_SAY':
      adapter.say(domainBot, msg.message);
      break;
    case 'CMD_ATTACK':
      runCommand(() => adapter.attack(domainBot, msg.username));
      break;
    case 'CMD_PVP':
      runCommand(() => adapter.pvp(domainBot, msg.usernames));
      break;
    case 'CMD_STOP_PVP':
      adapter.stopPvp(domainBot);
      break;
    case 'CMD_STOP_GUARD':
      adapter.stopGuard(domainBot);
      break;
    case 'CMD_DEFEND':
      runCommand(() => adapter.startDefend(domainBot, msg.radius));
      break;
    case 'CMD_STOP_DEFEND':
      adapter.stopDefend(domainBot);
      break;
    case 'CMD_AVOID':
      runCommand(() => adapter.avoid(domainBot, msg.usernames, msg.radius));
      break;
    case 'CMD_STOP_AVOID':
      adapter.stopAvoid(domainBot);
      break;
    case 'CMD_STOP_FARM':
      adapter.stopFarm(domainBot);
      break;
    case 'CMD_STOP_EXPLORE':
      adapter.stopExplore(domainBot);
      break;
    case 'CMD_GUARD':
      runCommand(() => {
        adapter.startDefend(domainBot, DEFEND_RADIUS);
        adapter.guard(domainBot, msg.x, msg.y, msg.z, msg.radius, msg.excludeUsernames);
      });
      break;
    case 'CMD_BODYGUARD':
      runCommand(() => adapter.bodyguard(domainBot, msg.protectedUsername, msg.radius, msg.swarmUsernames));
      break;
    case 'CMD_FARM':
      runCommand(() => { adapter.farm(domainBot, msg.centerX, msg.centerZ, msg.radius).catch(() => {}); });
      break;
    case 'CMD_EXPLORE':
      runCommand(() => { adapter.explore(domainBot, msg.direction).catch(() => {}); });
      break;

    // Operator commands — async
    case 'CMD_MOVE_TO':
      runAsyncCommand(msg.reqId, () => adapter.moveTo(domainBot, msg.x, msg.y, msg.z));
      break;

    case 'CMD_COLLECT':
      runAsyncCommand(msg.reqId, () =>
        adapter.collect(domainBot, msg.blockName, msg.count, msg.chestPos && toVec3(msg.chestPos)),
      );
      break;

    case 'CMD_COLLECT_VEIN':
      runAsyncCommand(msg.reqId, () =>
        adapter.collectVein(domainBot, msg.blockName, msg.count, msg.chestPos && toVec3(msg.chestPos)),
      );
      break;

    case 'CMD_QUARRY':
      runAsyncCommand(msg.reqId, async () => {
        const missed = await adapter.quarry(domainBot, msg.positions.map(toVec3), msg.chestPos && toVec3(msg.chestPos));
        return missed.map(({ x, y, z }) => ({ x, y, z }));
      });
      break;

    case 'CMD_DEPOSIT_ALL':
      runAsyncCommand(msg.reqId, () => adapter.depositAll(domainBot, toVec3(msg.chestPos)));
      break;

    case 'CMD_WITHDRAW':
      runAsyncCommand(msg.reqId, () =>
        adapter.withdraw(
          domainBot,
          new Vec3(msg.chestPos.x, msg.chestPos.y, msg.chestPos.z),
          msg.itemName,
          msg.count,
        ),
      );
      break;

    case 'CMD_EQUIP':
      runAsyncCommand(msg.reqId, () => adapter.equip(domainBot, msg.itemName));
      break;

    case 'CMD_EAT':
      runAsyncCommand(msg.reqId, () => adapter.eat(domainBot));
      break;

    // Task assignments from Orchestrator
    case 'ASSIGN_TASK':
      if (!domainBot.isOnline()) {
        send({
          type: 'TASK_FAILED',
          taskId: msg.descriptor.id,
          error: 'bot offline',
          retryable: true,
        });
        break;
      }
      // The main thread decided on an old snapshot; it will see 'running' in the next one
      if (tasks.isBusy) break;
      tasks
        .run(msg.descriptor)
        .then(() => {
          // The next decision needs what the bot carries now, not a second ago
          send({ type: 'STATE_UPDATE', snapshot: snapshot() });
          reportBase();
          send({ type: 'TASK_COMPLETE', taskId: msg.descriptor.id });
        })
        .catch(err => {
          send({ type: 'STATE_UPDATE', snapshot: snapshot() });
          if ((err as Error).message !== 'cancelled') {
            send({
              type: 'TASK_FAILED',
              taskId: msg.descriptor.id,
              error: (err as Error).message,
              retryable: true,
            });
          }
        });
      break;

    case 'CANCEL_TASK':
      tasks.cancel();
      break;

    case 'OPEN_VIEW':
      adapter.openView(domainBot)
        .then(value => send({ type: 'CMD_RESULT', reqId: msg.reqId, success: true, value }))
        .catch((e: Error) => send({ type: 'CMD_RESULT', reqId: msg.reqId, success: false, error: e.message }));
      break;

    // Intel
    case 'RELATIONS':
      adapter.shareRelations(msg.relations);
      break;

    case 'SITES':
      setSites(msg.sites.map(toSite));
      break;

    case 'WATCH_FOR':
      watchedFor = msg.usernames;
      break;

    case 'PLAYER_SPOTTED':
      strikeOrdered = msg.strike;
      intel.report(msg.reportedBy, msg.target, new Vec3(msg.position.x, msg.position.y, msg.position.z));
      break;

    case 'CMD_SCAN_STORAGE':
      runAsyncCommand(msg.reqId, () =>
        storageBehavior.scanNearbyChests(domainBot, msg.x, msg.y, msg.z, msg.radius),
      );
      break;
  }
});

process.on('uncaughtException', err => {
  origError(`[BotWorker] uncaughtException: ${err.stack}`);
  send({ type: 'ERROR', error: err.message });
  process.exit(1);
});

process.on('unhandledRejection', reason => {
  const message = reason instanceof Error ? reason.message : String(reason);
  // One failed action is no reason to take the bot down
  send({ type: 'LOG', level: 'warn', message: `unhandled rejection: ${message}` });
});

void connect();
