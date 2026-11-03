//! Unísono: plugin VST3 para Ableton.
//!
//! Va en el Master (o en el track que se quiera compartir). Hace dos cosas
//! con el audio que le entra:
//!
//! 1. Lo manda al instante al servidor local, estampado con la hora a la que
//!    sonaría en los parlantes de Ableton.
//! 2. Lo devuelve a Ableton retrasado `D` ms, el mismo delay con el que lo
//!    van a tocar los navegadores. Así todos escuchan lo mismo a la vez.

use nih_plug::prelude::*;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use unisono_proto::clock::now_ns;
use unisono_proto::sender::{self, AudioTx, BlockInfo, Sender, SenderConfig, SenderShared};
use unisono_proto::wire::FLAG_CALIB;
use unisono_proto::{INGEST_PORT, MAX_DELAY_MS};

mod delay;
mod editor;

use delay::DelayLine;

#[derive(Enum, Debug, PartialEq, Eq, Clone, Copy)]
pub enum Monitor {
    /// Ableton suena con el mismo delay que los navegadores.
    #[name = "Sincronizado"]
    Synced,
    /// Ableton suena sin delay (para producir; los demás quedan atrasados).
    #[name = "Directo"]
    Direct,
    /// Ableton no suena (por ejemplo, si escuchás desde la página).
    #[name = "Silencio"]
    Mute,
}

#[derive(Params)]
pub struct UnisonoParams {
    #[persist = "editor-state"]
    editor_state: Arc<nih_plug_egui::EguiState>,

    /// Delay manual (se usa cuando "Auto" está apagado).
    #[id = "delay"]
    pub delay_ms: FloatParam,
    /// El servidor elige el delay mínimo que no corta para nadie.
    #[id = "auto"]
    pub auto: BoolParam,
    /// Corre la hora de todos los oyentes respecto de Ableton.
    #[id = "fine"]
    pub fine_ms: FloatParam,
    #[id = "monitor"]
    pub monitor: EnumParam<Monitor>,
    #[id = "send"]
    pub send: BoolParam,
    /// Clicks de prueba: 1100 Hz en Ableton y 2900 Hz en los navegadores,
    /// una vez por segundo. Si están en sincronía suenan como un solo click.
    #[id = "calib"]
    pub calib: BoolParam,
}

impl Default for UnisonoParams {
    fn default() -> Self {
        UnisonoParams {
            editor_state: nih_plug_egui::EguiState::from_size(440, 560),
            delay_ms: FloatParam::new(
                "Delay",
                120.0,
                FloatRange::Skewed {
                    min: 0.0,
                    max: MAX_DELAY_MS,
                    factor: FloatRange::skew_factor(-1.5),
                },
            )
            .with_unit(" ms")
            .with_step_size(1.0),
            auto: BoolParam::new("Auto", true),
            fine_ms: FloatParam::new(
                "Ajuste",
                0.0,
                FloatRange::Linear {
                    min: -100.0,
                    max: 100.0,
                },
            )
            .with_unit(" ms")
            .with_step_size(0.1),
            monitor: EnumParam::new("Monitor", Monitor::Synced),
            send: BoolParam::new("Transmitir", true),
            calib: BoolParam::new("Clicks de prueba", false),
        }
    }
}

/// Medidores de nivel para la interfaz.
#[derive(Default)]
pub struct Meters {
    pub peak: [PeakCell; 2],
}

/// Pico de nivel: el audio lo sube, la interfaz lo lee y lo vacía.
#[derive(Default)]
pub struct PeakCell(std::sync::atomic::AtomicU32);

impl PeakCell {
    pub fn max(&self, v: f32) {
        let _ = self
            .0
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |old| {
                (v > f32::from_bits(old)).then_some(v.to_bits())
            });
    }
    pub fn take(&self) -> f32 {
        f32::from_bits(self.0.swap(0, Ordering::Relaxed))
    }
}

/// Clicks de calibración: bursts de 10 ms con ventana de Hann. Las
/// frecuencias no son armónicas entre sí, así la página puede separar con el
/// micrófono el click de Ableton del suyo aunque los parlantes distorsionen.
struct Clicks {
    period: u64,
    local: Vec<f32>,
    net: Vec<f32>,
}

impl Clicks {
    const LOCAL_HZ: f32 = 1100.0;
    const NET_HZ: f32 = 2900.0;

    fn new(sample_rate: f32) -> Self {
        let len = (0.010 * sample_rate) as usize;
        let burst = |hz: f32| -> Vec<f32> {
            (0..len)
                .map(|k| {
                    let w = 0.5 - 0.5 * (std::f32::consts::TAU * k as f32 / len as f32).cos();
                    0.5 * w * (std::f32::consts::TAU * hz * k as f32 / sample_rate).sin()
                })
                .collect()
        };
        Clicks {
            period: sample_rate.round() as u64,
            local: burst(Self::LOCAL_HZ),
            net: burst(Self::NET_HZ),
        }
    }

