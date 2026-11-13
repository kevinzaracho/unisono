// Analizador de espectro estilo FabFilter Pro-Q, con herramientas de
// estéreo para mezclar: la curva principal es lo mono (Mid, L+R) y, con
// "Estéreo", se suma la curva Side (L−R: lo que solo está a los costados),
// un goniómetro y el medidor de correlación (si se va a negativo, hay cosas
// que se cancelan al escuchar en mono).
//
// Eje de frecuencias logarítmico (20 Hz – 20 kHz), escala en dB con
// inclinación de 4,5 dB/octava (como Pro-Q: así una mezcla típica se ve
// pareja), caída suave, retención de picos y medidores de salida. Lo que se
// dibuja está atrasado lo mismo que la latencia de salida, así coincide con
// lo que se escucha y no con lo que se está calculando.
//
// Tiene dos fuentes: mientras se está escuchando, la salida del reproductor
// (AnalyserNode); si no (sin apretar Escuchar, o en pausa), el audio que
// llega por la red, analizado acá con la misma ventana y escala, en el punto
// que estaría sonando.

import { makeFFT } from './ritmo.js';

const F_MIN = 20;
const F_MAX = 20000;
const DB_TOP = 0;
const DB_BOTTOM = -90;
const TILT_DB_OCT = 4.5;
// Corrimiento para que una mezcla normal quede en la parte de arriba.
const OFFSET_DB = 22;
const RELEASE_DB_S = 34;
const HOLD_S = 1.2;
const HOLD_FALL_DB_S = 20;
const METER_W = 30;
const SNAPSHOTS = 40;
const FFT_SIZE = 8192;
const BINS = FFT_SIZE / 2;

// Lo mismo que hace AnalyserNode: ventana de Blackman, |X|/N y dB.
const fft = makeFFT(FFT_SIZE);
const blackman = Float32Array.from({ length: FFT_SIZE }, (_, i) => {
  const x = (2 * Math.PI * i) / FFT_SIZE;
  return 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
});
const fftRe = new Float32Array(FFT_SIZE), fftIm = new Float32Array(FFT_SIZE);

function spectrumDb(out) {
  fftIm.fill(0);
  fft(fftRe, fftIm);
  for (let k = 0; k < BINS; k++) {
    const m = Math.hypot(fftRe[k], fftIm[k]) / FFT_SIZE;
    out[k] = 20 * Math.log10(m + 1e-12);
  }
}

const FREQ_LABELS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function fmtFreq(f) {
  if (f >= 1000) return `${(f / 1000).toFixed(f >= 10000 ? 1 : 2)} kHz`;
  return `${f.toFixed(f >= 100 ? 0 : 1)} Hz`;
}

function noteName(f) {
  const n = Math.round(12 * Math.log2(f / 440)) + 57;
  return `${NOTE_NAMES[((n % 12) + 12) % 12]}${Math.floor(n / 12)}`;
}

