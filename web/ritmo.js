// Detector de ritmo en tiempo real.
//
// Analiza el audio a medida que llega por la red, que es *antes* de que
// suene (el margen del delay). Así cada golpe se detecta antes de oírse y
// las luces pueden dispararse justo a tiempo. Todo se fecha en muestras del
// stream; la página convierte "ahora" a la muestra que está sonando.
//
// Qué saca:
// - Flujo espectral (cuánto "aparece" de nuevo en el espectro) total y por
//   zonas: graves (bombo), medios (caja/palmas) y agudos (hi-hats).
// - Tempo por autocorrelación del flujo (8 s), con preferencia por ~120 BPM
//   y resistencia a confundir el doble o la mitad.
// - Beats con un PLL: un oscilador a ese tempo que se corrige con cada golpe
//   fuerte, y se re-ancla con un filtro peine si se pierde.
// - Compás: qué beat es el 1 (caja en 2 y 4, cambio de armonía en el 1).
// - Energía relativa a la canción, y estados: calma, groove, subiendo, drop.
// - Cambios de sección: golpes de impacto (drops) en el momento, y cambios
//   de timbre/energía entre compases.

const N = 1024;
const HOP = 512;
const NB = 40; // bandas logarítmicas para el flujo
const NV = 16; // bandas para las luces
const HIST = 2048; // cuadros de historia (~22 s)
const DELAY = 3; // cuadros de espera para confirmar un pico

const STATE_NAMES = ['calma', 'groove', 'subiendo', 'drop'];
// El golpe se detecta un poco después de que empieza (envolvente, filtro,
// cuadros): se corre el beat esto hacia atrás.
const BEAT_BIAS_S = 0.008;

function makeFFT(n) {
  const levels = Math.log2(n) | 0;
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float32Array(n / 2), sin = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
  }
  return (re, im) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half;
          const tr = re[b] * cos[k] - im[b] * sin[k];
          const ti = re[b] * sin[k] + im[b] * cos[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  };
}

const fft = makeFFT(N);
const hann = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));

function wrapHalf(x) {
  return x - Math.round(x);
}

export class Rhythm {
  constructor(rate = 48000) {
    this.reset(rate);
  }

  reset(rate) {
    this.rate = rate;
    this.fr = rate / HOP; // cuadros por segundo
    const RING = 1 << 17;
    this.ring = new Float32Array(RING);
    this.stamp = new Float64Array(RING).fill(-1);
    this.mask = RING - 1;
    this.next = null; // primera muestra del próximo cuadro
    this.newest = -1;
    this.frame = 0;
    this.re = new Float32Array(N);
    this.im = new Float32Array(N);

    // Bandas: índices de bins por banda.
    const binHz = rate / N;
    const lo = 30, hi = Math.min(16000, rate / 2 - binHz);
    this.bandK = [];
    this.bandHz = [];
    for (let b = 0; b < NB; b++) {
      const f0 = lo * Math.pow(hi / lo, b / NB), f1 = lo * Math.pow(hi / lo, (b + 1) / NB);
      const k0 = Math.max(1, Math.floor(f0 / binHz)), k1 = Math.max(k0, Math.ceil(f1 / binHz) - 1);
      this.bandK.push([k0, k1]);
      this.bandHz.push(Math.sqrt(f0 * f1));
    }
    this.prevL = new Float32Array(NB);
    this.L = new Float32Array(NB);

    // Graves en el dominio del tiempo: con la FFT de 1024 los graves caen
    // todos en uno o dos bins y "laten" de cuadro a cuadro. Un pasabajos de
    // 150 Hz y un seguidor de envolvente marcan el bombo mucho más limpio.
    this.lowPos = null;
    this.lowEnv = 0;
    this.lowHist = [0, 0];
    const w0 = (2 * Math.PI * 150) / rate, alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    this.lp = {
      b0: (1 - Math.cos(w0)) / 2 / a0, b1: (1 - Math.cos(w0)) / a0, b2: (1 - Math.cos(w0)) / 2 / a0,
      a1: (-2 * Math.cos(w0)) / a0, a2: (1 - alpha) / a0,
      s1: [0, 0], s2: [0, 0], // dos etapas (24 dB/oct)
    };
    this.envAtk = 1 - Math.exp(-1 / (0.002 * rate));
    this.envRel = 1 - Math.exp(-1 / (0.06 * rate));

    // Historia por cuadro
    this.hS = new Float64Array(HIST); // muestra central del cuadro
    this.hFlux = new Float32Array(HIST);
    this.hLow = new Float32Array(HIST);
    this.hMid = new Float32Array(HIST);
    this.hHigh = new Float32Array(HIST);
    this.hLoud = new Float32Array(HIST); // dB RMS
    this.hLowEnv = new Float32Array(HIST); // envolvente de graves (log)
    this.hCent = new Float32Array(HIST); // brillo 0..1
    this.hVis = new Float32Array(HIST * NV); // bandas para las luces 0..1
    this.hBands = new Float32Array(HIST * NB); // espectro (log) por cuadro
    this.visMax = new Float32Array(NV).fill(1e-3);

    // Tempo y beats
    this.bpm = 0;
    this.conf = 0;
    this.period = 0; // cuadros por beat
    this.phase = 0;
    this.candidate = null;
    this.combMiss = 0;
    this.beatN = 0;
    this.slot = new Float32Array(4);
    this.harm = new Float32Array(4);
    this.snr = new Float32Array(4);
    this.downSlot = 0;

    // Eventos (últimos, en muestras del stream)
    this.beats = [];
    this.hits = { kick: [], snare: [], hat: [], impact: [] };
    this.sections = [];
    this.beatInfo = []; // resumen por beat (para energía y secciones)
    this.loudRing = []; // sonoridad cada 4 cuadros, últimos ~60 s
    this.p20 = -40;
    this.p90 = -15;
    this.lastImpact = -1e9;
    this.state = 1;
    this.stateSince = 0;
    this.states = []; // cambios de estado fechados, para mostrarlos cuando suenan
    this.lastSectionBeat = -999;
    this.palette = 0;
    this.noveltyHist = [];
  }

