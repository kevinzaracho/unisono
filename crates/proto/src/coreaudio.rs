//! Estimación de la latencia de salida leyendo CoreAudio.
//!
//! Desde adentro de un VST3 no hay forma de saber cuánto tarda en sonar lo
//! que devuelve `process()`, ni siquiera qué placa usa Ableton. Se elige el
//! dispositivo de salida que está sonando con el mismo tamaño de buffer que
//! Ableton (preferentemente uno real antes que uno virtual) y se suma su
//! buffer + safety offset + latencia del dispositivo y del stream. Lo que no
//! cierre, lo corrige la calibración de la página.

use std::ffi::c_void;
use std::os::raw::c_char;

type AudioObjectId = u32;
type OsStatus = i32;

#[repr(C)]
struct PropertyAddress {
    selector: u32,
    scope: u32,
    element: u32,
}

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectGetPropertyDataSize(
        object: AudioObjectId,
        address: *const PropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        data_size: *mut u32,
    ) -> OsStatus;
    fn AudioObjectGetPropertyData(
        object: AudioObjectId,
        address: *const PropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        data_size: *mut u32,
        data: *mut c_void,
    ) -> OsStatus;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringGetCString(s: *const c_void, buf: *mut c_char, size: isize, encoding: u32) -> u8;
    fn CFRelease(obj: *const c_void);
}

const fn fourcc(s: &[u8; 4]) -> u32 {
    ((s[0] as u32) << 24) | ((s[1] as u32) << 16) | ((s[2] as u32) << 8) | s[3] as u32
}

const SYSTEM_OBJECT: AudioObjectId = 1;
const DEFAULT_OUTPUT: u32 = fourcc(b"dOut");
const SCOPE_GLOBAL: u32 = fourcc(b"glob");
const SCOPE_OUTPUT: u32 = fourcc(b"outp");
const LATENCY: u32 = fourcc(b"ltnc");
const SAFETY_OFFSET: u32 = fourcc(b"saft");
const BUFFER_FRAMES: u32 = fourcc(b"fsiz");
const STREAMS: u32 = fourcc(b"stm#");
const NOMINAL_RATE: u32 = fourcc(b"nsrt");
const NAME: u32 = fourcc(b"lnam");
const DEVICES: u32 = fourcc(b"dev#");
const RUNNING_SOMEWHERE: u32 = fourcc(b"gone");
const TRANSPORT: u32 = fourcc(b"tran");
const TRANSPORT_VIRTUAL: u32 = fourcc(b"virt");
const TRANSPORT_AGGREGATE: u32 = fourcc(b"grup");
const UTF8: u32 = 0x0800_0100;

fn get<T: Copy + Default>(object: AudioObjectId, selector: u32, scope: u32) -> Option<T> {
    let address = PropertyAddress {
        selector,
        scope,
        element: 0,
    };
    let mut value = T::default();
    let mut size = std::mem::size_of::<T>() as u32;
    // SAFETY: `value` tiene el tamaño que se le pasa a CoreAudio.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object,
            &address,
            0,
            std::ptr::null(),
            &mut size,
            &mut value as *mut T as *mut c_void,
        )
    };
    (status == 0).then_some(value)
}

fn device_name(device: AudioObjectId) -> Option<String> {
    let cfstr: usize = get(device, NAME, SCOPE_GLOBAL)?;
    if cfstr == 0 {
        return None;
    }
    let mut buf = [0 as c_char; 256];
    // SAFETY: CoreAudio devuelve un CFStringRef que hay que liberar.
    let ok = unsafe {
        let ok = CFStringGetCString(cfstr as *const c_void, buf.as_mut_ptr(), 256, UTF8);
        CFRelease(cfstr as *const c_void);
        ok
    };
    if ok == 0 {
        return None;
    }
    // SAFETY: CFStringGetCString termina el texto con un 0.
    let name = unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) };
    Some(name.to_string_lossy().into_owned())
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct OutputLatency {
    pub device: String,
    pub sample_rate: f64,
    pub buffer_frames: u32,
    /// Latencia total estimada, en segundos.
    pub seconds: f64,
}

