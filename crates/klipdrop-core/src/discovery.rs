use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::{accept_hdr_async_with_config, WebSocketStream};

use crate::protocol::{PeerOs, MAX_SIGNALING_FRAME_BYTES};
use crate::CoreError;

pub const MDNS_SERVICE_TYPE: &str = "_klipdrop._tcp.local.";
pub const LAN_SIGNAL_PATH: &str = "/lan-signal";

#[derive(Debug, Clone)]
pub struct LanDiscoveryConfig {
    pub bind_addr: SocketAddr,
    pub device_id: String,
    pub device_name: String,
    pub os: PeerOs,
    pub public_key_b64url: String,
    pub host_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredLanPeer {
    pub device_id: String,
    pub device_name: String,
    pub os: PeerOs,
    pub fp_prefix: String,
    pub addrs: Vec<IpAddr>,
    pub ws_port: u16,
    pub ws_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoveryEvent {
    PeerFound(DiscoveredLanPeer),
    PeerRemoved(String),
}

pub struct IncomingLanSignal {
    pub peer_addr: SocketAddr,
    pub ws_stream: WebSocketStream<TcpStream>,
}

pub struct LanSignalServer {
    local_addr: SocketAddr,
    accept_task: JoinHandle<()>,
}

impl LanSignalServer {
    pub async fn bind(
        addr: SocketAddr,
        incoming_tx: mpsc::Sender<IncomingLanSignal>,
    ) -> Result<Self, CoreError> {
        let listener = TcpListener::bind(addr).await?;
        let local_addr = listener.local_addr()?;

        let accept_task = tokio::spawn(async move {
            loop {
                let (stream, peer_addr) = match listener.accept().await {
                    Ok(pair) => pair,
                    Err(err) => {
                        tracing::debug!("LAN signal accept error: {err}");
                        break;
                    }
                };
                let tx = incoming_tx.clone();
                tokio::spawn(async move {
                    let ws_config = lan_ws_config();
                    let ws_result = accept_hdr_async_with_config(
                        stream,
                        |req: &Request, resp: Response| {
                            let path = req.uri().path();
                            if !path.starts_with(LAN_SIGNAL_PATH) {
                                let mut err_resp = ErrorResponse::new(Some(
                                    "Invalid LAN signaling path".to_owned(),
                                ));
                                *err_resp.status_mut() = StatusCode::NOT_FOUND;
                                return Err(err_resp);
                            }
                            Ok(resp)
                        },
                        Some(ws_config),
                    )
                    .await;

                    match ws_result {
                        Ok(ws_stream) => {
                            let _ = tx
                                .send(IncomingLanSignal {
                                    peer_addr,
                                    ws_stream,
                                })
                                .await;
                        }
                        Err(err) => {
                            tracing::debug!(
                                "LAN signal WebSocket upgrade failed from {peer_addr}: {err}"
                            );
                        }
                    }
                });
            }
        });

        Ok(Self {
            local_addr,
            accept_task,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn port(&self) -> u16 {
        self.local_addr.port()
    }

    pub fn ws_url(&self, host: &str) -> String {
        format!("ws://{host}:{}{LAN_SIGNAL_PATH}", self.local_addr.port())
    }

    pub fn shutdown(self) {
        self.accept_task.abort();
    }
}

impl Drop for LanSignalServer {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

pub fn lan_ws_config() -> WebSocketConfig {
    let mut cfg = WebSocketConfig::default();
    cfg.max_message_size = Some(MAX_SIGNALING_FRAME_BYTES);
    cfg.max_frame_size = Some(MAX_SIGNALING_FRAME_BYTES);
    cfg
}

pub fn should_dial_lan_peer(local_device_id: &str, remote_device_id: &str) -> bool {
    local_device_id < remote_device_id
}

pub struct LanDiscovery {
    mdns: ServiceDaemon,
    service_fullname: String,
    browse_task: JoinHandle<()>,
    signal_server: LanSignalServer,
}

impl LanDiscovery {
    pub async fn start(
        config: LanDiscoveryConfig,
        events_tx: mpsc::Sender<DiscoveryEvent>,
        incoming_tx: mpsc::Sender<IncomingLanSignal>,
    ) -> Result<Self, CoreError> {
        let signal_server = LanSignalServer::bind(config.bind_addr, incoming_tx).await?;
        let ws_port = signal_server.port();

        let mdns = ServiceDaemon::new()
            .map_err(|e| CoreError::Discovery(format!("failed to start mDNS daemon: {e}")))?;

        let instance_name = format!("klipdrop-{}", config.device_id);
        let host_label = normalize_mdns_host(
            config
                .host_name
                .as_deref()
                .unwrap_or(&default_host_label()),
        );
        let fp_prefix: String = config.public_key_b64url.chars().take(16).collect();
        let props = [
            ("v", "1"),
            ("id", config.device_id.as_str()),
            ("fp", fp_prefix.as_str()),
            ("name", config.device_name.as_str()),
            ("os", config.os.as_tag()),
        ];

        let service_info = ServiceInfo::new(
            MDNS_SERVICE_TYPE,
            &instance_name,
            &host_label,
            "",
            ws_port,
            &props[..],
        )
        .map_err(|e| CoreError::Discovery(format!("invalid mDNS service info: {e}")))?
        .enable_addr_auto();

        let service_fullname = service_info.get_fullname().to_owned();
        mdns.register(service_info)
            .map_err(|e| CoreError::Discovery(format!("failed to register mDNS service: {e}")))?;

        let receiver = mdns
            .browse(MDNS_SERVICE_TYPE)
            .map_err(|e| CoreError::Discovery(format!("failed to browse mDNS: {e}")))?;

        let self_device_id = config.device_id;
        let browse_task = tokio::spawn(async move {
            let mut known_by_fullname: HashMap<String, String> = HashMap::new();
            while let Ok(ev) = receiver.recv_async().await {
                match ev {
                    ServiceEvent::ServiceResolved(info) => {
                        let Some(peer) = parse_resolved_peer(&info, &self_device_id) else {
                            continue;
                        };
                        known_by_fullname
                            .insert(info.get_fullname().to_owned(), peer.device_id.clone());
                        let _ = events_tx.send(DiscoveryEvent::PeerFound(peer)).await;
                    }
                    ServiceEvent::ServiceRemoved(_ty, fullname) => {
                        if let Some(device_id) = known_by_fullname.remove(&fullname) {
                            let _ = events_tx.send(DiscoveryEvent::PeerRemoved(device_id)).await;
                        }
                    }
                    _ => {}
                }
            }
        });

        Ok(Self {
            mdns,
            service_fullname,
            browse_task,
            signal_server,
        })
    }

    pub fn signal_port(&self) -> u16 {
        self.signal_server.port()
    }

    pub fn signal_addr(&self) -> SocketAddr {
        self.signal_server.local_addr()
    }

    pub fn shutdown(self) {
        self.browse_task.abort();
        let _ = self.mdns.unregister(&self.service_fullname);
        let _ = self.mdns.shutdown();
        self.signal_server.shutdown();
    }
}

fn parse_resolved_peer(info: &ServiceInfo, self_device_id: &str) -> Option<DiscoveredLanPeer> {
    let device_id = info.get_property_val_str("id")?.to_owned();
    if device_id.is_empty() || device_id == self_device_id {
        return None;
    }

    let device_name = info
        .get_property_val_str("name")
        .unwrap_or(&device_id)
        .to_owned();
    let os = info
        .get_property_val_str("os")
        .map(PeerOs::from_tag)
        .unwrap_or(PeerOs::Web);
    let fp_prefix = info.get_property_val_str("fp").unwrap_or("").to_owned();

    let mut addrs: Vec<IpAddr> = info.get_addresses().iter().copied().collect();
    addrs.sort_by_key(|ip| address_priority(*ip));
    let primary = addrs.first().copied()?;
    let ws_port = info.get_port();
    let ws_url = match primary {
        IpAddr::V4(v4) => format!("ws://{v4}:{ws_port}{LAN_SIGNAL_PATH}"),
        IpAddr::V6(v6) => format!("ws://[{v6}]:{ws_port}{LAN_SIGNAL_PATH}"),
    };

    Some(DiscoveredLanPeer {
        device_id,
        device_name,
        os,
        fp_prefix,
        addrs,
        ws_port,
        ws_url,
    })
}

fn address_priority(ip: IpAddr) -> u8 {
    match ip {
        IpAddr::V4(v4) => {
            if is_rfc1918_v4(v4) {
                0
            } else if !v4.is_loopback() && !v4.is_link_local() {
                1
            } else {
                3
            }
        }
        IpAddr::V6(v6) => {
            let first = v6.segments()[0];
            let is_link_local = (first & 0xffc0) == 0xfe80;
            if !is_link_local && !v6.is_loopback() {
                2
            } else {
                4
            }
        }
    }
}

fn is_rfc1918_v4(v4: std::net::Ipv4Addr) -> bool {
    let octets = v4.octets();
    octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
}

fn default_host_label() -> String {
    #[cfg(unix)]
    if let Ok(raw) = std::fs::read_to_string("/etc/hostname") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    std::env::var("HOSTNAME").unwrap_or_else(|_| "klipdrop".to_owned())
}

fn normalize_mdns_host(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .trim_end_matches(".local.")
        .trim_end_matches(".local")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let label = if clean.is_empty() { "klipdrop" } else { &clean };
    format!("{label}.local.")
}
