use std::time::{SystemTime, UNIX_EPOCH};

use bytes::{BufMut, Bytes, BytesMut};
use rand::Rng;
use serde::{Deserialize, Deserializer, Serialize};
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

pub const ROOM_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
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

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_u64_lenient<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let val = serde_json::Value::deserialize(deserializer)?;
    match val {
        serde_json::Value::Null => Ok(0),
        serde_json::Value::Number(num) => {
            if let Some(u) = num.as_u64() {
                Ok(u)
            } else if let Some(i) = num.as_i64() {
                Ok(i.max(0) as u64)
            } else if let Some(f) = num.as_f64() {
                Ok(if f.is_finite() && f >= 0.0 {
                    f as u64
                } else {
                    0
                })
            } else {
                Ok(0)
            }
        }
        serde_json::Value::String(s) => s.trim().parse::<u64>().map_err(serde::de::Error::custom),
        other => Err(serde::de::Error::custom(format!(
            "expected numeric timestamp, got {other}"
        ))),
    }
}

fn default_protocol_version() -> u8 {
    PROTOCOL_VERSION
}

fn default_sdp_offer_type() -> String {
    "offer".to_owned()
}

fn deserialize_offer_type<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    let val = Option::<String>::deserialize(deserializer)?;
    Ok(val.filter(|s| !s.is_empty()).unwrap_or_else(default_sdp_offer_type))
}

fn default_sdp_answer_type() -> String {
    "answer".to_owned()
}

fn deserialize_answer_type<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    let val = Option::<String>::deserialize(deserializer)?;
    Ok(val.filter(|s| !s.is_empty()).unwrap_or_else(default_sdp_answer_type))
}

fn default_turn_ttl() -> u64 {
    3600
}

fn default_relay_cap_mb() -> u64 {
    RELAY_DAILY_LIMIT_MB
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PeerOs {
    Windows,
    Macos,
    Linux,
    Android,
    Ios,
    Web,
}

impl<'de> Deserialize<'de> for PeerOs {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = Option::<String>::deserialize(deserializer)?;
        Ok(raw
            .as_deref()
            .map(PeerOs::from_tag)
            .unwrap_or(PeerOs::Web))
    }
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
    Local,
    Lan,
    P2p,
    Relay,
}

impl ConnectionPath {
    pub fn display_label(&self) -> &'static str {
        match self {
            ConnectionPath::Local => "This device",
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
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub device_name: String,
    #[serde(default = "default_peer_os")]
    pub os: PeerOs,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub public_key: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub guest_mode: bool,
}

fn default_peer_os() -> PeerOs {
    PeerOs::Web
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignalingEnvelope<T> {
    #[serde(default = "default_protocol_version")]
    pub v: u8,
    #[serde(rename = "type")]
    pub msg_type: String,
    pub room: String,
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default, deserialize_with = "deserialize_u64_lenient")]
    pub ts: u64,
    pub payload: T,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerJoinedPayload {
    pub peer: PeerMetadata,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub roster: Vec<PeerMetadata>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerLeftPayload {
    pub peer_id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub roster: Vec<PeerMetadata>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SdpOfferPayload {
    #[serde(
        default = "default_sdp_offer_type",
        rename = "type",
        deserialize_with = "deserialize_offer_type"
    )]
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
    #[serde(
        default = "default_sdp_answer_type",
        rename = "type",
        deserialize_with = "deserialize_answer_type"
    )]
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
    #[serde(default, deserialize_with = "deserialize_null_default")]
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
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TurnRequestPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WelcomePayload {
    pub peer_id: String,
    pub resume_token: String,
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
    TurnRequest(TurnRequestPayload),
    TurnCredentials(TurnCredentialsResponse),
    Welcome(WelcomePayload),
    Error(SignalingErrorPayload),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignalingMessage {
    #[serde(default = "default_protocol_version")]
    pub v: u8,
    pub room: String,
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default, deserialize_with = "deserialize_u64_lenient")]
    pub ts: u64,
    #[serde(flatten)]
    pub body: SignalingBody,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedSignalingFrame {
    Message(SignalingMessage),
    UnknownType(String),
}

const KNOWN_SIGNALING_TYPES: &[&str] = &[
    "join_room",
    "peer_joined",
    "peer_left",
    "sdp_offer",
    "sdp_answer",
    "ice_candidate",
    "turn_request",
    "turn_credentials",
    "welcome",
    "error",
];

