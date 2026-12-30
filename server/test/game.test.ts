import { beforeEach, describe, expect, it } from 'vitest';
import { GAME_RULES, type GameResult, type QuestionDTO } from '../../shared/events.js';
import { Game, LOBBY_DISCONNECT_MS, type Clock, type GameListener, type Timings } from '../src/game/Game.js';
import type { Question } from '../src/questions.js';

// ───────────────────────── Helpers ─────────────────────────

/** Fake clock: time only moves when a test calls advance(). */
class FakeClock implements Clock {
  private t = 1_000_000;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private nextId = 1;
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  };
  clearTimeout = (h: unknown) => {
    this.timers.delete(h as number);
  };
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.t = due[1].at;
      due[1].fn();
    }
    this.t = end;
  }
  get pending() {
    return this.timers.size;
  }
}

/** No deadlines for answering and throwing, for tests that only check the fuse. */
const NO_LIMITS: Partial<Timings> = { ANSWER_MS: 1e9, THROW_MS: 1e9 };
/** With random = 0 the fuse lasts exactly FUSE_MIN_MS. */
const FUSE = GAME_RULES.FUSE_MIN_MS;

function makeQuestions(n: number): Question[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `q${i}`,
    ide: 'IDEA',
    text: `Question ${i}`,
    choices: ['a', 'b', 'c', 'd'],
    answer: i % 4,
    difficulty: 1 as const,
  }));
}

function setup(opts: { players?: number; questions?: number; random?: () => number; timings?: Partial<Timings> } = {}) {
  const clock = new FakeClock();
  const questions = makeQuestions(opts.questions ?? 20);
  const log = {
    questions: [] as { playerId: string; q: QuestionDTO }[],
    missed: [] as { playerId: string; reason: 'wrong' | 'timeout'; wrongStreak: number }[],
    /** Out because of an explosion. */
    exploded: [] as string[],
    /** Out because of MAX_WRONG misses. */
    wrongOut: [] as string[],
    thrown: [] as [string, string][],
    autoThrown: [] as [string, string][],
    removed: [] as string[],
    finished: [] as GameResult[][],
    stateChanges: 0,
  };
  const listener: GameListener = {
    stateChanged: () => log.stateChanges++,
    question: (playerId, q) => log.questions.push({ playerId, q }),
    missed: (playerId, reason, wrongStreak) => log.missed.push({ playerId, reason, wrongStreak }),
    eliminated: (id, _round, reason) => (reason === 'boom' ? log.exploded : log.wrongOut).push(id),
    thrown: (a, b, auto) => (auto ? log.autoThrown : log.thrown).push([a, b]),
    removed: (id) => log.removed.push(id),
    finished: (r) => log.finished.push(r),
  };
  const game = new Game({ questions, listener, clock, random: opts.random ?? (() => 0), timings: opts.timings });
  const ids: string[] = [];
  for (let i = 0; i < (opts.players ?? 0); i++) {
    const r = game.join(`Player${i}`);
    if (!r.ok) throw new Error(r.error);
    ids.push(r.playerId);
  }
  const answerOf = (qid: string) => questions.find((q) => q.id === qid)!.answer;
  /** The holder answers the current question correctly. */
  const answerCorrectly = () => {
    const holder = game.getPublicState().holderId!;
    const q = game.getQuestionFor(holder)!;
    return game.answer(holder, q.id, answerOf(q.id));
  };
  const answerWrong = () => {
    const holder = game.getPublicState().holderId!;
    const q = game.getQuestionFor(holder)!;
    return game.answer(holder, q.id, (answerOf(q.id) + 1) % 4);
  };
  return { game, clock, log, ids, questions, answerCorrectly, answerWrong, state: () => game.getPublicState() };
}

// ───────────────────────── Lobby ─────────────────────────

