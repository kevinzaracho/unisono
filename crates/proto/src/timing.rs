//! Modelo "muestra → hora" del lado del plugin.
//!
//! Ableton llama a `process()` con cierto jitter (y a veces en ráfagas), así
//! que la hora de cada llamada no sirve tal cual para estampar el audio. Este
//! modelo ajusta una recta `t = a + b·s` a la *envolvente inferior* de los
//! últimos 30 s: de cada segundo se toma la llamada más temprana, porque las
//! llamadas solo pueden llegar tarde, nunca antes de que la placa pida el
//! bloque. En el Master, `process()` corre después de todos los tracks, así
//! que una parte pesada del tema las atrasa a todas; tomando un percentil
//! bajo de esos mínimos sobre toda la ventana, eso no corre la hora.

use std::collections::VecDeque;

/// Ventana del ajuste.
const WINDOW_S: f64 = 30.0;
const REFIT_S: f64 = 0.1;
const REBASE_S: f64 = 60.0;
/// Un salto mayor que esto contra lo predicho = la línea de tiempo se cortó.
const RESET_NS: f64 = 40e6;
/// Percentil de los mínimos por segundo que se toma como "a tiempo".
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
        let nominal = self.nominal_ns;
        let sec = 1e9 / nominal; // muestras por segundo
        let first = self.points.front().unwrap().0;
        // Envolvente inferior: de cada segundo, el punto más temprano
        // (comparado contra la recta nominal).
        self.residuals.clear();
        let mut env: Vec<(f64, f64)> = Vec::with_capacity(32);
        let mut bucket = 0i64;
        let mut best: Option<(f64, f64)> = None;
        for &(x, y) in &self.points {
            let k = ((x - first) / sec) as i64;
            if k != bucket {
                env.extend(best.take());
                bucket = k;
            }
            if best.is_none_or(|(bx, by)| y - nominal * x < by - nominal * bx) {
                best = Some((x, y));
            }
        }
        env.extend(best);

        // Pendiente: regresión sobre los mínimos, dos pasadas: la segunda sin
        // los segundos que quedaron muy por encima (partes pesadas del tema),
        // que si no inclinan la recta. Con pocos segundos, la nominal.
        let mut b = nominal;
        let mut use_pts = env.clone();
        for _ in 0..2 {
            if use_pts.len() < 4 {
                break;
            }
            let m = use_pts.len() as f64;
            let mx = use_pts.iter().map(|p| p.0).sum::<f64>() / m;
            let my = use_pts.iter().map(|p| p.1).sum::<f64>() / m;
            let sxx: f64 = use_pts.iter().map(|p| (p.0 - mx) * (p.0 - mx)).sum();
            let sxy: f64 = use_pts.iter().map(|p| (p.0 - mx) * (p.1 - my)).sum();
            if sxx > 0.0 {
                let fitted = sxy / sxx;
                // Una placa real no se va más de un 0,2 % del nominal.
                if (fitted / nominal - 1.0).abs() < 2e-3 {
                    b = fitted;
                }
            }
            let floor = percentile(env.iter().map(|&(x, y)| y - b * x).collect(), ENVELOPE_PCT);
            use_pts = env.iter().copied().filter(|&(x, y)| y - b * x < floor + 1e6).collect();
        }
        // Ordenada: percentil bajo de los mínimos por segundo.
        self.residuals.extend(env.iter().map(|&(x, y)| y - b * x));
        self.a = percentile(std::mem::take(&mut self.residuals), ENVELOPE_PCT);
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

fn percentile(mut v: Vec<f64>, pct: f64) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    let k = ((v.len() as f64 - 1.0) * pct) as usize;
    let (_, x, _) = v.select_nth_unstable_by(k, |p, q| p.partial_cmp(q).unwrap());
    *x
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

    /// Una parte pesada del tema (las llamadas llegan 3–5 ms tarde durante
    /// 10 s) no tiene que correr la hora.
    #[test]
    fn heavy_section_does_not_shift_time() {
        let sr = 48000.0;
        let ns = 1e9 / sr;
        let mut m = TimeModel::new(sr);
        let mut seed = 3u32;
        let mut s = 0u64;
        let mut worst = 0f64;
        for i in 0..(sr as u64 * 40 / 256) {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let u = (seed >> 8) as f64 / (1u32 << 24) as f64;
            let t_s = i as f64 * 256.0 / sr;
            let late = if (25.0..35.0).contains(&t_s) { 3e6 + u * 2e6 } else { 0.2e6 + u * 0.8e6 };
            let ideal = 1e9 + s as f64 * ns;
            m.update(s, (ideal + late) as u64);
            if t_s > 10.0 {
                worst = worst.max((m.time_of(s) as f64 - ideal).abs());
            }
            s += 256;
        }
        assert!(worst < 1.0e6, "se corrió {:.2} ms", worst / 1e6);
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
