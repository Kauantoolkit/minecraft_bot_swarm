import { Bot as MineflayerBot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { Bot } from '../../../domain/entities/Bot';
import type { Block } from 'prismarine-block';
import { countWhere, isEdible, surplusOf } from '../../../domain/value-objects/CarryPolicy';
import { createDryMovements } from '../physics/PhysicsPatch';
import { goTo } from './navigation';
import type { Cargo, ItemSummary, Supply } from '../../../ipc/messages';

/** Food is scarce, so a load never empties the chest of a big group. */
const CARGO_SIZE: Record<Cargo, number> = { food: 24, materials: 256 };

/** Minimum empty inventory slots before the bot considers itself "full". */
export const INVENTORY_FULL_THRESHOLD = 5;

export function isInventoryFull(mfBot: MineflayerBot): boolean {
  // emptySlotCount covers the 36 main slots (hotbar + inventory)
  const empty = (mfBot.inventory as unknown as { emptySlotCount(): number }).emptySlotCount?.() ?? 0;
  return empty < INVENTORY_FULL_THRESHOLD;
}

const CHEST_BLOCK_NAMES = ['chest', 'trapped_chest', 'barrel', 'shulker_box',
  'white_shulker_box', 'orange_shulker_box', 'magenta_shulker_box', 'light_blue_shulker_box',
  'yellow_shulker_box', 'lime_shulker_box', 'pink_shulker_box', 'gray_shulker_box',
  'light_gray_shulker_box', 'cyan_shulker_box', 'purple_shulker_box', 'blue_shulker_box',
  'brown_shulker_box', 'green_shulker_box', 'red_shulker_box', 'black_shulker_box',
];

function normalizeBlockPos(pos: Vec3): Vec3 {
  return new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
}

export type ChestSeenFn = (position: Vec3, items: ItemSummary[], usedSlots: number) => void;
type Chest = Awaited<ReturnType<MineflayerBot['openContainer']>>;

const BUILDING_STONE = 'cobblestone';
/** For the wall, the roof and the repairs of a base, with some to spare. */
const STONE_ENOUGH = 320;
const RUBBLE = new Set(['andesite', 'diorite', 'granite', 'tuff', 'gravel', 'dirt', 'cobbled_deepslate']);
/** This far under the chest a bot is in the mine. */
const MINE_DEPTH = 4;

export class StorageBehavior {
  /** Building stone in each chest this bot has opened. */
  private readonly stoneSeen = new Map<string, number>();

  /** The colony plans with what each bot sees when it opens a chest. */
  constructor(private readonly onSeen: ChestSeenFn = () => {}) {}

  private close(chest: Chest, position: Vec3): void {
    const items = chest.containerItems();
    this.stoneSeen.set(position.toString(), countWhere(items, name => name === BUILDING_STONE));
    this.onSeen(position, items.map(({ name, count }) => ({ name, count })), items.length);
    chest.close();
  }

  /** Only looks at what is inside. */
  async inspect(domainBot: Bot, chestPos: Vec3): Promise<void> {
    await this.withdrawWhere(domainBot, chestPos, () => false, 0);
  }

  /** Gets the exact materials for a job. Fails if somebody took them first. */
  async fetch(domainBot: Bot, supplies: Supply[]): Promise<void> {
    for (const { chestPos, itemName, count } of supplies) {
      const position = new Vec3(chestPos.x, chestPos.y, chestPos.z);
      const taken = await this.withdrawWhere(domainBot, position, name => name === itemName, count);
      if (taken < count) throw new Error(`Supplies missing: ${itemName}`);
    }
  }

  /**
   * Navigate to (x, y, z) and scan the surrounding area for chest/barrel blocks.
   * Returns their positions so the caller can register them in StorageCache.
   */
  async scanNearbyChests(
    domainBot: Bot,
    x: number, y: number, z: number,
    radius: number,
  ): Promise<Array<{ x: number; y: number; z: number }>> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return [];

    // Navigate to the scan centre
    mfBot.pathfinder.setMovements(createDryMovements(mfBot));
    await new Promise<void>(res => {
      mfBot.pathfinder.setGoal(new goals.GoalNear(x, y, z, 3));
      mfBot.once('goal_reached', res);
      setTimeout(res, 20_000);
    });

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mcData = require('minecraft-data')(mfBot.version);
    const validIds = new Set<number>(
      CHEST_BLOCK_NAMES.map((n: string) => (mcData.blocksByName[n] as { id: number } | undefined)?.id)
        .filter((id): id is number => id !== undefined),
    );

    const found = (mfBot as unknown as {
      findBlocks(opts: { matching: (b: { type: number }) => boolean; maxDistance: number; count: number }): Vec3[];
    }).findBlocks({
      matching: (b: { type: number }) => validIds.has(b.type),
      maxDistance: radius,
      count: 256,
    });

    console.log(`[Storage] ${domainBot.username}: found ${found.length} chest(s) within r=${radius} of (${x},${y},${z})`);
    return found.map((v: Vec3) => ({ x: v.x, y: v.y, z: v.z }));
  }


  /**
   * Navigate to a chest/barrel and deposit everything the bot does not need to
   * survive (see CarryPolicy): gear, some food and building blocks stay with it.
   */
  async depositAll(domainBot: Bot, chestPos: Vec3): Promise<void> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return;
    const targetPos = normalizeBlockPos(chestPos);
    if (targetPos.y - mfBot.entity.position.y > MINE_DEPTH) await this.leaveRubble(mfBot);

    const block = await this.goToChest(mfBot, targetPos);

    // Verify the block is actually a container before trying to open it.
    // openChest throws "containerToOpen is neither a block nor an entity" for non-containers.
    if (!CHEST_BLOCK_NAMES.includes(block.name)) {
      throw new Error(`block at (${targetPos.x},${targetPos.y},${targetPos.z}) is "${block.name}", not a chest`);
    }

    const chest = await mfBot.openContainer(block);
    try {
      const delivered: string[] = [];
      for (const { name, count } of surplusOf(mfBot.inventory.items())) {
        const type = mfBot.registry.itemsByName[name].id;
        try {
          await chest.deposit(type, null, count);
          delivered.push(`${count}x ${name}`);
        } catch {
          throw new Error(`chest full at (${targetPos.x},${targetPos.y},${targetPos.z})`);
        }
      }
      console.log(`[Storage] ${domainBot.username}: deposited ${delivered.join(', ') || 'nothing'}`);
    } finally {
      this.close(chest, targetPos);
    }
  }

  /** Leaves down in the mine the stone nobody is going to use, which would fill the chests. */
  private async leaveRubble(mfBot: MineflayerBot): Promise<void> {
    const stored = [...this.stoneSeen.values()].reduce((sum, count) => sum + count, 0);
    for (const { name, count } of surplusOf(mfBot.inventory.items())) {
      if (!RUBBLE.has(name) && !(name === BUILDING_STONE && stored >= STONE_ENOUGH)) continue;
      await mfBot.toss(mfBot.registry.itemsByName[name].id, null, count).catch(() => {});
    }
  }

  /** Takes up to `count` food items of any kind. Returns how many it got. */
  async withdrawFood(domainBot: Bot, chestPos: Vec3, count: number): Promise<number> {
    const taken = await this.withdrawWhere(domainBot, chestPos, isEdible, count);
    if (taken > 0) console.log(`[Storage] ${domainBot.username}: took ${taken} food`);
    return taken;
  }

  /** Fills up with what another base needs. Returns how many items it got. */
  async loadCargo(domainBot: Bot, chestPos: Vec3, cargo: Cargo): Promise<number> {
    const wanted = (name: string) => isEdible(name) === (cargo === 'food');
    const taken = await this.withdrawWhere(domainBot, chestPos, wanted, CARGO_SIZE[cargo]);
    console.log(`[Storage] ${domainBot.username}: loaded ${taken} ${cargo}`);
    return taken;
  }

  private async withdrawWhere(
    domainBot: Bot,
    chestPos: Vec3,
    wanted: (name: string) => boolean,
    count: number,
  ): Promise<number> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return 0;
    const chest = await mfBot.openContainer(await this.goToChest(mfBot, normalizeBlockPos(chestPos)));
    let taken = 0;
    try {
      for (const item of chest.containerItems().filter(i => wanted(i.name))) {
        if (taken >= count || isInventoryFull(mfBot)) break;
        const amount = Math.min(item.count, count - taken);
        await chest.withdraw(item.type, null, amount);
        taken += amount;
      }
    } finally {
      this.close(chest, normalizeBlockPos(chestPos));
    }
    return taken;
  }

  private async goToChest(mfBot: MineflayerBot, pos: Vec3): Promise<Block> {
    const where = `(${pos.x},${pos.y},${pos.z})`;
    const timeoutMs = 30_000 + mfBot.entity.position.distanceTo(pos) * 600; // hunters come from far away
    const reached = await goTo(mfBot, new goals.GoalNear(pos.x, pos.y, pos.z, 2), timeoutMs);
    const block = mfBot.blockAt(pos);
    if (block && !CHEST_BLOCK_NAMES.includes(block.name)) {
      throw new Error(`block at ${where} is "${block.name}", not a chest`);
    }
    if (!reached || !block) throw new Error(`could not reach the chest at ${where}`);
    return block;
  }

  /**
   * Navigate to a chest and withdraw a specific item by name.
   * Returns the number of items actually withdrawn.
   */
  async withdraw(domainBot: Bot, chestPos: Vec3, itemName: string, count: number): Promise<number> {
    const mfBot = domainBot.handle as MineflayerBot | null;
    if (!mfBot) return 0;
    const targetPos = normalizeBlockPos(chestPos);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mcData = require('minecraft-data')(mfBot.version);
    const itemDef = mcData.itemsByName[itemName] ?? mcData.blocksByName[itemName];
    if (!itemDef) {
      console.warn(`[Storage] ${domainBot.username}: unknown item "${itemName}"`);
      return 0;
    }

    const block = await this.goToChest(mfBot, targetPos);
    const chest = await mfBot.openContainer(block);
    let withdrawn = 0;
    try {
      // items() would list the bot's own inventory
      const chestItems = chest.containerItems().filter(i => i.type === itemDef.id);
      const available = chestItems.reduce((sum, i) => sum + i.count, 0);
      const toWithdraw = Math.min(count, available);
      if (toWithdraw === 0) {
        console.warn(`[Storage] ${domainBot.username}: "${itemName}" not in chest`);
        return 0;
      }

      await chest.withdraw(itemDef.id, null, toWithdraw);
      withdrawn = toWithdraw;
      console.log(`[Storage] ${domainBot.username}: withdrew ${toWithdraw}x ${itemName}`);
    } catch (err) {
      console.warn(`[Storage] ${domainBot.username}: withdraw failed — ${err}`);
    } finally {
      this.close(chest, targetPos);
    }
    return withdrawn;
  }
}
