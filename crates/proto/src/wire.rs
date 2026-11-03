//! Formato de los paquetes. Todo en little-endian.
//!
//! Hay dos tramos:
//!
//! * plugin → servidor (UDP en localhost): bloques cortos de audio en f32,
//!   cada uno con el índice de su primera muestra y la hora (reloj común) a
//!   la que esa muestra suena en la salida de Ableton *sin* el delay.
//! * servidor → navegador (DataChannel de WebRTC o WebSocket): el mismo audio
//!   reempaquetado en PCM de 24 o 16 bits, en paquetes que entran en un solo
//!   datagrama.
//!
//! Con esa hora de presentación (`pts`) y el delay `D` que viaja en cada
//! paquete, todos tocan la muestra `s` en el instante `pts(s) + D`: el plugin
//! la retrasa `D` en Ableton y cada navegador la programa para ese instante.

// ---------------------------------------------------------------------------
// Plugin → servidor

pub const PLUGIN_MAGIC: [u8; 4] = *b"UNI1";
pub const PLUGIN_HEADER_LEN: usize = 48;

/// Paquete con audio.
pub const KIND_AUDIO: u8 = 1;
/// Latido sin audio (cada 250 ms) con un JSON [`crate::status::PluginHello`].
pub const KIND_HELLO: u8 = 2;

/// El audio son clicks de calibración, no música.
pub const FLAG_CALIB: u8 = 1 << 0;
/// (Solo en la red) el paquete es una retransmisión pedida por un NACK.
pub const FLAG_RETX: u8 = 1 << 1;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct PluginHeader {
    pub kind: u8,
    pub channels: u8,
    pub frames: u16,
    /// Identifica la instancia del plugin (al azar al cargarla).
    pub instance: u32,
    /// Cambia cada vez que la línea de tiempo se corta (cambio de sample
    /// rate, Ableton dejó de procesar, se perdió un bloque...).
    pub epoch: u32,
    pub seq: u32,
    pub sample_rate: u32,
    /// Índice de la primera muestra del paquete.
    pub s0: u64,
    /// Reloj común (ns) en que `s0` sale por los parlantes de Ableton sin delay.
    pub pts_ns: u64,
    /// Delay que todos tienen que aplicar, en microsegundos.
    pub delay_us: u32,
    pub flags: u8,
}

impl PluginHeader {
    pub fn write(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&PLUGIN_MAGIC);
        out.push(self.kind);
        out.push(self.channels);
        out.extend_from_slice(&self.frames.to_le_bytes());
        out.extend_from_slice(&self.instance.to_le_bytes());
        out.extend_from_slice(&self.epoch.to_le_bytes());
        out.extend_from_slice(&self.seq.to_le_bytes());
        out.extend_from_slice(&self.sample_rate.to_le_bytes());
        out.extend_from_slice(&self.s0.to_le_bytes());
        out.extend_from_slice(&self.pts_ns.to_le_bytes());
        out.extend_from_slice(&self.delay_us.to_le_bytes());
        out.push(self.flags);
        out.extend_from_slice(&[0, 0, 0]);
    }

    pub fn read(buf: &[u8]) -> Option<Self> {
        if buf.len() < PLUGIN_HEADER_LEN || buf[0..4] != PLUGIN_MAGIC {
            return None;
        }
        let u16_at = |i: usize| u16::from_le_bytes(buf[i..i + 2].try_into().unwrap());
        let u32_at = |i: usize| u32::from_le_bytes(buf[i..i + 4].try_into().unwrap());
        let u64_at = |i: usize| u64::from_le_bytes(buf[i..i + 8].try_into().unwrap());
        Some(PluginHeader {
            kind: buf[4],
            channels: buf[5],
            frames: u16_at(6),
            instance: u32_at(8),
            epoch: u32_at(12),
            seq: u32_at(16),
            sample_rate: u32_at(20),
            s0: u64_at(24),
            pts_ns: u64_at(32),
            delay_us: u32_at(40),
            flags: buf[44],
        })
    }
}

/// Decodifica las muestras f32 intercaladas que siguen a la cabecera.
pub fn plugin_samples(buf: &[u8], header: &PluginHeader) -> Option<Vec<f32>> {
    let n = header.frames as usize * header.channels as usize;
    let payload = buf.get(PLUGIN_HEADER_LEN..PLUGIN_HEADER_LEN + n * 4)?;
    Some(
        payload
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
            .collect(),
    )
}

// ---------------------------------------------------------------------------
// Servidor ↔ navegador (binario)

pub const NET_MAGIC: u8 = 0x55;
pub const NET_HEADER_LEN: usize = 48;

/// Servidor → navegador: audio.
pub const NET_AUDIO: u8 = 1;
/// Servidor → navegador: respuesta a un ping de reloj.
pub const NET_PONG: u8 = 2;
/// Navegador → servidor: ping de reloj (`f64` con su `performance.now()`).
pub const NET_PING: u8 = 3;
/// Navegador → servidor: pedido de retransmisión.
pub const NET_NACK: u8 = 4;

pub const CODEC_S16: u8 = 16;
pub const CODEC_S24: u8 = 24;

/// Cabecera de audio hacia el navegador:
///
/// ```text
///  0 u8  magic 0x55        1 u8  tipo (1)
///  2 u8  codec (16/24)     3 u8  canales
///  4 u32 seq               8 u32 epoch
/// 12 u32 sample rate      16 f64 s0 (índice de la primera muestra)
/// 24 f64 pts en µs (reloj del servidor)
/// 32 u32 delay en µs      36 u16 frames
/// 38 u8  flags            39 u8  libre
/// 40 f64 hora de envío en µs (reloj del servidor)
/// 48 ... muestras intercaladas
/// ```
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct NetAudioHeader {
    pub codec: u8,
    pub channels: u8,
    pub seq: u32,
    pub epoch: u32,
    pub sample_rate: u32,
    pub s0: u64,
    pub pts_us: f64,
    pub delay_us: u32,
    pub frames: u16,
    pub flags: u8,
    pub sent_us: f64,
}

