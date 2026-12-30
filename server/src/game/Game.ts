import { randomBytes, randomUUID } from 'node:crypto';
import {
  GAME_RULES,
  type EliminationReason,
  type ErrorCode,
  type GamePhase,
  type GameResult,
  type HeatLevel,
  type HolderStep,
  type PublicGameState,
  type QuestionDTO,
  type Winner,
} from '../../../shared/events.js';
import { toDTO, type Question } from '../questions.js';

/**
 * Pure game logic: knows nothing about socket.io.
 * Time and randomness are injected (Clock / random) so that tests are deterministic.
 *
 * Rules (see GAME_RULES):
 *  - hidden fuse FUSE_MIN_MS–FUSE_MAX_MS; clients only see heat 0–3 and cracking
 *  - the holder has ANSWER_MS to answer; a timeout is a wrong answer; MAX_WRONG in a row → out ('wrong')
 *  - after a correct answer they have THROW_MS to throw; on timeout the server throws to a random valid target
 *  - when the fuse burns out, whoever holds the potato is out ('boom')
 */

export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: ErrorCode };

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

/** What the transport layer (socket.io) should send when something happens. */
export interface GameListener {
  stateChanged(): void;
  question(playerId: string, question: QuestionDTO): void;
  missed(playerId: string, reason: 'wrong' | 'timeout', wrongStreak: number): void;
  eliminated(playerId: string, round: number, reason: EliminationReason): void;
  thrown(fromId: string, toId: string, auto: boolean): void;
  removed(playerId: string): void;
  /** The game has finished; interrupted games are not reported. */
  finished(results: GameResult[]): void;
}

interface Player {
  id: string;
  /** Secret token for coming back after a lost connection; only that phone knows it. */
  token: string;
  name: string;
  alive: boolean;
  connected: boolean;
  score: number;
}

/** How long a player may be disconnected in the lobby before losing their place. */
export const LOBBY_DISCONNECT_MS = 20_000;

/** Durations from GAME_RULES that tests may change (e.g. to test only the fuse, without deadlines). */
type TimingKey =
  | 'FUSE_MIN_MS'
  | 'FUSE_MAX_MS'
  | 'CRACK_MS'
  | 'ANSWER_MS'
  | 'THROW_MS'
  | 'PASS_AFTER_ELIMINATION_MS'
  | 'BETWEEN_ROUNDS_MS';
export type Timings = Record<TimingKey, number>;

export interface GameOptions {
  questions: Question[];
  listener: GameListener;
  clock?: Clock;
  random?: () => number;
  /** For tests; defaults to LOBBY_DISCONNECT_MS. */
  lobbyDisconnectMs?: number;
  /** For tests; the real game always uses the values from GAME_RULES. */
  timings?: Partial<Timings>;
}

export class Game {
  private readonly questions: Question[];
  private readonly listener: GameListener;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly lobbyDisconnectMs: number;
  /** Durations (GAME_RULES unless a test changes them). */
  private readonly t: Timings;

  private phase: GamePhase = 'lobby';
  private players: Player[] = [];
  private round = 0;
  private holderId: string | null = null;
  private holderStep: HolderStep | null = null;
  private previousHolderId: string | null = null;
  private winner: Winner | null = null;

  private heat: HeatLevel = 0;
  private cracking = false;
  /** Deadline of the holder's current step (answer or throw). */
  private stepEndsAt: number | null = null;
  private stepMs: number | null = null;
  /** The holder's wrong answers with this potato; reset by a correct answer and whenever the potato is received. */
  private wrongStreak = 0;

  /** Current question of the player holding the potato (including the correct answer). */
  private currentQuestion: Question | null = null;
  /** Ids of questions already asked in this game; they are not repeated. */
  private usedQuestionIds = new Set<string>();
  /** The last question asked (so it is not repeated right away even when the pool runs out). */
  private lastQuestionId: string | null = null;
  /** Round timers: fuse, heat stages, cracking, passing on after a player is out, pause between rounds. */
  private roundTimers = new Set<unknown>();
  /** Timer for the holder's current step. */
  private stepTimer: unknown = null;
  /** Timers for removing players who are disconnected in the lobby (playerId → handle). */
  private lobbyTimers = new Map<string, unknown>();

