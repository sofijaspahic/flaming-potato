import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as connectClient, type Socket } from 'socket.io-client';
import type { ClientToServerEvents, HandshakeAuth, QuestionDTO, ServerToClientEvents } from '../../shared/events.js';
import { createGameServer, type GameServer } from '../src/app.js';
import type { Question } from '../src/questions.js';

/**
 * Integracioni testovi: pravi server na nasumičnom portu + pravi socket.io klijenti.
 * Pokrivaju ono što Game testovi ne mogu: autentikaciju, sobe, povratak preko tokena, loše payload-e.
 */

type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

const HOST_KEY = 'test-kljuc';
const LOBBY_MS = 200;

const questions: Question[] = Array.from({ length: 10 }, (_, i) => ({
  id: `q${i}`,
  ide: 'IDEA',
  text: `Pitanje ${i}`,
  choices: ['a', 'b', 'c', 'd'],
  answer: i % 4,
  difficulty: 1 as const,
}));
const answerOf = (id: string) => questions.find((q) => q.id === id)!.answer;

let server: GameServer;
let url: string;
/** Kod lobija koji svaki test dobija unapred. */
let code: string;
let clients: Client[] = [];

beforeEach(async () => {
  // random = 0 → krompirić na početku runde uvek dobija prvog prijavljenog igrača.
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

// ───────────────────────── Pomoćno ─────────────────────────

/** Čeka događaj (opciono onaj koji zadovoljava uslov). Pali se na listener koji je već postavljen. */
function waitFor<E extends keyof ServerToClientEvents>(
  c: Client,
  event: E,
  match: (...args: Parameters<ServerToClientEvents[E]>) => boolean = () => true,
  ms = 2000,
): Promise<Parameters<ServerToClientEvents[E]>[0]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      c.off(event, handler as never);
      reject(new Error(`nije stigao '${event}' za ${ms} ms`));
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

/** Povezuje klijenta i čeka rang-listu (server je šalje poslednju pri povezivanju). */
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

/** Telefon koji se poveže i prijavi; pamti sva pitanja koja dobije. */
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
  it('/health odgovara', async () => {
    const res = await fetch(`${url}/health`);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('CORS: frontend u razvoju (localhost, lokalna mreža) sme da se poveže, tuđi sajt ne', async () => {
    const corsFor = async (origin: string) =>
      (await fetch(`${url}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: origin } })).headers.get(
        'access-control-allow-origin',
      );
    expect(await corsFor('http://localhost:5173')).toBe('http://localhost:5173');
    expect(await corsFor('http://192.168.1.23:5173')).toBe('http://192.168.1.23:5173');
    expect(await corsFor('https://zli-sajt.com')).toBeNull();
  });
});

// ───────────────────────── Autentikacija ─────────────────────────

describe('host autentikacija', () => {
  it('odbija pogrešan ili prazan ključ', async () => {
    expect(await connectError({ role: 'host', hostKey: 'pogresno' })).toBe('UNAUTHORIZED');
    expect(await connectError({ role: 'host' })).toBe('UNAUTHORIZED');
  });

  it('prima tačan ključ i šalje stanje lobija', async () => {
    const c = await connect({ role: 'host', hostKey: HOST_KEY });
    const state = waitFor(c, 'game:state');
    expect(await c.emitWithAck('host:watch', { code })).toEqual({ ok: true });
    expect(await state).toMatchObject({ code, phase: 'lobby' });
  });

  it('telefon ne može da koristi host komande', async () => {
    const p = await player('Ana');
    await player('Boki');
    await expect(p.c.timeout(300).emitWithAck('host:start', { code })).rejects.toThrow();
    expect(game().getPublicState().phase).toBe('lobby');
  });

  it('klijent bez auth podataka se tretira kao telefon', async () => {
    const c = connectClient(url, { transports: ['websocket'], forceNew: true, reconnection: false }) as Client;
    clients.push(c);
    await waitFor(c, 'leaderboard');
    expect((await c.emitWithAck('player:join', { code, name: 'Bez auth' })).ok).toBe(true);
  });
});

// ───────────────────────── Lobi ─────────────────────────

describe('lobi', () => {
  it('prijava vraća token, a host vidi novog igrača', async () => {
    const h = await host();
    const seen = waitFor(h, 'game:state', (s) => s.players.length === 1);
    const p = await player('Ana');
    expect(p.token).toMatch(/^[0-9a-f]{32}$/);
    expect((await seen).players[0]).toMatchObject({ id: p.id, name: 'Ana', alive: true, connected: true });
  });

  it('isti telefon ne može da se prijavi dvaput', async () => {
    const p = await player('Ana');
    expect(await p.c.emitWithAck('player:join', { code, name: 'Ana 2' })).toEqual({ ok: false, error: 'GAME_IN_PROGRESS' });
  });

  it('igrač koji ode iz lobija gubi mesto i dobija player:removed... ako se vrati, to je novi telefon', async () => {
    const h = await host();
    const p = await player('Ana');
    const gone = waitFor(h, 'game:state', (s) => s.players.length === 0, LOBBY_MS + 1000);
    p.c.close();
    await gone;
    // Stari token više ne važi.
    const c = await connect({ role: 'player', token: p.token });
    expect(await c.emitWithAck('player:answer', { questionId: 'q0', choice: 0 })).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });
});

// ───────────────────────── Igra preko socketa ─────────────────────────

describe('igra', () => {
  it('pitanje dobija samo holder, bez tačnog odgovora', async () => {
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

  it('pogrešno → novo pitanje; tačno → bacanje; meta dobija pitanje; svi vide bacanje', async () => {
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

  it('istek roka: holder dobija player:missed i novo pitanje; posle roka za bacanje svi vide auto bacanje', async () => {
    // poseban server sa kratkim rokovima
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
      const code = fast.createLobby().code; // namerno zaklanja spoljni kod: ovo je drugi server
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

  it('akcije van reda vraćaju grešku umesto da se izvrše', async () => {
    const h = await host();
    const a = await player('Ana');
    const b = await player('Boki');
    await h.emitWithAck('host:start', { code });
    expect(await b.c.emitWithAck('player:throw', { targetId: a.id })).toEqual({ ok: false, error: 'NOT_YOUR_TURN' });
    expect(await a.c.emitWithAck('player:throw', { targetId: b.id })).toEqual({ ok: false, error: 'WRONG_STEP' });
  });

  it('neispravan payload vraća SERVER_ERROR, a server radi dalje', async () => {
    const a = await player('Ana');
    expect(await (a.c as Socket).emitWithAck('player:answer', null)).toEqual({ ok: false, error: 'SERVER_ERROR' });
    expect(await (a.c as Socket).emitWithAck('player:join', undefined)).toEqual({ ok: false, error: 'SERVER_ERROR' });
    const res = await fetch(`${url}/health`);
    expect(res.ok).toBe(true);
  });
});

// ───────────────────────── Prekid veze ─────────────────────────

describe('prekid veze', () => {
  it('holder se vraća preko tokena i dobija isto pitanje tačno jednom', async () => {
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

    // I može normalno da nastavi.
    expect(await back.emitWithAck('player:answer', { questionId: q.id, choice: answerOf(q.id) })).toEqual({ ok: true, correct: true });
  });

  it('dva taba istog igrača: zatvaranje jednog ne znači prekid veze', async () => {
    const a = await player('Ana');
    const tab2 = await connect({ role: 'player', token: a.token });
    a.c.close();
    await sleep(150);
    expect(game().getPublicState().players[0]!.connected).toBe(true);
    tab2.close();
    await sleep(150);
    expect(game().getPublicState().players[0]!.connected).toBe(false);
  });

  it('nevažeći token → telefon je nov i mora da se prijavi', async () => {
    const c = await connect({ role: 'player', token: 'ne-postoji' });
    expect(await c.emitWithAck('player:throw', { targetId: 'x' })).toEqual({ ok: false, error: 'UNAUTHORIZED' });
  });
});

// ───────────────────────── Reset ─────────────────────────

describe('reset', () => {
  it('svi igrači dobijaju player:removed i njihovi tokeni prestaju da važe', async () => {
    const h = await host();
    const a = await player('Ana');
    const b = await player('Boki');
    await h.emitWithAck('host:start', { code });
    const removedA = waitFor(a.c, 'player:removed');
    const removedB = waitFor(b.c, 'player:removed');
    expect(await h.emitWithAck('host:reset', { code })).toEqual({ ok: true });
    await Promise.all([removedA, removedB]);
    expect(game().playerIdForToken(a.token)).toBeNull();
    // Isti socket može odmah da se prijavi u novu partiju.
    expect((await a.c.emitWithAck('player:join', { code, name: 'Ana' })).ok).toBe(true);
  });
});

// ───────────────────────── Više lobija i rang-lista ─────────────────────────

describe('više lobija', () => {
  it('host pravi lobi; kod radi i malim slovima, a nepostojeći kod se odbija', async () => {
    const h = await host();
    const res = await h.emitWithAck('host:create');
    if (!res.ok) throw new Error(res.error);
    expect(res.code).toMatch(/^[A-Z2-9]{4}$/);
    await player('Ana', ` ${res.code.toLowerCase()} `);
    expect(server.lobbies.get(res.code)!.game.getPublicState().players).toHaveLength(1);
    // 0 i 1 nikad nisu u kodu
    const c = await connect({ role: 'player' });
    expect(await c.emitWithAck('player:join', { code: '0011', name: 'X' })).toEqual({ ok: false, error: 'LOBBY_NOT_FOUND' });
  });

  it('dva lobija igraju istovremeno i ne vide događaje jedan drugog', async () => {
    const h = await host();
    const other = server.createLobby().code;
    const [a, b] = [await player('Ana'), await player('Boki')];
    // Ista imena su dozvoljena u različitim lobijima, a ukupno može više od 4 igrača.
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

  it('laptop prati samo izabrani lobi, ali vidi spisak svih', async () => {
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

  it('zatvaranje lobija izbacuje igrače i kod prestaje da važi', async () => {
    const h = await host();
    const a = await player('Ana');
    const removed = waitFor(a.c, 'player:removed');
    expect(await h.emitWithAck('host:close', { code })).toEqual({ ok: true });
    await removed;
    expect(await a.c.emitWithAck('player:join', { code, name: 'Ana' })).toEqual({ ok: false, error: 'LOBBY_NOT_FOUND' });
    expect(await h.emitWithAck('host:start', { code })).toEqual({ ok: false, error: 'LOBBY_NOT_FOUND' });
  });

  it('igrač izađe i uđe u drugi lobi', async () => {
    const a = await player('Ana');
    const other = server.createLobby().code;
    expect(await a.c.emitWithAck('player:leave')).toEqual({ ok: true });
    expect((await a.c.emitWithAck('player:join', { code: other, name: 'Ana' })).ok).toBe(true);
    expect(game().getPublicState().players).toHaveLength(0);
  });

  it('nevažeći token javlja telefonu da više nije u lobiju', async () => {
    const c = connectClient(url, { auth: { role: 'player', token: 'star' }, transports: ['websocket'], forceNew: true, reconnection: false }) as Client;
    clients.push(c);
    await waitFor(c, 'player:removed');
  });

  it('posle kraja partije rang-lista stiže svima, i onima van lobija', async () => {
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
