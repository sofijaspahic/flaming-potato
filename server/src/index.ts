import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createGameServer } from './app.js';
import { PostgresLeaderboardStore } from './postgres-store.js';
import { loadQuestions } from './questions.js';

// Locally this reads .env (on Render, variables are set in the dashboard).
if (existsSync('.env')) process.loadEnvFile('.env');

const PORT = Number(process.env.PORT ?? 3000);
const HOST_KEY = process.env.HOST_KEY ?? '';
const ROOT = process.cwd();

if (!HOST_KEY) console.warn('Warning: HOST_KEY is not set, so the host page will not be able to connect. See .env.example');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) console.log('DATABASE_URL is not set: the leaderboard is kept in memory and cleared on restart.');

const { httpServer } = createGameServer({
  hostKey: HOST_KEY,
  questions: loadQuestions(resolve(ROOT, 'content/questions.json')),
  clientDist: resolve(ROOT, 'client/dist'),
  leaderboardStore: DATABASE_URL ? new PostgresLeaderboardStore(DATABASE_URL) : undefined,
});

httpServer.listen(PORT, () => {
  console.log(`Flaming Potato server running at http://localhost:${PORT}`);
});
