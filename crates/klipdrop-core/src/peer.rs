use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use rtc::ice::mdns::MulticastDnsMode;
use rtc::peer_connection::configuration::setting_engine::SctpMaxMessageSize;
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, oneshot, Mutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
    RTCIceCandidateInit, RTCIceCandidateType, RTCIceServer, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState, RTCSessionDescription, RTCStatsReportEntry, SettingEngineBuilder,
    StatsSelector,
};
use rtc::statistics::stats::ice_candidate_pair::RTCStatsIceCandidatePairState;

use crate::discovery::{lan_ws_config, IncomingLanSignal};
use crate::identity::{generate_nonce, verify_hello, HelloAuth, LocalIdentity, TrustedDeviceStore};
use crate::protocol::{
    decode_control_message, decode_data_frame, encode_control_message, unix_timestamp_ms,
    utc_date_string, ClipboardKind, ConnectionPath, ControlMessage, DuplicatePolicy,
    FileAcceptAction, FileAckStatus, IceCandidatePayload, IceServerEntry, PeerMetadata,
    SdpAnswerPayload, SdpOfferPayload, SignalingBody, SignalingMessage, TurnCredentialsResponse,
    LARGE_FILE_DIRECT_THRESHOLD_BYTES, MAX_SIGNALING_FRAME_BYTES, RELAY_DAILY_LIMIT_MB,
};
use crate::transfer::{
    send_file_with_handshake, sha256_bytes_hex, stream_inline_image_frames, CancelFlag,
    DataChannelSink, FileAcceptInfo, FileAckInfo, FileOfferInfo, IncomingTransferManager,
    OutgoingTransferWaiters,
};
use crate::{CoreError, CoreEvent};

pub const GUEST_MAX_FILES_PER_BATCH: u32 = 50;
pub const GUEST_MAX_TOTAL_BYTES: u64 = 536_870_912; // 512 MiB
const DEFAULT_STUN_URL: &str = "stun:stun.cloudflare.com:3478";
const STATE_FILE: &str = "state.json";

#[derive(Debug, Clone)]
pub enum SignalingMode {
    Cloudflare {
        ws_base: String,
        http_base: String,
        room_code: String,
        guest_mode: bool,
    },
    LocalLanDial {
        remote_ws_url: String,
        room_code: String,
    },
    LocalLanAccept {
        room_code: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RelayStateFile {
    #[serde(default)]
    relay_bytes_by_date: HashMap<String, u64>,
    #[serde(default)]
    direct_only_large_files: bool,
}

#[derive(Debug, Clone)]
pub struct RelayBudgetStore {
    path: Option<PathBuf>,
    state: RelayStateFile,
}

impl RelayBudgetStore {
    pub fn load(data_dir: &Path) -> Result<Self, CoreError> {
        std::fs::create_dir_all(data_dir)?;
        let path = data_dir.join(STATE_FILE);
        let state = if path.exists() {
            let raw = std::fs::read_to_string(&path)?;
            if raw.trim().is_empty() {
                RelayStateFile::default()
            } else {
                serde_json::from_str(&raw).map_err(|e| {
                    CoreError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, e))
                })?
            }
        } else {
            RelayStateFile::default()
        };
        Ok(Self {
            path: Some(path),
            state,
        })
    }

    pub fn in_memory() -> Self {
        Self {
            path: None,
            state: RelayStateFile::default(),
        }
    }

    fn today_key() -> String {
        format!("relay_bytes_{}", utc_date_string())
    }

    pub fn used_bytes_today(&self) -> u64 {
        self.state
            .relay_bytes_by_date
            .get(&Self::today_key())
            .copied()
            .unwrap_or(0)
    }

    pub fn add_bytes_today(&mut self, delta_bytes: u64) -> Result<u64, CoreError> {
        if delta_bytes == 0 {
            return Ok(self.used_bytes_today());
        }
        let key = Self::today_key();
        let entry = self.state.relay_bytes_by_date.entry(key).or_insert(0);
        *entry = entry.saturating_add(delta_bytes);
        let total = *entry;
        self.persist()?;
        Ok(total)
    }

    pub fn remaining_mb(&self, cap_mb: u64) -> u64 {
        let used_mb = self.used_bytes_today() / (1024 * 1024);
        cap_mb.saturating_sub(used_mb)
    }

    pub fn is_cap_reached(&self, cap_mb: u64) -> bool {
        self.used_bytes_today() >= cap_mb.saturating_mul(1024 * 1024)
    }

    pub fn direct_only_large_files(&self) -> bool {
        self.state.direct_only_large_files
    }

    pub fn set_direct_only_large_files(&mut self, enabled: bool) -> Result<(), CoreError> {
        self.state.direct_only_large_files = enabled;
        self.persist()
    }

    pub fn can_send_file_over_relay(
        &self,
        file_size: u64,
        cap_mb: u64,
    ) -> Result<(), CoreError> {
        if self.is_cap_reached(cap_mb) {
            return Err(CoreError::RelayCapExceeded);
        }
        if self.state.direct_only_large_files && file_size > LARGE_FILE_DIRECT_THRESHOLD_BYTES {
            return Err(CoreError::RelayCapExceeded);
        }
        Ok(())
    }

    fn persist(&self) -> Result<(), CoreError> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let parent = path.parent().unwrap_or_else(|| Path::new("."));
        let tmp = parent.join(format!("{STATE_FILE}.{}.tmp", uuid::Uuid::new_v4()));
        let json = serde_json::to_vec_pretty(&self.state)
            .map_err(|e| CoreError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, e)))?;
        std::fs::write(&tmp, json)?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    }
}

pub fn is_rfc1918_or_local_ip(address: &str) -> bool {
    let trimmed = address.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.ends_with(".local") || trimmed == "127.0.0.1" || trimmed == "::1" {
        return true;
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                let o = v4.octets();
                v4.is_loopback()
                    || v4.is_link_local()
                    || o[0] == 10
                    || (o[0] == 172 && (16..=31).contains(&o[1]))
                    || (o[0] == 192 && o[1] == 168)
            }
            IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                v6.is_loopback()
                    || (seg0 & 0xfe00) == 0xfc00 // fc00::/7 unique local
                    || (seg0 & 0xffc0) == 0xfe80 // fe80::/10 link-local
            }
        };
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("fc") || lower.starts_with("fd") || lower.starts_with("fe80")
}

pub fn classify_candidate_path(
    is_local_lan_mode: bool,
    local_type: Option<RTCIceCandidateType>,
    remote_type: Option<RTCIceCandidateType>,
    local_addr: Option<&str>,
    remote_addr: Option<&str>,
) -> ConnectionPath {
    if is_local_lan_mode {
        return ConnectionPath::Lan;
    }
    if local_type == Some(RTCIceCandidateType::Relay)
        || remote_type == Some(RTCIceCandidateType::Relay)
    {
        return ConnectionPath::Relay;
    }
    if (local_type == Some(RTCIceCandidateType::Host)
        && remote_type == Some(RTCIceCandidateType::Host))
        || (local_addr.is_some_and(is_rfc1918_or_local_ip)
            && remote_addr.is_some_and(is_rfc1918_or_local_ip))
    {
        return ConnectionPath::Lan;
    }
    ConnectionPath::P2p
}

pub fn extract_dtls_fingerprint(sdp: Option<&str>) -> String {
    let Some(sdp) = sdp else {
        return "none".to_owned();
    };
    for line in sdp.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("a=fingerprint:") {
            let mut parts = rest.split_whitespace();
            let _alg = parts.next();
            if let Some(fp) = parts.next() {
                if !fp.is_empty() {
                    return fp.to_ascii_uppercase();
                }
            }
        }
    }
    "none".to_owned()
}

