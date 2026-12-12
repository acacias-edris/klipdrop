use std::collections::VecDeque;
use std::io::Cursor;
use std::time::{Duration, Instant};

use klipdrop_core::protocol::ClipboardKind;
use sha2::{Digest, Sha256};

pub const ECHO_SUPPRESSION_WINDOW: Duration = Duration::from_secs(600);
pub const ECHO_GUARD_MAX_ENTRIES: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SuppressionScope {
    Text,
    ImagePng,
    ImageRgba,
}

#[derive(Debug, Clone)]
struct SuppressedEntry {
    scope: SuppressionScope,
    item_id: String,
    normalized_hash: String,
    recorded_at: Instant,
}

#[derive(Debug, Default)]
pub struct EchoGuard {
    suppressed: VecDeque<SuppressedEntry>,
    last_seen_text: Option<String>,
    last_seen_rgba: Option<String>,
}

impl EchoGuard {
    fn prune_expired(&mut self, now: Instant) {
        self.suppressed
            .retain(|entry| now.duration_since(entry.recorded_at) <= ECHO_SUPPRESSION_WINDOW);
    }

    fn insert_suppressed(
        &mut self,
        scope: SuppressionScope,
        item_id: Option<&str>,
        normalized_hash: String,
        now: Instant,
    ) {
        self.prune_expired(now);
        self.suppressed
            .retain(|entry| !(entry.scope == scope && entry.normalized_hash == normalized_hash));
        if self.suppressed.len() >= ECHO_GUARD_MAX_ENTRIES {
            self.suppressed.pop_front();
        }
        self.suppressed.push_back(SuppressedEntry {
            scope,
            item_id: item_id.unwrap_or("remote").to_owned(),
            normalized_hash,
            recorded_at: now,
        });
    }

    fn is_suppressed(&mut self, scope: SuppressionScope, hash: &str, now: Instant) -> bool {
        self.prune_expired(now);
        if let Some(pos) = self
            .suppressed
            .iter()
            .position(|entry| entry.scope == scope && entry.normalized_hash == hash)
        {
            if let Some(mut hit) = self.suppressed.remove(pos) {
                hit.recorded_at = now;
                let _ = &hit.item_id;
                self.suppressed.push_back(hit);
            }
            return true;
        }
        false
    }

    pub fn record_remote_text(
        &mut self,
        item_id: Option<&str>,
        text_sha256: String,
        now: Instant,
    ) {
        self.last_seen_text = Some(text_sha256.clone());
        self.insert_suppressed(SuppressionScope::Text, item_id, text_sha256, now);
    }

    pub fn record_remote_image(
        &mut self,
        item_id: Option<&str>,
        png_sha256: Option<String>,
        rgba_sha256: Option<String>,
        now: Instant,
    ) {
        if let Some(png_sha) = png_sha256 {
            self.insert_suppressed(SuppressionScope::ImagePng, item_id, png_sha, now);
        }
        if let Some(rgba) = rgba_sha256 {
            self.last_seen_rgba = Some(rgba.clone());
            self.insert_suppressed(SuppressionScope::ImageRgba, item_id, rgba, now);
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
        !self.is_suppressed(SuppressionScope::Text, text_sha256, now)
    }

    pub fn should_check_rgba(&mut self, rgba_sha256: &str, now: Instant) -> bool {
        if self.last_seen_rgba.as_deref() == Some(rgba_sha256) {
            return false;
        }
        self.last_seen_rgba = Some(rgba_sha256.to_owned());
        !self.is_suppressed(SuppressionScope::ImageRgba, rgba_sha256, now)
    }

    pub fn is_suppressed_png(&mut self, png_sha256: &str, now: Instant) -> bool {
        self.is_suppressed(SuppressionScope::ImagePng, png_sha256, now)
    }

    pub fn is_suppressed_text(&mut self, text_sha256: &str, now: Instant) -> bool {
        self.is_suppressed(SuppressionScope::Text, text_sha256, now)
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Normalizes CRLF -> LF and trims trailing NUL bytes before hashing so
/// Windows, Linux, and macOS clipboard round-trips produce matching digests.
pub fn normalized_text_sha256(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n");
    let stripped = normalized.trim_end_matches('\0');
    sha256_hex(stripped.as_bytes())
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

const MAX_DECODED_PNG_PIXELS: u64 = 40_000_000;
const MAX_DECODED_PNG_BYTES: usize = 160 * 1024 * 1024;

pub fn decode_png_to_rgba(png_bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let limits = png::Limits {
        bytes: MAX_DECODED_PNG_BYTES,
    };
    let mut decoder = png::Decoder::new_with_limits(Cursor::new(png_bytes), limits);
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::ALPHA);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("PNG decode header failed: {e}"))?;
    let hdr = reader.info();
    let pixels = u64::from(hdr.width).saturating_mul(u64::from(hdr.height));
    if pixels == 0 || pixels > MAX_DECODED_PNG_PIXELS {
        return Err(format!(
            "PNG dimensions exceed 40MP safety cap ({}x{})",
            hdr.width, hdr.height
        ));
    }
    let out_size = reader.output_buffer_size();
    if out_size > MAX_DECODED_PNG_BYTES {
        return Err(format!("PNG decoded buffer exceeds safety cap ({out_size} bytes)"));
    }
    let mut buf = vec![0; out_size];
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
        let h_remote = normalized_text_sha256("from-phone\r\n\0");
        assert_eq!(h_remote, normalized_text_sha256("from-phone\n"));
        guard.record_remote_text(Some("item-1"), h_remote.clone(), t0);

        assert!(!guard.should_emit_text(&h_remote, t0 + Duration::from_millis(350)));
        assert!(!guard.should_emit_text(&h_remote, t0 + Duration::from_secs(599)));

        let h_local = normalized_text_sha256("copied-on-desktop");
        assert!(guard.should_emit_text(&h_local, t0 + Duration::from_millis(700)));
        assert!(!guard.should_emit_text(&h_local, t0 + Duration::from_millis(1_050)));

        // After 10-minute expiry, the remote digest is no longer in the suppression LRU.
        guard.clear_text_seen();
        assert!(guard.should_emit_text(&h_remote, t0 + Duration::from_secs(601)));
    }

    #[test]
    fn echo_guard_enforces_32_entry_lru() {
        let mut guard = EchoGuard::default();
        let t0 = Instant::now();
        for idx in 0..33u32 {
            let h = normalized_text_sha256(&format!("clip-{idx}"));
            guard.record_remote_text(Some(&format!("id-{idx}")), h, t0);
        }
        guard.clear_text_seen();
        let evicted = normalized_text_sha256("clip-0");
        let kept = normalized_text_sha256("clip-32");
        assert!(guard.should_emit_text(&evicted, t0 + Duration::from_secs(5)));
        guard.clear_text_seen();
        assert!(!guard.should_emit_text(&kept, t0 + Duration::from_secs(5)));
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
        guard.record_remote_image(
            Some("img-1"),
            Some(png_sha.clone()),
            Some(rgba_sha.clone()),
            t0,
        );

        assert!(!guard.should_check_rgba(&rgba_sha, t0 + Duration::from_millis(350)));
        assert!(guard.is_suppressed_png(&png_sha, t0 + Duration::from_millis(350)));
    }
}
