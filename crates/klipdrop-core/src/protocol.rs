use std::time::{SystemTime, UNIX_EPOCH};

use bytes::{BufMut, Bytes, BytesMut};
use rand::Rng;
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const PROTOCOL_VERSION: u8 = 1;
pub const MAX_SIGNALING_FRAME_BYTES: usize = 32_768;
pub const DATA_HEADER_BYTES: usize = 16;
pub const CHUNK_SIZE: usize = 65_536; // 64 KiB
pub const HIGH_WATER_MARK: usize = 1_048_576; // 1 MiB
pub const LOW_WATER_MARK: usize = 262_144; // 256 KiB
pub const RELAY_DAILY_LIMIT_MB: u64 = 1024;
pub const LARGE_FILE_DIRECT_THRESHOLD_BYTES: u64 = 25 * 1024 * 1024;

pub const FLAG_EOF: u32 = 0x01;
pub const FLAG_INLINE_IMAGE: u32 = 0x02;
pub const FLAG_ABORT: u32 = 0x04;

pub const ROOM_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const ROOM_CODE_VALID_CHARS: &str = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("data frame too short: {len} bytes (minimum {DATA_HEADER_BYTES})")]
    FrameTooShort { len: usize },
    #[error("payload length {len} exceeds CHUNK_SIZE ({CHUNK_SIZE})")]
    PayloadTooLarge { len: usize },
    #[error("data frame length mismatch: expected {expected} bytes, got {actual}")]
    FrameLengthMismatch { expected: usize, actual: usize },
    #[error("header payload_len ({header_len}) does not match slice length ({slice_len})")]
    PayloadLengthMismatch { header_len: u32, slice_len: usize },
    #[error("invalid JSON wire payload: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid protocol message: {0}")]
    InvalidMessage(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PeerOs {
    Windows,
    Macos,
    Linux,
    Android,
    Ios,
    Web,
}

impl PeerOs {
    pub fn as_tag(self) -> &'static str {
        match self {
            PeerOs::Windows => "windows",
            PeerOs::Macos => "macos",
            PeerOs::Linux => "linux",
            PeerOs::Android => "android",
            PeerOs::Ios => "ios",
            PeerOs::Web => "web",
        }
    }

    pub fn from_tag(tag: &str) -> Self {
        match tag.to_ascii_lowercase().as_str() {
            "windows" => PeerOs::Windows,
            "macos" => PeerOs::Macos,
            "linux" => PeerOs::Linux,
            "android" => PeerOs::Android,
            "ios" => PeerOs::Ios,
            _ => PeerOs::Web,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionPath {
    Lan,
    P2p,
    Relay,
}

impl ConnectionPath {
    pub fn display_label(&self) -> &'static str {
        match self {
            ConnectionPath::Lan => "LAN Direct",
            ConnectionPath::P2p => "P2P Direct",
            ConnectionPath::Relay => "Encrypted Relay",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClipboardKind {
    Text,
    Url,
    Otp,
    Image,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DuplicatePolicy {
    Skip,
    Rename,
    Overwrite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileAcceptAction {
    Accept,
    Skip,
    Rename,
    Overwrite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileAckStatus {
    VerifiedSha256,
    Skipped,
    Aborted,
    HashMismatch,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerMetadata {
    pub peer_id: String,
    pub device_name: String,
    pub os: PeerOs,
    pub public_key: String,
    pub guest_mode: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignalingEnvelope<T> {
    pub v: u8,
    #[serde(rename = "type")]
    pub msg_type: String,
    pub room: String,
    pub from: String,
    pub to: Option<String>,
    pub ts: u64,
    pub payload: T,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerJoinedPayload {
    pub peer: PeerMetadata,
    pub roster: Vec<PeerMetadata>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerLeftPayload {
    pub peer_id: String,
    pub roster: Vec<PeerMetadata>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SdpOfferPayload {
    #[serde(rename = "type")]
    pub sdp_type: String,
    pub sdp: String,
}

impl SdpOfferPayload {
    pub fn new(sdp: String) -> Self {
        Self {
            sdp_type: "offer".to_owned(),
            sdp,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SdpAnswerPayload {
    #[serde(rename = "type")]
    pub sdp_type: String,
    pub sdp: String,
}

impl SdpAnswerPayload {
    pub fn new(sdp: String) -> Self {
        Self {
            sdp_type: "answer".to_owned(),
            sdp,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IceCandidatePayload {
    pub candidate: String,
    #[serde(default)]
    pub sdp_mid: Option<String>,
    #[serde(default, rename = "sdpMLineIndex")]
    pub sdp_m_line_index: Option<u32>,
    #[serde(default)]
    pub username_fragment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignalingErrorPayload {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum SignalingBody {
    JoinRoom(PeerMetadata),
    PeerJoined(PeerJoinedPayload),
    PeerLeft(PeerLeftPayload),
    SdpOffer(SdpOfferPayload),
    SdpAnswer(SdpAnswerPayload),
    IceCandidate(IceCandidatePayload),
    Error(SignalingErrorPayload),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignalingMessage {
    pub v: u8,
    pub room: String,
    pub from: String,
    pub to: Option<String>,
    pub ts: u64,
    #[serde(flatten)]
    pub body: SignalingBody,
}

impl SignalingMessage {
    pub fn new(
        room: impl Into<String>,
        from: impl Into<String>,
        to: Option<String>,
        body: SignalingBody,
    ) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            room: room.into(),
            from: from.into(),
            to,
            ts: unix_timestamp_ms(),
            body,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum IceServerUrls {
    Single(String),
    Multiple(Vec<String>),
}

impl IceServerUrls {
    pub fn as_vec(&self) -> Vec<String> {
        match self {
            IceServerUrls::Single(s) => vec![s.clone()],
            IceServerUrls::Multiple(v) => v.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IceServerEntry {
    pub urls: IceServerUrls,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCredentialsResponse {
    pub ttl: u64,
    pub relay_cap_mb: u64,
    pub ice_servers: Vec<IceServerEntry>,
    #[serde(default)]
    pub fallback: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlMessage {
    #[serde(rename_all = "camelCase")]
    Hello {
        v: u8,
        device_id: String,
        device_name: String,
        os: PeerOs,
        public_key: String,
        nonce: String,
        sig: String,
        trusted: bool,
    },
    #[serde(rename_all = "camelCase")]
    ClipboardItem {
        item_id: String,
        kind: ClipboardKind,
        mime: String,
        text: Option<String>,
        image_transfer_id: Option<u32>,
        byte_length: u64,
        sha256: String,
        sensitive: bool,
        created_at: u64,
    },
    #[serde(rename_all = "camelCase")]
    FileOffer {
        transfer_id: u32,
        batch_id: String,
        rel_path: String,
        size: u64,
        mime: String,
        sha256: String,
        mtime_ms: u64,
    },
    #[serde(rename_all = "camelCase")]
    FileAccept {
        transfer_id: u32,
        action: FileAcceptAction,
        resolved_name: String,
        resume_offset: u64,
    },
    #[serde(rename_all = "camelCase")]
    FileAck {
        transfer_id: u32,
        status: FileAckStatus,
        bytes_received: u64,
        sha256: String,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    GuestDropMode {
        enabled: bool,
        max_files: u32,
        max_total_bytes: u64,
        clipboard_visible: bool,
    },
}

impl ControlMessage {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            ControlMessage::Hello { v, .. } => {
                if *v != PROTOCOL_VERSION {
                    return Err(ProtocolError::InvalidMessage(format!(
                        "unsupported hello version {v}"
                    )));
                }
            }
            ControlMessage::FileOffer { transfer_id, .. } => {
                if *transfer_id == 0 {
                    return Err(ProtocolError::InvalidMessage(
                        "file_offer transferId must be >= 1".to_owned(),
                    ));
                }
            }
            ControlMessage::FileAccept {
                action,
                resume_offset,
                ..
            } => match action {
                FileAcceptAction::Accept
                | FileAcceptAction::Rename
                | FileAcceptAction::Overwrite => {
                    if *resume_offset % (CHUNK_SIZE as u64) != 0 {
                        return Err(ProtocolError::InvalidMessage(format!(
                            "resumeOffset ({resume_offset}) must be a multiple of {CHUNK_SIZE}"
                        )));
                    }
                }
                FileAcceptAction::Skip => {
                    // Tolerate any resume_offset on decode for interoperability with transfer-engine.ts.
                }
            },
            ControlMessage::ClipboardItem { .. }
            | ControlMessage::FileAck { .. }
            | ControlMessage::GuestDropMode { .. } => {}
        }
        Ok(())
    }
}

pub fn encode_control_message(msg: &ControlMessage) -> Result<String, ProtocolError> {
    msg.validate()?;
    Ok(serde_json::to_string(msg)?)
}

pub fn decode_control_message(raw: &str) -> Result<ControlMessage, ProtocolError> {
    let msg: ControlMessage = serde_json::from_str(raw)?;
    msg.validate()?;
    Ok(msg)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DataChunkHeader {
    pub transfer_id: u32,
    pub chunk_index: u32,
    pub payload_len: u32,
    pub flags: u32,
}

pub fn encode_data_frame(header: DataChunkHeader, payload: &[u8]) -> Result<Bytes, ProtocolError> {
    if payload.len() > CHUNK_SIZE {
        return Err(ProtocolError::PayloadTooLarge { len: payload.len() });
    }
    if header.payload_len as usize != payload.len() {
        return Err(ProtocolError::PayloadLengthMismatch {
            header_len: header.payload_len,
            slice_len: payload.len(),
        });
    }
    let mut buf = BytesMut::with_capacity(DATA_HEADER_BYTES + payload.len());
    buf.put_u32(header.transfer_id);
    buf.put_u32(header.chunk_index);
    buf.put_u32(header.payload_len);
    buf.put_u32(header.flags);
    buf.extend_from_slice(payload);
    Ok(buf.freeze())
}

pub fn decode_data_frame(raw: &[u8]) -> Result<(DataChunkHeader, &[u8]), ProtocolError> {
    if raw.len() < DATA_HEADER_BYTES {
        return Err(ProtocolError::FrameTooShort { len: raw.len() });
    }
    let transfer_id = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]);
    let chunk_index = u32::from_be_bytes([raw[4], raw[5], raw[6], raw[7]]);
    let payload_len = u32::from_be_bytes([raw[8], raw[9], raw[10], raw[11]]);
    let flags = u32::from_be_bytes([raw[12], raw[13], raw[14], raw[15]]);

    if payload_len as usize > CHUNK_SIZE {
        return Err(ProtocolError::PayloadTooLarge {
            len: payload_len as usize,
        });
    }
    let expected = DATA_HEADER_BYTES + payload_len as usize;
    if raw.len() != expected {
        return Err(ProtocolError::FrameLengthMismatch {
            expected,
            actual: raw.len(),
        });
    }
    Ok((
        DataChunkHeader {
            transfer_id,
            chunk_index,
            payload_len,
            flags,
        },
        &raw[DATA_HEADER_BYTES..],
    ))
}

pub fn decode_data_frame_bytes(raw: Bytes) -> Result<(DataChunkHeader, Bytes), ProtocolError> {
    let (header, _) = decode_data_frame(&raw)?;
    let payload = raw.slice(DATA_HEADER_BYTES..);
    Ok((header, payload))
}

/// Guards against path traversal per PROTOCOL.md §3 rule 1.
/// Returns normalized slash-delimited relative path or `None` if unsafe.
pub fn sanitize_rel_path(rel_path: &str) -> Option<String> {
    if rel_path.is_empty()
        || rel_path.starts_with('/')
        || rel_path.contains('\\')
        || rel_path.contains('\0')
    {
        return None;
    }
    let bytes = rel_path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return None;
    }
    let mut segments = Vec::new();
    for seg in rel_path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        return None;
    }
    Some(segments.join("/"))
}

pub fn normalize_room_code(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

pub fn is_valid_room_code(raw: &str) -> bool {
    let clean = normalize_room_code(raw);
    clean.len() == 6 && clean.chars().all(|c| ROOM_CODE_VALID_CHARS.contains(c))
}

pub fn format_room_code(code: &str) -> String {
    let clean = normalize_room_code(code);
    if clean.len() == 6 {
        format!("{}-{}", &clean[..3], &clean[3..])
    } else {
        clean
    }
}

pub fn generate_room_code() -> String {
    let mut rng = rand::thread_rng();
    let mut out = String::with_capacity(6);
    for _ in 0..6 {
        let idx = rng.gen_range(0..ROOM_CODE_ALPHABET.len());
        out.push(ROOM_CODE_ALPHABET[idx] as char);
    }
    out
}

pub fn unix_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Returns current UTC date formatted as `YYYY-MM-DD`.
pub fn utc_date_string() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Howard Hinnant's civil-from-days algorithm (days since 1970-01-01).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m, d)
}