export class Analyzer {
  // `feed(now)` da el audio de la red que estaría sonando en `now`:
  // { L, R, stamp, mask, end, rate } (anillos del detector de ritmo; `end` es
  // la muestra que suena) o null si no hay.
  constructor(canvas, getLatencyMs, feed) {
    this.canvas = canvas;
    this.ctx = null;
    this.getLatencyMs = getLatencyMs;
    this.feed = feed;
    this.rate = 48000;
    this.mode = 'curve';
    this.stereo = true;
    this.corr = 1;
    this.width = 0;

    this.snaps = Array.from({ length: SNAPSHOTS }, () => ({
      t: -Infinity,
      ok: false,
      rate: 48000,
      spec: new Float32Array(BINS),
      side: new Float32Array(BINS),
      tdL: new Float32Array(1024),
      tdR: new Float32Array(1024),
      peak: [0, 0],
      rms: [0, 0],
    }));
    this.snapIdx = 0;

    this.meter = [
      { peak: -120, rms: -120, hold: -120, holdT: 0 },
      { peak: -120, rms: -120, hold: -120, holdT: 0 },
    ];
    this.hover = null;
    this.raf = 0;
    this.last = 0;
    this.layout();
    new ResizeObserver(() => this.layout()).observe(canvas);
    canvas.addEventListener('pointermove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.hover = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    canvas.addEventListener('pointerleave', () => (this.hover = null));
  }

  // Conecta la salida del reproductor: mientras el contexto corre, se
  // analiza eso (lo que de verdad suena).
  attach(ctx, source) {
    this.ctx = ctx;
    this.an = ctx.createAnalyser();
    this.an.fftSize = FFT_SIZE;
    this.an.smoothingTimeConstant = 0;
    this.an.minDecibels = -160;
    this.an.maxDecibels = 0;
    source.connect(this.an);
    const split = ctx.createChannelSplitter(2);
    source.connect(split);
    this.meterAn = [0, 1].map((c) => {
      const a = ctx.createAnalyser();
      a.fftSize = 2048;
      split.connect(a, c);
      return a;
    });
    this.timeBuf = new Float32Array(2048);
    // Side = (L − R) / 2
    const gl = ctx.createGain(), gr = ctx.createGain(), side = ctx.createGain();
    gl.gain.value = 0.5;
    gr.gain.value = -0.5;
    split.connect(gl, 0);
    split.connect(gr, 1);
    gl.connect(side);
    gr.connect(side);
    this.anSide = ctx.createAnalyser();
    this.anSide.fftSize = FFT_SIZE;
    this.anSide.smoothingTimeConstant = 0;
    this.anSide.minDecibels = -160;
    this.anSide.maxDecibels = 0;
    side.connect(this.anSide);
  }

  setMode(mode) {
    this.mode = mode;
    this.layout();
  }

  setStereo(on) {
    this.stereo = on;
  }

  start() {
    if (this.raf) return;
    const loop = (t) => {
      this.raf = requestAnimationFrame(loop);
      this.frame(t);
    };
    this.raf = requestAnimationFrame(loop);
  }

  // Geometría: columnas de frecuencia y qué bins del FFT cubre cada una.
  layout() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.plotW = w - METER_W - 34;
    this.plotH = h - 22;

    const binHz = this.rate / FFT_SIZE;
    const nb = BINS;
    const bands = [];
    if (this.mode === 'bars') {
      // Bandas de 1/6 de octava.
      const step = Math.pow(2, 1 / 6);
      for (let f = F_MIN * Math.pow(2, 1 / 12); f < F_MAX; f *= step) {
        bands.push({ lo: f / Math.pow(2, 1 / 12), hi: f * Math.pow(2, 1 / 12), f });
      }
    } else {
      const cols = Math.max(32, Math.floor(this.plotW / 2));
      for (let i = 0; i <= cols; i++) {
        const x0 = ((i - 0.5) / cols) * this.plotW, x1 = ((i + 0.5) / cols) * this.plotW;
        bands.push({ lo: this.freqAt(x0), hi: this.freqAt(x1), f: this.freqAt((i / cols) * this.plotW) });
      }
    }
    for (const b of bands) {
      b.k0 = Math.max(1, Math.floor(b.lo / binHz));
      b.k1 = Math.min(nb - 1, Math.ceil(b.hi / binHz));
      b.kf = Math.min(nb - 1.001, b.f / binHz);
      b.interp = b.k1 - b.k0 <= 1;
      b.tilt = TILT_DB_OCT * Math.log2(b.f / 1000) + OFFSET_DB;
      b.x = this.xAt(b.f);
      b.x0 = this.xAt(b.lo);
      b.x1 = this.xAt(b.hi);
    }
    this.bands = bands;
    this.level = new Float32Array(bands.length).fill(DB_BOTTOM - 10);
    this.sideLevel = new Float32Array(bands.length).fill(DB_BOTTOM - 10);
    this.hold = new Float32Array(bands.length).fill(DB_BOTTOM - 10);
    this.holdT = new Float32Array(bands.length);
    this.target = new Float32Array(bands.length);
    this.drawGrid();
  }

