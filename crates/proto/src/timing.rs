//! Modelo "muestra → hora" del lado del plugin.
//!
//! Ableton llama a `process()` con cierto jitter (y a veces en ráfagas), así
//! que la hora de cada llamada no sirve tal cual para estampar el audio. Este
//! modelo ajusta una recta `t = a + b·s` sobre los últimos segundos: la
//! pendiente sale de una regresión (mide la velocidad real del reloj de la
//! placa de audio contra el reloj de la compu) y la ordenada sale de la
//! envolvente inferior de los puntos, porque las llamadas solo pueden llegar
//! tarde, nunca antes de que la placa pida el bloque.

use std::collections::VecDeque;

/// Ventana para la pendiente: larga, para que el jitter se promedie.
const WINDOW_S: f64 = 30.0;
/// Ventana para la ordenada: corta, para seguir rápido un corrimiento.
const ENVELOPE_WINDOW_S: f64 = 3.0;
const REFIT_S: f64 = 0.1;
const REBASE_S: f64 = 60.0;
/// Un salto mayor que esto contra lo predicho = la línea de tiempo se cortó.
const RESET_NS: f64 = 40e6;
/// Percentil de los residuos que se toma como "a tiempo".
const ENVELOPE_PCT: f64 = 0.1;

pub struct TimeModel {
    nominal_ns: f64,
    base_s: u64,
    base_t: u64,
    points: VecDeque<(f64, f64)>,
    a: f64,
    b: f64,
    ready: bool,
    last_fit_x: f64,
    residuals: Vec<f64>,
}

impl TimeModel {
    pub fn new(sample_rate: f64) -> Self {
        TimeModel {
            nominal_ns: 1e9 / sample_rate,
            base_s: 0,
            base_t: 0,
            points: VecDeque::with_capacity(4096),
            a: 0.0,
            b: 1e9 / sample_rate,
            ready: false,
            last_fit_x: 0.0,
            residuals: Vec::with_capacity(4096),
        }
    }

    pub fn is_ready(&self) -> bool {
        self.ready
    }

    pub fn reset(&mut self) {
        self.ready = false;
        self.points.clear();
    }

    /// Agrega la hora `t_ns` en que se procesó la muestra `s`. Devuelve `true`
    /// si el modelo arrancó de cero (hay que empezar una época nueva).
    pub fn update(&mut self, s: u64, t_ns: u64) -> bool {
        if !self.ready || s < self.base_s {
            self.start(s, t_ns);
            return true;
        }
        let x = (s - self.base_s) as f64;
        let y = t_ns as f64 - self.base_t as f64;
        let err = y - (self.a + self.b * x);
        if err.abs() > RESET_NS {
            self.start(s, t_ns);
            return true;
        }

        self.points.push_back((x, y));
        let window = WINDOW_S * 1e9 / self.nominal_ns;
        while let Some(&(px, _)) = self.points.front() {
            if px < x - window {
                self.points.pop_front();
            } else {
                break;
            }
        }
        if x - self.last_fit_x >= REFIT_S * 1e9 / self.nominal_ns {
            self.fit();
            self.last_fit_x = x;
        }
        if x >= REBASE_S * 1e9 / self.nominal_ns {
            self.rebase(s);
        }
        false
    }

    /// Hora (ns del reloj común) estimada para la muestra `s`.
    pub fn time_of(&self, s: u64) -> u64 {
        let x = s as f64 - self.base_s as f64;
        (self.base_t as f64 + self.a + self.b * x).max(0.0) as u64
    }

    /// Velocidad medida de la placa, en partes por millón contra el nominal.
    pub fn drift_ppm(&self) -> f64 {
        (self.nominal_ns / self.b - 1.0) * 1e6
    }

    fn start(&mut self, s: u64, t_ns: u64) {
        self.base_s = s;
        self.base_t = t_ns;
        self.a = 0.0;
        self.b = self.nominal_ns;
        self.points.clear();
        self.points.push_back((0.0, 0.0));
        self.last_fit_x = 0.0;
        self.ready = true;
    }

    fn fit(&mut self) {
        let n = self.points.len();
        if n < 8 {
            return;
        }
        let span = self.points.back().unwrap().0 - self.points.front().unwrap().0;
        // Con menos de un segundo de datos la pendiente es ruido: se queda la
        // nominal y solo se ajusta la ordenada.
        let mut b = self.nominal_ns;
        if span * self.nominal_ns > 1e9 {
            let (mut sx, mut sy) = (0.0, 0.0);
            for &(x, y) in &self.points {
                sx += x;
                sy += y;
            }
            let (mx, my) = (sx / n as f64, sy / n as f64);
            let (mut sxx, mut sxy) = (0.0, 0.0);
            for &(x, y) in &self.points {
                sxx += (x - mx) * (x - mx);
                sxy += (x - mx) * (y - my);
            }
            if sxx > 0.0 {
                let fitted = sxy / sxx;
                // Una placa real no se va más de un 0,2 % del nominal.
                if (fitted / self.nominal_ns - 1.0).abs() < 2e-3 {
                    b = fitted;
                }
            }
        }
        let last_x = self.points.back().unwrap().0;
        let recent = ENVELOPE_WINDOW_S * 1e9 / self.nominal_ns;
        self.residuals.clear();
        for &(x, y) in self.points.iter().rev() {
            if x < last_x - recent {
                break;
            }
            self.residuals.push(y - b * x);
        }
        let k = ((self.residuals.len() as f64 - 1.0) * ENVELOPE_PCT) as usize;
        let (_, a, _) = self
            .residuals
            .select_nth_unstable_by(k, |p, q| p.partial_cmp(q).unwrap());
        self.a = *a;
        self.b = b;
    }

    fn rebase(&mut self, s: u64) {
        let dx = (s - self.base_s) as f64;
        let dy = self.a + self.b * dx;
        let dy_int = dy.round();
        self.base_s = s;
        self.base_t = (self.base_t as f64 + dy_int) as u64;
        self.a = dy - dy_int;
        self.last_fit_x -= dx;
        for p in self.points.iter_mut() {
            p.0 -= dx;
            p.1 -= dy_int;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Simula llamadas cada 512 muestras con jitter positivo y una placa
    /// 40 ppm más rápida: el modelo tiene que clavar la hora "a tiempo".
    #[test]
    fn follows_jittery_callbacks() {
        let sr = 48000.0;
        let true_ns = 1e9 / sr / (1.0 + 40e-6);
        let mut m = TimeModel::new(sr);
        let t0 = 5_000_000_000u64;
        let mut seed = 1u32;
        let mut s = 0u64;
        for _ in 0..(sr as u64 * 60 / 512) {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let jitter = (seed >> 8) as f64 / (1u32 << 24) as f64 * 2e6; // 0..2 ms tarde
            let ideal = t0 as f64 + s as f64 * true_ns;
            m.update(s, (ideal + jitter) as u64);
            s += 512;
        }
        let ideal = t0 as f64 + s as f64 * true_ns;
        let err_us = (m.time_of(s) as f64 - ideal) / 1000.0;
        assert!(err_us.abs() < 300.0, "error {err_us} µs");
        assert!((m.drift_ppm() - 40.0).abs() < 5.0, "drift {}", m.drift_ppm());
    }

    #[test]
    fn resets_on_gap() {
        let mut m = TimeModel::new(48000.0);
        assert!(m.update(0, 1_000_000_000));
        assert!(!m.update(512, 1_010_666_666));
        // Medio segundo sin llamadas: corte.
        assert!(m.update(1024, 1_600_000_000));
    }
}