    #[inline]
    fn at(&self, s: u64) -> (f32, f32) {
        let k = (s % self.period.max(1)) as usize;
        if k < self.local.len() {
            (self.local[k], self.net[k])
        } else {
            (0.0, 0.0)
        }
    }
}

/// Detecta si Ableton está procesando más rápido que el tiempo real
/// (exportando o congelando un track): ahí no tiene sentido transmitir.
#[derive(Default)]
struct RealtimeGuard {
    win_t: u64,
    win_samples: u64,
    realtime: bool,
}

impl RealtimeGuard {
    fn check(&mut self, t: u64, n: usize, sample_rate: f32) -> bool {
        if self.win_t == 0 || t < self.win_t {
            self.win_t = t;
            self.win_samples = 0;
            self.realtime = true;
        }
        self.win_samples += n as u64;
        let dt = (t - self.win_t) as f64 / 1e9;
        let audio = self.win_samples as f64 / sample_rate as f64;
        if dt >= 0.5 || audio >= 1.0 {
            // Más de 1,5 s de audio por segundo real: no es tiempo real.
            self.realtime = audio <= dt * 1.5 + 0.05;
            self.win_t = t;
            self.win_samples = 0;
        }
        self.realtime
    }
}

pub struct Unisono {
    params: Arc<UnisonoParams>,
    shared: Arc<SenderShared>,
    meters: Arc<Meters>,
    instance: u32,
    tx: Option<AudioTx>,
    sender: Option<Sender>,
    sample_rate: f32,
    offline: bool,
    delay: DelayLine,
    /// Contador de muestras procesadas (la línea de tiempo del stream).
    s: u64,
    clicks: Clicks,
    calib_local: Vec<Vec<f32>>,
    calib_net: Vec<Vec<f32>>,
    guard: RealtimeGuard,
}

impl Default for Unisono {
    fn default() -> Self {
        let addr = &now_ns as *const _ as usize as u64;
        let instance = (now_ns() ^ (std::process::id() as u64) << 20 ^ addr) as u32 | 1;
        Unisono {
            params: Arc::new(UnisonoParams::default()),
            shared: Arc::new(SenderShared::default()),
            meters: Arc::new(Meters::default()),
            instance,
            tx: None,
            sender: None,
            sample_rate: 48000.0,
            offline: false,
            delay: DelayLine::default(),
            s: 0,
            clicks: Clicks::new(48000.0),
            calib_local: Vec::new(),
            calib_net: Vec::new(),
            guard: RealtimeGuard::default(),
        }
    }
}

impl Plugin for Unisono {
    const NAME: &'static str = "Unisono";
    const VENDOR: &'static str = "Kevin";
    const URL: &'static str = "https://localhost:4748";
    const EMAIL: &'static str = "";
    const VERSION: &'static str = env!("CARGO_PKG_VERSION");

