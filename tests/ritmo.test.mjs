// Prueba del detector de ritmo con música sintética de tempo conocido.
//   node tests/ritmo.test.mjs
import { Rhythm } from '../web/ritmo.js';

const SR = 48000;

// Misma música que la fuente de prueba: acordes, bajo, bombo en cada negra,
// hi-hat a contratiempo. Los acordes cambian cada compás (4 beats).
function synth(bpm, seconds, { quietUntil = 0, offset = 0, arrangement = false } = {}) {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  const beat = 60 / bpm;
  const chords = [[220, 261.63, 329.63], [174.61, 220, 261.63], [196, 261.63, 329.63], [196, 246.94, 293.66]];
  const roots = [110, 87.31, 65.41, 98];
  const ph = new Float64Array(8);
  let lp = 0, hp = 0, seed = 7;
  const white = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  for (let i = 0; i < n; i++) {
    const t = i / SR - offset;
    if (t < 0) continue;
    const pos = t / beat;
    const inBeat = (pos % 1) * beat;
    const bar = Math.floor(pos / 4) % 4;
    let pad = 0;
    chords[bar].forEach((f, k) => {
      for (const [j, det] of [[0, 0.997], [1, 1.003]]) {
        const idx = k * 2 + j;
        ph[idx] = (ph[idx] + (f * det) / SR) % 1;
        pad += 2 * ph[idx] - 1;
      }
    });
    lp += (pad - lp) * 0.08;
    ph[6] = (ph[6] + roots[bar] / SR) % 1;
    const bass = Math.sin(2 * Math.PI * ph[6]) * 0.28 * (0.4 + 0.6 * Math.exp(-inBeat * 3));
    const kf = 45 + 110 * Math.exp(-inBeat * 25);
    ph[7] = (ph[7] + kf / SR) % 1;
    const kick = Math.sin(2 * Math.PI * ph[7]) * Math.exp(-inBeat * 9) * 0.55;
    const off = ((pos + 0.5) % 1) * beat;
    hp = white() - hp * 0.2;
    const hat = hp * Math.exp(-off * 40) * 0.12;
    const quiet = t < quietUntil;
    if (arrangement) {
      // Igual que `unisono-fuente --tema`: intro 8 compases, subida 8, drop 16, break 8.
      const barF = (pos / 4) % 40;
      if (barF < 8) { out[i] = lp * 0.09 * 0.7; continue; }
      if (barF < 16) {
        const k = (barF - 8) / 8;
        const div = k < 0.5 ? 2 : k < 0.85 ? 4 : 8;
        const sub = (((pos * div) % 1) / div) * beat;
        out[i] = lp * 0.09 * 0.8 + hp * Math.exp(-sub * 60) * 0.12 * (0.6 + k) + white() * k * k * 0.2;
        continue;
      }
      if (barF >= 32) { out[i] = lp * 0.09 * 0.8 + bass; continue; }
    }
    out[i] = quiet ? lp * 0.09 * 0.15 : lp * 0.09 + bass + kick + hat * 0.8;
  }
  return out;
}

function feed(r, x, chunk = 175) {
  for (let s = 0; s < x.length; s += chunk) {
    const part = x.subarray(s, Math.min(x.length, s + chunk));
    r.push(s, [part, part], SR);
  }
}

let failed = 0;
const check = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FALLA'} ${msg}`);
  if (!ok) failed++;
};

for (const bpm of [92, 112, 128, 140, 174]) {
  const x = synth(bpm, 40);
  const r = new Rhythm(SR);
  feed(r, x);
  const beat = 60 / bpm;
  // Fase: distancia de cada beat detectado al bombo más cercano (últimos 20 s).
  const errs = r.beats.filter((b) => b.s > SR * 20).map((b) => {
    const t = b.s / SR;
    const k = Math.round(t / beat);
    return (t - k * beat) * 1000;
  });
  const med = errs.sort((a, b) => a - b)[errs.length >> 1];
  const worst = Math.max(...errs.map(Math.abs));
  check(Math.abs(r.tempo - bpm) < 0.5, `${bpm} BPM → detectado ${r.tempo.toFixed(2)} BPM`);
  check(Math.abs(med) < 15 && worst < 40, `   beats sobre el bombo: mediana ${med.toFixed(1)} ms, peor ${worst.toFixed(1)} ms`);
  // Compás: el 1 tiene que caer en el cambio de acorde (beats múltiplos de 4).
  const ones = r.beats.filter((b) => b.s > SR * 20 && b.inBar === 0).map((b) => Math.round(b.s / SR / beat) % 4);
  const right = ones.filter((k) => k === 0).length;
  check(right >= ones.length * 0.75, `   el 1 del compás: ${right}/${ones.length} bien`);
}

