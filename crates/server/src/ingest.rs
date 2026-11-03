//! Recibe el audio del plugin por UDP local, lo reempaqueta para la red y le
//! contesta al plugin con el estado (oyentes, delay recomendado...).

use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tracing::{info, warn};
use unisono_proto::clock::now_us;
use unisono_proto::status::PluginHello;
use unisono_proto::wire::{
    frames_per_packet, plugin_samples, NetAudioHeader, PluginHeader, CODEC_S16, KIND_AUDIO,
    KIND_HELLO, PLUGIN_HEADER_LEN,
};

use crate::state::{AudioPacket, Hub};

/// Si el plugin que transmite se calla más que esto, otro puede tomar su lugar.
const SOURCE_TIMEOUT: Duration = Duration::from_secs(1);

pub async fn run(hub: Arc<Hub>, port: u16) -> anyhow::Result<()> {
    let socket = UdpSocket::bind(("127.0.0.1", port)).await?;
    info!("esperando al plugin en udp://127.0.0.1:{port}");
    let mut buf = vec![0u8; 65536];
    let mut packetizer = Packetizer::new(hub.codec);
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    let mut ticks = 0u64;
    let mut out = Vec::new();
    loop {
        tokio::select! {
            res = socket.recv_from(&mut buf) => {
                let Ok((n, from)) = res else { continue };
                let data = &buf[..n];
                let Some(header) = PluginHeader::read(data) else { continue };
                match header.kind {
                    KIND_AUDIO => {
                        let Some(samples) = plugin_samples(data, &header) else { continue };
                        out.clear();
                        let accepted = packetizer.push(&header, &samples, &mut out);
                        {
                            let mut plugin = hub.plugin.lock().unwrap();
                            if accepted {
                                plugin.last_audio = Some(Instant::now());
                                plugin.applied_delay_ms = Some(header.delay_us as f32 / 1000.0);
                                plugin.warning = None;
                            } else {
                                plugin.warning = Some(
                                    "Hay más de un Unísono transmitiendo: se escucha el primero.".into(),
                                );
                            }
                        }
                        for p in out.drain(..) {
                            let _ = hub.audio.send(Arc::new(p));
                        }
                    }
                    KIND_HELLO => {
                        let hello: Option<PluginHello> =
                            serde_json::from_slice(&data[PLUGIN_HEADER_LEN..]).ok();
                        let mut plugin = hub.plugin.lock().unwrap();
                        let first = !plugin.alive();
                        plugin.instances.insert(header.instance, (from, Instant::now()));
                        if let Some(h) = hello {
                            if first {
                                info!(
                                    "plugin conectado: {} Hz, salida estimada {:.1} ms ({})",
                                    h.sample_rate, h.out_latency_ms, h.out_device
                                );
                            }
                            // Si hay varias instancias, se muestra la que transmite.
                            if packetizer.instance.is_none() || packetizer.instance == Some(header.instance) {
                                plugin.hello = Some(h);
                            }
                        }
                        plugin.last_hello = Some(Instant::now());
                    }
                    _ => {}
                }
            }
            _ = tick.tick() => {
                ticks += 1;
                if ticks % 4 == 0 {
                    hub.update_auto_delay();
                }
                let status = hub.server_status();
                let Ok(json) = serde_json::to_vec(&status) else { continue };
                let targets: Vec<_> = {
                    let mut plugin = hub.plugin.lock().unwrap();
                    plugin.instances.retain(|_, (_, t)| t.elapsed() < Duration::from_secs(3));
                    plugin.instances.values().map(|(a, _)| *a).collect()
                };
                for addr in targets {
                    if let Err(e) = socket.send_to(&json, addr).await {
                        warn!("no pude contestarle al plugin: {e}");
                    }
                }
            }
        }
    }
}

/// Junta los bloques del plugin y los corta en paquetes de red de tamaño fijo.
pub struct Packetizer {
    codec: u8,
    pub instance: Option<u32>,
    last_packet: Option<Instant>,
    plugin_epoch: u32,
    epoch: u32,
    next_s: Option<u64>,
    channels: u8,
    sample_rate: u32,
    acc: Vec<f32>,
    acc_s0: u64,
    ref_s: u64,
    ref_pts_ns: u64,
    delay_us: u32,
    flags: u8,
    seq: u32,
    rng: u64,
}

