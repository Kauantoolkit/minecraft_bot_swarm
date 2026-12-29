import { Vec3 } from 'vec3';
import { cellsToClear, cellToFill, Move } from './moves';

/** The world for somebody who can neither dig nor build. */
export interface Ground {
  isOpen(x: number, y: number, z: number): boolean;
  /** Holds the feet of whoever is in the cell above. */
  isGround(x: number, y: number, z: number): boolean;
}

/** A monster that comes after the bot wherever it goes. */
export interface Pursuer {
  id: number;
  name: string;
  at: Vec3;
  ticksPerBlock: number;
  /** Steps away from the bot at which it starts to hurt. */
  reach: number;
  /** How far it shoots, or 0. */
  shot: number;
}

export interface Meeting {
  ticks: number;
  /** Where the bot is when they get to it. */
  at: Vec3;
  /** Everybody who is there, or about to be. */
  mobs: Pursuer[];
  /** The way they came, which is where not to go next time. */
  trail: Vec3[];
}

/** Two cells to close behind the bot, once it is standing at the end of a move. */
export interface Plug { after: number; cells: Vec3[] }

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
/** Up a block, level, or down a fall. */
const RISES = [0, 1, -1, -2, -3];
const MAX_CELLS = 4_000;
/** Mobs look for the way again about this often. */
const REROUTE_TICKS = 10;
/** Further ahead than this, nobody knows what they will do. */
const HORIZON_TICKS = 400;
const PLUG_TICKS = 16;
/** One right behind the first arrives during the fight with it. */
const COMPANY = 8;
/** Time in sight that is worth an arrow. */
const AIM_TICKS = 20;

const keyOf = (x: number, y: number, z: number): string => `${x},${y},${z}`;

function stands(ground: Ground, x: number, y: number, z: number): boolean {
  return ground.isOpen(x, y, z) && ground.isOpen(x, y + 1, z) && ground.isGround(x, y - 1, z);
}

/** Steps on foot to a cell from everywhere around it, as far as `range`. What is not here has no way to it. */
export function stepsTo(ground: Ground, to: Vec3, range: number): Map<string, number> {
  const steps = new Map([[keyOf(to.x, to.y, to.z), 0]]);
  const queue: Array<[number, number, number]> = [[to.x, to.y, to.z]];
  // Up in the air, on the way down or on a ladder: whoever comes stands under it
  for (let y = to.y - 1; y >= to.y - 3 && !ground.isGround(to.x, y, to.z); y--) {
    steps.set(keyOf(to.x, y, to.z), 0);
    queue.push([to.x, y, to.z]);
  }
  for (let i = 0; i < queue.length && queue.length < MAX_CELLS; i++) {
    const [x, y, z] = queue[i];
    const next = steps.get(keyOf(x, y, z))! + 1;
    if (next > range) break;
    for (const [dx, dz] of SIDES) {
      for (const rise of RISES) {
        // From the other cell to this one, so it is that one who climbs or falls
        const [fx, fy, fz] = [x + dx, y - rise, z + dz];
        const key = keyOf(fx, fy, fz);
        if (steps.has(key) || !stands(ground, fx, fy, fz)) continue;
        const isBlocked = rise > 0 ? !ground.isOpen(fx, fy + 2, fz) : clearance(ground, x, y, z, -rise);
        if (isBlocked) continue;
        steps.set(key, next);
        queue.push([fx, fy, fz]);
      }
    }
  }
  return steps;
}

/** Whether something is in the way of falling into a cell. */
function clearance(ground: Ground, x: number, y: number, z: number, fall: number): boolean {
  for (let up = 0; up <= fall + 1; up++) if (!ground.isOpen(x, y + up, z)) return true;
  return false;
}

/** From eye to eye with nothing solid in between. */
export function hasClearLine(ground: Ground, from: Vec3, to: Vec3): boolean {
  const way = to.minus(from);
  const length = way.norm();
  for (let done = 0; done < length; done += 0.25) {
    const { x, y, z } = from.plus(way.scaled(done / length)).floored();
    if (!ground.isOpen(x, y, z)) return false;
  }
  return true;
}

/**
 * Plays a path out with everybody coming after the bot, and tells where they
 * get to it, or null if they never do. `ticksOf` is how long a move takes, and
 * `linger` how long it stays at the end.
 */