  constructor(opts: GameOptions) {
    this.questions = opts.questions;
    this.listener = opts.listener;
    this.clock = opts.clock ?? realClock;
    this.random = opts.random ?? Math.random;
    this.lobbyDisconnectMs = opts.lobbyDisconnectMs ?? LOBBY_DISCONNECT_MS;
    const { FUSE_MIN_MS, FUSE_MAX_MS, CRACK_MS, ANSWER_MS, THROW_MS, PASS_AFTER_ELIMINATION_MS, BETWEEN_ROUNDS_MS } = GAME_RULES;
    this.t = {
      FUSE_MIN_MS,
      FUSE_MAX_MS,
      CRACK_MS,
      ANSWER_MS,
      THROW_MS,
      PASS_AFTER_ELIMINATION_MS,
      BETWEEN_ROUNDS_MS,
      ...opts.timings,
    };
  }

  // ───────────────────────── Lobby and connections ─────────────────────────

  join(rawName: string): Result<{ playerId: string; token: string }> {
    if (this.phase !== 'lobby') return { ok: false, error: 'GAME_IN_PROGRESS' };
    if (this.players.length >= GAME_RULES.MAX_PLAYERS) return { ok: false, error: 'GAME_FULL' };

    const name = typeof rawName === 'string' ? rawName.trim().replace(/\s+/g, ' ') : '';
    if (!name || name.length > GAME_RULES.MAX_NAME_LENGTH) return { ok: false, error: 'INVALID_NAME' };
    if (this.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) return { ok: false, error: 'NAME_TAKEN' };

    const player: Player = { id: randomUUID(), token: randomBytes(16).toString('hex'), name, alive: true, connected: true, score: 0 };
    this.players.push(player);
    this.listener.stateChanged();
    return { ok: true, playerId: player.id, token: player.token };
  }

  /** Returns the player id for a valid token (coming back after a lost connection), otherwise null. */
  playerIdForToken(token: string | undefined): string | null {
    if (!token) return null;
    return this.players.find((p) => p.token === token)?.id ?? null;
  }

  /** Returns true if the state changed (the holder has then already been sent their question again, if any). */
  setConnected(playerId: string, connected: boolean): boolean {
    const p = this.findPlayer(playerId);
    if (!p || p.connected === connected) return false;
    p.connected = connected;

    if (this.phase === 'lobby') {
      // In the lobby: whoever leaves and does not return within lobbyDisconnectMs loses their place (there are only 4).
      if (connected) this.cancelLobbyTimer(playerId);
      else this.lobbyTimers.set(playerId, this.clock.setTimeout(() => this.dropFromLobby(playerId), this.lobbyDisconnectMs));
    }

    this.listener.stateChanged();
    // If the holder came back while answering, send the question again (the deadline is not extended).
    if (connected && playerId === this.holderId && this.holderStep === 'answering' && this.currentQuestion) {
      this.listener.question(playerId, toDTO(this.currentQuestion));
    }
    return true;
  }

  kick(playerId: string): Result {
    if (this.phase !== 'lobby') return { ok: false, error: 'GAME_IN_PROGRESS' };
    if (!this.findPlayer(playerId)) return { ok: false, error: 'INVALID_TARGET' };
    this.removePlayers([playerId]);
    return { ok: true };
  }

  /** The player leaves on their own: before the start or after the end of a game, but not during it. */
  leave(playerId: string): Result {
    if (this.phase !== 'lobby' && this.phase !== 'finished') return { ok: false, error: 'GAME_IN_PROGRESS' };
    if (!this.findPlayer(playerId)) return { ok: false, error: 'UNAUTHORIZED' };
    this.removePlayers([playerId]);
    return { ok: true };
  }

  private dropFromLobby(playerId: string): void {
    this.lobbyTimers.delete(playerId);
    const p = this.findPlayer(playerId);
    if (this.phase === 'lobby' && p && !p.connected) this.removePlayers([playerId]);
  }

  /** Removes players from the lobby, notifies them (player:removed) and sends the new state. */
  private removePlayers(ids: string[]): void {
    if (ids.length === 0) return;
    ids.forEach((id) => this.cancelLobbyTimer(id));
    this.players = this.players.filter((p) => !ids.includes(p.id));
    ids.forEach((id) => this.listener.removed(id));
    this.listener.stateChanged();
  }