describe('lobby', () => {
  it('accepts up to 4 players, the fifth gets GAME_FULL', () => {
    const { game } = setup({ players: 4 });
    expect(game.join('Peti')).toEqual({ ok: false, error: 'GAME_FULL' });
  });

  it('rejects an empty, too long or duplicate name (ignoring case)', () => {
    const { game } = setup();
    expect(game.join('   ').ok).toBe(false);
    expect(game.join('x'.repeat(GAME_RULES.MAX_NAME_LENGTH + 1)).ok).toBe(false);
    expect(game.join('Ana').ok).toBe(true);
    expect(game.join(' ana ')).toEqual({ ok: false, error: 'NAME_TAKEN' });
  });

  it('cannot start with fewer than 2 players', () => {
    const { game } = setup({ players: 1 });
    expect(game.start()).toEqual({ ok: false, error: 'NOT_ENOUGH_PLAYERS' });
  });

  it('does not accept new players once the game has started', () => {
    const { game } = setup({ players: 2 });
    game.start();
    expect(game.join('Kasni')).toEqual({ ok: false, error: 'GAME_IN_PROGRESS' });
  });

  it('a player disconnected in the lobby loses their place after 20 s', () => {
    const { game, clock, ids, log, state } = setup({ players: 4 });
    game.setConnected(ids[1]!, false);
    clock.advance(LOBBY_DISCONNECT_MS - 1);
    expect(state().players).toHaveLength(4);
    clock.advance(1);
    expect(state().players.map((p) => p.id)).toEqual([ids[0], ids[2], ids[3]]);
    expect(log.removed).toEqual([ids[1]]);
    expect(game.join('Novi').ok).toBe(true); // the place is free again
  });

  it('a player who returns in time stays in the lobby', () => {
    const { game, clock, ids, log, state } = setup({ players: 2 });
    game.setConnected(ids[1]!, false);
    clock.advance(LOBBY_DISCONNECT_MS - 1000);
    game.setConnected(ids[1]!, true);
    clock.advance(LOBBY_DISCONNECT_MS * 2);
    expect(state().players).toHaveLength(2);
    expect(log.removed).toEqual([]);
  });

  it('start removes disconnected players before the first round', () => {
    const { game, ids, log, state } = setup({ players: 3 });
    game.setConnected(ids[2]!, false);
    expect(game.start()).toEqual({ ok: true });
    expect(log.removed).toEqual([ids[2]]);
    expect(state().players.map((p) => p.id)).toEqual([ids[0], ids[1]]);
  });

  it('start fails if fewer than 2 players remain after removing them', () => {
    const { game, ids, state } = setup({ players: 2 });
    game.setConnected(ids[1]!, false);
    expect(game.start()).toEqual({ ok: false, error: 'NOT_ENOUGH_PLAYERS' });
    expect(state().phase).toBe('lobby');
  });

  it('after the start a lost connection does NOT remove a player (the fuse decides)', () => {
    const { game, clock, ids, state } = setup({ players: 3, timings: NO_LIMITS });
    game.start();
    game.setConnected(ids[1]!, false);
    clock.advance(LOBBY_DISCONNECT_MS + 1);
    expect(state().players).toHaveLength(3);
    expect(state().players.every((p) => p.alive)).toBe(true);
  });

  it('a lobby timer does not survive the start (player leaves just before it and returns)', () => {
    const { game, clock, ids, log } = setup({ players: 3 });
    game.setConnected(ids[0]!, false);
    game.setConnected(ids[0]!, true);
    game.start();
    // round timers only: 3 heat stages + cracking + fuse, and the answer deadline
    expect(clock.pending).toBe(GAME_RULES.HEAT_AT.length + 2 + 1);
    expect(log.removed).toEqual([]);
  });

  it('a token returns the same player', () => {
    const { game } = setup();
    const r = game.join('Ana');
    if (!r.ok) throw new Error();
    expect(game.playerIdForToken(r.token)).toBe(r.playerId);
    expect(game.playerIdForToken('pogresan')).toBeNull();
  });
});

// ───────────────────────── Round ─────────────────────────

