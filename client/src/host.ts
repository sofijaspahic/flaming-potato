// Flaming Potato: laptop screen (/host?key=...). Creates lobbies, starts games and shows the leaderboard.
// The laptop watches one lobby at a time; the others keep playing in the meantime.
import './styles/base.css';
import './styles/host.css';
import QRCode from 'qrcode';
import { GAME_RULES, type LobbyState, type LobbySummary, type PublicPlayer } from '../../shared/events';
import { connect, ServerClock, store } from './net';
import { sound } from './sound';
import { $, avatar, mountOverlays, mountPotatoes, renderLeaderboard, runBar, setHeat, showBoom, toast, WRONG_ANSWERS_TEXT } from './ui';

mountPotatoes();
mountOverlays();

const hostKey = new URLSearchParams(location.search).get('key') ?? '';
const clock = new ServerClock();
let S: LobbyState | null = null;
let lobbies: LobbySummary[] = [];
/** Code of the lobby being watched; null = home screen. Remembered so that a page refresh returns to it. */
let current: string | null = store.get('vk.hostLobby');
let stepKey = '';

/** Draws a QR code, unless the canvas already shows that address. */
function drawQr(canvasId: string, url: string): void {
  const canvas = $<HTMLCanvasElement>(canvasId);
  if (canvas.dataset.url === url) return;
  canvas.dataset.url = url;
  QRCode.toCanvas(canvas, url, { width: 184, margin: 1, color: { dark: '#19191C', light: '#FFFFFF' } }).catch(() => {
    $('qr-error').textContent = `Could not create the QR code. Open ${url} on your phone.`;
  });
}

function show(view: 'key' | 'home' | 'lobby' | 'game' | 'over'): void {
  const inLobby = view !== 'key' && view !== 'home';
  for (const id of ['btn-home', 'btn-reset', 'btn-close']) $(id).hidden = !inLobby;
  $('lobby-code').textContent = inLobby && current ? `LOBBY ${current}` : '';
  if (!inLobby) $('round').textContent = '';
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
}

const nameOf = (id: string | null) => S?.players.find((p) => p.id === id)?.name ?? '?';

function playerRow(p: PublicPlayer, withKick: boolean): HTMLLIElement {
  const li = document.createElement('li');
  li.append(avatar(p.name), Object.assign(document.createElement('span'), { className: 'name', textContent: p.name }));
  if (!p.connected) li.classList.add('away');
  if (!p.alive) li.classList.add('out');
  if (p.id === S?.holderId) {
    li.classList.add('holder-row');
    li.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: 'has the potato' }));
  } else if (!p.alive) {
    li.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: 'burned' }));
  }
  if (S && S.phase !== 'lobby') {
    li.append(Object.assign(document.createElement('span'), { className: 'score', textContent: `${p.score} pts` }));
  }
  if (withKick) {
    const b = Object.assign(document.createElement('button'), { className: 'kick', type: 'button', textContent: 'Remove' });
    b.onclick = async () => {
      const res = await socket.emitWithAck('host:kick', { code: current ?? '', playerId: p.id });
      if (!res.ok) toast(`Could not remove: ${res.error}`);
    };
    li.append(b);
  }
  return li;
}

const STATUS: Record<LobbySummary['phase'], string> = { lobby: 'waiting', playing: 'playing', exploded: 'playing', finished: 'finished' };

function renderHome(): void {
  drawQr('home-qr', new URL('/', location.origin).href);
  setHeat(0, false);
  sound.stopTicking();
  const list = $('lobbies');
  if (lobbies.length === 0) {
    list.replaceChildren(Object.assign(document.createElement('li'), { className: 'empty', textContent: 'No lobbies yet. Create one for each group of players.' }));
  } else {
    list.replaceChildren(
      ...lobbies.map((l) => {
        const status = STATUS[l.phase];
        const row = Object.assign(document.createElement('button'), { type: 'button', className: `lobby-row ${status}` });
        const text = l.winner ? `won by ${l.winner}` : `${status} · ${l.players}/${GAME_RULES.MAX_PLAYERS}`;
        row.append(
          Object.assign(document.createElement('span'), { className: 'code-tag', textContent: l.code }),
          Object.assign(document.createElement('span'), { className: 'status', textContent: text }),
        );
        row.onclick = () => void watch(l.code);
        const li = document.createElement('li');
        li.append(row);
        return li;
      }),
    );
  }
  show('home');
}

