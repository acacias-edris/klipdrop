use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use klipdrop_core::protocol::{ClipboardKind, ConnectionPath};
use klipdrop_core::{ClipboardBackend, CoreCommand, CoreError, NotificationBackend};
use tauri::image::Image;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_notification::NotificationExt;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::clipboard_codec::{
    classify_clipboard_text, decode_png_to_rgba, encode_rgba_to_png, rgba_digest_hex, sha256_hex,
    EchoGuard,
};
use crate::state::{DesktopState, DesktopUiEvent};

pub const CLIPBOARD_POLL_INTERVAL: Duration = Duration::from_millis(350);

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
    guard: Mutex<EchoGuard>,
}

impl ClipboardSyncController {
    pub fn new(initially_paused: bool) -> Self {
        Self {
            paused: AtomicBool::new(initially_paused),
            guard: Mutex::new(EchoGuard::default()),
        }
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire)
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Release);
    }

    pub fn suppress_text(&self, text: &str) {
        let sha = sha256_hex(text.as_bytes());
        if let Ok(mut g) = self.guard.lock() {
            g.record_remote_text(sha, Instant::now());
        }
    }

    pub fn suppress_image_png(&self, png_bytes: &[u8]) {
        let png_sha = sha256_hex(png_bytes);
        let rgba_sha = decode_png_to_rgba(png_bytes)
            .ok()
            .map(|(w, h, rgba)| rgba_digest_hex(w, h, &rgba));
        if let Ok(mut g) = self.guard.lock() {
            g.record_remote_image(png_sha, rgba_sha, Instant::now());
        }
    }

    pub async fn apply_remote_clip(
        &self,
        app: &AppHandle,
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
                self.suppress_text(txt);
                let txt_owned = txt.to_owned();
                tokio::task::spawn_blocking(move || {
                    if sensitive {
                        app_clone
                            .clipboard()
                            .write_secret(txt_owned)
                            .map_err(|e| e.to_string())
                    } else {
                        app_clone
                            .clipboard()
                            .write_text(txt_owned)
                            .map_err(|e| e.to_string())
                    }
                })
                .await
                .map_err(|e| format!("clipboard write join failed: {e}"))??;
            }
            ClipboardKind::Image => {
                let Some(png_bytes) = image_bytes else {
                    return Ok(());
                };
                let (width, height, rgba) = decode_png_to_rgba(png_bytes)?;
                let png_sha = sha256_hex(png_bytes);
                let rgba_sha = rgba_digest_hex(width, height, &rgba);
                if let Ok(mut g) = self.guard.lock() {
                    g.record_remote_image(png_sha, Some(rgba_sha), Instant::now());
                }
                tokio::task::spawn_blocking(move || {
                    let img = Image::new_owned(rgba, width, height);
                    app_clone
                        .clipboard()
                        .write_image(&img)
                        .map_err(|e| e.to_string())
                })
                .await
                .map_err(|e| format!("clipboard image write join failed: {e}"))??;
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
        tokio::spawn(async move {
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
                        emit_local_clipboard(&app, kind, "text/plain", Some(text), None, 0, sensitive, &device_name);
                    }
                    PollUpdate::Image { png_bytes } => {
                        let len = png_bytes.len();
                        let b64 = STANDARD.encode(&png_bytes);
                        let _ = cmd_tx
                            .send(CoreCommand::SendClipboard {
                                kind: ClipboardKind::Image,
                                mime: "image/png".to_owned(),
                                text: None,
                                image_bytes: Some(png_bytes),
                                sensitive: false,
                            })
                            .await;
                        emit_local_clipboard(&app, ClipboardKind::Image, "image/png", None, Some(b64), len, false, &device_name);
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
                .map(|s| sha256_hex(s.as_bytes()));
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

        if let Ok(txt) = app.clipboard().read_text() {
            if !txt.trim().is_empty() {
                let sha = sha256_hex(txt.as_bytes());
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
                    .map(|g| g.is_suppressed_png(&png_sha, now))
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
fn emit_local_clipboard(
    app: &AppHandle,
    kind: ClipboardKind,
    mime: &str,
    text: Option<String>,
    image_base64: Option<String>,
    image_bytes_len: usize,
    sensitive: bool,
    device_name: &str,
) {
    let peer_id = app
        .try_state::<DesktopState>()
        .map(|s| s.identity.device_id.clone())
        .unwrap_or_default();
    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let _ = app.emit(
        "klipdrop://event",
        DesktopUiEvent::ClipboardReceived {
            item_id: uuid::Uuid::new_v4().to_string(),
            kind,
            mime: mime.to_owned(),
            text,
            image_base64,
            image_bytes_len,
            peer_id,
            device_name: device_name.to_owned(),
            path: ConnectionPath::Lan,
            sensitive,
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
            .apply_remote_clip(&self.app, ClipboardKind::Text, Some(text), None, false)
            .await
            .map_err(|e| CoreError::Io(std::io::Error::other(e)))
    }

    async fn write_secret(&self, secret: &str) -> Result<(), CoreError> {
        self.sync
            .apply_remote_clip(&self.app, ClipboardKind::Otp, Some(secret), None, true)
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
            .apply_remote_clip(&self.app, ClipboardKind::Image, None, Some(png_bytes), false)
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

    async fn notify_otp(&self, code: &str, app_name: &str) -> Result<(), CoreError> {
        let _ = self
            .app
            .notification()
            .builder()
            .title("KlipDrop · OTP Synced")
            .body(format!("{code} from {app_name}"))
            .show();
        Ok(())
    }
}
