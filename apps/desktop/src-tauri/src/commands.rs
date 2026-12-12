use std::path::PathBuf;
use std::time::Instant;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use klipdrop_core::protocol::{
    normalize_room_code, ClipboardKind, DuplicatePolicy,
};
use klipdrop_core::CoreCommand;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

use crate::state::{
    save_settings, DesktopBootstrapDto, DesktopIdentityDto, DesktopPeer, DesktopState,
    DesktopUiEvent, StoredClipboardItem, SENSITIVE_ITEM_TTL,
};
#[cfg(desktop)]
use crate::tray::pause_menu_label;

pub fn is_allowed_external_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return false;
    }
    let rest = if let Some(r) = trimmed.strip_prefix("https://").or_else(|| {
        trimmed
            .get(..8)
            .filter(|p| p.eq_ignore_ascii_case("https://"))
            .map(|_| &trimmed[8..])
    }) {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://").or_else(|| {
        trimmed
            .get(..7)
            .filter(|p| p.eq_ignore_ascii_case("http://"))
            .map(|_| &trimmed[7..])
    }) {
        r
    } else {
        return false;
    };
    if rest.starts_with('/') || rest.starts_with('\\') {
        return false;
    }
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "https")
        && parsed.host_str().is_some_and(|h| !h.is_empty())
}

#[tauri::command]
pub async fn get_desktop_bootstrap(
    state: State<'_, DesktopState>,
) -> Result<DesktopBootstrapDto, String> {
    let rt = state.runtime.read().await;
    let mut peers: Vec<DesktopPeer> = rt.peers.values().cloned().collect();
    peers.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(DesktopBootstrapDto {
        identity: DesktopIdentityDto {
            device_id: state.identity.device_id.clone(),
            device_name: state.identity.device_name.clone(),
            os: state.identity.os,
            public_key_b64_url: state.identity.public_key_b64url.clone(),
        },
        room_code: rt.room_code.clone(),
        guest_mode: rt.guest_mode,
        clipboard_paused: state.clipboard_sync.is_paused(),
        copy_received_images: rt.settings.copy_received_images,
        download_dir: rt.settings.download_dir.to_string_lossy().into_owned(),
        duplicate_policy: rt.settings.duplicate_policy,
        direct_only_large_files: rt.settings.direct_only_large_files,
        relay_remaining_mb: rt.relay_remaining_mb,
        relay_cap_mb: rt.relay_cap_mb,
        peers,
    })
}

#[tauri::command]
pub async fn join_room(
    state: State<'_, DesktopState>,
    room_code: String,
    guest_mode: bool,
    ws_base: String,
    http_base: String,
) -> Result<String, String> {
    let normalized = normalize_room_code(&room_code);
    if normalized.is_empty() {
        return Err("invalid room code".to_owned());
    }
    eprintln!(
        "[klipdrop] tauri command join_room room={normalized} guest={guest_mode} ws_base={ws_base} http_base={http_base}"
    );
    {
        let mut rt = state.runtime.write().await;
        rt.room_code = normalized.clone();
        rt.guest_mode = guest_mode;
        rt.foreground_service_stopped_by_user = false;
        rt.peers.clear();
    }
    state
        .cmd_tx
        .send(CoreCommand::JoinRoom {
            room_code: normalized.clone(),
            ws_base,
            http_base,
            guest_mode,
        })
        .await
        .map_err(|e| format!("engine command failed: {e}"))?;
    Ok(normalized)
}

pub async fn dispatch_local_clipboard_text(
    state: &DesktopState,
    app: &AppHandle,
    text: String,
    kind: ClipboardKind,
    sensitive: bool,
    item_id: Option<String>,
    emit_ui_event: bool,
) -> Result<(), String> {
    if state.clipboard_sync.is_paused() {
        return Err("clipboard sync is paused".to_owned());
    }
    let resolved_id = item_id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| emit_ui_event.then(|| uuid::Uuid::new_v4().to_string()));

    if let Some(ref id) = resolved_id {
        let id = id.clone();
        state.runtime.write().await.store_clipboard_item(
            id.clone(),
            StoredClipboardItem {
                kind,
                text: Some(text.clone()),
                image_png: None,
                sensitive,
                created_at: Instant::now(),
            },
        );
        if sensitive {
            let app_cleanup = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(SENSITIVE_ITEM_TTL).await;
                if let Some(st) = app_cleanup.try_state::<DesktopState>() {
                    let mut rt = st.runtime.write().await;
                    rt.clipboard_items.remove(&id);
                    rt.prune_expired_sensitive(Instant::now());
                }
            });
        }
    }

    state
        .clipboard_sync
        .suppress_text(resolved_id.as_deref(), &text);

    if emit_ui_event {
        let created_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let _ = app.emit(
            "klipdrop://event",
            DesktopUiEvent::ClipboardReceived {
                item_id: resolved_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                kind,
                mime: "text/plain".to_owned(),
                text: if sensitive { None } else { Some(text.clone()) },
                image_base64: None,
                image_bytes_len: 0,
                peer_id: state.identity.device_id.clone(),
                device_name: state.identity.device_name.clone(),
                path: klipdrop_core::protocol::ConnectionPath::Local,
                sensitive,
                masked: sensitive,
                created_at,
                is_local: true,
            },
        );
    }

    state
        .cmd_tx
        .send(CoreCommand::SendClipboard {
            kind,
            mime: "text/plain".to_owned(),
            text: Some(text),
            image_bytes: None,
            sensitive,
        })
        .await
        .map_err(|e| format!("failed to send clipboard text: {e}"))
}

