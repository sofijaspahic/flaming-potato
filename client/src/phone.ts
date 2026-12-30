// Flaming Potato: phone screen. The layout follows the Figma screens (landscape 844×390, JetBrains theme).
// All logic is on the server: the phone displays game:state and sends answers and throws.
import './styles/base.css';
import './styles/phone.css';
import { GAME_RULES, type Ack, type ErrorCode, type LeaderboardEntry, type LobbyState, type PublicPlayer, type QuestionDTO } from '../../shared/events';
import { connect, ServerClock, store } from './net';
import { $, avatar, freezeBar, mountOverlays, mountPotatoes, renderLeaderboard, runBar, setHeat, showBoom, toast, vibrate, WRONG_ANSWERS_TEXT, WRONG_ANSWERS_TITLE } from './ui';

const W = 844;
const H = 390;
const K_TOKEN = 'vk.token';
const K_ID = 'vk.playerId';
const K_NAME = 'vk.name';

mountPotatoes();
mountOverlays();

// ───────────────────────── Phone state ─────────────────────────

let S: LobbyState | null = null;
let leaderboard: LeaderboardEntry[] = [];
/** The leaderboard is open on top of the join or game-over screen. */
let boardOpen = false;
/** The player chose to leave, so player:removed is not a surprise. */
let leaving = false;
let myId: string | null = store.get(K_ID);
const clock = new ServerClock();

/** Current question (only the holder receives it). */
let question: QuestionDTO | null = null;
/** The answer was sent; buttons are locked until the result or a new question arrives. */
let answering = false;
/** Message below the question after a mistake or a timeout. */
let feedback = '';
let outReason: 'boom' | 'wrong' = 'boom';
/** The throw was already made in this step (waiting for the server). */
let thrown = false;
/** Keep a screen a little longer (green answer, potato in flight) before moving on. */
let hold: { screen: string; until: number } | null = null;
/** The winner screen appears only after the explosion has played. */
let overReady = false;
let overTimer: ReturnType<typeof setTimeout> | undefined;
let lastHeat = 0;
/** Keys of the screens already drawn, so a new state (e.g. a heat change) does not reset the question or the throw. */
let questionKey = '';
let throwKey = '';

const nameOf = (id: string | null) => S?.players.find((p) => p.id === id)?.name ?? 'someone';
const me = (): PublicPlayer | undefined => S?.players.find((p) => p.id === myId);

// ───────────────────────── Scaling: 844×390 fits any screen ─────────────────────────

let scale = 1;
function fit(): void {
  scale = Math.min(innerWidth / W, innerHeight / H);
  $('stage').style.transform = `translate(-50%, -50%) scale(${scale})`;
}
addEventListener('resize', fit);
addEventListener('orientationchange', () => setTimeout(fit, 200));
fit();
$('rotate').addEventListener('click', () => $('rotate').classList.add('dismissed'));

function show(name: string): void {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === `screen-${name}`));
  $('stage').dataset.screen = name;
}

// ───────────────────────── Rendering ─────────────────────────

let holdTimer: ReturnType<typeof setTimeout> | undefined;

function render(): void {
  const p = me();
  const holding = !!S && S.phase === 'playing' && S.holderId === myId;
  document.body.classList.toggle('holding', holding);

  if (!S || !p) return renderJoin();

  // Keep the current screen for a moment (animation), then render again.
  if (hold && Date.now() < hold.until) {
    clearTimeout(holdTimer);
    holdTimer = setTimeout(render, hold.until - Date.now() + 10);
    return;
  }
  hold = null;

  if (S.phase === 'lobby') return renderLobby();
  if (S.phase === 'finished') {
    if (!overReady) {
      overTimer ??= setTimeout(() => {
        overReady = true;
        render();
      }, 1600); // let the explosion play first
    } else return renderOver();
  } else {
    overReady = false;
    clearTimeout(overTimer);
    overTimer = undefined;
  }
  if (!p.alive) return renderOut();
  if (holding && S.holderStep === 'answering') return renderQuestion();
  if (holding && S.holderStep === 'throwing') return renderThrow();
  renderWatch();
}

