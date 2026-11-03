// Corre el detector de ritmo sobre un WAV y muestra, cada 2 s, el tempo, el
// estado y la energía; al final, los golpes y las secciones. Sirve para ver
// cómo se comporta con un tema real (por ejemplo uno grabado con grabar.mjs).
//   node tools/analizar.mjs tema.wav
import { readFileSync } from 'node:fs';
import { Rhythm } from '../web/ritmo.js';

const file = process.argv[2];
if (!file) {
  console.log('uso: node tools/analizar.mjs tema.wav');
  process.exit(1);
}
const b = readFileSync(file);
let off = 12, fmt = null, data = null;
while (off + 8 <= b.length) {
  const id = b.toString('ascii', off, off + 4), len = b.readUInt32LE(off + 4);
  if (id === 'fmt ') fmt = { channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
  if (id === 'data') data = b.subarray(off + 8, off + 8 + len);
  off += 8 + len + (len & 1);
}
if (!fmt || !data || fmt.bits !== 16) {
  console.log('Hace falta un WAV PCM de 16 bits.');
  process.exit(1);
}
const ch = fmt.channels, SR = fmt.rate;
const pcm = new Int16Array(data.buffer, data.byteOffset, data.length / 2);
const n = pcm.length / ch;
const L = new Float32Array(n), R = new Float32Array(n);
for (let i = 0; i < n; i++) {
  L[i] = pcm[i * ch] / 32768;
  R[i] = pcm[i * ch + (ch > 1 ? 1 : 0)] / 32768;
}

const r = new Rhythm(SR);
const names = { calma: 'calma', groove: 'groove', subiendo: 'SUBIENDO', drop: 'DROP' };
let next = 2;
for (let s = 0; s < n; s += 256) {
  r.push(s, [L.subarray(s, s + 256), R.subarray(s, s + 256)], SR);
  if (s / SR >= next) {
    next += 2;
    const snap = r.snapshot(s);
    const bar = '█'.repeat(Math.round(Math.min(1.2, snap.energy) * 20));
    console.log(
      `${String(Math.round(s / SR)).padStart(4)} s  ${snap.confident ? `${snap.bpm.toFixed(1).padStart(6)} BPM ${snap.meter}/4` : '     — BPM    '}  ` +
        `${names[snap.state].padEnd(8)}  ancho ${String(Math.round(snap.width * 100)).padStart(3)}%  ${bar}`,
    );
  }
}
console.log('\nsecciones:', r.sections.map((x) => `${x.kind} ${(x.s / SR).toFixed(1)} s`).join(' · ') || '—');
