import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as connectClient, type Socket } from 'socket.io-client';
import type { ClientToServerEvents, HandshakeAuth, QuestionDTO, ServerToClientEvents } from '../../shared/events.js';
import { createGameServer, type GameServer } from '../src/app.js';
import type { Question } from '../src/questions.js';

/**
 * Integration tests: a real server on a random port + real socket.io clients.
 * They cover what the Game tests cannot: authentication, rooms, coming back with a token, bad payloads.
 */

type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

const HOST_KEY = 'test-key';
const LOBBY_MS = 200;

const questions: Question[] = Array.from({ length: 10 }, (_, i) => ({
  id: `q${i}`,
  ide: 'IDEA',
  text: `Question ${i}`,
  choices: ['a', 'b', 'c', 'd'],
  answer: i % 4,
  difficulty: 1 as const,
}));
const answerOf = (id: string) => questions.find((q) => q.id === id)!.answer;

let server: GameServer;
let url: string;
/** Code of the lobby every test starts with. */
let code: string;
let clients: Client[] = [];

beforeEach(async () => {
  // random = 0 → the player who joined first always gets the potato at the start of a round.
  server = createGameServer({ hostKey: HOST_KEY, questions, gameOptions: { random: () => 0, lobbyDisconnectMs: LOBBY_MS } });
  code = server.createLobby().code;
  await new Promise<void>((r) => server.httpServer.listen(0, r));
  url = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  clients.forEach((c) => c.close());
  clients = [];
  server.dispose();
  await new Promise<void>((r) => server.io.close(() => r()));
});

// ───────────────────────── Helpers ─────────────────────────

/** Waits for an event (optionally one that satisfies a condition). */
function waitFor<E extends keyof ServerToClientEvents>(
  c: Client,
  event: E,
  match: (...args: Parameters<ServerToClientEvents[E]>) => boolean = () => true,
  ms = 2000,
): Promise<Parameters<ServerToClientEvents[E]>[0]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      c.off(event, handler as never);
      reject(new Error(`'${event}' did not arrive within ${ms} ms`));
    }, ms);
    const handler = (...args: Parameters<ServerToClientEvents[E]>) => {
      if (!match(...args)) return;
      clearTimeout(timer);
      c.off(event, handler as never);
      resolve(args[0]);
    };
    c.on(event, handler as never);
  });
}

const game = () => server.lobbies.get(code)!.game;

