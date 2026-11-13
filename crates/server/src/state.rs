//! Estado compartido del servidor y la política del delay automático.

use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc};
use unisono_proto::status::{ListenerSummary, PluginHello, ServerStatus, UrlInfo};

use crate::rtc::RtcCmd;

/// Un paquete de audio listo para mandar a los navegadores.
pub struct AudioPacket {
    pub epoch: u32,
    pub seq: u32,
    pub bytes: Vec<u8>,
}

/// Lo que cada navegador reporta una vez por segundo.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenerStats {
    pub transport: String,
    pub rtt_ms: f32,
    /// Mínima anticipación con la que llegaron los paquetes en los últimos
    /// segundos (ms). `None` si todavía no está sonando.
    pub margin_ms: Option<f32>,
    pub sync_ms: Option<f32>,
    pub gaps_total: u32,
    pub calibrating: bool,
    pub trim_ms: f32,
    pub playing: bool,
}

pub struct Listener {
    pub name: String,
    /// Viene por internet (túnel o IP pública) y no por la red local.
    pub remote: bool,
    pub stats: Option<ListenerStats>,
    pub stats_at: Instant,
    /// (hora, cortes acumulados) para contar los del último minuto.
    pub gap_history: VecDeque<(Instant, u32)>,
}

impl Listener {
    pub fn recent_gaps(&self) -> u32 {
        match (self.gap_history.front(), self.gap_history.back()) {
            (Some(first), Some(last)) => last.1.saturating_sub(first.1),
            _ => 0,
        }
    }

    pub fn summary(&self) -> ListenerSummary {
        let s = self.stats.clone().unwrap_or_default();
        ListenerSummary {
            name: self.name.clone(),
            transport: if s.transport.is_empty() {
                "ws".into()
            } else {
                s.transport.clone()
            },
            rtt_ms: s.rtt_ms,
            margin_ms: s.margin_ms,
            sync_ms: s.sync_ms,
            gaps: self.recent_gaps(),
            calibrating: s.calibrating,
            trim_ms: s.trim_ms,
        }
    }
}

#[derive(Default)]
pub struct PluginState {
    pub hello: Option<PluginHello>,
    pub last_hello: Option<Instant>,
    /// Instancias que mandan latidos: dirección y última vez.
    pub instances: HashMap<u32, (SocketAddr, Instant)>,
    pub last_audio: Option<Instant>,
    /// Delay que viene en los paquetes de audio (lo que se está aplicando).
    pub applied_delay_ms: Option<f32>,
    pub warning: Option<String>,
}

impl PluginState {
    pub fn alive(&self) -> bool {
        self.last_hello
            .is_some_and(|t| t.elapsed() < Duration::from_millis(1500))
    }
    pub fn streaming(&self) -> bool {
        self.last_audio
            .is_some_and(|t| t.elapsed() < Duration::from_millis(500))
    }
}

pub struct Hub {
    pub audio: broadcast::Sender<Arc<AudioPacket>>,
    pub listeners: Mutex<HashMap<u64, Listener>>,
    pub plugin: Mutex<PluginState>,
    pub auto: Mutex<AutoDelay>,
    pub urls: Mutex<Vec<UrlInfo>>,
    pub calib_until: Mutex<Option<Instant>>,
    pub next_id: AtomicU64,
    pub rtc: mpsc::UnboundedSender<RtcCmd>,
    pub codec: u8,
    pub ice_servers: Vec<String>,
    /// Tema que está sonando, como va en el mensaje de estado (ver `tema.rs`).
    pub song: Mutex<serde_json::Value>,
}

impl Hub {
    pub fn new(rtc: mpsc::UnboundedSender<RtcCmd>, codec: u8, ice_servers: Vec<String>) -> Self {
        let (audio, _) = broadcast::channel(2048);
        Hub {
            audio,
            listeners: Mutex::new(HashMap::new()),
            plugin: Mutex::new(PluginState::default()),
            auto: Mutex::new(AutoDelay::default()),
            urls: Mutex::new(Vec::new()),
            calib_until: Mutex::new(None),
            next_id: AtomicU64::new(1),
            rtc,
            codec,
            ice_servers,
            song: Mutex::new(serde_json::Value::Null),
        }
    }

    pub fn new_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn calibrating(&self) -> bool {
        self.calib_until
            .lock()
            .unwrap()
            .is_some_and(|t| Instant::now() < t)
    }

    pub fn server_status(&self) -> ServerStatus {
        let listeners = self.listeners.lock().unwrap();
        let plugin = self.plugin.lock().unwrap();
        ServerStatus {
            listeners: listeners.values().map(Listener::summary).collect(),
            auto_delay_ms: self.auto.lock().unwrap().current_ms,
            calib: self.calibrating(),
            urls: self.urls.lock().unwrap().clone(),
            warning: plugin.warning.clone(),
        }
    }