/// Parses an incoming signaling JSON text without aborting on future/unknown message types.
pub fn parse_signaling_frame(raw: &str) -> Result<ParsedSignalingFrame, serde_json::Error> {
    let value: serde_json::Value = serde_json::from_str(raw)?;
    if let Some(msg_type) = value.get("type").and_then(|v| v.as_str()) {
        if !KNOWN_SIGNALING_TYPES.contains(&msg_type) {
            return Ok(ParsedSignalingFrame::UnknownType(msg_type.to_owned()));
        }
    }
    let msg: SignalingMessage = serde_json::from_value(value)?;
    Ok(ParsedSignalingFrame::Message(msg))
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
    #[serde(default = "default_turn_ttl")]
    pub ttl: u64,
    #[serde(default = "default_relay_cap_mb", deserialize_with = "deserialize_null_default")]
    pub relay_cap_mb: u64,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub ice_servers: Vec<IceServerEntry>,
    #[serde(default)]
    pub fallback: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlMessage {
    #[serde(rename_all = "camelCase")]
    Hello {
        #[serde(default = "default_protocol_version")]
        v: u8,
        device_id: String,
        #[serde(default, deserialize_with = "deserialize_null_default")]
        device_name: String,
        #[serde(default = "default_peer_os")]
        os: PeerOs,
        #[serde(default, deserialize_with = "deserialize_null_default")]
        public_key: String,
        nonce: String,
        sig: String,
        #[serde(default, deserialize_with = "deserialize_null_default")]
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

/// Guards against path traversal, symlink/ADS tricks, bidi spoofing, and reserved names.
/// Returns NFC-normalized slash-delimited relative path or `None` if unsafe.
pub fn sanitize_rel_path(rel_path: &str) -> Option<String> {
    let nfc = icu_normalizer::ComposingNormalizerBorrowed::new_nfc();
    let norm = nfc.normalize(rel_path);
    if norm.is_empty() || norm.len() > 1024 || norm.starts_with('/') {
        return None;
    }

    let mut out = Vec::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.len() > 255 {
            return None;
        }
        if seg.ends_with(' ') || seg.ends_with('.') {
            return None;
        }
        if seg.chars().any(|c| {
            c.is_control()
                || r#"\:*?"<>|"#.contains(c)
                || matches!(
                    c,
                    '\u{200B}'..='\u{200F}'
                        | '\u{202A}'..='\u{202E}'
                        | '\u{2066}'..='\u{2069}'
                        | '\u{061C}'
                        | '\u{FEFF}'
                )
        }) {
            return None;
        }
        let lower = seg.to_ascii_lowercase();
        if is_windows_reserved(&lower)
            || lower.ends_with(".klipdrop.part")
            || lower.ends_with(".klipdrop.meta")
        {
            return None;
        }
        out.push(seg.to_owned());
    }

    if out.is_empty() || out.len() > 16 {
        return None;
    }

    let joined = out.join("/");
    let mut has_component = false;
    for comp in std::path::Path::new(&joined).components() {
        has_component = true;
        if !matches!(comp, std::path::Component::Normal(_)) {
            return None;
        }
    }
    if !has_component {
        return None;
    }

    Some(joined)
}

fn is_windows_reserved(lower: &str) -> bool {
    let stem = lower.split('.').next().unwrap_or("");
    matches!(stem, "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.len() == 4
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

const RISKY_MANUAL_EXTENSIONS: &[&str] = &[
    ".desktop", ".lnk", ".url", ".bat", ".cmd", ".ps1", ".vbs", ".js",
    ".sh", ".command", ".app", ".exe", ".msi", ".scr", ".jar", ".appimage",
];

/// Returns true if an offer path is a dotfile/dotdir or has a risky executable/shortcut extension
/// that must never be auto-accepted even from trusted peers.
pub fn requires_manual_approval_path(clean_rel: &str) -> bool {
    let mut last_seg = "";
    for seg in clean_rel.split('/') {
        if seg.starts_with('.') {
            return true;
        }
        last_seg = seg;
    }
    let lower = last_seg.to_ascii_lowercase();
    RISKY_MANUAL_EXTENSIONS
        .iter()
        .any(|ext| lower.ends_with(ext))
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
