/** Leaves some daylight to finish the shelter before monsters start to spawn (13188). */
const DUSK = 12_300;
/** By now the sun is already burning zombies and skeletons. */
const DAWN = 23_600;

export function isNight(timeOfDay: number): boolean {
  return timeOfDay >= DUSK && timeOfDay < DAWN;
}
