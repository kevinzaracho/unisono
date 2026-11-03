//! Mensajes de estado (JSON) entre el plugin y el servidor.

use serde::{Deserialize, Serialize};

/// Plugin → servidor, en cada latido.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PluginHello {
    pub version: String,
    pub sample_rate: f32,
    pub channels: u8,
    pub delay_ms: f32,
    pub auto: bool,
    pub sending: bool,
    /// Latencia de salida de Ableton estimada (ms).
    pub out_latency_ms: f32,
    /// Nombre del dispositivo de salida que se usó para estimarla.
    pub out_device: String,
    pub buffer_size: u32,
    /// El plugin está procesando audio (Ableton lo llama).
    pub processing: bool,
}

/// Lo que ve el plugin de cada oyente.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ListenerSummary {
    pub name: String,
    /// "p2p" o "ws".
    pub transport: String,
    pub rtt_ms: f32,
    /// Con cuánta anticipación le llegan los paquetes (mínimo de los
    /// últimos segundos). Si baja de 0, hay cortes.
    pub margin_ms: Option<f32>,
    /// Error de sincronía del reproductor (ms).
    pub sync_ms: Option<f32>,
    /// Cortes en el último minuto.
    pub gaps: u32,
    pub calibrating: bool,
    pub trim_ms: f32,
}

/// Servidor → plugin, cada 250 ms en respuesta al latido.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ServerStatus {
    pub listeners: Vec<ListenerSummary>,
    /// Delay que recomienda el servidor según cómo les llega a todos.
    pub auto_delay_ms: f32,
    /// Algún oyente pidió los clicks de calibración.
    pub calib: bool,
    /// Direcciones para abrir la página.
    pub urls: Vec<UrlInfo>,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UrlInfo {
    pub label: String,
    pub url: String,
}
