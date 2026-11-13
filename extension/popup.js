const $ = (id) => document.getElementById(id);
const guardar = (o) => chrome.storage.local.set(o);
let cfg = null;

function pintar(m) {
  const { estado, sync } = m;
  cfg = m.cfg;
  $("ms").innerHTML = estado.activo ? `+${estado.ms} <small>ms de retraso en el video</small>` : "Sin retraso";
  $("motivoTxt").textContent = estado.motivo;
  $("punto").classList.toggle("ok", estado.activo);
  $("detalle").textContent =
    cfg.modo === "auto" && sync?.streaming
      ? `Unísono ${Math.round(sync.delayMs)} ms${sync.auto ? " (auto)" : ""} + Ableton ` +
        `${Math.round(sync.outLatencyMs + sync.bufferMs)} ms` +
        (cfg.ajusteMs ? ` ${cfg.ajusteMs > 0 ? "+" : "−"} ajuste ${Math.abs(cfg.ajusteMs)} ms` : "")
      : "";

  document.querySelector(`input[name=modo][value=${cfg.modo}]`).checked = true;
  $("bloqueAuto").hidden = cfg.modo !== "auto";
  $("bloqueManual").hidden = cfg.modo !== "manual";
  $("ajuste").value = cfg.ajusteMs;
  $("ajusteTxt").textContent = `${cfg.ajusteMs > 0 ? "+" : ""}${cfg.ajusteMs} ms`;
  $("manual").value = cfg.manualMs;
  $("manualTxt").textContent = `${cfg.manualMs} ms`;
  $("subs").checked = cfg.subs;
}

chrome.runtime.connect({ name: "popup" }).onMessage.addListener(pintar);

for (const r of document.querySelectorAll("input[name=modo]")) {
  r.addEventListener("change", () => guardar({ modo: r.value }));
}
$("ajuste").addEventListener("input", (e) => guardar({ ajusteMs: +e.target.value }));
$("manual").addEventListener("input", (e) => guardar({ manualMs: +e.target.value }));
$("subs").addEventListener("change", (e) => guardar({ subs: e.target.checked }));
for (const b of document.querySelectorAll(".pasos button")) {
  b.addEventListener("click", () => {
    const d = +b.dataset.d;
    guardar({ ajusteMs: d === 0 ? 0 : Math.max(-300, Math.min(300, cfg.ajusteMs + d)) });
  });
}
