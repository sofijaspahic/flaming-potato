import type { GameResult, LeaderboardEntry } from '../../shared/events.js';

/** Permanent storage for the leaderboard. Without one, results live in memory until the server stops. */
export interface LeaderboardStore {
  load(): Promise<LeaderboardEntry[]>;
  /** Adds the results of one finished game to the stored totals. */
  add(results: GameResult[]): Promise<void>;
  clear(): Promise<void>;
}

export interface LeaderboardOptions {
  store?: LeaderboardStore;
  /** Called when the list changes: a game was recorded, the list was cleared, or stored results were loaded. */
  onChange?: () => void;
  /** How long to wait before retrying a failed storage operation. */
  retryMs?: number;
}

/**
 * Leaderboard of all players across all lobbies.
 * Players are identified by nickname (case-insensitive), so games under the same nickname add up.
 *
 * Reads always come from memory. Storage operations run one by one in the background and are retried
 * until they succeed, so a slow or unavailable database never blocks a game.
 */
export class Leaderboard {
  private readonly entries = new Map<string, LeaderboardEntry>();
  private readonly onChange: () => void;
  private readonly retryMs: number;
  private readonly store: LeaderboardStore | undefined;
  private readonly queue: (() => Promise<void>)[] = [];
  private running = false;
  private closed = false;
  private retryTimer: NodeJS.Timeout | undefined;
  /** Cleared before the stored results arrived: they must not come back. */
  private discardLoaded = false;

  constructor(opts: LeaderboardOptions = {}) {
    this.store = opts.store;
    this.onChange = opts.onChange ?? (() => {});
    this.retryMs = opts.retryMs ?? 15_000;
    if (this.store) this.enqueue(() => this.load());
  }

  /** Records the results of one finished game. */
  record(results: GameResult[]): void {
    this.merge(results.map((r) => ({ name: r.name, points: r.score, wins: r.won ? 1 : 0, games: 1 })));
    this.enqueue(() => this.store!.add(results));
    this.onChange();
  }

  clear(): void {
    this.entries.clear();
    this.discardLoaded = true;
    this.enqueue(() => this.store!.clear());
    this.onChange();
  }

  /** The best `limit` players: more points first, then more wins, then fewer games. */
  top(limit: number): LeaderboardEntry[] {
    return [...this.entries.values()]
      .sort((a, b) => b.points - a.points || b.wins - a.wins || a.games - b.games || a.name.localeCompare(b.name))
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  /** Stops retrying (used when the server shuts down). */
  close(): void {
    this.closed = true;
    clearTimeout(this.retryTimer);
  }

  /** Adds stored totals to whatever was recorded while they were loading. */
  private async load(): Promise<void> {
    const stored = await this.store!.load();
    if (this.discardLoaded) return;
    this.merge(stored, false);
    this.onChange();
  }

  private merge(rows: LeaderboardEntry[], newer = true): void {
    for (const r of rows) {
      const key = r.name.toLowerCase();
      const e = this.entries.get(key);
      if (!e) {
        this.entries.set(key, { ...r });
        continue;
      }
      if (newer) e.name = r.name; // show the spelling that was used last
      e.points += r.points;
      e.wins += r.wins;
      e.games += r.games;
    }
  }

  private enqueue(op: () => Promise<void>): void {
    if (!this.store) return;
    this.queue.push(op);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.running || this.closed) return;
    this.running = true;
    clearTimeout(this.retryTimer);
    try {
      while (this.queue.length > 0) {
        await this.queue[0]!();
        this.queue.shift();
      }
    } catch (err) {
      console.error(`Leaderboard storage failed, retrying in ${this.retryMs / 1000} s:`, err instanceof Error ? err.message : err);
      if (!this.closed) this.retryTimer = setTimeout(() => void this.drain(), this.retryMs);
    } finally {
      this.running = false;
    }
  }
}
