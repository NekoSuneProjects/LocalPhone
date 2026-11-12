// Generates every LocalPhone sound from scratch (pure synthesis = no copyright issues).
//   node tools/gen-sounds.ts
// Writes app sounds to app/assets/sounds/ (48 kHz) and hold music for FreeSWITCH
// to freeswitch/sounds/music/{8000,16000,48000}/ (point local_stream "moh" there).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

type Gen = (t: number) => number; // t in seconds -> sample -1..1

function wav(samples: Float32Array, rate: number): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function render(seconds: number, gen: Gen, rate = 48000): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) out[i] = gen(i / rate);
  // 5 ms fade in/out to avoid clicks
  const f = Math.round(rate * 0.005);
  for (let i = 0; i < f && i < out.length; i++) { out[i]! *= i / f; out[out.length - 1 - i]! *= i / f; }
  return out;
}

const sine = (f: number, t: number) => Math.sin(2 * Math.PI * f * t);
const dual = (a: number, b: number, t: number) => 0.5 * (sine(a, t) + sine(b, t));
/** Envelope for a plucked/bell note starting at t0. */
const pluck = (t: number, t0: number, decay = 3) => (t < t0 ? 0 : Math.exp(-(t - t0) * decay));
const note = (n: number) => 440 * 2 ** ((n - 69) / 12); // MIDI -> Hz

const sounds: Record<string, [number, Gen]> = {
  // Ringtones (person being called)
  'ringtone_classic': [4, (t) => { const c = t % 2; return (c < 1 && (c % 0.1) < 0.05 ? 0.6 : 0) * dual(1000, 1250, t); }],
  'ringtone_chime': [3, (t) => {
    const notes = [76, 79, 83, 88];
    return 0.5 * notes.reduce((s, n, k) => s + pluck(t, k * 0.25, 2.5) * sine(note(n), t), 0);
  }],
  'ringtone_pulse': [3, (t) => { const c = t % 1.5; return c < 0.6 ? 0.5 * sine(880, t) * (0.5 + 0.5 * sine(8, t)) : 0; }],
  // Ringback (caller hears while it rings)
  'ringback_us': [6, (t) => (t % 6 < 2 ? 0.4 * dual(440, 480, t) : 0)],
  'ringback_gb': [3, (t) => { const c = t % 3; return (c < 0.4 || (c >= 0.6 && c < 1)) ? 0.4 * dual(400, 450, t) : 0; }],
  'busy': [3, (t) => (t % 1 < 0.5 ? 0.4 * dual(480, 620, t) : 0)],
  'not_in_service': [1.2, (t) => (t < 0.274 ? sine(913.8, t) : t < 0.548 ? sine(1370.6, t) : t < 0.928 ? sine(1776.7, t) : 0) * 0.4],
  'call_waiting': [1.2, (t) => ((t < 0.3) || (t > 0.6 && t < 0.9) ? 0.35 * sine(440, t) : 0)],
  'connect': [0.25, (t) => 0.4 * pluck(t, 0, 12) * (t < 0.1 ? sine(1200, t) : sine(1600, t))],
  'hangup': [0.35, (t) => 0.4 * pluck(t, 0, 10) * (t < 0.15 ? sine(900, t) : sine(600, t))],
  'message': [0.6, (t) => 0.5 * (pluck(t, 0, 8) * sine(note(84), t) + pluck(t, 0.12, 8) * sine(note(88), t))],
  'voicemail': [0.9, (t) => 0.5 * [72, 76, 79].reduce((s, n, k) => s + pluck(t, k * 0.15, 6) * sine(note(n), t), 0)],
  'emergency_warning': [1.5, (t) => (t % 0.5 < 0.25 ? 0.5 * dual(480, 620, t) : 0)],
};

// DTMF keypad tones (standard frequency pairs)
const ROWS = [697, 770, 852, 941];
const COLS = [1209, 1336, 1477];
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
KEYS.forEach((k, i) => {
  const name = k === '*' ? 'star' : k === '#' ? 'pound' : k;
  sounds[`dtmf_${name}`] = [0.15, (t) => 0.45 * dual(ROWS[Math.floor(i / 3)]!, COLS[i % 3]!, t)];
});

const appDir = join(root, 'app', 'assets', 'sounds');
mkdirSync(appDir, { recursive: true });
for (const [name, [secs, gen]] of Object.entries(sounds)) writeFileSync(join(appDir, `${name}.wav`), wav(render(secs, gen), 48000));

// Hold music: a gentle 32-bar chord progression with a soft arpeggio (original, generated).
const prog = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]]; // Am F C G
const bpm = 84;
const beat = 60 / bpm;
const holdLen = prog.length * 4 * beat * 4; // 4 loops
const hold: Gen = (t) => {
  const bar = Math.floor(t / (4 * beat)) % prog.length;
  const chord = prog[bar]!;
  const inBar = t % (4 * beat);
  const pad = chord.reduce((s, n) => s + 0.12 * sine(note(n), t), 0) * (0.8 + 0.2 * sine(0.25, t));
  const step = Math.floor(inBar / (beat / 2));
  const arpNote = chord[step % 3]! + 12 + (step % 4 === 3 ? 12 : 0);
  const arp = 0.18 * pluck(inBar, step * (beat / 2), 4) * sine(note(arpNote), t);
  const bass = 0.2 * pluck(inBar % (2 * beat), 0, 1.5) * sine(note(chord[0]! - 12), t);
  return pad + arp + bass;
};
for (const rate of [8000, 16000, 48000]) {
  const dir = join(root, 'freeswitch', 'sounds', 'music', String(rate));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'localphone-hold.wav'), wav(render(holdLen, hold, rate), rate));
}
writeFileSync(join(appDir, 'hold_music.wav'), wav(render(holdLen, hold, 48000), 48000));

console.log(`Generated ${Object.keys(sounds).length + 1} app sounds in app/assets/sounds and hold music in freeswitch/sounds/music`);
