//! Reloj monotónico que comparten todos los procesos de la misma compu.
//!
//! El plugin estampa cada bloque de audio con este reloj y el servidor
//! responde los pings de los navegadores con el mismo reloj, así que los dos
//! tienen que correr en la misma Mac. En macOS es `CLOCK_UPTIME_RAW`
//! (mach_absolute_time en nanosegundos): se lee sin llamada al sistema, así
//! que se puede usar desde el hilo de audio.

#[cfg(target_vendor = "apple")]
extern "C" {
    fn clock_gettime_nsec_np(clock_id: libc::clockid_t) -> u64;
}

/// Nanosegundos del reloj común.
#[cfg(target_vendor = "apple")]
#[inline]
pub fn now_ns() -> u64 {
    // SAFETY: función de libSystem sin efectos secundarios.
    unsafe { clock_gettime_nsec_np(libc::CLOCK_UPTIME_RAW) }
}

#[cfg(not(target_vendor = "apple"))]
#[inline]
pub fn now_ns() -> u64 {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `ts` es un puntero válido.
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
    ts.tv_sec as u64 * 1_000_000_000 + ts.tv_nsec as u64
}

/// Microsegundos del reloj común, como f64 (exacto hasta ~285 años).
#[inline]
pub fn now_us() -> f64 {
    now_ns() as f64 / 1000.0
}