describe('round', () => {
  it('start gives the potato to a random player with a question and a deadline, without the fuse time', () => {
    const { game, clock, log, ids, state } = setup({ players: 3, random: () => 0.99 });
    expect(game.start()).toEqual({ ok: true });
    const s = state();
    expect(s.phase).toBe('playing');
    expect(s.round).toBe(1);
    expect(s.holderId).toBe(ids[2]); // random 0.99 → the last one
    expect(s.holderStep).toBe('answering');
    expect(s.stepEndsAt).toBe(clock.now() + GAME_RULES.ANSWER_MS);
    expect(s.stepMs).toBe(GAME_RULES.ANSWER_MS);
    expect(s).toMatchObject({ heat: 0, cracking: false, wrongStreak: 0 });
    expect(s).not.toHaveProperty('roundEndsAt'); // the fuse duration is never sent
    expect(log.questions).toHaveLength(1);
    expect(log.questions[0]!.playerId).toBe(ids[2]);
  });

  it('correct answer → throwing step with a 3 s deadline', () => {
    const { game, clock, answerCorrectly, state } = setup({ players: 2 });
    game.start();
    expect(answerCorrectly()).toEqual({ ok: true, correct: true });
    expect(state()).toMatchObject({ holderStep: 'throwing', stepMs: GAME_RULES.THROW_MS, stepEndsAt: clock.now() + GAME_RULES.THROW_MS });
  });

  it('wrong answer → a new (different) question right away, still answering', () => {
    const { game, log, answerWrong, state } = setup({ players: 2 });
    game.start();
    const first = log.questions[0]!.q.id;
    expect(answerWrong()).toEqual({ ok: true, correct: false });
    expect(log.questions).toHaveLength(2);
    expect(log.questions[1]!.q.id).not.toBe(first);
    expect(state()).toMatchObject({ holderStep: 'answering', wrongStreak: 1 });
    expect(log.missed).toEqual([{ playerId: log.questions[0]!.playerId, reason: 'wrong', wrongStreak: 1 }]);
  });

  it('an answer to an old question (double click) is ignored', () => {
    const { game, log, answerWrong, ids } = setup({ players: 2 });
    game.start();
    const old = log.questions[0]!.q.id;
    answerWrong();
    expect(game.answer(ids[0]!, old, 0)).toEqual({ ok: false, error: 'STALE_QUESTION' });
  });

  it('only the holder may answer and throw', () => {
    const { game, ids, log } = setup({ players: 2 }); // holder = ids[0]
    game.start();
    expect(game.answer(ids[1]!, log.questions[0]!.q.id, 0)).toEqual({ ok: false, error: 'NOT_YOUR_TURN' });
    expect(game.throwTo(ids[1]!, ids[0]!)).toEqual({ ok: false, error: 'NOT_YOUR_TURN' });
  });

  it('cannot throw before a correct answer', () => {
    const { game, ids } = setup({ players: 2 });
    game.start();
    expect(game.throwTo(ids[0]!, ids[1]!)).toEqual({ ok: false, error: 'WRONG_STEP' });
  });

  it('a throw hands over the potato and a new question to the target', () => {
    const { game, ids, log, answerCorrectly, state } = setup({ players: 3 });
    game.start();
    answerCorrectly();
    expect(game.throwTo(ids[0]!, ids[2]!)).toEqual({ ok: true });
    expect(state()).toMatchObject({ holderId: ids[2], previousHolderId: ids[0], holderStep: 'answering' });
    expect(log.thrown).toEqual([[ids[0], ids[2]]]);
    expect(log.questions.at(-1)!.playerId).toBe(ids[2]);
  });

  it('cannot throw to yourself or to an unknown player', () => {
    const { game, ids, answerCorrectly } = setup({ players: 3 });
    game.start();
    answerCorrectly();
    expect(game.throwTo(ids[0]!, ids[0]!)).toEqual({ ok: false, error: 'INVALID_TARGET' });
    expect(game.throwTo(ids[0]!, 'nema')).toEqual({ ok: false, error: 'INVALID_TARGET' });
  });

  it('may throw to any living player, including the one it came from', () => {
    const { game, ids, answerCorrectly } = setup({ players: 4 });
    game.start();
    answerCorrectly();
    game.throwTo(ids[0]!, ids[1]!);
    answerCorrectly();
    expect(game.validTargets()).toEqual([ids[0], ids[2], ids[3]]);
    expect(game.throwTo(ids[1]!, ids[0]!)).toEqual({ ok: true });
  });

  it('cannot throw to a player who is already out', () => {
    const { game, clock, ids, answerCorrectly } = setup({ players: 3, timings: NO_LIMITS });
    game.start(); // holder ids[0]
    clock.advance(FUSE + GAME_RULES.BETWEEN_ROUNDS_MS); // ids[0] is out, round 2
    answerCorrectly();
    const holder = game.getPublicState().holderId!;
    expect(game.validTargets()).not.toContain(ids[0]);
    expect(game.throwTo(holder, ids[0]!)).toEqual({ ok: false, error: 'INVALID_TARGET' });
  });

  it('cannot throw to a disconnected player', () => {
    const { game, ids, answerCorrectly, state } = setup({ players: 3 });
    game.start();
    game.setConnected(ids[1]!, false);
    answerCorrectly();
    expect(state().validTargets).toEqual([ids[2]]);
    expect(game.throwTo(ids[0]!, ids[1]!)).toEqual({ ok: false, error: 'INVALID_TARGET' });
    expect(game.throwTo(ids[0]!, ids[2]!)).toEqual({ ok: true });
  });

  it('a player who returns is a valid target again', () => {
    const { game, ids, answerCorrectly, state } = setup({ players: 3 });
    game.start();
    game.setConnected(ids[1]!, false);
    answerCorrectly();
    game.setConnected(ids[1]!, true);
    expect(state().validTargets).toEqual([ids[1], ids[2]]);
  });

  it('if nobody else is connected, any living player is allowed (the holder always has a target)', () => {
    const { game, ids, answerCorrectly } = setup({ players: 3 });
    game.start();
    game.setConnected(ids[1]!, false);
    game.setConnected(ids[2]!, false);
    answerCorrectly();
    expect(game.validTargets()).toEqual([ids[1], ids[2]]);
  });

  it('validTargets is empty while the holder is answering', () => {
    const { game, state } = setup({ players: 3 });
    game.start();
    expect(state().validTargets).toEqual([]);
  });

  it('questions are not repeated while new ones are left, nor twice in a row after that', () => {
    const { game, log, ids, answerWrong, answerCorrectly, state } = setup({ players: 2, questions: 10, random: Math.random });
    game.start();
    // one miss, then a correct answer and a throw (more misses in a row would knock the player out)
    const throwOn = () => {
      answerCorrectly();
      const h = state().holderId!;
      game.throwTo(h, ids.find((x) => x !== h)!);
    };
    for (let i = 0; i < 4; i++) {
      answerWrong();
      throwOn();
    }
    answerWrong();
    const qids = log.questions.map((x) => x.q.id);
    expect(qids).toHaveLength(10);
    expect(new Set(qids).size).toBe(10);
    throwOn(); // ran out → starts over, but not with the same question twice in a row
    expect(log.questions.at(-1)!.q.id).not.toBe(qids.at(-1));
  });

  it('the correct answer is never sent to a phone', () => {
    const { game, log } = setup({ players: 2 });
    game.start();
    expect(log.questions[0]!.q).not.toHaveProperty('answer');
  });
});

