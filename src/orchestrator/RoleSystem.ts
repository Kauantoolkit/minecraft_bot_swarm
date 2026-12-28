import type { Role } from './GlobalState';
import type { Trade } from './Colony';

const TRADE_ROLES: Record<Trade, Role> = { food: 'farmer', stone: 'miner', wood: 'builder' };

/** One bot in five carries what the others gather, and there is always at least one. */
export function assignOutpostRoles(trade: Trade, botCount: number): Role[] {
  const haulers = Math.ceil(botCount / 5);
  return [...fill('hauler', haulers), ...fill(TRADE_ROLES[trade], botCount - haulers)];
}

function fill(role: Role, n: number): Role[] {
  return Array(n).fill(role);
}
