//! Interfaz del plugin (egui).

use crate::{Meters, Monitor, UnisonoParams};
use nih_plug::prelude::*;
use nih_plug_egui::egui::{self, Color32, RichText};
use nih_plug_egui::{create_egui_editor, widgets};
use std::io::Write;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use unisono_proto::sender::SenderShared;

const BG: Color32 = Color32::from_rgb(0x15, 0x17, 0x1c);
const CARD: Color32 = Color32::from_rgb(0x1e, 0x21, 0x28);
const TEXT: Color32 = Color32::from_rgb(0xe8, 0xea, 0xee);
const MUTED: Color32 = Color32::from_rgb(0x8b, 0x92, 0x9e);
const ACCENT: Color32 = Color32::from_rgb(0x7c, 0xc4, 0xff);
const OK: Color32 = Color32::from_rgb(0x4a, 0xd6, 0x8a);
const WARN: Color32 = Color32::from_rgb(0xff, 0xc1, 0x4d);
const BAD: Color32 = Color32::from_rgb(0xff, 0x6b, 0x6b);

#[derive(Default)]
struct UiState {
    peaks: [f32; 2],
    copied: Option<(String, std::time::Instant)>,
}

pub fn create(
    params: Arc<UnisonoParams>,
    shared: Arc<SenderShared>,
    meters: Arc<Meters>,
) -> Option<Box<dyn Editor>> {
    create_egui_editor(
        params.editor_state.clone(),
        UiState::default(),
        |ctx, _| {
            let mut style = (*ctx.style()).clone();
            style.visuals = egui::Visuals::dark();
            style.visuals.panel_fill = BG;
            style.visuals.override_text_color = Some(TEXT);
            style.spacing.item_spacing = egui::vec2(8.0, 6.0);
            ctx.set_style(style);
        },
        move |ctx, setter, state| {
            ctx.request_repaint_after(Duration::from_millis(100));
            egui::CentralPanel::default()
                .frame(egui::Frame::default().fill(BG).inner_margin(14.0))
                .show(ctx, |ui| draw(ui, &params, &shared, &meters, setter, state));
        },
    )
}

fn card(ui: &mut egui::Ui, add: impl FnOnce(&mut egui::Ui)) {
    egui::Frame::default()
        .fill(CARD)
        .corner_radius(8.0)
        .inner_margin(10.0)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add(ui)
        });
    ui.add_space(6.0);
}

fn set_bool(setter: &ParamSetter, param: &BoolParam, value: bool) {
    setter.begin_set_parameter(param);
    setter.set_parameter(param, value);
    setter.end_set_parameter(param);
}

fn copy_to_clipboard(text: &str) {
    if let Ok(mut child) = std::process::Command::new("pbcopy")
        .stdin(std::process::Stdio::piped())
        .spawn()
    {
        if let Some(stdin) = child.stdin.as_mut() {
            let _ = stdin.write_all(text.as_bytes());
        }
        let _ = child.wait();
    }
}