export function playOut(ground: Ground, start: Vec3, moves: readonly Move[], ticksOf: (move: Move) => number, pursuers: readonly Pursuer[], plug?: Plug | null, linger = 0): Meeting | null {
  // What the bot opens and closes on its way is there for the mobs too
  const changed = new Map<string, boolean>();
  const now: Ground = {
    isOpen: (x, y, z) => changed.get(keyOf(x, y, z)) ?? ground.isOpen(x, y, z),
    isGround: (x, y, z) => { const isOpen = changed.get(keyOf(x, y, z)); return isOpen === undefined ? ground.isGround(x, y, z) : !isOpen; },
  };
  const mobs = pursuers.map(mob => ({ mob, at: mob.at.floored(), spare: 0, aimed: 0, trail: [mob.at.floored()] }));
  const range = Math.max(0, ...pursuers.map(({ at }) => at.distanceTo(start))) * 2 + 16;
  let feet = start;
  let steps = stepsTo(now, feet, range);
  let sinceReroute = 0;
  let ticks = 0;

  /** Lets everybody come closer for a while. */
  const wait = (time: number): Meeting | null => {
    for (let left = Math.ceil(time); left > 0; left -= REROUTE_TICKS) {
      const spent = Math.min(left, REROUTE_TICKS);
      ticks += spent;
      sinceReroute += spent;
      if (sinceReroute >= REROUTE_TICKS) { steps = stepsTo(now, feet, range); sinceReroute = 0; }
      for (const pursuer of mobs) {
        const { mob } = pursuer;
        const isInSight = mob.shot > 0 && pursuer.at.distanceTo(feet) < mob.shot && hasClearLine(now, eyeOver(pursuer.at), eyeOver(feet));
        pursuer.aimed = isInSight ? pursuer.aimed + spent : 0;
        if (isInSight) continue; // it stops to shoot
        pursuer.spare += spent;
        while (pursuer.spare >= mob.ticksPerBlock && (steps.get(keyOf(pursuer.at.x, pursuer.at.y, pursuer.at.z)) ?? 0) > mob.reach) {
          pursuer.spare -= mob.ticksPerBlock;
          const next = closer(steps, pursuer.at);
          if (!next) break;
          pursuer.at = next;
          pursuer.trail.push(next);
        }
      }
      const stepsLeft = (at: Vec3) => steps.get(keyOf(at.x, at.y, at.z)) ?? Infinity;
      const isThere = ({ mob, at, aimed }: (typeof mobs)[number]) => stepsLeft(at) <= mob.reach || aimed >= AIM_TICKS;
      if (!mobs.some(isThere)) continue;
      const there = mobs.filter(pursuer => isThere(pursuer) || stepsLeft(pursuer.at) <= pursuer.mob.reach + COMPANY);
      return { ticks, at: feet, mobs: there.map(({ mob }) => mob), trail: there.flatMap(({ trail }) => trail) };
    }
    return null;
  };

  for (let i = 0; i < moves.length && ticks < HORIZON_TICKS; i++) {
    const move = moves[i];
    // Digging is done from where it stands, and only then is there a way for the others
    const meeting = wait(ticksOf(move));
    if (meeting) return meeting;
    for (const { x, y, z } of cellsToClear(move)) changed.set(keyOf(x, y, z), true);
    const fill = cellToFill(move);
    if (fill && !now.isGround(fill.x, fill.y, fill.z)) changed.set(keyOf(fill.x, fill.y, fill.z), false);
    feet = move.to;
    if (plug?.after !== i) continue;
    const caught = wait(PLUG_TICKS);
    if (caught) return caught;
    for (const { x, y, z } of plug.cells) changed.set(keyOf(x, y, z), false);
    steps = stepsTo(now, feet, range);
  }
  return ticks < HORIZON_TICKS ? wait(linger) : null;
}

/** Where to close the way: as soon as there are two cells in a row that the bot dug itself. */
export function plugFor(ground: Ground, moves: readonly Move[]): Plug | null {
  const isDug = ({ to }: Move) => !ground.isOpen(to.x, to.y, to.z) && !ground.isOpen(to.x, to.y + 1, to.z);
  const first = moves.findIndex((move, i) => i + 1 < moves.length && isDug(move) && moves[i + 1].kind === 'walk' && isDug(moves[i + 1]));
  if (first < 0) return null;
  const { to } = moves[first];
  return { after: first + 1, cells: [to, to.offset(0, 1, 0)] };
}

function closer(steps: Map<string, number>, { x, y, z }: Vec3): Vec3 | null {
  let best = steps.get(keyOf(x, y, z)) ?? Infinity;
  let next: Vec3 | null = null;
  for (const [dx, dz] of SIDES) {
    for (const rise of RISES) {
      const left = steps.get(keyOf(x + dx, y + rise, z + dz));
      if (left === undefined || left >= best) continue;
      best = left;
      next = new Vec3(x + dx, y + rise, z + dz);
    }
  }
  return next;
}

function eyeOver(feet: Vec3): Vec3 { return feet.offset(0.5, 1.6, 0.5); }
