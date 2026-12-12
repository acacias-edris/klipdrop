use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use klipdrop_core::identity::LocalIdentity;
use klipdrop_core::protocol::{
    ClipboardKind, ConnectionPath, DuplicatePolicy, FileAckStatus, PeerOs, RELAY_DAILY_LIMIT_MB,
};
use klipdrop_core::CoreCommand;
use serde::{Deserialize, Serialize};
#[cfg(desktop)]
use tauri::menu::MenuItem;
#[cfg(desktop)]
use tauri::Wry;
use tokio::sync::{mpsc, RwLock};

use crate::clipboard_sync::ClipboardSyncController;

const SETTINGS_FILE: &str = "desktop_settings.json";

fn default_copy_received_images() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub download_dir: PathBuf,
    pub duplicate_policy: DuplicatePolicy,
    pub direct_only_large_files: bool,
    pub clipboard_paused: bool,
    #[serde(default = "default_copy_received_images")]
    pub copy_received_images: bool,
}

impl DesktopSettings {
    pub fn with_default_download_dir(download_dir: PathBuf) -> Self {
        Self {
            download_dir,
            duplicate_policy: DuplicatePolicy::Rename,
            direct_only_large_files: false,
            clipboard_paused: false,
            copy_received_images: true,
        }
    }
}

pub async fn load_settings(data_dir: &Path, default_download_dir: PathBuf) -> DesktopSettings {
    let path = data_dir.join(SETTINGS_FILE);
    match tokio::fs::read_to_string(&path).await {
        Ok(raw) if !raw.trim().is_empty() => {
            serde_json::from_str::<DesktopSettings>(&raw)
                .unwrap_or_else(|_| DesktopSettings::with_default_download_dir(default_download_dir))
        }
        _ => DesktopSettings::with_default_download_dir(default_download_dir),
    }
}