fn draw(
    ui: &mut egui::Ui,
    params: &UnisonoParams,
    shared: &SenderShared,
    meters: &Meters,
    setter: &ParamSetter,
    state: &mut UiState,
) {
    let connected = shared.connected.load(Ordering::Relaxed);
    let status = shared.status.lock().clone();

    // Encabezado
    ui.horizontal(|ui| {
        ui.label(RichText::new("Unísono").size(22.0).strong());
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            let (color, text) = if connected {
                (OK, "servidor conectado")
            } else {
                (BAD, "servidor apagado")
            };
            ui.label(RichText::new(text).color(MUTED));
            let (rect, _) = ui.allocate_exact_size(egui::vec2(10.0, 10.0), egui::Sense::hover());
            ui.painter().circle_filled(rect.center(), 5.0, color);
        });
    });
    if !connected {
        ui.label(
            RichText::new("Abrí «Unisono Servidor.command» en la carpeta del proyecto.")
                .color(WARN),
        );
    }
    ui.add_space(6.0);

    // Delay
    card(ui, |ui| {
        let auto = params.auto.value();
        ui.horizontal(|ui| {
            ui.label(RichText::new("Delay").strong());
            let mut a = auto;
            if ui.checkbox(&mut a, "Auto").changed() {
                set_bool(setter, &params.auto, a);
            }
            if auto {
                let ms = shared.auto_delay_ms.load();
                ui.label(RichText::new(format!("{ms:.0} ms")).size(18.0).color(ACCENT));
            }
        });
        ui.add_enabled_ui(!auto, |ui| {
            ui.add(widgets::ParamSlider::for_param(&params.delay_ms, setter).with_width(300.0));
        });
        ui.label(
            RichText::new(if auto {
                "El servidor elige el mínimo que no corta para nadie."
            } else {
                "Lo que tarda en sonar acá y en los navegadores."
            })
            .small()
            .color(MUTED),
        );
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            ui.label("Ajuste fino");
            ui.add(widgets::ParamSlider::for_param(&params.fine_ms, setter).with_width(220.0));
        });
    });

    // Monitor y transmisión
    card(ui, |ui| {
        ui.horizontal(|ui| {
            ui.label(RichText::new("En Ableton").strong());
            let current = params.monitor.value();
            for (value, label) in [
                (Monitor::Synced, "Sincronizado"),
                (Monitor::Direct, "Directo"),
                (Monitor::Mute, "Silencio"),
            ] {
                if ui.radio(current == value, label).clicked() && current != value {
                    setter.begin_set_parameter(&params.monitor);
                    setter.set_parameter(&params.monitor, value);
                    setter.end_set_parameter(&params.monitor);
                }
            }
        });
        ui.horizontal(|ui| {
            let mut send = params.send.value();
            if ui.checkbox(&mut send, "Transmitir").changed() {
                set_bool(setter, &params.send, send);
            }
            let mut calib = params.calib.value();
            if ui.checkbox(&mut calib, "Clicks de prueba").changed() {
                set_bool(setter, &params.calib, calib);
            }
            if shared.calib_remote.load(Ordering::Relaxed) {
                ui.label(RichText::new("calibrando desde la página").color(WARN));
            }
        });
        // Nivel de entrada
        for (c, peak) in state.peaks.iter_mut().enumerate() {
            let p = meters.peak[c].take();
            *peak = if p > *peak { p } else { *peak * 0.85 };
        }
        let width = ui.available_width();
        for peak in state.peaks {
            let db = 20.0 * peak.max(1e-6).log10();
            let frac = ((db + 60.0) / 60.0).clamp(0.0, 1.0);
            let (rect, _) = ui.allocate_exact_size(egui::vec2(width, 5.0), egui::Sense::hover());
            ui.painter().rect_filled(rect, 2.0, Color32::from_gray(45));
            let mut fill = rect;
            fill.set_width(rect.width() * frac);
            let color = if db > -1.0 { BAD } else if db > -9.0 { WARN } else { OK };
            ui.painter().rect_filled(fill, 2.0, color);
        }
    });

    // Oyentes
    card(ui, |ui| {
        let listeners = status.as_ref().map(|s| s.listeners.clone()).unwrap_or_default();
        ui.label(RichText::new(format!("Escuchando ({})", listeners.len())).strong());
        if listeners.is_empty() {
            ui.label(RichText::new("Nadie todavía.").color(MUTED));
        }
        for l in &listeners {
            let healthy = l.gaps == 0 && l.margin_ms.is_none_or(|m| m > 5.0);
            ui.horizontal(|ui| {
                let (rect, _) = ui.allocate_exact_size(egui::vec2(8.0, 8.0), egui::Sense::hover());
                let color = if l.margin_ms.is_none() {
                    MUTED
                } else if healthy {
                    OK
                } else {
                    WARN
                };
                ui.painter().circle_filled(rect.center(), 4.0, color);
                ui.label(RichText::new(&l.name).strong());
                let transport = if l.transport == "p2p" { "P2P" } else { "vía servidor" };
                let mut info = format!("{transport} · {:.0} ms ida y vuelta", l.rtt_ms);
                if let Some(m) = l.margin_ms {
                    info.push_str(&format!(" · margen {m:.0} ms"));
                }
                if l.gaps > 0 {
                    info.push_str(&format!(" · {} cortes", l.gaps));
                }
                if l.calibrating {
                    info.push_str(" · calibrando");
                }
                ui.label(RichText::new(info).color(MUTED));
            });
        }
        if let Some(w) = status.as_ref().and_then(|s| s.warning.clone()) {
            ui.label(RichText::new(w).color(WARN));
        }
    });

    // Direcciones
    card(ui, |ui| {
        ui.label(RichText::new("Para escuchar").strong());
        let urls = status.as_ref().map(|s| s.urls.clone()).unwrap_or_default();
        if urls.is_empty() {
            ui.label(RichText::new("(aparecen cuando el servidor está prendido)").color(MUTED));
        }
        for u in &urls {
            ui.horizontal(|ui| {
                ui.label(RichText::new(&u.label).color(MUTED));
                let just_copied = state
                    .copied
                    .as_ref()
                    .is_some_and(|(url, at)| *url == u.url && at.elapsed().as_secs_f32() < 1.5);
                let text = RichText::new(&u.url).color(ACCENT).monospace();
                if ui
                    .add(egui::Label::new(text).sense(egui::Sense::click()))
                    .on_hover_text("Copiar")
                    .clicked()
                {
                    copy_to_clipboard(&u.url);
                    state.copied = Some((u.url.clone(), std::time::Instant::now()));
                }
                if just_copied {
                    ui.label(RichText::new("copiado").color(OK));
                }
            });
        }
    });

    // Pie
    let lat = shared.out_latency_ns.load(Ordering::Relaxed) as f64 / 1e6;
    let device = shared.out_device.lock().clone();
    let buffer = shared.buffer_size.load(Ordering::Relaxed);
    ui.label(
        RichText::new(format!(
            "Salida estimada {lat:.1} ms · {} · buffer {buffer}",
            if device.is_empty() { "?" } else { &device }
        ))
        .small()
        .color(MUTED),
    );
}
