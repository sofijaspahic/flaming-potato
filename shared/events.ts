/**
 * CONTRACT between the server and the clients (laptop + phone).
 *
 * This file is the single source of truth for socket events and types.
 * The server, both screens and the bots depend on it, so change them together. See CLAUDE.md.
 * The client imports it directly: import type { ... } from '../shared/events'
 */

// ───────────────────────── Game rules ─────────────────────────

export const GAME_RULES = {
  MIN_PLAYERS: 2,
  MAX_PLAYERS: 4,
  /**
   * Hidden fuse: each round lasts a random time between MIN and MAX.
   * The duration is NEVER sent to clients. Phones only see `heat` (how hot the potato is).
   */
  FUSE_MIN_MS: 25_000,
  FUSE_MAX_MS: 35_000,
  /** Approximate share of the fuse at which heat becomes 1, 2, 3 (each ± HEAT_JITTER, so the stages do not reveal the time). */
  HEAT_AT: [0.4, 0.7, 0.88],
  HEAT_JITTER: 0.06,
  /** How long before the explosion the potato starts to crack (`cracking`). */
  CRACK_MS: 1_000,
  /** Time to answer a question; running out counts as a wrong answer. */
  ANSWER_MS: 9_000,
  /** Wrong answers in a row (per potato) after which a player is out. */
  MAX_WRONG: 3,
  /** Time to throw after a correct answer; when it runs out, the server throws to a random valid target. */
  THROW_MS: 3_000,
  /** After a player is out for wrong answers the fuse keeps burning, and after this pause a random living player gets the potato. */
  PASS_AFTER_ELIMINATION_MS: 1_200,
  /** Pause between a round (explosion animation) and the next one. */
  BETWEEN_ROUNDS_MS: 3_000,
  MAX_NAME_LENGTH: 16,
  /** Length of the code used to enter a lobby. */
  LOBBY_CODE_LENGTH: 4,
  /** How many lobbies can exist at the same time. */
  MAX_LOBBIES: 30,
  /** Points for a correct answer. */
  POINTS_CORRECT: 10,
  /** Extra points for the winner of a game. */
  POINTS_WIN: 50,
  /** How many places the leaderboard shows. */
  LEADERBOARD_SIZE: 50,
} as const;

// ───────────────────────── Models ─────────────────────────

export type GamePhase =
  | 'lobby' //     waiting for players to join and for the host to start
  | 'playing' //   a round is running, the fuse is burning
  | 'exploded' //  the potato exploded, short pause before the next round
  | 'finished'; //  one player is left: the winner

/** What the player holding the potato is doing. */
export type HolderStep =
  | 'answering' // must answer a question correctly (ANSWER_MS)
  | 'throwing'; //  answered correctly, choosing a target (THROW_MS)

/** How hot the potato is: 0 calm · 1 warming up · 2 hot · 3 critical. */
export type HeatLevel = 0 | 1 | 2 | 3;

/** Why a player is out. */
export type EliminationReason =
  | 'boom' //  the potato exploded in their hands
  | 'wrong'; // MAX_WRONG wrong answers (or timeouts) in a row

export interface PublicPlayer {
  id: string;
  name: string;
  /** false = out of the game */
  alive: boolean;
  /** false = the phone is not connected right now (it can come back) */
  connected: boolean;
  /** Points earned in this game. */
  score: number;
}

/** A player's result at the end of a game (input for the leaderboard). */
export interface GameResult {
  name: string;
  score: number;
  won: boolean;
}

/** A leaderboard row: the sum of all finished games under that nickname. */
export interface LeaderboardEntry {
  name: string;
  points: number;
  wins: number;
  games: number;
}

/** Short overview of a lobby for the laptop (list of all lobbies). */
export interface LobbySummary {
  code: string;
  phase: GamePhase;
  players: number;
  /** The winner's name in the 'finished' phase, otherwise null. */
  winner: string | null;
}

/** Game state together with the code of the lobby it belongs to. */
export type LobbyState = PublicGameState & { code: string };

/** State of the game in one lobby. Sent to that lobby after every change. */
export interface PublicGameState {
  phase: GamePhase;
  players: PublicPlayer[];
  /** Round number, starting from 1 (0 in the lobby). */
  round: number;
  /** Who holds the potato (null outside a round and briefly after someone is out for wrong answers). */
  holderId: string | null;
  holderStep: HolderStep | null;
  /** Who the holder got the potato from (null at the start of a round). Informative only, e.g. for animation. */
  previousHolderId: string | null;
  /**
   * Who the holder MAY throw to (computed by the server; the client only displays it and greys out the rest).
   * Empty outside the 'throwing' step. Rules: alive, not the holder, connected (throwing back is allowed).
   */
  validTargets: string[];
  /** How hot the potato is (0 outside a round). Used instead of a timer: the time left is never sent. */
  heat: HeatLevel;
  /** true for the last CRACK_MS before the explosion: the potato is cracking. */
  cracking: boolean;
  /** Deadline of the holder's current step (answer or throw) as epoch ms in server time; null if there is none. */
  stepEndsAt: number | null;
  /** Total length of that step (ANSWER_MS or THROW_MS), for the thin bar on the phone. */
  stepMs: number | null;
  /** How many wrong answers the holder has given with this potato (0 … MAX_WRONG-1). */
  wrongStreak: number;
  /** Server time when this was sent; the client uses it to correct its clock (for stepEndsAt). */
  serverNow: number;
  /** Set only in the 'finished' phase. */
  winner: Winner | null;
}

