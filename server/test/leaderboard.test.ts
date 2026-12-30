import { describe, expect, it, vi } from 'vitest';
import type { GameResult, LeaderboardEntry } from '../../shared/events.js';
import { Leaderboard, type LeaderboardStore } from '../src/leaderboard.js';

describe('Leaderboard', () => {
  it('adds up games under the same nickname, ignoring case', () => {
    const lb = new Leaderboard();
    lb.record([{ name: 'Ana', score: 60, won: true }]);
    lb.record([{ name: 'ana', score: 20, won: false }]);
    expect(lb.top(10)).toEqual([{ name: 'ana', points: 80, wins: 1, games: 2 }]);
  });

  it('sorts by points, then by wins, and respects the limit', () => {
    const lb = new Leaderboard();
    lb.record([
      { name: 'Ceca', score: 10, won: false },
      { name: 'Boki', score: 50, won: false },
      { name: 'Ana', score: 50, won: true },
    ]);
    expect(lb.top(2).map((e) => e.name)).toEqual(['Ana', 'Boki']);
  });
});

describe('Leaderboard with storage', () => {
  /** Storage in memory that can be switched off, like a database that is down. */
  class FakeStore implements LeaderboardStore {
    down = false;
    saved: GameResult[][] = [];
    cleared = 0;
    constructor(private readonly rows: LeaderboardEntry[] = []) {}
    private check() {
      if (this.down) throw new Error('database is down');
    }
    async load() {
      this.check();
      return this.rows;
    }
    async add(results: GameResult[]) {
      this.check();
      this.saved.push(results);
    }
    async clear() {
      this.check();
      this.cleared++;
    }
  }
  const stored = { name: 'Ana', points: 100, wins: 2, games: 3 };
  const game: GameResult[] = [{ name: 'ANA', score: 10, won: false }];

  it('loads stored results and reports the change', async () => {
    const onChange = vi.fn();
    const lb = new Leaderboard({ store: new FakeStore([stored]), onChange });
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(lb.top(10)).toEqual([stored]);
  });

  it('keeps working while the database is down and catches up later', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = new FakeStore([stored]);
    store.down = true;
    const lb = new Leaderboard({ store, retryMs: 10 });
    lb.record(game);
    expect(lb.top(10)).toEqual([{ name: 'ANA', points: 10, wins: 0, games: 1 }]);
    store.down = false;
    await vi.waitFor(() => expect(store.saved).toEqual([game])); // saved exactly once
    expect(lb.top(10)).toEqual([{ name: 'ANA', points: 110, wins: 2, games: 4 }]);
    quiet.mockRestore();
  });

  it('does not bring back old results when cleared before they were loaded', async () => {
    const store = new FakeStore([stored]);
    const lb = new Leaderboard({ store });
    lb.clear();
    await vi.waitFor(() => expect(store.cleared).toBe(1));
    expect(lb.top(10)).toEqual([]);
  });
});
