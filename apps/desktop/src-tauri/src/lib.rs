#[cfg(target_os = "android")]
pub mod android_bridge;
pub mod clipboard_codec;
pub mod clipboard_concealed;
pub mod clipboard_sync;
pub mod commands;
pub mod events;
pub mod state;
#[cfg(desktop)]
pub mod tray;

use std::sync::Arc;

use klipdrop_core::protocol::{generate_room_code, PeerOs};
use klipdrop_core::{CoreCommand, KdpEngine, KdpEngineConfig};
use tauri::{Manager, WindowEvent};
use tokio::sync::RwLock;

use crate::clipboard_sync::{
    ClipboardSyncController, TauriClipboardBackend, TauriNotificationBackend,
};
use crate::events::spawn_core_event_bridge;
use crate::state::{
    default_klipdrop_download_dir, detect_hostname, load_settings, DesktopState, RuntimeSnapshot,
};
#[cfg(desktop)]
use crate::tray::setup_tray;

const fn current_peer_os() -> PeerOs {
    #[cfg(target_os = "windows")]
    {
        PeerOs::Windows
    }
    #[cfg(target_os = "macos")]
    {
        PeerOs::Macos
    }
    #[cfg(target_os = "linux")]
    {
        PeerOs::Linux
    }
    #[cfg(target_os = "android")]
    {
        PeerOs::Android
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "linux",
        target_os = "android"
    )))]
    {
        PeerOs::Linux
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(mobile)]
    {
        builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    }

    #[cfg(target_os = "android")]
    {
        builder = builder.plugin(android_bridge::init());
    }

    builder
        .setup(|app| {
            let app_handle = app.handle().clone();
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("failed to resolve app data dir: {e}"))?;
            let default_dl = default_klipdrop_download_dir();
            let os = current_peer_os();

            let (settings, engine_handle) = tauri::async_runtime::block_on(async {
                let device_name = detect_hostname(os).await;
                let settings = load_settings(&data_dir, default_dl).await;
                let _ = tokio::fs::create_dir_all(&settings.download_dir).await;

                let mut config = KdpEngineConfig::new(
                    data_dir.clone(),
                    settings.download_dir.clone(),
                    device_name.clone(),
                    os,
                );
                config.default_policy = settings.duplicate_policy;
                config.enable_mdns = true;
                config.peer_options.allow_http_lan_fallback = true;

                let handle = KdpEngine::start(config)
                    .await
                    .map_err(|e| format!("failed to start KdpEngine: {e}"))?;

                if settings.direct_only_large_files {
                    let _ = handle
                        .cmd_tx
                        .send(CoreCommand::SetRelayPolicy {
                            direct_only_large_files: true,
                        })
                        .await;
                }

                Ok::<_, String>((settings, handle))
            })?;

            let clipboard_sync = Arc::new(ClipboardSyncController::new(
                settings.clipboard_paused,
                settings.copy_received_images,
            ));
            let _cb_backend = TauriClipboardBackend::new(app_handle.clone(), clipboard_sync.clone());
            let _notif_backend = TauriNotificationBackend::new(app_handle.clone());

            let initial_room = generate_room_code();
            #[cfg(desktop)]
            let pause_item = setup_tray(app, settings.clipboard_paused)?;

            let event_rx = engine_handle.subscribe();
            let cmd_tx = engine_handle.cmd_tx.clone();
            let identity = engine_handle.identity.clone();
            eprintln!(
                "[klipdrop] desktop started device_id={} device_name={} os={:?}",
                identity.device_id, identity.device_name, os
            );

            let desktop_state = DesktopState {
                data_dir,
                identity: identity.clone(),
                cmd_tx: cmd_tx.clone(),
                clipboard_sync: clipboard_sync.clone(),
                runtime: RwLock::new(RuntimeSnapshot::new(initial_room, settings)),
                #[cfg(desktop)]
                tray_pause_item: std::sync::Mutex::new(Some(pause_item)),
            };
            drop(engine_handle);

            app.manage(desktop_state);

            #[cfg(target_os = "android")]
            android_bridge::set_app_handle(app_handle.clone());

            #[cfg(desktop)]
            clipboard_sync
                .clone()
                .spawn_poller(app_handle.clone(), cmd_tx, identity.device_name);

            spawn_core_event_bridge(app_handle, event_rx);

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_desktop_bootstrap,
            commands::join_room,
            commands::send_clipboard_text,
            commands::send_clipboard_image,
            commands::copy_item,
            commands::reveal_sensitive_item,
            commands::offer_files,
            commands::respond_file_offer,
            commands::cancel_transfer,
            commands::set_duplicate_policy,
            commands::set_relay_policy,
            commands::set_host_guest_drop_enabled,
            commands::set_device_trusted,
            commands::set_clipboard_paused,
            commands::set_copy_received_images,
            commands::pick_download_folder,
            commands::pick_files,
            commands::open_save_folder,
            commands::open_file_in_folder,
            commands::open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running KlipDrop desktop application");
}