pub async fn dispatch_local_clipboard_image(
    state: &DesktopState,
    app: &AppHandle,
    bytes: Vec<u8>,
    mime: String,
    item_id: Option<String>,
    emit_ui_event: bool,
) -> Result<(), String> {
    if state.clipboard_sync.is_paused() {
        return Err("clipboard sync is paused".to_owned());
    }
    let resolved_mime = if mime.is_empty() {
        "image/png".to_owned()
    } else {
        mime
    };
    let resolved_id = item_id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| emit_ui_event.then(|| uuid::Uuid::new_v4().to_string()));

    if let Some(ref id) = resolved_id {
        state.runtime.write().await.store_clipboard_item(
            id.clone(),
            StoredClipboardItem {
                kind: ClipboardKind::Image,
                text: None,
                image_png: Some(bytes.clone()),
                sensitive: false,
                created_at: Instant::now(),
            },
        );
    }

    state
        .clipboard_sync
        .suppress_image_png(resolved_id.as_deref(), &bytes);

    if emit_ui_event {
        let created_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let image_bytes_len = bytes.len();
        let image_base64 = Some(STANDARD.encode(&bytes));
        let _ = app.emit(
            "klipdrop://event",
            DesktopUiEvent::ClipboardReceived {
                item_id: resolved_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                kind: ClipboardKind::Image,
                mime: resolved_mime.clone(),
                text: None,
                image_base64,
                image_bytes_len,
                peer_id: state.identity.device_id.clone(),
                device_name: state.identity.device_name.clone(),
                path: klipdrop_core::protocol::ConnectionPath::Local,
                sensitive: false,
                masked: false,
                created_at,
                is_local: true,
            },
        );
    }

    state
        .cmd_tx
        .send(CoreCommand::SendClipboard {
            kind: ClipboardKind::Image,
            mime: resolved_mime,
            text: None,
            image_bytes: Some(bytes),
            sensitive: false,
        })
        .await
        .map_err(|e| format!("failed to send clipboard image: {e}"))
}

#[tauri::command]
pub async fn send_clipboard_text(
    state: State<'_, DesktopState>,
    app: AppHandle,
    text: String,
    kind: ClipboardKind,
    sensitive: bool,
    item_id: Option<String>,
) -> Result<(), String> {
    dispatch_local_clipboard_text(&state, &app, text, kind, sensitive, item_id, false).await
}

#[tauri::command]
pub async fn copy_item(
    state: State<'_, DesktopState>,
    app: AppHandle,
    item_id: String,
) -> Result<(), String> {
    let item = {
        let mut rt = state.runtime.write().await;
        rt.get_clipboard_item(&item_id)
    }
    .ok_or_else(|| "clipboard item is no longer available".to_owned())?;

    state
        .clipboard_sync
        .apply_remote_clip(
            &app,
            Some(&item_id),
            item.kind,
            item.text.as_deref(),
            item.image_png.as_deref(),
            item.sensitive,
        )
        .await
}

#[tauri::command]
pub async fn reveal_sensitive_item(
    state: State<'_, DesktopState>,
    item_id: String,
) -> Result<Option<String>, String> {
    let item = {
        let mut rt = state.runtime.write().await;
        rt.get_clipboard_item(&item_id)
    };
    Ok(item.and_then(|i| i.text))
}

#[tauri::command]
pub async fn send_clipboard_image(
    state: State<'_, DesktopState>,
    app: AppHandle,
    image_base64: String,
    mime: String,
    item_id: Option<String>,
) -> Result<(), String> {
    let bytes = STANDARD
        .decode(image_base64.trim())
        .map_err(|e| format!("invalid base64 image payload: {e}"))?;
    dispatch_local_clipboard_image(&state, &app, bytes, mime, item_id, false).await
}

