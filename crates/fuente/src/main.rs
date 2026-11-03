//! Fuente de prueba: hace de plugin sin Ableton.
//!
//! Genera audio en tiempo real (una música sintética, clicks, o un WAV en
//! loop) y lo manda al servidor exactamente como lo haría el plugin, con el
//! mismo emisor y el mismo modelo de tiempo.
//!
//!   unisono-fuente                 música sintética
//!   unisono-fuente --clicks        un click por segundo
//!   unisono-fuente --wav tema.wav  un WAV en loop
//!   unisono-fuente --delay 150     delay fijo (si no, el automático)

use std::f64::consts::TAU;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use unisono_proto::clock::now_ns;
use unisono_proto::sender::{self, BlockInfo, SenderConfig, SenderShared};
use unisono_proto::wire::FLAG_CALIB;
use unisono_proto::INGEST_PORT;

const BLOCK: usize = 256;

enum Source {
    Music(Synth),
    Clicks,
    Wav { data: Vec<[f32; 2]>, pos: usize },
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut source = None;
    let mut delay: Option<f32> = None;
    let mut sample_rate = 48000.0;
    let mut port = INGEST_PORT;
    let mut arrangement = false;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--clicks" => source = Some(Source::Clicks),
            "--tema" => arrangement = true,
            "--wav" => {
                let path = args.next().expect("falta el archivo");
                let (sr, data) = read_wav(&path).unwrap_or_else(|e| {
                    eprintln!("no pude leer {path}: {e}");
                    std::process::exit(1)
                });
                sample_rate = sr;
                source = Some(Source::Wav { data, pos: 0 });
            }
            "--delay" => delay = args.next().and_then(|v| v.parse().ok()),
            "--puerto" => port = args.next().and_then(|v| v.parse().ok()).unwrap_or(INGEST_PORT),
            "--sr" => sample_rate = args.next().and_then(|v| v.parse().ok()).unwrap_or(48000.0),
            _ => eprintln!("opción desconocida: {a}"),
        }
    }
    let mut source = source.unwrap_or_else(|| {
        let mut synth = Synth::new(sample_rate);
        synth.arrangement = arrangement;
        Source::Music(synth)
    });

    let shared = Arc::new(SenderShared::default());
    shared.auto.store(delay.is_none(), Ordering::Relaxed);
    let instance = (now_ns() as u32) | 1;
    let (mut tx, _sender) = sender::spawn(
        SenderConfig {
            sample_rate,
            channels: 2,
            instance,
            server: ([127, 0, 0, 1], port).into(),
            query_output_latency: false,
        },
        shared.clone(),
    );

    // Prioridad alta, como el hilo de audio de una DAW (si no, macOS puede
    // demorar los despertares y la "placa" simulada tiene saltos).
    #[cfg(target_os = "macos")]
    // SAFETY: solo cambia la clase de QoS del hilo actual.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
    }
    println!("fuente de prueba: {sample_rate} Hz estéreo → udp://127.0.0.1:{port}");
    let start = Instant::now();
    let mut s: u64 = 0;
    let mut left = vec![0f32; BLOCK];
    let mut right = vec![0f32; BLOCK];
    let mut last_print = Instant::now();
    loop {
        // Simula el callback de una placa: un bloque cada BLOCK/sr segundos.
        let due = start + Duration::from_secs_f64(s as f64 / sample_rate);
        let now = Instant::now();
        if due > now {
            std::thread::sleep(due - now);
        }
        let t = now_ns();
        let calib = shared.calib_remote.load(Ordering::Relaxed);
        for i in 0..BLOCK {
            let n = s + i as u64;
            let (l, r) = if calib {
                let v = click(n, sample_rate, 2900.0);
                (v, v)
            } else {
                match &mut source {
                    Source::Music(synth) => synth.next(),
                    Source::Clicks => {
                        let v = click(n, sample_rate, 2900.0);
                        (v, v)
                    }
                    Source::Wav { data, pos } => {
                        let f = data[*pos];
                        *pos = (*pos + 1) % data.len();
                        (f[0], f[1])
                    }
                }
            };
            left[i] = l;
            right[i] = r;
        }
        let d = delay.unwrap_or_else(|| shared.auto_delay_ms.load());
        shared.delay_ms.store(d);
        tx.push(
            BlockInfo {
                s,
                frames: BLOCK as u32,
                t_ns: t,
                delay_us: (d * 1000.0) as u32,
                fine_ns: 0,
                flags: if calib { FLAG_CALIB } else { 0 },
                discont: false,
            },
            &[&left, &right],
        );
        s += BLOCK as u64;

        if last_print.elapsed() > Duration::from_secs(3) {
            last_print = Instant::now();
            let status = shared.status.lock().clone();
            match status {
                Some(st) if shared.connected.load(Ordering::Relaxed) => {
                    let names: Vec<String> = st
                        .listeners
                        .iter()
                        .map(|l| {
                            format!(
                                "{} [{} rtt {:.1} ms margen {} sync {} cortes {}]",
                                l.name,
                                l.transport,
                                l.rtt_ms,
                                l.margin_ms.map_or("—".into(), |m| format!("{m:.0} ms")),
                                l.sync_ms.map_or("—".into(), |m| format!("{m:.2} ms")),
                                l.gaps
                            )
                        })
                        .collect();
                    println!("delay {d:.0} ms · oyentes: {}", if names.is_empty() { "ninguno".into() } else { names.join(" · ") });
                }
                _ => println!("esperando al servidor…"),
            }
        }
    }
}

