// Unísono — página del oyente.
//
// Cadena de tiempo: cada paquete trae la hora del reloj común en que su
// primera muestra suena en Ableton sin delay (pts) y el delay D. Esta página
// mide su diferencia con ese reloj (pings), sabe cuándo sale por el parlante
// cada frame del AudioContext (getOutputTimestamp) y le pasa al reproductor
// una recta "frame de salida → muestra del stream" para que toque cada
// muestra en pts + D.

import { Analyzer } from './analizador.js';
import { calibrate } from './calibracion.js';
import { LightShow } from './luces.js';
import { Rhythm } from './ritmo.js';

const $ = (id) => document.getElementById(id);
const NET_HEADER = 48;
const MAGIC = 0x55;

// ---------------------------------------------------------------------------
// Utilidades

function median(xs) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Recta por mínimos cuadrados, descartando los puntos que se alejan mucho.
function robustLine(pts) {
  const fit = (ps) => {
    const n = ps.length;
    let mx = 0, my = 0;
    for (const p of ps) { mx += p.x; my += p.y; }
    mx /= n; my /= n;
    let sxx = 0, sxy = 0;
    for (const p of ps) { sxx += (p.x - mx) ** 2; sxy += (p.x - mx) * (p.y - my); }
    const b = sxx > 0 ? sxy / sxx : 0;
    return { x0: mx, y0: my, b };
  };
  let line = fit(pts);
  const res = pts.map((p) => Math.abs(p.y - (line.y0 + line.b * (p.x - line.x0))));
  const mad = median(res);
  const keep = pts.filter((_, i) => res[i] <= 3 * mad + 0.05);
  if (keep.length >= 3 && keep.length < pts.length) line = fit(keep);
  return line;
}

// ---------------------------------------------------------------------------
// Reloj: diferencia entre performance.now() de esta compu y el reloj común.

class ClockSync {
  constructor() {
    this.samples = [];
    this.off = 0;
    this.slope = 0;
    this.tRef = 0;
    this.rtt = NaN;
    this.minRtt = NaN;
    this.ready = false;
  }

  add(t0, serverUs, t3) {
    const rtt = t3 - t0;
    if (!(rtt >= 0) || rtt > 3000) return;
    const t = (t0 + t3) / 2;
    this.samples.push({ t, off: serverUs / 1000 - t, rtt });
    while (this.samples.length && t - this.samples[0].t > 60000) this.samples.shift();
    this.update(t3);
  }

  update(now) {
    const recent = this.samples.filter((s) => now - s.t < 40000);
    if (!recent.length) return;
    const minRtt = Math.min(...recent.map((s) => s.rtt));
    // Los pings más rápidos son los que menos asimetría tienen.
    const best = recent.filter((s) => s.rtt <= minRtt * 1.3 + 0.6);
    const span = best[best.length - 1].t - best[0].t;
    if (best.length >= 6 && span > 8000) {
      const line = robustLine(best.map((s) => ({ x: s.t, y: s.off })));
      this.tRef = line.x0;
      this.off = line.y0;
      this.slope = Math.max(-5e-4, Math.min(5e-4, line.b));
    } else {
      this.tRef = now;
      this.off = median(best.map((s) => s.off));
      this.slope = 0;
    }
    this.minRtt = minRtt;
    this.rtt = median(this.samples.slice(-15).map((s) => s.rtt));
    this.ready = this.samples.length >= 5;
  }

  serverMs(perf) {
    return perf + this.off + this.slope * (perf - this.tRef);
  }
}

// ---------------------------------------------------------------------------
// Cuándo sale por el parlante cada instante del AudioContext.
//
// Los navegadores reportan esta relación con ruido, así que se ajusta una
// recta robusta sobre los últimos 20 s y se la evalúa en la lectura más
// nueva (así una deriva de la placa no deja un error fijo). Si las lecturas
// se apartan de golpe (se pausó el contexto, se cambió la salida a unos
// auriculares Bluetooth), se descarta la historia vieja.

class OutputClock {
  constructor() {
    this.pts = [];
    this.x0 = 0;
    this.a = 0; // perf − ctx = a + b·(ctx − x0)
    this.b = 0;
    this.jumps = 0;
    this.ready = false;
    this.latencyMs = 0;
  }