impl NetAudioHeader {
    pub fn write(&self, out: &mut Vec<u8>) {
        out.push(NET_MAGIC);
        out.push(NET_AUDIO);
        out.push(self.codec);
        out.push(self.channels);
        out.extend_from_slice(&self.seq.to_le_bytes());
        out.extend_from_slice(&self.epoch.to_le_bytes());
        out.extend_from_slice(&self.sample_rate.to_le_bytes());
        out.extend_from_slice(&(self.s0 as f64).to_le_bytes());
        out.extend_from_slice(&self.pts_us.to_le_bytes());
        out.extend_from_slice(&self.delay_us.to_le_bytes());
        out.extend_from_slice(&self.frames.to_le_bytes());
        out.push(self.flags);
        out.push(0);
        out.extend_from_slice(&self.sent_us.to_le_bytes());
    }

    pub fn read(buf: &[u8]) -> Option<Self> {
        if buf.len() < NET_HEADER_LEN || buf[0] != NET_MAGIC || buf[1] != NET_AUDIO {
            return None;
        }
        let u32_at = |i: usize| u32::from_le_bytes(buf[i..i + 4].try_into().unwrap());
        let f64_at = |i: usize| f64::from_le_bytes(buf[i..i + 8].try_into().unwrap());
        Some(NetAudioHeader {
            codec: buf[2],
            channels: buf[3],
            seq: u32_at(4),
            epoch: u32_at(8),
            sample_rate: u32_at(12),
            s0: f64_at(16) as u64,
            pts_us: f64_at(24),
            delay_us: u32_at(32),
            frames: u16::from_le_bytes([buf[36], buf[37]]),
            flags: buf[38],
            sent_us: f64_at(40),
        })
    }
}

/// Bytes por muestra de cada códec.
pub fn codec_bytes(codec: u8) -> usize {
    match codec {
        CODEC_S16 => 2,
        _ => 3,
    }
}

/// Cuántos frames entran en un paquete sin que SCTP tenga que partirlo
/// (los navegadores usan un MTU de ~1200 bytes para los DataChannels).
pub fn frames_per_packet(codec: u8, channels: u8) -> usize {
    const PAYLOAD: usize = 1100 - NET_HEADER_LEN;
    (PAYLOAD / (codec_bytes(codec) * channels.max(1) as usize)).max(16)
}

/// Respuesta a un ping: `[0x55, 2, 0.., t0 f64 @8, servidor µs f64 @16]`.
pub fn pong(t0: f64, server_us: f64) -> [u8; 24] {
    let mut out = [0u8; 24];
    out[0] = NET_MAGIC;
    out[1] = NET_PONG;
    out[8..16].copy_from_slice(&t0.to_le_bytes());
    out[16..24].copy_from_slice(&server_us.to_le_bytes());
    out
}

/// Lee un ping del navegador y devuelve su `t0`.
pub fn read_ping(buf: &[u8]) -> Option<f64> {
    if buf.len() >= 16 && buf[0] == NET_MAGIC && buf[1] == NET_PING {
        Some(f64::from_le_bytes(buf[8..16].try_into().unwrap()))
    } else {
        None
    }
}

/// Lee un NACK: `[0x55, 4, n u16, epoch u32, seq u32 * n]`.
pub fn read_nack(buf: &[u8]) -> Option<(u32, Vec<u32>)> {
    if buf.len() < 8 || buf[0] != NET_MAGIC || buf[1] != NET_NACK {
        return None;
    }
    let n = u16::from_le_bytes([buf[2], buf[3]]) as usize;
    let epoch = u32::from_le_bytes(buf[4..8].try_into().unwrap());
    let seqs = buf
        .get(8..8 + n * 4)?
        .chunks_exact(4)
        .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
        .collect();
    Some((epoch, seqs))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_header_roundtrip() {
        let h = PluginHeader {
            kind: KIND_AUDIO,
            channels: 2,
            frames: 128,
            instance: 7,
            epoch: 3,
            seq: 99,
            sample_rate: 48000,
            s0: 123_456_789,
            pts_ns: 987_654_321_000,
            delay_us: 120_000,
            flags: FLAG_CALIB,
        };
        let mut buf = Vec::new();
        h.write(&mut buf);
        assert_eq!(buf.len(), PLUGIN_HEADER_LEN);
        assert_eq!(PluginHeader::read(&buf), Some(h));
    }

    #[test]
    fn net_header_roundtrip() {
        let h = NetAudioHeader {
            codec: CODEC_S24,
            channels: 2,
            seq: 5,
            epoch: 2,
            sample_rate: 44100,
            s0: 1 << 40,
            pts_us: 1234567.25,
            delay_us: 80_000,
            frames: 176,
            flags: FLAG_RETX,
            sent_us: 1234500.0,
        };
        let mut buf = Vec::new();
        h.write(&mut buf);
        assert_eq!(buf.len(), NET_HEADER_LEN);
        assert_eq!(NetAudioHeader::read(&buf), Some(h));
    }

    #[test]
    fn packets_fit_one_datagram() {
        for codec in [CODEC_S16, CODEC_S24] {
            for ch in [1u8, 2] {
                let f = frames_per_packet(codec, ch);
                assert!(NET_HEADER_LEN + f * codec_bytes(codec) * ch as usize <= 1100);
            }
        }
    }
}
