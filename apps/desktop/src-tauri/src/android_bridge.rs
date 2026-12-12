use std::sync::OnceLock;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use jni::objects::{JByteArray, JClass, JString};
use jni::sys::{jboolean, jint, JNI_FALSE, JNI_TRUE};
use jni::JNIEnv;
use klipdrop_core::CoreCommand;
use serde::Serialize;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::clipboard_codec::classify_clipboard_text;
use crate::commands::{dispatch_local_clipboard_image, dispatch_local_clipboard_text};
use crate::state::{DesktopState, DesktopUiEvent};

static ANDROID_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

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

pub fn set_app_handle(app: AppHandle) {
    let _ = ANDROID_APP_HANDLE.set(app);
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

fn has_connected_non_guest_peer(state: &DesktopState) -> bool {
    match state.runtime.try_read() {
        Ok(rt) => rt.peers.values().any(|p| !p.is_guest),
        Err(_) => tauri::async_runtime::block_on(async {
            state.runtime.read().await.peers.values().any(|p| !p.is_guest)
        }),
    }
}

#[no_mangle]
pub extern "system" fn Java_com_klipdrop_app_KlipDropNativeBridge_pushClipboardText(
    mut env: JNIEnv,
    _class: JClass,
    text: JString,
) -> jint {
    let Some(app) = ANDROID_APP_HANDLE.get() else {
        return -1;
    };
    let Some(state) = app.try_state::<DesktopState>() else {
        return -1;
    };
    if !has_connected_non_guest_peer(&state) || state.clipboard_sync.is_paused() {
        return 0;
    }

    let Ok(java_str) = env.get_string(&text) else {
        return -1;
    };
    let raw_text = java_str.to_string_lossy().into_owned();
    let Some((kind, sensitive)) = classify_clipboard_text(&raw_text) else {
        return 0;
    };

    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(st) = app_clone.try_state::<DesktopState>() {
            if let Err(err) = dispatch_local_clipboard_text(
                &st,
                &app_clone,
                raw_text,
                kind,
                sensitive,
                None,
                true,
            )
            .await
            {
                tracing::warn!("JNI pushClipboardText failed: {err}");
            }
        }
    });

    1
}

#[no_mangle]
pub extern "system" fn Java_com_klipdrop_app_KlipDropNativeBridge_pushClipboardImage(
    env: JNIEnv,
    _class: JClass,
    png_bytes: JByteArray,
) -> jint {
    let Some(app) = ANDROID_APP_HANDLE.get() else {
        return -1;
    };
    let Some(state) = app.try_state::<DesktopState>() else {
        return -1;
    };
    if !has_connected_non_guest_peer(&state) || state.clipboard_sync.is_paused() {
        return 0;
    }

    let Ok(bytes) = env.convert_byte_array(&png_bytes) else {
        return -1;
    };
    if bytes.is_empty() {
        return 0;
    }

    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(st) = app_clone.try_state::<DesktopState>() {
            if let Err(err) = dispatch_local_clipboard_image(
                &st,
                &app_clone,
                bytes,
                "image/png".to_owned(),
                None,
                true,
            )
            .await
            {
                tracing::warn!("JNI pushClipboardImage failed: {err}");
            }
        }
    });

    1
}

#[no_mangle]
pub extern "system" fn Java_com_klipdrop_app_KlipDropNativeBridge_isRemoteTextSuppressed(
    mut env: JNIEnv,
    _class: JClass,
    text: JString,
) -> jboolean {
    let Some(app) = ANDROID_APP_HANDLE.get() else {
        return JNI_FALSE;
    };
    let Some(state) = app.try_state::<DesktopState>() else {
        return JNI_FALSE;
    };
    let Ok(java_str) = env.get_string(&text) else {
        return JNI_FALSE;
    };
    let raw_text = java_str.to_string_lossy();
    if state.clipboard_sync.is_remote_text_suppressed(&raw_text) {
        JNI_TRUE
    } else {
        JNI_FALSE
    }
}
