/**
 * Bots: fake phones FOR TESTING ONLY. They are not part of the server or the game.
 * They connect like real players, answer (sometimes wrong) and throw the potato.
 *
 *   npm run bots -- --code ABCD                     # 3 bots join lobby ABCD on http://localhost:3000
 *   npm run bots -- --code ABCD --count 2           # 2 bots (you are the third, on your phone)
 *   npm run bots -- --code ABCD --url https://YOUR-APP.onrender.com
 *   npm run bots -- --start --key <HOST_KEY>        # create their own lobby and start the game
 *   npm run bots -- --start --loop --key <HOST_KEY> # game after game, without end
 *
 * Options:
 *   --url <address>      server (default http://localhost:3000)
 *   --code <code>        lobby to join (required, except with --start, which creates a new lobby)
 *   --count <n>          number of bots, 1–4 (default 3)
 *   --accuracy <0–1>     how often they answer correctly (default 0.7)
 *   --speed <x>          speed multiplier; 2 = they think twice as fast (default 1)
 *   --start              start the game once all bots are in the lobby (needs --key or HOST_KEY)
 *   --loop               8 s after a game ends, reset and start again (with --start)
 *   --key <HOST_KEY>     host key (or HOST_KEY from the environment / .env)
 *
 * Stop with Ctrl+C.
 */
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { io, type Socket } from 'socket.io-client';
import { GAME_RULES, type ClientToServerEvents, type PublicGameState, type QuestionDTO, type ServerToClientEvents } from '../shared/events.js';

type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

if (existsSync('.env')) process.loadEnvFile('.env');

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    code: { type: 'string', default: '' },
    count: { type: 'string', default: '3' },
    accuracy: { type: 'string', default: '0.7' },
    speed: { type: 'string', default: '1' },
    start: { type: 'boolean', default: false },
    loop: { type: 'boolean', default: false },
    key: { type: 'string', default: process.env.HOST_KEY ?? '' },
  },
});

const COUNT = Math.min(4, Math.max(1, Number(opt.count)));
const ACCURACY = Math.min(1, Math.max(0, Number(opt.accuracy)));
const SPEED = Math.max(0.1, Number(opt.speed));
if (opt.start && !opt.key) {
  console.error('--start needs the host key: --key <HOST_KEY> or HOST_KEY in .env');
  process.exit(1);
}

// Bots know the correct answers from the local questions.json (the server never sends them to a phone).
const answers = new Map<string, number>(
  (JSON.parse(readFileSync('content/questions.json', 'utf8')) as { id: string; answer: number }[]).map((q) => [q.id, q.answer]),
);

if (!opt.code && !opt.start) {
  console.error('Choose a lobby with --code <CODE> (shown on the laptop), or use --start to create one');
  process.exit(1);
}
let lobbyCode = opt.code!;

const rand = (min: number, max: number) => (min + Math.random() * (max - min)) / SPEED;
const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)]!;
const log = (who: string, msg: string) => console.log(`${new Date().toLocaleTimeString()}  ${who.padEnd(8)} ${msg}`);

// ───────────────────────── Bot ─────────────────────────

class Bot {
  private socket: ClientSocket;
  private id: string | null = null;
  private token: string | undefined;
  private name: string;
  private timer: NodeJS.Timeout | null = null;
  /** So that a throw is not scheduled twice for the same state. */
  private throwScheduled = false;
  private names: Map<string, string> = new Map();

  constructor(private readonly baseName: string) {
    this.name = baseName;
    this.socket = this.connect();
  }

  private connect(): ClientSocket {
    // The token in auth is read on every (re)connection, like localStorage on a phone.
    const s: ClientSocket = io(opt.url!, { auth: (cb) => cb({ role: 'player', token: this.token }) });

    s.on('connect', () => {
      if (!this.id) void this.join();
    });
    s.on('connect_error', (e) => log(this.name, `Connection error: ${e.message}`));
    s.on('player:question', (q) => this.onQuestion(q));
    s.on('player:missed', ({ reason }) => {
      if (reason === 'timeout') log(this.name, 'Ran out of time to answer');
    });
    s.on('game:state', (st) => this.onState(st));
    s.on('player:removed', () => {
      log(this.name, 'Removed (reset), joining again');
      this.id = null;
      this.token = undefined;
      this.cancel();
      setTimeout(() => void this.join(), 1000 + Math.random() * 1000);
    });
    return s;
  }

  private async join(attempt = 0): Promise<void> {
    const res = await this.socket.emitWithAck('player:join', { code: lobbyCode, name: this.name });
    if (res.ok) {
      this.id = res.playerId;
      this.token = res.token;
      log(this.name, 'In the lobby');
    } else if (res.error === 'NAME_TAKEN' && attempt < 5) {
      this.name = `${this.baseName}-${Math.floor(Math.random() * 100)}`;
      return this.join(attempt + 1);
    } else if (res.error === 'GAME_IN_PROGRESS') {
      log(this.name, 'A game is running, trying again in 5 s');
      setTimeout(() => void this.join(attempt), 5000);
    } else {
      log(this.name, `Could not join: ${res.error}`);
    }
  }