pub fn strip_turn_servers(servers: Vec<IceServerEntry>) -> Vec<IceServerEntry> {
    let mut out = Vec::new();
    for entry in servers {
        let filtered: Vec<String> = entry
            .urls
            .as_vec()
            .into_iter()
            .filter(|u| {
                let lower = u.to_ascii_lowercase();
                !lower.starts_with("turn:") && !lower.starts_with("turns:")
            })
            .collect();
        if !filtered.is_empty() {
            out.push(IceServerEntry {
                urls: crate::protocol::IceServerUrls::Multiple(filtered),
                username: None,
                credential: None,
            });
        }
    }
    out
}

fn to_rtc_ice_servers(entries: &[IceServerEntry]) -> Vec<RTCIceServer> {
    entries
        .iter()
        .map(|entry| RTCIceServer {
            urls: entry.urls.as_vec(),
            username: entry.username.clone().unwrap_or_default(),
            credential: entry.credential.clone().unwrap_or_default(),
        })
        .collect()
}

pub async fn fetch_ice_servers(
    http_base: &str,
    room_code: &str,
    relay_budget: &RelayBudgetStore,
) -> (Vec<RTCIceServer>, u64) {
    let fallback = vec![RTCIceServer {
        urls: vec![DEFAULT_STUN_URL.to_owned()],
        ..Default::default()
    }];

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(c) => c,
        Err(_) => return (fallback, RELAY_DAILY_LIMIT_MB),
    };

    let url = format!("{}/api/turn-credentials", http_base.trim_end_matches('/'));
    let resp = match client
        .post(&url)
        .json(&serde_json::json!({ "room": room_code }))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        _ => return (fallback, RELAY_DAILY_LIMIT_MB),
    };

    let Ok(parsed) = resp.json::<TurnCredentialsResponse>().await else {
        return (fallback, RELAY_DAILY_LIMIT_MB);
    };

    let cap_mb = if parsed.relay_cap_mb > 0 {
        parsed.relay_cap_mb
    } else {
        RELAY_DAILY_LIMIT_MB
    };

    let mut servers = if parsed.ice_servers.is_empty() {
        vec![IceServerEntry {
            urls: crate::protocol::IceServerUrls::Multiple(vec![DEFAULT_STUN_URL.to_owned()]),
            username: None,
            credential: None,
        }]
    } else {
        parsed.ice_servers
    };

    if relay_budget.is_cap_reached(cap_mb) || relay_budget.direct_only_large_files() {
        servers = strip_turn_servers(servers);
    }

    (to_rtc_ice_servers(&servers), cap_mb)
}

struct WebRtcDataChannelSink {
    dc: Arc<dyn DataChannel>,
}

#[async_trait]
impl DataChannelSink for WebRtcDataChannelSink {
    async fn send_bytes(&self, data: Bytes) -> Result<(), CoreError> {
        let buf = BytesMut::from(data.as_ref());
        self.dc
            .send(buf)
            .await
            .map_err(|e| CoreError::WebRtc(e.to_string()))
    }

    async fn outstanding_bytes(&self) -> Result<usize, CoreError> {
        self.dc
            .outstanding_bytes()
            .await
            .map_err(|e| CoreError::WebRtc(e.to_string()))
    }
}

#[derive(Debug, Clone)]
pub struct PeerRuntimeOptions {
    pub udp_addrs: Vec<String>,
    pub allow_http_lan_fallback: bool,
    pub require_approval_for_untrusted: bool,
}

impl Default for PeerRuntimeOptions {
    fn default() -> Self {
        Self {
            udp_addrs: vec!["0.0.0.0:0".to_owned()],
            allow_http_lan_fallback: false,
            require_approval_for_untrusted: true,
        }
    }
}

struct PeerSession {
    meta: PeerMetadata,
    pc: Arc<dyn PeerConnection>,
    control_channel: Option<Arc<dyn DataChannel>>,
    data_channel: Option<Arc<dyn DataChannel>>,
    path: ConnectionPath,
    trusted: bool,
    verified: bool,
    auth_kind: Option<HelloAuth>,
    connected_emitted: bool,
    is_guest_peer: bool,
    is_local_lan: bool,
    pending_ice: Vec<RTCIceCandidateInit>,
    last_pair_bytes: u64,
    guest_batches: HashMap<String, (u32, u64)>,
}

enum InternalEvent {
    SignalOut(SignalingMessage),
    ChannelOpened {
        peer_id: String,
        label: String,
        dc: Arc<dyn DataChannel>,
    },
    ControlFrame {
        peer_id: String,
        text: String,
    },
    DataFrame {
        peer_id: String,
        bytes: Bytes,
    },
    ConnectionState {
        peer_id: String,
        state: RTCPeerConnectionState,
    },
    ChannelClosed {
        peer_id: String,
        label: String,
    },
}

struct PeerHandler {
    peer_id: String,
    room_code: String,
    local_device_id: String,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
}

#[async_trait]
impl PeerConnectionEventHandler for PeerHandler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        if let Ok(init) = event.candidate.to_json() {
            let msg = SignalingMessage::new(
                self.room_code.clone(),
                self.local_device_id.clone(),
                Some(self.peer_id.clone()),
                SignalingBody::IceCandidate(IceCandidatePayload {
                    candidate: init.candidate,
                    sdp_mid: init.sdp_mid,
                    sdp_m_line_index: init.sdp_mline_index.map(u32::from),
                    username_fragment: init.username_fragment,
                }),
            );
            let _ = self.internal_tx.send(InternalEvent::SignalOut(msg));
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let _ = self.internal_tx.send(InternalEvent::ConnectionState {
            peer_id: self.peer_id.clone(),
            state,
        });
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        spawn_datachannel_loop(self.peer_id.clone(), dc, self.internal_tx.clone());
    }
}

fn spawn_datachannel_loop(
    peer_id: String,
    dc: Arc<dyn DataChannel>,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
) {
    tokio::spawn(async move {
        let label = match dc.label().await {
            Ok(l) => l,
            Err(_) => return,
        };
        while let Some(ev) = dc.poll().await {
            match ev {
                DataChannelEvent::OnOpen => {
                    let _ = internal_tx.send(InternalEvent::ChannelOpened {
                        peer_id: peer_id.clone(),
                        label: label.clone(),
                        dc: dc.clone(),
                    });
                }
                DataChannelEvent::OnMessage(msg) => {
                    if msg.is_string {
                        if let Ok(text) = String::from_utf8(msg.data.to_vec()) {
                            let _ = internal_tx.send(InternalEvent::ControlFrame {
                                peer_id: peer_id.clone(),
                                text,
                            });
                        }
                    } else {
                        let _ = internal_tx.send(InternalEvent::DataFrame {
                            peer_id: peer_id.clone(),
                            bytes: msg.data.freeze(),
                        });
                    }
                }
                DataChannelEvent::OnClose => {
                    let _ = internal_tx.send(InternalEvent::ChannelClosed {
                        peer_id: peer_id.clone(),
                        label: label.clone(),
                    });
                    break;
                }
                _ => {}
            }
        }
    });
}

struct OutgoingWaiterEntry {
    accept_tx: Option<oneshot::Sender<FileAcceptInfo>>,
    ack_tx: Option<oneshot::Sender<FileAckInfo>>,
    cancel: CancelFlag,
}

struct PeerManagerInner {
    identity: LocalIdentity,
    trusted_store: TrustedDeviceStore,
    relay_budget: RelayBudgetStore,
    incoming: IncomingTransferManager,
    events_tx: broadcast::Sender<CoreEvent>,
    options: PeerRuntimeOptions,
    sessions: HashMap<String, PeerSession>,
    outgoing_waiters: HashMap<u32, OutgoingWaiterEntry>,
    room_code: String,
    local_guest_mode: bool,
    host_guest_drop_enabled: bool,
    ice_servers: Vec<RTCIceServer>,
    relay_cap_mb: u64,
    is_local_lan: bool,
    signal_out_tx: Option<mpsc::UnboundedSender<String>>,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
}

