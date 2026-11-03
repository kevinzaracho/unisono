//! Línea de delay para la escucha local, con crossfade cuando cambia el
//! delay (así un cambio de 120 → 150 ms no suena como un corte).

/// Duración del crossfade al cambiar el delay.
const XFADE_S: f32 = 0.025;
/// Constante de tiempo del fundido al pasar a/desde silencio.
const MUTE_S: f32 = 0.01;

#[derive(Default)]
pub struct DelayLine {
    buf: Vec<Vec<f32>>,
    mask: usize,
    max_delay: usize,
    w: usize,
    cur: usize,
    prev: usize,
    xf_pos: usize,
    xf_len: usize,
    gain: f32,
    gain_k: f32,
}

impl DelayLine {
    /// Reserva lugar para `max_delay_s` segundos más un bloque. Se llama
    /// fuera del hilo de audio.
    pub fn resize(&mut self, channels: usize, sample_rate: f32, max_delay_s: f32, max_block: usize) {
        let needed = (max_delay_s * sample_rate) as usize + max_block + 2;
        let len = needed.next_power_of_two();
        self.buf = vec![vec![0.0; len]; channels.max(1)];
        self.mask = len - 1;
        self.max_delay = (max_delay_s * sample_rate) as usize;
        self.w = 0;
        self.xf_len = ((XFADE_S * sample_rate) as usize).max(1);
        self.xf_pos = self.xf_len;
        self.gain_k = 1.0 - (-1.0 / (MUTE_S * sample_rate)).exp();
        self.gain = 1.0;
    }

    pub fn clear(&mut self) {
        for ch in &mut self.buf {
            ch.fill(0.0);
        }
        self.xf_pos = self.xf_len;
    }

    /// Escribe `input` y deja en `io` la salida retrasada `delay` muestras.
    /// `input[c]` puede ser el mismo audio que `io[c]` (se copia antes).
    pub fn process(&mut self, io: &mut [&mut [f32]], input: Option<&[Vec<f32>]>, delay: usize, mute: bool) {
        if self.buf.is_empty() || io.is_empty() {
            return;
        }
        let delay = delay.min(self.max_delay);
        let n = io[0].len();
        let channels = io.len().min(self.buf.len());
        let target_gain = if mute { 0.0 } else { 1.0 };
        for i in 0..n {
            if self.xf_pos >= self.xf_len && delay != self.cur {
                self.prev = self.cur;
                self.cur = delay;
                self.xf_pos = 0;
            }
            let (g_old, g_new) = if self.xf_pos < self.xf_len {
                let x = self.xf_pos as f32 / self.xf_len as f32 * std::f32::consts::FRAC_PI_2;
                (x.cos(), x.sin())
            } else {
                (0.0, 1.0)
            };
            self.gain += (target_gain - self.gain) * self.gain_k;
            let w = self.w;
            for c in 0..channels {
                let x = match input {
                    Some(inp) => inp[c][i],
                    None => io[c][i],
                };
                let line = &mut self.buf[c];
                line[w & self.mask] = x;
                let mut y = line[w.wrapping_sub(self.cur) & self.mask] * g_new;
                if g_old > 0.0 {
                    y += line[w.wrapping_sub(self.prev) & self.mask] * g_old;
                }
                io[c][i] = y * self.gain;
            }
            self.w = w.wrapping_add(1);
            if self.xf_pos < self.xf_len {
                self.xf_pos += 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delays_by_exact_samples() {
        let mut d = DelayLine::default();
        d.resize(1, 1000.0, 1.0, 64);
        let mut out = Vec::new();
        for block in 0..10 {
            let mut buf: Vec<f32> = (0..64).map(|i| (block * 64 + i) as f32).collect();
            {
                let mut io = [buf.as_mut_slice()];
                d.process(&mut io, None, 100, false);
            }
            out.extend(buf);
        }
        // Después del crossfade inicial (0 → 100), la salida es la entrada 100 muestras atrás.
        for (i, v) in out.iter().enumerate().skip(200) {
            assert_eq!(*v, (i - 100) as f32);
        }
    }
}
