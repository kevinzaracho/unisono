//! Emisor del lado del plugin.
//!
//! El hilo de audio solo copia muestras a dos colas sin bloqueo
//! ([`AudioTx::push`]). Un hilo aparte las saca, estampa la hora con
//! [`TimeModel`], las corta en paquetes y las manda por UDP al servidor
//! local. Ese mismo hilo manda un latido cada 250 ms y recibe el estado del
//! servidor (oyentes, delay recomendado, pedido de calibración).

use crate::clock::now_ns;
use crate::status::{PluginHello, ServerStatus};
use crate::timing::TimeModel;
use crate::wire::{PluginHeader, KIND_AUDIO, KIND_HELLO};
use parking_lot::Mutex;
use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

/// Frames por paquete hacia el servidor.
const CHUNK_FRAMES: usize = 128;

/// Lo que el hilo de audio anota de cada bloque.
#[derive(Debug, Clone, Copy, Default)]
pub struct BlockInfo {
    /// Índice de la primera muestra (contador continuo del plugin).
    pub s: u64,
    pub frames: u32,
    /// Reloj común al empezar `process()`.
    pub t_ns: u64,
    /// Delay efectivo que se está aplicando.
    pub delay_us: u32,
    /// Ajuste fino del usuario (corre la hora de todos).
    pub fine_ns: i64,
    pub flags: u8,
    /// Se perdió al menos un bloque antes de este.
    pub discont: bool,
}

/// Valores compartidos entre el plugin (audio y GUI) y el hilo emisor.
pub struct SenderShared {
    // Del plugin al emisor.
    pub delay_ms: AtomicF32,
    pub auto: AtomicBool,
    pub sending: AtomicBool,
    pub buffer_size: AtomicU32,
    // Del emisor al plugin.
    pub auto_delay_ms: AtomicF32,
    pub calib_remote: AtomicBool,
    pub connected: AtomicBool,
    pub out_latency_ns: AtomicI64,
    pub last_block_ns: AtomicU64,
    pub status: Mutex<Option<ServerStatus>>,
    pub out_device: Mutex<String>,
}

impl Default for SenderShared {
    fn default() -> Self {
        SenderShared {
            delay_ms: AtomicF32::new(120.0),
            auto: AtomicBool::new(true),
            sending: AtomicBool::new(true),
            buffer_size: AtomicU32::new(512),
            auto_delay_ms: AtomicF32::new(120.0),
            calib_remote: AtomicBool::new(false),
            connected: AtomicBool::new(false),
            out_latency_ns: AtomicI64::new(0),
            last_block_ns: AtomicU64::new(0),
            status: Mutex::new(None),
            out_device: Mutex::new(String::new()),
        }
    }
}

/// `f32` atómico (guardado como bits en un `AtomicU32`).
pub struct AtomicF32(AtomicU32);

impl AtomicF32 {
    pub const fn new(v: f32) -> Self {
        AtomicF32(AtomicU32::new(v.to_bits()))
    }
    #[inline]
    pub fn load(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }
    #[inline]
    pub fn store(&self, v: f32) {
        self.0.store(v.to_bits(), Ordering::Relaxed)
    }
}

/// Extremo del hilo de audio. Nunca bloquea ni reserva memoria.
pub struct AudioTx {
    samples: rtrb::Producer<f32>,
    blocks: rtrb::Producer<BlockInfo>,
    channels: usize,
    pending_discont: bool,
}

impl AudioTx {
    /// Encola un bloque. `channels[c]` es el canal `c` con `info.frames`
    /// muestras. Si la cola está llena, descarta el bloque y marca el corte.
    pub fn push(&mut self, mut info: BlockInfo, channels: &[&[f32]]) {
        let n = info.frames as usize;
        let ch = self.channels;
        if n == 0 || channels.is_empty() {
            return;
        }
        if self.samples.slots() < n * ch || self.blocks.slots() == 0 {
            self.pending_discont = true;
            return;
        }
        let Ok(mut chunk) = self.samples.write_chunk(n * ch) else {
            self.pending_discont = true;
            return;
        };
        let (first, second) = chunk.as_mut_slices();
        let split = first.len();
        for i in 0..n {
            for c in 0..ch {
                let src = channels.get(c).unwrap_or(&channels[0]);
                let v = src.get(i).copied().unwrap_or(0.0);
                let idx = i * ch + c;
                if idx < split {
                    first[idx] = v;
                } else {
                    second[idx - split] = v;
                }
            }
        }
        chunk.commit_all();
        info.discont |= self.pending_discont;
        self.pending_discont = false;
        if self.blocks.push(info).is_err() {
            self.pending_discont = true;
        }
    }
}