export interface Winner {
  playerId: string;
  name: string;
  /** Short code (e.g. "K7Q2") shown on both the phone and the laptop, so the staff can check the winner. */
  winCode: string;
}

/** A question as the phone sees it, WITHOUT the correct answer. */
export interface QuestionDTO {
  id: string;
  ide: string;
  text: string;
  choices: string[];
}

// ───────────────────────── Connection ─────────────────────────

/**
 * Sent in the socket.io handshake:
 *   io(url, { auth: { role: 'host', hostKey } })
 *   io(url, { auth: { role: 'player', token } })   // token from localStorage, if there is one
 */
export type HandshakeAuth =
  | { role: 'host'; hostKey: string }
  | { role: 'player'; token?: string };

export type ErrorCode =
  | 'LOBBY_NOT_FOUND'
  | 'LOBBY_LIMIT'
  | 'GAME_FULL'
  | 'GAME_IN_PROGRESS'
  | 'INVALID_NAME'
  | 'NAME_TAKEN'
  | 'NOT_ENOUGH_PLAYERS'
  | 'NOT_YOUR_TURN'
  | 'WRONG_STEP'
  | 'INVALID_TARGET'
  | 'STALE_QUESTION'
  | 'UNAUTHORIZED'
  | 'SERVER_ERROR';

export type Ack<T = object> =
  | ({ ok: true } & T)
  | { ok: false; error: ErrorCode };

// ───────────────────────── Events ─────────────────────────

export interface ClientToServerEvents {
  // ── phone ──
  /** Enters a lobby by code. Not needed when the handshake token is valid: the player is put back into the game. */
  'player:join': (
    payload: { code: string; name: string },
    ack: (res: Ack<{ playerId: string; token: string }>) => void,
  ) => void;
  /** Answers the current question (choice = index in choices). */
  'player:answer': (
    payload: { questionId: string; choice: number },
    ack: (res: Ack<{ correct: boolean }>) => void,
  ) => void;
  /** Throws the potato after a correct answer. */
  'player:throw': (payload: { targetId: string }, ack: (res: Ack) => void) => void;
  /** Leaves the lobby; allowed before the start and after the end of a game. */
  'player:leave': (ack: (res: Ack) => void) => void;

  // ── laptop (role 'host' only) ──
  /** Creates a new empty lobby and returns its code. */
  'host:create': (ack: (res: Ack<{ code: string }>) => void) => void;
  /** The laptop watches one lobby at a time: from now on it receives that lobby's events. */
  'host:watch': (payload: { code: string }, ack: (res: Ack) => void) => void;
  /** Closes a lobby and removes everyone in it. */
  'host:close': (payload: { code: string }, ack: (res: Ack) => void) => void;
  /** Deletes all results from the leaderboard, including stored ones. */
  'host:clear-leaderboard': (ack: (res: Ack) => void) => void;
  'host:start': (payload: { code: string }, ack: (res: Ack) => void) => void;
  /** Empties a lobby for a new game; the code stays the same. */
  'host:reset': (payload: { code: string }, ack: (res: Ack) => void) => void;
  /** Removes a player from a lobby (e.g. an inappropriate name). */
  'host:kick': (payload: { code: string; playerId: string }, ack: (res: Ack) => void) => void;
}

export interface ServerToClientEvents {
  /** To everyone, on connection and whenever the leaderboard changes. */
  leaderboard: (entries: LeaderboardEntry[]) => void;
  /** To the laptop only: all lobbies, on connection and after every change. */
  'host:lobbies': (lobbies: LobbySummary[]) => void;
  // 'game:*' events reach only the players of that lobby and the laptop watching it.
  /** After every state change. */
  'game:state': (state: LobbyState) => void;
  /** Only to the player holding the potato: a new question (on receiving it, after a wrong answer and after a timeout). */
  'player:question': (question: QuestionDTO) => void;
  /** Only to the holder: a miss (wrong answer, or ANSWER_MS ran out). */
  'player:missed': (payload: { reason: 'wrong' | 'timeout'; wrongStreak: number }) => void;
  /** A player is out: the potato exploded in their hands ('boom') or they missed MAX_WRONG times ('wrong'). */
  'game:eliminated': (payload: { playerId: string; round: number; reason: EliminationReason }) => void;
  /** The potato was thrown (for animation). auto = the holder did not throw within THROW_MS, so the server picked a random target. */
  'game:thrown': (payload: { fromId: string; toId: string; auto: boolean }) => void;
  /** The player is no longer in the lobby (removed, lobby emptied or closed, invalid token). The phone deletes its token and shows the join screen. */
  'player:removed': () => void;
}
