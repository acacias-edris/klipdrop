use tauri::AppHandle;

#[cfg(target_os = "android")]
mod imp {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use klipdrop_core::CoreCommand;
    use serde::Serialize;
    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Emitter, Manager, Runtime};

    use crate::state::{DesktopState, DesktopUiEvent};

    pub struct AndroidBridgeState<R: Runtime>(pub PluginHandle<R>);

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SyncServiceArgs {
        connected_count: usize,
        room_code: String,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct WriteImagePngArgs {
        png_base64: String,
    }

    #[derive(Serialize)]
    struct RegisterListenerArgs {
        event: &'static str,
        handler: tauri::ipc::Channel<serde_json::Value>,
    }

    pub fn init<R: Runtime>() -> TauriPlugin<R> {
        Builder::new("klipdrop-android")
            .setup(|app, api| {
                let handle =
                    api.register_android_plugin("com.klipdrop.app", "AndroidBridgePlugin")?;
                let handle_for_listener = handle.clone();
                let app_for_stop = app.clone();
                app.manage(AndroidBridgeState(handle));

                tauri::async_runtime::spawn(async move {
                    let channel = tauri::ipc::Channel::new(move |_body| {
                        let app_inner = app_for_stop.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(st) = app_inner.try_state::<DesktopState>() {
                                let removed_ids: Vec<String> = {
                                    let mut rt = st.runtime.write().await;
                                    rt.foreground_service_stopped_by_user = true;
                                    let ids = rt.peers.keys().cloned().collect();
                                    rt.peers.clear();
                                    ids
                                };
                                let _ = st.cmd_tx.send(CoreCommand::LeaveRoom).await;
                                for peer_id in removed_ids {
                                    let _ = app_inner.emit(
                                        "klipdrop://event",
                                        DesktopUiEvent::PeerDisconnected { peer_id },
                                    );
                                }
                                let _ = app_inner.emit(
                                    "klipdrop://event",
                                    DesktopUiEvent::Notice {
                                        message: "Disconnected from background bridge".to_owned(),
                                    },
                                );
                            }
                        });
                        Ok(())
                    });

                    if let Err(err) = handle_for_listener
                        .run_mobile_plugin_async::<()>(
                            "registerListener",
                            RegisterListenerArgs {
                                event: "stop_requested",
                                handler: channel,
                            },
                        )
                        .await
                    {
                        tracing::warn!("failed to register Android stop listener: {err}");
                    }
                });

                Ok(())
            })
            .build()
    }

    pub fn sync_foreground_service(app: &AppHandle, connected_count: usize, room_code: &str) {
        let Some(bridge) = app.try_state::<AndroidBridgeState<tauri::Wry>>() else {
            return;
        };
        let handle = bridge.0.clone();
        let room_code = room_code.to_owned();
        tauri::async_runtime::spawn(async move {
            if let Err(err) = handle
                .run_mobile_plugin_async::<()>(
                    "syncForegroundService",
                    SyncServiceArgs {
                        connected_count,
                        room_code,
                    },
                )
                .await
            {
                tracing::warn!("failed to sync Android foreground service: {err}");
            }
        });
    }

    pub fn stop_foreground_service(app: &AppHandle) {
        let Some(bridge) = app.try_state::<AndroidBridgeState<tauri::Wry>>() else {
            return;
        };
        let handle = bridge.0.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(err) = handle
                .run_mobile_plugin_async::<()>("stopForegroundService", ())
                .await
            {
                tracing::warn!("failed to stop Android foreground service: {err}");
            }
        });
    }

    pub async fn write_image_png(app: &AppHandle, png_bytes: &[u8]) -> Result<(), String> {
        let bridge = app
            .try_state::<AndroidBridgeState<tauri::Wry>>()
            .ok_or_else(|| "AndroidBridgePlugin is not initialized".to_owned())?;
        let png_base64 = STANDARD.encode(png_bytes);
        bridge
            .0
            .run_mobile_plugin_async::<()>("writeImagePng", WriteImagePngArgs { png_base64 })
            .await
            .map_err(|e| format!("Android clipboard image write failed: {e}"))
    }
}

#[cfg(not(target_os = "android"))]
mod imp {
    use tauri::AppHandle;

    pub fn sync_foreground_service(_app: &AppHandle, _connected_count: usize, _room_code: &str) {}

    pub fn stop_foreground_service(_app: &AppHandle) {}

    pub async fn write_image_png(_app: &AppHandle, _png_bytes: &[u8]) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(target_os = "android")]
pub use imp::init;

pub fn sync_foreground_service(app: &AppHandle, connected_count: usize, room_code: &str) {
    imp::sync_foreground_service(app, connected_count, room_code);
}

pub fn stop_foreground_service(app: &AppHandle) {
    imp::stop_foreground_service(app);
}

pub async fn write_image_png(app: &AppHandle, png_bytes: &[u8]) -> Result<(), String> {
    imp::write_image_png(app, png_bytes).await
}