function renderJoin(): void {
  if (boardOpen) return renderBoard();
  show('join');
}

function renderBoard(): void {
  renderLeaderboard($('board'), leaderboard, store.get(K_NAME) ?? '');
  show('board');
}

function renderPlayerList(el: HTMLElement): void {
  el.innerHTML = '';
  for (const p of S?.players ?? []) {
    const li = document.createElement('li');
    const name = Object.assign(document.createElement('span'), { className: 'name', textContent: p.name });
    const tag = Object.assign(document.createElement('span'), { className: 'tag' });
    li.append(avatar(p.name), name, tag);
    if (p.id === myId) {
      li.classList.add('me');
      tag.textContent = 'you';
    }
    if (!p.connected) li.classList.add('away');
    if (!p.alive) {
      li.classList.add('out');
      tag.textContent = 'burned';
    }
    if (p.id === S?.holderId) {
      li.classList.add('holder-row');
      tag.textContent = 'has it';
    }
    el.append(li);
  }
}

function renderLobby(): void {
  $('lobby-count').textContent = `LOBBY ${S?.code ?? ''}  ·  PLAYERS ${S?.players.length ?? 0}/${GAME_RULES.MAX_PLAYERS}`;
  renderPlayerList($('lobby-list'));
  show('lobby');
}

function renderWatch(): void {
  const holder = S?.players.find((p) => p.id === S?.holderId);
  $('holder-name').textContent = holder ? holder.name : S?.phase === 'exploded' ? 'Next round…' : 'Flying…';
  renderPlayerList($('alive-list'));
  show('watch');
}

// ───────────────────────── 3. Question ─────────────────────────

function renderStrikes(): void {
  const el = $('strikes');
  el.innerHTML = 'TRIES';
  for (let i = 0; i < GAME_RULES.MAX_WRONG; i++) {
    const b = document.createElement('b');
    if (i < (S?.wrongStreak ?? 0)) b.className = 'used';
    el.append(b);
  }
}

/**
 * Question text: parts between `backticks` are shown as code (monospace).
 * Built from nodes (no innerHTML), all inside one <span> because .question is a flex container.
 */
function setQuestionText(el: HTMLElement, text: string): void {
  const span = document.createElement('span');
  text.split('`').forEach((part, i) => {
    if (!part) return;
    if (i % 2 === 1) {
      const code = document.createElement('code');
      code.textContent = part;
      span.append(code);
    } else {
      span.append(part);
    }
  });
  el.replaceChildren(span);
}

function setHint(): void {
  const h = $('q-hint');
  h.textContent = feedback || `Answer before the bar runs out  ·  ${GAME_RULES.MAX_WRONG} tries per potato`;
  h.classList.toggle('bad', !!feedback);
}

function renderQuestion(): void {
  const q = question;
  const key = `${q?.id ?? '-'}|${S?.stepEndsAt ?? ''}`;
  renderStrikes();
  setHint();
  show('question');
  if (key === questionKey) return; // same question: leave the buttons and the bar alone
  questionKey = key;

  const qt = $('q-text');
  setQuestionText(qt, q ? q.text : 'Loading question…');
  qt.classList.toggle('long', !!q && q.text.length > 60);
  $('q-tab').textContent = q ? `IDE: ${q.ide}` : 'IDE';
  const box = $('q-options');
  box.innerHTML = '';
  (q?.choices ?? []).slice(0, 4).forEach((opt, i) => {
    const b = document.createElement('button');
    b.className = 'opt';
    const k = Object.assign(document.createElement('span'), { className: 'key grad-text', textContent: 'ABCD'[i] ?? '' });
    const txt = Object.assign(document.createElement('span'), { className: 'txt', textContent: opt });
    b.append(k, txt);
    b.disabled = answering;
    b.onclick = () => void answer(i, b);
    box.append(b);
  });
  if (S?.stepEndsAt && S.stepMs) runBar($('q-bar'), S.stepMs, clock.toLocal(S.stepEndsAt));
}

