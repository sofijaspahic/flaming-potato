import type { GameResult, LeaderboardEntry } from '../../shared/events.js';

/**
 * Rang-lista svih igrača iz svih lobija. Čuva se samo u memoriji — restart servera je briše.
 * Igrač se prepoznaje po nadimku (velika/mala slova nisu bitna), pa isti nadimak sabira bodove.
 */
export class Leaderboard {
  private readonly entries = new Map<string, LeaderboardEntry>();

  /** Upisuje rezultate jedne završene partije. */
  record(results: GameResult[]): void {
    for (const r of results) {
      const key = r.name.toLowerCase();
      const e = this.entries.get(key) ?? { name: r.name, points: 0, wins: 0, games: 0 };
      e.name = r.name;
      e.points += r.score;
      e.games += 1;
      if (r.won) e.wins += 1;
      this.entries.set(key, e);
    }
  }

  /** Najboljih `limit`: više bodova, pa više pobeda, pa manje odigranih partija. */
  top(limit: number): LeaderboardEntry[] {
    return [...this.entries.values()]
      .sort((a, b) => b.points - a.points || b.wins - a.wins || a.games - b.games || a.name.localeCompare(b.name))
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }
}
