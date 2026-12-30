import { randomInt } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import { Server, type Socket } from 'socket.io';
import {
  GAME_RULES,
  type ClientToServerEvents,
  type HandshakeAuth,
  type LobbyState,
  type LobbySummary,
  type ServerToClientEvents,
} from '../../shared/events.js';
import { Game, type GameOptions } from './game/Game.js';
import { Leaderboard } from './leaderboard.js';
import type { Question } from './questions.js';

/**
 * Sklapa ceo server (HTTP + Socket.IO + igra), ali ga NE pokreće — to radi index.ts.
 * Odvojeno da bi testovi mogli da podignu pravi server na nasumičnom portu.
 */

interface SocketData {
  role: 'host' | 'player';
  playerId: string | null;
  /** Kod lobija u kome je igrač (laptop: uvek null). */
  code: string | null;
}

/** Jedan lobi = jedna nezavisna partija sa svojim kodom. */
export interface Lobby {
  code: string;
  game: Game;
}
type GameSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
export type GameIO = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

export interface AppOptions {
  hostKey: string;
  questions: Question[];
  /** Folder sa buildovanim frontendom; ako ne postoji, '/' vraća poruku da frontend nije buildovan. */
  clientDist?: string;
  /** Prosleđuje se igri (npr. kraći lobi tajmer u testovima). */
  gameOptions?: Pick<GameOptions, 'clock' | 'random' | 'lobbyDisconnectMs' | 'timings'>;
}

export interface GameServer {
  httpServer: HttpServer;
  io: GameIO;
  lobbies: ReadonlyMap<string, Lobby>;
  createLobby(): Lobby;
  /** Gasi tajmere svih partija (za testove). */
  dispose(): void;
}

/** Bez samoglasnika (da kod ne ispadne neka reč) i bez znakova koji se mešaju (0/O, 1/I/L). */
const CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXYZ23456789';

/** Adrese sa kojih frontend u razvoju sme da se poveže: localhost i lokalna mreža (bilo koji port). */
export const DEV_ORIGINS = [
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/,
  /^http:\/\/192\.168\.\d{1,3}\.\d{1,3}(:\d+)?$/,
  /^http:\/\/10\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?$/,
];

/**
 * Socket sobe: 'host' = laptop(ovi), 'lobby:<kod>' = igrači lobija i laptop koji ga prati,
 * 'player:<id>' = telefon(i) konkretnog igrača.
 */
const lobbyRoom = (code: string) => `lobby:${code}`;
const playerRoom = (id: string) => `player:${id}`;

/**
 * Omotač za handlere: loš payload sa klijenta ili bug u logici ne sme da obori server usred partije.
 * Ako klijent nije poslao ack funkciju, odgovor se tiho preskače.
 */
function safe<A extends unknown[]>(name: string, fn: (...args: A) => void) {
  return (...args: A) => {
    try {
      fn(...args);
    } catch (err) {
      console.error(`Greška u handleru '${name}':`, err);
      const ack = args.at(-1);
      if (typeof ack === 'function') ack({ ok: false, error: 'SERVER_ERROR' });
    }
  };
}