fn click(n: u64, sr: f64, hz: f64) -> f32 {
    let period = sr.round() as u64;
    let len = (0.010 * sr) as u64;
    let k = n % period;
    if k >= len {
        return 0.0;
    }
    let w = 0.5 - 0.5 * (TAU * k as f64 / len as f64).cos();
    (0.5 * w * (TAU * hz * k as f64 / sr).sin()) as f32
}

/// Música sintética: acordes, bajo, bombo y hi-hat a 112 BPM. Con
/// `arrangement`, un tema con secciones: intro (8 compases, solo acordes),
/// subida (8, hi-hats cada vez más seguidos y un ruido que sube), drop (16,
/// todo) y break (8, acordes y bajo).
struct Synth {
    sr: f64,
    n: u64,
    arrangement: bool,
    phases: [f64; 8],
    lp: [f64; 2],
    noise: u64,
}

impl Synth {
    fn new(sr: f64) -> Self {
        Synth {
            sr,
            n: 0,
            arrangement: false,
            phases: [0.0; 8],
            lp: [0.0; 2],
            noise: 0x1234_5678_9abc_def1,
        }
    }

    fn white(&mut self) -> f64 {
        self.noise ^= self.noise << 13;
        self.noise ^= self.noise >> 7;
        self.noise ^= self.noise << 17;
        (self.noise >> 11) as f64 / (1u64 << 53) as f64 * 2.0 - 1.0
    }