pub struct SenderConfig {
    pub sample_rate: f64,
    pub channels: usize,
    pub instance: u32,
    pub server: SocketAddr,
    /// Consultar CoreAudio para estimar la latencia de salida. La fuente de
    /// prueba no lo necesita (no suena por ningún lado).
    pub query_output_latency: bool,
}

/// Dueño del hilo emisor: al soltarlo, el hilo termina.
pub struct Sender {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl Drop for Sender {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

/// Crea las colas y arranca el hilo emisor.
pub fn spawn(cfg: SenderConfig, shared: Arc<SenderShared>) -> (AudioTx, Sender) {
    let ch = cfg.channels.max(1);
    // Un segundo de audio de margen por si el hilo emisor se demora.
    let (sp, sc) = rtrb::RingBuffer::new((cfg.sample_rate as usize).max(48000) * ch);
    let (bp, bc) = rtrb::RingBuffer::new(4096);
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = stop.clone();
    let handle = std::thread::Builder::new()
        .name("unisono-emisor".into())
        .spawn(move || {
            let mut worker = Worker::new(cfg, shared, sc, bc);
            worker.run(&thread_stop);
        })
        .expect("no se pudo crear el hilo emisor");
    (
        AudioTx {
            samples: sp,
            blocks: bp,
            channels: ch,
            pending_discont: false,
        },
        Sender {
            stop,
            handle: Some(handle),
        },
    )
}

struct Worker {
    cfg: SenderConfig,
    shared: Arc<SenderShared>,
    samples: rtrb::Consumer<f32>,
    blocks: rtrb::Consumer<BlockInfo>,
    socket: Option<UdpSocket>,
    model: TimeModel,
    epoch: u32,
    seq: u32,
    expected_s: Option<u64>,
    acc: Vec<f32>,
    acc_s0: u64,
    tmp: Vec<f32>,
    packet: Vec<u8>,
    last: BlockInfo,
    out_latency_ns: i64,
    last_latency_query: u64,
    last_hello: u64,
    last_status: u64,
}

impl Worker {
    fn new(
        cfg: SenderConfig,
        shared: Arc<SenderShared>,
        samples: rtrb::Consumer<f32>,
        blocks: rtrb::Consumer<BlockInfo>,
    ) -> Self {
        let socket = UdpSocket::bind("127.0.0.1:0").ok();
        if let Some(s) = &socket {
            let _ = s.set_nonblocking(true);
        }
        let model = TimeModel::new(cfg.sample_rate);
        let epoch = (now_ns() as u32) ^ cfg.instance.rotate_left(16);
        Worker {
            cfg,
            shared,
            samples,
            blocks,
            socket,
            model,
            epoch,
            seq: 0,
            expected_s: None,
            acc: Vec::with_capacity(16384),
            acc_s0: 0,
            tmp: Vec::with_capacity(16384),
            packet: Vec::with_capacity(4096),
            last: BlockInfo::default(),
            out_latency_ns: 0,
            last_latency_query: 0,
            last_hello: 0,
            last_status: 0,
        }
    }

