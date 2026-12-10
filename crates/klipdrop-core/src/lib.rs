pub mod discovery;
pub mod identity;
pub mod peer;
pub mod protocol;
pub mod transfer;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use thiserror::Error;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;

use crate::discovery::{
    should_dial_lan_peer, DiscoveredLanPeer, DiscoveryEvent, IncomingLanSignal, LanDiscovery,
    LanDiscoveryConfig,
};
use crate::identity::{LocalIdentity, TrustedDeviceStore};
use crate::peer::{PeerManager, PeerRuntimeOptions, RelayBudgetStore};
use crate::protocol::{
    generate_room_code, normalize_room_code, ClipboardKind, ConnectionPath, DuplicatePolicy,
    FileAckStatus, PeerOs, ProtocolError,
};

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("protocol error: {0}")]
    Protocol(#[from] ProtocolError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("WebRTC error: {0}")]
    WebRtc(String),
    #[error("signaling error: {0}")]
    Signaling(String),
    #[error("discovery error: {0}")]
    Discovery(String),
    #[error("identity error: {0}")]
    Identity(String),
    #[error("daily relay cap exceeded")]
    RelayCapExceeded,
    #[error("operation canceled")]
    Canceled,
}

#[async_trait]
pub trait ClipboardBackend: Send + Sync {
    async fn read_text(&self) -> Result<Option<String>, CoreError>;
    async fn write_text(&self, text: &str) -> Result<(), CoreError>;
    async fn write_secret(&self, secret: &str) -> Result<(), CoreError>;
    async fn read_image_png(&self) -> Result<Option<Vec<u8>>, CoreError>;
    async fn write_image_png(&self, png_bytes: &[u8]) -> Result<(), CoreError>;
}

pub trait StorageBackend: Send + Sync {
    fn default_download_dir(&self) -> PathBuf;
    fn data_dir(&self) -> PathBuf;
    fn mark_downloaded(&self, path: &Path) {
        mark_downloaded_platform(path);
    }
}

/// Applies the OS downloaded-file safety marker (Mark-of-the-Web on Windows,
/// quarantine extended attribute on macOS, no-op on Linux) after final rename.
pub fn mark_downloaded_platform(path: &Path) {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::OsString;
        use std::io::Write;
        let mut ads = OsString::from(path.as_os_str());
        ads.push(":Zone.Identifier");
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(ads)
        {
            let _ = f.write_all(b"[ZoneTransfer]\r\nZoneId=3\r\n");
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::time::{SystemTime, UNIX_EPOCH};
        if let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) {
            let secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let value = format!("0081;{secs:x};KlipDrop;");
            let attr_name = b"com.apple.quarantine\0";
            unsafe {
                let _ = libc::setxattr(
                    c_path.as_ptr(),
                    attr_name.as_ptr() as *const libc::c_char,
                    value.as_ptr() as *const libc::c_void,
                    value.len(),
                    0,
                    0,
                );
            }
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = path;
    }
}

pub async fn mark_downloaded_async(path: &Path) {
    let owned = path.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || mark_downloaded_platform(&owned)).await;
}

#[async_trait]
pub trait NotificationBackend: Send + Sync {
    async fn notify_transfer_done(&self, filename: &str, path: &Path) -> Result<(), CoreError>;
    async fn notify_otp(&self, code: &str, app_name: &str) -> Result<(), CoreError>;
}

#[derive(Debug, Clone)]
pub enum CoreCommand {
    CreateRoom {
        room_code: Option<String>,
        ws_base: String,
        http_base: String,
        guest_mode: bool,
    },
    JoinRoom {
        room_code: String,
        ws_base: String,
        http_base: String,
        guest_mode: bool,
    },
    ConnectLanPeer {
        remote_ws_url: String,
        room_code: String,
    },
    LeaveRoom,
    SendClipboard {
        kind: ClipboardKind,
        mime: String,
        text: Option<String>,
        image_bytes: Option<Vec<u8>>,
        sensitive: bool,
    },
    OfferFiles {
        peer_id: String,
        files: Vec<PathBuf>,
    },
    RespondFileOffer {
        peer_id: String,
        transfer_id: u32,
        accept: bool,
        policy: Option<DuplicatePolicy>,
    },
    CancelTransfer {
        transfer_id: u32,
    },
    SetDuplicatePolicy(DuplicatePolicy),
    SetDownloadDir(PathBuf),
    SetRelayPolicy {
        direct_only_large_files: bool,
    },
    SetHostGuestDropEnabled(bool),
    SetDeviceTrusted {
        public_key: String,
        device_id: String,
        device_name: String,
        trusted: bool,
    },
    UnpairDevice {
        public_key: String,
    },
    Shutdown,
}