pub struct PeerManager {
    inner: Arc<Mutex<PeerManagerInner>>,
    next_transfer_id: Arc<AtomicU32>,
    ws_task: Option<JoinHandle<()>>,
    stats_task: Option<JoinHandle<()>>,
    internal_task: Option<JoinHandle<()>>,
}

impl PeerManager {
    pub fn new(
        identity: LocalIdentity,
        trusted_store: TrustedDeviceStore,
        relay_budget: RelayBudgetStore,
        download_dir: PathBuf,
        default_policy: DuplicatePolicy,
        events_tx: broadcast::Sender<CoreEvent>,
        options: PeerRuntimeOptions,
    ) -> Self {
        let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();
        let incoming = IncomingTransferManager::new(
            download_dir,
            default_policy,
            Some(events_tx.clone()),
        );
        let inner = Arc::new(Mutex::new(PeerManagerInner {
            identity,
            trusted_store,
            relay_budget,
            incoming,
            events_tx,
            options,
            sessions: HashMap::new(),
            outgoing_waiters: HashMap::new(),
            room_code: String::new(),
            local_guest_mode: false,
            host_guest_drop_enabled: false,
            ice_servers: Vec::new(),
            relay_cap_mb: RELAY_DAILY_LIMIT_MB,
            is_local_lan: false,
            signal_out_tx: None,
            internal_tx: internal_tx.clone(),
        }));

        let loop_inner = inner.clone();
        let internal_task = tokio::spawn(async move {
            while let Some(ev) = internal_rx.recv().await {
                if let Err(err) = handle_internal_event(&loop_inner, ev).await {
                    tracing::warn!("peer internal event error: {err}");
                }
            }
        });

        let stats_inner = inner.clone();
        let stats_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(1));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                poll_all_stats(&stats_inner).await;
            }
        });

        Self {
            inner,
            next_transfer_id: Arc::new(AtomicU32::new(1)),
            ws_task: None,
            stats_task: Some(stats_task),
            internal_task: Some(internal_task),
        }
    }

    pub async fn connect_cloudflare(
        &mut self,
        ws_base: String,
        http_base: String,
        room_code: String,
        guest_mode: bool,
    ) -> Result<(), CoreError> {
        self.leave_room().await;

        let (ice_servers, cap_mb, local_meta) = {
            let guard = self.inner.lock().await;
            let (servers, cap) = fetch_ice_servers(&http_base, &room_code, &guard.relay_budget).await;
            let meta = local_peer_metadata(&guard.identity, guest_mode);
            (servers, cap, meta)
        };

        let (out_tx, out_rx) = mpsc::unbounded_channel::<String>();
        let events_tx;
        let internal_tx;
        {
            let mut guard = self.inner.lock().await;
            guard.room_code = room_code.clone();
            guard.local_guest_mode = guest_mode;
            guard.ice_servers = ice_servers;
            guard.relay_cap_mb = cap_mb;
            guard.is_local_lan = false;
            guard.signal_out_tx = Some(out_tx.clone());
            events_tx = guard.events_tx.clone();
            internal_tx = guard.internal_tx.clone();
        }

        let _ = events_tx.send(CoreEvent::RoomReady {
            room_code: room_code.clone(),
        });

        let inner_clone = self.inner.clone();
        let ws_url = format!(
            "{}/ws?room={}&peerId={}",
            ws_base.trim_end_matches('/'),
            room_code,
            local_meta.peer_id
        );
        let task = tokio::spawn(async move {
            run_cloudflare_ws_loop(
                ws_url,
                room_code,
                local_meta,
                inner_clone,
                out_rx,
                internal_tx,
            )
            .await;
        });
        self.ws_task = Some(task);
        Ok(())
    }

    pub async fn connect_lan_dial(
        &mut self,
        remote_ws_url: String,
        room_code: String,
    ) -> Result<(), CoreError> {
        self.leave_room().await;

        let local_meta = {
            let mut guard = self.inner.lock().await;
            guard.room_code = room_code.clone();
            guard.local_guest_mode = false;
            guard.ice_servers = Vec::new();
            guard.is_local_lan = true;
            local_peer_metadata(&guard.identity, false)
        };

        let (ws_stream, _) = tokio_tungstenite::connect_async_with_config(
            &remote_ws_url,
            Some(lan_ws_config()),
            false,
        )
        .await
        .map_err(|e| CoreError::Signaling(format!("LAN WS dial failed: {e}")))?;

        self.attach_lan_ws_stream(ws_stream, room_code, local_meta)
            .await;
        Ok(())
    }

    pub async fn accept_lan_signal(
        &mut self,
        incoming: IncomingLanSignal,
        room_code: String,
    ) -> Result<(), CoreError> {
        self.leave_room().await;

        let local_meta = {
            let mut guard = self.inner.lock().await;
            guard.room_code = room_code.clone();
            guard.local_guest_mode = false;
            guard.ice_servers = Vec::new();
            guard.is_local_lan = true;
            local_peer_metadata(&guard.identity, false)
        };

        self.attach_lan_ws_stream(incoming.ws_stream, room_code, local_meta)
            .await;
        Ok(())
    }

    async fn attach_lan_ws_stream<S>(
        &mut self,
        ws_stream: tokio_tungstenite::WebSocketStream<S>,
        room_code: String,
        local_meta: PeerMetadata,
    ) where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
        let events_tx;
        {
            let mut guard = self.inner.lock().await;
            guard.signal_out_tx = Some(out_tx.clone());
            events_tx = guard.events_tx.clone();
        }
        let _ = events_tx.send(CoreEvent::RoomReady {
            room_code: room_code.clone(),
        });

        let join = SignalingMessage::new(
            room_code,
            local_meta.peer_id.clone(),
            None,
            SignalingBody::JoinRoom(local_meta),
        );
        if let Ok(text) = serde_json::to_string(&join) {
            let _ = out_tx.send(text);
        }

        let inner_clone = self.inner.clone();
        let task = tokio::spawn(async move {
            let (mut write, mut read) = ws_stream.split();
            loop {
                tokio::select! {
                    maybe_out = out_rx.recv() => {
                        let Some(text) = maybe_out else { break; };
                        if text.len() > MAX_SIGNALING_FRAME_BYTES {
                            continue;
                        }
                        if write.send(WsMessage::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    maybe_in = read.next() => {
                        match maybe_in {
                            Some(Ok(WsMessage::Text(text))) => {
                                if text == "pong" { continue; }
                                if text == "ping" {
                                    let _ = write.send(WsMessage::Text("pong".into())).await;
                                    continue;
                                }
                                if text.len() > MAX_SIGNALING_FRAME_BYTES {
                                    continue;
                                }
                                if let Ok(sig) = serde_json::from_str::<SignalingMessage>(&text) {
                                    if let Err(err) = handle_signaling_message(&inner_clone, sig).await {
                                        tracing::debug!("LAN signaling handle error: {err}");
                                    }
                                }
                            }
                            Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                            _ => {}
                        }
                    }
                }
            }
        });
        self.ws_task = Some(task);
    }

    pub async fn leave_room(&mut self) {
        if let Some(task) = self.ws_task.take() {
            task.abort();
        }
        let sessions = {
            let mut guard = self.inner.lock().await;
            guard.signal_out_tx = None;
            guard.room_code.clear();
            std::mem::take(&mut guard.sessions)
        };
        for (_, session) in sessions {
            close_session_handles(session).await;
        }
    }

    pub async fn send_clipboard(
        &self,
        kind: ClipboardKind,
        mime: String,
        text: Option<String>,
        image_bytes: Option<Vec<u8>>,
        sensitive: bool,
    ) -> Result<usize, CoreError> {
        let (targets, image_transfer_id) = {
            let guard = self.inner.lock().await;
            let image_tid = if kind == ClipboardKind::Image {
                Some(self.next_transfer_id.fetch_add(1, Ordering::Relaxed).max(1))
            } else {
                None
            };
            let mut targets = Vec::new();
            for (peer_id, s) in &guard.sessions {
                if !s.verified || s.is_guest_peer {
                    continue;
                }
                if let Some(ctrl) = &s.control_channel {
                    targets.push((peer_id.clone(), ctrl.clone(), s.data_channel.clone()));
                }
            }
            (targets, image_tid)
        };

        let (byte_length, sha256) = {
            let payload_bytes = if let Some(ref img) = image_bytes {
                img.as_slice()
            } else if let Some(ref txt) = text {
                txt.as_bytes()
            } else {
                &[]
            };
            (payload_bytes.len() as u64, sha256_bytes_hex(payload_bytes))
        };

        let msg = ControlMessage::ClipboardItem {
            item_id: uuid::Uuid::new_v4().to_string(),
            kind,
            mime,
            text,
            image_transfer_id,
            byte_length,
            sha256,
            sensitive,
            created_at: unix_timestamp_ms(),
        };
        let encoded = encode_control_message(&msg)?;

        let mut sent = 0usize;
        for (_, ctrl, data_opt) in targets {
            if ctrl.send_text(&encoded).await.is_ok() {
                if let (Some(tid), Some(img_bytes), Some(data_dc)) =
                    (image_transfer_id, image_bytes.as_ref(), data_opt)
                {
                    let sink = WebRtcDataChannelSink { dc: data_dc };
                    let cancel = CancelFlag::new();
                    stream_inline_image_frames(tid, img_bytes, &sink, &cancel).await?;
                }
                sent += 1;
            }
        }
        Ok(sent)
    }

    pub async fn offer_files(&self, peer_id: &str, files: Vec<PathBuf>) -> Result<Vec<u32>, CoreError> {
        let batch_id = uuid::Uuid::new_v4().to_string();
        let mut transfer_ids = Vec::with_capacity(files.len());

        for path in files {
            let meta = tokio::fs::metadata(&path).await?;
            let file_size = meta.len();

            let (ctrl_dc, data_dc, events_tx, accept_rx, ack_rx, cancel, transfer_id) = {
                let mut guard = self.inner.lock().await;
                let session = guard.sessions.get(peer_id).ok_or_else(|| {
                    CoreError::WebRtc(format!("peer {peer_id} is not connected"))
                })?;
                if !session.verified {
                    return Err(CoreError::WebRtc(format!("peer {peer_id} not verified")));
                }
                if session.path == ConnectionPath::Relay {
                    if let Err(err) = guard
                        .relay_budget
                        .can_send_file_over_relay(file_size, guard.relay_cap_mb)
                    {
                        let _ = guard.events_tx.send(CoreEvent::Notice(
                            "Relay transfer blocked by daily cap or direct-only large-file policy."
                                .to_owned(),
                        ));
                        return Err(err);
                    }
                }
                let ctrl = session.control_channel.clone().ok_or_else(|| {
                    CoreError::WebRtc("control DataChannel not open".to_owned())
                })?;
                let data = session.data_channel.clone().ok_or_else(|| {
                    CoreError::WebRtc("data DataChannel not open".to_owned())
                })?;

                let tid = self.next_transfer_id.fetch_add(1, Ordering::Relaxed).max(1);
                let (accept_tx, accept_rx) = oneshot::channel();
                let (ack_tx, ack_rx) = oneshot::channel();
                let cancel = CancelFlag::new();
                guard.outgoing_waiters.insert(
                    tid,
                    OutgoingWaiterEntry {
                        accept_tx: Some(accept_tx),
                        ack_tx: Some(ack_tx),
                        cancel: cancel.clone(),
                    },
                );
                (
                    ctrl,
                    data,
                    guard.events_tx.clone(),
                    accept_rx,
                    ack_rx,
                    cancel,
                    tid,
                )
            };

            transfer_ids.push(transfer_id);
            let rel_path = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "file.bin".to_owned());
            let peer_owned = peer_id.to_owned();
            let batch_owned = batch_id.clone();
            let inner_cleanup = self.inner.clone();

            tokio::spawn(async move {
                let sink: Arc<dyn DataChannelSink> =
                    Arc::new(WebRtcDataChannelSink { dc: data_dc });
                let waiters = OutgoingTransferWaiters { accept_rx, ack_rx };

                let ctrl_for_offer = ctrl_dc.clone();
                let res = send_file_with_handshake(
                    transfer_id,
                    batch_owned,
                    peer_owned.clone(),
                    path,
                    rel_path,
                    "application/octet-stream".to_owned(),
                    sink,
                    cancel,
                    waiters,
                    move |msg| {
                        let json = encode_control_message(&msg)?;
                        let dc = ctrl_for_offer;
                        tokio::spawn(async move {
                            let _ = dc.send_text(&json).await;
                        });
                        Ok(())
                    },
                    Some(events_tx.clone()),
                )
                .await;

                if let Err(err) = res {
                    let _ = events_tx.send(CoreEvent::Error(format!(
                        "Outgoing transfer {transfer_id} to {peer_owned} failed: {err}"
                    )));
                }
                let mut guard = inner_cleanup.lock().await;
                guard.outgoing_waiters.remove(&transfer_id);
            });
        }

        Ok(transfer_ids)
    }

    pub async fn respond_file_offer(
        &self,
        peer_id: &str,
        transfer_id: u32,
        accept: bool,
        policy: Option<DuplicatePolicy>,
    ) -> Result<(), CoreError> {
        let mut guard = self.inner.lock().await;
        let pending = guard
            .incoming
            .take_pending_offer(peer_id, transfer_id)
            .ok_or_else(|| {
                CoreError::Protocol(crate::protocol::ProtocolError::InvalidMessage(format!(
                    "no pending offer {transfer_id} from {peer_id}"
                )))
            })?;

        let ctrl = guard
            .sessions
            .get(peer_id)
            .and_then(|s| s.control_channel.clone())
            .ok_or_else(|| CoreError::WebRtc(format!("peer {peer_id} control channel closed")))?;

        let messages = if accept {
            guard
                .incoming
                .handle_file_offer(
                    &pending.from_peer_id,
                    pending.is_guest,
                    pending.offer,
                    policy,
                )
                .await?
        } else {
            vec![
                ControlMessage::FileAccept {
                    transfer_id,
                    action: FileAcceptAction::Skip,
                    resolved_name: pending.offer.rel_path,
                    resume_offset: 0,
                },
                ControlMessage::FileAck {
                    transfer_id,
                    status: FileAckStatus::Skipped,
                    bytes_received: 0,
                    sha256: pending.offer.sha256,
                    error: None,
                },
            ]
        };
        drop(guard);

        for msg in messages {
            let text = encode_control_message(&msg)?;
            let _ = ctrl.send_text(&text).await;
        }
        Ok(())
    }

    pub async fn cancel_transfer(&self, transfer_id: u32) {
        let guard = self.inner.lock().await;
        if let Some(entry) = guard.outgoing_waiters.get(&transfer_id) {
            entry.cancel.cancel();
        }
    }

    pub async fn set_duplicate_policy(&self, policy: DuplicatePolicy) {
        let mut guard = self.inner.lock().await;
        guard.incoming.set_default_policy(policy);
    }

    pub async fn set_download_dir(&self, dir: PathBuf) {
        let mut guard = self.inner.lock().await;
        guard.incoming.set_download_dir(dir);
    }

    pub async fn set_relay_policy(&self, direct_only_large_files: bool) -> Result<(), CoreError> {
        let mut guard = self.inner.lock().await;
        guard
            .relay_budget
            .set_direct_only_large_files(direct_only_large_files)
    }

    pub async fn set_host_guest_drop_enabled(&self, enabled: bool) {
        let mut targets = Vec::new();
        {
            let mut guard = self.inner.lock().await;
            guard.host_guest_drop_enabled = enabled;
            if enabled {
                for s in guard.sessions.values() {
                    if s.is_guest_peer {
                        if let Some(ctrl) = &s.control_channel {
                            targets.push(ctrl.clone());
                        }
                    }
                }
            }
        }
        if !targets.is_empty() {
            if let Ok(json) = encode_control_message(&ControlMessage::GuestDropMode {
                enabled: true,
                max_files: GUEST_MAX_FILES_PER_BATCH,
                max_total_bytes: GUEST_MAX_TOTAL_BYTES,
                clipboard_visible: false,
            }) {
                for dc in targets {
                    let _ = dc.send_text(&json).await;
                }
            }
        }
    }

    pub async fn set_device_trusted(
        &self,
        public_key: String,
        device_id: String,
        device_name: String,
        trusted: bool,
    ) -> Result<(), CoreError> {
        let mut guard = self.inner.lock().await;
        if trusted {
            let is_blocked_peer = guard.sessions.values().any(|s| {
                s.meta.public_key == public_key
                    && (s.is_guest_peer || s.auth_kind == Some(HelloAuth::HttpLanFallback))
            });
            if is_blocked_peer {
                return Err(CoreError::Identity(
                    "guest or unauthenticated HTTP-LAN peers cannot be persisted as trusted"
                        .to_owned(),
                ));
            }
        }
        guard
            .trusted_store
            .set_trusted(public_key.clone(), device_id, device_name, trusted)?;
        for s in guard.sessions.values_mut() {
            if s.meta.public_key == public_key && !s.is_guest_peer {
                s.trusted = trusted;
            }
        }
        Ok(())
    }

    pub async fn shutdown(mut self) {
        self.leave_room().await;
        if let Some(task) = self.stats_task.take() {
            task.abort();
        }
        if let Some(task) = self.internal_task.take() {
            task.abort();
        }
    }
}