function goHome(): void {
  current = null;
  S = null;
  store.remove('vk.hostLobby');
  renderHome();
}

async function watch(code: string): Promise<void> {
  current = code;
  S = null;
  stepKey = '';
  store.set('vk.hostLobby', code);
  $('start-error').textContent = '';
  const res = await socket.emitWithAck('host:watch', { code });
  if (!res.ok && current === code) goHome(); // the lobby was closed in the meantime
}

function render(): void {
  if (!S) return;
  setHeat(S.heat, S.cracking);
  if (S.phase === 'playing') sound.startTicking(S.heat, S.cracking);
  else sound.stopTicking();
  $('round').textContent = S.round > 0 ? `ROUND ${S.round}` : '';

  if (S.phase === 'lobby') {
    // This QR code already contains the lobby code, so the player only types a nickname.
    drawQr('lobby-qr', new URL(`/?code=${S.code}`, location.origin).href);
    $('join-code').textContent = S.code;
    $('lobby-count').textContent = `${S.players.length}/${GAME_RULES.MAX_PLAYERS}`;
    const list = $('lobby-list');
    list.innerHTML = '';
    S.players.forEach((p) => list.append(playerRow(p, true)));
    if (S.players.length === 0) {
      list.innerHTML = '<li class="away"><span class="name" style="color:var(--dim)">Waiting for players…</span></li>';
    }
    $<HTMLButtonElement>('btn-start').disabled = S.players.length < GAME_RULES.MIN_PLAYERS;
    return show('lobby');
  }

  if (S.phase === 'finished' && S.winner) {
    $('winner-name').textContent = S.winner.name;
    $('winner-code').textContent = S.winner.winCode;
    // let the explosion play first
    const { code } = S;
    setTimeout(() => S?.phase === 'finished' && S.code === code && show('over'), 1600);
    return;
  }

  // Game in progress (playing / exploded)
  const holder = S.players.find((p) => p.id === S?.holderId);
  $('holder-label').textContent = holder ? 'The flame is with' : S.phase === 'exploded' ? 'Next round in a moment' : 'The potato is flying…';
  $('holder-name').textContent = holder?.name ?? '';
  $('holder-step').textContent = !holder
    ? ''
    : S.holderStep === 'answering'
      ? S.wrongStreak >= GAME_RULES.MAX_WRONG - 1
        ? 'answering… last chance!'
        : S.wrongStreak > 0
          ? `answering… ${GAME_RULES.MAX_WRONG - S.wrongStreak} tries left`
          : 'answering…'
      : 'aiming a throw…';
  const key = `${S.stepEndsAt ?? ''}`;
  if (key !== stepKey) {
    stepKey = key;
    const bar = $('step-bar');
    bar.style.visibility = S.stepEndsAt ? 'visible' : 'hidden';
    if (S.stepEndsAt && S.stepMs) runBar(bar, S.stepMs, clock.toLocal(S.stepEndsAt));
  }
  const list = $('game-list');
  list.innerHTML = '';
  S.players.forEach((p) => list.append(playerRow(p, false)));
  show('game');
}

// ───────────────────────── Connection ─────────────────────────

if (!hostKey) show('key');
const socket = connect({ role: 'host', hostKey });