#[tauri::command]
pub async fn offer_files(
    state: State<'_, DesktopState>,
    peer_id: String,
    paths: Vec<String>,
) -> Result<(), String> {
    let files: Vec<PathBuf> = paths
        .into_iter()
        .map(|p| p.trim().to_owned())
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .collect();
    if files.is_empty() {
        return Ok(());
    }
    state
        .cmd_tx
        .send(CoreCommand::OfferFiles { peer_id, files })
        .await
        .map_err(|e| format!("failed to queue files: {e}"))
}

#[tauri::command]
pub async fn respond_file_offer(
    state: State<'_, DesktopState>,
    peer_id: String,
    transfer_id: u32,
    accept: bool,
    policy: Option<DuplicatePolicy>,
) -> Result<(), String> {
    state
        .cmd_tx
        .send(CoreCommand::RespondFileOffer {
            peer_id,
            transfer_id,
            accept,
            policy,
        })
        .await
        .map_err(|e| format!("failed to respond to file offer: {e}"))
}

#[tauri::command]
pub async fn cancel_transfer(
    state: State<'_, DesktopState>,
    transfer_id: u32,
) -> Result<(), String> {
    state
        .cmd_tx
        .send(CoreCommand::CancelTransfer { transfer_id })
        .await
        .map_err(|e| format!("failed to cancel transfer: {e}"))
}

#[tauri::command]
pub async fn set_duplicate_policy(
    state: State<'_, DesktopState>,
    policy: DuplicatePolicy,
) -> Result<(), String> {
    let settings = {
        let mut rt = state.runtime.write().await;
        rt.settings.duplicate_policy = policy;
        rt.settings.clone()
    };
    save_settings(&state.data_dir, &settings).await?;
    state
        .cmd_tx
        .send(CoreCommand::SetDuplicatePolicy(policy))
        .await
        .map_err(|e| format!("failed to set duplicate policy: {e}"))
}

#[tauri::command]
pub async fn set_relay_policy(
    state: State<'_, DesktopState>,
    direct_only_large_files: bool,
) -> Result<(), String> {
    let settings = {
        let mut rt = state.runtime.write().await;
        rt.settings.direct_only_large_files = direct_only_large_files;
        rt.settings.clone()
    };
    save_settings(&state.data_dir, &settings).await?;
    state
        .cmd_tx
        .send(CoreCommand::SetRelayPolicy {
            direct_only_large_files,
        })
        .await
        .map_err(|e| format!("failed to set relay policy: {e}"))
}

#[tauri::command]
pub async fn set_host_guest_drop_enabled(
    state: State<'_, DesktopState>,
    enabled: bool,
) -> Result<(), String> {
    state
        .cmd_tx
        .send(CoreCommand::SetHostGuestDropEnabled(enabled))
        .await
        .map_err(|e| format!("failed to toggle guest drop: {e}"))
}

#[tauri::command]
pub async fn set_device_trusted(
    state: State<'_, DesktopState>,
    public_key: String,
    device_id: String,
    device_name: String,
    trusted: bool,
) -> Result<(), String> {
    {
        let mut rt = state.runtime.write().await;
        if let Some(peer) = rt.peers.get_mut(&device_id) {
            peer.trusted = trusted;
        }
    }
    state
        .cmd_tx
        .send(CoreCommand::SetDeviceTrusted {
            public_key,
            device_id,
            device_name,
            trusted,
        })
        .await
        .map_err(|e| format!("failed to update peer trust: {e}"))
}

#[tauri::command]
pub async fn set_clipboard_paused(
    state: State<'_, DesktopState>,
    app: AppHandle,
    paused: bool,
) -> Result<(), String> {
    state.clipboard_sync.set_paused(paused);
    let settings = {
        let mut rt = state.runtime.write().await;
        rt.settings.clipboard_paused = paused;
        rt.settings.clone()
    };
    #[cfg(desktop)]
    if let Ok(guard) = state.tray_pause_item.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(pause_menu_label(paused));
        }
    }
    save_settings(&state.data_dir, &settings).await?;
    let _ = app.emit(
        "klipdrop://event",
        DesktopUiEvent::ClipboardPausedChanged { paused },
    );
    Ok(())
}

