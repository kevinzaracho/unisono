//! La página y el WebSocket de cada oyente.
//!
//! El WebSocket lleva la señalización de WebRTC, el estado, los pings de
//! reloj y, mientras el DataChannel no esté andando, también el audio.

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::collections::VecDeque;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, oneshot};
use tracing::{info, warn};
use unisono_proto::clock::now_us;
use unisono_proto::wire::{pong, read_ping};

use crate::rtc::{RtcCmd, RtcEvent};
use crate::state::{Hub, Listener, ListenerStats};

#[derive(Clone)]
pub struct AppState {
    pub hub: Arc<Hub>,
    pub ca_pem: Arc<String>,
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/", get(|| asset("index.html")))
        .route("/app.js", get(|| asset("app.js")))
        .route("/worklet.js", get(|| asset("worklet.js")))
        .route("/calibracion.js", get(|| asset("calibracion.js")))
        .route("/analizador.js", get(|| asset("analizador.js")))
        .route("/ritmo.js", get(|| asset("ritmo.js")))
        .route("/luces.js", get(|| asset("luces.js")))
        .route("/style.css", get(|| asset("style.css")))
        .route("/icon.svg", get(|| asset("icon.svg")))
        .route("/unisono-ca.crt", get(ca_cert))
        .route("/info", get(info))
        .route("/sync", get(sync))
        .route("/ws", get(ws_upgrade))
        .with_state(state)
}

/// Archivos de la página. Se compilan dentro del binario; con la variable
/// `UNISONO_WEB` se leen de esa carpeta (para tocar la página sin recompilar).
fn embedded(name: &str) -> Option<&'static str> {
    Some(match name {
        "index.html" => include_str!("../../../web/index.html"),
        "app.js" => include_str!("../../../web/app.js"),
        "worklet.js" => include_str!("../../../web/worklet.js"),
        "calibracion.js" => include_str!("../../../web/calibracion.js"),
        "analizador.js" => include_str!("../../../web/analizador.js"),
        "ritmo.js" => include_str!("../../../web/ritmo.js"),
        "luces.js" => include_str!("../../../web/luces.js"),
        "style.css" => include_str!("../../../web/style.css"),
        "icon.svg" => include_str!("../../../web/icon.svg"),
        _ => return None,
    })
}

async fn asset(name: &'static str) -> Response {
    let body = match std::env::var_os("UNISONO_WEB") {
        Some(dir) => tokio::fs::read_to_string(std::path::Path::new(&dir).join(name))
            .await
            .ok(),
        None => embedded(name).map(str::to_string),
    };
    let Some(body) = body else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = match name.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        _ => "application/octet-stream",
    };
    let mut res = body.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // Aislamiento entre orígenes: reloj de alta resolución en el navegador.
    h.insert("cross-origin-opener-policy", HeaderValue::from_static("same-origin"));
    h.insert("cross-origin-embedder-policy", HeaderValue::from_static("require-corp"));
    h.insert("cross-origin-resource-policy", HeaderValue::from_static("same-origin"));
    res
}

async fn ca_cert(State(state): State<AppState>) -> Response {
    let mut res = state.ca_pem.as_str().to_string().into_response();
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/x-x509-ca-cert"),
    );
    res.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"unisono-ca.crt\""),
    );
    res
}

async fn info(State(state): State<AppState>) -> Response {
    let urls = state.hub.urls.lock().unwrap().clone();
    axum::Json(json!({ "urls": urls })).into_response()
}

/// Lo que necesita la extensión de Chrome para retrasar el video lo mismo
/// que el audio: el delay que se está aplicando y la latencia de Ableton.
async fn sync(State(state): State<AppState>) -> Response {
    let plugin = state.hub.plugin.lock().unwrap();
    let hello = plugin.alive().then(|| plugin.hello.clone()).flatten();
    let streaming = plugin.streaming();
    let applied = plugin.applied_delay_ms.filter(|_| streaming);
    drop(plugin);
    let body = match hello {
        Some(h) => json!({
            "plugin": true,
            "streaming": streaming,
            "delayMs": applied.unwrap_or(h.delay_ms),
            "auto": h.auto,
            "outLatencyMs": h.out_latency_ms,
            "bufferMs": h.buffer_size as f32 * 1000.0 / h.sample_rate.max(1.0),
        }),
        None => json!({ "plugin": false, "streaming": false }),
    };
    let mut res = axum::Json(body).into_response();
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

async fn ws_upgrade(
    ws: WebSocketUpgrade,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    // Por el túnel de Cloudflare, la IP real viene en una cabecera.
    let tunneled = headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok());
    let (ip, remote) = match tunneled.and_then(|v| v.parse::<IpAddr>().ok()) {
        Some(ip) => (ip, true),
        None => (addr.ip(), !is_local(addr.ip())),
    };
    ws.on_upgrade(move |socket| async move {
        client(socket, ip, remote, state.hub).await;
    })
}

fn is_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private() || v4.is_loopback() || v4.is_link_local() || v4.octets()[0] == 100
        }
        IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ClientMsg {
    Hello { name: String },
    Offer { sdp: String },
    Cand { candidate: Option<String> },
    Transport { mode: String },
    Stats(ListenerStats),
    Calib { on: bool },
    Name { name: String },
}

