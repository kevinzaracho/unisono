//! Qué tema está sonando (título, artista y tapa), estilo Shazam.
//!
//! Cada tanto se toman los últimos segundos de audio, se calcula su huella
//! acá mismo y se le pregunta a Shazam por esa huella (unos pocos KB; el
//! audio no sale de la compu). El resultado viaja a los oyentes dentro del
//! mensaje de estado. Si no lo conoce, queda como «desconocido».
//!
//! La huella y el pedido son un port de SongRec
//! (https://github.com/marin-m/SongRec, GPL-3.0), que documentó el formato.
//! No es un servicio oficial: si Shazam lo cambia, esto deja de reconocer y
//! el resto sigue andando igual.

use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, info, warn};
use unisono_proto::wire::{codec_bytes, NetAudioHeader, CODEC_S16, FLAG_CALIB, NET_HEADER_LEN};

use crate::state::Hub;

/// Frecuencia a la que trabaja la huella.
const SIG_RATE: u32 = 16000;
/// Segundos de audio por consulta.
const WINDOW_S: f32 = 10.0;
/// Por debajo de esto (RMS) se considera silencio y no se consulta.
const SILENCE_RMS: f32 = 0.003;

/// Cada cuánto se vuelve a preguntar.
const AFTER_MATCH: Duration = Duration::from_secs(25);
const AFTER_MISS: Duration = Duration::from_secs(20);
const AFTER_MANY_MISSES: Duration = Duration::from_secs(45);
const AFTER_ERROR: Duration = Duration::from_secs(60);
const AFTER_RATE_LIMIT: Duration = Duration::from_secs(300);
/// Con cuánta diferencia de velocidad o de tono una coincidencia todavía se
/// toma como exacta. Shazam también devuelve parecidos con el tema acelerado
/// o corrido de tono: sirven para un DJ, pero con música que no conoce
/// inventa coincidencias así, por eso esas se muestran recién cuando el
/// mismo tema sale dos veces seguidas.
const EXACT_SKEW: f64 = 5e-4;
/// Consultas seguidas sin resultado para pasar a «desconocido».
const MISSES_FOR_UNKNOWN: u32 = 2;

#[derive(Debug, Clone, PartialEq)]
pub struct Song {
    pub title: String,
    pub artist: String,
    pub cover: Option<String>,
    pub url: Option<String>,
}

/// Lo que contesta Shazam: el tema y si coincide a velocidad y tono normales.
#[derive(Debug, Clone, PartialEq)]
pub struct Match {
    pub song: Song,
    pub exact: bool,
}

#[derive(Debug)]
pub enum Error {
    RateLimited,
    Other(String),
}

/// Lo que va en el mensaje de estado: `null` (nada sonando o todavía no se
/// sabe), `{known:false}` o `{known:true, title, artist, cover, url}`.
fn song_json(song: &Song) -> Value {
    json!({
        "known": true,
        "title": song.title,
        "artist": song.artist,
        "cover": song.cover,
        "url": song.url,
    })
}

