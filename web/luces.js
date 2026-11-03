// Show de luces (WebGL2) que sigue el ritmo.
//
// Todo se dibuja en un shader de pantalla completa: humo, haces de luz que
// barren con el compás, un núcleo que late con el bombo, el espectro en
// anillo, ondas en cada beat, chispas con los hi-hats, un barrido con la
// caja y destellos en los cambios de sección. La paleta cambia con cada
// sección; en la calma se apaga y se enfría, en las subidas acelera y se
// carga de chispas, y en el drop explota.

const VERT = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform vec2 uRes;
uniform float uTime;
uniform float uBeatPhase;
uniform vec4 uBeatAges;
uniform float uBarPhase;
uniform float uKick;
uniform float uSnare;
uniform float uHat;
uniform float uEnergy;
uniform float uBright;
uniform float uBuild;
uniform float uDrop;
uniform float uCalm;
uniform float uFlash;
uniform float uStrobe;
uniform float uRhythm;
uniform float uIntensity;
uniform vec3 uC1;
uniform vec3 uC2;
uniform vec3 uC3;
uniform float uWidth;
uniform float uBalance;
// Espectro: x = banda (graves → agudos), y = 0.25 nivel / 0.75 pico;
// r = canal izquierdo, g = canal derecho.
uniform sampler2D uSpecTex;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + vec2(1.7, 9.2); a *= 0.5; }
  return v;
}