    fn next(&mut self) -> (f32, f32) {
        let t = self.n as f64 / self.sr;
        self.n += 1;
        let beat = 60.0 / 112.0;
        let pos = t / beat;
        let in_beat = pos.fract() * beat;
        let bar = (pos / 4.0) as usize % 4;
        // Am – F – C – G
        let chords: [[f64; 3]; 4] = [
            [220.0, 261.63, 329.63],
            [174.61, 220.0, 261.63],
            [196.0, 261.63, 329.63],
            [196.0, 246.94, 293.66],
        ];
        let roots = [110.0, 87.31, 65.41, 98.0];
        let mut pad = 0.0;
        for (i, f) in chords[bar].iter().enumerate() {
            for (j, det) in [0.997, 1.003].iter().enumerate() {
                let k = i * 2 + j;
                self.phases[k] = (self.phases[k] + f * det / self.sr).fract();
                pad += 2.0 * self.phases[k] - 1.0; // diente de sierra
            }
        }
        // Filtro pasabajos simple para que el pad no sea áspero.
        self.lp[0] += (pad - self.lp[0]) * 0.08;
        let pad = self.lp[0] * 0.09;

        self.phases[6] = (self.phases[6] + roots[bar] / self.sr).fract();
        let bass_env = (-in_beat * 3.0).exp();
        let bass = (TAU * self.phases[6]).sin() * 0.28 * (0.4 + 0.6 * bass_env);

        let kick_f = 45.0 + 110.0 * (-in_beat * 25.0).exp();
        self.phases[7] = (self.phases[7] + kick_f / self.sr).fract();
        let kick = (TAU * self.phases[7]).sin() * (-in_beat * 9.0).exp() * 0.55;

        let off = ((pos + 0.5).fract()) * beat;
        let w = self.white();
        self.lp[1] = w - self.lp[1] * 0.2;
        let hat = self.lp[1] * (-off * 40.0).exp() * 0.12;

        // Secciones del tema (en compases): 0–8 intro, 8–16 subida, 16–32 drop, 32–40 break.
        let (mut g_pad, mut g_bass, mut g_kick, mut g_hat, mut riser) = (1.0, 1.0, 1.0, 1.0, 0.0);
        let mut hat = hat;
        if self.arrangement {
            let bar_f = (pos / 4.0) % 40.0;
            if bar_f < 8.0 {
                (g_pad, g_bass, g_kick, g_hat) = (0.7, 0.0, 0.0, 0.0);
            } else if bar_f < 16.0 {
                // Subida: sin bombo ni bajo, hi-hats cada vez más seguidos
                // (corcheas, semicorcheas, fusas) y un ruido que crece.
                let k = (bar_f - 8.0) / 8.0;
                let div = if k < 0.5 { 2.0 } else if k < 0.85 { 4.0 } else { 8.0 };
                let sub = (pos * div).fract() / div * beat;
                hat = self.lp[1] * (-sub * 60.0).exp() * 0.12;
                (g_pad, g_bass, g_kick, g_hat) = (0.8, 0.0, 0.0, 0.6 + k);
                riser = self.white() * k * k * 0.2;
            } else if bar_f >= 32.0 {
                (g_pad, g_kick, g_hat) = (0.8, 0.0, 0.0);
            }
        }
        let l = pad * 1.05 * g_pad + bass * g_bass + kick * g_kick + hat * 0.7 * g_hat + riser;
        let r = pad * 0.95 * g_pad + bass * g_bass + kick * g_kick + hat * 1.1 * g_hat + riser;
        (l.clamp(-1.0, 1.0) as f32, r.clamp(-1.0, 1.0) as f32)
    }
}

fn read_wav(path: &str) -> Result<(f64, Vec<[f32; 2]>), String> {
    let b = std::fs::read(path).map_err(|e| e.to_string())?;
    if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        return Err("no es un WAV".into());
    }
    let (mut fmt, mut data) = (None, None);
    let mut i = 12;
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let len = u32::from_le_bytes(b[i + 4..i + 8].try_into().unwrap()) as usize;
        let body = &b[i + 8..(i + 8 + len).min(b.len())];
        if id == b"fmt " {
            fmt = Some(body);
        } else if id == b"data" {
            data = Some(body);
        }
        i += 8 + len + (len & 1);
    }
    let fmt = fmt.ok_or("falta fmt")?;
    let data = data.ok_or("falta data")?;
    let format = u16::from_le_bytes([fmt[0], fmt[1]]);
    let channels = u16::from_le_bytes([fmt[2], fmt[3]]) as usize;
    let sr = u32::from_le_bytes(fmt[4..8].try_into().unwrap()) as f64;
    let bits = u16::from_le_bytes([fmt[14], fmt[15]]);
    let bytes = (bits / 8) as usize;
    let frame = bytes * channels;
    let sample = |p: &[u8]| -> f32 {
        match (format, bits) {
            (3, 32) => f32::from_le_bytes(p.try_into().unwrap()),
            (_, 16) => i16::from_le_bytes([p[0], p[1]]) as f32 / 32768.0,
            (_, 24) => (i32::from_le_bytes([0, p[0], p[1], p[2]]) >> 8) as f32 / 8_388_608.0,
            (_, 32) => i32::from_le_bytes(p.try_into().unwrap()) as f32 / 2_147_483_648.0,
            _ => 0.0,
        }
    };
    let frames: Vec<[f32; 2]> = data
        .chunks_exact(frame)
        .map(|f| {
            let l = sample(&f[0..bytes]);
            let r = if channels > 1 { sample(&f[bytes..2 * bytes]) } else { l };
            [l, r]
        })
        .collect();
    if frames.is_empty() {
        return Err("el WAV está vacío".into());
    }
    Ok((sr, frames))
}
