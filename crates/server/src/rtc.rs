//! WebRTC: un DataChannel no confiable y sin orden por oyente, sobre UDP.
//!
//! Es el camino "P2P": el navegador habla directo con esta compu (en la red
//! local o, por internet, atravesando los routers con STUN). Va sin
//! retransmisiones automáticas; si se pierde un paquete, el navegador lo
//! pide con un NACK mientras todavía esté a tiempo de sonar.
//!
//! str0m no hace IO: este módulo tiene los sockets (uno por interfaz de red,
//! todos en el mismo puerto) y mueve los datagramas entre ellos y cada `Rtc`.

use std::collections::{HashMap, VecDeque};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use str0m::change::SdpOffer;
use str0m::channel::ChannelId;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::{broadcast, mpsc, oneshot};
use tracing::{debug, info, warn};
use unisono_proto::clock::{now_ns, now_us};
use unisono_proto::wire::{pong, read_nack, read_ping, FLAG_RETX};
use unisono_proto::RTC_PORT;

use crate::state::{AudioPacket, Hub};
use crate::stun;

pub enum RtcCmd {
    Offer {
        id: u64,
        sdp: String,
        reply: oneshot::Sender<Result<String, String>>,
        events: mpsc::UnboundedSender<RtcEvent>,
    },
    Candidate {
        id: u64,
        candidate: String,
    },
    Close {
        id: u64,
    },
}

pub enum RtcEvent {
    /// Candidato local nuevo (descubierto por STUN después de la respuesta).
    LocalCandidate(String),
    Connected,
    Closed,
}

struct Datagram {
    data: Vec<u8>,
    source: SocketAddr,
    destination: SocketAddr,
    at: Instant,
}

struct Peer {
    id: u64,
    rtc: Rtc,
    audio: Option<ChannelId>,
    events: mpsc::UnboundedSender<RtcEvent>,
    connected: bool,
    disconnected_since: Option<Instant>,
    created: Instant,
    timeout: Instant,
    dropped: u64,
}

struct Engine {
    sockets: Vec<(SocketAddr, Arc<UdpSocket>)>,
    /// Dirección local → dirección pública que vio el servidor STUN.
    srflx: HashMap<SocketAddr, SocketAddr>,
    stun_pending: HashMap<[u8; 12], SocketAddr>,
    stun_servers: Vec<String>,
    peers: Vec<Peer>,
    history: VecDeque<Arc<AudioPacket>>,
    rng: u64,
}

const HISTORY: usize = 2048;
/// Si el DataChannel acumula más que esto sin enviar, la red no da abasto y
/// conviene descartar (el audio viejo ya no sirve).
const MAX_BUFFERED: usize = 192 * 1024;

pub async fn run(
    hub: Arc<Hub>,
    mut commands: mpsc::UnboundedReceiver<RtcCmd>,
    ips: Vec<Ipv4Addr>,
    stun_servers: Vec<String>,
) {
    let (dg_tx, mut dg_rx) = mpsc::channel::<Datagram>(8192);
    let mut sockets = Vec::new();
    for ip in ips {
        let sock = match UdpSocket::bind((ip, RTC_PORT)).await {
            Ok(s) => s,
            Err(_) => match UdpSocket::bind((ip, 0)).await {
                Ok(s) => s,
                Err(e) => {
                    warn!("no pude abrir UDP en {ip}: {e}");
                    continue;
                }
            },
        };
        let local = sock.local_addr().unwrap();
        let sock = Arc::new(sock);
        let reader = sock.clone();
        let tx = dg_tx.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 2048];
            loop {
                match reader.recv_from(&mut buf).await {
                    Ok((n, source)) => {
                        let d = Datagram {
                            data: buf[..n].to_vec(),
                            source,
                            destination: local,
                            at: Instant::now(),
                        };
                        if tx.send(d).await.is_err() {
                            return;
                        }
                    }
                    Err(e) => {
                        // En macOS llega ECONNRESET/EHOSTUNREACH por ICMP: se ignora.
                        debug!("udp {local}: {e}");
                    }
                }
            }
        });
        info!("WebRTC escuchando en udp://{local}");
        sockets.push((local, sock));
    }

    let mut engine = Engine {
        sockets,
        srflx: HashMap::new(),
        stun_pending: HashMap::new(),
        stun_servers,
        peers: Vec::new(),
        history: VecDeque::with_capacity(HISTORY),
        rng: now_ns() | 1,
    };
    let mut audio = hub.audio.subscribe();
    let mut stun_tick = tokio::time::interval(Duration::from_secs(45));

    loop {
        let now = Instant::now();
        let deadline = engine
            .peers
            .iter()
            .map(|p| p.timeout)
            .min()
            .unwrap_or(now + Duration::from_millis(100))
            .clamp(now, now + Duration::from_millis(100));
        tokio::select! {
            cmd = commands.recv() => match cmd {
                Some(cmd) => engine.command(cmd),
                None => return,
            },
            pkt = audio.recv() => match pkt {
                Ok(p) => engine.audio(p),
                Err(broadcast::error::RecvError::Lagged(n)) => warn!("WebRTC atrasado: salteé {n} paquetes"),
                Err(broadcast::error::RecvError::Closed) => return,
            },
            Some(d) = dg_rx.recv() => engine.datagram(d),
            _ = stun_tick.tick() => engine.stun_probe().await,
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {}
        }
        engine.drive_all();
    }
}