pub async fn run(hub: Arc<Hub>) {
    let mut rx = hub.audio.subscribe();
    let (done_tx, mut done_rx) = mpsc::channel::<Result<Option<Match>, Error>>(1);
    // Coincidencia no exacta que espera confirmación.
    let mut candidate: Option<Song> = None;
    let mut ring: VecDeque<f32> = VecDeque::new();
    let mut rate = 0u32;
    let mut epoch = None;
    let mut next_try = Instant::now() + Duration::from_secs(3);
    let mut busy = false;
    let mut misses = 0u32;
    let mut last_audio = Instant::now();
    let mut idle = tokio::time::interval(Duration::from_secs(2));

    loop {
        tokio::select! {
            pkt = rx.recv() => {
                let pkt = match pkt {
                    Ok(p) => p,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return,
                };
                let Some(h) = NetAudioHeader::read(&pkt.bytes) else { continue };
                if h.sample_rate != rate || epoch != Some(h.epoch) {
                    // Otra línea de tiempo (se movió el plugin, cambió la placa…).
                    ring.clear();
                    rate = h.sample_rate;
                    epoch = Some(h.epoch);
                }
                if h.flags & FLAG_CALIB != 0 {
                    // Clicks de calibración en vez de música.
                    ring.clear();
                    continue;
                }
                push_mono(&mut ring, &pkt.bytes, &h);
                last_audio = Instant::now();
                let cap = (rate as f32 * (WINDOW_S + 2.0)) as usize;
                while ring.len() > cap {
                    ring.pop_front();
                }

                let want = (rate as f32 * WINDOW_S) as usize;
                if busy || ring.len() < want || Instant::now() < next_try {
                    continue;
                }
                if hub.listeners.lock().unwrap().is_empty() {
                    next_try = Instant::now() + Duration::from_secs(5);
                    continue;
                }
                let window: Vec<f32> = ring.iter().skip(ring.len() - want).copied().collect();
                if rms(&window) < SILENCE_RMS {
                    set_song(&hub, Value::Null);
                    misses = 0;
                    next_try = Instant::now() + Duration::from_secs(4);
                    continue;
                }
                busy = true;
                let done = done_tx.clone();
                tokio::spawn(async move {
                    let _ = done.send(recognize(window, rate).await).await;
                });
            }
            Some(result) = done_rx.recv() => {
                busy = false;
                // Una coincidencia no exacta vale si repite la anterior.
                let result = match result {
                    Ok(Some(m)) if !m.exact && candidate.as_ref() != Some(&m.song) => {
                        debug!("posible: {} — {} (espero que se repita)", m.song.artist, m.song.title);
                        candidate = Some(m.song);
                        Ok(None)
                    }
                    Ok(Some(m)) => {
                        candidate = Some(m.song.clone());
                        Ok(Some(m.song))
                    }
                    Ok(None) => {
                        candidate = None;
                        Ok(None)
                    }
                    Err(e) => Err(e),
                };
                let wait = match result {
                    Ok(Some(song)) => {
                        misses = 0;
                        let value = song_json(&song);
                        if *hub.song.lock().unwrap() != value {
                            info!("suena: {} — {}", song.artist, song.title);
                        }
                        set_song(&hub, value);
                        AFTER_MATCH
                    }
                    Ok(None) => {
                        misses += 1;
                        if misses >= MISSES_FOR_UNKNOWN {
                            set_song(&hub, json!({ "known": false }));
                        }
                        if misses > 6 { AFTER_MANY_MISSES } else { AFTER_MISS }
                    }
                    Err(Error::RateLimited) => {
                        warn!("Shazam pidió bajar el ritmo: espero 5 minutos");
                        AFTER_RATE_LIMIT
                    }
                    Err(Error::Other(e)) => {
                        debug!("no pude consultar el tema: {e}");
                        AFTER_ERROR
                    }
                };
                next_try = Instant::now() + wait;
            }
            _ = idle.tick() => {
                // Sin audio (Ableton parado o plugin cerrado): no hay tema.
                if last_audio.elapsed() > Duration::from_secs(3) {
                    ring.clear();
                    misses = 0;
                    set_song(&hub, Value::Null);
                }
            }
        }
    }
}

fn set_song(hub: &Hub, value: Value) {
    let mut song = hub.song.lock().unwrap();
    if *song != value {
        *song = value;
    }
}

fn rms(x: &[f32]) -> f32 {
    (x.iter().map(|v| v * v).sum::<f32>() / x.len().max(1) as f32).sqrt()
}

/// Agrega el audio de un paquete de red, mezclado a mono.
fn push_mono(ring: &mut VecDeque<f32>, bytes: &[u8], h: &NetAudioHeader) {
    let ch = h.channels.max(1) as usize;
    let bps = codec_bytes(h.codec);
    let Some(data) = bytes.get(NET_HEADER_LEN..NET_HEADER_LEN + h.frames as usize * ch * bps) else {
        return;
    };
    for frame in data.chunks_exact(ch * bps) {
        let mut sum = 0.0f32;
        for s in frame.chunks_exact(bps) {
            sum += if h.codec == CODEC_S16 {
                i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0
            } else {
                (i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8) as f32 / 8_388_608.0
            };
        }
        ring.push_back(sum / ch as f32);
    }
}

