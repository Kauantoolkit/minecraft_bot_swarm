import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

function requireEnv(key: string, fallback?: string): string {
  const value = process.env[key] ?? fallback;
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

/** `x,z`, or empty to let the bots choose. */
function parseSpot(value: string): { x: number; z: number } | undefined {
  if (!value.trim()) return undefined;
  const match = /^\s*(-?\d+)\s*[, ]\s*(-?\d+)\s*$/.exec(value);
  if (!match) throw new Error(`COLONY_BASE must be "x,z", like "120,-340", and not "${value}"`);
  return { x: Number(match[1]), z: Number(match[2]) };
}

export const config = {
  server: {
    host: requireEnv('MC_HOST', 'localhost'),
    port: parseInt(requireEnv('MC_PORT', '25565'), 10),
    // 'auto' disables version-check and lets mineflayer negotiate automatically
    version: requireEnv('MC_VERSION', 'auto'),
  },
  swarm: {
    botCount: parseInt(requireEnv('BOT_COUNT', '10'), 10),
    // The colony grows on its own up to here; each bot takes some 180 MB of memory
    maxBots: parseInt(requireEnv('MAX_BOTS', '20'), 10),
    // Where a new colony goes. One that already has a base stays where it is
    base: parseSpot(requireEnv('COLONY_BASE', '')),
    usernamePrefix: requireEnv('BOT_USERNAME_PREFIX', 'SwarmBot'),
    spawnDelayMs: parseInt(requireEnv('BOT_SPAWN_DELAY_MS', '15'), 10),
  },
  connection: {
    mode: requireEnv('CONNECTION_MODE', 'direct') as 'direct' | 'proxy',
    proxyFile: path.resolve(process.cwd(), requireEnv('PROXY_FILE', 'proxies.txt')),
  },
  master: {
    username: requireEnv('MASTER_USERNAME', 'Herobrine'),
  },
  web: {
    port: parseInt(requireEnv('WEB_PORT', '3000'), 10),
  },
} as const;
