use std::path::PathBuf;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use klipdrop_core::protocol::{
    normalize_room_code, ClipboardKind, DuplicatePolicy,
};
use klipdrop_core::CoreCommand;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

use crate::state::{
    save_settings, DesktopBootstrapDto, DesktopIdentityDto, DesktopPeer, DesktopState,
    DesktopUiEvent,
};
use crate::tray::pause_menu_label;

pub fn is_allowed_external_url(url: &str) -> bool {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://"))
        && !trimmed.chars().any(char::is_control)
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
    {
        let mut rt = state.runtime.write().await;
        rt.room_code = normalized.clone();
        rt.guest_mode = guest_mode;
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

#[tauri::command]
pub async fn send_clipboard_text(
    state: State<'_, DesktopState>,
    text: String,
    kind: ClipboardKind,
    sensitive: bool,
) -> Result<(), String> {
    if state.clipboard_sync.is_paused() {
        return Err("clipboard sync is paused".to_owned());
    }
    state.clipboard_sync.suppress_text(&text);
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

#[tauri::command]
pub async fn send_clipboard_image(
    state: State<'_, DesktopState>,
    image_base64: String,
    mime: String,
) -> Result<(), String> {
    if state.clipboard_sync.is_paused() {
        return Err("clipboard sync is paused".to_owned());
    }
    let bytes = STANDARD
        .decode(image_base64.trim())
        .map_err(|e| format!("invalid base64 image payload: {e}"))?;
    state.clipboard_sync.suppress_image_png(&bytes);
    state
        .cmd_tx
        .send(CoreCommand::SendClipboard {
            kind: ClipboardKind::Image,
            mime: if mime.is_empty() {
                "image/png".to_owned()
            } else {
                mime
            },
            text: None,
            image_bytes: Some(bytes),
            sensitive: false,
        })
        .await
        .map_err(|e| format!("failed to send clipboard image: {e}"))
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
pub async fn set_download_dir(
    state: State<'_, DesktopState>,
    app: AppHandle,
    dir_path: String,
) -> Result<String, String> {
    let trimmed = dir_path.trim();
    if trimmed.is_empty() {
        return Err("download folder cannot be empty".to_owned());
    }
    let pb = PathBuf::from(trimmed);
    tokio::fs::create_dir_all(&pb)
        .await
        .map_err(|e| format!("cannot create download folder: {e}"))?;
    let canonical = tokio::fs::canonicalize(&pb).await.unwrap_or(pb);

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

    let (tx, rx) = oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose KlipDrop Save Folder")
        .set_directory(current_dir)
        .pick_folder(move |picked| {
            let _ = tx.send(picked.and_then(|fp| fp.into_path().ok()));
        });

    let picked = rx
        .await
        .map_err(|_| "folder picker canceled".to_owned())?;
    let Some(path) = picked else {
        return Ok(None);
    };
    let updated = set_download_dir(state, app, path.to_string_lossy().into_owned()).await?;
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
pub async fn open_file_in_folder(
    state: State<'_, DesktopState>,
    app: AppHandle,
    path: Option<String>,
) -> Result<(), String> {
    let target = match path.map(|p| p.trim().to_owned()).filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => {
            let rt = state.runtime.read().await;
            rt.settings.download_dir.clone()
        }
    };

    if !tokio::fs::try_exists(&target)
        .await
        .map_err(|e| format!("failed to inspect path: {e}"))?
    {
        return Err(format!("path does not exist: {}", target.display()));
    }

    let meta = tokio::fs::metadata(&target)
        .await
        .map_err(|e| format!("failed to stat path: {e}"))?;
    let is_dir = meta.is_dir();

    tokio::task::spawn_blocking(move || {
        if is_dir {
            app.opener()
                .open_path(target.to_string_lossy(), None::<&str>)
                .map_err(|e| e.to_string())
        } else {
            app.opener()
                .reveal_item_in_dir(&target)
                .map_err(|e| e.to_string())
        }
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
        assert!(!is_allowed_external_url("javascript:alert(1)"));
        assert!(!is_allowed_external_url("data:text/html,hello"));
        assert!(!is_allowed_external_url("https://evil.test\nrm -rf /"));
    }
}