  xAt(f) {
    return (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * this.plotW;
  }

  freqAt(x) {
    return F_MIN * Math.pow(F_MAX / F_MIN, x / this.plotW);
  }

  yAt(db) {
    const t = (DB_TOP - db) / (DB_TOP - DB_BOTTOM);
    return Math.max(0, Math.min(1, t)) * this.plotH;
  }

  drawGrid() {
    const dpr = this.dpr;
    const grid = document.createElement('canvas');
    grid.width = this.canvas.width;
    grid.height = this.canvas.height;
    const g = grid.getContext('2d');
    g.scale(dpr, dpr);
    const bg = g.createLinearGradient(0, 0, 0, this.h);
    bg.addColorStop(0, '#17181d');
    bg.addColorStop(1, '#101115');
    g.fillStyle = bg;
    g.fillRect(0, 0, this.w, this.h);

    g.lineWidth = 1;
    for (let dec = 10; dec <= 10000; dec *= 10) {
      for (let m = 1; m <= 9; m++) {
        const f = dec * m;
        if (f < F_MIN || f > F_MAX) continue;
        const x = Math.round(this.xAt(f)) + 0.5;
        g.strokeStyle = m === 1 ? 'rgba(255,255,255,0.085)' : 'rgba(255,255,255,0.035)';
        g.beginPath();
        g.moveTo(x, 0);
        g.lineTo(x, this.plotH);
        g.stroke();
      }
    }
    g.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    g.textBaseline = 'middle';
    for (let db = DB_TOP; db >= DB_BOTTOM; db -= 10) {
      const y = Math.round(this.yAt(db)) + 0.5;
      g.strokeStyle = 'rgba(255,255,255,0.045)';
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(this.plotW, y);
      g.stroke();
      g.fillStyle = 'rgba(255,255,255,0.38)';
      g.textAlign = 'right';
      g.fillText(db === 0 ? '0' : String(db), this.plotW + 30, Math.max(7, Math.min(this.plotH - 6, y)));
    }
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    for (const f of FREQ_LABELS) {
      const x = this.xAt(f);
      const label = f >= 1000 ? `${f / 1000}k` : String(f);
      g.fillStyle = 'rgba(255,255,255,0.42)';
      g.fillText(label, Math.max(10, Math.min(this.plotW - 12, x)), this.h - 6);
    }
    this.grid = grid;
  }

  capture(now) {
    const snap = this.snaps[this.snapIdx];
    this.snapIdx = (this.snapIdx + 1) % SNAPSHOTS;
    if (this.ctx && this.ctx.state === 'running') {
      this.captureLive(snap, now);
    } else {
      const f = this.feed ? this.feed(now) : null;
      snap.ok = !!f;
      // Ya está en el punto que suena: no hay latencia que esperar.
      snap.t = now;
      if (f) this.captureFeed(snap, f);
    }
  }

  captureLive(snap, now) {
    snap.ok = true;
    snap.rate = this.ctx.sampleRate;
    this.an.getFloatFrequencyData(snap.spec);
    if (this.stereo) this.anSide.getFloatFrequencyData(snap.side);
    for (let c = 0; c < 2; c++) {
      this.meterAn[c].getFloatTimeDomainData(this.timeBuf);
      (c === 0 ? snap.tdL : snap.tdR).set(this.timeBuf.subarray(1024));
      let peak = 0, sum = 0;
      for (const v of this.timeBuf) {
        const a = Math.abs(v);
        if (a > peak) peak = a;
        sum += v * v;
      }
      snap.peak[c] = peak;
      snap.rms[c] = Math.sqrt(sum / this.timeBuf.length);
    }
    // Lo que el analizador ve ahora va a sonar dentro de la latencia de salida.
    const lat = Math.max(0, Math.min(1500, this.getLatencyMs() || 0));
    snap.t = now + lat;
  }

  captureFeed(snap, f) {
    const { L, R, stamp, mask } = f;
    const start = f.end - FFT_SIZE;
    snap.rate = f.rate;
    // Mid = (L + R) / 2, como la mezcla a mono de AnalyserNode.
    for (let i = 0; i < FFT_SIZE; i++) {
      const s = start + i, idx = s & mask;
      fftRe[i] = stamp[idx] === s ? (L[idx] + R[idx]) * 0.5 * blackman[i] : 0;
    }
    spectrumDb(snap.spec);
    if (this.stereo) {
      for (let i = 0; i < FFT_SIZE; i++) {
        const s = start + i, idx = s & mask;
        fftRe[i] = stamp[idx] === s ? (L[idx] - R[idx]) * 0.5 * blackman[i] : 0;
      }
      spectrumDb(snap.side);
    }
    for (let c = 0; c < 2; c++) {
      const ring = c === 0 ? L : R, td = c === 0 ? snap.tdL : snap.tdR;
      let peak = 0, sum = 0;
      for (let i = 0; i < 2048; i++) {
        const s = f.end - 2048 + i, idx = s & mask;
        const v = stamp[idx] === s ? ring[idx] : 0;
        if (i >= 1024) td[i - 1024] = v;
        const a = Math.abs(v);
        if (a > peak) peak = a;
        sum += v * v;
      }
      snap.peak[c] = peak;
      snap.rms[c] = Math.sqrt(sum / 2048);
    }
  }

  pick(now) {
    let best = null;
    for (const s of this.snaps) {
      if (s.t <= now && (!best || s.t > best.t)) best = s;
    }
    return best;
  }

  setPaused(paused) {
    this.paused = paused;
    if (!paused) this.layout();
  }

  frame(now) {
    if (!this.bands || this.paused) return;
    const dt = Math.min(0.1, this.last ? (now - this.last) / 1000 : 0.016);
    this.last = now;
    this.capture(now);
    const snap = this.pick(now);
    const running = !!snap && snap.ok;
    if (running && snap.rate !== this.rate) {
      // Otra frecuencia de muestreo: cambian los bins de cada banda.
      this.rate = snap.rate;
      this.layout();
    }

    // Nivel objetivo de cada banda.
    const bands = this.bands;
    const target = this.target;
    for (let i = 0; i < bands.length; i++) {
      const b = bands[i];
      let db;
      if (!snap || !running) {
        db = -200;
      } else if (b.interp) {
        const k = Math.floor(b.kf), fr = b.kf - k;
        db = snap.spec[k] * (1 - fr) + snap.spec[k + 1] * fr;
      } else {
        let p = 0;
        for (let k = b.k0; k <= b.k1; k++) p += Math.pow(10, snap.spec[k] / 10);
        db = 10 * Math.log10(p / (b.k1 - b.k0 + 1) + 1e-30);
        if (this.mode === 'bars') db += 10 * Math.log10(b.k1 - b.k0 + 1) * 0.5;
      }
      target[i] = db + b.tilt;
    }
    // Suavizado leve entre columnas vecinas (la curva de Pro-Q es suave).
    if (this.mode === 'curve') {
      let prev = target[0];
      for (let i = 1; i < target.length - 1; i++) {
        const cur = target[i];
        target[i] = 0.25 * prev + 0.5 * cur + 0.25 * target[i + 1];
        prev = cur;
      }
    }
    // Balística: sube rápido, baja suave; picos retenidos.
    for (let i = 0; i < bands.length; i++) {
      const t = target[i];
      if (t > this.level[i]) this.level[i] += (t - this.level[i]) * 0.65;
      else this.level[i] = Math.max(t, this.level[i] - RELEASE_DB_S * dt);
      if (this.level[i] >= this.hold[i]) {
        this.hold[i] = this.level[i];
        this.holdT[i] = now;
      } else if (now - this.holdT[i] > HOLD_S * 1000) {
        this.hold[i] = Math.max(this.level[i], this.hold[i] - HOLD_FALL_DB_S * dt);
      }
    }
    if (this.stereo && this.mode === 'curve') {
      for (let i = 0; i < bands.length; i++) {
        const b = bands[i];
        let db = -200;
        if (snap && running) {
          if (b.interp) {
            const k = Math.floor(b.kf), fr = b.kf - k;
            db = snap.side[k] * (1 - fr) + snap.side[k + 1] * fr;
          } else {
            let p = 0;
            for (let k = b.k0; k <= b.k1; k++) p += Math.pow(10, snap.side[k] / 10);
            db = 10 * Math.log10(p / (b.k1 - b.k0 + 1) + 1e-30);
          }
        }
        const t = db + b.tilt;
        this.sideLevel[i] = t > this.sideLevel[i] ? this.sideLevel[i] + (t - this.sideLevel[i]) * 0.65 : Math.max(t, this.sideLevel[i] - RELEASE_DB_S * dt);
      }
    }
    if (snap && running) {
      let ll = 0, rr = 0, lr = 0;
      for (let i = 0; i < 1024; i++) {
        const l = snap.tdL[i], r = snap.tdR[i];
        ll += l * l; rr += r * r; lr += l * r;
      }
      const c = ll * rr > 1e-12 ? lr / Math.sqrt(ll * rr) : 1;
      const sideE = (ll + rr - 2 * lr) / 4, midE = (ll + rr + 2 * lr) / 4;
      const w = midE + sideE > 1e-9 ? sideE / (midE + sideE) : 0;
      const k = 1 - Math.exp(-dt * 4);
      this.corr += (c - this.corr) * k;
      this.width += (w - this.width) * k;
    }
    this.updateMeters(snap, now, dt);
    this.draw(now, snap);
  }

  updateMeters(snap, now, dt) {
    for (let c = 0; c < 2; c++) {
      const m = this.meter[c];
      const pk = snap && snap.ok ? 20 * Math.log10(snap.peak[c] + 1e-9) : -120;
      const rms = snap && snap.ok ? 20 * Math.log10(snap.rms[c] + 1e-9) : -120;
      m.peak = pk > m.peak ? pk : Math.max(pk, m.peak - 26 * dt);
      m.rms = rms > m.rms ? m.rms + (rms - m.rms) * 0.5 : Math.max(rms, m.rms - 20 * dt);
      if (pk >= m.hold) {
        m.hold = pk;
        m.holdT = now;
      } else if (now - m.holdT > 1500) {
        m.hold = Math.max(pk, m.hold - 15 * dt);
      }
    }
  }

  draw(now, snap) {
    const g = this.canvas.getContext('2d');
    const dpr = this.dpr;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(this.grid, 0, 0);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.save();
    g.beginPath();
    g.rect(0, 0, this.plotW, this.plotH);
    g.clip();
    if (this.mode === 'bars') this.drawBars(g);
    else this.drawCurve(g);
    if (this.stereo && this.mode === 'curve') this.drawSide(g);
    if (this.stereo) this.drawGonio(g, snap);
    g.restore();
    this.drawMeters(g);
    this.drawHover(g);
  }

  drawCurve(g) {
    const b = this.bands, lv = this.level, H = this.plotH;
    const pts = b.map((band, i) => [band.x, this.yAt(lv[i])]);
    const path = (close) => {
      g.beginPath();
      if (close) g.moveTo(pts[0][0], H + 2);
      g.lineTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length - 1; i++) {
        const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
        g.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
      }
      const last = pts[pts.length - 1];
      g.lineTo(last[0], last[1]);
      if (close) {
        g.lineTo(last[0], H + 2);
        g.closePath();
      }
    };
    const fill = g.createLinearGradient(0, 0, 0, H);
    fill.addColorStop(0, 'rgba(120,178,255,0.55)');
    fill.addColorStop(0.45, 'rgba(84,132,220,0.28)');
    fill.addColorStop(1, 'rgba(50,80,150,0.04)');
    path(true);
    g.fillStyle = fill;
    g.fill();

    g.save();
    g.shadowColor = 'rgba(130,190,255,0.7)';
    g.shadowBlur = 8;
    path(false);
    g.strokeStyle = 'rgba(205,228,255,0.95)';
    g.lineWidth = 1.3;
    g.stroke();
    g.restore();

    // Retención de picos
    g.beginPath();
    for (let i = 0; i < b.length; i++) {
      const y = this.yAt(this.hold[i]);
      if (i === 0) g.moveTo(b[i].x, y);
      else g.lineTo(b[i].x, y);
    }
    g.strokeStyle = 'rgba(255,214,140,0.28)';
    g.lineWidth = 1;
    g.stroke();
  }