/** Connects a client and waits for the leaderboard (the last thing the server sends on connection). */
async function connect(auth: HandshakeAuth): Promise<Client> {
  const c: Client = connectClient(url, { auth, transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(c);
  await waitFor(c, 'leaderboard');
  return c;
}

async function host() {
  const c = await connect({ role: 'host', hostKey: HOST_KEY });
  await c.emitWithAck('host:watch', { code });
  return c;
}

/** A phone that connects and joins; remembers every question it receives. */
async function player(name: string, lobby = code) {
  const c = await connect({ role: 'player' });
  const qs: QuestionDTO[] = [];
  c.on('player:question', (q) => qs.push(q));
  const res = await c.emitWithAck('player:join', { code: lobby, name });
  if (!res.ok) throw new Error(res.error);
  return { c, id: res.playerId, token: res.token, qs };
}

function connectError(auth: object): Promise<string> {
  const c = connectClient(url, { auth, transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(c as Client);
  return new Promise((r) => c.on('connect_error', (e) => r(e.message)));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────── HTTP ─────────────────────────

describe('HTTP', () => {
  it('/health responds', async () => {
    const res = await fetch(`${url}/health`);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('CORS: the client in development (localhost, local network) may connect, other sites may not', async () => {
    const corsFor = async (origin: string) =>
      (await fetch(`${url}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: origin } })).headers.get(
        'access-control-allow-origin',
      );
    expect(await corsFor('http://localhost:5173')).toBe('http://localhost:5173');
    expect(await corsFor('http://192.168.1.23:5173')).toBe('http://192.168.1.23:5173');
    expect(await corsFor('https://other-site.com')).toBeNull();
  });
});

// ───────────────────────── Authentication ─────────────────────────

describe('host authentication', () => {
  it('rejects a wrong or empty key', async () => {
    expect(await connectError({ role: 'host', hostKey: 'wrong' })).toBe('UNAUTHORIZED');
    expect(await connectError({ role: 'host' })).toBe('UNAUTHORIZED');
  });

  it('accepts the right key and sends the lobby state', async () => {
    const c = await connect({ role: 'host', hostKey: HOST_KEY });
    const state = waitFor(c, 'game:state');
    expect(await c.emitWithAck('host:watch', { code })).toEqual({ ok: true });
    expect(await state).toMatchObject({ code, phase: 'lobby' });
  });

  it('a phone cannot use host commands', async () => {
    const p = await player('Ana');
    await player('Boki');
    await expect(p.c.timeout(300).emitWithAck('host:start', { code })).rejects.toThrow();
    expect(game().getPublicState().phase).toBe('lobby');
  });

  it('a client without auth data is treated as a phone', async () => {
    const c = connectClient(url, { transports: ['websocket'], forceNew: true, reconnection: false }) as Client;
    clients.push(c);
    await waitFor(c, 'leaderboard');
    expect((await c.emitWithAck('player:join', { code, name: 'No auth' })).ok).toBe(true);
  });
});

// ───────────────────────── Lobby ─────────────────────────

describe('lobby', () => {
  it('joining returns a token, and the host sees the new player', async () => {
    const h = await host();
    const seen = waitFor(h, 'game:state', (s) => s.players.length === 1);
    const p = await player('Ana');
    expect(p.token).toMatch(/^[0-9a-f]{32}$/);
    expect((await seen).players[0]).toMatchObject({ id: p.id, name: 'Ana', alive: true, connected: true });
  });

  it('the same phone cannot join twice', async () => {
    const p = await player('Ana');
    expect(await p.c.emitWithAck('player:join', { code, name: 'Ana 2' })).toEqual({ ok: false, error: 'GAME_IN_PROGRESS' });
  });

  it('a player who leaves the lobby loses their place, and the old token stops working', async () => {
    const h = await host();
    const p = await player('Ana');
    const gone = waitFor(h, 'game:state', (s) => s.players.length === 0, LOBBY_MS + 1000);
    p.c.close();
    await gone;
    // The old token is no longer valid.
    const c = await connect({ role: 'player', token: p.token });
    expect(await c.emitWithAck('player:answer', { questionId: 'q0', choice: 0 })).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });
});

// ───────────────────────── Playing over sockets ─────────────────────────

describe('game', () => {
  it('only the holder gets the question, without the correct answer', async () => {
    const h = await host();
    const a = await player('Ana');
    const b = await player('Boki');
    const q = waitFor(a.c, 'player:question');
    expect(await h.emitWithAck('host:start', { code })).toEqual({ ok: true });
    const question = await q;
    expect(question).not.toHaveProperty('answer');
    await sleep(100);
    expect(b.qs).toHaveLength(0);
  });

  it('wrong → new question; correct → throw; the target gets a question; everyone sees the throw', async () => {
    const h = await host();
    const a = await player('Ana');
    const b = await player('Boki');
    const firstQ = waitFor(a.c, 'player:question');
    await h.emitWithAck('host:start', { code });
    const q1 = await firstQ;

    const q2p = waitFor(a.c, 'player:question');
    expect(await a.c.emitWithAck('player:answer', { questionId: q1.id, choice: (answerOf(q1.id) + 1) % 4 })).toEqual({
      ok: true,
      correct: false,
    });
    const q2 = await q2p;
    expect(q2.id).not.toBe(q1.id);

    const throwing = waitFor(a.c, 'game:state', (s) => s.holderStep === 'throwing');
    expect(await a.c.emitWithAck('player:answer', { questionId: q2.id, choice: answerOf(q2.id) })).toEqual({
      ok: true,
      correct: true,
    });
    expect((await throwing).validTargets).toEqual([b.id]);

    const thrownSeen = waitFor(h, 'game:thrown');
    const bGetsQ = waitFor(b.c, 'player:question');
    expect(await a.c.emitWithAck('player:throw', { targetId: b.id })).toEqual({ ok: true });
    expect(await thrownSeen).toEqual({ fromId: a.id, toId: b.id, auto: false });
    await bGetsQ;
  });

  it('timeout: the holder gets player:missed and a new question; after the throw deadline everyone sees an automatic throw', async () => {
    // a separate server with short deadlines
    const fast = createGameServer({
      hostKey: HOST_KEY,
      questions,
      gameOptions: { random: () => 0, timings: { ANSWER_MS: 150, THROW_MS: 150 } },
    });
    await new Promise<void>((r) => fast.httpServer.listen(0, r));
    const fastUrl = `http://localhost:${(fast.httpServer.address() as AddressInfo).port}`;
    const mk = (auth: HandshakeAuth) => {
      const c = connectClient(fastUrl, { auth, transports: ['websocket'], forceNew: true, reconnection: false }) as Client;
      clients.push(c);
      return c;
    };
    try {
      const h = mk({ role: 'host', hostKey: HOST_KEY });
      const a = mk({ role: 'player' });
      const b = mk({ role: 'player' });
      const code = fast.createLobby().code; // shadows the outer code on purpose: this is another server
      await waitFor(h, 'leaderboard');
      await h.emitWithAck('host:watch', { code });
      expect((await a.emitWithAck('player:join', { code, name: 'Ana' })).ok).toBe(true);
      const bj = await b.emitWithAck('player:join', { code, name: 'Boki' });
      if (!bj.ok) throw new Error(bj.error);

      const q1p = waitFor(a, 'player:question');
      const missed = waitFor(a, 'player:missed');
      await h.emitWithAck('host:start', { code });
      const q1 = await q1p;
      const q2p = waitFor(a, 'player:question', (q) => q.id !== q1.id);
      expect(await missed).toEqual({ reason: 'timeout', wrongStreak: 1 });
      const q2 = await q2p;

      const auto = waitFor(h, 'game:thrown');
      expect(await a.emitWithAck('player:answer', { questionId: q2.id, choice: answerOf(q2.id) })).toEqual({ ok: true, correct: true });
      expect(await auto).toMatchObject({ toId: bj.playerId, auto: true });
    } finally {
      fast.dispose();
      await new Promise<void>((r) => fast.io.close(() => r()));
    }
  });

  it('actions out of turn return an error instead of running', async () => {
    const h = await host();
    const a = await player('Ana');
    const b = await player('Boki');
    await h.emitWithAck('host:start', { code });
    expect(await b.c.emitWithAck('player:throw', { targetId: a.id })).toEqual({ ok: false, error: 'NOT_YOUR_TURN' });
    expect(await a.c.emitWithAck('player:throw', { targetId: b.id })).toEqual({ ok: false, error: 'WRONG_STEP' });
  });

  it('an invalid payload returns SERVER_ERROR and the server keeps working', async () => {
    const a = await player('Ana');
    expect(await (a.c as Socket).emitWithAck('player:answer', null)).toEqual({ ok: false, error: 'SERVER_ERROR' });
    expect(await (a.c as Socket).emitWithAck('player:join', undefined)).toEqual({ ok: false, error: 'SERVER_ERROR' });
    const res = await fetch(`${url}/health`);
    expect(res.ok).toBe(true);
  });
});

// ───────────────────────── Lost connection ─────────────────────────

describe('lost connection', () => {
  it('the holder returns with a token and gets the same question exactly once', async () => {
    const h = await host();
    const a = await player('Ana');
    await player('Boki');
    const firstQ = waitFor(a.c, 'player:question');
    await h.emitWithAck('host:start', { code });
    const q = await firstQ;

    const away = waitFor(h, 'game:state', (s) => s.players.find((p) => p.id === a.id)?.connected === false);
    a.c.close();
    await away;

    const back = connectClient(url, { auth: { role: 'player', token: a.token }, transports: ['websocket'], forceNew: true, reconnection: false }) as Client;
    clients.push(back);
    const received: QuestionDTO[] = [];
    back.on('player:question', (x) => received.push(x));
    const here = waitFor(h, 'game:state', (s) => s.players.find((p) => p.id === a.id)?.connected === true);
    await here;
    await sleep(150);
    expect(received).toEqual([q]);

    // They can carry on as usual.
    expect(await back.emitWithAck('player:answer', { questionId: q.id, choice: answerOf(q.id) })).toEqual({ ok: true, correct: true });
  });

  it('two tabs of one player: closing one is not a lost connection', async () => {
    const a = await player('Ana');
    const tab2 = await connect({ role: 'player', token: a.token });
    a.c.close();
    await sleep(150);
    expect(game().getPublicState().players[0]!.connected).toBe(true);
    tab2.close();
    await sleep(150);
    expect(game().getPublicState().players[0]!.connected).toBe(false);
  });

  it('invalid token → the phone is new and has to join', async () => {
    const c = await connect({ role: 'player', token: 'unknown' });
    expect(await c.emitWithAck('player:throw', { targetId: 'x' })).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });
});

// ───────────────────────── Reset ─────────────────────────

describe('reset', () => {
  it('all players get player:removed and their tokens stop working', async () => {
    const h = await host();
    const a = await player('Ana');
    const b = await player('Boki');
    await h.emitWithAck('host:start', { code });
    const removedA = waitFor(a.c, 'player:removed');
    const removedB = waitFor(b.c, 'player:removed');
    expect(await h.emitWithAck('host:reset', { code })).toEqual({ ok: true });
    await Promise.all([removedA, removedB]);
    expect(game().playerIdForToken(a.token)).toBeNull();
    // The same socket can join a new game right away.
    expect((await a.c.emitWithAck('player:join', { code, name: 'Ana' })).ok).toBe(true);
  });
});

// ───────────────────────── Several lobbies and the leaderboard ─────────────────────────

describe('several lobbies', () => {
  it('the host creates a lobby; the code works in lower case, and an unknown code is rejected', async () => {
    const h = await host();
    const res = await h.emitWithAck('host:create');
    if (!res.ok) throw new Error(res.error);
    expect(res.code).toMatch(/^[A-Z2-9]{4}$/);
    await player('Ana', ` ${res.code.toLowerCase()} `);
    expect(server.lobbies.get(res.code)!.game.getPublicState().players).toHaveLength(1);
    // codes never contain 0 or 1
    const c = await connect({ role: 'player' });
    expect(await c.emitWithAck('player:join', { code: '0011', name: 'X' })).toEqual({ ok: false, error: 'LOBBY_NOT_FOUND' });
  });

  it("two lobbies play at the same time and do not see each other's events", async () => {
    const h = await host();
    const other = server.createLobby().code;
    const [a, b] = [await player('Ana'), await player('Boki')];
    // The same names are allowed in different lobbies, and there can be more than 4 players in total.
    const others = await Promise.all(['Ana', 'Boki', 'Ceca', 'Deki'].map((n) => player(n, other)));
    const leaked: string[] = [];
    others.forEach((p) => p.c.on('game:state', (s) => s.code !== other && leaked.push(s.code)));
    h.on('game:state', (s) => s.code !== code && leaked.push(s.code));

    await h.emitWithAck('host:start', { code });
    expect(server.lobbies.get(other)!.game.getPublicState().phase).toBe('lobby');
    await h.emitWithAck('host:start', { code: other });
    await sleep(150);
    expect(a.qs).toHaveLength(1);
    expect(b.qs).toHaveLength(0);
    expect(others.reduce((n, p) => n + p.qs.length, 0)).toBe(1);
    expect(leaked).toEqual([]);
  });

  it('the laptop watches only the chosen lobby but sees the list of all', async () => {
    const h = await host();
    const other = server.createLobby().code;
    await h.emitWithAck('host:watch', { code: other });
    const codes: string[] = [];
    h.on('game:state', (s) => codes.push(s.code));
    const list = waitFor(h, 'host:lobbies', (l) => l.some((x) => x.code === code && x.players === 1));
    await player('Ana');
    await list;
    await sleep(50);
    expect(codes).not.toContain(code);
  });

  it('closing a lobby removes its players and the code stops working', async () => {
    const h = await host();
    const a = await player('Ana');
    const removed = waitFor(a.c, 'player:removed');
    expect(await h.emitWithAck('host:close', { code })).toEqual({ ok: true });
    await removed;
    expect(await a.c.emitWithAck('player:join', { code, name: 'Ana' })).toEqual({ ok: false, error: 'LOBBY_NOT_FOUND' });
    expect(await h.emitWithAck('host:start', { code })).toEqual({ ok: false, error: 'LOBBY_NOT_FOUND' });
  });

  it('a player leaves and enters another lobby', async () => {
    const a = await player('Ana');
    const other = server.createLobby().code;
    expect(await a.c.emitWithAck('player:leave')).toEqual({ ok: true });
    expect((await a.c.emitWithAck('player:join', { code: other, name: 'Ana' })).ok).toBe(true);
    expect(game().getPublicState().players).toHaveLength(0);
  });

  it('an invalid token tells the phone that it is no longer in a lobby', async () => {
    const c = connectClient(url, { auth: { role: 'player', token: 'old' }, transports: ['websocket'], forceNew: true, reconnection: false }) as Client;
    clients.push(c);
    await waitFor(c, 'player:removed');
  });

  it('after a game everyone gets the leaderboard, including those outside the lobby', async () => {
    const h = await host();
    const visitor = await connect({ role: 'player' });
    const a = await player('Ana');
    await player('Boki');
    const lb = waitFor(visitor, 'leaderboard');
    await h.emitWithAck('host:start', { code });
    for (let i = 0; i < 3; i++) {
      const q = a.qs.at(-1)!;
      await a.c.emitWithAck('player:answer', { questionId: q.id, choice: (answerOf(q.id) + 1) % 4 });
      await sleep(30);
    }
    expect(await lb).toEqual([
      { name: 'Boki', points: 50, wins: 1, games: 1 },
      { name: 'Ana', points: 0, wins: 0, games: 1 },
    ]);
  });
});
