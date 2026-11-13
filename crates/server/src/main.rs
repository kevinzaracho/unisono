//! Servidor de Unísono.
//!
//! Recibe el audio del plugin por UDP local y lo reparte a los navegadores:
//! por WebRTC (directo, UDP) cuando se puede y por WebSocket si no. También
//! sirve la página y les da a los navegadores la hora del reloj común, para
//! que todos toquen cada muestra en el mismo instante que Ableton.

mod ingest;
mod rtc;
mod state;
mod stun;
mod tema;
mod tls;
mod tunnel;
mod web;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use tracing::{error, info};
use unisono_proto::status::UrlInfo;
use unisono_proto::wire::{CODEC_S16, CODEC_S24};
use unisono_proto::{HTTPS_PORT, HTTP_PORT, INGEST_PORT, RTC_PORT};

const STUN_SERVERS: [&str; 2] = ["stun.l.google.com:19302", "stun.cloudflare.com:3478"];

struct Args {
    codec: u8,
    tunnel: bool,
    song: bool,
    recognize: Option<String>,
    ports: Ports,
}

/// Puertos: HTTP, HTTPS, UDP del plugin y UDP de WebRTC (consecutivos si se
/// pide otra base con `--puertos`, por ejemplo para una copia de prueba).
#[derive(Clone, Copy)]
struct Ports {
    http: u16,
    https: u16,
    ingest: u16,
    rtc: u16,
}

fn parse_args() -> Args {
    let mut args = Args {
        codec: CODEC_S24,
        tunnel: false,
        song: true,
        recognize: None,
        ports: Ports {
            http: HTTP_PORT,
            https: HTTPS_PORT,
            ingest: INGEST_PORT,
            rtc: RTC_PORT,
        },
    };
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--16" | "--bits=16" => args.codec = CODEC_S16,
            "--24" | "--bits=24" => args.codec = CODEC_S24,
            "--bits" => {
                if it.next().as_deref() == Some("16") {
                    args.codec = CODEC_S16
                }
            }
            "--tunel" | "--tunnel" | "--internet" => args.tunnel = true,
            "--sin-tema" => args.song = false,
            "--reconocer" => args.recognize = it.next(),
            "--puertos" => {
                if let Some(base) = it.next().and_then(|v| v.parse::<u16>().ok()) {
                    args.ports = Ports {
                        http: base,
                        https: base + 1,
                        ingest: base + 2,
                        rtc: base + 3,
                    };
                }
            }
            "-h" | "--help" | "--ayuda" => {
                println!(
                    "unisono-servidor [--tunel] [--16]\n\n  \
                     --tunel   publica la página por internet con cloudflared\n  \
                     --16      manda 16 bits en vez de 24 (la mitad de ancho de banda)\n  \
                     --sin-tema  no averigua qué tema suena (no consulta a Shazam)\n  \
                     --reconocer tema.wav  prueba el reconocimiento con un archivo y sale\n  \
                     --puertos N  usa N (HTTP), N+1 (HTTPS), N+2 (plugin) y N+3 (WebRTC)"
                );
                std::process::exit(0);
            }
            other => eprintln!("opción desconocida: {other}"),
        }
    }
    args
}

/// Interfaz de la ruta por defecto (la que sale a internet: normalmente el wifi).
fn default_interface() -> Option<String> {
    let out = std::process::Command::new("route")
        .args(["-n", "get", "default"])
        .output()
        .ok()?;
    String::from_utf8(out.stdout)
        .ok()?
        .lines()
        .find_map(|l| l.trim().strip_prefix("interface:").map(|i| i.trim().to_string()))
}

/// IPv4 de las interfaces de red (wifi, cable, Tailscale...), con la de la
/// ruta por defecto primero.
fn local_ips() -> Vec<Ipv4Addr> {
    let primary = default_interface();
    let mut ifaces: Vec<(bool, Ipv4Addr)> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| match i.ip() {
            IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_link_local() => {
                Some((primary.as_deref() == Some(i.name.as_str()), v4))
            }
            _ => None,
        })
        .collect();
    ifaces.sort_by_key(|(main, ip)| (!main, !ip.is_private(), ip.octets()));
    let mut ips: Vec<Ipv4Addr> = ifaces.into_iter().map(|(_, ip)| ip).collect();
    ips.dedup();
    ips
}

fn bonjour_name() -> Option<String> {
    let out = std::process::Command::new("scutil")
        .args(["--get", "LocalHostName"])
        .output()
        .ok()?;
    let name = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (!name.is_empty()).then(|| format!("{name}.local"))
}