    fn run(&mut self, stop: &AtomicBool) {
        let mut buf = vec![0u8; 65536];
        while !stop.load(Ordering::Relaxed) {
            let now = now_ns();
            if self.cfg.query_output_latency && now - self.last_latency_query > 2_000_000_000 {
                self.query_latency();
                self.last_latency_query = now;
            }
            self.drain();
            if now.saturating_sub(self.last_hello) > 250_000_000 {
                self.send_hello();
                self.last_hello = now;
            }
            self.receive(&mut buf);
            if now.saturating_sub(self.last_status) > 1_500_000_000 {
                self.shared.connected.store(false, Ordering::Relaxed);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn query_latency(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(lat) =
            crate::coreaudio::output_latency(self.shared.buffer_size.load(Ordering::Relaxed))
        {
            self.out_latency_ns = (lat.seconds * 1e9) as i64;
            self.shared
                .out_latency_ns
                .store(self.out_latency_ns, Ordering::Relaxed);
            let mut dev = self.shared.out_device.lock();
            if *dev != lat.device {
                *dev = lat.device;
            }
        }
    }

    fn drain(&mut self) {
        let ch = self.cfg.channels.max(1);
        while let Ok(info) = self.blocks.pop() {
            let n = info.frames as usize * ch;
            let Ok(chunk) = self.samples.read_chunk(n) else {
                // No debería pasar: las muestras se encolan antes que el bloque.
                self.acc.clear();
                self.expected_s = None;
                continue;
            };
            let (a, b) = chunk.as_slices();
            self.tmp.clear();
            self.tmp.extend_from_slice(a);
            self.tmp.extend_from_slice(b);
            chunk.commit_all();

            self.shared.last_block_ns.store(info.t_ns, Ordering::Relaxed);
            let discont = info.discont || self.expected_s != Some(info.s);
            if discont {
                self.model.reset();
            }
            let restarted = self.model.update(info.s, info.t_ns);
            if discont || restarted {
                self.epoch = self.epoch.wrapping_add(1);
            }
            // Solo un corte real de muestras invalida lo acumulado; si el que
            // se reinició fue el modelo de tiempo, las muestras siguen sirviendo.
            if discont {
                self.acc.clear();
            }
            if self.acc.is_empty() {
                self.acc_s0 = info.s;
            }
            self.acc.extend_from_slice(&self.tmp);
            self.expected_s = Some(info.s + info.frames as u64);
            self.last = info;

            while self.acc.len() >= CHUNK_FRAMES * ch {
                self.send_chunk();
                self.acc.drain(..CHUNK_FRAMES * ch);
                self.acc_s0 += CHUNK_FRAMES as u64;
            }
        }
    }

    fn send_chunk(&mut self) {
        let ch = self.cfg.channels.max(1);
        let pts = self.model.time_of(self.acc_s0) as i64 + self.out_latency_ns + self.last.fine_ns;
        let header = PluginHeader {
            kind: KIND_AUDIO,
            channels: ch as u8,
            frames: CHUNK_FRAMES as u16,
            instance: self.cfg.instance,
            epoch: self.epoch,
            seq: self.seq,
            sample_rate: self.cfg.sample_rate.round() as u32,
            s0: self.acc_s0,
            pts_ns: pts.max(0) as u64,
            delay_us: self.last.delay_us,
            flags: self.last.flags,
        };
        self.seq = self.seq.wrapping_add(1);
        self.packet.clear();
        header.write(&mut self.packet);
        for v in &self.acc[..CHUNK_FRAMES * ch] {
            self.packet.extend_from_slice(&v.to_le_bytes());
        }
        if let Some(sock) = &self.socket {
            let _ = sock.send_to(&self.packet, self.cfg.server);
        }
    }

    fn send_hello(&mut self) {
        let processing =
            now_ns().saturating_sub(self.shared.last_block_ns.load(Ordering::Relaxed)) < 500_000_000;
        let hello = PluginHello {
            version: env!("CARGO_PKG_VERSION").into(),
            sample_rate: self.cfg.sample_rate as f32,
            channels: self.cfg.channels as u8,
            delay_ms: self.shared.delay_ms.load(),
            auto: self.shared.auto.load(Ordering::Relaxed),
            sending: self.shared.sending.load(Ordering::Relaxed),
            out_latency_ms: self.out_latency_ns as f32 / 1e6,
            out_device: self.shared.out_device.lock().clone(),
            buffer_size: self.shared.buffer_size.load(Ordering::Relaxed),
            processing,
        };
        let header = PluginHeader {
            kind: KIND_HELLO,
            channels: self.cfg.channels as u8,
            instance: self.cfg.instance,
            epoch: self.epoch,
            sample_rate: self.cfg.sample_rate.round() as u32,
            ..Default::default()
        };
        self.packet.clear();
        header.write(&mut self.packet);
        if let Ok(json) = serde_json::to_vec(&hello) {
            self.packet.extend_from_slice(&json);
        }
        if let Some(sock) = &self.socket {
            let _ = sock.send_to(&self.packet, self.cfg.server);
        }
    }

    fn receive(&mut self, buf: &mut [u8]) {
        let Some(sock) = &self.socket else { return };
        while let Ok(n) = sock.recv(buf) {
            if let Ok(status) = serde_json::from_slice::<ServerStatus>(&buf[..n]) {
                self.shared.auto_delay_ms.store(status.auto_delay_ms);
                self.shared
                    .calib_remote
                    .store(status.calib, Ordering::Relaxed);
                self.shared.connected.store(true, Ordering::Relaxed);
                *self.shared.status.lock() = Some(status);
                self.last_status = now_ns();
            }
        }
    }
}
