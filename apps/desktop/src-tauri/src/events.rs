use std::time::Instant;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use klipdrop_core::protocol::{FileAckStatus, RELAY_DAILY_LIMIT_MB};
use klipdrop_core::CoreEvent;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::broadcast;

use crate::state::{
    DesktopPeer, DesktopState, DesktopUiEvent, StoredClipboardItem, SENSITIVE_ITEM_TTL,
};

fn sync_android_foreground_service(app: &AppHandle, connected_count: usize, room_code: &str) {
    #[cfg(target_os = "android")]
    crate::android_bridge::sync_foreground_service(app, connected_count, room_code);
    #[cfg(not(target_os = "android"))]
    let _ = (app, connected_count, room_code);
}

pub fn spawn_core_event_bridge(app: AppHandle, mut rx: broadcast::Receiver<CoreEvent>) {
    tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(ev) => handle_core_event(&app, ev).await,
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

async fn upsert_desktop_peer(
    app: &AppHandle,
    state: &DesktopState,
    peer: DesktopPeer,
    connected: bool,
) {
    state.runtime.write().await.peers.insert(peer.id.clone(), peer.clone());
    let ev = if connected {
        DesktopUiEvent::PeerConnected { peer }
    } else {
        DesktopUiEvent::PeerJoined { peer }
    };
    let _ = app.emit("klipdrop://event", ev);
}

async fn handle_core_event(app: &AppHandle, ev: CoreEvent) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };

    match ev {
        CoreEvent::RoomReady { room_code } => {
            let (connected_count, stopped) = {
                let mut rt = state.runtime.write().await;
                rt.room_code = room_code.clone();
                (rt.peers.len(), rt.foreground_service_stopped_by_user)
            };
            if !stopped {
                sync_android_foreground_service(app, connected_count, &room_code);
            }
            let _ = app.emit("klipdrop://event", DesktopUiEvent::RoomReady { room_code });
        }
        CoreEvent::PeerDiscoveredLan(_) => {}
        CoreEvent::PeerJoined {
            peer_id,
            device_name,
            os,
            public_key,
            path,
            trusted,
            is_guest,
        } => {
            upsert_desktop_peer(
                app,
                &state,
                DesktopPeer {
                    id: peer_id,
                    name: device_name,
                    os,
                    public_key,
                    path,
                    trusted,
                    is_guest,
                },
                false,
            )
            .await;
        }
        CoreEvent::PeerConnected {
            peer_id,
            device_name,
            os,
            public_key,
            path,
            trusted,
            is_guest,
        } => {
            upsert_desktop_peer(
                app,
                &state,
                DesktopPeer {
                    id: peer_id,
                    name: device_name,
                    os,
                    public_key,
                    path,
                    trusted,
                    is_guest,
                },
                true,
            )
            .await;
            let (connected_count, room_code) = {
                let mut rt = state.runtime.write().await;
                rt.foreground_service_stopped_by_user = false;
                (rt.peers.len(), rt.room_code.clone())
            };
            sync_android_foreground_service(app, connected_count, &room_code);
        }
        CoreEvent::PeerPathUpdated { peer_id, path } => {
            if let Some(peer) = state.runtime.write().await.peers.get_mut(&peer_id) {
                peer.path = path;
            }
            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::PeerPathUpdated { peer_id, path },
            );
        }
        CoreEvent::PeerDisconnected { peer_id } => {
            let (connected_count, room_code, stopped) = {
                let mut rt = state.runtime.write().await;
                rt.peers.remove(&peer_id);
                (
                    rt.peers.len(),
                    rt.room_code.clone(),
                    rt.foreground_service_stopped_by_user,
                )
            };
            if !stopped {
                sync_android_foreground_service(app, connected_count, &room_code);
            }
            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::PeerDisconnected { peer_id },
            );
        }
        CoreEvent::ClipboardReceived {
            peer_id,
            device_name,
            path,
            item_id,
            kind,
            mime,
            text,
            image_bytes,
            sha256: _,
            sensitive,
            created_at,
        } => {
            let is_guest_mode = state.runtime.read().await.guest_mode;
            if is_guest_mode || state.clipboard_sync.is_paused() {
                return;
            }

            if let Err(err) = state
                .clipboard_sync
                .apply_remote_clip(
                    app,
                    Some(&item_id),
                    kind,
                    text.as_deref(),
                    image_bytes.as_deref(),
                    sensitive,
                )
                .await
            {
                tracing::warn!("failed to apply remote clip to OS clipboard: {err}");
            }

            let image_bytes_len = image_bytes.as_ref().map(|b| b.len()).unwrap_or(0);
            let image_base64 = image_bytes.as_ref().map(|b| STANDARD.encode(b));

            state.runtime.write().await.store_clipboard_item(
                item_id.clone(),
                StoredClipboardItem {
                    kind,
                    text: text.clone(),
                    image_png: image_bytes,
                    sensitive,
                    created_at: Instant::now(),
                },
            );
            if sensitive {
                let app_cleanup = app.clone();
                let id_cleanup = item_id.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(SENSITIVE_ITEM_TTL).await;
                    if let Some(st) = app_cleanup.try_state::<DesktopState>() {
                        let mut rt = st.runtime.write().await;
                        rt.clipboard_items.remove(&id_cleanup);
                        rt.prune_expired_sensitive(Instant::now());
                    }
                });
            }

            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::ClipboardReceived {
                    item_id,
                    kind,
                    mime,
                    text: if sensitive { None } else { text },
                    image_base64,
                    image_bytes_len,
                    peer_id,
                    device_name,
                    path,
                    sensitive,
                    masked: sensitive,
                    created_at,
                    is_local: false,
                },
            );
        }
        CoreEvent::FileOfferReceived {
            peer_id,
            device_name,
            transfer_id,
            batch_id,
            rel_path,
            size,
            sha256,
            is_guest,
        } => {
            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::FileOfferReceived {
                    peer_id,
                    device_name,
                    transfer_id,
                    batch_id,
                    rel_path,
                    size,
                    sha256,
                    is_guest,
                },
            );
        }
        CoreEvent::TransferStarted {
            peer_id,
            transfer_id,
            rel_path,
            total_bytes,
            outgoing,
        } => {
            if outgoing {
                state
                    .runtime
                    .write()
                    .await
                    .outgoing_transfers
                    .insert(transfer_id);
            }
            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::TransferStarted {
                    peer_id,
                    transfer_id,
                    rel_path,
                    total_bytes,
                    outgoing,
                },
            );
        }
        CoreEvent::TransferProgress {
            peer_id,
            transfer_id,
            rel_path,
            bytes_transferred,
            total_bytes,
        } => {
            let outgoing = state
                .runtime
                .read()
                .await
                .outgoing_transfers
                .contains(&transfer_id);
            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::TransferProgress {
                    peer_id,
                    transfer_id,
                    rel_path,
                    bytes_transferred,
                    total_bytes,
                    outgoing,
                },
            );
        }
        CoreEvent::TransferFinished {
            peer_id,
            transfer_id,
            rel_path,
            status,
            saved_path,
        } => {
            let outgoing = {
                let mut rt = state.runtime.write().await;
                let was_out = rt.outgoing_transfers.remove(&transfer_id);
                if let Some(ref sp) = saved_path {
                    rt.saved_paths.insert(transfer_id, sp.clone());
                }
                was_out
            };

            if !outgoing && status == FileAckStatus::VerifiedSha256 {
                if let Some(ref sp) = saved_path {
                    let folder = sp
                        .parent()
                        .map(|p| p.display().to_string())
                        .unwrap_or_default();
                    let body = if folder.is_empty() {
                        format!("{rel_path} saved")
                    } else {
                        format!("{rel_path} saved to {folder}")
                    };
                    let _ = app
                        .notification()
                        .builder()
                        .title("KlipDrop · File Received")
                        .body(body)
                        .show();
                }
            }

            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::TransferFinished {
                    peer_id,
                    transfer_id,
                    rel_path,
                    status,
                    saved_path: saved_path.map(|p| p.to_string_lossy().into_owned()),
                    outgoing,
                },
            );
        }
        CoreEvent::RelayQuotaUpdated {
            remaining_mb,
            cap_mb,
        } => {
            {
                let mut rt = state.runtime.write().await;
                rt.relay_remaining_mb = remaining_mb;
                rt.relay_cap_mb = if cap_mb > 0 {
                    cap_mb
                } else {
                    RELAY_DAILY_LIMIT_MB
                };
            }
            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::RelayQuotaUpdated {
                    remaining_mb,
                    cap_mb,
                },
            );
        }
        CoreEvent::GuestDropModeUpdated {
            peer_id,
            enabled,
            max_files,
            max_total_bytes,
            clipboard_visible,
        } => {
            let _ = app.emit(
                "klipdrop://event",
                DesktopUiEvent::GuestDropModeUpdated {
                    peer_id,
                    enabled,
                    max_files,
                    max_total_bytes,
                    clipboard_visible,
                },
            );
        }
        CoreEvent::Notice(message) => {
            let _ = app.emit("klipdrop://event", DesktopUiEvent::Notice { message });
        }
        CoreEvent::Error(message) => {
            let _ = app.emit("klipdrop://event", DesktopUiEvent::Error { message });
        }
    }
}