    const AUDIO_IO_LAYOUTS: &'static [AudioIOLayout] = &[
        AudioIOLayout {
            main_input_channels: NonZeroU32::new(2),
            main_output_channels: NonZeroU32::new(2),
            ..AudioIOLayout::const_default()
        },
        AudioIOLayout {
            main_input_channels: NonZeroU32::new(1),
            main_output_channels: NonZeroU32::new(1),
            ..AudioIOLayout::const_default()
        },
    ];

    type SysExMessage = ();
    type BackgroundTask = ();

    fn params(&self) -> Arc<dyn Params> {
        self.params.clone()
    }

    fn editor(&mut self, _async_executor: AsyncExecutor<Self>) -> Option<Box<dyn Editor>> {
        editor::create(
            self.params.clone(),
            self.shared.clone(),
            self.meters.clone(),
        )
    }

    fn initialize(
        &mut self,
        layout: &AudioIOLayout,
        config: &BufferConfig,
        _context: &mut impl InitContext<Self>,
    ) -> bool {
        let channels = layout
            .main_output_channels
            .map(|c| c.get() as usize)
            .unwrap_or(2);
        let max_block = config.max_buffer_size as usize;
        self.sample_rate = config.sample_rate;
        self.offline = config.process_mode == ProcessMode::Offline;
        self.delay
            .resize(channels, config.sample_rate, MAX_DELAY_MS / 1000.0, max_block);
        self.clicks = Clicks::new(config.sample_rate);
        self.calib_local = vec![vec![0.0; max_block]; channels];
        self.calib_net = vec![vec![0.0; max_block]; channels];
        self.guard = RealtimeGuard::default();
        self.shared
            .buffer_size
            .store(config.max_buffer_size, Ordering::Relaxed);

        // Si Ableton re-inicializa (cambio de sample rate), se reemplaza el
        // emisor: soltar el viejo termina su hilo.
        self.tx = None;
        self.sender = None;
        let (tx, sender) = sender::spawn(
            SenderConfig {
                sample_rate: config.sample_rate as f64,
                channels,
                instance: self.instance,
                server: ([127, 0, 0, 1], INGEST_PORT).into(),
                query_output_latency: true,
            },
            self.shared.clone(),
        );
        self.tx = Some(tx);
        self.sender = Some(sender);
        true
    }

    fn reset(&mut self) {
        self.delay.clear();
    }

    fn deactivate(&mut self) {
        self.tx = None;
        self.sender = None;
    }

    fn process(
        &mut self,
        buffer: &mut Buffer,
        _aux: &mut AuxiliaryBuffers,
        _context: &mut impl ProcessContext<Self>,
    ) -> ProcessStatus {
        let t = now_ns();
        let n = buffer.samples();
        if n == 0 {
            return ProcessStatus::KeepAlive;
        }
        let params = &self.params;
        let shared = &self.shared;

        let auto = params.auto.value();
        let delay_ms = if auto {
            shared.auto_delay_ms.load()
        } else {
            params.delay_ms.value()
        }
        .clamp(0.0, MAX_DELAY_MS);
        shared.delay_ms.store(delay_ms);
        shared.auto.store(auto, Ordering::Relaxed);

        let calib = params.calib.value() || shared.calib_remote.load(Ordering::Relaxed);
        let realtime = self.guard.check(t, n, self.sample_rate);
        let sending = params.send.value() && !self.offline && realtime;
        shared.sending.store(sending, Ordering::Relaxed);

        let channels = buffer.as_slice();
        let n_ch = channels.len();

        // Nivel de entrada para la interfaz.
        for (c, ch) in channels.iter().enumerate().take(2) {
            let peak = ch.iter().fold(0.0f32, |m, v| m.max(v.abs()));
            self.meters.peak[c].max(peak);
        }

        // En modo calibración, la música se reemplaza por los clicks.
        if calib {
            for i in 0..n {
                let (local, net) = self.clicks.at(self.s + i as u64);
                for c in 0..n_ch.min(self.calib_local.len()) {
                    self.calib_local[c][i] = local;
                    self.calib_net[c][i] = net;
                }
            }
        }

        if sending {
            if let Some(tx) = &mut self.tx {
                let info = BlockInfo {
                    s: self.s,
                    frames: n as u32,
                    t_ns: t,
                    delay_us: (delay_ms * 1000.0) as u32,
                    fine_ns: (params.fine_ms.value() as f64 * 1e6) as i64,
                    flags: if calib { FLAG_CALIB } else { 0 },
                    discont: false,
                };
                if calib {
                    let mut slices: [&[f32]; 2] = [&[], &[]];
                    for (c, slot) in slices.iter_mut().enumerate().take(n_ch.min(2)) {
                        *slot = &self.calib_net[c][..n];
                    }
                    tx.push(info, &slices[..n_ch.min(2)]);
                } else {
                    let mut slices: [&[f32]; 2] = [&[], &[]];
                    for (c, slot) in slices.iter_mut().enumerate().take(n_ch.min(2)) {
                        *slot = &*channels[c];
                    }
                    tx.push(info, &slices[..n_ch.min(2)]);
                }
            }
        }

        let monitor = params.monitor.value();
        let delay_samples = match monitor {
            Monitor::Direct => 0,
            _ => (delay_ms as f64 / 1000.0 * self.sample_rate as f64).round() as usize,
        };
        let input = if calib {
            Some(self.calib_local.as_slice())
        } else {
            None
        };
        self.delay
            .process(channels, input, delay_samples, monitor == Monitor::Mute);

        self.s += n as u64;
        ProcessStatus::KeepAlive
    }
}

impl ClapPlugin for Unisono {
    const CLAP_ID: &'static str = "ar.kevin.unisono";
    const CLAP_DESCRIPTION: Option<&'static str> =
        Some("Transmite el audio a la red y lo escucha sincronizado");
    const CLAP_MANUAL_URL: Option<&'static str> = None;
    const CLAP_SUPPORT_URL: Option<&'static str> = None;
    const CLAP_FEATURES: &'static [ClapFeature] = &[
        ClapFeature::AudioEffect,
        ClapFeature::Stereo,
        ClapFeature::Mono,
        ClapFeature::Utility,
    ];
}

impl Vst3Plugin for Unisono {
    const VST3_CLASS_ID: [u8; 16] = *b"UnisonoKevinZ001";
    const VST3_SUBCATEGORIES: &'static [Vst3SubCategory] =
        &[Vst3SubCategory::Fx, Vst3SubCategory::Tools];
}

nih_export_clap!(Unisono);
nih_export_vst3!(Unisono);