  // Curva Side: lo que hay solo a los costados (L−R), en ámbar.
  drawSide(g) {
    const b = this.bands, H = this.plotH;
    g.beginPath();
    let pen = false;
    for (let i = 0; i < b.length; i++) {
      const y = this.yAt(this.sideLevel[i]);
      if (y >= H) { pen = false; continue; }
      if (pen) g.lineTo(b[i].x, y);
      else g.moveTo(b[i].x, y);
      pen = true;
    }
    g.strokeStyle = 'rgba(242,182,60,0.85)';
    g.lineWidth = 1.2;
    g.stroke();
    g.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
    g.textAlign = 'left';
    g.fillStyle = 'rgba(205,228,255,0.8)';
    g.fillText('Mid', 14, 52);
    g.fillStyle = 'rgba(242,182,60,0.9)';
    g.fillText('Side', 44, 52);
  }

  // Goniómetro (L/R a 45°, mono = vertical) y correlación.
  drawGonio(g, snap) {
    // Arriba a la derecha: ahí los agudos casi nunca llegan.
    const size = Math.min(120, this.plotH * 0.4);
    const x0 = this.plotW - size - 12, y0 = 48;
    const cx = x0 + size / 2, cy = y0 + size / 2;
    g.fillStyle = 'rgba(8,9,12,0.55)';
    g.beginPath();
    g.roundRect(x0, y0, size, size + 30, 8);
    g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.08)';
    g.beginPath();
    g.moveTo(cx, y0 + 6); g.lineTo(cx, y0 + size - 6); // M
    g.moveTo(x0 + 6, cy); g.lineTo(x0 + size - 6, cy); // S
    g.moveTo(cx - size * 0.35, cy - size * 0.35); g.lineTo(cx + size * 0.35, cy + size * 0.35); // L
    g.moveTo(cx + size * 0.35, cy - size * 0.35); g.lineTo(cx - size * 0.35, cy + size * 0.35); // R
    g.stroke();
    g.fillStyle = 'rgba(255,255,255,0.3)';
    g.font = '9px -apple-system, BlinkMacSystemFont, sans-serif';
    g.textAlign = 'center';
    g.fillText('L', cx - size * 0.38, cy - size * 0.38);
    g.fillText('R', cx + size * 0.38, cy - size * 0.38);
    if (snap && snap.ok) {
      let peak = 0.02;
      for (let i = 0; i < 1024; i++) peak = Math.max(peak, Math.abs(snap.tdL[i]), Math.abs(snap.tdR[i]));
      const scale = (size * 0.42) / peak;
      g.fillStyle = 'rgba(160,210,255,0.35)';
      for (let i = 0; i < 1024; i += 2) {
        const l = snap.tdL[i], r = snap.tdR[i];
        const x = cx + (r - l) * Math.SQRT1_2 * scale;
        const y = cy - (l + r) * Math.SQRT1_2 * scale;
        g.fillRect(x, y, 1.4, 1.4);
      }
    }
    // Correlación: −1 (fase invertida) … +1 (mono)
    const by = y0 + size + 6, bx = x0 + 10, bw = size - 20;
    g.fillStyle = 'rgba(255,255,255,0.08)';
    g.fillRect(bx, by, bw, 4);
    const c = Math.max(-1, Math.min(1, this.corr));
    const mx = bx + ((c + 1) / 2) * bw;
    g.fillStyle = c < 0 ? '#ff6b6b' : c < 0.3 ? '#ffc14d' : '#4ad68a';
    g.fillRect(mx - 2, by - 2, 4, 8);
    g.fillStyle = 'rgba(255,255,255,0.6)';
    g.font = '10px -apple-system, BlinkMacSystemFont, sans-serif';
    g.fillText(`corr ${c.toFixed(2)} · ancho ${Math.round(this.width * 100)}%`, cx, by + 18);
  }

  drawBars(g) {
    const H = this.plotH;
    const fill = g.createLinearGradient(0, 0, 0, H);
    fill.addColorStop(0, 'rgba(255,200,110,0.95)');
    fill.addColorStop(0.35, 'rgba(120,178,255,0.85)');
    fill.addColorStop(1, 'rgba(60,95,170,0.35)');
    g.fillStyle = fill;
    for (let i = 0; i < this.bands.length; i++) {
      const b = this.bands[i];
      const x0 = b.x0 + 1, w = Math.max(1, b.x1 - b.x0 - 2);
      const y = this.yAt(this.level[i]);
      if (y >= H) continue;
      const r = Math.min(3, w / 2);
      g.beginPath();
      g.moveTo(x0, H);
      g.lineTo(x0, y + r);
      g.quadraticCurveTo(x0, y, x0 + r, y);
      g.lineTo(x0 + w - r, y);
      g.quadraticCurveTo(x0 + w, y, x0 + w, y + r);
      g.lineTo(x0 + w, H);
      g.closePath();
      g.fill();
    }
    g.fillStyle = 'rgba(255,236,200,0.85)';
    for (let i = 0; i < this.bands.length; i++) {
      const b = this.bands[i];
      const y = this.yAt(this.hold[i]);
      if (y >= H - 1) continue;
      g.fillRect(b.x0 + 1, y - 2, Math.max(1, b.x1 - b.x0 - 2), 2);
    }
  }

  drawMeters(g) {
    const x0 = this.w - METER_W + 6;
    const bw = 8, gap = 3, H = this.plotH;
    const y = (db) => Math.max(0, Math.min(1, -db / 60)) * H;
    for (let c = 0; c < 2; c++) {
      const m = this.meter[c];
      const x = x0 + c * (bw + gap);
      g.fillStyle = 'rgba(255,255,255,0.05)';
      g.fillRect(x, 0, bw, H);
      const grad = g.createLinearGradient(0, H, 0, 0);
      grad.addColorStop(0, '#2f7a57');
      grad.addColorStop(0.7, '#4ad68a');
      grad.addColorStop(0.9, '#ffc14d');
      grad.addColorStop(1, '#ff6b6b');
      g.fillStyle = grad;
      g.globalAlpha = 0.45;
      g.fillRect(x, y(m.peak), bw, H - y(m.peak));
      g.globalAlpha = 1;
      g.fillRect(x + 2, y(m.rms), bw - 4, H - y(m.rms));
      g.fillStyle = m.hold > -0.5 ? '#ff6b6b' : 'rgba(255,255,255,0.75)';
      g.fillRect(x, y(m.hold), bw, 1.5);
    }
    const peak = Math.max(this.meter[0].hold, this.meter[1].hold);
    g.fillStyle = 'rgba(255,255,255,0.5)';
    g.font = '10px -apple-system, BlinkMacSystemFont, sans-serif';
    g.textAlign = 'center';
    g.fillText(peak < -99 ? '-∞' : peak.toFixed(1), x0 + bw + gap / 2, this.h - 6);
  }

  drawHover(g) {
    const hv = this.hover;
    if (!hv || hv.x > this.plotW || hv.y > this.plotH) return;
    const f = this.freqAt(hv.x);
    // Nivel de la curva en esa frecuencia
    let i = 0;
    while (i < this.bands.length - 1 && this.bands[i + 1].x <= hv.x) i++;
    const db = this.level[i];
    g.strokeStyle = 'rgba(255,255,255,0.18)';
    g.beginPath();
    g.moveTo(Math.round(hv.x) + 0.5, 0);
    g.lineTo(Math.round(hv.x) + 0.5, this.plotH);
    g.stroke();
    const text = `${fmtFreq(f)}  ${noteName(f)}${db > DB_BOTTOM ? `  ${db.toFixed(0)} dB` : ''}`;
    g.font = '12px -apple-system, BlinkMacSystemFont, sans-serif';
    const tw = g.measureText(text).width + 14;
    const x = Math.min(hv.x + 10, this.plotW - tw - 4);
    const y = Math.max(6, hv.y - 30);
    g.fillStyle = 'rgba(20,21,26,0.92)';
    g.strokeStyle = 'rgba(255,255,255,0.12)';
    g.beginPath();
    g.roundRect(x, y, tw, 22, 5);
    g.fill();
    g.stroke();
    g.fillStyle = '#e8eaee';
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillText(text, x + 7, y + 11.5);
    g.textBaseline = 'alphabetic';
  }
}