#[derive(Debug, Clone)]
pub enum CoreEvent {
    RoomReady {
        room_code: String,
    },
    PeerDiscoveredLan(DiscoveredLanPeer),
    PeerJoined {
        peer_id: String,
        device_name: String,
        os: PeerOs,
        public_key: String,
        path: ConnectionPath,
        trusted: bool,
        is_guest: bool,
    },
    PeerConnected {
        peer_id: String,
        device_name: String,
        os: PeerOs,
        public_key: String,
        path: ConnectionPath,
        trusted: bool,
        is_guest: bool,
    },
    PeerPathUpdated {
        peer_id: String,
        path: ConnectionPath,
    },
    PeerDisconnected {
        peer_id: String,
    },
    ClipboardReceived {
        peer_id: String,
        device_name: String,
        path: ConnectionPath,
        item_id: String,
        kind: ClipboardKind,
        mime: String,
        text: Option<String>,
        image_bytes: Option<Vec<u8>>,
        sha256: String,
        sensitive: bool,
        created_at: u64,
    },
    FileOfferReceived {
        peer_id: String,
        device_name: String,
        transfer_id: u32,
        batch_id: String,
        rel_path: String,
        size: u64,
        sha256: String,
        is_guest: bool,
    },
    TransferStarted {
        peer_id: String,
        transfer_id: u32,
        rel_path: String,
        total_bytes: u64,
        outgoing: bool,
    },
    TransferProgress {
        peer_id: String,
        transfer_id: u32,
        rel_path: String,
        bytes_transferred: u64,
        total_bytes: u64,
    },
    TransferFinished {
        peer_id: String,
        transfer_id: u32,
        rel_path: String,
        status: FileAckStatus,
        saved_path: Option<PathBuf>,
    },
    RelayQuotaUpdated {
        remaining_mb: u64,
        cap_mb: u64,
    },
    GuestDropModeUpdated {
        peer_id: String,
        enabled: bool,
        max_files: u32,
        max_total_bytes: u64,
        clipboard_visible: bool,
    },
    Notice(String),
    Error(String),
}

pub struct KdpEngineConfig {
    pub data_dir: PathBuf,
    pub download_dir: PathBuf,
    pub device_name: String,
    pub os: PeerOs,
    pub default_policy: DuplicatePolicy,
    pub enable_mdns: bool,
    pub lan_bind_addr: SocketAddr,
    pub peer_options: PeerRuntimeOptions,
    pub clipboard: Option<Arc<dyn ClipboardBackend>>,
    pub notifications: Option<Arc<dyn NotificationBackend>>,
}

impl KdpEngineConfig {
    pub fn new(
        data_dir: PathBuf,
        download_dir: PathBuf,
        device_name: String,
        os: PeerOs,
    ) -> Self {
        Self {
            data_dir,
            download_dir,
            device_name,
            os,
            default_policy: DuplicatePolicy::Rename,
            enable_mdns: false,
            lan_bind_addr: "0.0.0.0:0".parse().expect("valid loopback addr"),
            peer_options: PeerRuntimeOptions::default(),
            clipboard: None,
            notifications: None,
        }
    }
}

pub struct KdpEngineHandle {
    pub identity: LocalIdentity,
    pub cmd_tx: mpsc::Sender<CoreCommand>,
    pub event_rx: broadcast::Receiver<CoreEvent>,
    events_tx: broadcast::Sender<CoreEvent>,
    task: JoinHandle<()>,
}

impl KdpEngineHandle {
    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.events_tx.subscribe()
    }

    pub async fn shutdown(self) {
        let _ = self.cmd_tx.send(CoreCommand::Shutdown).await;
        let _ = self.task.await;
    }
}

pub struct KdpEngine;