impl Packetizer {
    pub fn new(codec: u8) -> Self {
        // Épocas únicas entre reinicios del servidor (segundos desde 1970:
        // no dan la vuelta a u32 hasta 2106).
        let epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as u32)
            .unwrap_or(1);
        Packetizer {
            codec,
            instance: None,
            last_packet: None,
            plugin_epoch: 0,
            epoch,
            next_s: None,
            channels: 2,
            sample_rate: 48000,
            acc: Vec::with_capacity(8192),
            acc_s0: 0,
            ref_s: 0,
            ref_pts_ns: 0,
            delay_us: 0,
            flags: 0,
            seq: 0,
            rng: 0x9E37_79B9_7F4A_7C15,
        }
    }

    /// Devuelve `false` si el paquete es de otra instancia del plugin y se
    /// descartó.
    pub fn push(&mut self, h: &PluginHeader, samples: &[f32], out: &mut Vec<AudioPacket>) -> bool {
        let now = Instant::now();
        if let Some(current) = self.instance {
            let active = self.last_packet.is_some_and(|t| now.duration_since(t) < SOURCE_TIMEOUT);
            if current != h.instance && active {
                return false;
            }
        }
        self.last_packet = Some(now);

        let continuous = self.instance == Some(h.instance)
            && self.channels == h.channels
            && self.sample_rate == h.sample_rate
            && self.next_s == Some(h.s0);
        let new_timeline = !continuous || self.plugin_epoch != h.epoch;
        if new_timeline {
            let reason = if self.instance != Some(h.instance) {
                "plugin nuevo"
            } else if self.plugin_epoch != h.epoch {
                "el plugin reinició su reloj"
            } else if self.channels != h.channels || self.sample_rate != h.sample_rate {
                "cambió el formato"
            } else {
                "se perdieron bloques"
            };
            info!("línea de tiempo nueva ({reason}): {} Hz, {} canales", h.sample_rate, h.channels);
            self.instance = Some(h.instance);
            self.plugin_epoch = h.epoch;
            self.channels = h.channels.max(1);
            self.sample_rate = h.sample_rate.max(1);
            self.epoch = self.epoch.wrapping_add(1);
            self.seq = 0;
            // Si solo cambió el reloj del plugin y las muestras siguen de
            // largo, lo acumulado sirve (si no, quedaría un hueco).
            if !continuous {
                self.acc.clear();
            }
        }
        if self.acc.is_empty() {
            self.acc_s0 = h.s0;
        }
        self.next_s = Some(h.s0 + h.frames as u64);
        self.ref_s = h.s0;
        self.ref_pts_ns = h.pts_ns;
        self.delay_us = h.delay_us;
        self.flags = h.flags;
        self.acc.extend_from_slice(samples);

        let ch = self.channels as usize;
        let fpp = frames_per_packet(self.codec, self.channels);
        while self.acc.len() >= fpp * ch {
            out.push(self.encode(fpp));
            self.acc.drain(..fpp * ch);
            self.acc_s0 += fpp as u64;
        }
        true
    }

    fn encode(&mut self, frames: usize) -> AudioPacket {
        let ch = self.channels as usize;
        let sr = self.sample_rate as f64;
        // La hora del primer frame sale del último bloque del plugin.
        let pts_ns = self.ref_pts_ns as f64 + (self.acc_s0 as f64 - self.ref_s as f64) * 1e9 / sr;
        let header = NetAudioHeader {
            codec: self.codec,
            channels: self.channels,
            seq: self.seq,
            epoch: self.epoch,
            sample_rate: self.sample_rate,
            s0: self.acc_s0,
            pts_us: pts_ns / 1000.0,
            delay_us: self.delay_us,
            frames: frames as u16,
            flags: self.flags,
            sent_us: now_us(),
        };
        self.seq = self.seq.wrapping_add(1);
        let mut bytes = Vec::with_capacity(64 + frames * ch * 3);
        header.write(&mut bytes);
        let samples = &self.acc[..frames * ch];
        if self.codec == CODEC_S16 {
            let rng = &mut self.rng;
            for &v in samples {
                // Dither triangular antes de truncar a 16 bits.
                let d = (uniform(rng) - uniform(rng)) as f32;
                let q = (v.clamp(-1.0, 1.0) * 32767.0 + d).round().clamp(-32768.0, 32767.0) as i16;
                bytes.extend_from_slice(&q.to_le_bytes());
            }
        } else {
            for &v in samples {
                let q = (v.clamp(-1.0, 1.0) as f64 * 8_388_607.0).round() as i32;
                let b = q.to_le_bytes();
                bytes.extend_from_slice(&b[..3]);
            }
        }
        AudioPacket {
            epoch: self.epoch,
            seq: header.seq,
            bytes,
        }
    }

}