impl Drop for PeerManager {
    fn drop(&mut self) {
        if let Some(task) = self.ws_task.take() {
            task.abort();
        }
        if let Some(task) = self.stats_task.take() {
            task.abort();
        }
        if let Some(task) = self.internal_task.take() {
            task.abort();
        }
    }
}

fn local_peer_metadata(identity: &LocalIdentity, guest_mode: bool) -> PeerMetadata {
    PeerMetadata {
        peer_id: identity.device_id.clone(),
        device_name: identity.device_name.clone(),
        os: identity.os,
        public_key: identity.public_key_b64url.clone(),
        guest_mode,
    }
}

async fn run_cloudflare_ws_loop(
    ws_url: String,
    room_code: String,
    local_meta: PeerMetadata,
    inner: Arc<Mutex<PeerManagerInner>>,
    mut out_rx: mpsc::UnboundedReceiver<String>,
    _internal_tx: mpsc::UnboundedSender<InternalEvent>,
) {
    let mut attempt: u32 = 0;
    loop {
        match tokio_tungstenite::connect_async(&ws_url).await {
            Ok((ws_stream, _)) => {
                attempt = 0;
                let (mut write, mut read) = ws_stream.split();
                let join = SignalingMessage::new(
                    room_code.clone(),
                    local_meta.peer_id.clone(),
                    None,
                    SignalingBody::JoinRoom(local_meta.clone()),
                );
                if let Ok(text) = serde_json::to_string(&join) {
                    if write.send(WsMessage::Text(text.into())).await.is_err() {
                        continue;
                    }
                }

                let mut ping_interval = tokio::time::interval(Duration::from_secs(25));
                ping_interval.tick().await; // skip immediate tick

                loop {
                    tokio::select! {
                        _ = ping_interval.tick() => {
                            if write.send(WsMessage::Text("ping".into())).await.is_err() {
                                break;
                            }
                        }
                        maybe_out = out_rx.recv() => {
                            let Some(text) = maybe_out else { return; };
                            if text.len() > MAX_SIGNALING_FRAME_BYTES {
                                continue;
                            }
                            if write.send(WsMessage::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                        maybe_in = read.next() => {
                            match maybe_in {
                                Some(Ok(WsMessage::Text(text))) => {
                                    if text == "pong" { continue; }
                                    if text.len() > MAX_SIGNALING_FRAME_BYTES { continue; }
                                    if let Ok(sig) = serde_json::from_str::<SignalingMessage>(&text) {
                                        if let Err(err) = handle_signaling_message(&inner, sig).await {
                                            tracing::debug!("WS signaling handle error: {err}");
                                        }
                                    }
                                }
                                Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                                _ => {}
                            }
                        }
                    }
                }
            }
            Err(err) => {
                tracing::debug!("Cloudflare WS connect failed: {err}");
            }
        }

        let delay_ms = (500u64.saturating_mul(1u64 << attempt.min(6))).min(8_000);
        attempt = attempt.saturating_add(1).min(6);
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
}

async fn handle_signaling_message(
    inner: &Arc<Mutex<PeerManagerInner>>,
    msg: SignalingMessage,
) -> Result<(), CoreError> {
    match msg.body {
        SignalingBody::JoinRoom(peer) => {
            // LAN WS direct signaling sends join_room directly between peers.
            ensure_peer_session(inner, peer).await?;
        }
        SignalingBody::PeerJoined(payload) => {
            let local_id = { inner.lock().await.identity.device_id.clone() };
            let self_joined = payload.peer.peer_id == local_id;
            for peer in payload.roster {
                if peer.peer_id == local_id {
                    continue;
                }
                let stale = {
                    let guard = inner.lock().await;
                    if let Some(existing) = guard.sessions.get(&peer.peer_id) {
                        self_joined
                            && (existing.control_channel.is_none() || existing.data_channel.is_none())
                    } else {
                        false
                    }
                };
                if stale {
                    remove_and_close_peer(inner, &peer.peer_id).await;
                }
                ensure_peer_session(inner, peer).await?;
            }
        }
        SignalingBody::PeerLeft(payload) => {
            remove_and_close_peer(inner, &payload.peer_id).await;
        }
        SignalingBody::SdpOffer(offer) => {
            let pc = {
                let guard = inner.lock().await;
                guard.sessions.get(&msg.from).map(|s| s.pc.clone())
            };
            let Some(pc) = pc else { return Ok(()); };

            let desc = RTCSessionDescription::offer(offer.sdp)
                .map_err(|e| CoreError::WebRtc(e.to_string()))?;
            pc.set_remote_description(desc)
                .await
                .map_err(|e| CoreError::WebRtc(e.to_string()))?;
            flush_pending_ice(inner, &msg.from, &pc).await;

            let answer = pc
                .create_answer(None)
                .await
                .map_err(|e| CoreError::WebRtc(e.to_string()))?;
            pc.set_local_description(answer.clone())
                .await
                .map_err(|e| CoreError::WebRtc(e.to_string()))?;

            let guard = inner.lock().await;
            let reply = SignalingMessage::new(
                guard.room_code.clone(),
                guard.identity.device_id.clone(),
                Some(msg.from),
                SignalingBody::SdpAnswer(SdpAnswerPayload::new(answer.sdp)),
            );
            if let (Some(tx), Ok(json)) = (&guard.signal_out_tx, serde_json::to_string(&reply)) {
                let _ = tx.send(json);
            }
        }
        SignalingBody::SdpAnswer(answer) => {
            let pc = {
                let guard = inner.lock().await;
                guard.sessions.get(&msg.from).map(|s| s.pc.clone())
            };
            let Some(pc) = pc else { return Ok(()); };

            let desc = RTCSessionDescription::answer(answer.sdp)
                .map_err(|e| CoreError::WebRtc(e.to_string()))?;
            pc.set_remote_description(desc)
                .await
                .map_err(|e| CoreError::WebRtc(e.to_string()))?;
            flush_pending_ice(inner, &msg.from, &pc).await;
        }
        SignalingBody::IceCandidate(cand) => {
            let init = RTCIceCandidateInit {
                candidate: cand.candidate,
                sdp_mid: cand.sdp_mid,
                sdp_mline_index: cand.sdp_m_line_index.and_then(|v| u16::try_from(v).ok()),
                username_fragment: cand.username_fragment,
                url: None,
            };
            let pc_and_init = {
                let mut guard = inner.lock().await;
                let Some(session) = guard.sessions.get_mut(&msg.from) else {
                    return Ok(());
                };
                let has_remote = session.pc.remote_description().await.is_some();
                if has_remote {
                    Some((session.pc.clone(), init))
                } else {
                    session.pending_ice.push(init);
                    None
                }
            };
            if let Some((pc, init)) = pc_and_init {
                let _ = pc.add_ice_candidate(init).await;
            }
        }
        SignalingBody::Error(err) => {
            let events_tx = inner.lock().await.events_tx.clone();
            let _ = events_tx.send(CoreEvent::Notice(err.message));
        }
    }
    Ok(())
}

async fn flush_pending_ice(
    inner: &Arc<Mutex<PeerManagerInner>>,
    peer_id: &str,
    pc: &Arc<dyn PeerConnection>,
) {
    let pending = {
        let mut guard = inner.lock().await;
        guard
            .sessions
            .get_mut(peer_id)
            .map(|s| std::mem::take(&mut s.pending_ice))
            .unwrap_or_default()
    };
    for cand in pending {
        let _ = pc.add_ice_candidate(cand).await;
    }
}

async fn ensure_peer_session(
    inner: &Arc<Mutex<PeerManagerInner>>,
    meta: PeerMetadata,
) -> Result<(), CoreError> {
    let (local_id, room_code, ice_servers, udp_addrs, is_local_lan, internal_tx, trusted) = {
        let guard = inner.lock().await;
        if meta.peer_id == guard.identity.device_id || guard.sessions.contains_key(&meta.peer_id) {
            return Ok(());
        }
        let trusted = !meta.guest_mode && guard.trusted_store.is_trusted(&meta.public_key);
        (
            guard.identity.device_id.clone(),
            guard.room_code.clone(),
            guard.ice_servers.clone(),
            guard.options.udp_addrs.clone(),
            guard.is_local_lan,
            guard.internal_tx.clone(),
            trusted,
        )
    };

    let setting_engine = SettingEngineBuilder::new()
        .with_sctp_max_message_size(SctpMaxMessageSize::Bounded(262_144))
        .with_multicast_dns_mode(MulticastDnsMode::Disabled)
        .build();
    let config = RTCConfigurationBuilder::default()
        .with_ice_servers(ice_servers)
        .build();
    let handler = Arc::new(PeerHandler {
        peer_id: meta.peer_id.clone(),
        room_code: room_code.clone(),
        local_device_id: local_id.clone(),
        internal_tx: internal_tx.clone(),
    });
    let pc: Arc<dyn PeerConnection> = Arc::new(
        PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_setting_engine(setting_engine)
            .with_handler(handler)
            .with_udp_addrs(udp_addrs)
            .build()
            .await
            .map_err(|e| CoreError::WebRtc(e.to_string()))?,
    );

    let peer_id = meta.peer_id.clone();
    {
        let mut guard = inner.lock().await;
        if guard.sessions.contains_key(&peer_id) {
            drop(guard);
            let _ = pc.close().await;
            return Ok(());
        }
        guard.sessions.insert(
            peer_id.clone(),
            PeerSession {
                meta,
                pc: pc.clone(),
                control_channel: None,
                data_channel: None,
                path: if is_local_lan {
                    ConnectionPath::Lan
                } else {
                    ConnectionPath::P2p
                },
                trusted,
                verified: false,
                auth_kind: None,
                connected_emitted: false,
                is_guest_peer: false,
                is_local_lan,
                pending_ice: Vec::new(),
                last_pair_bytes: 0,
                guest_batches: HashMap::new(),
            },
        );
        if let Some(s) = guard.sessions.get_mut(&peer_id) {
            s.is_guest_peer = s.meta.guest_mode;
            if s.is_guest_peer {
                s.trusted = false;
            }
        }
    }

    // Glare tie-breaker: lexicographically smaller device_id is Offerer.
    if local_id < peer_id {
        let dc_init = RTCDataChannelInit {
            ordered: true,
            ..Default::default()
        };
        let control = pc
            .create_data_channel("control", Some(dc_init.clone()))
            .await
            .map_err(|e| CoreError::WebRtc(e.to_string()))?;
        let data = pc
            .create_data_channel("data", Some(dc_init))
            .await
            .map_err(|e| CoreError::WebRtc(e.to_string()))?;
        spawn_datachannel_loop(peer_id.clone(), control, internal_tx.clone());
        spawn_datachannel_loop(peer_id.clone(), data, internal_tx);

        let offer = pc
            .create_offer(None)
            .await
            .map_err(|e| CoreError::WebRtc(e.to_string()))?;
        pc.set_local_description(offer.clone())
            .await
            .map_err(|e| CoreError::WebRtc(e.to_string()))?;

        let guard = inner.lock().await;
        let msg = SignalingMessage::new(
            room_code,
            local_id,
            Some(peer_id),
            SignalingBody::SdpOffer(SdpOfferPayload::new(offer.sdp)),
        );
        if let (Some(tx), Ok(json)) = (&guard.signal_out_tx, serde_json::to_string(&msg)) {
            let _ = tx.send(json);
        }
    }

    Ok(())
}

async fn handle_internal_event(
    inner: &Arc<Mutex<PeerManagerInner>>,
    ev: InternalEvent,
) -> Result<(), CoreError> {
    match ev {
        InternalEvent::SignalOut(msg) => {
            let guard = inner.lock().await;
            if let (Some(tx), Ok(json)) = (&guard.signal_out_tx, serde_json::to_string(&msg)) {
                let _ = tx.send(json);
            }
        }
        InternalEvent::ChannelOpened { peer_id, label, dc } => {
            let mut to_send: Vec<String> = Vec::new();
            let mut connected_ev: Option<CoreEvent> = None;
            let mut pc_for_fps: Option<Arc<dyn PeerConnection>> = None;

            if label == "control" {
                pc_for_fps = {
                    let guard = inner.lock().await;
                    guard.sessions.get(&peer_id).map(|s| s.pc.clone())
                };
            }
            let (local_fp, remote_fp) = if let Some(pc) = pc_for_fps {
                let l = pc.local_description().await;
                let r = pc.remote_description().await;
                (
                    extract_dtls_fingerprint(l.as_ref().map(|d| d.sdp.as_str())),
                    extract_dtls_fingerprint(r.as_ref().map(|d| d.sdp.as_str())),
                )
            } else {
                ("none".to_owned(), "none".to_owned())
            };

            {
                let mut guard = inner.lock().await;
                let local_guest_mode = guard.local_guest_mode;
                let host_guest_drop = guard.host_guest_drop_enabled;
                let identity = guard.identity.clone();

                if let Some(session) = guard.sessions.get_mut(&peer_id) {
                    if label == "control" {
                        session.control_channel = Some(dc.clone());
                        let nonce = generate_nonce();
                        let sig = identity.sign_hello(&local_fp, &remote_fp, &nonce);
                        let hello = ControlMessage::Hello {
                            v: crate::protocol::PROTOCOL_VERSION,
                            device_id: identity.device_id,
                            device_name: identity.device_name,
                            os: identity.os,
                            public_key: identity.public_key_b64url,
                            nonce,
                            sig,
                            trusted: session.trusted,
                        };
                        if let Ok(json) = encode_control_message(&hello) {
                            to_send.push(json);
                        }
                        if !local_guest_mode && (session.is_guest_peer || host_guest_drop) {
                            if let Ok(json) = encode_control_message(&ControlMessage::GuestDropMode {
                                enabled: true,
                                max_files: GUEST_MAX_FILES_PER_BATCH,
                                max_total_bytes: GUEST_MAX_TOTAL_BYTES,
                                clipboard_visible: false,
                            }) {
                                to_send.push(json);
                            }
                        }
                    } else if label == "data" {
                        session.data_channel = Some(dc.clone());
                    }
                    connected_ev = maybe_build_connected_event(session);
                }
                if let Some(ev) = connected_ev {
                    let _ = guard.events_tx.send(ev);
                }
            }

            for text in to_send {
                let _ = dc.send_text(&text).await;
            }
        }
        InternalEvent::ControlFrame { peer_id, text } => {
            let Ok(msg) = decode_control_message(&text) else {
                return Ok(());
            };
            handle_control_message(inner, &peer_id, msg).await?;
        }
        InternalEvent::DataFrame { peer_id, bytes } => {
            let Ok((header, payload)) = decode_data_frame(&bytes) else {
                return Ok(());
            };
            let (ack_opt, ctrl_opt) = {
                let mut guard = inner.lock().await;
                let verified = guard
                    .sessions
                    .get(&peer_id)
                    .map(|s| s.verified)
                    .unwrap_or(false);
                if !verified {
                    return Ok(());
                }
                let ack = guard
                    .incoming
                    .handle_data_frame(&peer_id, header, payload)
                    .await?;
                let ctrl = guard
                    .sessions
                    .get(&peer_id)
                    .and_then(|s| s.control_channel.clone());
                (ack, ctrl)
            };
            if let (Some(ack), Some(ctrl)) = (ack_opt, ctrl_opt) {
                if let Ok(json) = encode_control_message(&ack) {
                    let _ = ctrl.send_text(&json).await;
                }
            }
        }
        InternalEvent::ConnectionState { peer_id, state } => {
            if matches!(
                state,
                RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
            ) {
                remove_and_close_peer(inner, &peer_id).await;
            } else if state == RTCPeerConnectionState::Connected {
                poll_all_stats(inner).await;
            }
        }
        InternalEvent::ChannelClosed { peer_id, label } => {
            let mut guard = inner.lock().await;
            if let Some(session) = guard.sessions.get_mut(&peer_id) {
                if label == "control" {
                    session.control_channel = None;
                } else if label == "data" {
                    session.data_channel = None;
                }
            }
        }
    }
    Ok(())
}

async fn handle_control_message(
    inner: &Arc<Mutex<PeerManagerInner>>,
    peer_id: &str,
    msg: ControlMessage,
) -> Result<(), CoreError> {
    if let ControlMessage::Hello {
        device_name,
        os,
        public_key,
        nonce,
        sig,
        ..
    } = msg
    {
        let (pc_opt, allow_fallback) = {
            let guard = inner.lock().await;
            (
                guard.sessions.get(peer_id).map(|s| s.pc.clone()),
                guard.options.allow_http_lan_fallback,
            )
        };
        let Some(pc) = pc_opt else { return Ok(()); };
        let l = pc.local_description().await;
        let r = pc.remote_description().await;
        let local_fp = extract_dtls_fingerprint(l.as_ref().map(|d| d.sdp.as_str()));
        let remote_fp = extract_dtls_fingerprint(r.as_ref().map(|d| d.sdp.as_str()));

        let Some(auth) = verify_hello(
            &public_key,
            &sig,
            &remote_fp,
            &local_fp,
            &nonce,
            allow_fallback,
        ) else {
            tracing::warn!("rejected invalid hello signature from {peer_id}");
            return Ok(());
        };

        let mut guard = inner.lock().await;
        let in_store = guard.trusted_store.is_trusted(&public_key);
        let events_tx = guard.events_tx.clone();
        if let Some(session) = guard.sessions.get_mut(peer_id) {
            session.verified = true;
            session.auth_kind = Some(auth);
            session.meta.device_name = device_name;
            session.meta.os = os;
            session.meta.public_key = public_key;
            // Never auto-trust guests or HTTP-LAN fallback peers.
            session.trusted =
                !session.is_guest_peer && auth == HelloAuth::Ed25519 && in_store;
            if let Some(ev) = maybe_build_connected_event(session) {
                let _ = events_tx.send(ev);
            }
        }
        return Ok(());
    }

    // Reject and drop every non-hello message prior to Hello signature verification.
    {
        let guard = inner.lock().await;
        let verified = guard
            .sessions
            .get(peer_id)
            .map(|s| s.verified)
            .unwrap_or(false);
        if !verified {
            return Ok(());
        }
    }

    match msg {
        ControlMessage::Hello { .. } => unreachable!(),
        ControlMessage::ClipboardItem {
            item_id,
            kind,
            mime,
            text,
            image_transfer_id,
            sha256,
            sensitive,
            created_at,
            ..
        } => {
            let mut guard = inner.lock().await;
            let Some(session) = guard.sessions.get(peer_id) else {
                return Ok(());
            };
            let device_name = session.meta.device_name.clone();
            let path = session.path;
            let events_tx = guard.events_tx.clone();

            if kind == ClipboardKind::Image {
                if let Some(tid) = image_transfer_id {
                    guard.incoming.register_inline_image(
                        peer_id,
                        &device_name,
                        path,
                        item_id,
                        tid,
                        mime,
                        sha256,
                        sensitive,
                        created_at,
                    );
                }
            } else {
                let _ = events_tx.send(CoreEvent::ClipboardReceived {
                    peer_id: peer_id.to_owned(),
                    device_name,
                    path,
                    item_id,
                    kind,
                    mime,
                    text,
                    image_bytes: None,
                    sha256,
                    sensitive,
                    created_at,
                });
            }
        }
        ControlMessage::FileOffer {
            transfer_id,
            batch_id,
            rel_path,
            size,
            mime,
            sha256,
            mtime_ms,
        } => {
            let offer = FileOfferInfo {
                transfer_id,
                batch_id: batch_id.clone(),
                rel_path: rel_path.clone(),
                size,
                mime,
                sha256: sha256.clone(),
                mtime_ms,
            };

            let (ctrl_opt, responses) = {
                let mut guard = inner.lock().await;
                let require_untrusted_approval = guard.options.require_approval_for_untrusted;
                let events_tx = guard.events_tx.clone();
                let Some(session) = guard.sessions.get_mut(peer_id) else {
                    return Ok(());
                };
                let ctrl_opt = session.control_channel.clone();
                let is_guest = session.is_guest_peer;
                let trusted = session.trusted;
                let device_name = session.meta.device_name.clone();

                if is_guest {
                    let entry = session.guest_batches.entry(batch_id.clone()).or_insert((0, 0));
                    let next_files = entry.0.saturating_add(1);
                    let next_bytes = entry.1.saturating_add(size);
                    if next_files > GUEST_MAX_FILES_PER_BATCH || next_bytes > GUEST_MAX_TOTAL_BYTES
                    {
                        (
                            ctrl_opt,
                            vec![ControlMessage::FileAck {
                                transfer_id,
                                status: FileAckStatus::Error,
                                bytes_received: 0,
                                sha256: String::new(),
                                error: Some("guest_batch_limit_exceeded".to_owned()),
                            }],
                        )
                    } else {
                        *entry = (next_files, next_bytes);
                        guard.incoming.queue_pending_offer(
                            crate::transfer::PendingOffer {
                                from_peer_id: peer_id.to_owned(),
                                device_name: device_name.clone(),
                                is_guest: true,
                                offer,
                            },
                        );
                        let _ = events_tx.send(CoreEvent::FileOfferReceived {
                            peer_id: peer_id.to_owned(),
                            device_name,
                            transfer_id,
                            batch_id,
                            rel_path,
                            size,
                            sha256,
                            is_guest: true,
                        });
                        (ctrl_opt, Vec::new())
                    }
                } else if !trusted && require_untrusted_approval {
                    guard.incoming.queue_pending_offer(
                        crate::transfer::PendingOffer {
                            from_peer_id: peer_id.to_owned(),
                            device_name: device_name.clone(),
                            is_guest: false,
                            offer,
                        },
                    );
                    let _ = events_tx.send(CoreEvent::FileOfferReceived {
                        peer_id: peer_id.to_owned(),
                        device_name,
                        transfer_id,
                        batch_id,
                        rel_path,
                        size,
                        sha256,
                        is_guest: false,
                    });
                    (ctrl_opt, Vec::new())
                } else {
                    let msgs = guard
                        .incoming
                        .handle_file_offer(peer_id, false, offer, None)
                        .await?;
                    (ctrl_opt, msgs)
                }
            };

            if let Some(ctrl) = ctrl_opt {
                for resp in responses {
                    if let Ok(json) = encode_control_message(&resp) {
                        let _ = ctrl.send_text(&json).await;
                    }
                }
            }
        }
        ControlMessage::FileAccept {
            transfer_id,
            action,
            resolved_name,
            resume_offset,
        } => {
            let mut guard = inner.lock().await;
            if let Some(entry) = guard.outgoing_waiters.get_mut(&transfer_id) {
                if let Some(tx) = entry.accept_tx.take() {
                    let _ = tx.send(FileAcceptInfo {
                        transfer_id,
                        action,
                        resolved_name,
                        resume_offset,
                    });
                }
            }
        }
        ControlMessage::FileAck {
            transfer_id,
            status,
            bytes_received,
            sha256,
            error,
        } => {
            let mut guard = inner.lock().await;
            if let Some(entry) = guard.outgoing_waiters.get_mut(&transfer_id) {
                if let Some(tx) = entry.ack_tx.take() {
                    let _ = tx.send(FileAckInfo {
                        transfer_id,
                        status,
                        bytes_received,
                        sha256,
                        error,
                    });
                }
            }
        }
        ControlMessage::GuestDropMode {
            enabled,
            max_files,
            max_total_bytes,
            clipboard_visible,
        } => {
            let events_tx = inner.lock().await.events_tx.clone();
            let _ = events_tx.send(CoreEvent::GuestDropModeUpdated {
                peer_id: peer_id.to_owned(),
                enabled,
                max_files,
                max_total_bytes,
                clipboard_visible,
            });
        }
    }

    Ok(())
}

fn maybe_build_connected_event(session: &mut PeerSession) -> Option<CoreEvent> {
    if session.connected_emitted
        || !session.verified
        || session.control_channel.is_none()
        || session.data_channel.is_none()
    {
        return None;
    }
    session.connected_emitted = true;
    Some(CoreEvent::PeerConnected {
        peer_id: session.meta.peer_id.clone(),
        device_name: session.meta.device_name.clone(),
        os: session.meta.os,
        public_key: session.meta.public_key.clone(),
        path: session.path,
        trusted: session.trusted,
        is_guest: session.is_guest_peer,
    })
}

async fn remove_and_close_peer(inner: &Arc<Mutex<PeerManagerInner>>, peer_id: &str) {
    let (removed, events_tx) = {
        let mut guard = inner.lock().await;
        (guard.sessions.remove(peer_id), guard.events_tx.clone())
    };
    if let Some(session) = removed {
        close_session_handles(session).await;
        let _ = events_tx.send(CoreEvent::PeerDisconnected {
            peer_id: peer_id.to_owned(),
        });
    }
}

async fn close_session_handles(session: PeerSession) {
    if let Some(dc) = session.control_channel {
        let _ = dc.close().await;
    }
    if let Some(dc) = session.data_channel {
        let _ = dc.close().await;
    }
    let _ = session.pc.close().await;
}

async fn poll_all_stats(inner: &Arc<Mutex<PeerManagerInner>>) {
    let snapshots: Vec<(String, Arc<dyn PeerConnection>, bool, u64)> = {
        let guard = inner.lock().await;
        guard
            .sessions
            .iter()
            .map(|(id, s)| (id.clone(), s.pc.clone(), s.is_local_lan, s.last_pair_bytes))
            .collect()
    };

    for (peer_id, pc, is_local_lan, prev_bytes) in snapshots {
        let report = pc.get_stats(Instant::now(), StatsSelector::None).await;
        let selected_id = report
            .transport()
            .map(|t| t.selected_candidate_pair_id.clone())
            .filter(|s| !s.is_empty());

        let selected_pair = selected_id
            .as_deref()
            .and_then(|id| match report.get(id) {
                Some(RTCStatsReportEntry::IceCandidatePair(p)) => Some(p),
                _ => None,
            })
            .or_else(|| {
                report
                    .candidate_pairs()
                    .find(|p| p.nominated || p.state == RTCStatsIceCandidatePairState::Succeeded)
            });

        let Some(pair) = selected_pair else {
            continue;
        };

        let local_cand = match report.get(&pair.local_candidate_id) {
            Some(RTCStatsReportEntry::LocalCandidate(c)) => Some(c),
            _ => None,
        };
        let remote_cand = match report.get(&pair.remote_candidate_id) {
            Some(RTCStatsReportEntry::RemoteCandidate(c)) => Some(c),
            _ => None,
        };

        let next_path = classify_candidate_path(
            is_local_lan,
            local_cand.map(|c| c.candidate_type),
            remote_cand.map(|c| c.candidate_type),
            local_cand.and_then(|c| c.address.as_deref()),
            remote_cand.and_then(|c| c.address.as_deref()),
        );

        let total_bytes = pair.bytes_sent.saturating_add(pair.bytes_received);

        let mut guard = inner.lock().await;
        let mut quota_event: Option<CoreEvent> = None;
        let cap_mb = guard.relay_cap_mb;
        if next_path == ConnectionPath::Relay && prev_bytes > 0 && total_bytes > prev_bytes {
            let delta = total_bytes - prev_bytes;
            if guard.relay_budget.add_bytes_today(delta).is_ok() {
                quota_event = Some(CoreEvent::RelayQuotaUpdated {
                    remaining_mb: guard.relay_budget.remaining_mb(cap_mb),
                    cap_mb,
                });
            }
        }
        let mut path_changed_event: Option<CoreEvent> = None;
        if let Some(session) = guard.sessions.get_mut(&peer_id) {
            if session.path != next_path {
                session.path = next_path;
                if session.connected_emitted {
                    path_changed_event = Some(CoreEvent::PeerPathUpdated {
                        peer_id: peer_id.clone(),
                        path: next_path,
                    });
                }
            }
            if next_path == ConnectionPath::Relay {
                session.last_pair_bytes = total_bytes;
            }
        }
        if let Some(ev) = path_changed_event {
            let _ = guard.events_tx.send(ev);
        }
        if let Some(ev) = quota_event {
            let _ = guard.events_tx.send(ev);
        }
    }
}