// ───────────────────────── Deadlines and misses ─────────────────────────

describe('deadlines and misses', () => {
  it('running out of time to answer (ANSWER_MS) counts as a miss → new question with a new deadline', () => {
    const { game, clock, log, ids, state } = setup({ players: 2 });
    game.start();
    clock.advance(GAME_RULES.ANSWER_MS - 1);
    expect(log.missed).toEqual([]);
    clock.advance(1);
    expect(log.missed).toEqual([{ playerId: ids[0], reason: 'timeout', wrongStreak: 1 }]);
    expect(log.questions).toHaveLength(2);
    expect(state()).toMatchObject({ holderId: ids[0], holderStep: 'answering', wrongStreak: 1, stepEndsAt: clock.now() + GAME_RULES.ANSWER_MS });
  });

  it('MAX_WRONG misses in a row → out, the fuse keeps burning, a random living player gets the potato after a pause', () => {
    const { game, clock, log, ids, answerWrong, state } = setup({ players: 3 });
    game.start();
    for (let i = 1; i < GAME_RULES.MAX_WRONG; i++) answerWrong();
    expect(log.wrongOut).toEqual([]); // one miss short: still in the game
    expect(state().wrongStreak).toBe(GAME_RULES.MAX_WRONG - 1);
    expect(answerWrong()).toEqual({ ok: true, correct: false });
    expect(log.wrongOut).toEqual([ids[0]]);
    expect(state()).toMatchObject({ phase: 'playing', holderId: null, holderStep: null, stepEndsAt: null });
    expect(state().players.find((p) => p.id === ids[0])!.alive).toBe(false);

    clock.advance(GAME_RULES.PASS_AFTER_ELIMINATION_MS - 1);
    expect(state().holderId).toBeNull();
    clock.advance(1);
    const s = state();
    expect([ids[1], ids[2]]).toContain(s.holderId);
    expect(s).toMatchObject({ holderStep: 'answering', wrongStreak: 0, round: 1 });
  });

  it('misses followed by a timeout also knock a player out (a timeout counts as a miss)', () => {
    const { game, clock, log, ids, answerWrong } = setup({ players: 3 });
    game.start();
    for (let i = 1; i < GAME_RULES.MAX_WRONG; i++) answerWrong();
    clock.advance(GAME_RULES.ANSWER_MS);
    expect(log.missed.map((m) => m.reason)).toEqual([...Array(GAME_RULES.MAX_WRONG - 1).fill('wrong'), 'timeout']);
    expect(log.wrongOut).toEqual([ids[0]]);
  });

  it('timeouts alone (the player does not answer) knock out after MAX_WRONG × ANSWER_MS', () => {
    const { game, clock, log, ids } = setup({ players: 3, timings: { FUSE_MIN_MS: 1e9, FUSE_MAX_MS: 1e9 } });
    game.start();
    clock.advance(GAME_RULES.MAX_WRONG * GAME_RULES.ANSWER_MS - 1);
    expect(log.wrongOut).toEqual([]);
    clock.advance(1);
    expect(log.wrongOut).toEqual([ids[0]]);
  });

  it('a correct answer resets the miss counter, and every new potato gives a full set of tries', () => {
    const { game, log, ids, answerWrong, answerCorrectly, state } = setup({ players: 2 });
    game.start();
    answerWrong();
    answerCorrectly();
    expect(state().wrongStreak).toBe(0);
    game.throwTo(ids[0]!, ids[1]!);
    answerWrong(); // ids[1]: 1 miss
    answerCorrectly();
    game.throwTo(ids[1]!, ids[0]!);
    answerWrong(); // ids[0] has a full set of tries again
    expect(log.wrongOut).toEqual([]);
    expect(state()).toMatchObject({ holderId: ids[0], wrongStreak: 1 });
  });

  it('throw deadline (3 s): if the holder does not throw, the server throws to a random valid target', () => {
    const { game, clock, log, ids, answerCorrectly, state } = setup({ players: 3 });
    game.start();
    answerCorrectly();
    clock.advance(GAME_RULES.THROW_MS - 1);
    expect(log.autoThrown).toEqual([]);
    clock.advance(1);
    expect(log.autoThrown).toHaveLength(1);
    expect(log.autoThrown[0]![0]).toBe(ids[0]);
    expect([ids[1], ids[2]]).toContain(state().holderId);
    expect(state()).toMatchObject({ previousHolderId: ids[0], holderStep: 'answering' });
  });

  it('a throw in time cancels the automatic one', () => {
    const { game, clock, log, ids, answerCorrectly } = setup({ players: 3 });
    game.start();
    answerCorrectly();
    game.throwTo(ids[0]!, ids[1]!);
    clock.advance(GAME_RULES.THROW_MS);
    expect(log.autoThrown).toEqual([]);
  });

  it('if one player remains after someone is out for misses, the game ends with no timers left', () => {
    const { game, clock, ids, answerWrong, state } = setup({ players: 2 });
    game.start();
    for (let i = 0; i < GAME_RULES.MAX_WRONG; i++) answerWrong();
    const s = state();
    expect(s.phase).toBe('finished');
    expect(s.winner!.playerId).toBe(ids[1]);
    expect(clock.pending).toBe(0);
  });
});

