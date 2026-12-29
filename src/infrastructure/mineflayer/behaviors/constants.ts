/**
 * Hostile mob types that defend and bodyguard modes react to.
 * Endermen are left out: they only attack if provoked, and win.
 */
export const HOSTILE_MOBS = new Set([
  'zombie', 'skeleton', 'creeper', 'spider', 'cave_spider',
  'witch', 'pillager', 'vindicator', 'ravager', 'phantom', 'drowned',
  'husk', 'stray', 'wither_skeleton', 'blaze', 'ghast', 'magma_cube',
  'slime', 'silverfish', 'endermite', 'guardian', 'elder_guardian',
  'shulker', 'vex', 'evoker', 'zombie_villager', 'piglin_brute',
  'zoglin', 'hoglin', 'warden',
]);

/**
 * Mobs that cannot be reached by ground pathfinding.
 * Bots hold ground and only swing when they swoop close enough,
 * instead of using GoalFollow which produces endless partial/noPath cycles.
 */
export const AERIAL_MOBS = new Set(['phantom', 'ghast', 'blaze', 'bat', 'bee', 'vex']);

/** Steps away at which a bot leaves a creeper. It takes the time to notice it, and then a second and a half to blow up. */
export const CREEPER_FLEE_RADIUS = 12;

/** They hurt from afar, so keeping a distance only helps them. */
export const SHOOTERS = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'witch']);
export const SHOT_RANGE = 18;