impl Engine {
    fn rand_tx(&mut self) -> [u8; 12] {
        let mut out = [0u8; 12];
        for chunk in out.chunks_mut(4) {
            self.rng ^= self.rng << 13;
            self.rng ^= self.rng >> 7;
            self.rng ^= self.rng << 17;
            chunk.copy_from_slice(&(self.rng as u32).to_le_bytes());
        }
        out
    }

    async fn stun_probe(&mut self) {
        let mut targets = Vec::new();
        for server in &self.stun_servers {
            if let Ok(addrs) = tokio::net::lookup_host(server.as_str()).await {
                targets.extend(addrs.filter(|a| a.is_ipv4()).take(1));
            }
        }
        self.stun_pending.clear();
        for i in 0..self.sockets.len() {
            for target in &targets {
                let tx = self.rand_tx();
                let (local, sock) = &self.sockets[i];
                let _ = sock.try_send_to(&stun::binding_request(tx), *target);
                self.stun_pending.insert(tx, *local);
            }
        }
    }

    fn local_candidates(&self) -> Vec<Candidate> {
        let mut out = Vec::new();
        for (local, _) in &self.sockets {
            if let Ok(c) = Candidate::host(*local, "udp") {
                out.push(c);
            }
        }
        for (base, mapped) in &self.srflx {
            if let Ok(c) = Candidate::server_reflexive(*mapped, *base, "udp") {
                out.push(c);
            }
        }
        out
    }

    fn command(&mut self, cmd: RtcCmd) {
        match cmd {
            RtcCmd::Offer {
                id,
                sdp,
                reply,
                events,
            } => {
                let result = (|| -> Result<(Rtc, String), String> {
                    let offer = SdpOffer::from_sdp_string(&sdp).map_err(|e| e.to_string())?;
                    let mut rtc = Rtc::builder().build(Instant::now());
                    for c in self.local_candidates() {
                        rtc.add_local_candidate(c);
                    }
                    let answer = rtc
                        .sdp_api()
                        .accept_offer(offer)
                        .map_err(|e| e.to_string())?;
                    Ok((rtc, answer.to_sdp_string()))
                })();
                match result {
                    Ok((rtc, answer)) => {
                        self.peers.retain(|p| p.id != id);
                        let now = Instant::now();
                        self.peers.push(Peer {
                            id,
                            rtc,
                            audio: None,
                            events,
                            connected: false,
                            disconnected_since: None,
                            created: now,
                            timeout: now,
                            dropped: 0,
                        });
                        let _ = reply.send(Ok(answer));
                    }
                    Err(e) => {
                        warn!("oferta WebRTC inválida: {e}");
                        let _ = reply.send(Err(e));
                    }
                }
            }
            RtcCmd::Candidate { id, candidate } => {
                let Some(peer) = self.peers.iter_mut().find(|p| p.id == id) else { return };
                let line = candidate.trim().trim_start_matches("a=");
                // Los candidatos mDNS (xxxx.local) no se pueden usar acá; no
                // hacen falta: la conexión se arma con el candidato que
                // aparece cuando el navegador nos contacta.
                if let Ok(c) = Candidate::from_sdp_string(line) {
                    peer.rtc.add_remote_candidate(c);
                }
            }
            RtcCmd::Close { id } => {
                if let Some(i) = self.peers.iter().position(|p| p.id == id) {
                    let mut peer = self.peers.remove(i);
                    peer.rtc.disconnect();
                }
            }
        }
    }

    fn audio(&mut self, pkt: Arc<AudioPacket>) {
        if self.history.len() >= HISTORY {
            self.history.pop_front();
        }
        self.history.push_back(pkt.clone());
        for peer in &mut self.peers {
            let Some(cid) = peer.audio else { continue };
            let Some(mut ch) = peer.rtc.channel(cid) else { continue };
            if ch.buffered_amount() > MAX_BUFFERED {
                peer.dropped += 1;
                continue;
            }
            if !matches!(ch.write(true, &pkt.bytes), Ok(true)) {
                peer.dropped += 1;
            }
        }
    }

