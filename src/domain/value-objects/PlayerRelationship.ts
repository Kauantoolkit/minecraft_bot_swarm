import fs from 'fs';
import path from 'path';

export type Relationship = 'friend' | 'enemy' | 'neutral';

/**
 * How to treat neutral players (not in friend or enemy list):
 *   ignore     — never attack neutrals
 *   attack     — treat neutrals like enemies (full open-pvp)
 *   armed      — attack neutrals that are visibly holding a weapon
 */
export type NeutralBehavior = 'ignore' | 'attack' | 'armed';

const WEAPON_SUBSTRINGS = ['sword', 'axe', 'bow', 'crossbow', 'trident', 'mace'];

export const RELATIONSHIPS_FILE = path.resolve(process.cwd(), 'relationships.json');

export interface RelationshipData {
  friends: string[];
  enemies: string[];
  neutralBehavior: NeutralBehavior;
  /** Players who hit a bot, and until when (ms since epoch) they are enemies because of it. */
  grudges?: Record<string, number>;
}

/** How long whoever hits a bot stays an enemy, counting from the last hit. */
const GRUDGE_MS = 30 * 60_000;
/** Hits in a row do not need to be announced to every bot one by one. */
const GRUDGE_RENEWAL_MS = 30_000;

export class PlayerRelationshipStore {
  private friends = new Set<string>();
  private enemies = new Set<string>();
  private neutralBehavior: NeutralBehavior = 'ignore';
  private grudges = new Map<string, number>();

  /**
   * The main thread keeps the lists in a file and says when they change.
   * Each bot thread has a copy without a file, filled by `replaceWith`.
   */
  constructor(private readonly file: string | null = null, private readonly onChange?: (data: RelationshipData) => void) {
    this.load();
  }

  toData(): RelationshipData {
    return {
      friends: [...this.friends],
      enemies: [...this.enemies],
      neutralBehavior: this.neutralBehavior,
      grudges: Object.fromEntries([...this.grudges].filter(([, until]) => until > Date.now())),
    };
  }

  replaceWith(data: RelationshipData): void {
    this.friends = new Set(data.friends ?? []);
    this.enemies = new Set(data.enemies ?? []);
    this.neutralBehavior = data.neutralBehavior ?? 'ignore';
    this.grudges = new Map(Object.entries(data.grudges ?? {}));
  }

  // ─── Mutations ─────────────────────────────────────────────────────────────

  /** A player hit a bot: an enemy for a while, unless it is a friend, who may have missed. */
  holdGrudge(username: string): void {
    if (this.getRelationship(username) === 'friend' || this.enemies.has(username)) return;
    const until = Date.now() + GRUDGE_MS;
    const previous = this.grudges.get(username) ?? 0;
    if (until - previous < GRUDGE_RENEWAL_MS) return;
    if (previous < Date.now()) console.log(`[Relations] ${username} hit a bot → ENEMY for ${GRUDGE_MS / 60_000} min`);
    this.grudges.set(username, until);
    this.save();
  }

  addFriend(username: string): void {
    this.friends.add(username);
    this.enemies.delete(username);
    this.grudges.delete(username);
    this.save();
    console.log(`[Relations] ${username} → FRIEND`);
  }

  addEnemy(username: string): void {
    this.enemies.add(username);
    this.friends.delete(username);
    this.save();
    console.log(`[Relations] ${username} → ENEMY`);
  }

  remove(username: string): void {
    this.friends.delete(username);
    this.enemies.delete(username);
    this.grudges.delete(username);
    this.save();
    console.log(`[Relations] ${username} → NEUTRAL (removed)`);
  }

  setNeutralBehavior(behavior: NeutralBehavior): void {
    this.neutralBehavior = behavior;
    this.save();
    console.log(`[Relations] Neutral behavior → ${behavior}`);
  }

  // ─── Queries ───────────────────────────────────────────────────────────────

  getRelationship(username: string): Relationship {
    if (this.friends.has(username)) return 'friend';
    if (this.enemies.has(username) || (this.grudges.get(username) ?? 0) > Date.now()) return 'enemy';
    return 'neutral';
  }

  /**
   * Should the swarm attack this player right now?
   * @param heldItemName optional — the item name the player is holding (for 'armed' mode)
   */
  shouldAttackPlayer(username: string, heldItemName?: string): boolean {
    const rel = this.getRelationship(username);
    if (rel === 'friend') return false;
    if (rel === 'enemy') return true;

    // Neutral
    switch (this.neutralBehavior) {
      case 'attack': return true;
      case 'armed':  return isHoldingWeapon(heldItemName);
      case 'ignore':
      default:       return false;
    }
  }

  getFriends(): string[] { return [...this.friends]; }
  getEnemies(): string[] { return [...this.enemies]; }
  getNeutralBehavior(): NeutralBehavior { return this.neutralBehavior; }

  print(): void {
    console.log(`  Friends  (${this.friends.size}): ${[...this.friends].join(', ') || '—'}`);
    console.log(`  Enemies  (${this.enemies.size}): ${[...this.enemies].join(', ') || '—'}`);
    for (const [username, until] of this.grudges) {
      const minutes = Math.ceil((until - Date.now()) / 60_000);
      if (minutes > 0) console.log(`  Hit a bot: ${username}, enemy for ${minutes} more min`);
    }
    console.log(`  Neutrals: ${this.neutralBehavior}`);
  }

  // ─── Persistence ───────────────────────────────────────────────────────────

  private save(): void {
    const data = this.toData();
    if (this.file) fs.writeFileSync(this.file, JSON.stringify(data, null, 2), 'utf-8');
    this.onChange?.(data);
  }

  private load(): void {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      this.replaceWith(JSON.parse(fs.readFileSync(this.file, 'utf-8')));
      console.log(`[Relations] Loaded — ${this.friends.size} friends, ${this.enemies.size} enemies, neutral=${this.neutralBehavior}`);
    } catch {
      console.warn('[Relations] Could not load relationships.json — starting fresh');
    }
  }
}

function isHoldingWeapon(itemName?: string): boolean {
  if (!itemName) return false;
  return WEAPON_SUBSTRINGS.some(w => itemName.includes(w));
}