impl KdpEngine {
    pub async fn start(config: KdpEngineConfig) -> Result<KdpEngineHandle, CoreError> {
        let data_dir = config.data_dir.clone();
        let device_name = config.device_name.clone();
        let os = config.os;

        let (identity, trusted_store, relay_budget) = tokio::task::spawn_blocking(move || {
            let identity = LocalIdentity::load_or_create(&data_dir, device_name, os)?;
            let trusted_store = TrustedDeviceStore::load(&data_dir)?;
            let relay_budget = RelayBudgetStore::load(&data_dir)?;
            Ok::<_, CoreError>((identity, trusted_store, relay_budget))
        })
        .await
        .map_err(|e| CoreError::Identity(format!("identity task join failed: {e}")))??;

        let (cmd_tx, mut cmd_rx) = mpsc::channel::<CoreCommand>(64);
        let (events_tx, event_rx) = broadcast::channel::<CoreEvent>(256);

        let mut peer_mgr = PeerManager::new(
            identity.clone(),
            trusted_store,
            relay_budget,
            config.download_dir.clone(),
            config.default_policy,
            events_tx.clone(),
            config.peer_options,
        );

        let (disc_tx, mut disc_rx) = mpsc::channel::<DiscoveryEvent>(32);
        let (lan_in_tx, mut lan_in_rx) = mpsc::channel::<IncomingLanSignal>(16);
        let discovery = if config.enable_mdns {
            Some(
                LanDiscovery::start(
                    LanDiscoveryConfig {
                        bind_addr: config.lan_bind_addr,
                        device_id: identity.device_id.clone(),
                        device_name: identity.device_name.clone(),
                        os: identity.os,
                        public_key_b64url: identity.public_key_b64url.clone(),
                        host_name: None,
                    },
                    disc_tx,
                    lan_in_tx,
                )
                .await?,
            )
        } else {
            None
        };

        let local_id = identity.device_id.clone();
        let events_loop_tx = events_tx.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    maybe_cmd = cmd_rx.recv() => {
                        let Some(cmd) = maybe_cmd else { break; };
                        match cmd {
                            CoreCommand::CreateRoom { room_code, ws_base, http_base, guest_mode } => {
                                let code = room_code
                                    .map(|r| normalize_room_code(&r))
                                    .filter(|r| !r.is_empty())
                                    .unwrap_or_else(generate_room_code);
                                eprintln!("[klipdrop] CoreCommand::CreateRoom room={code} ws_base={ws_base} http_base={http_base} guest={guest_mode}");
                                if let Err(e) = peer_mgr.connect_cloudflare(ws_base, http_base, code, guest_mode).await {
                                    eprintln!("[klipdrop] CreateRoom failed: {e}");
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::JoinRoom { room_code, ws_base, http_base, guest_mode } => {
                                let code = normalize_room_code(&room_code);
                                eprintln!("[klipdrop] CoreCommand::JoinRoom room={code} ws_base={ws_base} http_base={http_base} guest={guest_mode}");
                                if let Err(e) = peer_mgr.connect_cloudflare(ws_base, http_base, code, guest_mode).await {
                                    eprintln!("[klipdrop] JoinRoom failed: {e}");
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::ConnectLanPeer { remote_ws_url, room_code } => {
                                if let Err(e) = peer_mgr.connect_lan_dial(remote_ws_url, room_code).await {
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::LeaveRoom => {
                                peer_mgr.leave_room().await;
                            }
                            CoreCommand::SendClipboard { kind, mime, text, image_bytes, sensitive } => {
                                if let Err(e) = peer_mgr.send_clipboard(kind, mime, text, image_bytes, sensitive).await {
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::OfferFiles { peer_id, files } => {
                                if let Err(e) = peer_mgr.offer_files(&peer_id, files).await {
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::RespondFileOffer { peer_id, transfer_id, accept, policy } => {
                                if let Err(e) = peer_mgr.respond_file_offer(&peer_id, transfer_id, accept, policy).await {
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::CancelTransfer { transfer_id } => {
                                peer_mgr.cancel_transfer(transfer_id).await;
                            }
                            CoreCommand::SetDuplicatePolicy(policy) => {
                                peer_mgr.set_duplicate_policy(policy).await;
                            }
                            CoreCommand::SetDownloadDir(dir) => {
                                peer_mgr.set_download_dir(dir).await;
                            }
                            CoreCommand::SetRelayPolicy { direct_only_large_files } => {
                                if let Err(e) = peer_mgr.set_relay_policy(direct_only_large_files).await {
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::SetHostGuestDropEnabled(enabled) => {
                                peer_mgr.set_host_guest_drop_enabled(enabled).await;
                            }
                            CoreCommand::SetDeviceTrusted { public_key, device_id, device_name, trusted } => {
                                if let Err(e) = peer_mgr.set_device_trusted(public_key, device_id, device_name, trusted).await {
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::UnpairDevice { public_key } => {
                                if let Err(e) = peer_mgr.set_device_trusted(public_key, String::new(), String::new(), false).await {
                                    let _ = events_loop_tx.send(CoreEvent::Error(e.to_string()));
                                }
                            }
                            CoreCommand::Shutdown => break,
                        }
                    }
                    maybe_disc = disc_rx.recv() => {
                        if let Some(DiscoveryEvent::PeerFound(peer)) = maybe_disc {
                            let should_dial = should_dial_lan_peer(&local_id, &peer.device_id);
                            let ws_url = peer.ws_url.clone();
                            let _ = events_loop_tx.send(CoreEvent::PeerDiscoveredLan(peer));
                            if should_dial {
                                let _ = peer_mgr.connect_lan_dial(ws_url, "LAN000".to_owned()).await;
                            }
                        }
                    }
                    maybe_lan = lan_in_rx.recv() => {
                        if let Some(incoming) = maybe_lan {
                            let _ = peer_mgr.accept_lan_signal(incoming, "LAN000".to_owned()).await;
                        }
                    }
                }
            }

            if let Some(disc) = discovery {
                disc.shutdown();
            }
            peer_mgr.shutdown().await;
        });

        Ok(KdpEngineHandle {
            identity,
            cmd_tx,
            event_rx,
            events_tx,
            task,
        })
    }
}
