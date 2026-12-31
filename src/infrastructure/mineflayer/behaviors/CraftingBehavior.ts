import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import type { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import { tableSpot } from '../../../domain/value-objects/BasePlan';
import { MetaStore } from '../BotMeta';
import { siteNear } from '../sites';
import { collectDrops } from './drops';
import { goTo, sleep, throwIfCancelled, waitForPeace } from './navigation';
import { placeNearby } from './placement';

const CONFIRM_TIMEOUT_MS = 2_000;
/** For what was left in the grid to be back before it counts what it has. */
const INVENTORY_SYNC_MS = 100;
/** Close enough to walk to the table of the base instead of placing another. */
const SHARED_TABLE_RANGE = 24;
/** With no table at hand, the walk is still shorter than getting wood for another. */
const FAR_TABLE_RANGE = 64;
const LEFT_TABLE_RANGE = 24;

type McData = { itemsByName: Record<string, { id: number } | undefined> };
type Recipe = ReturnType<MineflayerBot['recipesFor']>[number];

/**
 * Crafts items, handling the crafting table on its own: uses the one of the
 * base, or places the one it carries and takes it back afterwards.
 */
export class CraftingBehavior {
  private readonly left = new WeakMap<MineflayerBot, Vec3>();

  /** Crafts until the bot has `count` more of `itemName`. Throws if ingredients are missing. */
  async craft(domainBot: Bot, itemName: string, count: number): Promise<void> {
    await this.craftAll(domainBot, [{ itemName, count }]);
  }

  /** Whether crafting takes no planks for another table. */
  hasTable(mfBot: MineflayerBot): boolean {
    return this.countOf(mfBot, 'crafting_table') > 0 || this.leftTable(mfBot) !== null || this.sharedTable(mfBot) !== null;
  }

  /**
   * Crafts several items using the same table. With `leavesTable` the one it
   * placed stays there for the next time, instead of being placed all over again.
   */
  async craftAll(domainBot: Bot, orders: Array<{ itemName: string; count: number }>, leavesTable = false): Promise<void> {
    const mfBot = MetaStore.mfBot(domainBot);
    if (!mfBot) throw new Error('Bot not connected');

    let table: Block | null = null;
    let isShared = false;
    this.closeInventory(mfBot);
    await sleep(INVENTORY_SYNC_MS);
    try {
      for (const { itemName, count } of orders) {
        const target = this.countOf(mfBot, itemName) + count;
        while (this.countOf(mfBot, itemName) < target) {
          await waitForPeace(mfBot);
          const inHand = this.recipeFor(mfBot, itemName, null);
          if (!inHand && !table) {
            table = await this.goToLeftTable(mfBot);
            if (!table) {
              table = await this.goToSharedTable(mfBot);
              isShared = table !== null;
            }
            table ??= await this.placeTable(mfBot);
          }
          const recipe = inHand ?? this.recipeFor(mfBot, itemName, table);
          if (!recipe) throw new Error(`Missing ingredients for ${itemName}`);

          const before = this.countOf(mfBot, itemName);
          await this.craftOnce(mfBot, recipe, inHand ? undefined : table!);
          // The server confirms the new items a little later
          const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
          while (this.countOf(mfBot, itemName) <= before) {
            if (Date.now() > deadline) throw new Error(`Crafting ${itemName} had no effect`);
            await sleep(50);
          }
        }
      }
    } finally {
      if (table && !isShared) {
        this.left.set(mfBot, table.position);
        if (!leavesTable) await this.takeTableBack(mfBot, table);
      }
    }
  }

  /** Takes along the table it left, when what it was for cannot go on here. */
  async pickUpTable(domainBot: Bot): Promise<void> {
    const mfBot = MetaStore.mfBot(domainBot);
    const table = mfBot && await this.goToLeftTable(mfBot);
    if (table) await this.takeTableBack(mfBot, table);
  }

  /** The one this bot placed and did not take back, if it is still there and not far. */
  private leftTable(mfBot: MineflayerBot): Vec3 | null {
    const spot = this.left.get(mfBot);
    if (!spot || spot.distanceTo(mfBot.entity.position) > LEFT_TABLE_RANGE) return null;
    return mfBot.blockAt(spot)?.name === 'crafting_table' ? spot : null;
  }

  /** Whoever carries a table does not walk far to use the one of the base. */
  private sharedTable(mfBot: MineflayerBot): Vec3 | null {
    const range = this.countOf(mfBot, 'crafting_table') > 0 ? SHARED_TABLE_RANGE : FAR_TABLE_RANGE;
    const site = siteNear(mfBot.entity.position, range);
    const spot = site && tableSpot(site.center);
    return spot && mfBot.blockAt(spot)?.name === 'crafting_table' ? spot : null;
  }

  private async goToLeftTable(mfBot: MineflayerBot): Promise<Block | null> {
    const spot = this.leftTable(mfBot);
    if (!spot) return null;
    if (await goTo(mfBot, new goals.GoalNear(spot.x, spot.y, spot.z, 2))) return mfBot.blockAt(spot);
    this.left.delete(mfBot); // no way back to it: the next try counts on another one
    return null;
  }

  private async goToSharedTable(mfBot: MineflayerBot): Promise<Block | null> {
    const spot = this.sharedTable(mfBot);
    if (!spot) return null;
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

  /**
   * Mineflayer never closes the inventory. A piece left in its grid by a craft that
   * went wrong spoils every one after it, and swallows what they put in.
   */
  private async craftOnce(mfBot: MineflayerBot, recipe: Recipe, table?: Block): Promise<void> {
    try {
      await mfBot.craft(recipe, 1, table);
    } finally {
      if (!table) this.closeInventory(mfBot);
    }
  }

  /** The server gives back what was in the grid and in the hand. */
  private closeInventory(mfBot: MineflayerBot): void {
    (mfBot as unknown as { _client: { write(name: string, params: object): void } })._client.write('close_window', { windowId: 0 });
    mfBot.inventory.selectedItem = null;
  }

  private async placeTable(mfBot: MineflayerBot): Promise<Block> {
    if (this.countOf(mfBot, 'crafting_table') === 0) {
      const recipe = this.recipeFor(mfBot, 'crafting_table', null);
      if (!recipe) throw new Error('Missing planks for a crafting table');
      await this.craftOnce(mfBot, recipe);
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
