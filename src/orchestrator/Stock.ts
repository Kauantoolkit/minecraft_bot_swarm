import { countWhere } from '../domain/value-objects/CarryPolicy';
import type { ItemSummary, SerializedVec3, Supply } from '../ipc/messages';

export const CHEST_SLOTS = 27;

interface SeenChest {
  position: SerializedVec3;
  items: ItemSummary[];
  usedSlots: number;
}

const keyOf = (pos: SerializedVec3) => `${pos.x},${pos.y},${pos.z}`;

/** What each chest had the last time a bot opened it. */
export class Stock {
  private readonly chests = new Map<string, SeenChest>();

  see(position: SerializedVec3, items: ItemSummary[], usedSlots: number): void {
    this.chests.set(keyOf(position), { position, items, usedSlots });
  }

  /** Promised to somebody who is on the way: nobody else can count on it. The next look at the chest tells what is really there. */
  promise(supplies: Supply[]): void {
    for (const { chestPos, itemName, count } of supplies) {
      const chest = this.chests.get(keyOf(chestPos));
      if (chest) chest.items = chest.items.map(item => (item.name === itemName ? { ...item, count: Math.max(0, item.count - count) } : item));
    }
  }

  hasSeen(position: SerializedVec3): boolean { return this.chests.has(keyOf(position)); }

  count(among: SerializedVec3[], matches: (name: string) => boolean): number {
    return this.seen(among).reduce((total, chest) => total + countWhere(chest.items, matches), 0);
  }

  freeSlots(among: SerializedVec3[]): number {
    return this.seen(among).reduce((total, chest) => total + CHEST_SLOTS - chest.usedSlots, 0);
  }

  /** Where to get up to `count` items of the same matching kind, the one there is most of. */
  find(among: SerializedVec3[], matches: (name: string) => boolean, count: number): Supply[] {
    const totals = new Map<string, number>();
    for (const { items } of this.seen(among)) {
      for (const item of items) if (matches(item.name)) totals.set(item.name, (totals.get(item.name) ?? 0) + item.count);
    }
    const [name] = [...totals.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
    if (!name) return [];

    const supplies: Supply[] = [];
    let missing = count;
    for (const { position, items } of this.seen(among)) {
      const available = countWhere(items, n => n === name);
      const taken = Math.min(available, missing);
      if (taken > 0) supplies.push({ chestPos: position, itemName: name, count: taken });
      missing -= taken;
    }
    return supplies;
  }

  private seen(among: SerializedVec3[]): SeenChest[] {
    return among.map(pos => this.chests.get(keyOf(pos))).filter((chest): chest is SeenChest => !!chest);
  }
}