  private cancelLobbyTimer(playerId: string): void {
    const t = this.lobbyTimers.get(playerId);
    if (t !== undefined) this.clock.clearTimeout(t);
    this.lobbyTimers.delete(playerId);
  }

  private clearLobbyTimers(): void {
    for (const id of [...this.lobbyTimers.keys()]) this.cancelLobbyTimer(id);
  }

  /** New game: removes all players and returns to the lobby. */
  reset(): void {
    this.clearRoundTimers();
    this.clearStep();
    this.clearLobbyTimers();
    const removed = this.players.map((p) => p.id);
    this.phase = 'lobby';
    this.players = [];
    this.round = 0;
    this.holderId = null;
    this.holderStep = null;
    this.previousHolderId = null;
    this.winner = null;
    this.heat = 0;
    this.cracking = false;
    this.wrongStreak = 0;
    this.currentQuestion = null;
    this.usedQuestionIds.clear();
    removed.forEach((id) => this.listener.removed(id));
    this.listener.stateChanged();
  }

  // ───────────────────────── Game flow ─────────────────────────

  start(): Result {
    if (this.phase !== 'lobby') return { ok: false, error: 'GAME_IN_PROGRESS' };
    // Players who are disconnected at the start do not enter the game (they would surely be out in round one).
    this.removePlayers(this.players.filter((p) => !p.connected).map((p) => p.id));
    if (this.players.length < GAME_RULES.MIN_PLAYERS) return { ok: false, error: 'NOT_ENOUGH_PLAYERS' };
    this.clearLobbyTimers();
    this.round = 0;
    this.usedQuestionIds.clear();
    this.startRound();
    return { ok: true };
  }

  answer(playerId: string, questionId: string, choice: number): Result<{ correct: boolean }> {
    if (this.phase !== 'playing' || playerId !== this.holderId) return { ok: false, error: 'NOT_YOUR_TURN' };
    if (this.holderStep !== 'answering' || !this.currentQuestion) return { ok: false, error: 'WRONG_STEP' };
    // A double click or a late answer to the previous question: ignore it, do not punish it.
    if (questionId !== this.currentQuestion.id) return { ok: false, error: 'STALE_QUESTION' };

    const correct = choice === this.currentQuestion.answer;
    if (correct) {
      this.addScore(playerId, GAME_RULES.POINTS_CORRECT);
      this.wrongStreak = 0;
      this.holderStep = 'throwing';
      this.currentQuestion = null;
      this.startStep(this.t.THROW_MS, () => this.autoThrow());
      this.listener.stateChanged();
    } else {
      this.miss('wrong');
    }
    return { ok: true, correct };
  }

  throwTo(playerId: string, targetId: string): Result {
    if (this.phase !== 'playing' || playerId !== this.holderId) return { ok: false, error: 'NOT_YOUR_TURN' };
    if (this.holderStep !== 'throwing') return { ok: false, error: 'WRONG_STEP' };
    if (!this.validTargets().includes(targetId)) return { ok: false, error: 'INVALID_TARGET' };
    this.doThrow(playerId, targetId, false);
    return { ok: true };
  }

  /**
   * Who the holder may throw to: any other living player who is connected (throwing back is allowed).
   * The holder must never be left without a target (that would be a certain explosion through no fault of theirs):
   * if nobody else is connected, any living player is allowed.
   */
  validTargets(): string[] {
    const others = this.alivePlayers().filter((p) => p.id !== this.holderId);
    const connected = others.filter((p) => p.connected);
    return (connected.length > 0 ? connected : others).map((p) => p.id);
  }

  private startRound(): void {
    const alive = this.alivePlayers();
    this.round += 1;
    this.phase = 'playing';
    this.heat = 0;
    this.cracking = false;
    const holder = this.pick(alive);

    // Hidden fuse: its duration and the heat thresholds are random and never sent to clients.
    const fuse = Math.round(this.t.FUSE_MIN_MS + this.random() * (this.t.FUSE_MAX_MS - this.t.FUSE_MIN_MS));
    GAME_RULES.HEAT_AT.forEach((share, i) => {
      const at = share + (this.random() * 2 - 1) * GAME_RULES.HEAT_JITTER;
      this.addRoundTimer(() => this.setHeat((i + 1) as HeatLevel), Math.round(fuse * at));
    });
    this.addRoundTimer(() => {
      this.cracking = true;
      this.heat = 3;
      this.listener.stateChanged();
    }, fuse - this.t.CRACK_MS);
    this.addRoundTimer(() => this.explode(), fuse);

    this.previousHolderId = null;
    this.giveTo(holder.id);
    this.listener.stateChanged();
  }