socket.on('connect', () => {
  $('conn').textContent = 'live';
  $('conn').classList.add('on');
  // Also after a lost connection: the server does not remember which lobby the laptop was watching.
  if (current) void watch(current);
  else renderHome();
});
socket.on('disconnect', () => {
  $('conn').textContent = 'reconnecting…';
  $('conn').classList.remove('on');
});
socket.on('connect_error', (e) => {
  $('conn').classList.remove('on');
  if (e.message === 'UNAUTHORIZED') {
    $('key-msg').textContent = hostKey ? 'Wrong host key.' : 'The host key is missing.';
    socket.disconnect();
    show('key');
  } else {
    $('conn').textContent = 'no connection';
  }
});

socket.on('host:lobbies', (list) => {
  lobbies = list;
  if (!current) renderHome();
  else if (!list.some((l) => l.code === current)) goHome();
});

socket.on('leaderboard', (entries) => {
  renderLeaderboard($('board'), entries);
  renderLeaderboard($('over-board'), entries.slice(0, 8));
});

socket.on('game:state', (state) => {
  if (state.code !== current) return; // late state from the previous lobby
  if (S?.phase === 'playing' && state.phase === 'finished') setTimeout(() => sound.win(), 1600); // together with the winner screen
  S = state;
  clock.sync(state.serverNow);
  render();
});

socket.on('game:eliminated', ({ playerId, reason }) => {
  if (reason === 'boom') sound.boom();
  else sound.fail();
  showBoom(reason === 'boom' ? `BOOM! ${nameOf(playerId)} is out!` : `${nameOf(playerId)} is out (${WRONG_ANSWERS_TEXT})`, reason);
});

socket.on('game:thrown', ({ fromId, toId, auto }) => {
  sound.throwPotato();
  if (auto) toast(`${nameOf(fromId)} was too slow → ${nameOf(toId)}`);
});

$('btn-start').addEventListener('click', async () => {
  $('start-error').textContent = '';
  const res = await socket.emitWithAck('host:start', { code: current ?? '' });
  if (!res.ok) {
    $('start-error').textContent =
      res.error === 'NOT_ENOUGH_PLAYERS' ? `Need at least ${GAME_RULES.MIN_PLAYERS} connected players.` : `Could not start: ${res.error}`;
  }
});

$('btn-reset').addEventListener('click', async () => {
  if (S && S.phase !== 'lobby' && S.phase !== 'finished' && !confirm('Stop this game and start a new one?')) return;
  if (S?.phase === 'lobby' && S.players.length > 0 && !confirm('Remove all players from the lobby?')) return;
  const res = await socket.emitWithAck('host:reset', { code: current ?? '' });
  if (!res.ok) toast(`Could not reset: ${res.error}`);
});

$('btn-create').addEventListener('click', async () => {
  $('create-error').textContent = '';
  const res = await socket.emitWithAck('host:create');
  if (res.ok) await watch(res.code);
  else {
    $('create-error').textContent =
      res.error === 'LOBBY_LIMIT' ? `The limit is ${GAME_RULES.MAX_LOBBIES} lobbies. Close one first.` : `Could not create a lobby: ${res.error}`;
  }
});

$('btn-home').addEventListener('click', goHome);

function renderSoundButton(): void {
  $('btn-sound').textContent = `Sound: ${sound.isMuted() ? 'off' : 'on'}`;
}
$('btn-sound').addEventListener('click', () => {
  sound.toggleMuted();
  renderSoundButton();
});
renderSoundButton();

$('btn-clear-board').addEventListener('click', async () => {
  if (!confirm('Delete all results from the leaderboard? This cannot be undone.')) return;
  const res = await socket.emitWithAck('host:clear-leaderboard');
  if (!res.ok) toast(`Could not clear the leaderboard: ${res.error}`);
});

$('btn-close').addEventListener('click', async () => {
  if (S && S.players.length > 0 && S.phase !== 'finished' && !confirm('Close this lobby and remove its players?')) return;
  const res = await socket.emitWithAck('host:close', { code: current ?? '' });
  if (!res.ok) toast(`Could not close: ${res.error}`);
});
