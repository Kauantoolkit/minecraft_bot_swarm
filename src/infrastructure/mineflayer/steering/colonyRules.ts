import type { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { landingOf } from '../../../domain/value-objects/BasePlan';
import { HOSTILE_MOBS } from '../behaviors/constants';
import { crossMoat } from '../behaviors/crossing';
import { runtimeOf } from '../behaviors/navigation';
import { gatesNear, isBuiltGround, isBuried, isGateSpot, isKeptFree, isMoat, isNextToMoat } from '../sites';
import { caveCheck } from '../surface';
import type { Rules } from './Body';

const MOB_RANGE = 8;
/** Ticks of detour a cell is worth, right next to a monster. */
const MOB_FEAR = 24;
/** Around the base, not along the edge of the moat. */
const EDGE_FEAR = 14;
/** Brushing against one hurts, and the body is not always in the middle of the path. */
const CACTUS_FEAR = 28;
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** What a bot of the colony keeps to on its way, as things are right now. */
export function colonyRules(mfBot: MineflayerBot): Rules {
  const feet = mfBot.entity?.position.floored();
  const isInCave = caveCheck(mfBot);
  // Nobody goes down there but to build it, and whoever fell in has to be able to move
  const isInTheMoat = runtimeOf(mfBot).workingInMoat || (!!feet && isMoat(feet));
  // Shut trapdoors hold, and whoever stopped on one has to walk off it
  const isOverTheMoat = !!feet && isMoat(feet.offset(0, -1, 0));
  // The floor closed over it: the way out is through what the colony built, and the next builder mends that
  const isShutIn = !!feet && isBuried(feet);
  const mobs = Object.values(mfBot.entities).filter(({ name }) => HOSTILE_MOBS.has(name ?? '')).map(({ position }) => position.clone());
  const cactus = mfBot.registry.blocksByName.cactus?.id;
  const at = new Vec3(0, 0, 0);
  return {
    // What the colony built is walked on, never dug or filled in by somebody passing by
    mayBreak: (x, y, z) => {
      const cell = new Vec3(x, y, z);
      return !isBuiltGround(cell) || (isShutIn && isBuried(cell));
    },
    mayPlace: (x, y, z) => {
      const cell = new Vec3(x, y, z);
      return !isKeptFree(cell) && !isMoat(cell);
    },
    mayEnter: (x, y, z) => {
      const cell = new Vec3(x, y, z);
      return (isInTheMoat || !isMoat(cell)) && !isInCave(cell);
    },
    penalty: (x, y, z) => {
      let fear = isNextToMoat(new Vec3(x, y, z)) ? EDGE_FEAR : 0;
      for (const mob of mobs) {
        const distance = Math.hypot(mob.x - x, mob.y - y, mob.z - z);
        if (distance < MOB_RANGE) fear += MOB_FEAR * (1 - distance / MOB_RANGE);
      }
      for (const [dx, dz] of SIDES) {
        if (mfBot.world.getBlockType(at.set(x + dx, y, z + dz)) === cactus) fear += CACTUS_FEAR;
      }
      return fear;
    },
    // Gates open for whoever comes close (see gates.ts), and the open trapdoors over the moat hold nobody
    isPassage: (x, y, z) => {
      const cell = new Vec3(x, y, z);
      if (isGateSpot(cell)) return true;
      if (!isMoat(cell)) return false;
      return !isOverTheMoat || String(mfBot.blockAt(cell, false)?.getProperties().open) === 'true';
    },
    leapsFrom: (x, y, z) => {
      const own = new Vec3(x, y, z);
      return gatesNear(own, 6).flatMap(gate => {
        const landing = landingOf(gate);
        const isOut = own.equals(landing);
        if (!isOut && !own.equals(gate)) return [];
        // Until it is dug it is ground like any other
        const isDug = [1, 2].some(dx => {
          const block = mfBot.blockAt(gate.offset(dx, -1, 0), false);
          return !!block && (block.boundingBox === 'empty' || block.name.endsWith('_trapdoor'));
        });
        return isDug ? [isOut ? gate : landing] : [];
      });
    },
    leap: (from, to) => crossMoat(mfBot, from, to),
  };
}