#[tauri::command]
pub async fn set_copy_received_images(
    state: State<'_, DesktopState>,
    app: AppHandle,
    enabled: bool,
) -> Result<(), String> {
    state.clipboard_sync.set_copy_received_images(enabled);
    let settings = {
        let mut rt = state.runtime.write().await;
        rt.settings.copy_received_images = enabled;
        rt.settings.clone()
    };
    save_settings(&state.data_dir, &settings).await?;
    let _ = app.emit(
        "klipdrop://event",
        DesktopUiEvent::CopyReceivedImagesChanged { enabled },
    );
    Ok(())
}

fn validate_safe_save_dir(canonical: &PathBuf) -> Result<(), String> {
    if canonical.parent().is_none() {
        return Err("Refusing filesystem root as save folder".to_owned());
    }

    if let Some(home) = dirs::home_dir() {
        let canonical_home = std::fs::canonicalize(&home).unwrap_or(home);
        if canonical == &canonical_home {
            return Err("Refusing home folder root as save folder; pick a subfolder".to_owned());
        }
        for sensitive_rel in [
            ".config",
            ".ssh",
            ".gnupg",
            ".aws",
            ".kube",
            "Library",
            ".local/share",
        ] {
            let blocked = canonical_home.join(sensitive_rel);
            let canonical_blocked = std::fs::canonicalize(&blocked).unwrap_or(blocked);
            if canonical == &canonical_blocked || canonical.starts_with(&canonical_blocked) {
                return Err(format!(
                    "Refusing sensitive user directory as save folder: {}",
                    canonical.display()
                ));
            }
        }
    }

    for sys_env_dir in [
        dirs::config_dir(),
        dirs::config_local_dir(),
        dirs::executable_dir(),
        std::env::var_os("APPDATA").map(PathBuf::from),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        std::env::var_os("ProgramData").map(PathBuf::from),
        std::env::var_os("SystemRoot").map(PathBuf::from),
    ]
    .into_iter()
    .flatten()
    {
        let canonical_blocked = std::fs::canonicalize(&sys_env_dir).unwrap_or(sys_env_dir);
        if canonical == &canonical_blocked || canonical.starts_with(&canonical_blocked) {
            return Err(format!(
                "Refusing configuration or system directory as save folder: {}",
                canonical.display()
            ));
        }
    }

    let lower = canonical.to_string_lossy().replace('\\', "/").to_lowercase();
    for forbidden_prefix in [
        "/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/var",
        "/lib",
        "/lib64",
        "/boot",
        "/dev",
        "/proc",
        "/sys",
        "/opt",
        "/system",
        "/library",
        "/applications",
    ] {
        if lower == forbidden_prefix || lower.starts_with(&format!("{forbidden_prefix}/")) {
            return Err(format!(
                "Refusing system directory as save folder: {}",
                canonical.display()
            ));
        }
    }
    if lower.contains("/start menu/programs/startup")
        || lower.ends_with("/windows")
        || lower.contains("/windows/")
        || lower.contains("/program files")
    {
        return Err(format!(
            "Refusing Windows system or Startup folder as save folder: {}",
            canonical.display()
        ));
    }

    Ok(())
}

async fn apply_download_dir(
    state: &DesktopState,
    app: &AppHandle,
    pb: PathBuf,
) -> Result<String, String> {
    tokio::fs::create_dir_all(&pb)
        .await
        .map_err(|e| format!("cannot create download folder: {e}"))?;
    let canonical = tokio::fs::canonicalize(&pb)
        .await
        .map_err(|e| format!("cannot resolve download folder: {e}"))?;

    validate_safe_save_dir(&canonical)?;

    let settings = {
        let mut rt = state.runtime.write().await;
        rt.settings.download_dir = canonical.clone();
        rt.settings.clone()
    };
    save_settings(&state.data_dir, &settings).await?;
    state
        .cmd_tx
        .send(CoreCommand::SetDownloadDir(canonical.clone()))
        .await
        .map_err(|e| format!("failed to update download dir: {e}"))?;

    let formatted = canonical.to_string_lossy().into_owned();
    let _ = app.emit(
        "klipdrop://event",
        DesktopUiEvent::DownloadDirChanged {
            download_dir: formatted.clone(),
        },
    );
    Ok(formatted)
}