fn size_of_property(object: AudioObjectId, selector: u32, scope: u32) -> u32 {
    let address = PropertyAddress {
        selector,
        scope,
        element: 0,
    };
    let mut size = 0u32;
    // SAFETY: solo consulta el tamaño.
    let status = unsafe {
        AudioObjectGetPropertyDataSize(object, &address, 0, std::ptr::null(), &mut size)
    };
    if status == 0 {
        size
    } else {
        0
    }
}

fn all_devices() -> Vec<AudioObjectId> {
    let n = size_of_property(SYSTEM_OBJECT, DEVICES, SCOPE_GLOBAL) as usize / 4;
    let mut ids = vec![0u32; n];
    let address = PropertyAddress {
        selector: DEVICES,
        scope: SCOPE_GLOBAL,
        element: 0,
    };
    let mut size = (n * 4) as u32;
    // SAFETY: `ids` tiene lugar para `size` bytes.
    let status = unsafe {
        AudioObjectGetPropertyData(
            SYSTEM_OBJECT,
            &address,
            0,
            std::ptr::null(),
            &mut size,
            ids.as_mut_ptr() as *mut c_void,
        )
    };
    if status != 0 {
        return Vec::new();
    }
    ids.truncate(size as usize / 4);
    ids
}

fn latency_of(device: AudioObjectId) -> Option<OutputLatency> {
    let sample_rate: f64 = get(device, NOMINAL_RATE, SCOPE_GLOBAL)?;
    let latency: u32 = get(device, LATENCY, SCOPE_OUTPUT).unwrap_or(0);
    let safety: u32 = get(device, SAFETY_OFFSET, SCOPE_OUTPUT).unwrap_or(0);
    let buffer: u32 = get(device, BUFFER_FRAMES, SCOPE_GLOBAL).unwrap_or(512);
    // El primer stream de salida también puede sumar latencia.
    let stream: u32 = get::<u32>(device, STREAMS, SCOPE_OUTPUT)
        .and_then(|stream_id| get::<u32>(stream_id, LATENCY, SCOPE_GLOBAL))
        .unwrap_or(0);
    if !(sample_rate > 1000.0) {
        return None;
    }
    let frames = latency as f64 + safety as f64 + buffer as f64 + stream as f64;
    Some(OutputLatency {
        device: device_name(device).unwrap_or_else(|| "salida".into()),
        sample_rate,
        buffer_frames: buffer,
        seconds: frames / sample_rate,
    })
}

/// Latencia de salida del dispositivo que más probablemente esté usando
/// Ableton: uno de salida que esté sonando con el buffer `host_buffer`.
pub fn output_latency(host_buffer: u32) -> Option<OutputLatency> {
    let default: AudioObjectId = get(SYSTEM_OBJECT, DEFAULT_OUTPUT, SCOPE_GLOBAL).unwrap_or(0);
    let mut best: Option<(i32, AudioObjectId)> = None;
    for dev in all_devices() {
        if size_of_property(dev, STREAMS, SCOPE_OUTPUT) == 0 {
            continue;
        }
        let running = get::<u32>(dev, RUNNING_SOMEWHERE, SCOPE_GLOBAL).unwrap_or(0) != 0;
        let buffer = get::<u32>(dev, BUFFER_FRAMES, SCOPE_GLOBAL).unwrap_or(0);
        let transport = get::<u32>(dev, TRANSPORT, SCOPE_GLOBAL).unwrap_or(0);
        let real = transport != TRANSPORT_VIRTUAL && transport != TRANSPORT_AGGREGATE;
        let score = running as i32 * 4 + (buffer == host_buffer) as i32 * 3 + real as i32 * 2 + (dev == default) as i32;
        if best.is_none_or(|(s, _)| score > s) {
            best = Some((score, dev));
        }
    }
    let device = best.map(|(_, d)| d).filter(|d| *d != 0).unwrap_or(default);
    if device == 0 {
        return None;
    }
    latency_of(device)
}
