import type { Bot as MineflayerBot } from 'mineflayer';
import type { goals } from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import type { Item } from 'prismarine-item';
import { Vec3 } from 'vec3';
import { colonyRules } from './colonyRules';
import type { Destination } from './destinations';
import { BlockClass, GameBody } from './GameBody';
import { RUN } from './moves';
import { Walker } from './Walker';

const RETRY_MS = 1_000;

/** How to go somewhere, besides where. */
export interface Gait { allowSprinting: boolean }

/**
 * Who moves the body of a bot, and the only one: every task, fight and escape
 * tells it where to go. It speaks like the plugin it took the place of
 * (mineflayer-pathfinder), goals and events included.
 */
export class Pilot {
  goal: goals.Goal | null = null;
  private isDynamic = false;
  private gait: Gait = { allowSprinting: false };
  private retryAt = 0;
  private body: GameBody | null = null;
  private walker: Walker | null = null;

  constructor(private readonly mfBot: MineflayerBot) {
    mfBot.once('spawn', () => {
      const Block = require('prismarine-block')(mfBot.registry) as BlockClass;
      this.body = new GameBody(mfBot, Block);
      this.walker = new Walker(
        this.body, Block, () => colonyRules(mfBot), decision => console.log(`[Path] ${mfBot.username}: ${decision}`),
      );
    });
    mfBot.on('physicsTick', () => this.tick());
    mfBot.on('death', () => this.setGoal(null));
  }

  setGoal(goal: goals.Goal | null, isDynamic = false): void {
    const wasActive = this.goal !== null;
    this.goal = goal;
    this.isDynamic = isDynamic;
    this.retryAt = 0;
    if (goal) this.walker?.goTo(towards(goal));
    else if (wasActive) this.walker?.stop();
  }

  setMovements(gait: Gait): void { this.gait = gait; }
  isMoving(): boolean { return this.goal !== null && !!this.walker?.isMoving; }
  /** Another goal now would throw away what it has thought so far. */
  isThinking(): boolean { return this.goal !== null && !!this.walker?.isThinking; }
  stop(): void { this.setGoal(null); }
  /** On a way that leads through that cell. */
  isHeadedThrough(cell: Vec3): boolean { return this.goal !== null && !!this.walker?.ahead().some(({ to }) => to.equals(cell)); }
  /** Going somewhere, by a way where no monster gets to it. */
  isClear(): boolean { return this.goal !== null && !!this.walker?.isClear(); }

  /** The tool that digs a block the fastest, or null for the bare hand. */
  bestHarvestTool(block: Block): Item | null { return this.body?.toolFor(block.stateId!) ?? null; }

  private tick(): void {
    const { goal, walker, mfBot } = this;
    if (!goal || !walker || !mfBot.entity || mfBot.health <= 0 || Date.now() < this.retryAt) return;
    if (!goal.isValid()) return this.setGoal(null);
    if (this.isDynamic && goal.hasChanged()) walker.goTo(towards(goal));
    walker.canRun = this.gait.allowSprinting;

    const progress = walker.tick();
    const emitter = mfBot as unknown as NodeJS.EventEmitter;
    if (progress === 'noPath') {
      // The goal stays, for one that moves may come within reach
      this.retryAt = Date.now() + RETRY_MS;
      walker.goTo(towards(goal));
      emitter.emit('path_update', { status: 'noPath', path: [] });
    } else if (progress === 'arrived' && !this.isDynamic) {
      this.goal = null;
      emitter.emit('goal_reached', goal);
    }
  }
}

export function pilot(mfBot: MineflayerBot): void {
  (mfBot as unknown as { pathfinder: Pilot }).pathfinder = new Pilot(mfBot);
}

function towards(goal: goals.Goal): Destination {
  const node = (x: number, y: number, z: number) => new Vec3(x, y, z) as never;
  return {
    isThere: (x, y, z) => goal.isEnd(node(x, y, z)),
    estimate: (x, y, z) => goal.heuristic(node(x, y, z)) * RUN,
  };
}