// ───────────────────────── Fuse and heat ─────────────────────────

describe('fuse and heat', () => {
  it('the fuse lasts a random time between FUSE_MIN_MS and FUSE_MAX_MS', () => {
    const { game, clock, log, state } = setup({ players: 2, random: () => 0.99, timings: NO_LIMITS });
    game.start();
    const fuse = Math.round(GAME_RULES.FUSE_MIN_MS + 0.99 * (GAME_RULES.FUSE_MAX_MS - GAME_RULES.FUSE_MIN_MS));
    clock.advance(fuse - 1);
    expect(state().phase).toBe('playing');
    clock.advance(1);
    expect(log.exploded).toHaveLength(1);
  });

  it('heat rises in stages, and the potato cracks just before the explosion', () => {
    // random 0.5 → the fuse is exactly in the middle, thresholds have no offset
    const { game, clock, state } = setup({ players: 3, random: () => 0.5, timings: NO_LIMITS });
    game.start();
    const fuse = (GAME_RULES.FUSE_MIN_MS + GAME_RULES.FUSE_MAX_MS) / 2;
    const [h1, h2, h3] = GAME_RULES.HEAT_AT.map((x) => Math.round(fuse * x));
    expect(state().heat).toBe(0);
    clock.advance(h1! - 1);
    expect(state().heat).toBe(0);
    clock.advance(1);
    expect(state().heat).toBe(1);
    clock.advance(h2! - h1!);
    expect(state().heat).toBe(2);
    clock.advance(h3! - h2!);
    expect(state()).toMatchObject({ heat: 3, cracking: false });
    clock.advance(fuse - GAME_RULES.CRACK_MS - h3!);
    expect(state().cracking).toBe(true);
    clock.advance(GAME_RULES.CRACK_MS);
    expect(state()).toMatchObject({ phase: 'exploded', heat: 0, cracking: false });
  });

  it('heat thresholds have a random offset (±HEAT_JITTER)', () => {
    const { game, clock, state } = setup({ players: 2, random: () => 0, timings: NO_LIMITS });
    game.start();
    // random 0 → the threshold comes earlier: (0.4 - 0.06) * FUSE
    clock.advance(Math.round(FUSE * (GAME_RULES.HEAT_AT[0] - GAME_RULES.HEAT_JITTER)));
    expect(state().heat).toBe(1);
  });

  it('if the fuse burns out while the potato is "in the air", the next holder gets at least ANSWER_MS', () => {
    // The fuse burns out 1 s after a player is out, while the potato is still "flying" (PASS_AFTER_ELIMINATION_MS > 1 s).
    const fuse = GAME_RULES.ANSWER_MS + 1_000;
    const { game, clock, log, ids, answerWrong, state } = setup({
      players: 3,
      timings: { FUSE_MIN_MS: fuse, FUSE_MAX_MS: fuse, THROW_MS: 1e9 },
    });
    game.start();
    for (let i = 1; i < GAME_RULES.MAX_WRONG; i++) answerWrong();
    clock.advance(GAME_RULES.ANSWER_MS); // the last miss (timeout) → ids[0] is out at t=ANSWER_MS
    expect(log.wrongOut).toEqual([ids[0]]);
    clock.advance(fuse - GAME_RULES.ANSWER_MS); // the fuse has burned out, nobody is holding
    expect(log.exploded).toEqual([]);
    clock.advance(GAME_RULES.PASS_AFTER_ELIMINATION_MS); // someone gets the potato
    const holder = state().holderId!;
    expect(holder).not.toBeNull();
    clock.advance(GAME_RULES.ANSWER_MS - 1); // the explosion is postponed by PASS_AFTER_ELIMINATION_MS + ANSWER_MS
    expect(log.exploded).toEqual([]);
    clock.advance(1);
    expect(log.exploded).toEqual([holder]);
  });
});

