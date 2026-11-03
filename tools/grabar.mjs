// Graba lo que transmite el servidor a un WAV (para probar el detector de
// ritmo con música real). No reproduce nada.
//   node tools/grabar.mjs [segundos] [salida.wav] [ws://localhost:4747/ws]
import { writeFileSync } from 'node:fs';

const seconds = Number(process.argv[2] || 120);
const out = process.argv[3] || 'grabacion.wav';
const url = process.argv[4] || 'ws://localhost:4747/ws';

const chunks = new Map(); // s0 → Float32Array intercalado
let rate = 0, channels = 2, first = null, last = 0, epoch = null;
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';
ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', name: 'grabador (Claude)' }));
ws.onmessage = (e) => {
  if (typeof e.data === 'string') return;
  const dv = new DataView(e.data);
  if (dv.getUint8(0) !== 0x55 || dv.getUint8(1) !== 1) return;
  const codec = dv.getUint8(2), ch = dv.getUint8(3), ep = dv.getUint32(8, true);
  rate = dv.getUint32(12, true);
  channels = ch;
  const s0 = dv.getFloat64(16, true), frames = dv.getUint16(36, true);
  if (epoch === null) epoch = ep;
  const n = frames * ch, data = new Float32Array(n);
  const b = new Uint8Array(e.data, 48);
  for (let i = 0; i < n; i++) {
    data[i] = codec === 16
      ? (((b[2 * i] | (b[2 * i + 1] << 8)) << 16) >> 16) / 32768
      : (((b[3 * i] | (b[3 * i + 1] << 8) | (b[3 * i + 2] << 16)) << 8) >> 8) / 8388608;
  }
  if (first === null) first = s0;
  chunks.set(s0, data);
  last = Math.max(last, s0 + frames);
  if (rate && last - first >= seconds * rate) finish();
};
setTimeout(finish, (seconds + 10) * 1000);
let done = false;
function finish() {
  if (done) return;
  done = true;
  ws.close();
  const frames = last - first;
  const pcm = new Int16Array(frames * channels);
  for (const [s0, d] of chunks) {
    const off = (s0 - first) * channels;
    for (let i = 0; i < d.length && off + i < pcm.length; i++) pcm[off + i] = Math.max(-32768, Math.min(32767, Math.round(d[i] * 32767)));
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.byteLength, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * channels * 2, 28); header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.byteLength, 40);
  writeFileSync(out, Buffer.concat([header, Buffer.from(pcm.buffer)]));
  console.log(`${out}: ${(frames / rate).toFixed(1)} s a ${rate} Hz, ${channels} canales`);
  process.exit(0);
}
