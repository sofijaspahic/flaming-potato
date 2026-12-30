import { store } from './net';

/**
 * Laptop sounds, generated with the Web Audio API (no audio files).
 * Browsers only allow sound after the first click or key press on the page.
 */

const K_MUTED = 'vk.muted';
/** Pause between ticks for heat 0–3. Follows the visible heat only, so it does not reveal the hidden fuse. */
const TICK_MS = [900, 600, 380, 220] as const;
const CRACKING_TICK_MS = 110;

let ctx: AudioContext | null = null;
let muted = store.get(K_MUTED) === '1';
/** Current pause between ticks; null = no ticking. */
let tickMs: number | null = null;
let tickTimer: ReturnType<typeof setTimeout> | undefined;
let tock = false;

function unlock(): void {
  ctx ??= new AudioContext();
  if (ctx.state === 'suspended') void ctx.resume();
}
addEventListener('pointerdown', unlock);
addEventListener('keydown', unlock);

const ready = (): AudioContext | null => (!muted && ctx?.state === 'running' ? ctx : null);

interface Tone {
  type?: OscillatorType;
  from: number;
  to?: number;
  volume: number;
  length: number;
  delay?: number;
}

function tone({ type = 'sine', from, to = from, volume, length, delay = 0 }: Tone): void {
  const ac = ready();
  if (!ac) return;
  const start = ac.currentTime + delay;
  const osc = new OscillatorNode(ac, { type, frequency: from });
  const gain = new GainNode(ac, { gain: volume });
  osc.frequency.setValueAtTime(from, start);
  osc.frequency.exponentialRampToValueAtTime(to, start + length);
  gain.gain.setValueAtTime(volume, start);
  gain.gain.exponentialRampToValueAtTime(0.001, start + length);
  osc.connect(gain).connect(ac.destination);
  osc.start(start);
  osc.stop(start + length);
}

function noise(filter: BiquadFilterType, from: number, to: number, volume: number, length: number): void {
  const ac = ready();
  if (!ac) return;
  const buffer = ac.createBuffer(1, Math.ceil(ac.sampleRate * length), ac.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const src = new AudioBufferSourceNode(ac, { buffer });
  const biquad = new BiquadFilterNode(ac, { type: filter, frequency: from });
  const gain = new GainNode(ac, { gain: volume });
  biquad.frequency.exponentialRampToValueAtTime(to, ac.currentTime + length);
  gain.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + length);
  src.connect(biquad).connect(gain).connect(ac.destination);
  src.start();
}

function tick(): void {
  if (tickMs === null) return;
  tock = !tock;
  tone({ type: 'triangle', from: tock ? 1250 : 950, to: 500, volume: 0.35, length: 0.05 });
  tickTimer = setTimeout(tick, tickMs);
}

export const sound = {
  /** Ticks faster as the potato heats up. */
  startTicking(heat: number, cracking: boolean): void {
    const next = cracking ? CRACKING_TICK_MS : (TICK_MS[heat] ?? TICK_MS[0]);
    if (next === tickMs) return;
    tickMs = next;
    clearTimeout(tickTimer);
    tick();
  },
  stopTicking(): void {
    tickMs = null;
    clearTimeout(tickTimer);
  },
  boom(): void {
    noise('lowpass', 1800, 60, 0.9, 1.3);
    tone({ from: 130, to: 28, volume: 0.9, length: 1 });
  },
  /** A player is out because of wrong answers. */
  fail(): void {
    tone({ type: 'sawtooth', from: 320, to: 90, volume: 0.22, length: 0.5 });
  },
  throwPotato(): void {
    noise('bandpass', 500, 2600, 0.45, 0.28);
  },
  win(): void {
    [523, 659, 784, 1047].forEach((from, i) => tone({ type: 'triangle', from, volume: 0.35, length: i === 3 ? 0.7 : 0.18, delay: i * 0.14 }));
  },
  isMuted: () => muted,
  toggleMuted(): void {
    muted = !muted;
    store.set(K_MUTED, muted ? '1' : '0');
  },
};