#[tauri::command]
pub async fn pick_download_folder(
    state: State<'_, DesktopState>,
    app: AppHandle,
) -> Result<Option<String>, String> {
    let current_dir = {
        let rt = state.runtime.read().await;
        rt.settings.download_dir.clone()
    };

    #[cfg(desktop)]
    let picked = {
        let (tx, rx) = oneshot::channel();
        app.dialog()
            .file()
            .set_title("Choose KlipDrop Save Folder")
            .set_directory(current_dir)
            .pick_folder(move |picked| {
                let _ = tx.send(picked.and_then(|fp| fp.into_path().ok()));
            });

        rx.await
            .map_err(|_| "folder picker canceled".to_owned())?
    };
    #[cfg(not(desktop))]
    let picked: Option<std::path::PathBuf> = if true {
        let _ = current_dir;
        return Err(
            "Custom folder picker is desktop-only; Android uses the default KlipDrop folder."
                .to_owned(),
        );
    } else {
        None
    };
    let Some(path) = picked else {
        return Ok(None);
    };
    let updated = apply_download_dir(&state, &app, path).await?;
    Ok(Some(updated))
}

#[tauri::command]
pub async fn pick_files(app: AppHandle) -> Result<Vec<String>, String> {
    let (tx, rx) = oneshot::channel();
    app.dialog()
        .file()
        .set_title("Select Files to Send")
        .pick_files(move |picked| {
            let out = picked
                .unwrap_or_default()
                .into_iter()
                .filter_map(|fp| fp.into_path().ok())
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            let _ = tx.send(out);
        });

    rx.await.map_err(|_| "file picker canceled".to_owned())
}

#[tauri::command]
pub async fn open_save_folder(
    state: State<'_, DesktopState>,
    app: AppHandle,
) -> Result<(), String> {
    let download_dir = {
        let rt = state.runtime.read().await;
        rt.settings.download_dir.clone()
    };
    tokio::fs::create_dir_all(&download_dir)
        .await
        .map_err(|e| format!("failed to prepare save folder: {e}"))?;
    let canonical = tokio::fs::canonicalize(&download_dir)
        .await
        .map_err(|e| format!("failed to resolve save folder: {e}"))?;
    let meta = tokio::fs::metadata(&canonical)
        .await
        .map_err(|e| format!("failed to stat save folder: {e}"))?;
    if !meta.is_dir() {
        return Err("save folder is not a directory".to_owned());
    }
    tokio::task::spawn_blocking(move || {
        app.opener()
            .open_path(canonical.to_string_lossy(), None::<&str>)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("opener task failed: {e}"))?
}

#[tauri::command]
pub async fn open_file_in_folder(
    state: State<'_, DesktopState>,
    app: AppHandle,
    transfer_id: u32,
) -> Result<(), String> {
    let (saved_path, download_dir) = {
        let rt = state.runtime.read().await;
        (
            rt.saved_paths.get(&transfer_id).cloned(),
            rt.settings.download_dir.clone(),
        )
    };
    let target = saved_path.ok_or_else(|| format!("unknown transfer id {transfer_id}"))?;

    let canonical_base = tokio::fs::canonicalize(&download_dir)
        .await
        .map_err(|e| format!("failed to resolve save folder: {e}"))?;
    let canonical_target = tokio::fs::canonicalize(&target)
        .await
        .map_err(|e| format!("failed to resolve received file: {e}"))?;

    if !canonical_target.starts_with(&canonical_base) {
        return Err("refusing to reveal file outside save folder".to_owned());
    }

    let meta = tokio::fs::symlink_metadata(&canonical_target)
        .await
        .map_err(|e| format!("failed to stat received file: {e}"))?;
    if meta.file_type().is_symlink() || meta.is_dir() {
        return Err("received item is not a regular file".to_owned());
    }

    tokio::task::spawn_blocking(move || {
        app.opener()
            .reveal_item_in_dir(&canonical_target)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("opener task failed: {e}"))?
}

#[tauri::command]
pub async fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    if !is_allowed_external_url(&url) {
        return Err("only http:// and https:// URLs are permitted".to_owned());
    }
    let clean = url.trim().to_owned();
    tokio::task::spawn_blocking(move || {
        app.opener()
            .open_url(clean, None::<&str>)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("open_external_url task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::is_allowed_external_url;

    #[test]
    fn external_url_validation_allows_http_https_only() {
        assert!(is_allowed_external_url("https://klipdrop.app/test"));
        assert!(is_allowed_external_url("http://192.168.1.50:5173"));
        assert!(!is_allowed_external_url("file:///etc/passwd"));
        assert!(!is_allowed_external_url("smb://evil.local/share"));
        assert!(!is_allowed_external_url("ms-msdt:/id"));
        assert!(!is_allowed_external_url("search-ms:query=secret"));
        assert!(!is_allowed_external_url("javascript:alert(1)"));
        assert!(!is_allowed_external_url("data:text/html,hello"));
        assert!(!is_allowed_external_url("http:///no-host"));
        assert!(!is_allowed_external_url("https://evil.test\nrm -rf /"));
    }
}