  // Agrega audio (canales planares) que empieza en la muestra `s0`.
  push(s0, chans, rate) {
    if (rate !== this.rate) this.reset(rate);
    if (this.newest >= 0 && Math.abs(s0 - this.newest) > this.rate * 2) this.reset(rate);
    const a = chans[0], b = chans[1] || chans[0];
    const n = a.length;
    for (let i = 0; i < n; i++) {
      const s = s0 + i;
      const idx = s & this.mask;
      this.ring[idx] = (a[i] + b[i]) * 0.5;
      this.stamp[idx] = s;
    }
    if (s0 + n > this.newest) this.newest = s0 + n;
    if (this.next === null) this.next = s0;
    this.run();
  }

  run() {
    // Procesa los cuadros completos. Si falta un pedazo y ya llegó audio
    // bastante más nuevo, se da por perdido (cuenta como silencio).
    const late = this.rate * 0.08;
    while (this.next + N <= this.newest) {
      let complete = true;
      for (let i = 0; i < N; i += 64) {
        const s = this.next + i;
        if (this.stamp[s & this.mask] !== s) { complete = false; break; }
      }
      if (!complete && this.newest - (this.next + N) < late) break;
      this.analyze();
      this.next += HOP;
    }
  }

  analyze() {
    const re = this.re, im = this.im;
    let sq = 0;
    for (let i = 0; i < N; i++) {
      const s = this.next + i;
      const idx = s & this.mask;
      const v = this.stamp[idx] === s ? this.ring[idx] : 0;
      sq += v * v;
      re[i] = v * hann[i];
      im[i] = 0;
    }
    fft(re, im);
    const lowL = this.lowEnvelopeTo(this.next + N / 2);

    const f = this.frame % HIST;
    let flux = 0, low = 0, mid = 0, high = 0, num = 0, den = 0;
    for (let b = 0; b < NB; b++) {
      const [k0, k1] = this.bandK[b];
      let p = 0;
      for (let k = k0; k <= k1; k++) p += re[k] * re[k] + im[k] * im[k];
      const mag = Math.sqrt(p / (k1 - k0 + 1)) / (N / 4);
      this.L[b] = Math.log1p(1000 * mag);
    }
    for (let b = 0; b < NB; b++) {
      const L = this.L[b];
      // SuperFlux: contra el máximo de las bandas vecinas en el cuadro
      // anterior, así un sonido que cambia de tono (un bombo que baja, un
      // vibrato) no cuenta como golpe nuevo.
      const prev = Math.max(this.prevL[b], b > 0 ? this.prevL[b - 1] : 0, b < NB - 1 ? this.prevL[b + 1] : 0);
      const d = L - prev;
      const hz = this.bandHz[b];
      if (d > 0 && hz >= 150) {
        flux += d;
        if (hz < 2500) mid += d;
        else if (hz > 5000) high += d;
      }
      num += this.bandHz[b] * L;
      den += L;
    }
    this.prevL.set(this.L);
    this.hBands.set(this.L, f * NB);
    // Graves: contra el máximo de los dos cuadros anteriores (el ondular que
    // queda de la envolvente no cuenta como golpe).
    low = Math.max(0, lowL - Math.max(this.lowHist[0], this.lowHist[1])) * 4;
    this.lowHist[1] = this.lowHist[0];
    this.lowHist[0] = lowL;
    flux += low;
    // Bandas para las luces: promedio de NB/NV bandas, normalizado con un
    // máximo que decae lento (control automático de ganancia).
    for (let v = 0; v < NV; v++) {
      let acc = 0;
      const b0 = Math.floor((v * NB) / NV), b1 = Math.floor(((v + 1) * NB) / NV);
      for (let b = b0; b < b1; b++) acc += this.L[b];
      acc /= b1 - b0;
      this.visMax[v] = Math.max(acc, this.visMax[v] * 0.9995, 0.05);
      this.hVis[f * NV + v] = acc / this.visMax[v];
    }

    if (this.frame % 4 === 0) {
      this.loudRing.push(10 * Math.log10(sq / N + 1e-12));
      if (this.loudRing.length > 1400) this.loudRing.shift();
      if (this.frame % 64 === 0) this.updatePercentiles();
    }
    this.hS[f] = this.next + N / 2;
    this.hFlux[f] = flux;
    this.hLow[f] = low;
    this.hMid[f] = mid;
    this.hHigh[f] = high;
    this.hLoud[f] = 10 * Math.log10(sq / N + 1e-12);
    this.hLowEnv[f] = lowL;
    this.hCent[f] = den > 0 ? Math.log(num / den / 30) / Math.log(16000 / 30) : 0;
    this.frame++;

    // Primero avanza el oscilador hasta este cuadro; después se lo corrige
    // con los golpes (así la fase y el golpe se refieren al mismo instante).
    this.advanceBeat();
    this.detectHits();
    if (this.frame % 43 === 0) this.estimateTempo();
    if (this.frame % 172 === 0) this.reanchor();
  }