fn print_qr(url: &str) {
    if let Ok(code) = qrcode::QrCode::new(url.as_bytes()) {
        let img = code
            .render::<qrcode::render::unicode::Dense1x2>()
            .dark_color(qrcode::render::unicode::Dense1x2::Light)
            .light_color(qrcode::render::unicode::Dense1x2::Dark)
            .quiet_zone(true)
            .build();
        for line in img.lines() {
            println!("    {line}");
        }
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "unisono_servidor=info,unisono_server=info,str0m=warn".into()),
        )
        .with_target(false)
        .init();
    if let Err(e) = run().await {
        error!("{e:#}");
        std::process::exit(1);
    }
}

async fn run() -> anyhow::Result<()> {
    let args = parse_args();
    if let Some(path) = &args.recognize {
        return tema::recognize_file(path).await;
    }
    let _ = rustls::crypto::ring::default_provider().install_default();
    str0m::crypto::from_feature_flags().install_process_default();

    let ips = local_ips();
    let bonjour = bonjour_name();

    let mut names = vec!["localhost".to_string()];
    names.extend(bonjour.clone());
    let mut cert_ips: Vec<IpAddr> = ips.iter().map(|ip| IpAddr::V4(*ip)).collect();
    cert_ips.push(IpAddr::V4(Ipv4Addr::LOCALHOST));
    let certs = tls::load_or_create(&tls::data_dir(), &names, &cert_ips)?;

    let (rtc_tx, rtc_rx) = tokio::sync::mpsc::unbounded_channel();
    let ice: Vec<String> = STUN_SERVERS.iter().map(|s| format!("stun:{s}")).collect();
    let hub = Arc::new(state::Hub::new(rtc_tx, args.codec, ice));

    {
        let mut urls = hub.urls.lock().unwrap();
        if let Some(ip) = ips.first() {
            urls.push(UrlInfo {
                label: "Wifi".into(),
                url: format!("https://{ip}:{}", args.ports.https),
            });
        }
        if let Some(name) = &bonjour {
            urls.push(UrlInfo {
                label: "Wifi (nombre)".into(),
                url: format!("https://{name}:{}", args.ports.https),
            });
        }
        urls.push(UrlInfo {
            label: "Esta compu".into(),
            url: format!("http://localhost:{}", args.ports.http),
        });
    }

    tokio::spawn(rtc::run(
        hub.clone(),
        rtc_rx,
        ips.clone(),
        STUN_SERVERS.iter().map(|s| s.to_string()).collect(),
        args.ports.rtc,
    ));
    {
        let hub = hub.clone();
        tokio::spawn(async move {
            if let Err(e) = ingest::run(hub, args.ports.ingest).await {
                error!("no pude abrir el puerto del plugin: {e} (¿ya hay otro servidor abierto?)");
                std::process::exit(1);
            }
        });
    }

    let app = web::router(web::AppState {
        hub: hub.clone(),
        ca_pem: Arc::new(certs.ca_pem.clone()),
    });
    let http_addr = SocketAddr::from(([0, 0, 0, 0], args.ports.http));
    let https_addr = SocketAddr::from(([0, 0, 0, 0], args.ports.https));
    let tls_config = axum_server::tls_rustls::RustlsConfig::from_pem(
        certs.cert_pem.into_bytes(),
        certs.key_pem.into_bytes(),
    )
    .await?;

    let http = axum_server::bind(http_addr)
        .serve(app.clone().into_make_service_with_connect_info::<SocketAddr>());
    let https = axum_server::bind_rustls(https_addr, tls_config)
        .serve(app.into_make_service_with_connect_info::<SocketAddr>());

    if args.song {
        tokio::spawn(tema::run(hub.clone()));
    }
    if args.tunnel {
        tokio::spawn(tunnel::run(hub.clone(), args.ports.http, tunnel::fixed(&tls::data_dir())));
    }

    println!();
    println!("  Unísono · servidor listo ({} bits)", args.codec);
    println!();
    let urls = hub.urls.lock().unwrap().clone();
    for u in &urls {
        println!("  {:<15}{}", u.label, u.url);
    }
    if let Some(wifi) = urls.iter().find(|u| u.label == "Wifi") {
        println!();
        println!("  Escaneá con el celu o abrí la dirección en la otra compu:");
        print_qr(&wifi.url);
    }
    println!("  (la primera vez el navegador avisa por el certificado: Avanzado → Continuar)");
    println!();
    info!("esperando oyentes");

    // Al cerrar (Ctrl+C, cerrar la ventana de Terminal o un kill) se sale
    // prolijo: así el túnel de cloudflared se cierra con el servidor.
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate())?;
    let mut hup = signal(SignalKind::hangup())?;
    tokio::select! {
        r = http => r?,
        r = https => r?,
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
        _ = hup.recv() => {}
    }
    info!("cerrando");
    Ok(())
}
