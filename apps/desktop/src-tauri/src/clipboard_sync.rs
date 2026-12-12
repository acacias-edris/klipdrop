use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use klipdrop_core::protocol::{ClipboardKind, ConnectionPath};
use klipdrop_core::{ClipboardBackend, CoreCommand, CoreError, NotificationBackend};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_notification::NotificationExt;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::clipboard_codec::{
    classify_clipboard_text, decode_png_to_rgba, encode_rgba_to_png, normalized_text_sha256,
    rgba_digest_hex, sha256_hex, EchoGuard,
};
use crate::clipboard_concealed::is_concealed;
use crate::state::{DesktopState, DesktopUiEvent, StoredClipboardItem, SENSITIVE_ITEM_TTL};

pub const CLIPBOARD_POLL_INTERVAL: Duration = Duration::from_millis(350);
pub const SECRET_CLEAR_DELAY: Duration = Duration::from_secs(45);

fn spawn_secret_auto_clear(app: AppHandle, secret_sha: String) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SECRET_CLEAR_DELAY).await;
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(current) = app.clipboard().read_text() {
                if normalized_text_sha256(&current) == secret_sha {
                    let _ = app.clipboard().clear();
                }
            }
        })
        .await;
    });
}

enum PollUpdate {
    None,
    Text {
        kind: ClipboardKind,
        text: String,
        sensitive: bool,
    },
    Image {
        png_bytes: Vec<u8>,
    },
}

pub struct ClipboardSyncController {
    paused: AtomicBool,
    copy_received_images: AtomicBool,
    guard: Mutex<EchoGuard>,
}

