// Le pregunta al servidor de Unísono (en esta compu) qué delay está aplicando
// y se lo pasa a las páginas que tienen un video. Solo pregunta mientras haya
// alguna página (o el popup) conectada.

const DEFECTO = { modo: "auto", manualMs: 1500, ajusteMs: 0, subs: true, puerto: 4747 };
// Si el plugin deja de mandar audio un momento, el video sigue retrasado este
// tiempo antes de volver a lo normal (para que no parpadee).
const AGUANTE_MS = 3000;

let cfg = { ...DEFECTO };
let sync = null; // última respuesta de /sync, o null si no hay servidor
let fallos = 0;
let timer = null;
let ultimo = { ms: 0, cuando: 0 }; // último retraso automático válido
const puertos = new Set();

const listo = chrome.storage.local.get(DEFECTO).then((c) => {
  cfg = c;
});

chrome.storage.onChanged.addListener((cambios) => {
  for (const k in cambios) cfg[k] = cambios[k].newValue;
  difundir();
});

chrome.runtime.onConnect.addListener((p) => {
  puertos.add(p);
  p.onDisconnect.addListener(() => puertos.delete(p));
  listo.then(() => {
    try {
      p.postMessage(mensaje());
    } catch {}
    if (!timer) sondear();
  });
});

function estado() {
  if (cfg.modo === "off") return { activo: false, ms: 0, motivo: "Apagado" };
  if (cfg.modo === "manual") {
    return { activo: cfg.manualMs >= 15, ms: cfg.manualMs, motivo: "Retraso fijo" };
  }
  let motivo;
  if (!sync) motivo = "El servidor de Unísono no está abierto";
  else if (!sync.plugin) motivo = "El plugin no está cargado en Ableton";
  else if (!sync.streaming) motivo = "El plugin no está mandando audio";
  else {
    // Lo que tarda el sonido desde que sale de Chrome hasta que se escucha:
    // entrada de Ableton (un buffer) + delay de Unísono + salida de Ableton.
    const ms = Math.round(sync.delayMs + sync.outLatencyMs + sync.bufferMs + cfg.ajusteMs);
    ultimo = { ms, cuando: Date.now() };
    return { activo: ms >= 15, ms, motivo: "En sincronía con Unísono" };
  }
  if (Date.now() - ultimo.cuando < AGUANTE_MS) {
    return { activo: ultimo.ms >= 15, ms: ultimo.ms, motivo };
  }
  return { activo: false, ms: 0, motivo };
}

function mensaje() {
  return { estado: estado(), subs: cfg.subs, sync, cfg };
}

function difundir() {
  const m = mensaje();
  for (const p of puertos) {
    try {
      p.postMessage(m);
    } catch {
      puertos.delete(p);
    }
  }
  const { activo, ms } = m.estado;
  chrome.action.setBadgeBackgroundColor({ color: "#2b6cb0" });
  chrome.action.setBadgeText({
    text: !activo ? "" : ms >= 1000 ? (ms / 1000).toFixed(1) + "s" : String(ms),
  });
}

async function sondear() {
  timer = null;
  if (!puertos.size) {
    chrome.action.setBadgeText({ text: "" });
    return;
  }
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.puerto}/sync`, {
      cache: "no-store",
      signal: AbortSignal.timeout(700),
    });
    if (!r.ok) throw new Error(r.status);
    sync = await r.json();
    fallos = 0;
  } catch {
    if (++fallos >= 3) sync = null;
  }
  difundir();
  if (!timer) timer = setTimeout(sondear, sync ? 250 : 1000);
}