  poll(ctx) {
    let c = 0, p = 0;
    if (ctx.getOutputTimestamp) {
      const ts = ctx.getOutputTimestamp();
      c = (ts.contextTime || 0) * 1000;
      p = ts.performanceTime || 0;
    }
    if (!(c > 0 && p > 0)) {
      c = ctx.currentTime * 1000;
      p = performance.now() + ((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * 1000;
    }
    const last = this.pts[this.pts.length - 1];
    if (last && c <= last.x) return; // sin novedades
    const d = p - c;
    if (this.ready && Math.abs(d - this.delta(c)) > 2) {
      if (++this.jumps >= 4) {
        this.pts = this.pts.slice(-3);
        this.jumps = 0;
      }
    } else {
      this.jumps = 0;
    }
    this.pts.push({ x: c, y: d });
    while (this.pts.length && c - this.pts[0].x > 20000) this.pts.shift();
    const span = c - this.pts[0].x;
    if (this.pts.length >= 10 && span > 8000) {
      const line = robustLine(this.pts);
      this.x0 = line.x0;
      this.a = line.y0;
      this.b = Math.max(-2e-4, Math.min(2e-4, line.b));
    } else {
      const ys = this.pts.map((q) => q.y);
      const med = median(ys);
      const mad = median(ys.map((y) => Math.abs(y - med)));
      const keep = ys.filter((y) => Math.abs(y - med) <= 4 * mad + 0.5);
      this.x0 = c;
      this.a = keep.reduce((u, v) => u + v, 0) / keep.length;
      this.b = 0;
    }
    this.ready = this.pts.length >= 5;
    // Cuánto falta para que suene lo que se está procesando ahora.
    this.latencyMs = this.perf(ctx.currentTime * 1000) - performance.now();
  }

  delta(ctxMs) {
    return this.a + this.b * (ctxMs - this.x0);
  }

  perf(ctxMs) {
    return ctxMs + this.delta(ctxMs);
  }
}

// ---------------------------------------------------------------------------
// Relación muestra del stream → hora (pts) de la época actual.

class StreamModel {
  constructor() {
    this.epoch = null;
  }

  reset(h) {
    this.epoch = h.epoch;
    this.rate = h.rate;
    this.channels = h.channels;
    this.sRef = h.s0;
    this.ptsRef = h.pts;
    this.usPerSample = 1e6 / h.rate;
    this.points = [];
    this.points0 = undefined;
    this.lastPoint = -Infinity;
  }

  add(h) {
    if (h.s0 >= this.sRef) {
      this.sRef = h.s0;
      this.ptsRef = h.pts;
      this.delayUs = h.delayUs;
      this.flags = h.flags;
    }
    // Velocidad real de la placa de Ableton: recta sobre 30 s, salteando
    // los primeros segundos de la época (el modelo del plugin se acomoda).
    if (h.s0 - this.lastPoint > this.rate * 0.1) {
      this.lastPoint = h.s0;
      if (h.s0 - this.points0 > this.rate * 3) {
        this.points.push({ x: h.s0, y: h.pts });
      } else if (this.points0 === undefined) {
        this.points0 = h.s0;
      }
      while (this.points.length && h.s0 - this.points[0].x > this.rate * 30) this.points.shift();
      const n = this.points.length;
      const span = n > 1 ? this.points[n - 1].x - this.points[0].x : 0;
      const nominal = 1e6 / this.rate;
      if (span > this.rate * 8) {
        const b = robustLine(this.points).b;
        if (Math.abs(b / nominal - 1) < 5e-4) this.usPerSample = b;
      }
    }
  }

  sAtUs(t) {
    return this.sRef + (t - this.ptsRef) / this.usPerSample;
  }
}

// ---------------------------------------------------------------------------
// Pedidos de retransmisión (solo por WebRTC: el WebSocket no pierde).

class NackTracker {
  constructor() {
    this.epoch = null;
    this.maxSeq = -1;
    this.missing = new Map();
    this.lost = 0;
    this.recovered = 0;
    this.seqToS = null;
  }

  onPacket(h) {
    if (h.epoch !== this.epoch) {
      this.epoch = h.epoch;
      this.maxSeq = h.seq;
      this.missing.clear();
      this.ref = { seq: h.seq, s0: h.s0, frames: h.frames };
      return;
    }
    if (this.missing.delete(h.seq)) this.recovered++;
    const now = performance.now();
    // Sin reproductor nadie consume la lista: que no crezca para siempre.
    for (const [seq, m] of this.missing) {
      if (now - m.first > 2000 || this.missing.size > 512) {
        this.missing.delete(seq);
        this.lost++;
      } else break;
    }
    if (h.seq > this.maxSeq + 1) {
      for (let s = Math.max(this.maxSeq + 1, h.seq - 300); s < h.seq; s++) {
        this.missing.set(s, { first: now, last: 0, tries: 0 });
      }
    }
    if (h.seq > this.maxSeq) {
      this.maxSeq = h.seq;
      this.ref = { seq: h.seq, s0: h.s0, frames: h.frames };
    }
  }

  // Devuelve los seq a pedir ahora.
  due(now, rttMs, readPos, rate) {
    const out = [];
    if (!this.ref) return out;
    for (const [seq, m] of this.missing) {
      const s = this.ref.s0 + (seq - this.ref.seq) * this.ref.frames;
      const aheadMs = ((s - readPos) / rate) * 1000;
      if (aheadMs < rttMs / 2 + 3 || m.tries >= 4) {
        this.missing.delete(seq);
        this.lost++;
        continue;
      }
      const wait = m.tries === 0 ? 2 : Math.max(rttMs * 1.5, 12);
      if (now - (m.tries === 0 ? m.first : m.last) >= wait) {
        m.tries++;
        m.last = now;
        out.push(seq);
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Estado

const S = {
  ws: null,
  wsOpen: false,
  pc: null,
  dc: null,
  mode: 'ws',
  welcome: null,
  ctx: null,
  node: null,
  gain: null,
  analyzer: null,
  wantPlay: false,
  stream: new StreamModel(),
  clock: new ClockSync(),
  out: new OutputClock(),
  nack: new NackTracker(),
  rhythm: new Rhythm(),
  lights: null,
  view: 'curve',
  player: null, // estadísticas del worklet
  server: null, // último mensaje "state"
  lastDcPacket: 0,
  dcSince: 0,
  lastMap: 0,
  trimMs: Number(localStorage.getItem('unisono.trim') || 0),
  volume: Number(localStorage.getItem('unisono.volume') || 0.9),
  name: localStorage.getItem('unisono.name') || '',
  calibrating: false,
  history: [], // para el gráfico de sincronía
  pending: [], // paquetes que llegaron antes de crear el reproductor
};

// ---------------------------------------------------------------------------
// Paquetes

function onBinary(buf, via) {
  const dv = new DataView(buf);
  if (buf.byteLength < 24 || dv.getUint8(0) !== MAGIC) return;
  const kind = dv.getUint8(1);
  const now = performance.now();
  if (kind === 2) {
    S.clock.add(dv.getFloat64(8, true), dv.getFloat64(16, true), now);
    return;
  }
  if (kind !== 1 || buf.byteLength < NET_HEADER) return;
  const h = {
    codec: dv.getUint8(2),
    channels: dv.getUint8(3),
    seq: dv.getUint32(4, true),
    epoch: dv.getUint32(8, true),
    rate: dv.getUint32(12, true),
    s0: dv.getFloat64(16, true),
    pts: dv.getFloat64(24, true),
    delayUs: dv.getUint32(32, true),
    frames: dv.getUint16(36, true),
    flags: dv.getUint8(38),
  };
  if (via === 'dc') S.lastDcPacket = now;

  if (S.stream.epoch !== h.epoch) {
    // Las épocas crecen; una "más vieja" (con vuelta de u32) es un paquete atrasado.
    if (S.stream.epoch !== null && ((S.stream.epoch - h.epoch) >>> 0) < 1e6) return;
    S.stream.reset(h);
    S.lastMap = 0;
    S.pending = [];
  }
  S.stream.add(h);
  S.nack.onPacket(h);

  const data = decode(buf, h);
  // El detector de ritmo analiza el audio apenas llega (antes de que suene).
  S.rhythm.push(h.s0, data, h.rate);
  const msg = {
    type: 'packet',
    epoch: h.epoch,
    s0: h.s0,
    frames: h.frames,
    channels: h.channels,
    rate: h.rate,
    retx: (h.flags & 2) !== 0,
    data,
  };
  if (S.node) {
    S.node.port.postMessage(msg, data.map((d) => d.buffer));
  } else {
    // Antes de darle play se guardan los últimos segundos, así al arrancar
    // el reproductor ya tiene lo que tiene que sonar en ese momento.
    S.pending.push(msg);
    while (S.pending.length > 1200 || (S.pending.length && h.s0 - S.pending[0].s0 > h.rate * 3)) S.pending.shift();
  }
  if (now - S.lastMap > 100) tick();
  else if (via === 'dc' && S.dc && S.player) sendNacks(now);
}

function decode(buf, h) {
  const n = h.frames, ch = h.channels;
  const out = [];
  for (let c = 0; c < ch; c++) out.push(new Float32Array(n));
  if (h.codec === 16) {
    const v = new Int16Array(buf, NET_HEADER, n * ch);
    for (let i = 0, k = 0; i < n; i++) for (let c = 0; c < ch; c++) out[c][i] = v[k++] / 32768;
  } else {
    const b = new Uint8Array(buf, NET_HEADER, n * ch * 3);
    for (let i = 0, k = 0; i < n; i++) {
      for (let c = 0; c < ch; c++, k += 3) {
        const v = ((b[k] | (b[k + 1] << 8) | (b[k + 2] << 16)) << 8) >> 8;
        out[c][i] = v / 8388608;
      }
    }
  }
  return out;
}

function sendNacks(now) {
  if (!S.dc || S.dc.readyState !== 'open' || !S.player) return;
  const rtt = isFinite(S.clock.rtt) ? S.clock.rtt : 20;
  const elapsed = ((now - S.player.at) / 1000) * S.stream.rate;
  const readPos = S.player.readPos + elapsed;
  const seqs = S.nack.due(now, rtt, readPos, S.stream.rate || 48000);
  if (!seqs.length) return;
  for (let i = 0; i < seqs.length; i += 200) {
    const part = seqs.slice(i, i + 200);
    const buf = new ArrayBuffer(8 + part.length * 4);
    const dv = new DataView(buf);
    dv.setUint8(0, MAGIC);
    dv.setUint8(1, 4);
    dv.setUint16(2, part.length, true);
    dv.setUint32(4, S.nack.epoch, true);
    part.forEach((s, j) => dv.setUint32(8 + j * 4, s, true));
    try { S.dc.send(buf); } catch { /* el canal se está cerrando */ }
  }
}

// Tareas periódicas. Se llaman desde la llegada de paquetes y además desde
// un setInterval: si la pestaña queda oculta, el navegador frena los timers
// pero no los eventos de red, así que el reloj y el mapa siguen al día.
const lastRun = {};
function due(key, ms, now) {
  if (now - (lastRun[key] || 0) < ms) return false;
  lastRun[key] = now;
  return true;
}

// Recalcula la recta frame → muestra y se la pasa al reproductor.
function tick() {
  const now = performance.now();
  S.lastMap = now;
  if (S.wsOpen && due('ping-ws', 500, now)) ping('ws');
  if (S.dc && S.dc.readyState === 'open' && due('ping-dc', 250, now)) ping('dc');
  if (due('stats', 1000, now)) sendStats();
  if (due('render', 250, now)) render();
  if (S.ctx && S.ctx.state === 'running') S.out.poll(S.ctx);
  sendNacks(now);
  updateTransport(now);
  if (!S.node || !S.out.ready || !S.clock.ready || S.stream.epoch === null) return;
  const rate = S.ctx.sampleRate;
  const delayUs = S.stream.delayUs || 0;
  const trimUs = S.trimMs * 1000;
  const sAt = (frame) => {
    const perf = S.out.perf((frame / rate) * 1000);
    const serverUs = S.clock.serverMs(perf) * 1000;
    return S.stream.sAtUs(serverUs - delayUs - trimUs);
  };
  const f0 = Math.round(S.ctx.currentTime * rate);
  const A = sAt(f0);
  const B = (sAt(f0 + rate) - A) / rate;
  S.node.port.postMessage({ type: 'map', epoch: S.stream.epoch, A, B, f0 });
}

// ---------------------------------------------------------------------------
// Transporte: WebRTC si anda, WebSocket si no.

function setMode(mode) {
  if (S.mode === mode) return;
  S.mode = mode;
  wsSend({ type: 'transport', mode });
  render();
}

function updateTransport(now) {
  const dcOpen = S.dc && S.dc.readyState === 'open';
  const dcFresh = dcOpen && now - S.lastDcPacket < 400;
  if (dcFresh) {
    if (!S.dcSince) S.dcSince = now;
    if (S.mode !== 'p2p' && now - S.dcSince > 1000) setMode('p2p');
  } else {
    S.dcSince = 0;
    const streaming = S.server && S.server.streaming;
    if (S.mode === 'p2p' && (streaming || !dcOpen)) setMode('ws');
  }
}

function wsSend(obj) {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj));
}

function ping(via) {
  const buf = new ArrayBuffer(16);
  const dv = new DataView(buf);
  dv.setUint8(0, MAGIC);
  dv.setUint8(1, 3);
  dv.setFloat64(8, performance.now(), true);
  try {
    if (via === 'dc') S.dc.send(buf);
    else S.ws.send(buf);
  } catch { /* se reintenta en el próximo ping */ }
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  S.ws = ws;
  ws.onopen = () => {
    S.wsOpen = true;
    wsSend({ type: 'hello', name: S.name || defaultName() });
    // Ráfaga de pings para tener reloj enseguida.
    for (let i = 0; i < 8; i++) setTimeout(() => ws.readyState === 1 && ping('ws'), i * 60);
    render();
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return onBinary(e.data, 'ws');
    const m = JSON.parse(e.data);
    if (m.type === 'welcome') {
      S.welcome = m;
      // Puede ser otro servidor (se reinició): se acepta cualquier época.
      S.stream.epoch = null;
      startRtc();
    } else if (m.type === 'answer') {
      S.pc && S.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(console.warn);
    } else if (m.type === 'cand') {
      S.pc && S.pc.addIceCandidate({ candidate: m.candidate, sdpMLineIndex: 0 }).catch(() => {});
    } else if (m.type === 'rtc') {
      if (m.state === 'closed' || m.state === 'failed') restartRtcSoon();
    } else if (m.type === 'state') {
      S.server = m;
      renderSong(m.song);
      render();
    }
  };
  ws.onclose = () => {
    S.wsOpen = false;
    S.ws = null;
    closeRtc();
    render();
    setTimeout(connect, 1500);
  };
}

function defaultName() {
  return /Mac/.test(navigator.platform) ? 'Mac' : 'Oyente';
}

function closeRtc() {
  try { S.dc && S.dc.close(); } catch {}
  try { S.pc && S.pc.close(); } catch {}
  S.dc = null;
  S.pc = null;
  S.dcSince = 0;
}

let rtcRestart = null;
function restartRtcSoon() {
  if (rtcRestart) return;
  rtcRestart = setTimeout(() => {
    rtcRestart = null;
    if (S.wsOpen) startRtc();
  }, 4000);
}

async function startRtc() {
  closeRtc();
  if (!window.RTCPeerConnection) return;
  const iceServers = (S.welcome && S.welcome.iceServers) || [];
  const pc = new RTCPeerConnection({ iceServers: iceServers.length ? [{ urls: iceServers }] : [] });
  const dc = pc.createDataChannel('audio', { ordered: false, maxRetransmits: 0 });
  dc.binaryType = 'arraybuffer';
  S.pc = pc;
  S.dc = dc;
  dc.onmessage = (e) => onBinary(e.data, 'dc');
  dc.onopen = () => {
    for (let i = 0; i < 10; i++) setTimeout(() => dc.readyState === 'open' && ping('dc'), i * 40);
    render();
  };
  dc.onclose = () => {
    if (S.dc === dc) restartRtcSoon();
    render();
  };
  pc.onicecandidate = (e) => {
    if (e.candidate && e.candidate.candidate) wsSend({ type: 'cand', candidate: e.candidate.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' && S.pc === pc) restartRtcSoon();
    render();
  };
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsSend({ type: 'offer', sdp: pc.localDescription.sdp });
  } catch (e) {
    console.warn('WebRTC no disponible', e);
  }
}

// ---------------------------------------------------------------------------
// Audio

async function startAudio() {
  if (!window.isSecureContext || !window.AudioWorkletNode) {
    showInsecure();
    return;
  }
  if (!S.ctx) {
    // A la frecuencia nativa de la placa: si se fuerza otra, el navegador
    // remuestrea por dentro con un buffer que va y viene, y la hora que
    // reporta de la salida deja de ser confiable. El cambio de frecuencia
    // (por ejemplo 48 kHz → 44,1 kHz) lo hace el reproductor, con un filtro
    // sinc de alta calidad.
    const ctx = new AudioContext({ latencyHint: 'playback' });
    await ctx.audioWorklet.addModule('worklet.js');
    const node = new AudioWorkletNode(ctx, 'unisono-player', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.port.onmessage = (e) => {
      if (e.data.type === 'stats') {
        S.player = { ...e.data, at: performance.now() };
        recordHistory();
      }
    };
    const gain = ctx.createGain();
    gain.gain.value = S.volume;
    node.connect(gain).connect(ctx.destination);
    S.analyzer.attach(ctx, node);
    S.ctx = ctx;
    S.node = node;
    S.gain = gain;
    S.out = new OutputClock();
    // Al volver de una pausa el reloj del contexto quedó atrás: se mide de
    // nuevo y el reproductor se re-ancla sin contarlo como corte.
    ctx.onstatechange = () => {
      if (ctx.state === 'running') {
        S.out = new OutputClock();
        node.port.postMessage({ type: 'reanchor' });
      }
    };
    for (const m of S.pending) node.port.postMessage(m, m.data.map((d) => d.buffer));
    S.pending = [];
  }
  await S.ctx.resume();
  S.wantPlay = true;
  // iPhone: que suene aunque el interruptor de silencio esté puesto.
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  keepAwake();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'Unísono', artist: 'En vivo desde Ableton' });
  }
  render();
}

// Que la pantalla no se apague mientras se escucha (en el celu, al
// bloquearse, el navegador corta el audio).
async function keepAwake() {
  try {
    if (!S.wakeLock && navigator.wakeLock && document.visibilityState === 'visible') {
      S.wakeLock = await navigator.wakeLock.request('screen');
      S.wakeLock.addEventListener('release', () => (S.wakeLock = null));
    }
  } catch { /* el navegador no lo permite: no pasa nada */ }
}
document.addEventListener('visibilitychange', () => {
  if (S.wantPlay && document.visibilityState === 'visible') keepAwake();
});

async function stopAudio() {
  S.wantPlay = false;
  try { S.wakeLock && (await S.wakeLock.release()); } catch {}
  if (S.ctx) await S.ctx.suspend();
  render();
}

// ---------------------------------------------------------------------------
// Estadísticas al servidor e historial para el gráfico

function sendStats() {
  const p = S.player;
  wsSend({
    type: 'stats',
    transport: S.mode,
    rttMs: isFinite(S.clock.rtt) ? S.clock.rtt : 0,
    marginMs: p && p.playing && p.minLeadMs !== null ? p.minLeadMs : null,
    syncMs: p && p.playing ? p.errMs : null,
    gapsTotal: p ? p.gaps : 0,
    calibrating: S.calibrating,
    trimMs: S.trimMs,
    playing: !!(p && p.playing && S.wantPlay),
  });
}

function recordHistory() {
  const p = S.player;
  const now = performance.now();
  const last = S.history[S.history.length - 1];
  if (last && now - last.t < 250) return;
  S.history.push({
    t: now,
    margin: p.playing && p.minLeadMs !== null ? p.minLeadMs : null,
    err: p.playing ? p.errMs : null,
    gaps: p.gaps,
  });
  while (S.history.length && now - S.history[0].t > 90000) S.history.shift();
}

// ---------------------------------------------------------------------------
// Interfaz

function fmt(v, d = 0, unit = ' ms') {
  return v === null || v === undefined || !isFinite(v) ? '—' : `${v.toFixed(d)}${unit}`;
}

function setTrim(ms) {
  S.trimMs = Math.round(Math.max(-500, Math.min(500, ms)) * 10) / 10;
  localStorage.setItem('unisono.trim', String(S.trimMs));
  $('trim').value = String(Math.max(-200, Math.min(200, S.trimMs)));
  tick();
  render();
}

function render() {
  const p = S.player;
  const srv = S.server;
  const plugin = srv && srv.plugin;
  const playing = S.wantPlay && p && p.playing;

  // Conexión
  let conn = 'Conectando…', connClass = 'warn';
  if (!S.wsOpen) {
    conn = 'Sin conexión con el servidor';
    connClass = 'bad';
  } else if (S.mode === 'p2p') {
    conn = 'Directo (P2P)';
    connClass = 'ok';
  } else {
    conn = S.dc && S.dc.readyState === 'open' ? 'Pasando a directo…' : 'Vía servidor';
    connClass = 'ok';
  }
  $('conn').textContent = conn;
  $('conn-dot').className = `dot ${connClass}`;

  let src = 'Ableton: plugin no encontrado', srcClass = 'bad';
  if (plugin) {
    if (srv.streaming) {
      src = `Ableton · ${(plugin.sample_rate / 1000).toFixed(1)} kHz · ${S.welcome ? S.welcome.codec : 24} bits`;
      srcClass = 'ok';
    } else if (!plugin.processing) {
      src = 'Ableton: el plugin no está procesando';
      srcClass = 'warn';
    } else {
      src = 'Ableton: transmisión apagada';
      srcClass = 'warn';
    }
  }
  $('src').textContent = src;
  $('src-dot').className = `dot ${srcClass}`;

  $('play').textContent = S.wantPlay ? 'Pausar' : 'Escuchar';
  $('play').classList.toggle('on', S.wantPlay);

  // Números de sincronía
  const delayMs = S.stream.delayUs !== undefined ? S.stream.delayUs / 1000 : null;
  $('m-delay').textContent = fmt(delayMs);
  $('m-delay-mode').textContent = plugin ? (plugin.auto ? 'automático' : 'manual') : '';
  $('m-err').textContent = playing ? fmt(Math.abs(p.errMs), 2) : '—';
  $('m-margin').textContent = playing ? fmt(p.minLeadMs) : '—';
  $('m-net').textContent = isFinite(S.clock.rtt) ? fmt(S.clock.rtt, 1) : '—';
  $('m-out').textContent = S.ctx ? fmt(S.out.latencyMs, 0) : '—';
  $('m-gaps').textContent = p ? String(p.gaps) : '0';
  $('m-fixed').textContent = String(S.nack.recovered);
  const ppm = p && playing ? p.devPpm : null;
  $('m-speed').textContent = ppm === null ? '—' : `${ppm >= 0 ? '+' : ''}${ppm.toFixed(0)} ppm`;

  $('trim-val').textContent = `${S.trimMs >= 0 ? '+' : ''}${S.trimMs.toFixed(1)} ms`;

  // Oyentes
  const list = $('listeners');
  const items = [];
  if (plugin) items.push(`<li><span class="dot ok"></span>Ableton <em>delay ${fmt(plugin.delay_ms)}</em></li>`);
  for (const l of (srv && srv.listeners) || []) {
    const tag = l.me ? ' <em>(vos)</em>' : '';
    const tr = l.transport === 'p2p' ? 'P2P' : 'servidor';
    const cls = l.gaps > 0 ? 'warn' : l.margin_ms === null ? 'muted' : 'ok';
    items.push(`<li><span class="dot ${cls}"></span>${escapeHtml(l.name)}${tag} <em>${tr}</em></li>`);
  }
  list.innerHTML = items.join('');

  if (srv && srv.calib && !S.calibrating) {
    $('calib-status').textContent = 'Alguien está calibrando: vas a escuchar clicks.';
  }
  drawHistory();
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Gráfico de margen y error de los últimos 90 s.
function drawHistory() {
  const canvas = $('history');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const now = performance.now();
  const span = 90000;
  const delayMs = S.stream.delayUs ? S.stream.delayUs / 1000 : 200;
  const top = Math.max(50, delayMs);
  const x = (t) => w - ((now - t) / span) * w;
  const y = (v) => h - 4 - (Math.max(0, Math.min(top, v)) / top) * (h - 8);
  g.strokeStyle = 'rgba(255,255,255,0.06)';
  g.beginPath();
  g.moveTo(0, y(0) + 0.5);
  g.lineTo(w, y(0) + 0.5);
  g.stroke();
  const line = (key, color, scale = 1) => {
    g.strokeStyle = color;
    g.lineWidth = 1.5;
    g.beginPath();
    let pen = false;
    for (const pt of S.history) {
      const v = pt[key];
      if (v === null) { pen = false; continue; }
      const X = x(pt.t), Y = y(Math.abs(v) * scale);
      if (pen) g.lineTo(X, Y); else g.moveTo(X, Y);
      pen = true;
    }
    g.stroke();
  };
  line('margin', 'rgba(124,196,255,0.9)');
  line('err', 'rgba(242,182,60,0.9)', 10);
  // Cortes
  g.fillStyle = 'rgba(255,107,107,0.9)';
  for (let i = 1; i < S.history.length; i++) {
    if (S.history[i].gaps > S.history[i - 1].gaps) g.fillRect(x(S.history[i].t) - 1, 0, 2, h);
  }
}

function showInsecure() {
  $('insecure').hidden = false;
  fetch('info').then((r) => r.json()).then((info) => {
    const wifi = (info.urls || []).find((u) => u.url.startsWith('https://'));
    if (wifi) {
      const a = $('secure-link');
      a.href = wifi.url;
      a.textContent = wifi.url;
    }
  }).catch(() => {});
}

function setupUi() {
  $('play').onclick = () => (S.wantPlay ? stopAudio() : startAudio());
  const vol = $('volume');
  vol.value = String(Math.round(S.volume * 100));
  vol.oninput = () => {
    S.volume = Number(vol.value) / 100;
    localStorage.setItem('unisono.volume', String(S.volume));
    if (S.gain) S.gain.gain.setTargetAtTime(S.volume, S.ctx.currentTime, 0.02);
  };
  const trim = $('trim');
  trim.value = String(S.trimMs);
  trim.oninput = () => setTrim(Number(trim.value));
  for (const b of document.querySelectorAll('[data-trim]')) {
    b.onclick = () => setTrim(S.trimMs + Number(b.dataset.trim));
  }
  $('trim-reset').onclick = () => setTrim(0);
  const name = $('name');
  name.value = S.name;
  name.onchange = () => {
    S.name = name.value.trim();
    localStorage.setItem('unisono.name', S.name);
    wsSend({ type: 'name', name: S.name || defaultName() });
  };
  for (const b of document.querySelectorAll('[data-view]')) {
    b.onclick = () => setView(b.dataset.view);
  }
  const strobe = $('strobe');
  const strobeOn = localStorage.getItem('unisono.strobe') !== '0';
  strobe.classList.toggle('on', strobeOn);
  strobe.onclick = () => {
    const on = !strobe.classList.contains('on');
    strobe.classList.toggle('on', on);
    localStorage.setItem('unisono.strobe', on ? '1' : '0');
    if (S.lights) S.lights.strobe = on;
  };
  $('fullscreen').onclick = toggleFullscreen;
  const stereo = $('stereo');
  stereo.classList.toggle('on', localStorage.getItem('unisono.stereo') !== '0');
  stereo.onclick = () => {
    const on = !stereo.classList.contains('on');
    stereo.classList.toggle('on', on);
    localStorage.setItem('unisono.stereo', on ? '1' : '0');
    if (S.analyzer) S.analyzer.setStereo(on);
  };
  // El analizador anda desde que se abre la página: sin Escuchar dibuja el
  // audio que llega por la red, en el punto que estaría sonando.
  S.analyzer = new Analyzer($('analyzer'), () => S.out.latencyMs, analyzerFeed);
  S.analyzer.setStereo(localStorage.getItem('unisono.stereo') !== '0');
  S.analyzer.start();
  setView(localStorage.getItem('unisono.view') || 'lights');
  requestAnimationFrame(hudLoop);
  $('calibrate').onclick = runCalibration;
  if (!window.isSecureContext) showInsecure();
}

// ---------------------------------------------------------------------------
// Luces

// Muestra del stream que está sonando en el instante `perf`.
function heardSample(perf) {
  if (!S.clock.ready || S.stream.epoch === null) return null;
  const serverUs = S.clock.serverMs(perf) * 1000;
  return S.stream.sAtUs(serverUs - (S.stream.delayUs || 0) - S.trimMs * 1000);
}

// La pantalla muestra el cuadro un refresco después de dibujarlo.
const DISPLAY_LAG_MS = 16;

function lightSnapshot(now) {
  const s = heardSample(now + DISPLAY_LAG_MS);
  const r = S.rhythm;
  // Sin audio reciente (o con el análisis atrás de lo que suena) no hay show.
  if (s === null || r.newest < 0 || s > r.newest || r.newest - s > r.rate * 5) return null;
  return r.snapshot(s);
}

// Tema que está sonando (lo averigua el servidor): null, {known:false} o
// {known:true, title, artist, cover, url}.
function renderSong(song) {
  const key = JSON.stringify(song || null);
  if (key === renderSong.key) return;
  renderSong.key = key;
  const box = $('song'), cover = $('song-cover');
  box.hidden = !song;
  if (!song) return;
  box.classList.toggle('unknown', !song.known);
  $('song-title').textContent = song.known ? song.title : 'Desconocido';
  $('song-artist').textContent = song.known ? song.artist : '';
  if (song.known && song.url) box.href = song.url;
  else box.removeAttribute('href');
  cover.hidden = !(song.known && song.cover);
  if (!cover.hidden) {
    cover.onerror = () => (cover.hidden = true);
    cover.src = song.cover;
  } else {
    cover.removeAttribute('src');
  }
  // Que la entrada se vuelva a animar con cada tema nuevo.
  box.style.animation = 'none';
  void box.offsetWidth;
  box.style.animation = '';
}

function analyzerFeed(now) {
  const s = heardSample(now + DISPLAY_LAG_MS);
  const r = S.rhythm;
  if (s === null || r.newest < 0 || s > r.newest || r.newest - s > r.rate * 2) return null;
  return { L: r.ringL, R: r.ringR, stamp: r.stamp, mask: r.mask, end: Math.round(s), rate: r.rate };
}

function setView(view) {
  S.view = view;
  localStorage.setItem('unisono.view', view);
  document.querySelectorAll('[data-view]').forEach((x) => x.classList.toggle('on', x.dataset.view === view));
  const lights = view === 'lights';
  $('analyzer').hidden = lights;
  $('lights').hidden = !lights;
  $('strobe').hidden = !lights;
  $('stereo').hidden = lights;
  if (lights) {
    if (!S.lights) {
      const hud = { bpm: $('hud-bpm'), dots: [...document.querySelectorAll('.hud-beats i')], state: $('hud-state') };
      try {
        S.lights = new LightShow($('lights'), hud);
        S.lights.strobe = localStorage.getItem('unisono.strobe') !== '0';
      } catch (e) {
        console.warn('Sin luces:', e);
        return;
      }
    }
    S.lights.start(lightSnapshot);
  } else if (S.lights) {
    S.lights.stop();
  }
  if (S.analyzer) {
    S.analyzer.setPaused(lights);
    if (!lights) S.analyzer.setMode(view);
  }
}

// En la vista de espectro el HUD (BPM, compás) lo actualiza este bucle.
function hudLoop(now) {
  requestAnimationFrame(hudLoop);
  if (S.view === 'lights' || now - (hudLoop.at || 0) < 80) return;
  hudLoop.at = now;
  const snap = lightSnapshot(now);
  const bpm = $('hud-bpm'), state = $('hud-state');
  bpm.textContent = snap && snap.confident ? `${snap.bpm.toFixed(snap.bpm < 100 ? 1 : 0)} BPM` : '— BPM';
  document.querySelectorAll('.hud-beats i').forEach((d, i) => {
    d.hidden = i >= ((snap && snap.meter) || 4);
    d.classList.toggle('on', !!snap && snap.confident && snap.inBar === i && snap.beatAge < 60 / Math.max(60, snap.bpm));
  });
  const names = { calma: 'Calma', groove: 'Groove', subiendo: 'Subiendo', drop: 'Drop' };
  state.textContent = snap ? names[snap.state] : '';
  state.dataset.state = snap ? snap.state : '';
}

function toggleFullscreen() {
  const el = $('scope');
  const doc = document;
  if (doc.fullscreenElement || doc.webkitFullscreenElement) {
    (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc);
    return;
  }
  if (el.classList.contains('immersive')) {
    el.classList.remove('immersive');
    return;
  }
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (req) {
    req.call(el).catch(() => el.classList.add('immersive'));
  } else {
    // iPhone: sin pantalla completa para elementos; se ocupa toda la ventana.
    el.classList.add('immersive');
  }
}

async function runCalibration() {
  if (S.calibrating) return;
  if (!S.wantPlay) await startAudio();
  if (!S.ctx) return;
  S.calibrating = true;
  $('calibrate').disabled = true;
  const status = $('calib-status');
  try {
    await calibrate({
      ctx: S.ctx,
      setCalib: (on) => wsSend({ type: 'calib', on }),
      getTrim: () => S.trimMs,
      setTrim,
      onStatus: (text) => (status.textContent = text),
    });
  } catch (e) {
    status.textContent = `No se pudo calibrar: ${e.message || e}`;
  } finally {
    wsSend({ type: 'calib', on: false });
    S.calibrating = false;
    $('calibrate').disabled = false;
  }
}

// ---------------------------------------------------------------------------

// Para mirar el estado desde la consola: `unisono`.
window.unisono = S;

setupUi();
connect();
setInterval(tick, 100);