async function answer(choice: number, btn: HTMLButtonElement): Promise<void> {
  const q = question;
  if (answering || !q) return;
  answering = true;
  $('q-options').querySelectorAll('button').forEach((x) => (x.disabled = true));
  btn.dataset.picked = '1';
  freezeBar($('q-bar'));
  const res = await socket.emitWithAck('player:answer', { questionId: q.id, choice });
  if (question?.id !== q.id) return; // a new question has already arrived (after a mistake)
  if (!res.ok) {
    answering = false; // e.g. STALE_QUESTION: just unlock
    $('q-options').querySelectorAll('button').forEach((x) => (x.disabled = false));
    delete btn.dataset.picked;
    return;
  }
  if (res.correct) {
    btn.classList.add('correct');
    feedback = '';
    vibrate(40);
    hold = { screen: 'question', until: Date.now() + 300 }; // show green briefly
    render();
  }
}

// ───────────────────────── 4. Throwing: flick toward a player ─────────────────────────
// Tapping a player does nothing. The player drags the potato, and on release it flies
// in the direction of the last part of the movement (the flick), to the player at the closest angle.

interface Sample {
  x: number;
  y: number;
  t: number;
}
interface Target {
  id: string;
  x: number;
  y: number;
  angle: number;
  el: HTMLElement;
  valid: boolean;
}

const START = { x: 422, y: 253 }; // center of the potato in the hand
const POT = { w: 50, h: 62.5 };
const FLICK_WINDOW_MS = 100; // direction = movement in the last ~100 ms
const MIN_FLICK = 18; // shortest flick (px on the 844×390 screen)
const MIN_DRAG = 40; // shortest distance from the start
const TRAIL_MS = 320; // how long the trail stays behind the potato
let targets: Target[] = [];
let drag: { samples: Sample[] } | null = null;
let trailRaf = 0;
const pot = $('throw-potato');

function placePotato(x: number, y: number): void {
  pot.style.left = `${x - POT.w / 2}px`;
  pot.style.top = `${y - POT.h / 2}px`;
}

function renderThrow(): void {
  const key = `${S?.stepEndsAt ?? ''}|${S?.validTargets.join(',')}`;
  show('throw');
  if (key === throwKey) return;
  const sameStep = throwKey.split('|')[0] === String(S?.stepEndsAt ?? '');
  throwKey = key;

  // Half circle above the player: from 160° (left) to 20° (right); greyed out = not a valid target.
  const box = $('throw-list');
  box.innerHTML = '';
  const valid = new Set(S?.validTargets ?? []);
  const others = (S?.players ?? []).filter((p) => p.id !== myId && p.alive);
  const n = others.length;
  targets = others.map((p, i) => {
    const deg = n === 1 ? 90 : 160 - i * (140 / (n - 1));
    const a = (deg * Math.PI) / 180;
    const x = 422 + 300 * Math.cos(a);
    const y = 340 - 250 * Math.sin(a);
    const el = document.createElement('div'); // not a button: tapping a player does nothing
    el.className = 'target';
    el.classList.toggle('blocked', !valid.has(p.id));
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.append(avatar(p.name), Object.assign(document.createElement('span'), { className: 'tname', textContent: p.name }));
    box.append(el);
    return { id: p.id, x, y, angle: Math.atan2(START.y - y, x - START.x), el, valid: valid.has(p.id) };
  });
  if (sameStep) return; // only the targets changed (someone lost connection), so do not interrupt the flick

  $('me-avatar').innerHTML = '';
  $('me-avatar').append(avatar(me()?.name ?? 'You', 60));
  pot.className = 'potato';
  pot.style.transform = '';
  placePotato(START.x, START.y);
  clearTrail();
  drag = null;
  thrown = false;
  if (S?.stepEndsAt && S.stepMs) runBar($('t-bar'), S.stepMs, clock.toLocal(S.stepEndsAt));
}