  private onQuestion(q: QuestionDTO): void {
    this.cancel();
    const correctIdx = answers.get(q.id);
    const knows = correctIdx !== undefined && Math.random() < ACCURACY;
    const choice = knows ? correctIdx : pick([0, 1, 2, 3].filter((i) => i !== correctIdx));
    this.timer = setTimeout(async () => {
      const res = await this.socket.emitWithAck('player:answer', { questionId: q.id, choice });
      if (res.ok) log(this.name, res.correct ? `Correct: ${q.text}` : `Wrong: ${q.text}`);
    }, rand(1200, 4600)); // the deadline is GAME_RULES.ANSWER_MS (9 s); slow bots (--speed < 1) are sometimes late
  }

  private onState(st: PublicGameState): void {
    for (const p of st.players) this.names.set(p.id, p.name);
    const myTurnToThrow = st.phase === 'playing' && st.holderId === this.id && st.holderStep === 'throwing';

    if (!myTurnToThrow) {
      this.throwScheduled = false;
      // No longer holding the potato (explosion, end): cancel the scheduled answer.
      if (st.holderId !== this.id) this.cancel();
      if (st.phase === 'finished' && st.winner?.playerId === this.id) log(this.name, `WON! Code: ${st.winner.winCode}`);
      return;
    }
    if (this.throwScheduled || st.validTargets.length === 0) return;
    this.throwScheduled = true;
    this.timer = setTimeout(async () => {
      const target = pick(st.validTargets);
      const res = await this.socket.emitWithAck('player:throw', { targetId: target });
      if (res.ok) log(this.name, `Threw the potato to ${this.names.get(target) ?? target}`);
      else this.throwScheduled = false;
    }, rand(500, 1800)); // the throw deadline is 3 s (GAME_RULES.THROW_MS)
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  close(): void {
    this.cancel();
    this.socket.close();
  }
}

// ───────────────────────── Host (optional) ─────────────────────────

function runHost(onReady: () => void): ClientSocket {
  const host: ClientSocket = io(opt.url!, { auth: { role: 'host', hostKey: opt.key! } });
  let starting = false;
  let resetting = false;
  const names = new Map<string, string>();

  host.on('connect_error', (e) => log('HOST', `Error: ${e.message === 'UNAUTHORIZED' ? 'wrong HOST_KEY' : e.message}`));
  host.on('game:eliminated', ({ playerId, round, reason }) =>
    log('HOST', `Round ${round}: out: ${names.get(playerId) ?? playerId} (${reason === 'boom' ? 'explosion' : `${GAME_RULES.MAX_WRONG} misses`})`),
  );
  host.on('game:thrown', ({ fromId, toId, auto }) => {
    if (auto) log('HOST', `Timeout: ${names.get(fromId) ?? fromId} did not throw in time → ${names.get(toId) ?? toId}`);
  });
  // On every connection: create a lobby if there is none, then watch it.
  host.on('connect', async () => {
    if (!lobbyCode) {
      const res = await host.emitWithAck('host:create');
      if (!res.ok) return log('HOST', `could not create a lobby: ${res.error}`);
      lobbyCode = res.code;
      log('HOST', `Lobby ${lobbyCode}`);
    }
    const res = await host.emitWithAck('host:watch', { code: lobbyCode });
    if (res.ok) onReady();
    else log('HOST', `lobby ${lobbyCode}: ${res.error}`);
  });
  host.on('game:state', async (st) => {
    for (const p of st.players) names.set(p.id, p.name);
    if (st.phase === 'lobby' && !starting && st.players.length >= COUNT) {
      starting = true;
      log('HOST', `Start (${st.players.map((p) => p.name).join(', ')})`);
      const res = await host.emitWithAck('host:start', { code: lobbyCode });
      if (!res.ok) log('HOST', `could not start: ${res.error}`);
      starting = false;
    }
    if (st.phase === 'finished' && st.winner) {
      log('HOST', `Winner: ${st.winner.name} (${st.winner.winCode})`);
      if (opt.loop && !resetting) {
        resetting = true;
        setTimeout(async () => {
          await host.emitWithAck('host:reset', { code: lobbyCode });
          resetting = false;
        }, 8000);
      }
    }
  });
  return host;
}

// ───────────────────────── Main ─────────────────────────

log('BOTS', `${COUNT} bots → ${opt.url}  (accuracy ${ACCURACY * 100}%, speed ×${SPEED})`);
const bots: Bot[] = [];
const startBots = () => {
  if (bots.length === 0) for (let i = 1; i <= COUNT; i++) bots.push(new Bot(`Bot ${i}`));
};
const host = opt.start ? runHost(startBots) : null;
if (!host) startBots();

process.on('SIGINT', () => {
  log('BOTS', 'stopping the bots');
  bots.forEach((b) => b.close());
  host?.close();
  process.exit(0);
});
