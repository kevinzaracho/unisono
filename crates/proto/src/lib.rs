//! Piezas compartidas entre el plugin, el servidor y la fuente de prueba:
//! el reloj común, el formato de los paquetes y el emisor que corre fuera
//! del hilo de audio.

pub mod clock;
#[cfg(target_os = "macos")]
pub mod coreaudio;
pub mod sender;
pub mod status;
pub mod timing;
pub mod wire;

/// Puerto HTTP: la página en esta compu (localhost) y para el túnel.
pub const HTTP_PORT: u16 = 4747;
/// Puerto HTTPS: la página para el resto de la red (el navegador necesita
/// un contexto seguro para AudioWorklet y el micrófono).
pub const HTTPS_PORT: u16 = 4748;
/// Puerto UDP local donde el servidor recibe el audio del plugin.
pub const INGEST_PORT: u16 = 4749;
/// Puerto UDP de WebRTC (todos los oyentes comparten este puerto).
pub const RTC_PORT: u16 = 4750;

/// Delay máximo que acepta el plugin.
pub const MAX_DELAY_MS: f32 = 2000.0;