function canThrow(): boolean {
  return !!S && S.phase === 'playing' && S.holderId === myId && S.holderStep === 'throwing' && !thrown;
}

function stagePoint(e: PointerEvent): { x: number; y: number } {
  const r = $('stage').getBoundingClientRect();
  return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
}

/** Flick direction: vector of the last part of the movement (not from the first to the last point). */
function flickVector(samples: Sample[]): { dx: number; dy: number } {
  const last = samples.at(-1);
  let first = samples.at(-2);
  if (!last || !first) return { dx: 0, dy: 0 };
  for (let i = samples.length - 2; i >= 0; i--) {
    const s = samples[i]!;
    if (last.t - s.t > FLICK_WINDOW_MS) break;
    first = s;
  }
  return { dx: last.x - first.x, dy: last.y - first.y };
}

/** The valid player at the angle closest to the direction; null if it points down (backwards). */
function targetForDirection(dx: number, dy: number): Target | null {
  const ang = Math.atan2(-dy, dx); // up = positive
  if (ang < -0.15 || ang > Math.PI + 0.15) return null;
  let best: Target | null = null;
  let bd = Infinity;
  for (const t of targets) {
    if (!t.valid) continue;
    let d = Math.abs(t.angle - ang);
    if (d > Math.PI) d = 2 * Math.PI - d;
    if (d < bd) {
      bd = d;
      best = t;
    }
  }
  return best;
}

/** Who is being aimed at while dragging: direction of the current movement, or from the start to the finger. */
function aimTarget(samples: Sample[]): Target | null {
  const v = flickVector(samples);
  if (Math.hypot(v.dx, v.dy) >= 6) return targetForDirection(v.dx, v.dy);
  const p = samples.at(-1)!;
  const dx = p.x - START.x;
  const dy = p.y - START.y;
  return Math.hypot(dx, dy) >= 25 ? targetForDirection(dx, dy) : null;
}

function highlight(t: Target | null): void {
  targets.forEach((x) => x.el.classList.toggle('hot', x === t));
}

// Trail behind the potato in the JetBrains gradient: purple tail, then pink, orange head.
const TRAIL_STOPS: [number, number[]][] = [
  [0, [107, 87, 255]],
  [0.5, [255, 49, 140]],
  [1, [252, 128, 29]],
];
function trailColor(f: number): string {
  const i = f < 0.5 ? 0 : 1;
  const [p0, c0] = TRAIL_STOPS[i]!;
  const [p1, c1] = TRAIL_STOPS[i + 1]!;
  const k = (f - p0) / (p1 - p0);
  return `rgb(${c0.map((c, j) => Math.round(c + (c1[j]! - c) * k)).join(',')})`;
}
function drawTrail(): void {
  if (!drag) return;
  const now = performance.now();
  const pts = drag.samples.filter((s) => now - s.t <= TRAIL_MS);
  let html = '';
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const f = i / (pts.length - 1 || 1);
    html += `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${trailColor(f)}" stroke-width="${(2 + f * 8).toFixed(1)}" stroke-opacity="${(0.25 + f * 0.75).toFixed(2)}" stroke-linecap="round"/>`;
  }
  $('trail').innerHTML = html;
  trailRaf = requestAnimationFrame(drawTrail);
}
function clearTrail(): void {
  cancelAnimationFrame(trailRaf);
  const g = $('trail');
  g.classList.remove('fade');
  g.innerHTML = '';
}
function fadeTrail(): void {
  cancelAnimationFrame(trailRaf);
  $('trail').classList.add('fade');
}

