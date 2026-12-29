/** Leaves some daylight to finish the shelter before monsters start to spawn (13188). */
const DUSK = 12_300;
/** By now the sun is already burning zombies and skeletons. */
const DAWN = 23_600;

/** Not a straight walk: hills, rivers and trees make it about twice as long. */
const TICKS_PER_BLOCK = 10;

/** Whether somebody this far from home has to leave now to be there before dark. */
export function isTimeToReturn(timeOfDay: number, distance: number): boolean {
  return timeOfDay < DUSK && DUSK - timeOfDay < distance * TICKS_PER_BLOCK;
}

export function isNight(timeOfDay: number): boolean {
  return timeOfDay >= DUSK && timeOfDay < DAWN;
}
