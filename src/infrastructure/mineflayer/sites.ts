import { Vec3 } from 'vec3';
import {
  BaseSite, gateSpots, isAtEntrance, isEntrance, isInMoat, isInsideWall, isMoatEdge, isMoatJump, isNearAvenue, isStairCell, isUnderYard, landingOf, MineDoor, mineDoorAt, mineDoors, mustNotBreak, mustNotPlace, safeFooting,
} from '../../domain/value-objects/BasePlan';
import { basePlan } from '../../domain/value-objects/Blueprint';

/** The corners of the plan are closer than this. */
const PLAN_RANGE = 20;

/** The bases of the colony, the same for every bot of this thread. */
let sites: BaseSite[] = [];

export function setSites(next: BaseSite[]): void { sites = next; }

/** The base this position is in or close to, if any. */
export function siteNear(pos: Vec3, range: number): BaseSite | null {
  return sites.find(site => site.center.xzDistanceTo(pos) <= range) ?? null;
}

/** Where the gates of the bases go, as long as they are this close. */
export function gatesNear(pos: Vec3, range: number): Vec3[] {
  return sites.flatMap(site => gateSpots(site.center)).filter(spot => spot.distanceTo(pos) <= range);
}

export function isGateSpot(pos: Vec3): boolean {
  return sites.some(site => gateSpots(site.center).some(spot => spot.equals(pos)));
}

/** Where the gates of the avenues of the mines go, as long as they are this close. */
export function mineDoorsNear(pos: Vec3, range: number): MineDoor[] {
  return sites.filter(site => pos.y < site.center.y).flatMap(site => mineDoors(site)).filter(({ gate }) => gate.distanceTo(pos) <= range);
}

export function isMineDoor(pos: Vec3): boolean {
  return sites.some(site => mineDoorAt(site, pos)?.equals(pos));
}

/** On the way in, where no block is ever left, whatever for. */
export function isWayIn(pos: Vec3): boolean {
  return sites.some(site => isEntrance(site, pos));
}

export function isJumpOverMoat(from: Vec3, dir: { x: number; z: number }): boolean {
  return sites.some(site => isMoatJump(site.center, from, dir));
}

export function isNearEntrance(pos: Vec3): boolean {
  return sites.some(site => isAtEntrance(site.center, pos));
}

/** The base whose moat this is part of, if any. */
export function moatAround(pos: Vec3): BaseSite | null {
  return sites.find(site => isInMoat(site, pos)) ?? null;
}

export function isMoat(pos: Vec3): boolean {
  return moatAround(pos) !== null;
}

/** The base whose mine this is part of, if any. */
export function mineAround(pos: Vec3): BaseSite | null {
  return sites.find(site => pos.y < site.center.y && isStairCell(site, pos)) ?? null;
}

/** The base whose avenues are the way out from here, if any. */
export function avenueHome(pos: Vec3): BaseSite | null {
  return sites.find(site => isNearAvenue(site, pos)) ?? null;
}

/** The way into the base from here, as long as nobody is closer to it than this bot. */
export function entranceBefore(own: Vec3, others: Vec3[], range: number): BaseSite | null {
  const site = siteNear(own, range);
  if (!site) return null;
  if (isInsideWall(site.center, own)) return site;
  const landing = landingOf(gateSpots(site.center)[0]);
  return others.every(other => other.distanceTo(landing) > own.distanceTo(landing)) ? site : null;
}

/** With the wall of a base between the two. */
export function isBehindWallFrom(own: Vec3, other: Vec3): boolean {
  return sites.some(site => isInsideWall(site.center, own) && !isInsideWall(site.center, other));
}

export function isNextToMoat(pos: Vec3): boolean {
  return sites.some(site => isMoatEdge(site, pos));
}

/** A place to fight away from the moat, for somebody who is next to one. */
export function footingFor(pos: Vec3): Vec3 | null {
  for (const site of sites) {
    const spot = safeFooting(site, pos);
    if (spot) return spot;
  }
  return null;
}

export function isBuiltGround(pos: Vec3): boolean {
  return sites.some(site => mustNotBreak(site, pos)
    || (site.center.distanceTo(pos) < PLAN_RANGE && basePlan().isSolidAt(pos.minus(site.center))));
}

/** Shut in under the floor of a base, where everything around is part of it. */
export function isBuried(pos: Vec3): boolean {
  return sites.some(site => isUnderYard(site, pos));
}

export function isKeptFree(pos: Vec3): boolean {
  return sites.some(site => mustNotPlace(site, pos));
}
