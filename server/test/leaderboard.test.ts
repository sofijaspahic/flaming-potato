import { describe, expect, it } from 'vitest';
import { Leaderboard } from '../src/leaderboard.js';

describe('Leaderboard', () => {
  it('sabira partije istog nadimka bez obzira na velika slova', () => {
    const lb = new Leaderboard();
    lb.record([{ name: 'Ana', score: 60, won: true }]);
    lb.record([{ name: 'ana', score: 20, won: false }]);
    expect(lb.top(10)).toEqual([{ name: 'ana', points: 80, wins: 1, games: 2 }]);
  });

  it('ređa po bodovima, pa po pobedama, i poštuje limit', () => {
    const lb = new Leaderboard();
    lb.record([
      { name: 'Ceca', score: 10, won: false },
      { name: 'Boki', score: 50, won: false },
      { name: 'Ana', score: 50, won: true },
    ]);
    expect(lb.top(2).map((e) => e.name)).toEqual(['Ana', 'Boki']);
  });
});