  private setHeat(level: HeatLevel): void {
    if (this.phase !== 'playing' || level <= this.heat) return;
    this.heat = level;
    this.listener.stateChanged();
  }

  /** A player receives the potato: the miss counter starts from zero and they get a question with a deadline. */
  private giveTo(playerId: string): void {
    this.holderId = playerId;
    this.wrongStreak = 0;
    this.giveQuestion(playerId);
  }

  /** Gives the holder a new question (with an ANSWER_MS deadline) and sends it. */
  private giveQuestion(playerId: string): void {
    this.holderStep = 'answering';
    this.currentQuestion = this.nextQuestion();
    this.startStep(this.t.ANSWER_MS, () => this.onAnswerTimeout());
    this.listener.question(playerId, toDTO(this.currentQuestion));
  }

  private onAnswerTimeout(): void {
    if (this.phase === 'playing' && this.holderId && this.holderStep === 'answering') this.miss('timeout');
  }

  /** Wrong answer or timeout: a new question, or out after MAX_WRONG in a row. */
  private miss(reason: 'wrong' | 'timeout'): void {
    const id = this.holderId;
    if (!id) return;
    this.wrongStreak += 1;
    this.listener.missed(id, reason, this.wrongStreak);
    if (this.wrongStreak >= GAME_RULES.MAX_WRONG) {
      this.eliminateForWrong(id);
      return;
    }
    this.giveQuestion(id);
    this.listener.stateChanged();
  }

  /** The holder did not throw within THROW_MS: the server throws to a random valid target. */
  private autoThrow(): void {
    if (this.phase !== 'playing' || !this.holderId || this.holderStep !== 'throwing') return;
    const targets = this.validTargets();
    if (targets.length === 0) return;
    this.doThrow(this.holderId, this.pick(targets), true);
  }

  private doThrow(fromId: string, toId: string, auto: boolean): void {
    this.previousHolderId = fromId;
    this.listener.thrown(fromId, toId, auto);
    this.giveTo(toId);
    this.listener.stateChanged();
  }

  /** MAX_WRONG misses in a row: the player is out, the fuse keeps burning, and after a pause the potato goes to a random living player. */
  private eliminateForWrong(playerId: string): void {
    const p = this.findPlayer(playerId);
    if (p) p.alive = false;
    this.clearStep();
    this.holderId = null;
    this.holderStep = null;
    this.previousHolderId = null;
    this.currentQuestion = null;
    this.wrongStreak = 0;
    this.listener.eliminated(playerId, this.round, 'wrong');

    if (this.alivePlayers().length <= 1) {
      this.finish();
    } else {
      this.addRoundTimer(() => this.passAfterElimination(), this.t.PASS_AFTER_ELIMINATION_MS);
    }
    this.listener.stateChanged();
  }

  private passAfterElimination(): void {
    if (this.phase !== 'playing' || this.holderId) return;
    this.previousHolderId = null;
    this.giveTo(this.pick(this.alivePlayers()).id);
    this.listener.stateChanged();
  }

  private explode(): void {
    // Rare: the fuse burned out while the potato was "in the air" after someone was out for wrong answers.
    // The next holder gets at least ANSWER_MS before the explosion.
    if (!this.holderId) {
      this.addRoundTimer(() => this.explode(), this.t.PASS_AFTER_ELIMINATION_MS + this.t.ANSWER_MS);
      return;
    }
    const loserId = this.holderId;
    const loser = this.findPlayer(loserId);
    if (loser) loser.alive = false;

    this.clearRoundTimers();
    this.clearStep();
    this.holderId = null;
    this.holderStep = null;
    this.previousHolderId = null;
    this.currentQuestion = null;
    this.wrongStreak = 0;
    this.heat = 0;
    this.cracking = false;
    this.listener.eliminated(loserId, this.round, 'boom');

    if (this.alivePlayers().length <= 1) {
      this.finish();
    } else {
      this.phase = 'exploded';
      this.addRoundTimer(() => this.startRound(), this.t.BETWEEN_ROUNDS_MS);
    }
    this.listener.stateChanged();
  }

