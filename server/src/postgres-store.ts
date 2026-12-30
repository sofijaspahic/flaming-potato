import pg from 'pg';
import type { GameResult, LeaderboardEntry } from '../../shared/events.js';
import type { LeaderboardStore } from './leaderboard.js';

/** Keeps the leaderboard in a Postgres database. The table is created on first use. */
export class PostgresLeaderboardStore implements LeaderboardStore {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 10_000 });
    // Hosted databases close idle connections. Without this listener that would crash the server.
    this.pool.on('error', (err) => console.warn('Idle database connection closed:', err.message));
  }

  async load(): Promise<LeaderboardEntry[]> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS leaderboard (
        key    text PRIMARY KEY,
        name   text NOT NULL,
        points integer NOT NULL,
        wins   integer NOT NULL,
        games  integer NOT NULL
      )`);
    const { rows } = await this.pool.query<LeaderboardEntry>('SELECT name, points, wins, games FROM leaderboard');
    return rows;
  }

  /** One statement, so either the whole game is saved or nothing is. */
  async add(results: GameResult[]): Promise<void> {
    if (results.length === 0) return;
    await this.pool.query(
      `INSERT INTO leaderboard (key, name, points, wins, games)
       SELECT key, name, points, wins, 1
       FROM unnest($1::text[], $2::text[], $3::integer[], $4::integer[]) AS r(key, name, points, wins)
       ON CONFLICT (key) DO UPDATE SET
         name   = excluded.name,
         points = leaderboard.points + excluded.points,
         wins   = leaderboard.wins + excluded.wins,
         games  = leaderboard.games + 1`,
      [
        results.map((r) => r.name.toLowerCase()),
        results.map((r) => r.name),
        results.map((r) => r.score),
        results.map((r) => (r.won ? 1 : 0)),
      ],
    );
  }

  async clear(): Promise<void> {
    await this.pool.query('DELETE FROM leaderboard');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