void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  float aspect = uRes.x / uRes.y;
  float t = uTime;
  float live = 0.35 + 0.65 * clamp(uEnergy, 0.0, 1.2);
  vec3 col = vec3(0.0);

  // Humo que se mueve lento y se ilumina con los haces.
  vec2 hp = uv * 1.5 + vec2(t * 0.025, -t * (0.04 + 0.08 * uBuild));
  float haze = smoothstep(0.2, 1.0, fbm(hp) + 0.25 * fbm(hp * 2.7 - t * 0.05));

  // Fondo
  vec3 bg = mix(uC3 * 0.18, uC3 * 0.55, smoothstep(-0.7, 0.7, uv.y));
  col += bg * (0.45 + 0.5 * haze) * (0.5 + 0.5 * live);

  // Haces de luz desde arriba, barriendo con el compás.
  float beamGain = (0.25 + 1.1 * uKick * uRhythm + 0.7 * uDrop) * (1.0 - 0.6 * uCalm);
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    float side = mod(fi, 2.0) * 2.0 - 1.0;
    // Con más estéreo, los haces nacen más separados y se abren más.
    vec2 origin = vec2(mix(-0.85, 0.85, (fi + 0.5) / 6.0) * aspect * (0.5 + 0.3 * uWidth), 0.62);
    float swing = sin(t * (0.3 + 0.06 * fi + 0.4 * uBuild) + fi * 1.7) * (0.4 + 0.25 * uWidth)
                + side * 0.18 * sin(uBarPhase * 6.2832 + fi);
    vec2 dir = vec2(sin(swing), -cos(swing));
    vec2 d = uv - origin;
    float along = dot(d, dir);
    float across = abs(d.x * dir.y - d.y * dir.x);
    float width = max(0.006, 0.008 + along * (0.07 + 0.05 * uDrop));
    float beam = smoothstep(width, 0.0, across) * step(0.0, along) * exp(-along * 0.8);
    float glow = exp(-across / (width * 3.0 + 0.02)) * step(0.0, along) * exp(-along * 1.2) * 0.25;
    vec3 bc = mix(uC1, uC2, mod(fi, 2.0));
    col += bc * (beam + glow) * beamGain * (0.35 + 1.4 * haze) * live;
  }

  // Núcleo que late con el bombo. Lo mono (lo que está al centro de la
  // mezcla) lo enciende; el balance lo corre un poco hacia ese lado.
  vec2 cuv = uv - vec2(uBalance * 0.05, 0.0);
  float r = length(cuv);
  float mono = 1.0 - 0.5 * uWidth;
  float orbR = 0.1 + 0.07 * uKick + 0.04 * uEnergy + 0.03 * uDrop;
  col += uC1 * exp(-r * r / (orbR * orbR) * 1.6) * (0.5 + 1.4 * uKick + 0.6 * uDrop) * (1.0 - 0.4 * uCalm) * mono;
  col += vec3(1.0, 0.97, 0.92) * exp(-r * r / (orbR * orbR) * 10.0) * (0.25 + 1.2 * uKick) * mono;

  // Espectro en anillo: cada mitad va de graves (arriba) a agudos (abajo);
  // la izquierda es el canal izquierdo y la derecha el derecho, así que con
  // una mezcla mono queda simétrico y lo estéreo se ve como diferencia.
  float th = acos(clamp(cuv.y / max(r, 1e-5), -1.0, 1.0)) / 3.14159;
  float tu = (0.5 + th * 127.0) / 128.0;
  vec2 lv = texture(uSpecTex, vec2(tu, 0.25)).rg;
  vec2 pk = texture(uSpecTex, vec2(tu, 0.75)).rg;
  float isRight = step(0.0, cuv.x);
  float sv = mix(lv.r, lv.g, isRight);
  float sp = mix(pk.r, pk.g, isRight);
  float ringR = 0.19 + 0.03 * uKick;
  float reach = 0.15 + 0.07 * uDrop;
  float len = 0.012 + sv * reach;
  float outer = ringR + len;
  // Cuerpo relleno con degradé
  float body = smoothstep(ringR - 0.003, ringR + 0.002, r) * smoothstep(outer + 0.003, outer - 0.002, r);
  float depth = clamp((r - ringR) / max(len, 1e-3), 0.0, 1.0);
  col += mix(uC2, uC1, depth) * body * (0.3 + 0.45 * live);
  // Barras finas adentro (128 por mitad)
  float slot = fract(th * 128.0);
  float bars = smoothstep(0.0, 0.18, slot) * smoothstep(1.0, 0.72, slot);
  col += mix(uC2, vec3(1.0), 0.35) * body * bars * (0.25 + 0.35 * sv);
  // Borde que brilla, con halo
  float edge = exp(-pow((r - outer) / 0.0035, 2.0));
  col += mix(uC1, vec3(1.0), 0.4) * edge * (0.55 + 0.9 * sv) * (0.6 + 0.6 * live);
  col += uC1 * exp(-abs(r - outer) / 0.03) * 0.12 * (0.5 + sv);
  // Picos retenidos
  float peakR = ringR + 0.012 + sp * reach;
  col += vec3(1.0, 0.95, 0.9) * exp(-pow((r - peakR) / 0.0025, 2.0)) * 0.55 * step(0.03, sp) * bars;
  // Reflejo hacia adentro
  float inLen = sv * 0.05;
  float inner = smoothstep(ringR - inLen - 0.003, ringR - inLen + 0.002, r) * step(r, ringR - 0.004);
  col += uC2 * inner * (0.12 + 0.12 * sv);

  // Lo estéreo (los costados de la mezcla) ilumina los costados de la pantalla.
  float edgeDist = 0.5 * aspect - abs(uv.x);
  col += uC2 * exp(-max(edgeDist, 0.0) * 7.0) * uWidth * (0.5 + 0.8 * uKick + 0.4 * uDrop) * (0.4 + haze) * live;

  // Ondas: una por beat, que se abren y se apagan.
  for (int k = 0; k < 4; k++) {
    float age = uBeatAges[k];
    if (age > 2.5) continue;
    float rr = 0.2 + age * (0.75 + 0.5 * uDrop);
    float w = 0.003 + age * 0.012;
    float ring = exp(-pow((r - rr) / w, 2.0)) * exp(-age * 1.8);
    col += mix(uC1, uC2, float(k) / 3.0) * ring * (0.7 + 0.8 * uDrop) * uRhythm;
  }

  // Chispas con los hi-hats (más en las subidas).
  vec2 g = uv * (14.0 + 10.0 * uBuild);
  vec2 cell = floor(g);
  vec2 fc = fract(g) - 0.5;
  float h = hash(cell + floor(t * (2.0 + 6.0 * uBuild)));
  vec2 off = vec2(hash(cell + 7.1), hash(cell + 3.3)) - 0.5;
  float sparkOn = step(0.9 - 0.25 * uHat - 0.2 * uBuild - 0.25 * uWidth * clamp(abs(uv.x) / (0.5 * aspect), 0.0, 1.0), h);
  float spark = sparkOn * exp(-length(fc - off * 0.6) * 22.0) * (0.25 + 1.8 * uHat + 0.6 * uBuild);
  col += mix(vec3(1.0), uC2, 0.3) * spark * (1.0 - 0.5 * uCalm);

  // Caja: un barrido horizontal que baja.
  float sy = 0.55 - (1.0 - uSnare) * 1.1;
  col += uC2 * uSnare * exp(-abs(uv.y - sy) * 9.0) * 0.55;

  // Subida: líneas que suben cada vez más rápido.
  float streak = smoothstep(0.985, 1.0, noise(vec2(uv.x * 60.0, uv.y * 2.0 - t * (2.0 + 10.0 * uBuild))));
  col += uC1 * streak * uBuild * 0.6;

  // Destellos de sección y estrobo (si está activado).
  col += mix(uC1, vec3(1.0), 0.65) * uFlash * 1.6;
  col += vec3(1.0) * uStrobe;

  // Brillo según lo brillante del sonido.
  col *= 0.85 + 0.3 * uBright;
  // Viñeta, mapeo de tonos y grano.
  col *= 1.0 - 0.45 * dot(uv * 0.85, uv * 0.85);
  col = 1.0 - exp(-col * (1.1 * uIntensity));
  col += (hash(gl_FragCoord.xy + fract(t) * 100.0) - 0.5) * 0.025;
  outColor = vec4(col, 1.0);
}`;

// Paletas: [principal, secundario, fondo]
const PALETTES = [
  ['#ff2fd0', '#22e6ff', '#1a0633'], // neón
  ['#ffb02e', '#ff4d6d', '#2b0a1e'], // atardecer
  ['#3dffb0', '#8a5cff', '#041a24'], // aurora
  ['#9fe8ff', '#3d6bff', '#050a2a'], // hielo
  ['#ff6a00', '#ffe14d', '#260800'], // fuego
  ['#c6ff1a', '#ff2e88', '#0d0d1a'], // ácido
  ['#00ffd5', '#2a3bff', '#00121c'], // océano
  ['#ff3b3b', '#ffffff', '#1a0000'], // rojo
];

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);

export class LightShow {
  constructor(canvas, hud) {
    this.canvas = canvas;
    this.hud = hud;
    this.strobe = false;
    this.intensity = 1;
    this.quality = 0.6;
    this.c = PALETTES[0].map(hex);
    this.target = this.c.map((x) => x.slice());
    this.paletteIdx = -1;
    this.env = { energy: 0, build: 0, drop: 0, calm: 0, rhythm: 0, bright: 0.5, width: 0, balance: 0 };
    this.specL = new Float32Array(128);
    this.specR = new Float32Array(128);
    this.peakL = new Float32Array(128);
    this.peakR = new Float32Array(128);
    this.peakAge = new Float32Array(256);
    this.texData = new Uint8Array(128 * 2 * 2);
    this.running = false;
    this.last = 0;
    this.hudAt = 0;
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' });
    this.gl = gl;
    if (gl) this.setupGl(gl);
    else this.ctx2d = canvas.getContext('2d');
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  setupGl(gl) {
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = {};
    for (const name of ['uRes', 'uTime', 'uBeatPhase', 'uBeatAges', 'uBarPhase', 'uKick', 'uSnare', 'uHat', 'uEnergy',
      'uBright', 'uBuild', 'uDrop', 'uCalm', 'uFlash', 'uStrobe', 'uRhythm', 'uIntensity', 'uC1', 'uC2', 'uC3',
      'uWidth', 'uBalance', 'uSpecTex']) {
      this.u[name] = gl.getUniformLocation(prog, name);
    }
    // Textura del espectro: 128 bandas × (nivel, pico), canales L y R.
    this.tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, 128, 2, 0, gl.RG, gl.UNSIGNED_BYTE, this.texData);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(this.u.uSpecTex, 0);
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr * this.quality));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr * this.quality));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  // `getSnapshot(now)` devuelve lo que está sonando ahora (o null).
  start(getSnapshot) {
    this.getSnapshot = getSnapshot;
    if (this.running) return;
    this.running = true;
    const loop = (t) => {
      if (!this.running) return;
      requestAnimationFrame(loop);
      this.frame(t);
    };
    requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
  }

  frame(now) {
    const dt = Math.min(0.1, this.last ? (now - this.last) / 1000 : 0.016);
    this.last = now;
    const snap = this.getSnapshot ? this.getSnapshot(now) : null;
    const e = this.env;
    const ease = (key, target, rate) => (e[key] += (target - e[key]) * (1 - Math.exp(-dt * rate)));

    let kick = 0, snare = 0, hat = 0, flash = 0, strobe = 0;
    let beatPhase = 0, barPhase = 0;
    const ages = [99, 99, 99, 99];
    if (snap) {
      const dec = (h, tau) => (h.age < 5 ? Math.exp(-h.age / tau) * Math.min(1, 0.4 + h.v * 0.6) : 0);
      kick = dec(snap.kick, 0.13);
      snare = dec(snap.snare, 0.2);
      hat = dec(snap.hat, 0.06);
      flash = Math.max(snap.impact.age < 3 ? Math.exp(-snap.impact.age / 0.45) : 0,
        snap.section.age < 2 ? 0.6 * Math.exp(-snap.section.age / 0.35) : 0);
      beatPhase = snap.beatPhase;
      barPhase = snap.barPhase;
      snap.beatAges.forEach((a, i) => (ages[i] = a));
      ease('energy', Math.min(1.2, snap.energy), 4);
      ease('build', snap.state === 'subiendo' ? 1 : 0, 1.5);
      ease('drop', snap.state === 'drop' ? 1 : 0, 3);
      ease('calm', snap.state === 'calma' ? 1 : 0, 1.2);
      ease('rhythm', snap.confident ? 1 : 0, 2);
      ease('bright', snap.bright, 3);
      ease('width', Math.min(1, snap.width * 2.2), 3);
      ease('balance', Math.max(-1, Math.min(1, snap.balance * 2)), 3);
      if (snap.visL) this.updateSpectrum(snap.visL, snap.visR, dt);
      if (snap.section.palette !== this.paletteIdx) this.pickPalette(snap.section.palette);
      // Estrobo en el drop: como mucho uno cada dos beats (menos de 2 por
      // segundo), por seguridad.
      if (this.strobe && e.drop > 0.5 && snap.confident && snap.inBar % 2 === 0) {
        strobe = beatPhase < 0.1 ? 0.75 * (1 - beatPhase / 0.1) : 0;
      }
    } else {
      ease('energy', 0.15, 0.5);
      ease('drop', 0, 1);
      ease('build', 0, 1);
      ease('calm', 1, 0.5);
      ease('rhythm', 0, 1);
      ease('width', 0, 1);
      for (let i = 0; i < 128; i++) {
        this.specL[i] *= 0.95;
        this.specR[i] *= 0.95;
        this.peakL[i] *= 0.97;
        this.peakR[i] *= 0.97;
      }
    }
    // Colores: se acercan a la paleta de la sección (más apagados en la calma).
    const k = 1 - Math.exp(-dt * 2.5);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) this.c[i][j] += (this.target[i][j] - this.c[i][j]) * k;
    // En la calma, menos saturado y más tenue (pero con color).
    const sat = 1 - 0.3 * e.calm;
    const tone = (c) => {
      const l = (c[0] + c[1] + c[2]) / 3;
      return c.map((x) => (l + (x - l) * sat) * (1 - 0.25 * e.calm));
    };

    if (this.gl) this.drawGl(now, { kick, snare, hat, flash, strobe, beatPhase, barPhase, ages, c: this.c.map(tone) });
    else this.draw2d(kick, flash, this.c.map(tone));
    this.updateHud(now, snap);
  }

  // Suaviza el espectro (sube rápido, baja suave) y lleva los picos retenidos.
  updateSpectrum(visL, visR, dt) {
    const fall = Math.exp(-dt * 6);
    for (const [src, lvl, peak, off] of [[visL, this.specL, this.peakL, 0], [visR, this.specR, this.peakR, 128]]) {
      for (let i = 0; i < 128; i++) {
        const v = Math.max(0, Math.min(1, src[i]));
        lvl[i] = v > lvl[i] ? lvl[i] + (v - lvl[i]) * 0.7 : v + (lvl[i] - v) * fall;
        if (lvl[i] >= peak[i]) {
          peak[i] = lvl[i];
          this.peakAge[off + i] = 0;
        } else if ((this.peakAge[off + i] += dt) > 1) {
          peak[i] = Math.max(lvl[i], peak[i] - dt * 0.5);
        }
      }
    }
  }

  pickPalette(idx) {
    this.paletteIdx = idx;
    // Recorre las paletas salteando, así dos secciones seguidas contrastan.
    const p = PALETTES[(idx * 3) % PALETTES.length];
    this.target = p.map(hex);
  }

  drawGl(now, v) {
    const gl = this.gl, u = this.u, e = this.env;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.uniform2f(u.uRes, this.canvas.width, this.canvas.height);
    gl.uniform1f(u.uTime, now / 1000);
    gl.uniform1f(u.uBeatPhase, v.beatPhase);
    gl.uniform4f(u.uBeatAges, ...v.ages);
    gl.uniform1f(u.uBarPhase, v.barPhase);
    gl.uniform1f(u.uKick, v.kick);
    gl.uniform1f(u.uSnare, v.snare);
    gl.uniform1f(u.uHat, v.hat);
    gl.uniform1f(u.uEnergy, e.energy);
    gl.uniform1f(u.uBright, e.bright);
    gl.uniform1f(u.uBuild, e.build);
    gl.uniform1f(u.uDrop, e.drop);
    gl.uniform1f(u.uCalm, e.calm);
    gl.uniform1f(u.uFlash, v.flash);
    gl.uniform1f(u.uStrobe, v.strobe);
    gl.uniform1f(u.uRhythm, e.rhythm);
    gl.uniform1f(u.uIntensity, this.intensity);
    gl.uniform3fv(u.uC1, v.c[0]);
    gl.uniform3fv(u.uC2, v.c[1]);
    gl.uniform3fv(u.uC3, v.c[2]);
    gl.uniform1f(u.uWidth, e.width);
    gl.uniform1f(u.uBalance, e.balance);
    const d = this.texData;
    for (let i = 0; i < 128; i++) {
      d[i * 2] = this.specL[i] * 255;
      d[i * 2 + 1] = this.specR[i] * 255;
      d[256 + i * 2] = this.peakL[i] * 255;
      d[256 + i * 2 + 1] = this.peakR[i] * 255;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 128, 2, gl.RG, gl.UNSIGNED_BYTE, d);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // Sin WebGL2: un pulso de color simple.
  draw2d(kick, flash, c) {
    const g = this.ctx2d, w = this.canvas.width, h = this.canvas.height;
    const css = (x, a) => `rgba(${x.map((v) => Math.round(v * 255)).join(',')},${a})`;
    g.fillStyle = css(c[2], 1);
    g.fillRect(0, 0, w, h);
    const grad = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * (0.2 + 0.3 * kick));
    grad.addColorStop(0, css(c[0], 0.9));
    grad.addColorStop(1, css(c[1], 0));
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);
    if (flash > 0.01) {
      g.fillStyle = `rgba(255,255,255,${flash * 0.6})`;
      g.fillRect(0, 0, w, h);
    }
  }

  updateHud(now, snap) {
    if (!this.hud || now - this.hudAt < 80) return;
    this.hudAt = now;
    const { bpm, dots, state } = this.hud;
    if (!snap || !snap.confident) {
      bpm.textContent = '— BPM';
    } else {
      bpm.textContent = `${snap.bpm.toFixed(snap.bpm < 100 ? 1 : 0)} BPM`;
    }
    dots.forEach((d, i) => {
      d.hidden = i >= ((snap && snap.meter) || 4);
      d.classList.toggle('on', !!snap && snap.confident && snap.inBar === i && snap.beatAge < 60 / Math.max(60, snap.bpm));
    });
    const names = { calma: 'Calma', groove: 'Groove', subiendo: 'Subiendo', drop: 'Drop' };
    state.textContent = snap ? names[snap.state] || '' : 'Sin señal';
    state.dataset.state = snap ? snap.state : '';
  }
}