  private finish(): void {
    this.clearRoundTimers();
    this.clearStep();
    this.phase = 'finished';
    this.holderId = null;
    this.holderStep = null;
    this.heat = 0;
    this.cracking = false;
    const w = this.alivePlayers()[0];
    if (w) this.addScore(w.id, GAME_RULES.POINTS_WIN);
    this.winner = w ? { playerId: w.id, name: w.name, winCode: this.makeWinCode() } : null;
    this.listener.finished(this.players.map((p) => ({ name: p.name, score: p.score, won: p.id === w?.id })));
  }

  /** A random question not yet asked in this game; when they run out, start over. */
  private nextQuestion(): Question {
    let pool = this.questions.filter((q) => !this.usedQuestionIds.has(q.id));
    if (pool.length === 0) {
      this.usedQuestionIds.clear();
      // Do not ask the same question twice in a row, not even after starting over.
      pool = this.questions.filter((q) => q.id !== this.lastQuestionId);
      if (pool.length === 0) pool = this.questions;
    }
    const q = this.pick(pool);
    this.usedQuestionIds.add(q.id);
    this.lastQuestionId = q.id;
    return q;
  }

  // ───────────────────────── State ─────────────────────────

  getPublicState(): PublicGameState {
    return {
      phase: this.phase,
      players: this.players.map(({ id, name, alive, connected, score }) => ({ id, name, alive, connected, score })),
      round: this.round,
      holderId: this.holderId,
      holderStep: this.holderStep,
      previousHolderId: this.previousHolderId,
      validTargets: this.phase === 'playing' && this.holderStep === 'throwing' ? this.validTargets() : [],
      heat: this.heat,
      cracking: this.cracking,
      stepEndsAt: this.stepEndsAt,
      stepMs: this.stepMs,
      wrongStreak: this.wrongStreak,
      serverNow: this.clock.now(),
      winner: this.winner,
    };
  }

  /** The question the holder currently sees (to send it again after a reconnect). */
  getQuestionFor(playerId: string): QuestionDTO | null {
    if (playerId !== this.holderId || this.holderStep !== 'answering' || !this.currentQuestion) return null;
    return toDTO(this.currentQuestion);
  }

  dispose(): void {
    this.clearRoundTimers();
    this.clearStep();
    this.clearLobbyTimers();
  }

  // ───────────────────────── Helpers ─────────────────────────

  private findPlayer(id: string): Player | undefined {
    return this.players.find((p) => p.id === id);
  }

  private addScore(id: string, points: number): void {
    const p = this.findPlayer(id);
    if (p) p.score += points;
  }

  private alivePlayers(): Player[] {
    return this.players.filter((p) => p.alive);
  }

  private pick<T>(items: readonly T[]): T {
    const item = items[Math.floor(this.random() * items.length)];
    if (item === undefined) throw new Error('pick() from an empty array');
    return item;
  }

  /** 4 characters without those that are easy to mix up (0/O, 1/I/L). */
  private makeWinCode(): string {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    return Array.from({ length: 4 }, () => this.pick([...alphabet])).join('');
  }

  private addRoundTimer(fn: () => void, ms: number): void {
    const handle: unknown = this.clock.setTimeout(() => {
      this.roundTimers.delete(handle);
      fn();
    }, ms);
    this.roundTimers.add(handle);
  }

  private clearRoundTimers(): void {
    for (const h of this.roundTimers) this.clock.clearTimeout(h);
    this.roundTimers.clear();
  }

  /** Starts the deadline for the holder's current step (cancelling the previous one). */
  private startStep(ms: number, onExpire: () => void): void {
    this.clearStepTimer();
    this.stepMs = ms;
    this.stepEndsAt = this.clock.now() + ms;
    this.stepTimer = this.clock.setTimeout(() => {
      this.stepTimer = null;
      onExpire();
    }, ms);
  }

  private clearStepTimer(): void {
    if (this.stepTimer !== null) this.clock.clearTimeout(this.stepTimer);
    this.stepTimer = null;
  }

  private clearStep(): void {
    this.clearStepTimer();
    this.stepEndsAt = null;
    this.stepMs = null;
  }
}