pot.addEventListener('pointerdown', (e) => {
  if (!canThrow()) return;
  e.preventDefault();
  try {
    pot.setPointerCapture(e.pointerId);
  } catch {
    /* not supported */
  }
  clearTrail();
  const p = stagePoint(e);
  drag = { samples: [{ ...p, t: performance.now() }] };
  pot.classList.remove('snap', 'flying');
  pot.classList.add('dragging');
  placePotato(p.x, p.y);
  trailRaf = requestAnimationFrame(drawTrail);
  vibrate(15);
});
pot.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const p = stagePoint(e);
  drag.samples.push({ ...p, t: performance.now() });
  if (drag.samples.length > 60) drag.samples.shift();
  placePotato(p.x, p.y);
  highlight(aimTarget(drag.samples));
});
function endDrag(e: PointerEvent): void {
  if (!drag) return;
  const samples = drag.samples;
  drag = null;
  fadeTrail();
  pot.classList.remove('dragging');
  if (e.type === 'pointerup' && canThrow()) {
    const p = stagePoint(e);
    samples.push({ ...p, t: performance.now() });
    const v = flickVector(samples);
    const speed = Math.hypot(v.dx, v.dy);
    const moved = Math.hypot(p.x - START.x, p.y - START.y);
    const t = speed >= MIN_FLICK && moved >= MIN_DRAG ? targetForDirection(v.dx, v.dy) : null;
    if (t) return void throwTo(t);
    toast(speed < MIN_FLICK ? 'Too gentle! Swipe faster toward a player' : 'Wrong way! Swipe up toward a player');
  }
  // too short or backwards: the potato returns to the hand
  highlight(null);
  pot.classList.add('snap');
  placePotato(START.x, START.y);
}
pot.addEventListener('pointerup', endDrag);
pot.addEventListener('pointercancel', endDrag);

async function throwTo(t: Target): Promise<void> {
  if (!canThrow()) return;
  thrown = true;
  freezeBar($('t-bar'));
  highlight(t);
  pot.classList.remove('snap', 'dragging');
  void pot.offsetWidth;
  pot.classList.add('flying'); // CSS animates the flight to the player
  placePotato(t.x, t.y);
  vibrate(40);
  hold = { screen: 'throw', until: Date.now() + 420 };
  const res = await socket.emitWithAck('player:throw', { targetId: t.id });
  if (!res.ok && res.error === 'INVALID_TARGET' && canThrowAfterFail()) {
    toast('That player is not available, throw again!');
    thrown = false;
    hold = null;
    throwKey = '';
    render();
  }
}
/** After a rejected throw: is it still my turn to throw (the server may have thrown already). */
function canThrowAfterFail(): boolean {
  return !!S && S.holderId === myId && S.holderStep === 'throwing';
}

// ───────────────────────── 6. You are out ─────────────────────────

function renderOut(): void {
  const wrong = outReason === 'wrong';
  $('out-kicker').textContent = wrong ? 'OUT' : 'BOOM!';
  $('out-title').textContent = wrong ? `${WRONG_ANSWERS_TITLE}!` : 'You got burned!';
  const chips = $('out-chips');
  chips.innerHTML = '';
  (S?.players ?? [])
    .filter((p) => p.alive && p.id !== myId)
    .forEach((p) => {
      const c = document.createElement('span');
      c.className = 'chip';
      c.append(avatar(p.name), document.createTextNode(p.name));
      chips.append(c);
    });
  show('out');
}

// ───────────────────────── 7. Game over ─────────────────────────