async fn client(socket: WebSocket, ip: IpAddr, remote: bool, hub: Arc<Hub>) {
    let id = hub.new_id();
    let ws_audio = Arc::new(AtomicBool::new(true));
    hub.listeners.lock().unwrap().insert(
        id,
        Listener {
            name: format!("Oyente {id}"),
            remote,
            stats: None,
            stats_at: Instant::now(),
            gap_history: VecDeque::new(),
        },
    );
    info!("oyente {id} conectado desde {ip}{}", if remote { " (internet)" } else { "" });

    let (mut sink, mut stream) = socket.split();
    // Un escritor aparte: si la red se pone lenta, el audio se descarta en
    // vez de trabar los pings y la señalización.
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(512);
    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if sink.send(msg).await.is_err() {
                break;
            }
        }
    });
    let (rtc_tx, mut rtc_rx) = mpsc::unbounded_channel::<RtcEvent>();
    let mut audio = hub.audio.subscribe();
    let mut state_tick = tokio::time::interval(Duration::from_millis(1000));

    let welcome = json!({
        "type": "welcome",
        "id": id,
        "codec": hub.codec,
        "iceServers": hub.ice_servers,
        "remote": remote,
    });
    let _ = out_tx.send(Message::Text(welcome.to_string().into())).await;

    loop {
        tokio::select! {
            msg = stream.next() => {
                let Some(Ok(msg)) = msg else { break };
                match msg {
                    Message::Binary(data) => {
                        if let Some(t0) = read_ping(&data) {
                            let reply = pong(t0, now_us());
                            let _ = out_tx.try_send(Message::Binary(reply.to_vec().into()));
                        }
                    }
                    Message::Text(text) => {
                        let Ok(msg) = serde_json::from_str::<ClientMsg>(&text) else {
                            warn!("oyente {id}: mensaje raro: {text}");
                            continue;
                        };
                        handle(id, msg, &hub, &out_tx, &rtc_tx, &ws_audio).await;
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            pkt = audio.recv() => match pkt {
                Ok(p) => {
                    if ws_audio.load(Ordering::Relaxed) {
                        // Si la cola está llena, este paquete se pierde.
                        let _ = out_tx.try_send(Message::Binary(p.bytes.clone().into()));
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => break,
            },
            Some(ev) = rtc_rx.recv() => {
                let msg = match ev {
                    RtcEvent::LocalCandidate(c) => json!({"type": "cand", "candidate": c}),
                    RtcEvent::Connected => json!({"type": "rtc", "state": "connected"}),
                    RtcEvent::Closed => {
                        ws_audio.store(true, Ordering::Relaxed);
                        json!({"type": "rtc", "state": "closed"})
                    }
                };
                let _ = out_tx.send(Message::Text(msg.to_string().into())).await;
            }
            _ = state_tick.tick() => {
                let _ = out_tx.try_send(Message::Text(state_message(&hub, id).to_string().into()));
            }
        }
    }

    hub.listeners.lock().unwrap().remove(&id);
    let _ = hub.rtc.send(RtcCmd::Close { id });
    writer.abort();
    info!("oyente {id} desconectado");
}

async fn handle(
    id: u64,
    msg: ClientMsg,
    hub: &Arc<Hub>,
    out: &mpsc::Sender<Message>,
    rtc_tx: &mpsc::UnboundedSender<RtcEvent>,
    ws_audio: &AtomicBool,
) {
    match msg {
        ClientMsg::Hello { name } | ClientMsg::Name { name } => {
            let name: String = name.trim().chars().take(40).collect();
            if !name.is_empty() {
                if let Some(l) = hub.listeners.lock().unwrap().get_mut(&id) {
                    l.name = name;
                }
            }
        }
        ClientMsg::Offer { sdp } => {
            let (reply, answer) = oneshot::channel();
            let _ = hub.rtc.send(RtcCmd::Offer {
                id,
                sdp,
                reply,
                events: rtc_tx.clone(),
            });
            let msg = match answer.await {
                Ok(Ok(sdp)) => json!({"type": "answer", "sdp": sdp}),
                Ok(Err(e)) => json!({"type": "rtc", "state": "failed", "error": e}),
                Err(_) => json!({"type": "rtc", "state": "failed"}),
            };
            let _ = out.send(Message::Text(msg.to_string().into())).await;
        }
        ClientMsg::Cand { candidate } => {
            if let Some(candidate) = candidate.filter(|c| !c.is_empty()) {
                let _ = hub.rtc.send(RtcCmd::Candidate { id, candidate });
            }
        }
        ClientMsg::Transport { mode } => {
            ws_audio.store(mode != "p2p", Ordering::Relaxed);
        }
        ClientMsg::Stats(stats) => {
            if let Some(l) = hub.listeners.lock().unwrap().get_mut(&id) {
                let now = Instant::now();
                l.gap_history.push_back((now, stats.gaps_total));
                l.stats = Some(stats);
                l.stats_at = now;
            }
        }
        ClientMsg::Calib { on } => {
            *hub.calib_until.lock().unwrap() = on.then(|| Instant::now() + Duration::from_secs(12));
        }
    }
}

fn state_message(hub: &Hub, me: u64) -> serde_json::Value {
    let plugin = hub.plugin.lock().unwrap();
    let hello = plugin.alive().then(|| plugin.hello.clone()).flatten();
    let streaming = plugin.streaming();
    let warning = plugin.warning.clone();
    drop(plugin);
    let listeners: Vec<_> = hub
        .listeners
        .lock()
        .unwrap()
        .iter()
        .map(|(id, l)| {
            let mut v = serde_json::to_value(l.summary()).unwrap_or_default();
            v["me"] = json!(*id == me);
            v
        })
        .collect();
    json!({
        "type": "state",
        "plugin": hello,
        "streaming": streaming,
        "listeners": listeners,
        "autoDelayMs": hub.auto.lock().unwrap().current_ms,
        "calib": hub.calibrating(),
        "warning": warning,
        "song": hub.song.lock().unwrap().clone(),
        "serverUs": now_us(),
    })
}