  // Lleva el pasabajos y la envolvente de graves hasta la muestra `end`.
  lowEnvelopeTo(end) {
    if (this.lowPos === null || end - this.lowPos > this.rate) this.lowPos = end - HOP;
    const lp = this.lp;
    for (let s = this.lowPos; s < end; s++) {
      const idx = s & this.mask;
      let x = this.stamp[idx] === s ? this.ring[idx] : 0;
      for (let k = 0; k < 2; k++) {
        const y = lp.b0 * x + lp.s1[k];
        lp.s1[k] = lp.b1 * x - lp.a1 * y + lp.s2[k];
        lp.s2[k] = lp.b2 * x - lp.a2 * y;
        x = y;
      }
      const p = x * x;
      this.lowEnv += (p - this.lowEnv) * (p > this.lowEnv ? this.envAtk : this.envRel);
    }
    this.lowPos = end;
    return Math.log1p(1000 * Math.sqrt(this.lowEnv));
  }

  // Valor de la historia `h` en el cuadro absoluto `i`.
  at(h, i) {
    return h[((i % HIST) + HIST) % HIST];
  }

  // Picos de flujo por zona, con umbral adaptativo (media + k·desvío de 1,5 s).
  detectHits() {
    const p = this.frame - 1 - DELAY;
    if (p < 130) return;
    const check = (h, k, name, minRel) => {
      const v = this.at(h, p);
      for (let j = -DELAY; j <= DELAY; j++) if (j && this.at(h, p + j) >= v && (j > 0 || this.at(h, p + j) > v)) return 0;
      let m = 0, m2 = 0;
      const W = 129;
      for (let j = 1; j <= W; j++) { const x = this.at(h, p - j); m += x; m2 += x * x; }
      m /= W;
      const sd = Math.sqrt(Math.max(0, m2 / W - m * m));
      const thr = m + k * sd + minRel;
      if (v <= thr) return 0;
      const strength = Math.min(3, (v - m) / (sd + 1e-6) / 3);
      if (name) this.addHit(name, this.at(this.hS, p), strength, v);
      return strength;
    };
    const kick = check(this.hLow, 1.6, 'kick', 0.15);
    check(this.hMid, 1.8, 'snare', 0.3);
    check(this.hHigh, 1.6, 'hat', 0.2);
    const all = check(this.hFlux, 1.5, null, 0.5);
    // El bombo marca el pulso; del resto solo los golpes muy marcados.
    if (kick) this.correctPhase(p, kick * 1.3);
    else if (all > 1.2) this.correctPhase(p, all);
    if (kick > 0.5) this.checkImpact(p);
  }

