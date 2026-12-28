import { Vec3 } from 'vec3';
import { BaseSite, mustNotBreak, mustNotPlace } from '../../domain/value-objects/BasePlan';

/** The bases of the colony, the same for every bot of this thread. */
let sites: BaseSite[] = [];

export function setSites(next: BaseSite[]): void { sites = next; }

/** The base this position is in or close to, if any. */
export function siteNear(pos: Vec3, range: number): BaseSite | null {
  return sites.find(site => site.center.xzDistanceTo(pos) <= range) ?? null;
}

export function isBuiltGround(pos: Vec3): boolean {
  return sites.some(site => mustNotBreak(site, pos));
}

export function isKeptFree(pos: Vec3): boolean {
  return sites.some(site => mustNotPlace(site, pos));
}