/// Huella + consulta. `mono` está a `rate` Hz.
pub async fn recognize(mono: Vec<f32>, rate: u32) -> Result<Option<Match>, Error> {
    let uri = tokio::task::spawn_blocking(move || {
        let pcm = resample(&mono, rate, SIG_RATE);
        let n = pcm.len() as u32;
        (signature_uri(&Signature::from_pcm(&pcm)), n)
    })
    .await
    .map_err(|e| Error::Other(e.to_string()))?;
    let (uri, samples) = uri;
    let response = ask_shazam(&uri, samples).await?;
    Ok(parse_response(&response))
}

fn parse_response(v: &Value) -> Option<Match> {
    let track = v.get("track")?;
    let skew = |k: &str| {
        v.get("matches")
            .and_then(|m| m.get(0))
            .and_then(|m| m.get(k))
            .and_then(Value::as_f64)
            .unwrap_or(1.0)
            .abs()
    };
    let exact = skew("timeskew") < EXACT_SKEW && skew("frequencyskew") < EXACT_SKEW;
    let text = |k: &str| track.get(k).and_then(Value::as_str).map(str::to_string);
    let image = |k: &str| {
        track.get("images").and_then(|i| i.get(k)).and_then(Value::as_str).map(str::to_string)
    };
    let song = Song {
        title: text("title")?,
        artist: text("subtitle").unwrap_or_default(),
        cover: image("coverart").or_else(|| image("coverarthq")),
        url: text("url"),
    };
    Some(Match { song, exact })
}

