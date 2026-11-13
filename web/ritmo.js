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
// Cuadros que se espera para decidir si un golpe es un drop (~90 ms).
const IMPACT_WAIT = 8;

export function makeFFT(n) {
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

// Espectro fino para las luces: FFT de 4096 (85 ms) cada dos cuadros, 128
// bandas logarítmicas por canal, de 30 Hz a 16 kHz.
const NL = 4096;
export const VBANDS = 128;
const VHIST = 512; // cuadros guardados del espectro visual (~6 s)
const fftL = makeFFT(NL);
const hannL = Float32Array.from({ length: NL }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / NL));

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
    this.ring = new Float32Array(RING); // mono (L+R)/2
    this.ringL = new Float32Array(RING);
    this.ringR = new Float32Array(RING);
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
    // Espectro visual por canal y medidas estéreo por cuadro.
    this.vL = new Float32Array(VHIST * VBANDS);
    this.vR = new Float32Array(VHIST * VBANDS);
    this.vMax = new Float32Array(VBANDS).fill(0.5);
    this.vFrame = new Int32Array(VHIST).fill(-1);
    this.vLast = -1;
    this.reL = new Float32Array(NL);
    this.imL = new Float32Array(NL);
    this.hWidth = new Float32Array(HIST); // energía de los costados / total (0..1)
    this.hCorr = new Float32Array(HIST); // correlación L/R (−1..1)
    this.hBal = new Float32Array(HIST); // balance (−1 izquierda .. 1 derecha)
    const vbin = rate / NL;
    this.vPos = new Float32Array(VBANDS); // bin (fraccionario) del centro de cada banda
    this.vLo = new Int32Array(VBANDS);
    this.vHi = new Int32Array(VBANDS);
    for (let b = 0; b < VBANDS; b++) {
      const f0 = 30 * Math.pow(16000 / 30, b / VBANDS), f1 = 30 * Math.pow(16000 / 30, (b + 1) / VBANDS);
      this.vPos[b] = Math.sqrt(f0 * f1) / vbin;
      this.vLo[b] = Math.max(1, Math.round(f0 / vbin));
      this.vHi[b] = Math.max(this.vLo[b], Math.round(f1 / vbin) - 1);
    }
    this.visMax = new Float32Array(NV).fill(1e-3);

    // Tempo y beats
    this.bpm = 0;
    this.conf = 0;
    this.period = 0; // cuadros por beat
    this.phase = 0;
    this.candidate = null;
    this.combMiss = 0;
    this.metricVotes = { bpm: 0, n: 0 };
    this.beatN = 0;
    this.slot = new Float32Array(4);
    this.harm = new Float32Array(4);
    this.snr = new Float32Array(4);
    this.downSlot = 0;
    this.meter = 4; // tiempos por compás (4 o 3)
    this.meterVotes = 0;
    this.accents = [];

    // Eventos (últimos, en muestras del stream)
    this.beats = [];
    this.hits = { kick: [], snare: [], hat: [], impact: [] };
    this.sections = [];
    this.beatInfo = []; // resumen por beat (para energía y secciones)
    this.loudRing = []; // sonoridad cada 4 cuadros, últimos ~60 s
    this.subRing = []; // envolvente de graves, ídem
    this.sub15 = 2;
    this.sub90 = 6;
    this.p20 = -40;
    this.p90 = -15;
    this.lastImpact = -1e9;
    this.lastBigImpact = -1e9;
    this.pendingImpact = null;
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
      this.ringL[idx] = a[i];
      this.ringR[idx] = b[i];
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
    let sq = 0, ll = 0, rr = 0, lr = 0;
    for (let i = 0; i < N; i++) {
      const s = this.next + i;
      const idx = s & this.mask;
      const ok = this.stamp[idx] === s;
      const v = ok ? this.ring[idx] : 0;
      const l = ok ? this.ringL[idx] : 0, r = ok ? this.ringR[idx] : 0;
      ll += l * l; rr += r * r; lr += l * r;
      sq += v * v;
      re[i] = v * hann[i];
      im[i] = 0;
    }
    // Estéreo: lo que hay en los costados (L−R) contra el total, correlación y balance.
    const sideE = (ll + rr - 2 * lr) / 4, midE = (ll + rr + 2 * lr) / 4;
    const fi0 = this.frame % HIST;
    this.hWidth[fi0] = midE + sideE > 1e-9 ? sideE / (midE + sideE) : 0;
    this.hCorr[fi0] = ll * rr > 1e-12 ? lr / Math.sqrt(ll * rr) : 1;
    this.hBal[fi0] = ll + rr > 1e-9 ? (Math.sqrt(rr) - Math.sqrt(ll)) / (Math.sqrt(rr) + Math.sqrt(ll)) : 0;
    if (this.frame % 2 === 0) this.visualSpectrum();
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
      this.subRing.push(lowL);
      if (this.subRing.length > 1400) this.subRing.shift();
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
    if (this.frame % 22 === 0) this.estimateTempo();
    if (this.frame % 86 === 0) this.reanchor();
    if (this.frame % 172 === 43) this.checkMetric();
  }

  // Espectro de 128 bandas por canal, terminado en el centro del cuadro actual.
  visualSpectrum() {
    const end = this.next + N / 2;
    const slot = (this.frame >> 1) % VHIST;
    for (const [ring, dst] of [[this.ringL, this.vL], [this.ringR, this.vR]]) {
      const re = this.reL, im = this.imL;
      for (let i = 0; i < NL; i++) {
        const s = end - NL + i;
        const idx = s & this.mask;
        re[i] = this.stamp[idx] === s ? ring[idx] * hannL[i] : 0;
        im[i] = 0;
      }
      fftL(re, im);
      const mag = (k) => Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      for (let b = 0; b < VBANDS; b++) {
        let m;
        if (this.vHi[b] - this.vLo[b] < 1) {
          // Banda más angosta que un bin: interpolación entre bins.
          const k = Math.floor(this.vPos[b]), f = this.vPos[b] - k;
          m = mag(k) * (1 - f) + mag(k + 1) * f;
        } else {
          let p = 0;
          for (let k = this.vLo[b]; k <= this.vHi[b]; k++) p += re[k] * re[k] + im[k] * im[k];
          m = Math.sqrt(p / (this.vHi[b] - this.vLo[b] + 1));
        }
        dst[slot * VBANDS + b] = Math.log1p((1000 * m) / (NL / 4));
      }
    }
    // Normalización por banda con un máximo que decae lento (el mismo para
    // los dos canales, así una diferencia entre izquierda y derecha se ve).
    for (let b = 0; b < VBANDS; b++) {
      const v = Math.max(this.vL[slot * VBANDS + b], this.vR[slot * VBANDS + b]);
      this.vMax[b] = Math.max(v, this.vMax[b] * 0.999, 0.4);
    }
    this.vFrame[slot] = this.frame;
    this.vLast = this.frame;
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
    // Un drop puede entrar sin un bombo marcado (el sub y todo juntos). Se
    // decide unos cuadros después, con lo que entró en promedio (el análisis
    // va adelantado a lo que suena, así que igual llega a tiempo).
    if ((kick > 0.5 || all > 1) && this.pendingImpact === null) this.pendingImpact = p;
    if (this.pendingImpact !== null && this.frame - 1 - this.pendingImpact >= IMPACT_WAIT) {
      this.checkImpact(this.pendingImpact);
      this.pendingImpact = null;
    }
  }

  addHit(name, s, strength, raw = 0) {
    const list = this.hits[name];
    list.push({ s, v: strength, raw });
    if (list.length > 32) list.shift();
  }

  // ---------------------------------------------------------------------------
  // Tempo

  estimateTempo() {
    const W = Math.min(this.frame - 1, Math.round(this.fr * 12));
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
        const ratio = curScore / best;
        if (ratio >= 0.87) {
          if (Math.abs(est / this.bpm - 1) < 0.04) this.adoptTempo(est);
          this.candidate = null;
          return;
        }
        // Si el tempo actual ya no encaja para nada (cambió el tema), se
        // corrige enseguida; si es dudoso, se espera un poco más.
        return this.adoptTempo(est, ratio < 0.6 ? 2 : 4, ratio);
      }
    }
    this.adoptTempo(est);
  }

  adoptTempo(est, votes = 4, ratio = 0) {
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
    // Tempos relacionados con el actual (el doble, la mitad, con puntillo:
    // ¾, 4/3, ⅔, 3/2) salen de patrones del mismo tema: solo cuentan si el
    // tempo actual ya casi no encaja, y hace falta mucha más evidencia.
    const related = [2, 0.5, 0.75, 4 / 3, 2 / 3, 1.5].some((x) => Math.abs(r / x - 1) < 0.04);
    if (related && ratio >= 0.5) return;
    const c = this.candidate;
    if (c && Math.abs(est / c.bpm - 1) < 0.04) {
      c.n++;
      c.bpm = 0.7 * c.bpm + 0.3 * est;
      if (c.n >= (related ? Math.max(40, votes) : votes)) this.setTempo(c.bpm, true);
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
    // Sobre todo corrige la fase; el período lo fija la autocorrelación
    // (si no, los golpes sincopados arrastran el tempo).
    this.phase -= 0.08 * e * w;
    this.period *= 1 + 0.006 * e * w;
    // El PLL ajusta fino, pero sin alejarse más de un 2 % del tempo medido
    // (el período fino lo fija el peine cada segundo).
    const nominal = (60 * this.fr) / this.bpm;
    this.period = Math.max(nominal * 0.98, Math.min(nominal * 1.02, this.period));
  }

  // Filtro peine sobre los últimos 8 s de golpes (graves sobre todo):
  // busca juntos el período fino (±1,5 % del tempo, en pasos de 0,1 %) y la
  // fase. Integra muchos beats, así que los golpes sincopados no lo
  // arrastran, y da el tempo con mucha más precisión que la autocorrelación.
  reanchor(force = false) {
    if (!this.period || !this.bpm) return;
    const end = this.frame - 1;
    const nominal = (60 * this.fr) / this.bpm;
    const val = (t) => {
      const t0 = Math.floor(t), fr = t - t0;
      const a = this.at(this.hLow, t0) + 0.3 * this.at(this.hFlux, t0);
      const b = this.at(this.hLow, t0 + 1) + 0.3 * this.at(this.hFlux, t0 + 1);
      return a + (b - a) * fr;
    };
    const comb = (P, off) => {
      const K = Math.floor((this.fr * 12) / P);
      let sc = 0, w = 1;
      for (let n = 0; n < K; n++) {
        sc += w * val(end - off - n * P);
        w *= 0.96;
      }
      return sc;
    };
    if (end < nominal * 1.02 * (Math.floor((this.fr * 12) / nominal) + 2)) return;
    let best = -1, bestP = this.period, bestOff = 0;
    for (let k = -15; k <= 15; k++) {
      const P = nominal * (1 + k * 0.001);
      for (let off = 0; off < P; off += 0.5) {
        const sc = comb(P, off);
        if (sc > best) {
          best = sc;
          bestP = P;
          bestOff = off;
        }
      }
    }
    // El período fino lo da esta búsqueda; el PLL solo interpola entre medio.
    this.period = bestP;
    const combPhase = bestOff / bestP; // fracción de beat desde el último beat
    const d = wrapHalf(combPhase - this.phase);
    // La fase actual, ¿qué tan bien encaja? Solo se salta a otra si encaja
    // claramente mejor (si no, un patrón sincopado haría saltar el pulso).
    const curOff = ((this.phase % 1) + 1) % 1 * bestP;
    const current = comb(bestP, curOff);
    if (force || (Math.abs(d) > 0.1 && best > current * 1.15)) {
      this.combMiss++;
      if (force || this.combMiss >= 2 || Math.abs(d) > 0.25) {
        this.phase = ((combPhase % 1) + 1) % 1;
        this.combMiss = 0;
      }
    } else {
      this.combMiss = 0;
      // Cerca: corrección suave hacia el peine.
      if (Math.abs(d) <= 0.1) this.phase += 0.5 * d;
    }
  }

  // Consistencia métrica: con el tempo correcto, el bombo cae siempre en la
  // misma fase del beat (un pico claro en el perfil de fase); con uno que
  // está a ¾ o 4/3 del real (pasa con semicorcheas o tresillos), los golpes
  // se reparten entre varias fases. La autocorrelación no distingue esos
  // casos; esto sí.
  phasePeakiness(P) {
    const end = this.frame - 1;
    const K = Math.floor((this.fr * 12) / P);
    if (end < P * (K + 1)) return 0;
    let max = 0, sum = 0, n = 0;
    for (let off = 0; off < P; off += 0.5) {
      let sc = 0;
      for (let k = 0; k < K; k++) {
        const t = end - off - k * P, t0 = Math.floor(t), fr = t - t0;
        sc += this.at(this.hLow, t0) * (1 - fr) + this.at(this.hLow, t0 + 1) * fr;
      }
      max = Math.max(max, sc);
      sum += sc;
      n++;
    }
    return sum > 0 ? max / (sum / n) : 0;
  }

  checkMetric() {
    if (!this.bpm || this.conf < 1.6) return;
    const cands = [1, 0.75, 4 / 3].map((x) => this.tempo * x).filter((b) => b >= 60 && b <= 200);
    const scores = cands.map((b) => this.phasePeakiness((60 * this.fr) / b));
    const cur = scores[0];
    let bi = 0;
    for (let i = 1; i < cands.length; i++) if (scores[i] > scores[bi]) bi = i;
    if (bi > 0 && scores[bi] > cur * 1.25) {
      const v = this.metricVotes;
      if (Math.abs(v.bpm / cands[bi] - 1) < 0.02) v.n++;
      else { v.bpm = cands[bi]; v.n = 1; }
      if (v.n >= 3) {
        v.n = 0;
        this.setTempo(cands[bi], true);
      }
    } else {
      this.metricVotes.n = 0;
    }
  }

  emitBeat(s) {
    const n = this.beatN++;
    const prev = this.beats[this.beats.length - 1];
    // Resumen del beat que terminó: energía, timbre, bombo y caja.
    if (prev) this.summarizeBeat(prev, s);
    const B = this.meter;
    const inBar = (((n - this.downSlot) % B) + B) % B;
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
    let loud = 0, hat = 0, sub = 0, onsets = 0;
    const vis = new Float32Array(NV);
    const spec = new Float32Array(NB);
    for (let f = f0; f < f1; f++) {
      const fi = ((f % HIST) + HIST) % HIST;
      loud += Math.pow(10, this.hLoud[fi] / 10);
      hat += this.hHigh[fi];
      sub += this.hLowEnv[fi];
      onsets += this.hFlux[fi];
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
      sub: sub / n,
      onsets: onsets / n,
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
    this.accents.push({ change, kick: info.kick });
    if (this.accents.length > 64) this.accents.shift();
    this.updateMeter();
    const B = this.meter;
    const slot = info.n % B;
    this.harm[slot] += 0.15 * (change - this.harm[slot]);
    this.snr[slot] += 0.15 * (info.snare - this.snr[slot]);
    // Para cada candidato a "1": armonía que cambia en el 1 y (en 4/4) caja en 2 y 4.
    let best = 0, bestScore = -Infinity, harmMean = 1e-6, snrMean = 1e-6;
    for (let d = 0; d < B; d++) { harmMean += this.harm[d] / B; snrMean += this.snr[d] / B; }
    for (let d = 0; d < B; d++) {
      const h = this.harm[d] / harmMean;
      const back = B === 4 ? (this.snr[(d + 1) % 4] + this.snr[(d + 3) % 4] - this.snr[d] - this.snr[(d + 2) % 4]) / snrMean : 0;
      const score = h + 0.5 * back;
      this.slot[d] = score;
      if (score > bestScore) { bestScore = score; best = d; }
    }
    if (best !== this.downSlot && bestScore > this.slot[this.downSlot] + 0.25) this.downSlot = best;
  }

  // 4/4 o 3/4: los acentos (cambio de armonía y bombo) se repiten cada 4 o
  // cada 3 beats. Por defecto 4; para pasar a 3 tiene que ser claro un rato.
  updateMeter() {
    const a = this.accents;
    if (a.length < 32) return;
    const mc = a.reduce((x, y) => x + y.change, 0) / a.length + 1e-6;
    const mk = a.reduce((x, y) => x + y.kick, 0) / a.length + 1e-6;
    // Solo el cambio de armonía: los bombos sincopados (3-3-2) acentúan cada
    // 3 beats aunque el tema sea en 4.
    const x = a.map((v) => v.change / mc);
    const m = x.reduce((u, v) => u + v, 0) / x.length;
    for (let i = 0; i < x.length; i++) x[i] -= m;
    const e = x.reduce((u, v) => u + v * v, 0) + 1e-9;
    const acf = (L) => {
      let c = 0;
      for (let i = L; i < x.length; i++) c += x[i] * x[i - L];
      return c / e;
    };
    const a3 = acf(3), a4 = acf(4);
    // 3/4 solo si casi no hay periodicidad de 4 y la de 3 domina claro.
    const want = this.meter === 4 ? a3 > a4 * 1.6 + 0.1 && a4 < 0.1 && a3 > 0.2 : a4 > a3 * 1.1;
    this.meterVotes = want ? this.meterVotes + 1 : 0;
    if (this.meterVotes >= 24) {
      this.meter = this.meter === 4 ? 3 : 4;
      this.meterVotes = 0;
      this.harm.fill(0);
      this.snr.fill(0);
      this.downSlot = 0;
    }
  }

  // Próximo "1" del compás a partir de la muestra `from` (para que los
  // cambios de sección caigan en el 1).
  nextDownbeat(from) {
    const last = this.beats[this.beats.length - 1];
    if (!last || !this.period) return from;
    const spb = this.period * HOP;
    const B = this.meter;
    let sd = last.s + ((B - last.inBar) % B) * spb;
    while (sd < from - 0.1 * spb) sd += B * spb;
    return sd;
  }

  // ---------------------------------------------------------------------------
  // Energía, estados y secciones

  updatePercentiles() {
    // Solo cuenta lo que suena (el silencio no define el piso de la canción).
    // Hasta tener un minuto del tema, se mezcla con valores típicos.
    const v = this.loudRing.filter((x) => x > -70).sort((a, b) => a - b);
    if (v.length < 40) return;
    const w = Math.min(1, v.length / 700);
    this.p20 = w * v[Math.floor(v.length * 0.2)] + (1 - w) * -24;
    this.p90 = w * v[Math.floor(v.length * 0.9)] + (1 - w) * -9;
    const sv = this.subRing.slice().sort((a, b) => a - b);
    this.sub15 = w * sv[Math.floor(sv.length * 0.15)] + (1 - w) * 2;
    this.sub90 = w * sv[Math.floor(sv.length * 0.9)] + (1 - w) * 6;
  }

  // Cuánto sub hay, relativo al tema (0 = poco, 1 = lo normal en sus drops).
  subNorm(sub) {
    return Math.max(0, Math.min(1.3, (sub - this.sub15) / Math.max(1, this.sub90 - this.sub15)));
  }

  energyNorm(loud) {
    return Math.max(0, Math.min(1.3, (loud - this.p20) / Math.max(4, this.p90 - this.p20)));
  }

  // Estados del tema. Lo que manda es el sub y el volumen (relativos al
  // propio tema), y la tendencia:
  // - drop: sub y volumen altos y estables;
  // - subiendo: el volumen y la densidad de golpes vienen creciendo y
  //   todavía no llegaron al techo (se mira antes que el drop: una subida con
  //   sub no es un drop hasta que todo entra de golpe);
  // - calma: volumen y sub bajos; groove: el resto.
  updateState(beat) {
    const bi = this.beatInfo;
    if (bi.length < 8) return;
    const avg = (from, to, key) => {
      to = Math.min(to, bi.length);
      from = Math.min(from, to - 1);
      let a = 0;
      for (let i = from; i < to; i++) a += bi[bi.length - 1 - i][key];
      return a / (to - from);
    };
    // Últimos 2 beats (más estable que uno solo).
    const loud = avg(0, 2, 'loud');
    const e = this.energyNorm(loud);
    const sub = this.subNorm(avg(0, 2, 'sub'));
    // Tendencias de los últimos 16 beats (o los que haya).
    const k = Math.min(16, bi.length);
    const slopeOf = (key) => {
      let sx = 0, sy = 0, sxy = 0, sxx = 0;
      for (let i = 0; i < k; i++) {
        const y = bi[bi.length - k + i][key];
        sx += i; sy += y; sxy += i * y; sxx += i * i;
      }
      return (k * sxy - sx * sy) / (k * sxx - sx * sx);
    };
    // Una subida es un aumento sostenido (~8 compases): regresión del volumen
    // sobre los últimos 32 beats, con buen ajuste; o golpes cada vez más
    // seguidos (redoble) o más hi-hats.
    const K = Math.min(32, bi.length);
    let sx = 0, sy = 0, sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < K; i++) {
      const y = bi[bi.length - K + i].loud;
      sx += i; sy += y; sxy += i * y; sxx += i * i; syy += y * y;
    }
    const cov = K * sxy - sx * sy, vx = K * sxx - sx * sx, vy = K * syy - sy * sy;
    const trend = cov / vx; // dB por beat
    const fit = vy > 0 ? (cov * cov) / (vx * vy) : 0; // R²
    const densRatio = avg(0, 8, 'onsets') / (avg(8, Math.max(9, K), 'onsets') + 1e-6);
    const hatRatio = (avg(0, 8, 'hat') + 0.02) / (avg(8, Math.max(9, K), 'hat') + 0.02);
    const hatShort = (avg(0, 4, 'hat') + 0.005) / (avg(8, Math.max(9, K), 'hat') + 0.005);
    // Después de un golpe fuerte, el salto no es una rampa: no cuenta como subida.
    const spb = this.period * HOP;
    const afterHit = beat.s - this.lastBigImpact < 32 * spb;
    const ramp = trend > 0.06 && fit > 0.35;
    const rising = !afterHit && slopeOf('loud') > -0.1 &&
      (ramp || ((densRatio > 1.4 || hatRatio > 1.8) && e < 0.92));
    // Arriba de todo y sin seguir creciendo los últimos 8 beats.
    const plateau = Math.abs(slopeOf('loud')) < 0.08 && e > 0.85 && sub > 0.85;

    let next = this.state;
    if (this.state === 3) {
      // Un drop dura al menos dos compases; termina cuando bajan el sub o el volumen.
      if (this.beatN - this.stateSince < 8) next = 3;
      else if (sub < 0.45 || e < 0.45) next = e < 0.3 ? 0 : rising ? 2 : 1;
      // Se fue la batería (sin hi-hats o mucho menos actividad) y bajó la
      // energía: es un break.
      else if (e < 0.65 && (hatShort < 0.25 || densRatio < 0.6)) next = e < 0.3 ? 0 : 1;
    } else if (this.state === 2) {
      // De una subida se sale a un drop con un golpe grande (o, si el drop
      // entró sin golpe, cuando todo quedó arriba y estable dos compases).
      if (afterHit && sub > 0.65 && e > 0.65) next = 3;
      else if (plateau && this.beatN - this.stateSince > 8) next = 3;
      else if (!rising) next = e < 0.3 && sub < 0.5 ? 0 : 1;
    } else if (rising && (this.state !== 0 || e > 0.25)) {
      next = 2;
    } else if (e < 0.3 && sub < 0.5) {
      next = 0;
    } else if (!rising && (sub > 0.78 && e > 0.8 || (afterHit && sub > 0.65 && e > 0.65))) {
      next = 3;
    } else {
      next = 1;
    }
    // Un estado nuevo tiene que repetirse dos beats seguidos (si no, parpadea).
    if (next !== this.state) {
      this.pendingCount = this.lastPending === next ? (this.pendingCount || 0) + 1 : 1;
      this.lastPending = next;
    } else {
      this.pendingCount = 0;
      this.lastPending = null;
    }
    const need = next === 3 ? 4 : 2; // a un drop sin golpe se entra con más evidencia
    if (next !== this.state && this.pendingCount >= need && this.beatN - this.stateSince >= 2) {
      const from = this.state;
      // Un drop que arrancó con un golpe se fecha en el golpe; el resto de
      // los cambios se ven en el próximo 1 del compás.
      const hitStart = next === 3 && this.lastBigImpact > beat.s - 8 * spb;
      this.setState(next, hitStart ? this.lastBigImpact : this.nextDownbeat(beat.s));
      if (hitStart) {
        const sec = this.sections.find((x) => x.s === this.lastBigImpact);
        if (sec) sec.kind = 'drop';
      }
      // Entrar en drop o en calma es un cambio de sección (si no hubo un
      // impacto recién, que ya lo marcó).
      const recent = this.beatN - this.lastSectionBeat < 8 || hitStart;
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
    // Un drop es la entrada de todo, con el sub: contra el segundo y medio
    // anterior, el sub salta (≈ 7 dB más de graves) o el volumen salta 6 dB,
    // y lo que entró (promedio de ~90 ms) suena fuerte y con graves.
    const W = Math.round(this.fr * 1.5);
    if (p < W + 8) return;
    const meanOf = (from, to) => {
      let sub = 0, pw = 0;
      for (let j = from; j <= to; j++) {
        sub += this.at(this.hLowEnv, p + j);
        pw += Math.pow(10, this.at(this.hLoud, p + j) / 10);
      }
      const n = to - from + 1;
      return { sub: sub / n, loud: 10 * Math.log10(pw / n + 1e-12) };
    };
    // "Antes": el percentil 75 del segundo y medio anterior (un bombo igual
    // a los anteriores no supera a los anteriores).
    const subs = [], louds = [];
    for (let j = 1 + DELAY; j <= W; j++) {
      subs.push(this.at(this.hLowEnv, p - j));
      louds.push(this.at(this.hLoud, p - j));
    }
    subs.sort((a, b) => a - b);
    louds.sort((a, b) => a - b);
    const q = Math.floor(subs.length * 0.75);
    const before = { sub: subs[q], loud: louds[q] };
    const after = meanOf(0, IMPACT_WAIT);
    const s = this.at(this.hS, p);
    const jump = after.sub - before.sub > 0.8 || after.loud - before.loud > 6;
    const strong = this.energyNorm(after.loud) > 0.7 && this.subNorm(after.sub) > 0.65;
    if (!jump || !strong || s - this.lastImpact < this.rate * 6) return;
    // El golpe se marca enseguida (destello, paleta nueva, y re-ancla el
    // pulso y el 1). Que sea un drop lo decide la máquina de estados si en
    // los beats siguientes el sub y el volumen se sostienen; en ese caso el
    // drop se fecha en este golpe.
    this.lastImpact = s;
    // Golpe grande: entran el sub y todo a la vez (así empieza un drop).
    // (Medido en temas reales: los drops saltan 1,2–2,6 de sub; los golpes
    // sueltos de un break, 0,3–0,7.)
    if (after.sub - before.sub > 1.0 && after.loud - before.loud > 3) this.lastBigImpact = s;
    this.addHit('impact', s, 3);
    this.alignToImpact(s);
    this.newSection(s, this.state === 3 ? 'frase' : 'golpe');
  }

  // Un drop cae en un beat y casi siempre en el 1: se re-ancla el pulso y el
  // compás a ese golpe.
  alignToImpact(s) {
    if (!this.period) return;
    const spb = this.period * HOP;
    const now = this.at(this.hS, this.frame - 1);
    // Fase: fracción de beat desde el impacto hasta ahora.
    const since = (now - s) / spb;
    this.phase = ((since % 1) + 1) % 1;
    // El beat del impacto (si ya se emitió uno cerca) pasa a ser el 1.
    let hit = null;
    for (const b of this.beats) if (Math.abs(b.s - s) < 0.35 * spb) hit = b;
    if (!hit) {
      // El beat del impacto todavía no salió: se emite ahora en su lugar.
      this.emitBeat(s);
      hit = this.beats[this.beats.length - 1];
    } else {
      hit.s = s;
    }
    const B = this.meter;
    this.downSlot = hit.n % B;
    hit.inBar = 0;
    const top = Math.max(...this.harm.slice(0, B));
    this.harm[this.downSlot] = top * 1.3 + 0.01;
  }

  setState(state, s) {
    this.state = state;
    this.stateSince = this.beatN;
    this.states.push({ s, state });
    if (this.states.length > 16) this.states.shift();
  }

  newSection(s, kind) {
    // Los cambios que no son un golpe (un drop sí lo es) se ven en el 1.
    if (kind !== 'drop') s = this.nextDownbeat(s);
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
    // Espectro visual del cuadro más cercano a `s`, normalizado.
    let visL = null, visR = null, width = 0, corr = 1, bal = 0;
    if (this.vLast >= 0) {
      const want = Math.min(this.vLast, Math.max(this.vLast - 2 * (VHIST - 1), this.frameOf(s)));
      const slot = (want >> 1) % VHIST;
      if (this.vFrame[slot] >= 0) {
        visL = new Float32Array(VBANDS);
        visR = new Float32Array(VBANDS);
        for (let b = 0; b < VBANDS; b++) {
          visL[b] = this.vL[slot * VBANDS + b] / this.vMax[b];
          visR[b] = this.vR[slot * VBANDS + b] / this.vMax[b];
        }
      }
      const f = Math.max(this.frame - HIST + 1, Math.min(this.frame - 1, this.frameOf(s)));
      const fi = ((f % HIST) + HIST) % HIST;
      width = this.hWidth[fi];
      corr = this.hCorr[fi];
      bal = this.hBal[fi];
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
      barPhase: beat ? (beat.inBar + Math.min(1, beatAge / beatLen)) / this.meter : 0,
      meter: this.meter,
      kick: hitAge('kick'),
      snare: hitAge('snare'),
      hat: hitAge('hat'),
      impact: hitAge('impact'),
      energy: this.energyNorm(loud),
      loud,
      bright: cent,
      vis,
      visL,
      visR,
      width,
      corr,
      balance: bal,
      state: STATE_NAMES[st ? st.state : 1],
      section: section ? { kind: section.kind, palette: section.palette, age: (s - section.s) / sr } : { kind: 'inicio', palette: 0, age: 99 },
      lead: (this.newest - s) / sr,
    };
  }
}
