//! Túnel de Cloudflare (opcional, `--tunel`) para escuchar desde otra casa.
//!
//! `cloudflared` publica la página en una dirección https://….trycloudflare.com
//! sin cuenta ni configuración. Por el túnel viajan la página y la
//! señalización; el audio intenta ir directo (WebRTC con STUN) y solo si eso
//! no se puede, también pasa por el túnel.

use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tracing::{info, warn};
use unisono_proto::status::UrlInfo;
use unisono_proto::HTTP_PORT;

use crate::state::Hub;

pub async fn run(hub: Arc<Hub>) {
    loop {
        let child = Command::new("cloudflared")
            .args([
                "tunnel",
                "--no-autoupdate",
                "--url",
                &format!("http://127.0.0.1:{HTTP_PORT}"),
            ])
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
            if let Some(url) = find_url(&line) {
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
}
