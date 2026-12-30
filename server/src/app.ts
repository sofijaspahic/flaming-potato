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
import { Leaderboard, type LeaderboardStore } from './leaderboard.js';
import type { Question } from './questions.js';

/**
 * Assembles the whole server (HTTP + Socket.IO + games) but does NOT start it; index.ts does that.
 * Kept separate so tests can run a real server on a random port.
 */

interface SocketData {
  role: 'host' | 'player';
  playerId: string | null;
  /** Code of the lobby the player is in (always null for the laptop). */
  code: string | null;
}

/** One lobby = one independent game with its own code. */
export interface Lobby {
  code: string;
  game: Game;
}
type GameSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
export type GameIO = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

export interface AppOptions {
  hostKey: string;
  questions: Question[];
  /** Folder with the built client; if it does not exist, '/' says that the client has not been built. */
  clientDist?: string;
  /** Permanent storage for the leaderboard; without it, a restart clears the list. */
  leaderboardStore?: LeaderboardStore;
  /** Passed on to every game (e.g. a shorter lobby timer in tests). */
  gameOptions?: Pick<GameOptions, 'clock' | 'random' | 'lobbyDisconnectMs' | 'timings'>;
}

export interface GameServer {
  httpServer: HttpServer;
  io: GameIO;
  lobbies: ReadonlyMap<string, Lobby>;
  createLobby(): Lobby;
  /** Stops the timers of all games (for tests). */
  dispose(): void;
}

/** No vowels (so a code never spells a word) and no characters that are easy to mix up (0/O, 1/I/L). */
const CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXYZ23456789';

/** Origins the client may connect from during development: localhost and the local network (any port). */
export const DEV_ORIGINS = [
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/,
  /^http:\/\/192\.168\.\d{1,3}\.\d{1,3}(:\d+)?$/,
  /^http:\/\/10\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?$/,
];

/**
 * Socket rooms: 'host' = laptop(s), 'lobby:<code>' = players of a lobby and the laptop watching it,
 * 'player:<id>' = phone(s) of one player.
 */
const lobbyRoom = (code: string) => `lobby:${code}`;
const playerRoom = (id: string) => `player:${id}`;

/**
 * Wrapper for handlers: a bad payload or a bug in the logic must not crash the server in the middle of a game.
 * If the client did not send an ack function, the reply is silently skipped.
 */
function safe<A extends unknown[]>(name: string, fn: (...args: A) => void) {
  return (...args: A) => {
    try {
      fn(...args);
    } catch (err) {
      console.error(`Error in handler '${name}':`, err);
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
      res.type('text').send('The server is running. The client has not been built yet (client/dist does not exist).');
    });
  }

  const httpServer = createServer(app);
  const io: GameIO = new Server(httpServer, {
    // Phones often lose the connection briefly (locked screen, switching between Wi-Fi and mobile data).
    pingInterval: 5_000,
    pingTimeout: 5_000,
    // During development the client (e.g. Vite on localhost:5173, or a phone on the same Wi-Fi)
    // may connect directly to this server. In production it is served from the same address, so CORS is not needed.
    cors: { origin: DEV_ORIGINS },
  });

  // ───────────────────────── Lobbies and leaderboard ─────────────────────────

  const lobbies = new Map<string, Lobby>();
  const leaderboard = new Leaderboard({
    store: opts.leaderboardStore,
    onChange: () => io.emit('leaderboard', topPlayers()),
  });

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
        finished: (results) => leaderboard.record(results),
      },
    });
    const lobby = { code, game };
    lobbies.set(code, lobby);
    io.to('host').emit('host:lobbies', summaries());
    return lobby;
  }

  function closeLobby(lobby: Lobby): void {
    lobby.game.reset(); // notifies the players and stops the timers
    lobbies.delete(lobby.code);
    io.in(lobbyRoom(lobby.code)).socketsLeave(lobbyRoom(lobby.code));
    io.to('host').emit('host:lobbies', summaries());
  }

  // ───────────────────────── Authentication ─────────────────────────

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

  // ───────────────────────── Events ─────────────────────────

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

    socket.on(
      'host:clear-leaderboard',
      safe('host:clear-leaderboard', (ack) => {
        leaderboard.clear();
        ack({ ok: true });
      }),
    );

    socket.emit('host:lobbies', summaries());
  }

  function registerPlayer(socket: GameSocket): void {
    /** The game and player id for this phone, or null if it is not in any lobby. */
    const session = () => {
      const { code, playerId } = socket.data;
      const lobby = findLobby(code);
      return lobby && playerId ? { lobby, game: lobby.game, id: playerId } : null;
    };
    const enter = (lobby: Lobby, playerId: string) => {
      Object.assign(socket.data, { playerId, code: lobby.code });
      socket.join([playerRoom(playerId), lobbyRoom(lobby.code)]);
    };

    // Coming back after a lost connection (valid token from the handshake).
    const back = session();
    if (back) {
      enter(back.lobby, back.id);
      // If the player was away, setConnected sends the question again (to all of the player's sockets).
      // If they were already connected (another tab), send the question to this socket only.
      if (!back.game.setConnected(back.id, true)) {
        const q = back.game.getQuestionFor(back.id);
        if (q) socket.emit('player:question', q);
      }
      socket.emit('game:state', stateOf(back.lobby));
    } else if ((socket.handshake.auth as { token?: unknown } | undefined)?.token) {
      socket.emit('player:removed'); // old token: the lobby was closed or the server restarted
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
      // A player can have several tabs open; mark them as away only when no socket is left.
      const stillConnected = (io.sockets.adapter.rooms.get(playerRoom(s.id))?.size ?? 0) > 0;
      if (!stillConnected) s.game.setConnected(s.id, false);
    });
  }

  io.on('connection', (socket: GameSocket) => {
    if (socket.data.role === 'host') registerHost(socket);
    else registerPlayer(socket);
    socket.emit('leaderboard', topPlayers());
  });

  const dispose = () => {
    lobbies.forEach(({ game }) => game.dispose());
    leaderboard.close();
  };
  return { httpServer, io, lobbies, createLobby, dispose };
}