// ───────────────────────── Explosion and end ─────────────────────────

describe('explosion and winner', () => {
  it('when the fuse burns out the holder is out, and a new round starts after a pause', () => {
    const { game, clock, ids, log, state } = setup({ players: 3, timings: NO_LIMITS });
    game.start();
    clock.advance(FUSE - 1);
    expect(state().phase).toBe('playing');
    clock.advance(1);
    expect(log.exploded).toEqual([ids[0]]);
    expect(state()).toMatchObject({ phase: 'exploded', holderId: null, heat: 0 });
    expect(state().players.find((p) => p.id === ids[0])!.alive).toBe(false);

    clock.advance(GAME_RULES.BETWEEN_ROUNDS_MS);
    expect(state()).toMatchObject({ phase: 'playing', round: 2, heat: 0 });
    expect(state().holderId).not.toBe(ids[0]); // players who are out do not get the potato
  });

  it('whoever holds the potato at that moment explodes, not the one who started', () => {
    const { game, clock, ids, log, answerCorrectly } = setup({ players: 2, timings: NO_LIMITS });
    game.start();
    answerCorrectly();
    game.throwTo(ids[0]!, ids[1]!);
    clock.advance(FUSE);
    expect(log.exploded).toEqual([ids[1]]);
  });

  it('4 players → the game lasts 3 rounds and has a winner with a code', () => {
    const { game, clock, log, state } = setup({ players: 4, timings: NO_LIMITS });
    game.start();
    for (let r = 1; r <= 3; r++) {
      expect(state().round).toBe(r);
      clock.advance(FUSE);
      if (r < 3) clock.advance(GAME_RULES.BETWEEN_ROUNDS_MS);
    }
    const s = state();
    expect(s.phase).toBe('finished');
    expect(log.exploded).toHaveLength(3);
    expect(s.players.filter((p) => p.alive)).toHaveLength(1);
    expect(s.winner!.playerId).toBe(s.players.find((p) => p.alive)!.id);
    expect(s.winner!.winCode).toMatch(/^[A-Z2-9]{4}$/);
    expect(s.winner!.winCode).not.toMatch(/[01OIL]/);
    expect(clock.pending).toBe(0); // no timers left
  });

  it('after the end nobody can answer or throw', () => {
    const { game, clock, ids } = setup({ players: 2, timings: NO_LIMITS });
    game.start();
    clock.advance(FUSE);
    expect(game.getPublicState().phase).toBe('finished');
    expect(game.throwTo(ids[1]!, ids[0]!)).toEqual({ ok: false, error: 'NOT_YOUR_TURN' });
  });
});