    fn datagram(&mut self, d: Datagram) {
        // Respuestas a nuestras consultas STUN (las demás son de ICE y van a str0m).
        if let Some((tx, mapped)) = stun::parse_binding_response(&d.data) {
            if let Some(base) = self.stun_pending.remove(&tx) {
                self.add_srflx(base, mapped);
                return;
            }
        }
        let Ok(contents) = d.data.as_slice().try_into() else { return };
        let input = Input::Receive(
            d.at,
            Receive {
                proto: Protocol::Udp,
                source: d.source,
                destination: d.destination,
                contents,
            },
        );
        if let Some(peer) = self.peers.iter_mut().find(|p| p.rtc.accepts(&input)) {
            if let Err(e) = peer.rtc.handle_input(input) {
                warn!("oyente {}: WebRTC se cortó: {e}", peer.id);
                peer.rtc.disconnect();
            }
        } else {
            debug!("datagrama de {} sin dueño ({} bytes, primer byte {})", d.source, d.data.len(), d.data[0]);
        }
    }

    fn add_srflx(&mut self, base: SocketAddr, mapped: SocketAddr) {
        if mapped == base || self.srflx.get(&base) == Some(&mapped) {
            return;
        }
        info!("dirección pública (STUN): {mapped}");
        self.srflx.insert(base, mapped);
        for peer in &mut self.peers {
            if let Ok(c) = Candidate::server_reflexive(mapped, base, "udp") {
                if let Some(c) = peer.rtc.add_local_candidate(c) {
                    let _ = peer.events.send(RtcEvent::LocalCandidate(c.to_sdp_string()));
                }
            }
        }
    }

    fn drive_all(&mut self) {
        let now = Instant::now();
        for i in 0..self.peers.len() {
            let peer = &mut self.peers[i];
            if peer.rtc.is_alive() {
                if let Err(e) = peer.rtc.handle_input(Input::Timeout(now)) {
                    warn!("oyente {}: {e}", peer.id);
                    peer.rtc.disconnect();
                }
            }
            drive(peer, &self.sockets, &self.history);
        }
        self.peers.retain(|p| {
            let stale = p
                .disconnected_since
                .is_some_and(|t| now.duration_since(t) > Duration::from_secs(15))
                || (!p.connected && now.duration_since(p.created) > Duration::from_secs(30));
            let keep = p.rtc.is_alive() && !stale;
            if !keep {
                info!("oyente {}: WebRTC cerrado ({} paquetes descartados)", p.id, p.dropped);
                let _ = p.events.send(RtcEvent::Closed);
            }
            keep
        });
    }
}

fn drive(peer: &mut Peer, sockets: &[(SocketAddr, Arc<UdpSocket>)], history: &VecDeque<Arc<AudioPacket>>) {
    loop {
        if !peer.rtc.is_alive() {
            return;
        }
        match peer.rtc.poll_output() {
            Ok(Output::Transmit(t)) => {
                let sock = sockets
                    .iter()
                    .find(|(local, _)| *local == t.source)
                    .or(sockets.first());
                if let Some((_, sock)) = sock {
                    if let Err(e) = sock.try_send_to(&t.contents, t.destination) {
                        debug!("no pude mandar a {}: {e}", t.destination);
                    }
                }
            }
            Ok(Output::Timeout(t)) => {
                peer.timeout = t;
                return;
            }
            Ok(Output::Event(e)) => event(peer, e, history),
            Err(e) => {
                warn!("oyente {}: {e}", peer.id);
                peer.rtc.disconnect();
                return;
            }
        }
    }
}

fn event(peer: &mut Peer, e: Event, history: &VecDeque<Arc<AudioPacket>>) {
    match e {
        Event::IceConnectionStateChange(state) => match state {
            IceConnectionState::Connected | IceConnectionState::Completed => {
                peer.disconnected_since = None;
            }
            IceConnectionState::Disconnected => {
                peer.disconnected_since.get_or_insert(Instant::now());
            }
            _ => {}
        },
        Event::ChannelOpen(cid, label) => {
            if label == "audio" {
                peer.audio = Some(cid);
                if !peer.connected {
                    peer.connected = true;
                    info!("oyente {}: conectado por WebRTC", peer.id);
                    let _ = peer.events.send(RtcEvent::Connected);
                }
            }
        }
        Event::ChannelClose(cid) => {
            if peer.audio == Some(cid) {
                peer.audio = None;
            }
        }
        Event::ChannelData(data) => {
            let Some(cid) = peer.audio else { return };
            if let Some(t0) = read_ping(&data.data) {
                let reply = pong(t0, now_us());
                if let Some(mut ch) = peer.rtc.channel(cid) {
                    let _ = ch.write(true, &reply);
                }
            } else if let Some((epoch, seqs)) = read_nack(&data.data) {
                for seq in seqs {
                    let Some(pkt) = history.iter().rev().find(|p| p.epoch == epoch && p.seq == seq) else {
                        continue;
                    };
                    let mut bytes = pkt.bytes.clone();
                    bytes[38] |= FLAG_RETX;
                    if let Some(mut ch) = peer.rtc.channel(cid) {
                        let _ = ch.write(true, &bytes);
                    }
                }
            }
        }
        _ => {}
    }
}