fn random_hex(n: usize) -> String {
    use std::io::Read;
    let mut buf = vec![0u8; n];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).is_err() {
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for (i, b) in buf.iter_mut().enumerate() {
            *b = (t >> ((i % 16) * 8)) as u8 ^ (i as u8).wrapping_mul(151);
        }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn uuid() -> String {
    let h = random_hex(16);
    format!("{}-{}-4{}-a{}-{}", &h[0..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32])
}

/// El pedido va con `curl` (viene con macOS): así el servidor no carga con
/// un cliente HTTP entero para una consulta cada tanto.
async fn ask_shazam(uri: &str, samples: u32) -> Result<Value, Error> {
    let other = |e: &dyn std::fmt::Display| Error::Other(e.to_string());
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    // Ubicación y zona horaria genéricas (las mismas que usa SongRec): no se
    // manda nada de esta compu más que la huella.
    let body = json!({
        "geolocation": { "altitude": 300, "latitude": 45, "longitude": 2 },
        "signature": {
            "samplems": (samples as f32 / SIG_RATE as f32 * 1000.0) as u32,
            "timestamp": now_ms,
            "uri": uri,
        },
        "timestamp": now_ms,
        "timezone": "Europe/Paris",
    })
    .to_string();
    let url = format!(
        "https://amp.shazam.com/discovery/v5/en/US/android/-/tag/{}/{}?sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&video=v3",
        uuid().to_uppercase(),
        uuid()
    );
    let mut child = tokio::process::Command::new("curl")
        .args([
            "-sS", "--http1.1", "-m", "15", "-X", "POST",
            "-A", "Dalvik/2.1.0 (Linux; U; Android 6.0.1; SM-G920F Build/MMB29K)",
            "-H", "Content-Type: application/json",
            "-H", "Content-Language: en_US",
            "--data-binary", "@-",
            "-w", "\n%{http_code}",
            &url,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| other(&e))?;
    let mut stdin = child.stdin.take().ok_or_else(|| other(&"sin stdin"))?;
    stdin.write_all(body.as_bytes()).await.map_err(|e| other(&e))?;
    drop(stdin);
    let out = child.wait_with_output().await.map_err(|e| other(&e))?;
    if !out.status.success() {
        return Err(other(&String::from_utf8_lossy(&out.stderr).trim()));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (payload, code) = text.rsplit_once('\n').unwrap_or((&text, ""));
    match code.trim() {
        "200" => serde_json::from_str(payload).map_err(|e| other(&e)),
        "429" => Err(Error::RateLimited),
        code => Err(Error::Other(format!("Shazam respondió {code}"))),
    }
}

// ---------------------------------------------------------------------------
// De la frecuencia del stream a 16 kHz

/// Remuestreo con sinc y ventana de Hann (pasabajos incluido).
fn resample(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || input.is_empty() {
        return input.to_vec();
    }
    let step = from as f64 / to as f64;
    // Al bajar, el corte va a la nueva frecuencia de Nyquist.
    let cutoff = (to as f64 / from as f64).min(1.0);
    let half = (12.0 / cutoff).ceil() as isize; // 12 cruces por cero por lado
    let n = (input.len() as f64 / step) as usize;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let pos = i as f64 * step;
        let center = pos.floor() as isize;
        let mut acc = 0.0f64;
        for k in (center - half + 1)..=(center + half) {
            if k < 0 || k as usize >= input.len() {
                continue;
            }
            let d = k as f64 - pos;
            let x = d * cutoff;
            let sinc = if x.abs() < 1e-9 { 1.0 } else { (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x) };
            let w = 0.5 + 0.5 * (std::f64::consts::PI * d / half as f64).cos();
            acc += input[k as usize] as f64 * sinc * w * cutoff;
        }
        out.push(acc as f32);
    }
    out
}

// ---------------------------------------------------------------------------
// Huella (port de SongRec: src/core/fingerprinting/algorithm.rs)

const FFT_N: usize = 2048;
const BINS: usize = 1025;

#[derive(Clone, Copy)]
struct Peak {
    pass: u32,
    magnitude: u16,
    bin: u16,
}

struct Signature {
    samples: u32,
    /// Picos por banda: 250–520, 520–1450, 1450–3500 y 3500–5500 Hz.
    bands: [Vec<Peak>; 4],
}

struct Generator {
    ring: Vec<i16>,
    ring_at: usize,
    fft: Vec<Vec<f32>>,
    fft_at: u8,
    spread: Vec<Vec<f32>>,
    spread_at: u8,
    done: u32,
    re: Vec<f32>,
    im: Vec<f32>,
    hann: Vec<f32>,
    cos: Vec<f32>,
    sin: Vec<f32>,
    rev: Vec<usize>,
    sig: Signature,
}

impl Signature {
    /// `pcm`: mono a 16 kHz.
    fn from_pcm(pcm: &[f32]) -> Signature {
        let bits = FFT_N.trailing_zeros();
        let mut g = Generator {
            ring: vec![0; FFT_N],
            ring_at: 0,
            fft: vec![vec![0.0; BINS]; 256],
            fft_at: 0,
            spread: vec![vec![0.0; BINS]; 256],
            spread_at: 0,
            done: 0,
            re: vec![0.0; FFT_N],
            im: vec![0.0; FFT_N],
            // Hann de 2050 puntos sin los ceros de las puntas.
            hann: (0..FFT_N)
                .map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * (i + 1) as f64 / 2049.0).cos()) as f32)
                .collect(),
            cos: (0..FFT_N / 2).map(|i| (2.0 * std::f64::consts::PI * i as f64 / FFT_N as f64).cos() as f32).collect(),
            sin: (0..FFT_N / 2).map(|i| -(2.0 * std::f64::consts::PI * i as f64 / FFT_N as f64).sin() as f32).collect(),
            rev: (0..FFT_N).map(|i| i.reverse_bits() >> (usize::BITS - bits)).collect(),
            sig: Signature { samples: pcm.len() as u32, bands: Default::default() },
        };
        let s16: Vec<i16> = pcm.iter().map(|v| (v.clamp(-1.0, 1.0) * 32767.0) as i16).collect();
        for chunk in s16.chunks_exact(128) {
            g.do_fft(chunk);
            g.spread_peaks();
            g.done += 1;
            if g.done >= 46 {
                g.find_peaks();
            }
        }
        g.sig
    }
}

