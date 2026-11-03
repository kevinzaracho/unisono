// Reproductor de Unísono (corre en el hilo de audio del navegador).
//
// Guarda las muestras que llegan en un buffer indexado por su número de
// muestra en el stream, y en cada bloque calcula qué muestra *debería* estar
// sonando según la hora del reloj común (el hilo principal le manda esa
// relación como una recta: muestra = A + B·(frame − f0)). Si va adelantado o
// atrasado, corrige la velocidad de lectura unas pocas partes por millón
// (inaudible) con un remuestreador sinc de alta calidad. Si el error es
// grande (cambió el delay, se cortó el stream), salta con un crossfade.

const BITS = 18;
const N = 1 << BITS; // ~5,4 s a 48 kHz
const MASK = N - 1;

const HALF = 16; // taps a cada lado
const TAPS = HALF * 2;
const PHASES = 512;

// Control de sincronía
const TAU_S = 2.0; // constante de tiempo de la corrección
const TI_S = 40.0; // término integral: borra el error que queda por derivas chicas
const MAX_DEV = 1500e-6; // ±0,15 % de velocidad como máximo (≈2,6 cents)
const HARD_MS = 10; // más que esto: salto con crossfade
const XFADE = 256;
const QUANTUM = 128;

function besselI0(x) {
  let sum = 1, term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

// Tabla de filtros sinc con ventana de Kaiser, una fila por fase.
function buildTable(cutoff) {
  const beta = 9.0;
  const i0b = besselI0(beta);
  const tab = new Float32Array((PHASES + 1) * TAPS);
  for (let p = 0; p <= PHASES; p++) {
    const frac = p / PHASES;
    let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const d = k - (HALF - 1) - frac; // distancia a la posición de lectura
      const x = d * cutoff;
      const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const r = d / HALF;
      const w = Math.abs(r) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / i0b;
      const h = cutoff * sinc * w;
      tab[p * TAPS + k] = h;
      sum += h;
    }
    for (let k = 0; k < TAPS; k++) tab[p * TAPS + k] /= sum;
  }
  return tab;
}

class UnisonoPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ch0 = new Float32Array(N);
    this.ch1 = new Float32Array(N);
    this.stamp = new Float64Array(N).fill(-1);
    this.epoch = null;
    this.streamRate = 48000;
    this.channels = 2;
    this.map = null; // {epoch, A, B, f0}
    this.cutoff = 0;
    this.tab = null;

    this.playing = false;
    this.ri = 0; // posición de lectura: parte entera
    this.rf = 0; //                      parte fraccionaria
    this.xri = 0; // lector viejo durante un crossfade
    this.xrf = 0;
    this.xf = XFADE; // XFADE = sin crossfade
    this.gain = 0; // fundido por falta de datos
    this.gainK = 1 - Math.exp(-1 / (0.003 * sampleRate));

    this.lastPacketFrame = -1e12;
    this.warmupUntil = 0;
    this.lastDataS = -1;
    this.missing = false;

    // Estadísticas
    this.gaps = 0;
    this.late = 0;
    this.resyncs = 0;
    this.errMs = 0;
    this.devPpm = 0;
    this.integ = 0; // error acumulado (muestras·s)
    this.leadBuckets = [];
    this.leadBucket = Infinity;
    this.leadBucketStart = 0;
    this.statsCountdown = 0;

    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  onMessage(m) {
    if (m.type === 'packet') this.onPacket(m);
    else if (m.type === 'map') this.map = m;
    else if (m.type === 'reset') this.resetEpoch(null);
    else if (m.type === 'reanchor') this.playing = false;
  }

  resetEpoch(epoch) {
    this.epoch = epoch;
    this.stamp.fill(-1);
    this.playing = false;
    this.lastDataS = -1;
    this.leadBuckets = [];
    this.leadBucket = Infinity;
  }

  onPacket(m) {
    if (m.epoch !== this.epoch) {
      // Las épocas del servidor solo crecen: una vieja es un paquete atrasado.
      if (this.epoch !== null && m.epoch < this.epoch && this.epoch - m.epoch < 1e6) return;
      // Si el contador de muestras sigue de largo (el plugin no se reinició),
      // lo que ya está en el buffer sigue sirviendo: no se borra.
      const continues = this.lastDataS >= 0 && Math.abs(m.s0 - this.lastDataS) < N / 4;
      if (continues) this.epoch = m.epoch;
      else this.resetEpoch(m.epoch);
    }
    if (m.rate !== this.streamRate || !this.tab) {
      this.streamRate = m.rate;
    }
    this.channels = m.channels;
    const s0 = m.s0, n = m.frames;
    const a = m.data[0], b = m.data[1] || m.data[0];
    for (let i = 0; i < n; i++) {
      const s = s0 + i;
      const idx = s & MASK;
      // Un paquete muy atrasado no pisa audio más nuevo que ya está en el buffer.
      if (this.stamp[idx] > s) continue;
      this.ch0[idx] = a[i];
      this.ch1[idx] = b[i];
      this.stamp[idx] = s;
    }
    if (s0 + n > this.lastDataS) this.lastDataS = s0 + n;
    this.lastPacketFrame = currentFrame;
    if (this.playing && !m.retx && currentFrame > this.warmupUntil) {
      // Anticipación: cuánto antes de hacer falta llegó el paquete.
      const leadMs = ((s0 - (this.ri + HALF)) / this.streamRate) * 1000;
      if (leadMs < 0) this.late++;
      if (leadMs < this.leadBucket) this.leadBucket = leadMs;
    }
  }

  ensureTable(B) {
    // Si el stream tiene más muestras por segundo que la salida, hay que
    // filtrar antes (antialias). Si no, se deja pasar hasta casi Nyquist.
    const cutoff = Math.min(1, 1 / B) * 0.96;
    if (!this.tab || Math.abs(cutoff - this.cutoff) > 0.005) {
      this.cutoff = cutoff;
      this.tab = buildTable(cutoff);
    }
  }

  // Interpola una muestra estéreo en (ri + rf). Devuelve si había datos.
  read(ri, rf, out) {
    const p = rf * PHASES;
    const pi = p | 0;
    const pf = p - pi;
    const tab = this.tab;
    const r0 = pi * TAPS, r1 = r0 + TAPS;
    const base = ri - (HALF - 1);
    let l = 0, r = 0;
    for (let k = 0; k < TAPS; k++) {
      const s = base + k;
      const idx = s & MASK;
      if (this.stamp[idx] === s) {
        const w0 = tab[r0 + k];
        const w = w0 + (tab[r1 + k] - w0) * pf;
        l += this.ch0[idx] * w;
        r += this.ch1[idx] * w;
      }
    }
    out[0] = l;
    out[1] = r;
    const c = ri & MASK;
    return this.stamp[c] === ri && this.stamp[(ri + 1) & MASK] === ri + 1;
  }

  jump(target, crossfade) {
    this.integ = 0;
    if (crossfade && this.playing) {
      this.xri = this.ri;
      this.xrf = this.rf;
      this.xf = 0;
    }
    this.ri = Math.floor(target);
    this.rf = target - this.ri;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const map = this.map;
    if (!map || this.epoch === null) {
      L.fill(0);
      if (R !== L) R.fill(0);
      this.playing = false;
      this.tick(false);
      return true;
    }
    this.ensureTable(map.B);
    const target = map.A + map.B * (currentFrame - map.f0);
    if (!this.playing) {
      this.jump(target, false);
      this.playing = true;
      this.gain = 0;
      // Lo que falte justo al arrancar no es un corte: todavía no sonaba nada.
      this.missing = true;
      // Los primeros segundos los relojes se están midiendo: no se cuentan
      // cortes ni paquetes tarde (si no, inflarían el delay automático).
      this.warmupUntil = currentFrame + 3 * sampleRate;
    }
    let err = this.ri + this.rf - target;
    const errMs = (err / this.streamRate) * 1000;
    if (Math.abs(errMs) > HARD_MS) {
      this.jump(target, true);
      this.resyncs++;
      this.integ = 0;
      err = 0;
    }
    this.errMs = (err / this.streamRate) * 1000;
    const dt = L.length / sampleRate;
    this.integ += err * dt;
    // Anti-windup: el integral solo puede aportar hasta 300 ppm.
    const iMax = 300e-6 * TAU_S * TI_S * sampleRate * map.B;
    if (this.integ > iMax) this.integ = iMax;
    if (this.integ < -iMax) this.integ = -iMax;
    let dev = -(err + this.integ / TI_S) / (TAU_S * sampleRate) / map.B;
    if (dev > MAX_DEV) dev = MAX_DEV;
    if (dev < -MAX_DEV) dev = -MAX_DEV;
    this.devPpm = dev * 1e6;
    const step = map.B * (1 + dev);

    const tmp = this._tmp || (this._tmp = new Float32Array(2));
    const tmpx = this._tmpx || (this._tmpx = new Float32Array(2));
    const active = currentFrame - this.lastPacketFrame < 0.3 * sampleRate;
    let ri = this.ri, rf = this.rf;
    for (let i = 0; i < L.length; i++) {
      const ok = this.read(ri, rf, tmp);
      let l = tmp[0], r = tmp[1];
      if (this.xf < XFADE) {
        this.read(this.xri, this.xrf, tmpx);
        const x = (this.xf / XFADE) * Math.PI * 0.5;
        const gn = Math.sin(x), go = Math.cos(x);
        l = l * gn + tmpx[0] * go;
        r = r * gn + tmpx[1] * go;
        this.xf++;
        this.xrf += step;
        const xa = Math.floor(this.xrf);
        this.xri += xa;
        this.xrf -= xa;
      }
      if (!ok && !this.missing) {
        this.missing = true;
        if ((active || this.lastDataS > ri) && currentFrame > this.warmupUntil) this.gaps++;
      } else if (ok) {
        this.missing = false;
      }
      this.gain += ((ok ? 1 : 0) - this.gain) * this.gainK;
      L[i] = l * this.gain;
      if (R !== L) R[i] = r * this.gain;
      rf += step;
      const adv = Math.floor(rf);
      ri += adv;
      rf -= adv;
    }
    this.ri = ri;
    this.rf = rf;
    this.tick(true);
    return true;
  }

  tick(playing) {
    // Ventanas de 1 s para el mínimo de anticipación (se reportan las últimas 5).
    if (currentFrame - this.leadBucketStart >= sampleRate) {
      this.leadBuckets.push(this.leadBucket);
      if (this.leadBuckets.length > 5) this.leadBuckets.shift();
      this.leadBucket = Infinity;
      this.leadBucketStart = currentFrame;
    }
    if (--this.statsCountdown > 0) return;
    this.statsCountdown = Math.round((0.1 * sampleRate) / QUANTUM);
    let minLead = Math.min(this.leadBucket, ...this.leadBuckets);
    if (!isFinite(minLead)) minLead = null;
    const buffered = this.playing ? ((this.lastDataS - this.ri) / this.streamRate) * 1000 : 0;
    this.port.postMessage({
      type: 'stats',
      playing: playing && this.playing,
      errMs: this.errMs,
      devPpm: this.devPpm,
      bufferedMs: buffered,
      minLeadMs: minLead,
      gaps: this.gaps,
      late: this.late,
      resyncs: this.resyncs,
      readPos: this.ri + this.rf,
      frame: currentFrame,
      epoch: this.epoch,
    });
  }
}

registerProcessor('unisono-player', UnisonoPlayer);

// Grabador para la calibración: junta el micrófono en bloques y los manda.
class UnisonoRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(4096);
    this.n = 0;
    this.on = true;
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.on = false;
    };
  }

  process(inputs) {
    if (!this.on) return false;
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      this.buf[this.n++] = input[i];
      if (this.n === this.buf.length) {
        this.port.postMessage({ frame: currentFrame, data: this.buf });
        this.buf = new Float32Array(4096);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor('unisono-recorder', UnisonoRecorder);