impl ClipboardSyncController {
    pub fn new(initially_paused: bool, copy_received_images: bool) -> Self {
        Self {
            paused: AtomicBool::new(initially_paused),
            copy_received_images: AtomicBool::new(copy_received_images),
            guard: Mutex::new(EchoGuard::default()),
        }
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire)
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Release);
    }

    pub fn is_copy_received_images_enabled(&self) -> bool {
        self.copy_received_images.load(Ordering::Acquire)
    }

    pub fn set_copy_received_images(&self, enabled: bool) {
        self.copy_received_images.store(enabled, Ordering::Release);
    }

    pub fn suppress_text(&self, item_id: Option<&str>, text: &str) {
        let sha = normalized_text_sha256(text);
        if let Ok(mut g) = self.guard.lock() {
            g.record_remote_text(item_id, sha, Instant::now());
        }
    }

    pub fn is_remote_text_suppressed(&self, text: &str) -> bool {
        let sha = normalized_text_sha256(text);
        if let Ok(mut g) = self.guard.lock() {
            return g.is_suppressed_text(&sha, Instant::now());
        }
        false
    }

    pub fn suppress_image_png(&self, item_id: Option<&str>, png_bytes: &[u8]) {
        let png_sha = sha256_hex(png_bytes);
        let rgba_sha = decode_png_to_rgba(png_bytes)
            .ok()
            .map(|(w, h, rgba)| rgba_digest_hex(w, h, &rgba));
        if let Ok(mut g) = self.guard.lock() {
            g.record_remote_image(item_id, Some(png_sha), rgba_sha, Instant::now());
        }
    }

    pub async fn apply_remote_clip(
        &self,
        app: &AppHandle,
        item_id: Option<&str>,
        kind: ClipboardKind,
        text: Option<&str>,
        image_bytes: Option<&[u8]>,
        sensitive: bool,
    ) -> Result<(), String> {
        if self.is_paused() {
            return Ok(());
        }

        let app_clone = app.clone();
        match kind {
            ClipboardKind::Text | ClipboardKind::Url | ClipboardKind::Otp => {
                let Some(txt) = text else {
                    return Ok(());
                };
                self.suppress_text(item_id, txt);
                let secret_sha = normalized_text_sha256(txt);
                let txt_owned = txt.to_owned();
                let app_for_write = app_clone.clone();
                let read_back_sha = tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
                    if sensitive {
                        app_for_write
                            .clipboard()
                            .write_secret(txt_owned)
                            .map_err(|e| e.to_string())?;
                    } else {
                        app_for_write
                            .clipboard()
                            .write_text(txt_owned)
                            .map_err(|e| e.to_string())?;
                    }
                    Ok(app_for_write
                        .clipboard()
                        .read_text()
                        .ok()
                        .map(|rb| normalized_text_sha256(&rb)))
                })
                .await
                .map_err(|e| format!("clipboard write join failed: {e}"))??;
                if let Some(rb_sha) = read_back_sha {
                    if let Ok(mut g) = self.guard.lock() {
                        g.record_remote_text(item_id, rb_sha, Instant::now());
                    }
                }
                if sensitive {
                    spawn_secret_auto_clear(app_clone, secret_sha);
                }
            }
            ClipboardKind::Image => {
                let Some(png_bytes) = image_bytes else {
                    return Ok(());
                };
                let (width, height, rgba) = decode_png_to_rgba(png_bytes)?;
                let png_sha = sha256_hex(png_bytes);
                let rgba_sha = rgba_digest_hex(width, height, &rgba);
                if let Ok(mut g) = self.guard.lock() {
                    g.record_remote_image(item_id, Some(png_sha), Some(rgba_sha), Instant::now());
                }

                #[cfg(target_os = "android")]
                {
                    let _ = (width, height, rgba);
                    if !self.is_copy_received_images_enabled() {
                        return Ok(());
                    }
                    crate::android_bridge::write_image_png(&app_clone, png_bytes).await?;
                    return Ok(());
                }

                #[cfg(not(target_os = "android"))]
                {
                    use tauri::image::Image;

                    let read_back_digests = tokio::task::spawn_blocking(move || -> Result<(Option<String>, Option<String>), String> {
                        let img = Image::new_owned(rgba, width, height);
                        app_clone
                            .clipboard()
                            .write_image(&img)
                            .map_err(|e| e.to_string())?;
                        if let Ok(rb) = app_clone.clipboard().read_image() {
                            let rb_w = rb.width();
                            let rb_h = rb.height();
                            let rb_rgba = rb.rgba();
                            let rb_rgba_sha = Some(rgba_digest_hex(rb_w, rb_h, rb_rgba));
                            let rb_png_sha = encode_rgba_to_png(rb_w, rb_h, rb_rgba)
                                .ok()
                                .map(|b| sha256_hex(&b));
                            Ok((rb_png_sha, rb_rgba_sha))
                        } else {
                            Ok((None, None))
                        }
                    })
                    .await
                    .map_err(|e| format!("clipboard image write join failed: {e}"))??;
                    if read_back_digests.0.is_some() || read_back_digests.1.is_some() {
                        if let Ok(mut g) = self.guard.lock() {
                            g.record_remote_image(
                                item_id,
                                read_back_digests.0,
                                read_back_digests.1,
                                Instant::now(),
                            );
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub fn spawn_poller(
    self: Arc<Self>,
    app: AppHandle,
    cmd_tx: mpsc::Sender<CoreCommand>,
    device_name: String,
) -> JoinHandle<()> {
    tauri::async_runtime::handle().inner().spawn(async move {
        let mut ticker = tokio::time::interval(CLIPBOARD_POLL_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut was_paused = self.is_paused();

            self.snapshot_current(&app).await;

            loop {
                ticker.tick().await;
                let paused = self.is_paused();
                if paused {
                    was_paused = true;
                    continue;
                }
                if was_paused {
                    was_paused = false;
                    self.snapshot_current(&app).await;
                    continue;
                }

                let controller = self.clone();
                let app_for_poll = app.clone();
                let update = tokio::task::spawn_blocking(move || {
                    controller.poll_once_blocking(&app_for_poll)
                })
                .await
                .unwrap_or(PollUpdate::None);

                match update {
                    PollUpdate::None => {}
                    PollUpdate::Text {
                        kind,
                        text,
                        sensitive,
                    } => {
                        let _ = cmd_tx
                            .send(CoreCommand::SendClipboard {
                                kind,
                                mime: "text/plain".to_owned(),
                                text: Some(text.clone()),
                                image_bytes: None,
                                sensitive,
                            })
                            .await;
                        emit_local_clipboard(
                            &app,
                            kind,
                            "text/plain",
                            Some(text),
                            None,
                            0,
                            sensitive,
                            &device_name,
                        )
                        .await;
                    }
                    PollUpdate::Image { png_bytes } => {
                        let len = png_bytes.len();
                        let b64 = STANDARD.encode(&png_bytes);
                        let _ = cmd_tx
                            .send(CoreCommand::SendClipboard {
                                kind: ClipboardKind::Image,
                                mime: "image/png".to_owned(),
                                text: None,
                                image_bytes: Some(png_bytes.clone()),
                                sensitive: false,
                            })
                            .await;
                        emit_local_clipboard(
                            &app,
                            ClipboardKind::Image,
                            "image/png",
                            None,
                            Some((b64, png_bytes)),
                            len,
                            false,
                            &device_name,
                        )
                        .await;
                    }
                }
            }
        })
    }

    async fn snapshot_current(&self, app: &AppHandle) {
        let app_clone = app.clone();
        if let Ok((text_sha, rgba_sha)) = tokio::task::spawn_blocking(move || {
            let text_sha = app_clone
                .clipboard()
                .read_text()
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|s| normalized_text_sha256(&s));
            let rgba_sha = app_clone
                .clipboard()
                .read_image()
                .ok()
                .map(|img| rgba_digest_hex(img.width(), img.height(), img.rgba()));
            (text_sha, rgba_sha)
        })
        .await
        {
            if let Ok(mut g) = self.guard.lock() {
                g.seed_local_snapshot(text_sha, rgba_sha);
            }
        }
    }

    fn poll_once_blocking(&self, app: &AppHandle) -> PollUpdate {
        let now = Instant::now();

        if is_concealed() {
            let text_sha = app
                .clipboard()
                .read_text()
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|s| normalized_text_sha256(&s));
            let rgba_sha = app
                .clipboard()
                .read_image()
                .ok()
                .map(|img| rgba_digest_hex(img.width(), img.height(), img.rgba()));
            if let Ok(mut g) = self.guard.lock() {
                g.seed_local_snapshot(text_sha, rgba_sha);
            }
            return PollUpdate::None;
        }

        if let Ok(txt) = app.clipboard().read_text() {
            if !txt.trim().is_empty() {
                let sha = normalized_text_sha256(&txt);
                let should_emit = self
                    .guard
                    .lock()
                    .map(|mut g| g.should_emit_text(&sha, now))
                    .unwrap_or(false);
                if should_emit {
                    if let Some((kind, sensitive)) = classify_clipboard_text(&txt) {
                        return PollUpdate::Text {
                            kind,
                            text: txt,
                            sensitive,
                        };
                    }
                }
                return PollUpdate::None;
            }
        }

        if let Ok(mut g) = self.guard.lock() {
            g.clear_text_seen();
        }

        if let Ok(img) = app.clipboard().read_image() {
            let width = img.width();
            let height = img.height();
            let rgba = img.rgba();
            if width == 0 || height == 0 || rgba.is_empty() {
                return PollUpdate::None;
            }
            let rgba_sha = rgba_digest_hex(width, height, rgba);
            let should_check = self
                .guard
                .lock()
                .map(|mut g| g.should_check_rgba(&rgba_sha, now))
                .unwrap_or(false);
            if !should_check {
                return PollUpdate::None;
            }
            if let Ok(png_bytes) = encode_rgba_to_png(width, height, rgba) {
                let png_sha = sha256_hex(&png_bytes);
                let suppressed = self
                    .guard
                    .lock()
                    .map(|mut g| g.is_suppressed_png(&png_sha, now))
                    .unwrap_or(false);
                if !suppressed {
                    return PollUpdate::Image { png_bytes };
                }
            }
        }

        PollUpdate::None
    }
}

#[allow(clippy::too_many_arguments)]
async fn emit_local_clipboard(
    app: &AppHandle,
    kind: ClipboardKind,
    mime: &str,
    text: Option<String>,
    image_data: Option<(String, Vec<u8>)>,
    image_bytes_len: usize,
    sensitive: bool,
    device_name: &str,
) {
    let item_id = uuid::Uuid::new_v4().to_string();
    let (image_base64, image_png) = match image_data {
        Some((b64, bytes)) => (Some(b64), Some(bytes)),
        None => (None, None),
    };

    let mut peer_id = String::new();
    if let Some(state) = app.try_state::<DesktopState>() {
        peer_id = state.identity.device_id.clone();
        state.runtime.write().await.store_clipboard_item(
            item_id.clone(),
            StoredClipboardItem {
                kind,
                text: text.clone(),
                image_png,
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
    }

    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let _ = app.emit(
        "klipdrop://event",
        DesktopUiEvent::ClipboardReceived {
            item_id,
            kind,
            mime: mime.to_owned(),
            text: if sensitive { None } else { text },
            image_base64,
            image_bytes_len,
            peer_id,
            device_name: device_name.to_owned(),
            path: ConnectionPath::Local,
            sensitive,
            masked: sensitive,
            created_at,
            is_local: true,
        },
    );
}

pub struct TauriClipboardBackend {
    app: AppHandle,
    sync: Arc<ClipboardSyncController>,
}

impl TauriClipboardBackend {
    pub fn new(app: AppHandle, sync: Arc<ClipboardSyncController>) -> Self {
        Self { app, sync }
    }
}

#[async_trait]
impl ClipboardBackend for TauriClipboardBackend {
    async fn read_text(&self) -> Result<Option<String>, CoreError> {
        let app = self.app.clone();
        tokio::task::spawn_blocking(move || Ok(app.clipboard().read_text().ok()))
            .await
            .map_err(|e| CoreError::Io(std::io::Error::other(e.to_string())))?
    }

    async fn write_text(&self, text: &str) -> Result<(), CoreError> {
        self.sync
            .apply_remote_clip(&self.app, None, ClipboardKind::Text, Some(text), None, false)
            .await
            .map_err(|e| CoreError::Io(std::io::Error::other(e)))
    }

    async fn write_secret(&self, secret: &str) -> Result<(), CoreError> {
        self.sync
            .apply_remote_clip(&self.app, None, ClipboardKind::Otp, Some(secret), None, true)
            .await
            .map_err(|e| CoreError::Io(std::io::Error::other(e)))
    }

    async fn read_image_png(&self) -> Result<Option<Vec<u8>>, CoreError> {
        let app = self.app.clone();
        tokio::task::spawn_blocking(move || {
            let Ok(img) = app.clipboard().read_image() else {
                return Ok(None);
            };
            encode_rgba_to_png(img.width(), img.height(), img.rgba())
                .map(Some)
                .map_err(|e| CoreError::Io(std::io::Error::other(e)))
        })
        .await
        .map_err(|e| CoreError::Io(std::io::Error::other(e.to_string())))?
    }

    async fn write_image_png(&self, png_bytes: &[u8]) -> Result<(), CoreError> {
        self.sync
            .apply_remote_clip(&self.app, None, ClipboardKind::Image, None, Some(png_bytes), false)
            .await
            .map_err(|e| CoreError::Io(std::io::Error::other(e)))
    }
}

pub struct TauriNotificationBackend {
    app: AppHandle,
}

impl TauriNotificationBackend {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

#[async_trait]
impl NotificationBackend for TauriNotificationBackend {
    async fn notify_transfer_done(&self, filename: &str, path: &Path) -> Result<(), CoreError> {
        let folder = path
            .parent()
            .map(|p| p.display().to_string())
            .unwrap_or_default();
        let body = if folder.is_empty() {
            format!("{filename} received")
        } else {
            format!("{filename} saved to {folder}")
        };
        let _ = self
            .app
            .notification()
            .builder()
            .title("KlipDrop · File Received")
            .body(body)
            .show();
        Ok(())
    }

    async fn notify_otp(&self, _code: &str, app_name: &str) -> Result<(), CoreError> {
        let _ = self
            .app
            .notification()
            .builder()
            .title("KlipDrop · OTP Synced")
            .body(format!("Code from {app_name} copied"))
            .show();
        Ok(())
    }
}
