import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import { Bot } from '../../../domain/entities/Bot';
import { tableSpot } from '../../../domain/value-objects/BasePlan';
import { MetaStore } from '../BotMeta';
import { siteNear } from '../sites';
import { collectDrops } from './drops';
import { goTo, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { placeNearby } from './placement';

const CONFIRM_TIMEOUT_MS = 2_000;
/** Close enough to walk to the table of the base instead of placing another. */
const SHARED_TABLE_RANGE = 24;

type McData = { itemsByName: Record<string, { id: number } | undefined> };
type Recipe = ReturnType<MineflayerBot['recipesFor']>[number];

/**
 * Crafts items, handling the crafting table on its own: uses the one of the
 * base, or places the one it carries and takes it back afterwards.
 */
export class CraftingBehavior {
  /** Crafts until the bot has `count` more of `itemName`. Throws if ingredients are missing. */
  async craft(domainBot: Bot, itemName: string, count: number): Promise<void> {
    await this.craftAll(domainBot, [{ itemName, count }]);
  }

  /** Crafts several items using the same table. */
  async craftAll(domainBot: Bot, orders: Array<{ itemName: string; count: number }>): Promise<void> {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot) throw new Error('Bot not connected');

    let table: Block | null = null;
    let isShared = false;
    try {
      for (const { itemName, count } of orders) {
        const target = this.countOf(mfBot, itemName) + count;
        while (this.countOf(mfBot, itemName) < target) {
          await waitForPeace(mfBot);
          const inHand = this.recipeFor(mfBot, itemName, null);
          if (!inHand && !table) {
            table = await this.goToSharedTable(mfBot);
            isShared = table !== null;
            table ??= await this.placeTable(mfBot);
          }
          const recipe = inHand ?? this.recipeFor(mfBot, itemName, table);
          if (!recipe) throw new Error(`Missing ingredients for ${itemName}`);

          const before = this.countOf(mfBot, itemName);
          await mfBot.craft(recipe, 1, inHand ? undefined : table!);
          // The server confirms the new items a little later
          const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
          while (this.countOf(mfBot, itemName) <= before) {
            if (Date.now() > deadline) throw new Error(`Crafting ${itemName} had no effect`);
            await sleep(50);
          }
        }
      }
    } finally {
      if (table && !isShared) await this.takeTableBack(mfBot, table);
    }
  }

  private async goToSharedTable(mfBot: MineflayerBot): Promise<Block | null> {
    const site = siteNear(mfBot.entity.position, SHARED_TABLE_RANGE);
    if (!site) return null;
    const spot = tableSpot(site.center);
    if (mfBot.blockAt(spot)?.name !== 'crafting_table') return null;
    return await goTo(mfBot, new goals.GoalNear(spot.x, spot.y, spot.z, 2)) ? mfBot.blockAt(spot) : null;
  }

  private countOf(mfBot: MineflayerBot, itemName: string): number {
    return mfBot.inventory.items().reduce((total, i) => (i.name === itemName ? total + i.count : total), 0);
  }

  private recipeFor(mfBot: MineflayerBot, itemName: string, table: Block | null): Recipe | undefined {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mcData = require('minecraft-data')(mfBot.version) as McData;
    const item = mcData.itemsByName[itemName];
    if (!item) throw new Error(`Unknown item: ${itemName}`);
    return mfBot.recipesFor(item.id, null, 1, table)[0];
  }

  private async placeTable(mfBot: MineflayerBot): Promise<Block> {
    if (this.countOf(mfBot, 'crafting_table') === 0) {
      const recipe = this.recipeFor(mfBot, 'crafting_table', null);
      if (!recipe) throw new Error('Missing planks for a crafting table');
      await mfBot.craft(recipe, 1);
    }
    return placeNearby(mfBot, 'crafting_table');
  }

  private async takeTableBack(mfBot: MineflayerBot, table: Block): Promise<void> {
    try {
      throwIfCancelled(mfBot);
      const block = mfBot.blockAt(table.position);
      if (block?.name !== 'crafting_table') return;
      await mfBot.dig(block, true);
      await collectDrops(mfBot, table.position);
    } catch {
      // Losing a table is cheap; the bot makes another one
    }
  }
}
