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
uniform float uSpec[16];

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
float spec(float x) {
  float f = clamp(x, 0.0, 1.0) * 15.0;
  int i = int(f);
  int j = min(i + 1, 15);
  return mix(uSpec[i], uSpec[j], fract(f));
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
    vec2 origin = vec2(mix(-0.85, 0.85, (fi + 0.5) / 6.0) * aspect * 0.55, 0.62);
    float swing = sin(t * (0.3 + 0.06 * fi + 0.4 * uBuild) + fi * 1.7) * 0.45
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

  // Núcleo que late con el bombo.
  float r = length(uv);
  float orbR = 0.1 + 0.07 * uKick + 0.04 * uEnergy + 0.03 * uDrop;
  col += uC1 * exp(-r * r / (orbR * orbR) * 1.6) * (0.5 + 1.4 * uKick + 0.6 * uDrop) * (1.0 - 0.4 * uCalm);
  col += vec3(1.0, 0.97, 0.92) * exp(-r * r / (orbR * orbR) * 10.0) * (0.25 + 1.2 * uKick);

  // Espectro en anillo (espejado), como barras radiales.
  float a = atan(uv.y, uv.x);
  float m = abs(a) / 3.14159;
  float sv = spec(m);
  float ringR = 0.2 + 0.035 * uKick;
  float slot = fract(m * 48.0);
  float barMask = smoothstep(0.08, 0.2, slot) * smoothstep(0.92, 0.8, slot);
  float barLen = 0.015 + sv * (0.13 + 0.08 * uDrop);
  float bar = smoothstep(ringR - 0.004, ringR, r) * smoothstep(ringR + barLen + 0.004, ringR + barLen, r) * barMask;
  col += mix(uC2, uC1, sv) * bar * (0.7 + 0.8 * live);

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
  float sparkOn = step(0.9 - 0.25 * uHat - 0.2 * uBuild, h);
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
    this.env = { energy: 0, build: 0, drop: 0, calm: 0, rhythm: 0, bright: 0.5 };
    this.spec = new Float32Array(16);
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
      'uBright', 'uBuild', 'uDrop', 'uCalm', 'uFlash', 'uStrobe', 'uRhythm', 'uIntensity', 'uC1', 'uC2', 'uC3', 'uSpec[0]']) {
      this.u[name] = gl.getUniformLocation(prog, name);
    }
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
      if (snap.vis) for (let i = 0; i < 16; i++) this.spec[i] += (snap.vis[i] - this.spec[i]) * (snap.vis[i] > this.spec[i] ? 0.6 : 0.15);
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
      for (let i = 0; i < 16; i++) this.spec[i] *= 0.95;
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
    gl.uniform1fv(u['uSpec[0]'], this.spec);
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
    dots.forEach((d, i) => d.classList.toggle('on', !!snap && snap.confident && snap.inBar === i && snap.beatAge < 60 / Math.max(60, snap.bpm)));
    const names = { calma: 'Calma', groove: 'Groove', subiendo: 'Subiendo', drop: 'Drop' };
    state.textContent = snap ? names[snap.state] || '' : 'Sin señal';
    state.dataset.state = snap ? snap.state : '';
  }
}
