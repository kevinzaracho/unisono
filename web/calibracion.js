// Calibración con el micrófono.
//
// Mientras dura, el plugin reemplaza la música por un click por segundo:
// 1100 Hz por los parlantes de Ableton y 2900 Hz por el stream (o sea, por
// los parlantes de esta compu). El micrófono escucha los dos; separándolos
// por frecuencia se mide cuánto después llega el de acá, y se corrige el
// ajuste fino. El retardo del micrófono afecta igual a los dos clicks, así
// que no importa.

const ABLETON_HZ = 1100;
const HERE_HZ = 2900;
const BURST_S = 0.010;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Envolvente de un burst a la frecuencia `hz`: demodulación I/Q y un filtro
// triangular del largo del burst (aproxima el filtro adaptado a la ventana
// de Hann). Los dos tonos pasan por el mismo filtro, así que el retardo del
// filtro se cancela al restar.
function envelope(x, sr, hz) {
  const n = x.length;
  const w = (2 * Math.PI * hz) / sr;
  const I = new Float32Array(n), Q = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    I[k] = x[k] * Math.cos(w * k);
    Q[k] = x[k] * Math.sin(w * k);
  }
  const m = Math.max(2, Math.round((BURST_S * sr) / 2));
  const box = (a) => {
    const out = new Float32Array(n);
    let acc = 0;
    for (let k = 0; k < n; k++) {
      acc += a[k];
      if (k >= m) acc -= a[k - m];
      out[k] = acc / m;
    }
    return out;
  };
  const I2 = box(box(I)), Q2 = box(box(Q));
  const env = new Float32Array(n);
  for (let k = 0; k < n; k++) env[k] = Math.hypot(I2[k], Q2[k]);
  return env;
}

// Picos de la envolvente (uno por click), con posición fraccionaria.
function peaks(env, sr) {
  const sorted = Float32Array.from(env).sort();
  const noise = sorted[Math.floor(sorted.length * 0.5)];
  const max = sorted[sorted.length - 1];
  const thr = Math.max(noise * 8, max * 0.3);
  if (!(max > noise * 8)) return { list: [], snr: max / (noise || 1e-9) };
  const minGap = Math.round(0.5 * sr);
  const list = [];
  let k = 0;
  while (k < env.length) {
    if (env[k] < thr) { k++; continue; }
    let best = k;
    const end = Math.min(env.length, k + Math.round(0.05 * sr));
    for (let j = k; j < end; j++) if (env[j] > env[best]) best = j;
    const a = env[best - 1] || env[best], b = env[best], c = env[best + 1] || env[best];
    const den = a - 2 * b + c;
    const frac = den !== 0 ? (0.5 * (a - c)) / den : 0;
    list.push(best + Math.max(-1, Math.min(1, frac)));
    k = best + minGap;
  }
  return { list, snr: max / (noise || 1e-9) };
}

export function analyze(x, sr) {
  const ableton = peaks(envelope(x, sr, ABLETON_HZ), sr);
  const here = peaks(envelope(x, sr, HERE_HZ), sr);
  const diffs = [];
  for (const a of ableton.list) {
    let best = null;
    for (const b of here.list) if (best === null || Math.abs(b - a) < Math.abs(best - a)) best = b;
    if (best !== null && Math.abs(best - a) < 0.45 * sr) diffs.push(((best - a) / sr) * 1000);
  }
  if (diffs.length < 3) {
    return { ok: false, heardAbleton: ableton.list.length >= 2, heardHere: here.list.length >= 2 };
  }
  const diff = median(diffs);
  const spread = median(diffs.map((d) => Math.abs(d - diff)));
  return { ok: true, diff, spread, n: diffs.length };
}

async function record(ctx, source, seconds) {
  const node = new AudioWorkletNode(ctx, 'unisono-recorder', { numberOfOutputs: 1 });
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node);
  node.connect(mute).connect(ctx.destination);
  const chunks = [];
  let total = 0;
  const want = Math.round(seconds * ctx.sampleRate);
  await new Promise((resolve) => {
    node.port.onmessage = (e) => {
      chunks.push(e.data.data);
      total += e.data.data.length;
      if (total >= want) resolve();
    };
  });
  node.port.postMessage('stop');
  source.disconnect(node);
  node.disconnect();
  const out = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

export async function calibrate({ ctx, setCalib, getTrim, setTrim, onStatus }) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('este navegador no da acceso al micrófono');
  }
  onStatus('Pidiendo permiso para el micrófono…');
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  });
  const source = ctx.createMediaStreamSource(mic);
  setCalib(true);
  const keepAlive = setInterval(() => setCalib(true), 3000);
  try {
    for (let pass = 1; pass <= 4; pass++) {
      onStatus(pass === 1 ? 'Escuchando los clicks…' : 'Verificando…');
      await sleep(pass === 1 ? 2000 : 1500);
      const x = await record(ctx, source, 5);
      const r = analyze(x, ctx.sampleRate);
      if (!r.ok) {
        if (!r.heardAbleton && !r.heardHere) throw new Error('no se escucha ningún click. ¿El plugin está transmitiendo y el volumen arriba?');
        if (!r.heardAbleton) throw new Error('no escucho los parlantes de Ableton (click grave). Acercá la compu o subí el volumen allá.');
        throw new Error('no escucho esta compu (click agudo). Si usás auriculares, acercalos al micrófono.');
      }
      const sign = r.diff >= 0 ? 'después' : 'antes';
      onStatus(`Esta compu sonaba ${Math.abs(r.diff).toFixed(1)} ms ${sign} que Ableton.`);
      if (Math.abs(r.diff) < 0.75) {
        onStatus(`Listo: sincronizado (±${Math.max(0.1, r.spread).toFixed(1)} ms). Ajuste fino ${getTrim().toFixed(1)} ms.`);
        return;
      }
      setTrim(getTrim() - r.diff);
    }
    onStatus(`Quedó cerca: ajuste fino ${getTrim().toFixed(1)} ms. Probá de nuevo si hace falta.`);
  } finally {
    clearInterval(keepAlive);
    setCalib(false);
    mic.getTracks().forEach((t) => t.stop());
    source.disconnect();
  }
}