    /// Recalcula el delay automático con lo que reportaron los oyentes.
    pub fn update_auto_delay(&self) {
        let now = Instant::now();
        let applied = self.plugin.lock().unwrap().applied_delay_ms;
        let mut listeners = self.listeners.lock().unwrap();
        for l in listeners.values_mut() {
            while l
                .gap_history
                .front()
                .is_some_and(|(t, _)| now.duration_since(*t) > Duration::from_secs(60))
            {
                l.gap_history.pop_front();
            }
        }
        let mut auto = self.auto.lock().unwrap();
        auto.update(now, &listeners, applied);
    }
}

/// Política del delay automático: subir enseguida si alguien corta o llega
/// justo, bajar solo después de un minuto con margen de sobra (cada cambio
/// se escucha como un saltito, así que conviene que sean pocos).
pub struct AutoDelay {
    pub current_ms: f32,
    low_since: Option<Instant>,
    hold_until: Option<Instant>,
    last_gaps: HashMap<u64, u32>,
}

impl Default for AutoDelay {
    fn default() -> Self {
        AutoDelay {
            current_ms: 120.0,
            low_since: None,
            hold_until: None,
            last_gaps: HashMap::new(),
        }
    }
}

const AUTO_MIN_MS: f32 = 40.0;
const AUTO_MAX_MS: f32 = 1500.0;

fn round_up_10(ms: f32) -> f32 {
    ((ms / 10.0).ceil() * 10.0).clamp(AUTO_MIN_MS, AUTO_MAX_MS)
}

impl AutoDelay {
    fn set(&mut self, now: Instant, ms: f32) {
        let ms = round_up_10(ms);
        if (ms - self.current_ms).abs() >= 1.0 {
            self.current_ms = ms;
            // Los oyentes miden el margen en ventanas de 5 s: hasta que no
            // vean el delay nuevo, sus números no sirven.
            self.hold_until = Some(now + Duration::from_secs(7));
        }
        self.low_since = None;
    }

    pub fn update(&mut self, now: Instant, listeners: &HashMap<u64, Listener>, applied: Option<f32>) {
        let base = applied.unwrap_or(self.current_ms);
        let mut need = AUTO_MIN_MS;
        let mut gaps = false;
        let mut any_remote = false;
        let mut measured = false;
        for (id, l) in listeners {
            any_remote |= l.remote;
            let Some(stats) = &l.stats else { continue };
            if now.duration_since(l.stats_at) > Duration::from_secs(3) || !stats.playing {
                continue;
            }
            let last = self.last_gaps.insert(*id, stats.gaps_total).unwrap_or(stats.gaps_total);
            if stats.gaps_total > last {
                gaps = true;
            }
            if let Some(margin) = stats.margin_ms {
                measured = true;
                let wanted = if stats.transport == "p2p" && !l.remote { 25.0 } else { 60.0 };
                need = need.max(base - margin + wanted);
            }
        }
        self.last_gaps.retain(|id, _| listeners.contains_key(id));

        // Por internet se arranca con más colchón.
        if any_remote && self.current_ms < 200.0 && !measured {
            self.set(now, 200.0);
            return;
        }
        if self.hold_until.is_some_and(|t| now < t) {
            return;
        }
        if gaps {
            self.set(now, self.current_ms.max(need) + 30.0);
        } else if need > self.current_ms + 3.0 {
            self.set(now, need + 10.0);
        } else if measured && need < self.current_ms - 40.0 {
            let since = *self.low_since.get_or_insert(now);
            if now.duration_since(since) > Duration::from_secs(60) {
                self.set(now, need + 10.0);
            }
        } else {
            self.low_since = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listener(margin: f32, gaps: u32) -> Listener {
        Listener {
            name: "x".into(),
            remote: false,
            stats: Some(ListenerStats {
                transport: "p2p".into(),
                margin_ms: Some(margin),
                gaps_total: gaps,
                playing: true,
                ..Default::default()
            }),
            stats_at: Instant::now(),
            gap_history: VecDeque::new(),
        }
    }

    #[test]
    fn raises_when_margin_is_thin() {
        let mut a = AutoDelay::default();
        let mut ls = HashMap::new();
        ls.insert(1, listener(5.0, 0));
        a.update(Instant::now(), &ls, Some(120.0));
        // 120 - 5 + 25 = 140, +10 → 150
        assert_eq!(a.current_ms, 150.0);
    }

    #[test]
    fn lowers_only_after_a_minute() {
        let mut a = AutoDelay::default();
        let mut ls = HashMap::new();
        ls.insert(1, listener(100.0, 0));
        let t0 = Instant::now();
        a.update(t0, &ls, Some(120.0));
        assert_eq!(a.current_ms, 120.0);
        let later = t0 + Duration::from_secs(61);
        ls.get_mut(&1).unwrap().stats_at = later;
        a.update(later, &ls, Some(120.0));
        // 120 - 100 + 25 = 45 → +10 → 55 → 60
        assert_eq!(a.current_ms, 60.0);
    }

    #[test]
    fn gaps_bump_immediately() {
        let mut a = AutoDelay::default();
        let mut ls = HashMap::new();
        ls.insert(1, listener(50.0, 0));
        a.update(Instant::now(), &ls, Some(120.0));
        ls.insert(1, listener(50.0, 2));
        a.update(Instant::now(), &ls, Some(120.0));
        assert_eq!(a.current_ms, 150.0);
    }
}