// Drop: 16 s casi en silencio (solo el pad, bajito) y después todo de golpe.
{
  const x = synth(124, 32, { quietUntil: 16 });
  const r = new Rhythm(SR);
  feed(r, x);
  const impact = r.hits.impact.map((h) => h.s / SR);
  const drop = r.sections.find((s) => s.kind === 'drop');
  check(drop && Math.abs(drop.s / SR - 16) < 0.15, `drop en 16 s → detectado en ${drop ? (drop.s / SR).toFixed(3) : '—'} s (impactos: ${impact.map((t) => t.toFixed(2)).join(', ')})`);
  const snap = r.snapshot(SR * 30);
  check(snap.state === 'drop' || snap.state === 'groove', `   estado después del drop: ${snap.state}`);
}

// Tema con secciones: el tempo se mantiene en la subida y el break, y los
// estados siguen la forma del tema.
{
  const bpm = 112, bar = (4 * 60) / bpm;
  const x = synth(bpm, bar * 80, { arrangement: true }); // dos vueltas
  const r = new Rhythm(SR);
  const at = {};
  const marks = { subida: bar * 55, drop: bar * 66, break: bar * 74, intro2: bar * 46 };
  for (let s = 0; s < x.length; s += 175) {
    const p = x.subarray(s, Math.min(x.length, s + 175));
    r.push(s, [p, p], SR);
    for (const [k, t] of Object.entries(marks)) if (!at[k] && s / SR >= t) at[k] = { ...r.snapshot(s), tempo: r.tempo };
  }
  const drops = r.sections.filter((s) => s.kind === 'drop').map((s) => (s.s / SR / bar).toFixed(2));
  check(drops.some((b) => Math.abs(b - 56) < 0.1), `drop en el compás 56 → detectados en ${drops.join(', ')}`);
  for (const [k, snap] of Object.entries(at)) console.log(`      ${k}: ${snap.tempo.toFixed(1)} BPM, estado ${snap.state}`);
  check(Math.abs(at.subida.tempo - bpm) < 1 && Math.abs(at.break.tempo - bpm) < 1, '   el tempo se mantiene en la subida y el break');
  check(at.subida.state === 'subiendo', `   en la subida: ${at.subida.state}`);
  check(at.drop.state === 'drop', `   en el drop: ${at.drop.state}`);
  check(at.break.state === 'calma' || at.break.state === 'groove', `   en el break: ${at.break.state}`);
}

// Vals (3/4): bombo en el 1, acordes que cambian cada compás.
{
  const bpm = 120, beat = 60 / bpm, n = SR * 60;
  const x = new Float32Array(n);
  const chords = [[220, 277.2, 329.6], [196, 246.9, 293.7], [174.6, 220, 261.6], [164.8, 207.7, 246.9]];
  const ph = new Float64Array(4);
  let kph = 0, seed = 11;
  const white = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  for (let i = 0; i < n; i++) {
    const t = i / SR, pos = t / beat, inB = (pos % 1) * beat;
    const barI = Math.floor(pos / 3) % 4, inBar = Math.floor(pos) % 3;
    let pad = 0;
    chords[barI].forEach((f, k) => { ph[k] = (ph[k] + f / SR) % 1; pad += Math.sin(2 * Math.PI * ph[k]); });
    kph = (kph + (50 + 100 * Math.exp(-inB * 25)) / SR) % 1;
    const kick = inBar === 0 ? Math.sin(2 * Math.PI * kph) * Math.exp(-inB * 9) * 0.5 : 0;
    const chk = inBar !== 0 ? white() * Math.exp(-inB * 30) * 0.15 : 0;
    x[i] = pad * 0.08 * (inBar === 0 ? 1 : 0.7) + kick + chk;
  }
  const r = new Rhythm(SR);
  feed(r, x);
  const ones = r.beats.filter((b) => b.s > SR * 40 && b.inBar === 0).map((b) => Math.round(b.s / SR / beat) % 3);
  check(r.meter === 3, `vals: compás ${r.meter}/4 a ${r.tempo.toFixed(1)} BPM`);
  check(ones.filter((k) => k === 0).length >= ones.length * 0.75, `   el 1 del vals: ${ones.filter((k) => k === 0).length}/${ones.length}`);
}

// Silencio: no tiene que inventar beats.
{
  const r = new Rhythm(SR);
  feed(r, new Float32Array(SR * 10));
  check(r.beats.length === 0, `silencio: ${r.beats.length} beats`);
}

process.exit(failed ? 1 : 0);