// ───────────────────────── Lost connection and reset ─────────────────────────

describe('lost connection and reset', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup({ players: 2, timings: NO_LIMITS });
    s.game.start();
  });

  it('the fuse burns while the holder is away', () => {
    s.game.setConnected(s.ids[0]!, false);
    expect(s.state().players[0]!.connected).toBe(false);
    s.clock.advance(FUSE);
    expect(s.log.exploded).toEqual([s.ids[0]]);
  });

  it('a returning holder gets the same question again', () => {
    const q = s.log.questions[0]!.q;
    s.game.setConnected(s.ids[0]!, false);
    s.game.setConnected(s.ids[0]!, true);
    expect(s.log.questions.at(-1)!.q).toEqual(q);
    expect(s.game.getQuestionFor(s.ids[0]!)).toEqual(q);
  });

  it('reset during a round: everything cleared, timers stopped, players notified', () => {
    s.game.reset();
    expect(s.state()).toMatchObject({ phase: 'lobby', players: [], round: 0, holderId: null, heat: 0, stepEndsAt: null });
    expect(s.log.removed).toEqual(s.ids);
    expect(s.clock.pending).toBe(0);
    s.clock.advance(GAME_RULES.FUSE_MAX_MS * 2);
    expect(s.log.exploded).toEqual([]);
  });

  it('kick works only in the lobby', () => {
    expect(s.game.kick(s.ids[1]!)).toEqual({ ok: false, error: 'GAME_IN_PROGRESS' });
  });
});

// ───────────────────────── Points ─────────────────────────

describe('points', () => {
  it('a correct answer earns points, a wrong one does not', () => {
    const { game, ids, answerCorrectly, answerWrong, state } = setup({ players: 2 });
    game.start();
    answerWrong();
    expect(state().players.map((p) => p.score)).toEqual([0, 0]);
    answerCorrectly();
    game.throwTo(ids[0]!, ids[1]!);
    answerCorrectly();
    expect(state().players.map((p) => p.score)).toEqual([GAME_RULES.POINTS_CORRECT, GAME_RULES.POINTS_CORRECT]);
  });

  it('the result is reported once at the end, with a bonus for the winner', () => {
    const { game, clock, log, answerCorrectly } = setup({ players: 2, timings: NO_LIMITS });
    game.start();
    answerCorrectly(); // Player0 earns points but keeps the potato and explodes
    clock.advance(FUSE);
    expect(log.finished).toEqual([
      [
        { name: 'Player0', score: GAME_RULES.POINTS_CORRECT, won: false },
        { name: 'Player1', score: GAME_RULES.POINTS_WIN, won: true },
      ],
    ]);
  });

  it('an interrupted game is not reported', () => {
    const { game, log, answerCorrectly } = setup({ players: 2 });
    game.start();
    answerCorrectly();
    game.reset();
    expect(log.finished).toEqual([]);
  });

  it('a player can leave the lobby and a finished game, but not a running one', () => {
    const { game, clock, ids, state } = setup({ players: 3, timings: NO_LIMITS });
    expect(game.leave(ids[2]!)).toEqual({ ok: true });
    game.start();
    expect(game.leave(ids[0]!)).toEqual({ ok: false, error: 'GAME_IN_PROGRESS' });
    clock.advance(FUSE);
    expect(state().phase).toBe('finished');
    expect(game.leave(ids[0]!)).toEqual({ ok: true });
    expect(state().winner?.playerId).toBe(ids[1]);
  });
});