pub async fn save_settings(data_dir: &Path, settings: &DesktopSettings) -> Result<(), String> {
    tokio::fs::create_dir_all(data_dir)
        .await
        .map_err(|e| format!("failed to create data dir: {e}"))?;
    let path = data_dir.join(SETTINGS_FILE);
    let tmp = data_dir.join(format!("{SETTINGS_FILE}.{}.tmp", uuid::Uuid::new_v4()));
    let json = serde_json::to_vec_pretty(settings)
        .map_err(|e| format!("failed to serialize settings: {e}"))?;
    tokio::fs::write(&tmp, json)
        .await
        .map_err(|e| format!("failed to write temp settings: {e}"))?;
    tokio::fs::rename(&tmp, &path)
        .await
        .map_err(|e| format!("failed to persist settings: {e}"))?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPeer {
    pub id: String,
    pub name: String,
    pub os: PeerOs,
    pub public_key: String,
    pub path: ConnectionPath,
    pub trusted: bool,
    pub is_guest: bool,
}

pub const SENSITIVE_ITEM_TTL: Duration = Duration::from_secs(60);
const MAX_STORED_CLIPBOARD_ITEMS: usize = 64;

#[derive(Debug, Clone)]
pub struct StoredClipboardItem {
    pub kind: ClipboardKind,
    pub text: Option<String>,
    pub image_png: Option<Vec<u8>>,
    pub sensitive: bool,
    pub created_at: Instant,
}

#[derive(Debug)]
pub struct RuntimeSnapshot {
    pub room_code: String,
    pub guest_mode: bool,
    pub foreground_service_stopped_by_user: bool,
    pub settings: DesktopSettings,
    pub relay_remaining_mb: u64,
    pub relay_cap_mb: u64,
    pub peers: HashMap<String, DesktopPeer>,
    pub outgoing_transfers: HashSet<u32>,
    pub saved_paths: HashMap<u32, PathBuf>,
    pub clipboard_items: HashMap<String, StoredClipboardItem>,
    pub clipboard_order: VecDeque<String>,
}

impl RuntimeSnapshot {
    pub fn new(room_code: String, settings: DesktopSettings) -> Self {
        Self {
            room_code,
            guest_mode: false,
            foreground_service_stopped_by_user: false,
            settings,
            relay_remaining_mb: RELAY_DAILY_LIMIT_MB,
            relay_cap_mb: RELAY_DAILY_LIMIT_MB,
            peers: HashMap::new(),
            outgoing_transfers: HashSet::new(),
            saved_paths: HashMap::new(),
            clipboard_items: HashMap::new(),
            clipboard_order: VecDeque::new(),
        }
    }

    pub fn prune_expired_sensitive(&mut self, now: Instant) {
        self.clipboard_items.retain(|_, item| {
            !item.sensitive || now.duration_since(item.created_at) < SENSITIVE_ITEM_TTL
        });
        self.clipboard_order
            .retain(|id| self.clipboard_items.contains_key(id));
    }

    pub fn store_clipboard_item(&mut self, item_id: String, item: StoredClipboardItem) {
        let now = Instant::now();
        self.prune_expired_sensitive(now);
        if !self.clipboard_items.contains_key(&item_id) {
            self.clipboard_order.push_back(item_id.clone());
        }
        self.clipboard_items.insert(item_id, item);
        while self.clipboard_order.len() > MAX_STORED_CLIPBOARD_ITEMS {
            if let Some(oldest) = self.clipboard_order.pop_front() {
                self.clipboard_items.remove(&oldest);
            }
        }
    }

    pub fn get_clipboard_item(&mut self, item_id: &str) -> Option<StoredClipboardItem> {
        self.prune_expired_sensitive(Instant::now());
        self.clipboard_items.get(item_id).cloned()
    }
}

pub struct DesktopState {
    pub data_dir: PathBuf,
    pub identity: LocalIdentity,
    pub cmd_tx: mpsc::Sender<CoreCommand>,
    pub clipboard_sync: Arc<ClipboardSyncController>,
    pub runtime: RwLock<RuntimeSnapshot>,
    #[cfg(desktop)]
    pub tray_pause_item: std::sync::Mutex<Option<MenuItem<Wry>>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopIdentityDto {
    pub device_id: String,
    pub device_name: String,
    pub os: PeerOs,
    pub public_key_b64_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBootstrapDto {
    pub identity: DesktopIdentityDto,
    pub room_code: String,
    pub guest_mode: bool,
    pub clipboard_paused: bool,
    pub copy_received_images: bool,
    pub download_dir: String,
    pub duplicate_policy: DuplicatePolicy,
    pub direct_only_large_files: bool,
    pub relay_remaining_mb: u64,
    pub relay_cap_mb: u64,
    pub peers: Vec<DesktopPeer>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DesktopUiEvent {
    #[serde(rename_all = "camelCase")]
    RoomReady {
        room_code: String,
    },
    #[serde(rename_all = "camelCase")]
    PeerJoined {
        peer: DesktopPeer,
    },
    #[serde(rename_all = "camelCase")]
    PeerConnected {
        peer: DesktopPeer,
    },
    #[serde(rename_all = "camelCase")]
    PeerPathUpdated {
        peer_id: String,
        path: ConnectionPath,
    },
    #[serde(rename_all = "camelCase")]
    PeerDisconnected {
        peer_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ClipboardReceived {
        item_id: String,
        kind: ClipboardKind,
        mime: String,
        text: Option<String>,
        image_base64: Option<String>,
        image_bytes_len: usize,
        peer_id: String,
        device_name: String,
        path: ConnectionPath,
        sensitive: bool,
        masked: bool,
        created_at: u64,
        is_local: bool,
    },
    #[serde(rename_all = "camelCase")]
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
    #[serde(rename_all = "camelCase")]
    TransferStarted {
        peer_id: String,
        transfer_id: u32,
        rel_path: String,
        total_bytes: u64,
        outgoing: bool,
    },
    #[serde(rename_all = "camelCase")]
    TransferProgress {
        peer_id: String,
        transfer_id: u32,
        rel_path: String,
        bytes_transferred: u64,
        total_bytes: u64,
        outgoing: bool,
    },
    #[serde(rename_all = "camelCase")]
    TransferFinished {
        peer_id: String,
        transfer_id: u32,
        rel_path: String,
        status: FileAckStatus,
        saved_path: Option<String>,
        outgoing: bool,
    },
    #[serde(rename_all = "camelCase")]
    RelayQuotaUpdated {
        remaining_mb: u64,
        cap_mb: u64,
    },
    #[serde(rename_all = "camelCase")]
    GuestDropModeUpdated {
        peer_id: String,
        enabled: bool,
        max_files: u32,
        max_total_bytes: u64,
        clipboard_visible: bool,
    },
    #[serde(rename_all = "camelCase")]
    ClipboardPausedChanged {
        paused: bool,
    },
    #[serde(rename_all = "camelCase")]
    CopyReceivedImagesChanged {
        enabled: bool,
    },
    #[serde(rename_all = "camelCase")]
    DownloadDirChanged {
        download_dir: String,
    },
    #[serde(rename_all = "camelCase")]
    Notice {
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        message: String,
    },
}

pub fn default_klipdrop_download_dir() -> PathBuf {
    let base = dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("KlipDrop")
}

pub async fn detect_hostname(os: PeerOs) -> String {
    if let Ok(name) = std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")) {
        let trimmed = name.trim();
        if !trimmed.is_empty()
            && !(os == PeerOs::Android && trimmed.eq_ignore_ascii_case("localhost"))
        {
            return trimmed.to_owned();
        }
    }
    if let Ok(raw) = tokio::fs::read_to_string("/etc/hostname").await {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    match os {
        PeerOs::Windows => "Windows-Desktop".to_owned(),
        PeerOs::Macos => "Mac-Desktop".to_owned(),
        PeerOs::Linux => "Linux-Desktop".to_owned(),
        PeerOs::Android => "Android-Phone".to_owned(),
        _ => "KlipDrop-Desktop".to_owned(),
    }
}

pub struct TauriStorageBackend {
    data_dir: PathBuf,
    download_dir: PathBuf,
}

impl TauriStorageBackend {
    pub fn new(data_dir: PathBuf, download_dir: PathBuf) -> Self {
        Self {
            data_dir,
            download_dir,
        }
    }
}

impl klipdrop_core::StorageBackend for TauriStorageBackend {
    fn default_download_dir(&self) -> PathBuf {
        self.download_dir.clone()
    }

    fn data_dir(&self) -> PathBuf {
        self.data_dir.clone()
    }

    fn mark_downloaded(&self, path: &Path) {
        klipdrop_core::mark_downloaded_platform(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn settings_async_save_and_load_round_trip() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let default_dl = dir.path().join("Downloads/KlipDrop");
        let loaded_default = load_settings(dir.path(), default_dl.clone()).await;
        assert_eq!(loaded_default.download_dir, default_dl);
        assert_eq!(loaded_default.duplicate_policy, DuplicatePolicy::Rename);
        assert!(!loaded_default.clipboard_paused);

        let custom_dl = dir.path().join("CustomDrop");
        let updated = DesktopSettings {
            download_dir: custom_dl.clone(),
            duplicate_policy: DuplicatePolicy::Overwrite,
            direct_only_large_files: true,
            clipboard_paused: true,
            copy_received_images: false,
        };
        save_settings(dir.path(), &updated).await.expect("save settings");

        let reloaded = load_settings(dir.path(), default_dl).await;
        assert_eq!(reloaded.download_dir, custom_dl);
        assert_eq!(reloaded.duplicate_policy, DuplicatePolicy::Overwrite);
        assert!(reloaded.direct_only_large_files);
        assert!(reloaded.clipboard_paused);
        assert!(!reloaded.copy_received_images);
    }
}
