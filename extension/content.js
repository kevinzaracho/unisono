// Retrasa lo que se ve de cada <video> con sonido: copia cada cuadro, lo guarda
// y lo dibuja en un canvas encima del video cuando pasó el retraso. Lo mismo
// con los subtítulos. El retraso lo manda background.js (lo saca de Unísono).
(() => {
  if (window.__unisonoSync) return;
  window.__unisonoSync = true;

  // Memoria máxima para los cuadros guardados; si no alcanza, se achican.
  const PRESUPUESTO = 480e6;

  // Subtítulos dibujados en HTML por el reproductor. Los "conocidos" son el
  // contenedor fijo de cada reproductor; los "genéricos" se aceptan solo si
  // no se pueden clickear y no tienen botones adentro.
  const CONOCIDOS =
    ".jw-captions, .vjs-text-track-display, .plyr__captions, .shaka-text-container, " +
    ".art-subtitle, .dplayer-subtitle, .bmpui-ui-subtitle-overlay, .vds-captions, " +
    "[data-media-captions], .ytp-caption-window-container";
  const GENERICOS = '[class*="subtitle" i], [class*="caption" i], [class*="cue" i]';
  const SEL = CONOCIDOS + ", " + GENERICOS;
  const INTERACTIVO = "button, input, a[href], select, textarea, video, [role=button]";

  const ESTILOS = [
    "display", "box-sizing", "font-family", "font-size", "font-weight", "font-style",
    "font-variant", "line-height", "letter-spacing", "word-spacing", "color",
    "background-color", "text-shadow", "text-align", "text-transform", "text-decoration",
    "white-space", "word-break", "padding", "margin", "border", "border-radius",
    "-webkit-text-stroke", "paint-order", "-webkit-box-decoration-break", "direction",
    "unicode-bidi", "writing-mode", "visibility", "box-shadow", "flex-direction",
    "justify-content", "align-items", "gap",
  ];
  // Solo para lo de adentro: la raíz se ubica aparte.
  const ESTILOS_HIJOS = [
    "position", "top", "left", "right", "bottom", "width", "height", "max-width",
    "transform", "opacity",
  ];

  let estado = { activo: false, ms: 0 };
  let conSubs = true;
  let puerto = null;
  let sinPuertoDesde = 0;
  const retrasos = new Map();

  const hoja = document.createElement("style");
  hoja.textContent = "[data-unisono-sub]{opacity:0!important}";

  function clonar(orig) {
    const copia = orig.cloneNode(true);
    const a = [orig, ...orig.querySelectorAll("*")];
    const b = [copia, ...copia.querySelectorAll("*")];
    a.forEach((o, i) => {
      const cs = getComputedStyle(o);
      let s = "";
      for (const p of ESTILOS) s += `${p}:${cs.getPropertyValue(p)};`;
      if (i > 0) for (const p of ESTILOS_HIJOS) s += `${p}:${cs.getPropertyValue(p)};`;
      const n = b[i];
      n.removeAttribute("class");
      n.removeAttribute("id");
      n.removeAttribute("data-unisono-sub");
      n.setAttribute("style", s);
    });
    return copia;
  }

  class Retraso {
    constructor(v) {
      this.v = v;
      this.on = false;
      this.q = []; // cuadros: { t: hora en que se vio el original, bmp }
      this.actual = null;
      this.fps = 30;
      this.ultT = 0;
      this.ultRaf = 0;
      this.refresco = 16.7; // ms entre refrescos de pantalla
      this.geo = "";
      this.fit = "contain";
      this.canales = new Map(); // contenedor de subtítulos → { q, capa, obs }
      this.nativo = null;
      this.pistas = new WeakSet();

      const h = (this.host = document.createElement("unisono-sync"));
      h.style.cssText =
        "position:absolute;pointer-events:none;overflow:hidden;background:#000;margin:0;padding:0;border:0;display:block;";
      const c = (this.canvas = document.createElement("canvas"));
      c.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;display:block;";
      this.ctx = c.getContext("2d", { alpha: false });
      this.subs = document.createElement("div");
      this.subs.style.cssText = "position:absolute;inset:0;";
      this.cartel = document.createElement("div");
      this.cartel.style.cssText =
        "position:absolute;left:12px;top:12px;padding:4px 9px;border-radius:6px;background:rgba(0,0,0,.6);" +
        "color:#fff;font:600 12px/1.4 system-ui,sans-serif;opacity:0;transition:opacity .4s;";
      h.append(c, this.subs, this.cartel);

      this.cuadro = this.cuadro.bind(this);
      this.dibujar = this.dibujar.bind(this);
    }

    debe() {
      const v = this.v;
      return (
        estado.activo &&
        v.isConnected &&
        !v.mediaKeys && // con DRM los cuadros salen negros
        !v.muted &&
        v.volume > 0 &&
        v.videoWidth > 0 &&
        v.offsetWidth >= 160 &&
        v.offsetHeight >= 90
      );
    }

    revisar() {
      const d = this.debe();
      if (d && !this.on) this.prender();
      else if (!d && this.on) this.apagar();
      if (!this.on) return;
      // Hay frameworks que rearman el DOM y sacan lo que no es suyo.
      if (this.host.previousSibling !== this.v) this.v.after(this.host);
      this.fit = getComputedStyle(this.v).objectFit;
      this.host.style.zIndex = getComputedStyle(this.v).zIndex;
      for (const [c, canal] of this.canales) {
        if (!c.isConnected && !canal.q.length) this.soltar(c, canal);
      }
      if (conSubs) {
        this.buscarSubs();
        this.seguirPistas();
      } else if (this.canales.size || this.nativo) this.soltarSubs();
    }

    prender() {
      this.on = true;
      this.geo = "";
      this.v.after(this.host);
      // Hasta que llegue el primer cuadro retrasado queda quieto el de ahora.
      createImageBitmap(this.v)
        .then((bmp) => this.guardar({ t: -Infinity, bmp }))
        .catch(() => {});
      this.vfc = this.v.requestVideoFrameCallback(this.cuadro);
      this.raf = requestAnimationFrame(this.dibujar);
      this.avisar();
    }

    apagar() {
      this.on = false;
      this.v.cancelVideoFrameCallback?.(this.vfc);
      cancelAnimationFrame(this.raf);
      for (const f of this.q.splice(0)) f.bmp.close();
      this.actual?.bmp.close();
      this.actual = null;
      this.soltarSubs();
      this.host.remove();
    }

    avisar() {
      this.cartel.textContent = `Unísono · video +${Math.round(estado.ms)} ms`;
      this.cartel.style.opacity = "1";
      clearTimeout(this.cartelT);
      this.cartelT = setTimeout(() => (this.cartel.style.opacity = "0"), 2500);
    }

    // ---- video

    tamano() {
      const v = this.v;
      const vw = v.videoWidth;
      const vh = v.videoHeight;
      const k = Math.min(
        (v.offsetWidth * devicePixelRatio) / vw,
        (v.offsetHeight * devicePixelRatio) / vh,
      );
      const n = (estado.ms / 1000) * this.fps + 6;
      const s = Math.min(1, k, Math.sqrt(PRESUPUESTO / (n * vw * vh * 4)));
      if (s > 0.9) return undefined; // tal cual, sin reescalar
      return {
        resizeWidth: Math.max(2, Math.round(vw * s)),
        resizeHeight: Math.max(2, Math.round(vh * s)),
        resizeQuality: "medium",
      };
    }

    cuadro(_ahora, meta) {
      if (!this.on) return;
      this.vfc = this.v.requestVideoFrameCallback(this.cuadro);
      const t = meta.expectedDisplayTime;
      const dt = t - this.ultT;
      this.ultT = t;
      if (dt > 5 && dt < 100) this.fps += (1000 / dt - this.fps) * 0.1;
      createImageBitmap(this.v, this.tamano())
        .then((bmp) => this.guardar({ t, bmp }))
        .catch(() => {});
    }

    guardar(f) {
      if (!this.on) return f.bmp.close();
      const q = this.q;
      let i = q.length;
      while (i > 0 && q[i - 1].t > f.t) i--;
      q.splice(i, 0, f);
      const max = Math.ceil((estado.ms / 1000) * this.fps * 1.5) + 30;
      while (q.length > max) q.shift().bmp.close();
    }

    dibujar(ahora) {
      if (!this.on) return;
      this.raf = requestAnimationFrame(this.dibujar);
      const v = this.v;
      const c = this.canvas;
      const W = v.offsetWidth;
      const H = v.offsetHeight;
      const geo = `${v.offsetLeft},${v.offsetTop},${W},${H},${devicePixelRatio}`;
      let cambio = false;
      if (geo !== this.geo) {
        this.geo = geo;
        Object.assign(this.host.style, {
          left: v.offsetLeft + "px",
          top: v.offsetTop + "px",
          width: W + "px",
          height: H + "px",
        });
        c.width = Math.max(1, Math.round(W * devicePixelRatio));
        c.height = Math.max(1, Math.round(H * devicePixelRatio));
        cambio = true;
      }

      // Se muestra lo que el video original mostró hace `ms`. Lo que se
      // dibuja ahora llega a la pantalla en el próximo refresco.
      const dt = ahora - this.ultRaf;
      this.ultRaf = ahora;
      if (dt > 3 && dt < 40) this.refresco += (dt - this.refresco) * 0.1;
      const corte = ahora + this.refresco - estado.ms;
      const q = this.q;
      while (q.length && q[0].t <= corte + 2) {
        this.actual?.bmp.close();
        this.actual = q.shift();
        cambio = true;
      }
      if (cambio && this.actual) {
        const b = this.actual.bmp;
        const w = c.width;
        const h = c.height;
        let kx = w / b.width;
        let ky = h / b.height;
        if (this.fit === "cover") kx = ky = Math.max(kx, ky);
        else if (this.fit !== "fill") kx = ky = Math.min(kx, ky);
        const dw = b.width * kx;
        const dh = b.height * ky;
        this.ctx.fillRect(0, 0, w, h);
        this.ctx.drawImage(b, (w - dw) / 2, (h - dh) / 2, dw, dh);
      }

      for (const canal of this.canales.values()) this.mostrarSubs(canal, corte);
      if (this.nativo) this.mostrarSubs(this.nativo, corte);
    }

    // ---- subtítulos

    mostrarSubs(canal, corte) {
      let item = null;
      while (canal.q.length && canal.q[0].t <= corte) item = canal.q.shift();
      if (item) canal.capa.replaceChildren(...(item.nodo ? [item.nodo] : []));
    }

    nuevoCanal() {
      const capa = document.createElement("div");
      capa.style.cssText = "position:absolute;inset:0;";
      this.subs.append(capa);
      return { q: [], capa, obs: null };
    }

    contenedor(el) {
      if (el.matches(CONOCIDOS)) return el;
      // Un renglón suelto aparece y desaparece: se sigue a su padre, que queda.
      const c = el.childElementCount === 0 ? el.parentElement : el;
      if (!c || getComputedStyle(c).pointerEvents !== "none") return null;
      return c;
    }

    buscarSubs() {
      if (!this.on || !conSubs) return;
      let vr = null;
      for (const el of document.querySelectorAll(SEL)) {
        if (this.host.contains(el) || el.closest("[data-unisono-sub]")) continue;
        const c = this.contenedor(el);
        if (!c || this.canales.has(c)) continue;
        if (c.contains(this.v) || c.querySelector(INTERACTIVO)) continue;
        vr ??= this.v.getBoundingClientRect();
        const r = c.getBoundingClientRect();
        if (r.width && r.height) {
          const x = r.left + r.width / 2;
          const y = r.top + r.height / 2;
          if (x < vr.left || x > vr.right || y < vr.top || y > vr.bottom) continue;
        }
        this.seguir(c);
      }
    }

    seguir(c) {
      if (!hoja.isConnected) (document.head || document.documentElement).append(hoja);
      const canal = this.nuevoCanal();
      this.canales.set(c, canal);
      c.setAttribute("data-unisono-sub", "");
      canal.obs = new MutationObserver(() => this.foto(c, canal));
      canal.obs.observe(c, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class", "style"],
      });
      this.foto(c, canal);
    }

    // Copia cómo se ven los subtítulos ahora, para mostrarlos después.
    foto(c, canal) {
      let nodo = null;
      if (c.isConnected && c.innerText.trim()) {
        const r = c.getBoundingClientRect();
        const vr = this.v.getBoundingClientRect();
        if (r.width && r.height && vr.width && vr.height) {
          nodo = clonar(c);
          const pct = (n, total) => ((n / total) * 100).toFixed(3) + "%";
          nodo.style.cssText +=
            `;position:absolute;margin:0;opacity:1;transform:none;right:auto;bottom:auto;` +
            `left:${pct(r.left - vr.left, vr.width)};top:${pct(r.top - vr.top, vr.height)};` +
            `width:${pct(r.width, vr.width)};height:${pct(r.height, vr.height)};`;
        }
      }
      canal.q.push({ t: performance.now(), nodo });
    }

    soltar(c, canal) {
      canal.obs?.disconnect();
      canal.capa.remove();
      c.removeAttribute("data-unisono-sub");
      this.canales.delete(c);
    }

    soltarSubs() {
      for (const [c, canal] of this.canales) this.soltar(c, canal);
      this.nativo?.capa.remove();
      this.nativo = null;
    }

    // Subtítulos que dibuja el navegador (pistas de texto del <video>): quedan
    // tapados por el canvas, así que se dibujan de nuevo, retrasados.
    seguirPistas() {
      const pistas = this.v.textTracks;
      if (!this.pistas.has(pistas)) {
        this.pistas.add(pistas);
        pistas.addEventListener("change", () => this.fotoPistas());
      }
      for (const p of pistas) {
        if (this.pistas.has(p)) continue;
        this.pistas.add(p);
        p.addEventListener("cuechange", () => this.fotoPistas());
        this.fotoPistas();
      }
    }

    fotoPistas() {
      if (!this.on || !conSubs) return;
      const lineas = [];
      for (const p of this.v.textTracks) {
        if (p.mode !== "showing" || !/subtitles|captions/.test(p.kind)) continue;
        for (const cue of p.activeCues || []) if (cue.getCueAsHTML) lineas.push(cue.getCueAsHTML());
      }
      if (!lineas.length && !this.nativo) return;
      this.nativo ??= this.nuevoCanal();
      let nodo = null;
      if (lineas.length) {
        nodo = document.createElement("div");
        nodo.style.cssText =
          `position:absolute;left:5%;right:5%;bottom:6%;text-align:center;color:#fff;` +
          `font:${Math.max(14, this.v.offsetHeight * 0.05)}px/1.3 system-ui,sans-serif;`;
        for (const l of lineas) {
          const fila = document.createElement("div");
          const s = document.createElement("span");
          s.style.cssText = "background:rgba(0,0,0,.7);padding:0 .3em;white-space:pre-line;";
          s.append(l);
          fila.append(s);
          nodo.append(fila);
        }
      }
      this.nativo.q.push({ t: performance.now(), nodo });
    }
  }

  // ---- qué videos hay y conexión con background.js

  function revisarTodo() {
    for (const v of document.querySelectorAll("video")) {
      if (!retrasos.has(v)) retrasos.set(v, new Retraso(v));
    }
    for (const [v, r] of retrasos) {
      r.revisar();
      if (!v.isConnected) retrasos.delete(v);
    }
  }

  function conectar() {
    if (puerto) return;
    try {
      puerto = chrome.runtime.connect({ name: "video" });
    } catch {
      return; // la extensión se recargó: esta página queda sin retraso
    }
    puerto.onMessage.addListener((m) => {
      const antes = estado;
      estado = m.estado;
      conSubs = m.subs;
      sinPuertoDesde = 0;
      if (antes.activo !== estado.activo || Math.abs(antes.ms - estado.ms) >= 1) {
        revisarTodo();
        for (const r of retrasos.values()) if (r.on) r.avisar();
      }
    });
    puerto.onDisconnect.addListener(() => {
      puerto = null;
      sinPuertoDesde = performance.now();
    });
  }

  setInterval(() => {
    if (document.querySelector("video")) conectar();
    // Sin noticias de la extensión por un rato: se vuelve a lo normal.
    if (!puerto && sinPuertoDesde && performance.now() - sinPuertoDesde > 4000) {
      estado = { activo: false, ms: 0 };
      sinPuertoDesde = 0;
    }
    revisarTodo();
  }, 1000);

  for (const ev of ["play", "volumechange", "loadedmetadata", "encrypted"]) {
    document.addEventListener(ev, (e) => retrasos.get(e.target)?.revisar(), true);
  }

  // Un subtítulo nuevo se tapa antes de que llegue a verse sin retraso.
  new MutationObserver((muts) => {
    let alguno = false;
    for (const r of retrasos.values()) alguno ||= r.on;
    if (!alguno || !conSubs) return;
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1 || n.localName === "unisono-sync") continue;
        if (n.matches(SEL) || n.querySelector(SEL)) {
          for (const r of retrasos.values()) r.buscarSubs();
          return;
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  if (document.querySelector("video")) conectar();
  revisarTodo();
})();
