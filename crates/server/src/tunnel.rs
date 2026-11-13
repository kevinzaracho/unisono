//! Túnel de Cloudflare (opcional, `--tunel`) para escuchar desde otra casa.
//!
//! Por el túnel viajan la página y la señalización; el audio intenta ir
//! directo (WebRTC con STUN) y solo si eso no se puede, también pasa por el
//! túnel. Hay dos modos:
//!
//! - **Dirección fija**: si existe `~/Library/Application Support/Unisono/tunel`
//!   con una línea `<nombre del túnel> <dominio>` (por ejemplo
//!   `unisono unisono.ejemplo.com`), se abre ese túnel con nombre. Hay que
//!   haberlo creado antes con `cloudflared tunnel create` y `route dns`.
//! - **Dirección al azar**: sin ese archivo, `cloudflared` publica la página en
//!   una dirección https://….trycloudflare.com, sin cuenta ni configuración.

use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tracing::{info, warn};
use unisono_proto::status::UrlInfo;

use crate::state::Hub;

/// Túnel con nombre configurado en `dir/tunel`: (nombre, dominio).
pub fn fixed(dir: &std::path::Path) -> Option<(String, String)> {
    parse_fixed(&std::fs::read_to_string(dir.join("tunel")).ok()?)
}

fn parse_fixed(text: &str) -> Option<(String, String)> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with('#'))?;
    let mut parts = line.split_whitespace();
    let name = parts.next()?;
    let host = parts.next()?.trim_start_matches("https://").trim_end_matches('/');
    (!host.is_empty()).then(|| (name.to_string(), host.to_string()))
}

pub async fn run(hub: Arc<Hub>, http_port: u16, fixed: Option<(String, String)>) {
    let origin = format!("http://127.0.0.1:{http_port}");
    loop {
        let mut cmd = Command::new("cloudflared");
        cmd.args(["tunnel", "--no-autoupdate"]);
        match &fixed {
            Some((name, _)) => cmd.args(["run", "--url", &origin, name]),
            None => cmd.args(["--url", &origin]),
        };
        let child = cmd
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                warn!("no pude abrir cloudflared ({e}). Instalalo con: brew install cloudflared");
                return;
            }
        };
        let stderr = child.stderr.take().unwrap();
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            // Con nombre, la dirección ya se sabe: se publica cuando
            // cloudflared avisa que conectó con Cloudflare.
            let url = match &fixed {
                Some((_, host)) => line
                    .contains("Registered tunnel connection")
                    .then(|| format!("https://{host}"))
                    .filter(|u| !hub.urls.lock().unwrap().iter().any(|x| &x.url == u)),
                None => find_url(&line),
            };
            if line.contains(" ERR ") {
                warn!("cloudflared: {}", line.trim());
            }
            if let Some(url) = url {
                info!("por internet: {url}");
                println!("\n  Por internet:  {url}\n");
                let mut urls = hub.urls.lock().unwrap();
                urls.retain(|u| u.label != "Internet");
                urls.push(UrlInfo {
                    label: "Internet".into(),
                    url,
                });
            }
        }
        let _ = child.wait().await;
        hub.urls.lock().unwrap().retain(|u| u.label != "Internet");
        warn!("el túnel se cerró; lo vuelvo a abrir en 5 s");
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    }
}

fn find_url(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let rest = &line[start..];
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '|')
        .unwrap_or(rest.len());
    let url = &rest[..end];
    url.ends_with(".trycloudflare.com").then(|| url.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn finds_quick_tunnel_url() {
        let line = "2026-11-03T18:00:00Z INF |  https://brave-lion-sings.trycloudflare.com                    |";
        assert_eq!(
            super::find_url(line).as_deref(),
            Some("https://brave-lion-sings.trycloudflare.com")
        );
        assert_eq!(super::find_url("INF Requesting new quick Tunnel on trycloudflare.com..."), None);
    }

    #[test]
    fn parses_fixed_tunnel_file() {
        assert_eq!(
            super::parse_fixed("# túnel fijo\n\nunisono https://unisono.ejemplo.com/\n"),
            Some(("unisono".into(), "unisono.ejemplo.com".into()))
        );
        assert_eq!(super::parse_fixed("unisono\n"), None);
        assert_eq!(super::parse_fixed(""), None);
    }
}