/// Uniforme en [0, 1) (xorshift).
fn uniform(state: &mut u64) -> f64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    (*state >> 11) as f64 / (1u64 << 53) as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    use unisono_proto::wire::{CODEC_S24, KIND_AUDIO, NET_HEADER_LEN};

    fn header(s0: u64, epoch: u32) -> PluginHeader {
        PluginHeader {
            kind: KIND_AUDIO,
            channels: 2,
            frames: 128,
            instance: 1,
            epoch,
            seq: 0,
            sample_rate: 48000,
            s0,
            pts_ns: 1_000_000_000 + s0 * 1_000_000_000 / 48000,
            delay_us: 100_000,
            flags: 0,
        }
    }

    #[test]
    fn repackets_continuously_and_keeps_time() {
        let mut p = Packetizer::new(CODEC_S24);
        let mut out = Vec::new();
        let samples = vec![0.25f32; 256];
        for i in 0..20u64 {
            assert!(p.push(&header(1000 + i * 128, 7), &samples, &mut out));
        }
        let fpp = frames_per_packet(CODEC_S24, 2) as u64;
        assert_eq!(out.len() as u64, 20 * 128 / fpp);
        for (i, pkt) in out.iter().enumerate() {
            let h = NetAudioHeader::read(&pkt.bytes).unwrap();
            assert_eq!(h.seq, i as u32);
            assert_eq!(h.s0, 1000 + i as u64 * fpp);
            let want = (1e9 + h.s0 as f64 * 1e9 / 48000.0) / 1000.0;
            assert!((h.pts_us - want).abs() < 1.0);
            assert_eq!(pkt.bytes.len(), NET_HEADER_LEN + fpp as usize * 2 * 3);
            // 0.25 en 24 bits
            let v = i32::from_le_bytes([pkt.bytes[48], pkt.bytes[49], pkt.bytes[50], 0]);
            assert_eq!(v, (0.25f64 * 8_388_607.0).round() as i32);
        }
    }

    #[test]
    fn gap_starts_new_epoch() {
        let mut p = Packetizer::new(CODEC_S24);
        let mut out = Vec::new();
        let samples = vec![0.0f32; 256];
        for i in 0..4u64 {
            p.push(&header(i * 128, 1), &samples, &mut out);
        }
        let e1 = NetAudioHeader::read(&out[0].bytes).unwrap().epoch;
        out.clear();
        for i in 10..14u64 {
            p.push(&header(i * 128, 1), &samples, &mut out);
        }
        let h = NetAudioHeader::read(&out[0].bytes).unwrap();
        assert_eq!(h.epoch, e1 + 1);
        assert_eq!(h.seq, 0);
        assert_eq!(h.s0, 1280);
    }

    #[test]
    fn second_instance_is_ignored_while_first_is_active() {
        let mut p = Packetizer::new(CODEC_S24);
        let mut out = Vec::new();
        let samples = vec![0.0f32; 256];
        assert!(p.push(&header(0, 1), &samples, &mut out));
        let mut other = header(0, 1);
        other.instance = 2;
        assert!(!p.push(&other, &samples, &mut out));
    }
}