  addHit(name, s, strength, raw = 0) {
    const list = this.hits[name];
    list.push({ s, v: strength, raw });
    if (list.length > 32) list.shift();
  }

  // ---------------------------------------------------------------------------
  // Tempo

  estimateTempo() {
    const W = Math.min(this.frame - 1, Math.round(this.fr * 8));
    if (W < this.fr * 3) return;
    // Envolvente de inicios: flujo menos su media local, solo lo positivo.
    const o = new Float32Array(W);
    const end = this.frame - 1;
    const avgW = Math.round(this.fr * 0.25);
    let run = 0;
    for (let i = 0; i < W; i++) {
      const t = end - W + 1 + i;
      run += this.at(this.hFlux, t);
      if (i >= avgW) run -= this.at(this.hFlux, t - avgW);
      const mean = run / Math.min(i + 1, avgW);
      o[i] = Math.max(0, this.at(this.hFlux, t) - mean);
    }
    let energy = 0;
    for (let i = 0; i < W; i++) energy += o[i] * o[i];
    if (energy <= 1e-9) { this.conf *= 0.8; return; }
    const acf = (lag) => {
      const l0 = Math.floor(lag), fr = lag - l0;
      if (l0 + 1 >= W) return 0;
      let a = 0, b = 0;
      for (let i = l0 + 1; i < W; i++) {
        a += o[i] * o[i - l0];
        b += o[i] * o[i - l0 - 1];
      }
      return ((1 - fr) * a + fr * b) / energy;
    };
    const minLag = Math.floor((60 * this.fr) / 200), maxLag = Math.ceil((60 * this.fr) / 60);
    const scores = [];
    let best = -1, bestLag = 0;
    for (let L = minLag; L <= maxLag; L++) {
      const bpm = (60 * this.fr) / L;
      const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
      const s = prior * (acf(L) + 0.5 * acf(2 * L) + 0.33 * acf(3 * L));
      scores.push(s);
      if (s > best) { best = s; bestLag = L; }
    }
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    const conf = mean > 0 ? best / mean : 0;
    // Refinamiento parabólico
    const i = bestLag - minLag;
    let lag = bestLag;
    if (i > 0 && i < scores.length - 1) {
      const a = scores[i - 1], b = scores[i], c = scores[i + 1];
      const d = a - 2 * b + c;
      if (d < 0) lag += Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d));
    }
    const est = (60 * this.fr) / lag;
    this.conf = 0.7 * this.conf + 0.3 * conf;
    if (conf < 1.6) return; // sin ritmo claro
    // Histéresis: si el tempo actual sigue siendo casi tan periódico como el
    // mejor candidato (por ejemplo en una subida sin bombo, con hi-hats cada
    // vez más rápidos), se queda.
    if (this.bpm) {
      const cur = (60 * this.fr) / this.bpm;
      if (cur >= minLag && cur <= maxLag) {
        const prior = Math.exp(-0.5 * Math.pow(Math.log2(this.bpm / 120) / 0.9, 2));
        const curScore = prior * (acf(cur) + 0.5 * acf(2 * cur) + 0.33 * acf(3 * cur));
        if (curScore >= best * 0.87) {
          if (Math.abs(est / this.bpm - 1) < 0.04) this.adoptTempo(est);
          this.candidate = null;
          return;
        }
      }
    }
    this.adoptTempo(est);
  }

  adoptTempo(est) {
    if (!this.bpm) return this.setTempo(est, true);
    const r = est / this.bpm;
    if (Math.abs(r - 1) < 0.04) {
      // Mismo tempo: el período fino lo lleva el PLL; acá solo se guía de
      // a poco por si el PLL se fue.
      this.bpm = 0.9 * this.bpm + 0.1 * est;
      this.candidate = null;
      return;
    }
    // Otro tempo (o el doble/la mitad): hace falta que se repita.
    const c = this.candidate;
    if (c && Math.abs(est / c.bpm - 1) < 0.04) {
      c.n++;
      c.bpm = 0.7 * c.bpm + 0.3 * est;
      const octave = Math.abs(r - 2) < 0.08 || Math.abs(r - 0.5) < 0.04;
      if (c.n >= (octave ? 8 : 4)) this.setTempo(c.bpm, true);
    } else {
      this.candidate = { bpm: est, n: 1 };
    }
  }

  // Tempo fino: el del PLL (la autocorrelación solo lo encamina).
  get tempo() {
    return this.period ? (60 * this.fr) / this.period : 0;
  }

  setTempo(bpm, reanchor) {
    this.bpm = bpm;
    this.period = (60 * this.fr) / bpm;
    this.candidate = null;
    if (reanchor) this.reanchor(true);
  }

  // ---------------------------------------------------------------------------
  // Beats

  advanceBeat() {
    if (!this.period) return;
    this.phase += 1 / this.period;
    if (this.phase >= 1) {
      this.phase -= 1;
      // El beat cayó entre el cuadro anterior y este.
      const f = (this.frame - 1) % HIST;
      const s = this.hS[f] - this.phase * this.period * HOP - BEAT_BIAS_S * this.rate;
      this.emitBeat(s);
    }
  }

  // Corrige el PLL con un golpe detectado en el cuadro `p`.
  correctPhase(p, strength) {
    if (!this.period || this.conf < 1.6) return;
    const back = (this.frame - 1 - p) / this.period;
    const e = wrapHalf(this.phase - back);
    if (Math.abs(e) > 0.2) return;
    // Campana: lo que cae cerca del beat corrige; lo que cae lejos, casi nada.
    const w = Math.min(1, strength / 1.5) * Math.exp(-((e / 0.07) ** 2));
    this.phase -= 0.1 * e * w;
    this.period *= 1 + 0.02 * e * w;
    // El PLL ajusta fino, pero sin alejarse más de un 3 % del tempo medido.
    const nominal = (60 * this.fr) / this.bpm;
    this.period = Math.max(nominal * 0.97, Math.min(nominal * 1.03, this.period));
  }

  // Filtro peine: dónde caen los beats según los últimos 6 s de golpes.
  reanchor(force = false) {
    if (!this.period) return;
    const P = this.period;
    const end = this.frame - 1;
    const K = Math.max(2, Math.floor((this.fr * 6) / P));
    if (end < P * K) return;
    let best = -1, bestOff = 0;
    for (let off = 0; off < P; off += 0.5) {
      let sc = 0, w = 1;
      for (let k = 0; k < K; k++) {
        const t = end - off - k * P;
        const t0 = Math.floor(t), fr = t - t0;
        const lowV = (1 - fr) * this.at(this.hLow, t0) + fr * this.at(this.hLow, t0 + 1);
        const allV = (1 - fr) * this.at(this.hFlux, t0) + fr * this.at(this.hFlux, t0 + 1);
        sc += w * (lowV + 0.3 * allV);
        w *= 0.92;
      }
      if (sc > best) { best = sc; bestOff = off; }
    }
    const combPhase = bestOff / P; // fracción de beat desde el último beat
    const d = wrapHalf(combPhase - this.phase);
    if (force || Math.abs(d) > 0.15) {
      this.combMiss++;
      if (force || this.combMiss >= 2) {
        this.phase = ((combPhase % 1) + 1) % 1;
        this.combMiss = 0;
      }
    } else {
      this.combMiss = 0;
    }
  }

  emitBeat(s) {
    const n = this.beatN++;
    const prev = this.beats[this.beats.length - 1];
    // Resumen del beat que terminó: energía, timbre, bombo y caja.
    if (prev) this.summarizeBeat(prev, s);
    const slot = n % 4;
    const inBar = (slot - this.downSlot + 4) % 4;
    const beat = { s, n, inBar, strength: this.peakNear(this.hFlux, s) };
    this.beats.push(beat);
    if (this.beats.length > 32) this.beats.shift();
    this.updateState(beat);
  }

  // Máximo de `h` cerca de la muestra `s` (±2 cuadros).
  peakNear(h, s) {
    const f = this.frameOf(s);
    let m = 0;
    for (let j = -2; j <= 2; j++) m = Math.max(m, this.at(h, f + j));
    return m;
  }

  frameOf(s) {
    const last = this.frame - 1;
    return Math.round(last - (this.at(this.hS, last) - s) / HOP);
  }

  summarizeBeat(beat, sEnd) {
    const f0 = this.frameOf(beat.s), f1 = Math.max(f0 + 1, this.frameOf(sEnd));
    let loud = 0, hat = 0;
    const vis = new Float32Array(NV);
    const spec = new Float32Array(NB);
    for (let f = f0; f < f1; f++) {
      const fi = ((f % HIST) + HIST) % HIST;
      loud += Math.pow(10, this.hLoud[fi] / 10);
      hat += this.hHigh[fi];
      for (let v = 0; v < NV; v++) vis[v] += this.hVis[fi * NV + v];
      for (let b = 0; b < NB; b++) spec[b] += this.hBands[fi * NB + b];
    }
    const n = f1 - f0;
    for (let v = 0; v < NV; v++) vis[v] /= n;
    for (let b = 0; b < NB; b++) spec[b] /= n;
    const info = {
      n: beat.n,
      s: beat.s,
      loud: 10 * Math.log10(loud / n + 1e-12),
      hat: hat / n,
      kick: this.peakNear(this.hLow, beat.s),
      snare: Math.min(this.peakNear(this.hMid, beat.s), 2 * this.peakNear(this.hHigh, beat.s)),
      vis,
      spec,
    };
    this.beatInfo.push(info);
    if (this.beatInfo.length > 128) this.beatInfo.shift();
    this.updateDownbeat(info);
  }

  // El 1 del compás: la caja suele caer en 2 y 4, y la armonía cambia en el 1.
  updateDownbeat(info) {
    const bi = this.beatInfo;
    if (bi.length < 2) return;
    const prev = bi[bi.length - 2];
    // Cambio de armonía: correlación entre el espectro de 150 Hz a 4 kHz de
    // este beat y el del anterior (los acordes viven ahí).
    if (!this.harmBands) {
      this.harmBands = [];
      for (let b = 0; b < NB; b++) if (this.bandHz[b] > 150 && this.bandHz[b] < 4000) this.harmBands.push(b);
    }
    let ma = 0, mb = 0;
    for (const b of this.harmBands) { ma += info.spec[b]; mb += prev.spec[b]; }
    ma /= this.harmBands.length;
    mb /= this.harmBands.length;
    let dot = 0, na = 0, nb = 0;
    for (const b of this.harmBands) {
      const x = info.spec[b] - ma, y = prev.spec[b] - mb;
      dot += x * y; na += x * x; nb += y * y;
    }
    const change = 1 - dot / Math.sqrt(na * nb + 1e-12);
    const slot = info.n % 4;
    this.harm[slot] += 0.15 * (change - this.harm[slot]);
    this.snr[slot] += 0.15 * (info.snare - this.snr[slot]);
    // Para cada candidato a "1": armonía que cambia en el 1 y caja en 2 y 4.
    let best = 0, bestScore = -Infinity;
    const harmMean = (this.harm[0] + this.harm[1] + this.harm[2] + this.harm[3]) / 4 + 1e-6;
    const snrMean = (this.snr[0] + this.snr[1] + this.snr[2] + this.snr[3]) / 4 + 1e-6;
    for (let d = 0; d < 4; d++) {
      const h = this.harm[d] / harmMean;
      const back = (this.snr[(d + 1) % 4] + this.snr[(d + 3) % 4] - this.snr[d] - this.snr[(d + 2) % 4]) / snrMean;
      const score = h + 0.5 * back;
      this.slot[d] = score;
      if (score > bestScore) { bestScore = score; best = d; }
    }
    if (best !== this.downSlot && bestScore > this.slot[this.downSlot] + 0.25) this.downSlot = best;
  }

  // ---------------------------------------------------------------------------
  // Energía, estados y secciones

  updatePercentiles() {
    // Solo cuenta lo que suena (el silencio no define el piso de la canción).
    const v = this.loudRing.filter((x) => x > -70).sort((a, b) => a - b);
    if (v.length < 40) return;
    this.p20 = v[Math.floor(v.length * 0.2)];
    this.p90 = v[Math.floor(v.length * 0.9)];
  }

  energyNorm(loud) {
    return Math.max(0, Math.min(1.3, (loud - this.p20) / Math.max(4, this.p90 - this.p20)));
  }

  updateState(beat) {
    const bi = this.beatInfo;
    if (bi.length < 8) return;
    const last = bi[bi.length - 1];
    // Energía del beat contra los beats del tema (promedios por beat, no
    // cuadros sueltos, que tienen los picos de cada bombo).
    const lv = bi.map((b) => b.loud).sort((a, b) => a - b);
    const lo = lv[Math.floor(lv.length * 0.2)], hi = lv[Math.floor(lv.length * 0.9)];
    const e = Math.max(0, Math.min(1.3, (last.loud - lo) / Math.max(4, hi - lo)));
    // Tendencia de los últimos 8 beats (dB por beat)
    const k = 8;
    let sx = 0, sy = 0, sxy = 0, sxx = 0;
    for (let i = 0; i < k; i++) {
      const y = bi[bi.length - k + i].loud;
      sx += i; sy += y; sxy += i * y; sxx += i * i;
    }
    const slope = (k * sxy - sx * sy) / (k * sxx - sx * sx);
    // Referencias del propio tema: qué es "un bombo" y "hi-hats" acá.
    const p90 = (key) => {
      const v = bi.map((b) => b[key]).sort((a, b) => a - b);
      return v[Math.floor(v.length * 0.9)];
    };
    // Pisos absolutos: al principio del tema todavía no hay referencia y el
    // ruido no tiene que contar como bombo.
    const kickRef = Math.max(4, p90("kick")), hatRef = Math.max(0.05, p90('hat'));
    let kicks = 0, hats = 0, hatsBefore = 0;
    for (let i = 1; i <= 8; i++) kicks += bi[bi.length - i].kick > 0.35 * kickRef ? 1 : 0;
    // También los golpes de bombo detectados en ese lapso, caigan o no justo
    // en el beat (recién después de un drop el tempo todavía se está enganchando).
    const since = bi[bi.length - 8].s;
    const hits = this.hits.kick.filter((h) => h.s >= since && h.raw > 0.35 * kickRef).length;
    kicks = Math.max(kicks, Math.min(8, hits));
    for (let i = 1; i <= 4; i++) hats += bi[bi.length - i].hat / hatRef;
    for (let i = 5; i <= 8; i++) hatsBefore += bi[bi.length - i].hat / hatRef;
    const drums = kicks >= 3 || hats > 1.2;
    const rising = (slope > 0.3 || hats > hatsBefore * 1.3 + 0.2) && kicks < 4;

    let next = this.state;
    if (this.state === 3) {
      // Sale del drop cuando se va el bombo, se van los hi-hats o baja mucho
      // la energía (pero un drop dura al menos dos compases).
      if (this.beatN - this.stateSince < 8) next = 3;
      else if (kicks <= 2) next = rising ? 2 : drums ? 1 : 0;
      else if (hats < 0.5) next = drums ? 1 : 0;
      else if (e < 0.5) next = 1;
    } else if (rising) {
      next = 2;
    } else if (!drums) {
      next = 0;
    } else if (kicks >= 5 && e > 0.75 && (this.state === 2 || this.state === 0)) {
      next = 3;
    } else if (kicks >= 3) {
      next = this.state === 2 && kicks < 5 ? 2 : 1;
    }
    // Un estado nuevo tiene que repetirse dos beats seguidos (si no, parpadea).
    if (next !== this.state) {
      this.pendingState = this.pendingState === next ? next : next;
      this.pendingCount = this.pendingState === this.lastPending ? (this.pendingCount || 0) + 1 : 1;
      this.lastPending = next;
    } else {
      this.pendingCount = 0;
      this.lastPending = null;
    }
    if (next !== this.state && this.pendingCount >= 2 && this.beatN - this.stateSince >= 2) {
      const from = this.state;
      this.setState(next, beat.s);
      // Entrar en drop o en calma es un cambio de sección (si no hubo un
      // impacto recién, que ya lo marcó).
      const recent = this.beatN - this.lastSectionBeat < 8;
      if (!recent && (next === 3 || (next === 0 && from !== 0))) this.newSection(beat.s, next === 3 ? 'drop' : 'calma');
    }
    if (beat.inBar === 0) this.checkNovelty(beat);
  }

  // Cambio de timbre/energía entre el último compás y los dos anteriores.
  checkNovelty(beat) {
    const bi = this.beatInfo;
    if (bi.length < 12) return;
    const avg = (from, to) => {
      const v = new Float32Array(NV);
      let l = 0;
      for (let i = from; i < to; i++) {
        const b = bi[bi.length - 1 - i];
        for (let j = 0; j < NV; j++) v[j] += b.vis[j];
        l += b.loud;
      }
      for (let j = 0; j < NV; j++) v[j] /= to - from;
      return { v, l: l / (to - from) };
    };
    const a = avg(0, 4), b = avg(4, 12);
    let dot = 0, na = 0, nb = 0;
    for (let j = 0; j < NV; j++) { dot += a.v[j] * b.v[j]; na += a.v[j] ** 2; nb += b.v[j] ** 2; }
    const dist = 1 - dot / Math.sqrt(na * nb + 1e-12) + Math.abs(a.l - b.l) / 12;
    const h = this.noveltyHist;
    const mean = h.length ? h.reduce((x, y) => x + y, 0) / h.length : dist;
    const sd = h.length > 3 ? Math.sqrt(h.reduce((x, y) => x + (y - mean) ** 2, 0) / h.length) : 0.05;
    h.push(dist);
    if (h.length > 32) h.shift();
    if (dist > Math.max(0.06, mean + 2 * sd) && this.beatN - this.lastSectionBeat >= 16) {
      this.newSection(beat.s, 'cambio');
    }
  }

  // Golpe de impacto: un inicio con mucha más energía que los compases previos.
  checkImpact(p) {
    // Un drop es la entrada del bombo y el bajo: los graves saltan muy por
    // encima de sus picos de los 3 s anteriores (percentil 90), y además el
    // tema suena fuerte. En un drop ya andando, cada bombo es como el
    // anterior y no cuenta.
    const W = Math.round(this.fr * 3);
    if (p < W + 8) return;
    const prev = [];
    for (let j = 1 + DELAY; j <= W; j++) prev.push(this.at(this.hLowEnv, p - j));
    prev.sort((a, b) => a - b);
    const ref = prev[Math.floor(prev.length * 0.9)];
    let peak = 0, loud = -200;
    for (let j = 0; j <= DELAY; j++) {
      peak = Math.max(peak, this.at(this.hLowEnv, p + j));
      loud = Math.max(loud, this.at(this.hLoud, p + j));
    }
    const s = this.at(this.hS, p);
    const inDrop = this.state === 3 && this.beatN - this.stateSince < 32;
    // 0,8 en escala log ≈ 7 dB más de graves.
    if (peak - ref > 0.8 && this.energyNorm(loud) > 0.6 && s - this.lastImpact > this.rate * 8 && !inDrop) {
      this.lastImpact = s;
      this.addHit('impact', s, 3);
      this.setState(3, s);
      this.newSection(s, 'drop');
    }
  }

  setState(state, s) {
    this.state = state;
    this.stateSince = this.beatN;
    this.states.push({ s, state });
    if (this.states.length > 16) this.states.shift();
  }

  newSection(s, kind) {
    // Dos cambios casi juntos (el compás nuevo y el golpe del drop) son uno
    // solo: si no, la paleta cambiaría dos veces seguidas.
    const prev = this.sections[this.sections.length - 1];
    if (prev && this.beatN - this.lastSectionBeat < 4) {
      if (kind === 'drop') {
        prev.kind = 'drop';
        prev.s = Math.min(prev.s, s);
      }
      return;
    }
    this.lastSectionBeat = this.beatN;
    this.palette++;
    this.sections.push({ s, kind, palette: this.palette });
    if (this.sections.length > 8) this.sections.shift();
  }

  // ---------------------------------------------------------------------------
  // Lo que necesitan las luces en la muestra `s` (la que está sonando).

  snapshot(s) {
    const sr = this.rate;
    const lastBefore = (list) => {
      for (let i = list.length - 1; i >= 0; i--) if (list[i].s <= s) return list[i];
      return null;
    };
    const beat = lastBefore(this.beats);
    const ages = [];
    for (let i = this.beats.length - 1; i >= 0 && ages.length < 4; i--) {
      if (this.beats[i].s <= s) ages.push((s - this.beats[i].s) / sr);
    }
    const hitAge = (name) => {
      const h = lastBefore(this.hits[name]);
      return h ? { age: (s - h.s) / sr, v: h.v } : { age: 99, v: 0 };
    };
    const section = lastBefore(this.sections);
    const st = lastBefore(this.states);
    // Cuadro más cercano a `s` para el espectro y la energía.
    let vis = null, loud = -90, cent = 0.5;
    if (this.frame > 0) {
      const f = Math.max(this.frame - HIST + 1, Math.min(this.frame - 1, this.frameOf(s)));
      const fi = ((f % HIST) + HIST) % HIST;
      vis = this.hVis.subarray(fi * NV, fi * NV + NV);
      loud = this.hLoud[fi];
      cent = this.hCent[fi];
    }
    const beatLen = this.bpm ? 60 / this.bpm : 0.5;
    const beatAge = beat ? (s - beat.s) / sr : 99;
    return {
      bpm: this.tempo,
      confident: this.conf >= 1.6 && this.bpm > 0,
      beatPhase: beat ? Math.min(1, beatAge / beatLen) : 0,
      beatAge,
      beatAges: ages,
      inBar: beat ? beat.inBar : 0,
      barPhase: beat ? (beat.inBar + Math.min(1, beatAge / beatLen)) / 4 : 0,
      kick: hitAge('kick'),
      snare: hitAge('snare'),
      hat: hitAge('hat'),
      impact: hitAge('impact'),
      energy: this.energyNorm(loud),
      loud,
      bright: cent,
      vis,
      state: STATE_NAMES[st ? st.state : 1],
      section: section ? { kind: section.kind, palette: section.palette, age: (s - section.s) / sr } : { kind: 'inicio', palette: 0, age: 99 },
      lead: (this.newest - s) / sr,
    };
  }
}