function makeConfetti(): void {
  const box = $('confetti');
  if (box.childElementCount) return;
  const cols = ['#fc801d', '#ff318c', '#6b57ff', '#21d789', '#07c3f2'];
  let seed = 7;
  const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
  let placed = 0;
  for (let k = 0; k < 400 && placed < 30; k++) {
    const x = rnd() * 830;
    const y = rnd() * 380;
    if ((x > 315 && x < 810 && y > 55 && y < 320) || (x > 50 && x < 270 && y > 50 && y < 270)) continue;
    const i = document.createElement('i');
    i.style.left = `${x}px`;
    i.style.top = `${y}px`;
    i.style.background = cols[placed % cols.length]!;
    i.style.rotate = `${Math.round(rnd() * 180)}deg`;
    i.style.animationDelay = `${-rnd() * 2.6}s`;
    box.append(i);
    placed++;
  }
}

function renderOver(): void {
  if (boardOpen) return renderBoard();
  const w = S?.winner;
  const iWon = !!w && w.playerId === myId;
  $('over-kicker').textContent = iWon ? 'WINNER' : 'GAME OVER';
  $('over-title').textContent = iWon ? 'You won!' : `Winner: ${w?.name ?? '?'}`;
  $('over-title').classList.toggle('small', !iWon);
  $('over-sub').textContent = `You scored ${me()?.score ?? 0} points. ${iWon ? 'Show this code to claim your prize.' : 'Thanks for playing!'}`;
  $('prize-code').textContent = iWon ? w.winCode : '';
  $('prize-ticket').classList.toggle('hidden', !iWon);
  makeConfetti();
  show('over');
}

// ───────────────────────── Connection ─────────────────────────

const socket = connect((cb) => cb({ role: 'player', token: store.get(K_TOKEN) ?? undefined }));

socket.on('connect', () => {
  $('conn').textContent = 'live';
  $('conn').classList.add('on');
});
socket.on('disconnect', () => {
  $('conn').textContent = 'reconnecting…';
  $('conn').classList.remove('on');
});
socket.on('connect_error', () => {
  $('conn').textContent = 'no connection';
  $('conn').classList.remove('on');
});

socket.on('leaderboard', (entries) => {
  leaderboard = entries;
  if (boardOpen) render();
});

socket.on('game:state', (state) => {
  const prev = S;
  S = state;
  clock.sync(state.serverNow);
  setHeat(state.heat, state.cracking);

  // A game is running: the leaderboard must not cover it.
  if (state.phase !== 'finished') boardOpen = false;
  // No longer in this lobby: back to the join screen.
  if (myId && !state.players.some((p) => p.id === myId)) forgetMe();

  const holding = state.phase === 'playing' && state.holderId === myId;
  if (holding && state.heat > lastHeat && state.heat >= 2) vibrate(state.heat === 3 ? [60, 40, 60] : 40);
  if (holding && state.cracking && !prev?.cracking) vibrate([80, 30, 80, 30, 80, 30, 80]);
  lastHeat = state.heat;

  // I just received the potato.
  if (holding && prev?.holderId !== myId) {
    feedback = '';
    vibrate([120, 60, 120]);
  }
  if (!holding) {
    question = null;
    questionKey = '';
    throwKey = '';
    feedback = '';
  }
  render();
});

socket.on('player:question', (q) => {
  question = q;
  answering = false;
  render();
});

socket.on('player:missed', ({ reason, wrongStreak }) => {
  const picked = $('q-options').querySelector('[data-picked]');
  picked?.classList.add('wrong');
  vibrate(250);
  const left = GAME_RULES.MAX_WRONG - wrongStreak;
  const what = reason === 'timeout' ? "Time's up!" : 'Wrong!';
  feedback =
    left > 1 ? `${what} ${left} tries left.` : left === 1 ? `${what} Last chance, one more mistake and you're out.` : what;
  $('qbox').animate([{ translate: '-8px 0' }, { translate: '8px 0' }, { translate: '0 0' }], { duration: 300 });
  setHint();
});

socket.on('game:thrown', ({ fromId, toId, auto }) => {
  if (!auto) return;
  if (fromId === myId) toast(`Too slow! The potato flew to ${nameOf(toId)}`);
  else if (toId === myId) toast(`${nameOf(fromId)} was too slow. It's yours!`);
});

