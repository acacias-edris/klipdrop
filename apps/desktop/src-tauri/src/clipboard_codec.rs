use std::io::Cursor;
use std::time::{Duration, Instant};

use klipdrop_core::protocol::ClipboardKind;
use sha2::{Digest, Sha256};

pub const ECHO_SUPPRESSION_WINDOW: Duration = Duration::from_millis(2_000);

#[derive(Debug, Default)]
pub struct EchoGuard {
    last_remote_text: Option<(String, Instant)>,
    last_remote_png: Option<(String, Instant)>,
    last_remote_rgba: Option<(String, Instant)>,
    last_seen_text: Option<String>,
    last_seen_rgba: Option<String>,
}

impl EchoGuard {
    pub fn record_remote_text(&mut self, text_sha256: String, now: Instant) {
        self.last_seen_text = Some(text_sha256.clone());
        self.last_remote_text = Some((text_sha256, now));
    }

    pub fn record_remote_image(
        &mut self,
        png_sha256: String,
        rgba_sha256: Option<String>,
        now: Instant,
    ) {
        self.last_remote_png = Some((png_sha256, now));
        if let Some(rgba) = rgba_sha256 {
            self.last_seen_rgba = Some(rgba.clone());
            self.last_remote_rgba = Some((rgba, now));
        }
    }

    pub fn seed_local_snapshot(&mut self, text_sha256: Option<String>, rgba_sha256: Option<String>) {
        self.last_seen_text = text_sha256;
        self.last_seen_rgba = rgba_sha256;
    }

    pub fn clear_text_seen(&mut self) {
        self.last_seen_text = None;
    }

    pub fn should_emit_text(&mut self, text_sha256: &str, now: Instant) -> bool {
        if self.last_seen_text.as_deref() == Some(text_sha256) {
            return false;
        }
        self.last_seen_text = Some(text_sha256.to_owned());
        if let Some((ref suppressed, ts)) = self.last_remote_text {
            if suppressed == text_sha256 && now.duration_since(ts) <= ECHO_SUPPRESSION_WINDOW {
                return false;
            }
        }
        true
    }

    pub fn should_check_rgba(&mut self, rgba_sha256: &str, now: Instant) -> bool {
        if self.last_seen_rgba.as_deref() == Some(rgba_sha256) {
            return false;
        }
        self.last_seen_rgba = Some(rgba_sha256.to_owned());
        if let Some((ref suppressed, ts)) = self.last_remote_rgba {
            if suppressed == rgba_sha256 && now.duration_since(ts) <= ECHO_SUPPRESSION_WINDOW {
                return false;
            }
        }
        true
    }

    pub fn is_suppressed_png(&self, png_sha256: &str, now: Instant) -> bool {
        if let Some((ref suppressed, ts)) = self.last_remote_png {
            if suppressed == png_sha256 && now.duration_since(ts) <= ECHO_SUPPRESSION_WINDOW {
                return true;
            }
        }
        false
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn rgba_digest_hex(width: u32, height: u32, rgba: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(width.to_be_bytes());
    hasher.update(height.to_be_bytes());
    hasher.update(rgba);
    hex::encode(hasher.finalize())
}

pub fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "image dimensions overflow".to_owned())?;
    if rgba.len() != expected {
        return Err(format!(
            "RGBA buffer length mismatch: expected {expected}, got {}",
            rgba.len()
        ));
    }

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("PNG header error: {e}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| format!("PNG write error: {e}"))?;
    }
    Ok(out)
}

pub fn decode_png_to_rgba(png_bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::ALPHA);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("PNG decode header failed: {e}"))?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("PNG decode frame failed: {e}"))?;
    buf.truncate(info.buffer_size());

    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in buf.chunks_exact(3) {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in buf.chunks_exact(2) {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for &g in &buf {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        other => {
            return Err(format!("unsupported PNG color type: {other:?}"));
        }
    };

    Ok((info.width, info.height, rgba))
}

pub fn is_sensitive_local_skip(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.contains("-----BEGIN ") && trimmed.contains("PRIVATE KEY-----")
}

pub fn classify_clipboard_text(text: &str) -> Option<(ClipboardKind, bool)> {
    let trimmed = text.trim();
    if trimmed.is_empty() || is_sensitive_local_skip(trimmed) {
        return None;
    }
    if (4..=8).contains(&trimmed.len()) && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Some((ClipboardKind::Otp, true));
    }
    let lower = trimmed.to_ascii_lowercase();
    if (lower.starts_with("https://") || lower.starts_with("http://"))
        && !trimmed.chars().any(char::is_whitespace)
    {
        return Some((ClipboardKind::Url, false));
    }
    Some((ClipboardKind::Text, false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_clipboard_text_variants() {
        assert_eq!(
            classify_clipboard_text("482910"),
            Some((ClipboardKind::Otp, true))
        );
        assert_eq!(
            classify_clipboard_text("https://klipdrop.app/?room=KLP742"),
            Some((ClipboardKind::Url, false))
        );
        assert_eq!(
            classify_clipboard_text("hello klipdrop"),
            Some((ClipboardKind::Text, false))
        );
        assert_eq!(classify_clipboard_text("   \n\t "), None);
        assert_eq!(
            classify_clipboard_text(
                "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----"
            ),
            None
        );
    }

    #[test]
    fn echo_guard_suppresses_remote_text_and_allows_new_text() {
        let mut guard = EchoGuard::default();
        let t0 = Instant::now();
        let h_remote = sha256_hex(b"from-phone");
        guard.record_remote_text(h_remote.clone(), t0);

        assert!(!guard.should_emit_text(&h_remote, t0 + Duration::from_millis(350)));
        assert!(!guard.should_emit_text(&h_remote, t0 + Duration::from_millis(3_000)));

        let h_local = sha256_hex(b"copied-on-desktop");
        assert!(guard.should_emit_text(&h_local, t0 + Duration::from_millis(700)));
        assert!(!guard.should_emit_text(&h_local, t0 + Duration::from_millis(1_050)));
    }

    #[test]
    fn png_round_trip_and_image_echo_suppression() {
        let rgba = vec![
            255, 0, 0, 255, // red
            0, 255, 0, 255, // green
            0, 0, 255, 255, // blue
            255, 255, 255, 128, // translucent white
        ];
        let png_bytes = encode_rgba_to_png(2, 2, &rgba).expect("encode png");
        assert!(png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

        let (w, h, decoded) = decode_png_to_rgba(&png_bytes).expect("decode png");
        assert_eq!((w, h), (2, 2));
        assert_eq!(decoded, rgba);

        let mut guard = EchoGuard::default();
        let t0 = Instant::now();
        let png_sha = sha256_hex(&png_bytes);
        let rgba_sha = rgba_digest_hex(w, h, &decoded);
        guard.record_remote_image(png_sha.clone(), Some(rgba_sha.clone()), t0);

        assert!(!guard.should_check_rgba(&rgba_sha, t0 + Duration::from_millis(350)));
        assert!(guard.is_suppressed_png(&png_sha, t0 + Duration::from_millis(350)));
    }
}