export function createGameServer(opts: AppOptions): GameServer {
  // ───────────────────────── HTTP ─────────────────────────

  const app = express();
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  const dist = opts.clientDist;
  if (dist && existsSync(dist)) {
    app.use(express.static(dist));
    app.get('/host', (_req, res) => res.sendFile(resolve(dist, 'host.html')));
  } else {
    app.get('/', (_req, res) => {
      res.type('text').send('Server radi. Frontend još nije buildovan (client/dist ne postoji).');
    });
  }

  const httpServer = createServer(app);
  const io: GameIO = new Server(httpServer, {
    // Telefoni često kratko gube vezu (zaključan ekran, prelazak između Wi-Fi i 4G).
    pingInterval: 5_000,
    pingTimeout: 5_000,
    // Frontend u razvoju (npr. Vite na localhost:5173 ili telefon na istoj Wi-Fi mreži)
    // sme da se poveže direktno na ovaj server. U produkciji je frontend na istoj adresi pa CORS nije potreban.
    cors: { origin: DEV_ORIGINS },
  });

  // ───────────────────────── Lobiji i rang-lista ─────────────────────────

  const lobbies = new Map<string, Lobby>();
  const leaderboard = new Leaderboard();

  const findLobby = (code: unknown) => (typeof code === 'string' ? lobbies.get(code.trim().toUpperCase()) : undefined);
  const stateOf = (lobby: Lobby): LobbyState => ({ ...lobby.game.getPublicState(), code: lobby.code });
  const summaries = (): LobbySummary[] =>
    [...lobbies.values()].map(({ code, game }) => {
      const s = game.getPublicState();
      return { code, phase: s.phase, players: s.players.length, winner: s.winner?.name ?? null };
    });
  const topPlayers = () => leaderboard.top(GAME_RULES.LEADERBOARD_SIZE);

  function newCode(): string {
    for (;;) {
      const code = Array.from({ length: GAME_RULES.LOBBY_CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
      if (!lobbies.has(code)) return code;
    }
  }

  function createLobby(): Lobby {
    const code = newCode();
    const room = lobbyRoom(code);
    const game: Game = new Game({
      ...opts.gameOptions,
      questions: opts.questions,
      listener: {
        stateChanged: () => {
          io.to(room).emit('game:state', { ...game.getPublicState(), code });
          io.to('host').emit('host:lobbies', summaries());
        },
        question: (playerId, q) => io.to(playerRoom(playerId)).emit('player:question', q),
        missed: (playerId, reason, wrongStreak) => io.to(playerRoom(playerId)).emit('player:missed', { reason, wrongStreak }),
        eliminated: (playerId, round, reason) => io.to(room).emit('game:eliminated', { playerId, round, reason }),
        thrown: (fromId, toId, auto) => io.to(room).emit('game:thrown', { fromId, toId, auto }),
        removed: (playerId) => {
          io.to(playerRoom(playerId)).emit('player:removed');
          io.in(playerRoom(playerId)).socketsLeave([room, playerRoom(playerId)]);
          for (const s of io.sockets.sockets.values()) {
            if (s.data.playerId === playerId) Object.assign(s.data, { playerId: null, code: null });
          }
        },
        finished: (results) => {
          leaderboard.record(results);
          io.emit('leaderboard', topPlayers());
        },
      },
    });
    const lobby = { code, game };
    lobbies.set(code, lobby);
    io.to('host').emit('host:lobbies', summaries());
    return lobby;
  }

  function closeLobby(lobby: Lobby): void {
    lobby.game.reset(); // obaveštava igrače i gasi tajmere
    lobbies.delete(lobby.code);
    io.in(lobbyRoom(lobby.code)).socketsLeave(lobbyRoom(lobby.code));
    io.to('host').emit('host:lobbies', summaries());
  }

  // ───────────────────────── Autentikacija ─────────────────────────

  io.use((socket, next) => {
    const auth = (socket.handshake.auth ?? {}) as Partial<HandshakeAuth>;
    if (auth.role === 'host') {
      if (!opts.hostKey || auth.hostKey !== opts.hostKey) return next(new Error('UNAUTHORIZED'));
      socket.data = { role: 'host', playerId: null, code: null };
      return next();
    }
    socket.data = { role: 'player', playerId: null, code: null };
    const token = auth.role === 'player' ? auth.token : undefined;
    for (const { code, game } of lobbies.values()) {
      const playerId = game.playerIdForToken(token);
      if (playerId) Object.assign(socket.data, { playerId, code });
    }
    next();
  });

  // ───────────────────────── Događaji ─────────────────────────

  function registerHost(socket: GameSocket): void {
    socket.join('host');

    socket.on(
      'host:create',
      safe('host:create', (ack) => {
        if (lobbies.size >= GAME_RULES.MAX_LOBBIES) return ack({ ok: false, error: 'LOBBY_LIMIT' });
        ack({ ok: true, code: createLobby().code });
      }),
    );
    socket.on(
      'host:watch',
      safe('host:watch', ({ code }, ack) => {
        const lobby = findLobby(code);
        if (!lobby) return ack({ ok: false, error: 'LOBBY_NOT_FOUND' });
        for (const c of lobbies.keys()) socket.leave(lobbyRoom(c));
        socket.join(lobbyRoom(lobby.code));
        ack({ ok: true });
        socket.emit('game:state', stateOf(lobby));
      }),
    );
    socket.on(
      'host:close',
      safe('host:close', ({ code }, ack) => {
        const lobby = findLobby(code);
        if (!lobby) return ack({ ok: false, error: 'LOBBY_NOT_FOUND' });
        closeLobby(lobby);
        ack({ ok: true });
      }),
    );
    socket.on(
      'host:start',
      safe('host:start', ({ code }, ack) => ack(findLobby(code)?.game.start() ?? { ok: false, error: 'LOBBY_NOT_FOUND' })),
    );
    socket.on(
      'host:reset',
      safe('host:reset', ({ code }, ack) => {
        const lobby = findLobby(code);
        if (!lobby) return ack({ ok: false, error: 'LOBBY_NOT_FOUND' });
        lobby.game.reset();
        ack({ ok: true });
      }),
    );
    socket.on(
      'host:kick',
      safe('host:kick', ({ code, playerId }, ack) =>
        ack(findLobby(code)?.game.kick(playerId) ?? { ok: false, error: 'LOBBY_NOT_FOUND' }),
      ),
    );

    socket.emit('host:lobbies', summaries());
  }

  function registerPlayer(socket: GameSocket): void {
    /** Igra i id igrača za ovaj telefon, ili null ako nije ni u jednom lobiju. */
    const session = () => {
      const { code, playerId } = socket.data;
      const lobby = findLobby(code);
      return lobby && playerId ? { lobby, game: lobby.game, id: playerId } : null;
    };
    const enter = (lobby: Lobby, playerId: string) => {
      Object.assign(socket.data, { playerId, code: lobby.code });
      socket.join([playerRoom(playerId), lobbyRoom(lobby.code)]);
    };

    // Povratak posle prekida veze (važeći token iz handshake-a).
    const back = session();
    if (back) {
      enter(back.lobby, back.id);
      // Ako je igrač bio odsutan, setConnected sam ponovo šalje pitanje (celoj sobi igrača).
      // Ako je već bio povezan (drugi tab), pošalji pitanje samo ovom socketu.
      if (!back.game.setConnected(back.id, true)) {
        const q = back.game.getQuestionFor(back.id);
        if (q) socket.emit('player:question', q);
      }
      socket.emit('game:state', stateOf(back.lobby));
    } else if ((socket.handshake.auth as { token?: unknown } | undefined)?.token) {
      socket.emit('player:removed'); // stari token: lobi je zatvoren ili je server restartovan
    }

    socket.on(
      'player:join',
      safe('player:join', ({ code, name }, ack) => {
        if (socket.data.playerId) return ack({ ok: false, error: 'GAME_IN_PROGRESS' });
        const lobby = findLobby(code);
        if (!lobby) return ack({ ok: false, error: 'LOBBY_NOT_FOUND' });
        const res = lobby.game.join(name);
        if (res.ok) {
          enter(lobby, res.playerId);
          socket.emit('game:state', stateOf(lobby));
        }
        ack(res);
      }),
    );
    socket.on(
      'player:leave',
      safe('player:leave', (ack) => {
        const s = session();
        ack(s ? s.game.leave(s.id) : { ok: false, error: 'UNAUTHORIZED' });
      }),
    );
    socket.on(
      'player:answer',
      safe('player:answer', ({ questionId, choice }, ack) => {
        const s = session();
        ack(s ? s.game.answer(s.id, questionId, choice) : { ok: false, error: 'UNAUTHORIZED' });
      }),
    );
    socket.on(
      'player:throw',
      safe('player:throw', ({ targetId }, ack) => {
        const s = session();
        ack(s ? s.game.throwTo(s.id, targetId) : { ok: false, error: 'UNAUTHORIZED' });
      }),
    );
    socket.on('disconnect', () => {
      const s = session();
      if (!s) return;
      // Isti igrač može imati više tabova — označi ga kao odsutnog tek kad nema nijedan socket.
      const stillConnected = (io.sockets.adapter.rooms.get(playerRoom(s.id))?.size ?? 0) > 0;
      if (!stillConnected) s.game.setConnected(s.id, false);
    });
  }

  io.on('connection', (socket: GameSocket) => {
    if (socket.data.role === 'host') registerHost(socket);
    else registerPlayer(socket);
    socket.emit('leaderboard', topPlayers());
  });

  const dispose = () => lobbies.forEach(({ game }) => game.dispose());
  return { httpServer, io, lobbies, createLobby, dispose };
}