socket.on('game:eliminated', ({ playerId, reason }) => {
  const isMe = playerId === myId;
  const name = nameOf(playerId);
  if (isMe) {
    outReason = reason;
    vibrate([500, 100, 500]);
  }
  hold = null;
  if (reason === 'boom') showBoom(isMe ? "BOOM! You're out!" : `BOOM! ${name} is out!`);
  else showBoom(isMe ? `${WRONG_ANSWERS_TITLE}!` : `${name} is out (${WRONG_ANSWERS_TEXT})`, 'wrong');
});

socket.on('player:removed', () => {
  forgetMe();
  S = null;
  boardOpen = false;
  setHeat(0, false);
  $('join-error').textContent = leaving ? '' : 'You are no longer in the lobby. Enter a code to join again.';
  leaving = false;
  render();
});

function forgetMe(): void {
  myId = null;
  store.remove(K_ID);
  store.remove(K_TOKEN);
}

// ───────────────────────── Joining ─────────────────────────

const JOIN_ERRORS: Partial<Record<ErrorCode, string>> = {
  LOBBY_NOT_FOUND: 'No lobby with that code. Check the big screen.',
  GAME_FULL: `This lobby is full (${GAME_RULES.MAX_PLAYERS} players). Ask the host for another code.`,
  GAME_IN_PROGRESS: 'This lobby is already playing. Ask the host for another code.',
  INVALID_NAME: `Pick a name with 1–${GAME_RULES.MAX_NAME_LENGTH} characters.`,
  NAME_TAKEN: 'That name is taken, pick another one.',
};

const nameInput = $<HTMLInputElement>('name');
nameInput.value = store.get(K_NAME) ?? '';
const codeInput = $<HTMLInputElement>('code');
codeInput.maxLength = GAME_RULES.LOBBY_CODE_LENGTH;
// The lobby QR code opens /?code=ABCD: the code is filled in and only the nickname is left.
const codeFromQr = new URLSearchParams(location.search).get('code')?.trim().toUpperCase().slice(0, GAME_RULES.LOBBY_CODE_LENGTH);
if (codeFromQr) {
  codeInput.value = codeFromQr;
  $('join-note').textContent = 'Pick a nickname and join the lobby.';
}
$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  void join();
});

async function join(): Promise<void> {
  const name = nameInput.value.trim();
  const code = codeInput.value.trim();
  if (!name || !code) return;
  store.set(K_NAME, name);
  $('join-error').textContent = '';
  if (!socket.connected) {
    $('join-error').textContent = 'No connection to the server yet, try again in a moment.';
    return;
  }
  const btn = $<HTMLButtonElement>('join-btn');
  btn.disabled = true;
  try {
    const res: Ack<{ playerId: string; token: string }> = await socket.timeout(8000).emitWithAck('player:join', { code, name });
    if (res.ok) {
      myId = res.playerId;
      store.set(K_ID, res.playerId);
      store.set(K_TOKEN, res.token);
      render();
    } else {
      $('join-error').textContent = JOIN_ERRORS[res.error] ?? 'Could not join the game.';
    }
  } catch {
    $('join-error').textContent = 'The server did not answer, try again.';
  } finally {
    btn.disabled = false;
  }
}

async function leave(): Promise<void> {
  leaving = true;
  const res = await socket.emitWithAck('player:leave');
  if (res.ok) return; // player:removed does the rest
  leaving = false;
  toast('You cannot leave during a game.');
}

function toggleBoard(open: boolean): void {
  boardOpen = open;
  render();
}
$('join-board').addEventListener('click', () => toggleBoard(true));
$('over-board').addEventListener('click', () => toggleBoard(true));
$('board-back').addEventListener('click', () => toggleBoard(false));
$('lobby-leave').addEventListener('click', () => void leave());
$('over-leave').addEventListener('click', () => void leave());

render();