impl Generator {
    fn do_fft(&mut self, chunk: &[i16]) {
        self.ring[self.ring_at..self.ring_at + 128].copy_from_slice(chunk);
        self.ring_at = (self.ring_at + 128) & (FFT_N - 1);
        // Lo más nuevo al final, con ventana de Hann.
        for i in 0..FFT_N {
            let v = self.ring[(i + self.ring_at) & (FFT_N - 1)] as f32 * self.hann[i];
            self.re[self.rev[i]] = v;
        }
        self.im.fill(0.0);
        let (re, im) = (&mut self.re, &mut self.im);
        let mut size = 2;
        while size <= FFT_N {
            let half = size / 2;
            let step = FFT_N / size;
            for start in (0..FFT_N).step_by(size) {
                for j in 0..half {
                    let (a, b) = (start + j, start + j + half);
                    let (c, s) = (self.cos[j * step], self.sin[j * step]);
                    let tr = re[b] * c - im[b] * s;
                    let ti = re[b] * s + im[b] * c;
                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
            }
            size <<= 1;
        }
        let out = &mut self.fft[self.fft_at as usize];
        for k in 0..BINS {
            out[k] = ((re[k] * re[k] + im[k] * im[k]) / (1u32 << 17) as f32).max(1e-10);
        }
        self.fft_at = self.fft_at.wrapping_add(1);
    }

    fn spread_peaks(&mut self) {
        let mut cur = self.fft[self.fft_at.wrapping_sub(1) as usize].clone();
        // En frecuencia…
        for p in 0..=1022 {
            cur[p] = cur[p].max(cur[p + 1]).max(cur[p + 2]);
        }
        // …y en el tiempo.
        for back in [1u8, 3, 6] {
            let former = &mut self.spread[self.spread_at.wrapping_sub(back) as usize];
            for p in 0..BINS {
                former[p] = former[p].max(cur[p]);
            }
        }
        self.spread[self.spread_at as usize] = cur;
        self.spread_at = self.spread_at.wrapping_add(1);
    }

    fn find_peaks(&mut self) {
        let fft46 = &self.fft[self.fft_at.wrapping_sub(46) as usize];
        let spread49 = &self.spread[self.spread_at.wrapping_sub(49) as usize];
        for bin in 10..=1014usize {
            let v = fft46[bin];
            if v < 1.0 / 64.0 || v < spread49[bin - 1] {
                continue;
            }
            // Máximo local en frecuencia…
            let mut max_near = 0.0f32;
            for off in [-10i32, -7, -4, -3, 1, 2, 5, 8] {
                max_near = max_near.max(spread49[(bin as i32 + off) as usize]);
            }
            if v <= max_near {
                continue;
            }
            // …y en el tiempo.
            let mut max_other = max_near;
            for off in [-53i32, -45, 165, 172, 179, 186, 193, 200, 214, 221, 228, 235, 242, 249] {
                let other = &self.spread[((self.spread_at as i32 + off) & 255) as usize];
                max_other = max_other.max(other[bin - 1]);
            }
            if v <= max_other {
                continue;
            }
            let mag = |x: f32| x.ln().max(1.0 / 64.0) * 1477.3 + 6144.0;
            let (m, before, after) = (mag(v), mag(fft46[bin - 1]), mag(fft46[bin + 1]));
            let var1 = m * 2.0 - before - after;
            if var1 <= 0.0 {
                continue;
            }
            let var2 = (after - before) * 32.0 / var1;
            let corrected = ((bin as i32 * 64) + var2 as i32) as u16;
            let hz = corrected as f32 * (16000.0 / 2.0 / 1024.0 / 64.0);
            let band = match hz as i32 {
                250..=519 => 0,
                520..=1449 => 1,
                1450..=3499 => 2,
                3500..=5500 => 3,
                _ => continue,
            };
            self.sig.bands[band].push(Peak {
                pass: self.done - 46,
                magnitude: m as u16,
                bin: corrected,
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Formato binario de la huella (SongRec: signature_format.rs)

fn signature_bytes(sig: &Signature) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let word = |out: &mut Vec<u8>, v: u32| out.extend_from_slice(&v.to_le_bytes());
    word(&mut out, 0xcafe_2580); // magia 1
    word(&mut out, 0); // crc32 (al final)
    word(&mut out, 0); // tamaño sin el encabezado (al final)
    word(&mut out, 0x9411_9c00); // magia 2
    for _ in 0..3 {
        word(&mut out, 0);
    }
    word(&mut out, 3 << 27); // 16 kHz
    word(&mut out, 0);
    word(&mut out, 0);
    word(&mut out, sig.samples + (SIG_RATE as f32 * 0.24) as u32);
    word(&mut out, (15 << 19) + 0x40000);
    word(&mut out, 0x4000_0000);
    word(&mut out, 0); // tamaño sin el encabezado (al final)

    for (band, peaks) in sig.bands.iter().enumerate() {
        if peaks.is_empty() {
            continue;
        }
        let mut buf: Vec<u8> = Vec::new();
        let mut pass = 0u32;
        for p in peaks {
            if p.pass - pass >= 255 {
                buf.push(0xff);
                buf.extend_from_slice(&p.pass.to_le_bytes());
                pass = p.pass;
            }
            buf.push((p.pass - pass) as u8);
            buf.extend_from_slice(&p.magnitude.to_le_bytes());
            buf.extend_from_slice(&p.bin.to_le_bytes());
            pass = p.pass;
        }
        word(&mut out, 0x6003_0040 + band as u32);
        word(&mut out, buf.len() as u32);
        out.extend_from_slice(&buf);
        out.resize(out.len() + (4 - buf.len() % 4) % 4, 0);
    }

    let size = (out.len() - 48) as u32;
    out[8..12].copy_from_slice(&size.to_le_bytes());
    out[52..56].copy_from_slice(&size.to_le_bytes());
    let crc = crc32(&out[8..]);
    out[4..8].copy_from_slice(&crc.to_le_bytes());
    out
}

fn signature_uri(sig: &Signature) -> String {
    format!("data:audio/vnd.shazam.sig;base64,{}", base64(&signature_bytes(sig)))
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

fn base64(data: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n = (chunk[0] as u32) << 16
            | (*chunk.get(1).unwrap_or(&0) as u32) << 8
            | *chunk.get(2).unwrap_or(&0) as u32;
        out.push(ABC[(n >> 18) as usize & 63] as char);
        out.push(ABC[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { ABC[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { ABC[n as usize & 63] as char } else { '=' });
    }
    out
}

// ---------------------------------------------------------------------------
// Probar con un archivo: `unisono-servidor --reconocer tema.wav`

/// Lee un WAV PCM (16 o 24 bits) y lo devuelve en mono.
pub fn read_wav(bytes: &[u8]) -> Option<(Vec<f32>, u32)> {
    if bytes.get(0..4)? != b"RIFF" || bytes.get(8..12)? != b"WAVE" {
        return None;
    }
    let (mut channels, mut rate, mut bits, mut float) = (2usize, 48000u32, 16usize, false);
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let id = &bytes[at..at + 4];
        let len = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().ok()?) as usize;
        let body = bytes.get(at + 8..(at + 8 + len).min(bytes.len()))?;
        if id == b"fmt " && body.len() >= 16 {
            float = u16::from_le_bytes([body[0], body[1]]) == 3;
            channels = u16::from_le_bytes([body[2], body[3]]).max(1) as usize;
            rate = u32::from_le_bytes(body[4..8].try_into().ok()?);
            bits = u16::from_le_bytes([body[14], body[15]]) as usize;
        } else if id == b"data" {
            let bps = bits / 8;
            let mono = body
                .chunks_exact(bps * channels)
                .map(|frame| {
                    frame
                        .chunks_exact(bps)
                        .map(|s| match (bps, float) {
                            (2, _) => i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0,
                            (3, _) => (i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8) as f32 / 8_388_608.0,
                            (4, true) => f32::from_le_bytes([s[0], s[1], s[2], s[3]]),
                            (4, false) => i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f32 / 2_147_483_648.0,
                            _ => 0.0,
                        })
                        .sum::<f32>()
                        / channels as f32
                })
                .collect();
            return Some((mono, rate));
        }
        at += 8 + len + (len & 1);
    }
    None
}

/// Reconoce el medio de un archivo y lo muestra.
pub async fn recognize_file(path: &str) -> anyhow::Result<()> {
    let bytes = std::fs::read(path)?;
    let (mono, rate) = read_wav(&bytes).ok_or_else(|| anyhow::anyhow!("no es un WAV PCM"))?;
    let want = (rate as f32 * WINDOW_S) as usize;
    let start = mono.len().saturating_sub(want) / 2;
    let window = mono[start..(start + want).min(mono.len())].to_vec();
    println!("{:.1} s a {rate} Hz, RMS {:.4}", window.len() as f32 / rate as f32, rms(&window));
    let (uri, samples) = tokio::task::spawn_blocking(move || {
        let pcm = resample(&window, rate, SIG_RATE);
        (signature_uri(&Signature::from_pcm(&pcm)), pcm.len() as u32)
    })
    .await?;
    match ask_shazam(&uri, samples).await {
        Ok(v) => {
            println!("coincidencias: {}", v.get("matches").unwrap_or(&Value::Null));
            match parse_response(&v) {
                Some(Match { song: s, exact }) => println!(
                    "{} — {}{}\n  tapa: {:?}\n  link: {:?}",
                    s.artist,
                    s.title,
                    if exact { "" } else { "  (no exacta: habría que confirmarla)" },
                    s.cover,
                    s.url
                ),
                None => println!("desconocido"),
            }
        }
        Err(e) => println!("error: {e:?}"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc_and_base64_match_the_standards() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        assert_eq!(base64(b"Man"), "TWFu");
        assert_eq!(base64(b"Ma"), "TWE=");
        assert_eq!(base64(b"M"), "TQ==");
    }

    #[test]
    fn resamples_a_tone_keeping_its_frequency_and_level() {
        let tone: Vec<f32> = (0..48000).map(|i| (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / 48000.0).sin()).collect();
        let out = resample(&tone, 48000, 16000);
        assert_eq!(out.len(), 16000);
        // Cruces por cero: 1000 Hz → 2000 por segundo.
        let crossings = out.windows(2).filter(|w| (w[0] < 0.0) != (w[1] < 0.0)).count();
        assert!((crossings as i32 - 2000).abs() <= 2, "{crossings}");
        let level = rms(&out[1000..15000]);
        assert!((level - 0.7071).abs() < 0.01, "{level}");
        // Lo que está arriba de 8 kHz no pasa.
        let high: Vec<f32> = (0..48000).map(|i| (2.0 * std::f32::consts::PI * 12000.0 * i as f32 / 48000.0).sin()).collect();
        assert!(rms(&resample(&high, 48000, 16000)[1000..15000]) < 0.01);
    }

    #[test]
    fn a_tone_gives_peaks_in_its_band_and_a_valid_signature() {
        // 1 kHz con un poco de vibrato para que haya picos en el tiempo.
        let pcm: Vec<f32> = (0..16000 * 6)
            .map(|i| {
                let t = i as f32 / 16000.0;
                0.5 * (2.0 * std::f32::consts::PI * (1000.0 * t + 3.0 * (2.0 * std::f32::consts::PI * 2.0 * t).sin())).sin()
            })
            .collect();
        let sig = Signature::from_pcm(&pcm);
        assert!(!sig.bands[1].is_empty(), "sin picos en 520–1450 Hz");
        // El pico más fuerte es el tono (los demás son lóbulos de la ventana).
        let top = sig.bands[1].iter().max_by_key(|p| p.magnitude).unwrap();
        let hz = top.bin as f32 * (16000.0 / 2.0 / 1024.0 / 64.0);
        assert!((950.0..1050.0).contains(&hz), "{hz}");
        let bytes = signature_bytes(&sig);
        assert_eq!(&bytes[0..4], &0xcafe_2580u32.to_le_bytes());
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize, bytes.len() - 48);
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), crc32(&bytes[8..]));
        assert_eq!(bytes.len() % 4, 0);
    }

    #[test]
    fn parses_a_match_and_a_miss() {
        let song = Song { title: "Tema".into(), artist: "Artista".into(), cover: Some("https://img".into()), url: Some("https://x".into()) };
        let track = json!({"title": "Tema", "subtitle": "Artista", "url": "https://x", "images": {"coverart": "https://img"}});
        let hit = json!({"matches": [{"timeskew": -0.00006, "frequencyskew": 0.0}], "track": track});
        assert_eq!(parse_response(&hit), Some(Match { song: song.clone(), exact: true }));
        // Acelerado o corrido de tono: coincide, pero no es exacta.
        let skewed = json!({"matches": [{"timeskew": -0.009, "frequencyskew": 0.0004}], "track": track});
        assert_eq!(parse_response(&skewed), Some(Match { song, exact: false }));
        assert_eq!(parse_response(&json!({"matches": []})), None);
    }

    #[test]
    fn uuids_have_the_usual_shape() {
        let u = uuid();
        assert_eq!(u.len(), 36);
        assert_eq!(u.chars().filter(|c| *c == '-').count(), 4);
    }
}
