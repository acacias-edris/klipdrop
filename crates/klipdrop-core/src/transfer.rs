use std::collections::HashMap;
use std::ffi::OsString;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::fs::{self, File, OpenOptions};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{broadcast, oneshot};

use crate::protocol::{
    encode_data_frame, requires_manual_approval_path, sanitize_rel_path, unix_timestamp_ms,
    utc_date_string, ClipboardKind, ConnectionPath, ControlMessage, DataChunkHeader,
    DuplicatePolicy, FileAcceptAction, FileAckStatus, CHUNK_SIZE, FLAG_ABORT, FLAG_EOF,
    FLAG_INLINE_IMAGE, HIGH_WATER_MARK, LOW_WATER_MARK,
};
use crate::{CoreError, CoreEvent};

#[async_trait]
pub trait DataChannelSink: Send + Sync {
    async fn send_bytes(&self, data: Bytes) -> Result<(), CoreError>;
    async fn outstanding_bytes(&self) -> Result<usize, CoreError>;
}

#[derive(Debug, Clone, Default)]
pub struct CancelFlag {
    inner: Arc<AtomicBool>,
}

impl CancelFlag {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.inner.store(true, Ordering::Release);
    }

    pub fn is_canceled(&self) -> bool {
        self.inner.load(Ordering::Acquire)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileOfferInfo {
    pub transfer_id: u32,
    pub batch_id: String,
    pub rel_path: String,
    pub size: u64,
    pub mime: String,
    pub sha256: String,
    pub mtime_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileAcceptInfo {
    pub transfer_id: u32,
    pub action: FileAcceptAction,
    pub resolved_name: String,
    pub resume_offset: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileAckInfo {
    pub transfer_id: u32,
    pub status: FileAckStatus,
    pub bytes_received: u64,
    pub sha256: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PartialMeta {
    offer_sha256: String,
    total_size: u64,
}

pub async fn sha256_file_async(path: &Path) -> Result<String, CoreError> {
    let mut file = File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; CHUNK_SIZE];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn sha256_bytes_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

async fn wait_for_low_buffer(
    sink: &dyn DataChannelSink,
    cancel: &CancelFlag,
) -> Result<(), CoreError> {
    if sink.outstanding_bytes().await? < HIGH_WATER_MARK {
        return Ok(());
    }
    loop {
        if cancel.is_canceled() {
            return Err(CoreError::Canceled);
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
        if sink.outstanding_bytes().await? <= LOW_WATER_MARK {
            return Ok(());
        }
    }
}

/// Streams file payload frames starting at `resume_offset` (which must be a multiple of `CHUNK_SIZE`).
/// Sets `FLAG_EOF` on the final data chunk (or sends one empty `FLAG_EOF` frame for 0-byte files).
pub async fn stream_file_frames(
    transfer_id: u32,
    path: &Path,
    file_size: u64,
    resume_offset: u64,
    sink: &dyn DataChannelSink,
    cancel: &CancelFlag,
    progress_cb: Option<&(dyn Fn(u64, u64) + Send + Sync)>,
) -> Result<(), CoreError> {
    if resume_offset > file_size || resume_offset % (CHUNK_SIZE as u64) != 0 {
        return Err(CoreError::Protocol(
            crate::protocol::ProtocolError::InvalidMessage(format!(
                "invalid resume_offset {resume_offset} for size {file_size}"
            )),
        ));
    }

    if file_size == 0 {
        let frame = encode_data_frame(
            DataChunkHeader {
                transfer_id,
                chunk_index: 0,
                payload_len: 0,
                flags: FLAG_EOF,
            },
            &[],
        )?;
        sink.send_bytes(frame).await?;
        if let Some(cb) = progress_cb {
            cb(0, 0);
        }
        return Ok(());
    }

    let mut file = File::open(path).await?;
    file.seek(SeekFrom::Start(resume_offset)).await?;

    let mut offset = resume_offset;
    let mut chunk_index = (resume_offset / (CHUNK_SIZE as u64)) as u32;
    let mut buf = vec![0u8; CHUNK_SIZE];

    while offset < file_size {
        if cancel.is_canceled() {
            let abort_frame = encode_data_frame(
                DataChunkHeader {
                    transfer_id,
                    chunk_index: 0,
                    payload_len: 0,
                    flags: FLAG_ABORT,
                },
                &[],
            )?;
            let _ = sink.send_bytes(abort_frame).await;
            return Err(CoreError::Canceled);
        }

        wait_for_low_buffer(sink, cancel).await?;

        let remaining = (file_size - offset) as usize;
        let to_read = remaining.min(CHUNK_SIZE);
        let mut filled = 0usize;
        while filled < to_read {
            let n = file.read(&mut buf[filled..to_read]).await?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            return Err(CoreError::Io(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "source file truncated during send",
            )));
        }

        offset += filled as u64;
        let is_last = offset >= file_size;
        let flags = if is_last { FLAG_EOF } else { 0 };

        let frame = encode_data_frame(
            DataChunkHeader {
                transfer_id,
                chunk_index,
                payload_len: filled as u32,
                flags,
            },
            &buf[..filled],
        )?;
        sink.send_bytes(frame).await?;
        chunk_index += 1;
        if let Some(cb) = progress_cb {
            cb(offset, file_size);
        }
    }

    Ok(())
}

pub async fn stream_inline_image_frames(
    transfer_id: u32,
    bytes: &[u8],
    sink: &dyn DataChannelSink,
    cancel: &CancelFlag,
) -> Result<(), CoreError> {
    if bytes.is_empty() {
        let frame = encode_data_frame(
            DataChunkHeader {
                transfer_id,
                chunk_index: 0,
                payload_len: 0,
                flags: FLAG_INLINE_IMAGE | FLAG_EOF,
            },
            &[],
        )?;
        sink.send_bytes(frame).await?;
        return Ok(());
    }

    let mut offset = 0usize;
    let mut chunk_index = 0u32;
    while offset < bytes.len() {
        if cancel.is_canceled() {
            return Err(CoreError::Canceled);
        }
        wait_for_low_buffer(sink, cancel).await?;
        let end = (offset + CHUNK_SIZE).min(bytes.len());
        let slice = &bytes[offset..end];
        let is_last = end >= bytes.len();
        let flags = FLAG_INLINE_IMAGE | if is_last { FLAG_EOF } else { 0 };
        let frame = encode_data_frame(
            DataChunkHeader {
                transfer_id,
                chunk_index,
                payload_len: slice.len() as u32,
                flags,
            },
            slice,
        )?;
        sink.send_bytes(frame).await?;
        offset = end;
        chunk_index += 1;
    }
    Ok(())
}

pub struct OutgoingTransferWaiters {
    pub accept_rx: oneshot::Receiver<FileAcceptInfo>,
    pub ack_rx: oneshot::Receiver<FileAckInfo>,
}

/// Coordinates outgoing file offer/accept/ack handshake and streaming.
#[allow(clippy::too_many_arguments)]
pub async fn send_file_with_handshake<F>(
    transfer_id: u32,
    batch_id: String,
    peer_id: String,
    path: PathBuf,
    rel_path: String,
    mime: String,
    sink: Arc<dyn DataChannelSink>,
    cancel: CancelFlag,
    waiters: OutgoingTransferWaiters,
    send_control: F,
    events_tx: Option<broadcast::Sender<CoreEvent>>,
) -> Result<FileAckInfo, CoreError>
where
    F: FnOnce(ControlMessage) -> Result<(), CoreError>,
{
    let meta = fs::metadata(&path).await?;
    let file_size = meta.len();
    if let Some(tx) = &events_tx {
        let _ = tx.send(CoreEvent::TransferStarted {
            peer_id: peer_id.clone(),
            transfer_id,
            rel_path: rel_path.clone(),
            total_bytes: file_size,
            outgoing: true,
        });
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or_else(unix_timestamp_ms);

    let sha256 = sha256_file_async(&path).await?;
    if cancel.is_canceled() {
        return Err(CoreError::Canceled);
    }

    let offer = ControlMessage::FileOffer {
        transfer_id,
        batch_id,
        rel_path: rel_path.clone(),
        size: file_size,
        mime,
        sha256,
        mtime_ms,
    };
    send_control(offer)?;

    let mut accept_rx = waiters.accept_rx;
    let mut ack_rx = waiters.ack_rx;

    let accept = tokio::select! {
        res = &mut accept_rx => {
            res.map_err(|_| CoreError::Protocol(crate::protocol::ProtocolError::InvalidMessage(
                "file_accept waiter dropped".to_owned(),
            )))?
        }
        res = &mut ack_rx => {
            let ack = res.map_err(|_| CoreError::Protocol(crate::protocol::ProtocolError::InvalidMessage(
                "file_ack waiter dropped".to_owned(),
            )))?;
            if let Some(tx) = &events_tx {
                let _ = tx.send(CoreEvent::TransferFinished {
                    peer_id,
                    transfer_id,
                    rel_path,
                    status: ack.status,
                    saved_path: None,
                });
            }
            return Ok(ack);
        }
        _ = tokio::time::sleep(Duration::from_secs(300)) => {
            return Err(CoreError::Protocol(crate::protocol::ProtocolError::InvalidMessage(
                "timed out waiting for file_accept".to_owned(),
            )));
        }
    };

    if accept.action == FileAcceptAction::Skip {
        let ack = match tokio::time::timeout(Duration::from_secs(5), ack_rx).await {
            Ok(Ok(ack)) => ack,
            _ => FileAckInfo {
                transfer_id,
                status: FileAckStatus::Skipped,
                bytes_received: 0,
                sha256: String::new(),
                error: None,
            },
        };
        if let Some(tx) = &events_tx {
            let _ = tx.send(CoreEvent::TransferFinished {
                peer_id,
                transfer_id,
                rel_path,
                status: ack.status,
                saved_path: None,
            });
        }
        return Ok(ack);
    }

    let last_emit = std::sync::Mutex::new(Instant::now() - Duration::from_secs(1));
    let progress_events = events_tx.clone();
    let progress_peer = peer_id.clone();
    let progress_rel = rel_path.clone();
    let progress_cb = move |bytes_done: u64, total: u64| {
        if let Some(tx) = &progress_events {
            let mut guard = last_emit.lock().unwrap_or_else(|e| e.into_inner());
            if bytes_done >= total || guard.elapsed() >= Duration::from_millis(100) {
                *guard = Instant::now();
                let _ = tx.send(CoreEvent::TransferProgress {
                    peer_id: progress_peer.clone(),
                    transfer_id,
                    rel_path: progress_rel.clone(),
                    bytes_transferred: bytes_done,
                    total_bytes: total,
                });
            }
        }
    };

    stream_file_frames(
        transfer_id,
        &path,
        file_size,
        accept.resume_offset,
        sink.as_ref(),
        &cancel,
        Some(&progress_cb),
    )
    .await?;

    let ack = tokio::time::timeout(Duration::from_secs(30), ack_rx)
        .await
        .map_err(|_| {
            CoreError::Protocol(crate::protocol::ProtocolError::InvalidMessage(
                "timed out waiting for file_ack".to_owned(),
            ))
        })?
        .map_err(|_| {
            CoreError::Protocol(crate::protocol::ProtocolError::InvalidMessage(
                "file_ack waiter dropped".to_owned(),
            ))
        })?;

    if let Some(tx) = &events_tx {
        let _ = tx.send(CoreEvent::TransferFinished {
            peer_id,
            transfer_id,
            rel_path,
            status: ack.status,
            saved_path: None,
        });
    }

    Ok(ack)
}

struct ActiveIncomingFile {
    from_peer_id: String,
    offer: FileOfferInfo,
    resolved_rel: String,
    final_path: PathBuf,
    part_path: PathBuf,
    meta_path: PathBuf,
    file: File,
    hasher: Sha256,
    bytes_received: u64,
    expected_chunk_index: u32,
    last_progress_emit: Instant,
}

struct IncomingImageState {
    from_peer_id: String,
    device_name: String,
    path: ConnectionPath,
    item_id: String,
    mime: String,
    sha256: String,
    sensitive: bool,
    created_at: u64,
    chunks: Vec<u8>,
    hasher: Sha256,
}

#[derive(Debug, Clone)]
pub struct PendingOffer {
    pub from_peer_id: String,
    pub device_name: String,
    pub is_guest: bool,
    pub offer: FileOfferInfo,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OfferGateResult {
    RejectInvalidPath,
    RejectLimit { error: &'static str },
    QueuePending { clean_rel: String },
    AutoAccept { clean_rel: String },
}

const MAX_ACTIVE_TRANSFERS_PER_PEER: usize = 8;
const MAX_PENDING_OFFERS_PER_PEER: usize = 256;
const MIN_FREE_DISK_HEADROOM_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_INLINE_IMAGE_TOTAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_INLINE_IMAGES_PER_PEER: usize = 4;

pub struct IncomingTransferManager {
    download_dir: PathBuf,
    default_policy: DuplicatePolicy,
    active_files: HashMap<(String, u32), ActiveIncomingFile>,
    pending_offers: HashMap<(String, u32), PendingOffer>,
    incoming_images: HashMap<(String, u32), IncomingImageState>,
    events_tx: Option<broadcast::Sender<CoreEvent>>,
}

impl IncomingTransferManager {
    pub fn new(
        download_dir: PathBuf,
        default_policy: DuplicatePolicy,
        events_tx: Option<broadcast::Sender<CoreEvent>>,
    ) -> Self {
        Self {
            download_dir,
            default_policy,
            active_files: HashMap::new(),
            pending_offers: HashMap::new(),
            incoming_images: HashMap::new(),
            events_tx,
        }
    }

    pub fn set_default_policy(&mut self, policy: DuplicatePolicy) {
        self.default_policy = policy;
    }

    pub fn set_download_dir(&mut self, dir: PathBuf) {
        self.download_dir = dir;
    }

    pub fn queue_pending_offer(&mut self, pending: PendingOffer) -> bool {
        let key = (pending.from_peer_id.clone(), pending.offer.transfer_id);
        if !self.pending_offers.contains_key(&key) {
            let peer_pending = self
                .pending_offers
                .keys()
                .filter(|(peer_id, _)| peer_id == &pending.from_peer_id)
                .count();
            if peer_pending >= MAX_PENDING_OFFERS_PER_PEER {
                return false;
            }
        }
        self.pending_offers.insert(key, pending);
        true
    }

    pub fn take_pending_offer(&mut self, peer_id: &str, transfer_id: u32) -> Option<PendingOffer> {
        self.pending_offers.remove(&(peer_id.to_owned(), transfer_id))
    }

    pub fn gate_incoming_offer(
        &mut self,
        from_peer_id: &str,
        device_name: &str,
        trusted: bool,
        is_guest: bool,
        require_untrusted_approval: bool,
        offer: FileOfferInfo,
    ) -> OfferGateResult {
        let Some(clean_rel) = sanitize_rel_path(&offer.rel_path) else {
            return OfferGateResult::RejectInvalidPath;
        };

        let needs_manual = is_guest
            || (!trusted && require_untrusted_approval)
            || requires_manual_approval_path(&clean_rel);

        if needs_manual {
            let mut sanitized_offer = offer;
            sanitized_offer.rel_path = clean_rel.clone();
            if !self.queue_pending_offer(PendingOffer {
                from_peer_id: from_peer_id.to_owned(),
                device_name: device_name.to_owned(),
                is_guest,
                offer: sanitized_offer,
            }) {
                return OfferGateResult::RejectLimit {
                    error: "too_many_pending_offers",
                };
            }
            return OfferGateResult::QueuePending { clean_rel };
        }

        OfferGateResult::AutoAccept { clean_rel }
    }

    /// Resolves and prepares an incoming `FileOffer`, returning the control message(s) to send back.
    pub async fn handle_file_offer(
        &mut self,
        from_peer_id: &str,
        is_guest: bool,
        offer: FileOfferInfo,
        policy_override: Option<DuplicatePolicy>,
    ) -> Result<Vec<ControlMessage>, CoreError> {
        let Some(clean_rel) = sanitize_rel_path(&offer.rel_path) else {
            return Ok(vec![ControlMessage::FileAck {
                transfer_id: offer.transfer_id,
                status: FileAckStatus::Error,
                bytes_received: 0,
                sha256: String::new(),
                error: Some("invalid_path".to_owned()),
            }]);
        };

        let key = (from_peer_id.to_owned(), offer.transfer_id);
        let active_for_peer = self
            .active_files
            .keys()
            .filter(|(p, _)| p == from_peer_id)
            .count();
        if !self.active_files.contains_key(&key) && active_for_peer >= MAX_ACTIVE_TRANSFERS_PER_PEER
        {
            return Ok(vec![ControlMessage::FileAck {
                transfer_id: offer.transfer_id,
                status: FileAckStatus::Error,
                bytes_received: 0,
                sha256: String::new(),
                error: Some("too_many_active_transfers".to_owned()),
            }]);
        }

        let pending_for_peer = self
            .pending_offers
            .keys()
            .filter(|(p, _)| p == from_peer_id)
            .count();
        if pending_for_peer >= MAX_PENDING_OFFERS_PER_PEER {
            return Ok(vec![ControlMessage::FileAck {
                transfer_id: offer.transfer_id,
                status: FileAckStatus::Error,
                bytes_received: 0,
                sha256: String::new(),
                error: Some("too_many_pending_offers".to_owned()),
            }]);
        }

        let base_dir = if is_guest {
            self.download_dir
                .join(format!("Guest-{}", utc_date_string()))
        } else {
            self.download_dir.clone()
        };
        fs::create_dir_all(&base_dir).await?;
        let canonical_base = fs::canonicalize(&base_dir).await?;

        if let Some(available) = available_disk_space_async(&canonical_base).await {
            if offer.size.saturating_add(MIN_FREE_DISK_HEADROOM_BYTES) > available {
                return Ok(vec![ControlMessage::FileAck {
                    transfer_id: offer.transfer_id,
                    status: FileAckStatus::Error,
                    bytes_received: 0,
                    sha256: String::new(),
                    error: Some("insufficient_disk_space".to_owned()),
                }]);
            }
        }

        let Some(target_path) = resolve_safe_target_path(&canonical_base, &clean_rel).await? else {
            return Ok(vec![ControlMessage::FileAck {
                transfer_id: offer.transfer_id,
                status: FileAckStatus::Error,
                bytes_received: 0,
                sha256: String::new(),
                error: Some("invalid_path".to_owned()),
            }]);
        };

        // Case A: Exact duplicate check (file exists, same size, same SHA-256).
        if let Ok(existing_meta) = fs::symlink_metadata(&target_path).await {
            if existing_meta.file_type().is_file() && existing_meta.len() == offer.size {
                let local_sha = sha256_file_nofollow_async(&target_path).await?;
                if local_sha == offer.sha256 {
                    self.emit_finished(
                        from_peer_id,
                        offer.transfer_id,
                        &clean_rel,
                        FileAckStatus::Skipped,
                        Some(target_path),
                    );
                    return Ok(vec![
                        ControlMessage::FileAccept {
                            transfer_id: offer.transfer_id,
                            action: FileAcceptAction::Skip,
                            resolved_name: clean_rel,
                            resume_offset: 0,
                        },
                        ControlMessage::FileAck {
                            transfer_id: offer.transfer_id,
                            status: FileAckStatus::Skipped,
                            bytes_received: 0,
                            sha256: offer.sha256,
                            error: None,
                        },
                    ]);
                }
            }
        }

        // Case B: Chunk-aligned resume check (.klipdrop.part + .klipdrop.meta).
        let part_path = sidecar_path(&target_path, ".klipdrop.part");
        let meta_path = sidecar_path(&target_path, ".klipdrop.meta");
        if let Some((aligned, hasher, file)) =
            try_prepare_resume(&part_path, &meta_path, &offer).await?
        {
            let key = (from_peer_id.to_owned(), offer.transfer_id);
            self.active_files.insert(
                key,
                ActiveIncomingFile {
                    from_peer_id: from_peer_id.to_owned(),
                    offer: offer.clone(),
                    resolved_rel: clean_rel.clone(),
                    final_path: target_path,
                    part_path,
                    meta_path,
                    file,
                    hasher,
                    bytes_received: aligned,
                    expected_chunk_index: (aligned / (CHUNK_SIZE as u64)) as u32,
                    last_progress_emit: Instant::now() - Duration::from_secs(1),
                },
            );
            if let Some(tx) = &self.events_tx {
                let _ = tx.send(CoreEvent::TransferStarted {
                    peer_id: from_peer_id.to_owned(),
                    transfer_id: offer.transfer_id,
                    rel_path: clean_rel.clone(),
                    total_bytes: offer.size,
                    outgoing: false,
                });
            }
            return Ok(vec![ControlMessage::FileAccept {
                transfer_id: offer.transfer_id,
                action: FileAcceptAction::Accept,
                resolved_name: clean_rel,
                resume_offset: aligned,
            }]);
        }

        // Case C: Name collision with different hash.
        let policy = policy_override.unwrap_or(self.default_policy);
        let mut action = FileAcceptAction::Accept;
        let mut resolved_rel = clean_rel.clone();
        let mut final_path = target_path;

        if fs::symlink_metadata(&final_path).await.is_ok() {
            match policy {
                DuplicatePolicy::Skip => {
                    self.emit_finished(
                        from_peer_id,
                        offer.transfer_id,
                        &clean_rel,
                        FileAckStatus::Skipped,
                        Some(final_path),
                    );
                    return Ok(vec![
                        ControlMessage::FileAccept {
                            transfer_id: offer.transfer_id,
                            action: FileAcceptAction::Skip,
                            resolved_name: clean_rel,
                            resume_offset: 0,
                        },
                        ControlMessage::FileAck {
                            transfer_id: offer.transfer_id,
                            status: FileAckStatus::Skipped,
                            bytes_received: 0,
                            sha256: offer.sha256,
                            error: None,
                        },
                    ]);
                }
                DuplicatePolicy::Rename => {
                    action = FileAcceptAction::Rename;
                    let (new_rel, new_path) =
                        find_unique_rename(&canonical_base, &clean_rel).await?;
                    resolved_rel = new_rel;
                    final_path = new_path;
                }
                DuplicatePolicy::Overwrite => {
                    action = FileAcceptAction::Overwrite;
                }
            }
        }

        let part_path = sidecar_path(&final_path, ".klipdrop.part");
        let meta_path = sidecar_path(&final_path, ".klipdrop.meta");

        if is_symlink(&part_path).await? || is_symlink(&meta_path).await? {
            return Ok(vec![ControlMessage::FileAck {
                transfer_id: offer.transfer_id,
                status: FileAckStatus::Error,
                bytes_received: 0,
                sha256: String::new(),
                error: Some("invalid_path".to_owned()),
            }]);
        }

        write_partial_meta(&meta_path, &offer).await?;
        let file = create_new_part_file(&part_path).await?;

        let key = (from_peer_id.to_owned(), offer.transfer_id);
        self.active_files.insert(
            key,
            ActiveIncomingFile {
                from_peer_id: from_peer_id.to_owned(),
                offer: offer.clone(),
                resolved_rel: resolved_rel.clone(),
                final_path,
                part_path,
                meta_path,
                file,
                hasher: Sha256::new(),
                bytes_received: 0,
                expected_chunk_index: 0,
                last_progress_emit: Instant::now() - Duration::from_secs(1),
            },
        );

        if let Some(tx) = &self.events_tx {
            let _ = tx.send(CoreEvent::TransferStarted {
                peer_id: from_peer_id.to_owned(),
                transfer_id: offer.transfer_id,
                rel_path: resolved_rel.clone(),
                total_bytes: offer.size,
                outgoing: false,
            });
        }

        Ok(vec![ControlMessage::FileAccept {
            transfer_id: offer.transfer_id,
            action,
            resolved_name: resolved_rel,
            resume_offset: 0,
        }])
    }

    /// Processes a decoded binary `data` frame for either a file transfer or an inline image.
    /// Returns an optional `FileAck` when the transfer completes, errors, or aborts.
    pub async fn handle_data_frame(
        &mut self,
        from_peer_id: &str,
        header: DataChunkHeader,
        payload: &[u8],
    ) -> Result<Option<ControlMessage>, CoreError> {
        if (header.flags & FLAG_INLINE_IMAGE) != 0 {
            self.handle_inline_image_frame(from_peer_id, header, payload);
            return Ok(None);
        }

        let key = (from_peer_id.to_owned(), header.transfer_id);
        let Some(mut state) = self.active_files.remove(&key) else {
            return Ok(None);
        };

        // 1. Check FLAG_ABORT first (web abort frames always carry chunk_index = 0).
        if (header.flags & FLAG_ABORT) != 0 {
            drop(state.file);
            let _ = fs::remove_file(&state.part_path).await;
            let _ = fs::remove_file(&state.meta_path).await;
            self.emit_finished(
                &state.from_peer_id,
                state.offer.transfer_id,
                &state.resolved_rel,
                FileAckStatus::Aborted,
                None,
            );
            return Ok(Some(ControlMessage::FileAck {
                transfer_id: state.offer.transfer_id,
                status: FileAckStatus::Aborted,
                bytes_received: state.bytes_received,
                sha256: String::new(),
                error: Some("Transfer aborted by sender".to_owned()),
            }));
        }

        // 2. Validate chunk_index sequence.
        if header.chunk_index != state.expected_chunk_index {
            drop(state.file);
            let _ = fs::remove_file(&state.part_path).await;
            let _ = fs::remove_file(&state.meta_path).await;
            self.emit_finished(
                &state.from_peer_id,
                state.offer.transfer_id,
                &state.resolved_rel,
                FileAckStatus::Error,
                None,
            );
            return Ok(Some(ControlMessage::FileAck {
                transfer_id: state.offer.transfer_id,
                status: FileAckStatus::Error,
                bytes_received: state.bytes_received,
                sha256: String::new(),
                error: Some(format!(
                    "unexpected chunk_index {}, expected {}",
                    header.chunk_index, state.expected_chunk_index
                )),
            }));
        }
        state.expected_chunk_index += 1;

        // Enforce offer.size bound before appending payload bytes to disk.
        if state.bytes_received.saturating_add(payload.len() as u64) > state.offer.size {
            drop(state.file);
            let _ = fs::remove_file(&state.part_path).await;
            let _ = fs::remove_file(&state.meta_path).await;
            self.emit_finished(
                &state.from_peer_id,
                state.offer.transfer_id,
                &state.resolved_rel,
                FileAckStatus::Error,
                None,
            );
            return Ok(Some(ControlMessage::FileAck {
                transfer_id: state.offer.transfer_id,
                status: FileAckStatus::Error,
                bytes_received: state.bytes_received,
                sha256: String::new(),
                error: Some("size_exceeded".to_owned()),
            }));
        }

        // 3. Write payload (if non-empty) and update SHA-256.
        if !payload.is_empty() {
            state.file.write_all(payload).await?;
            state.hasher.update(payload);
            state.bytes_received += payload.len() as u64;
        }

        let is_eof = (header.flags & FLAG_EOF) != 0;
        if is_eof || state.last_progress_emit.elapsed() >= Duration::from_millis(100) {
            state.last_progress_emit = Instant::now();
            if let Some(tx) = &self.events_tx {
                let _ = tx.send(CoreEvent::TransferProgress {
                    peer_id: state.from_peer_id.clone(),
                    transfer_id: state.offer.transfer_id,
                    rel_path: state.resolved_rel.clone(),
                    bytes_transferred: state.bytes_received,
                    total_bytes: state.offer.size,
                });
            }
        }

        if !is_eof {
            self.active_files.insert(key, state);
            return Ok(None);
        }

        // 4. Finalize on FLAG_EOF.
        state.file.flush().await?;
        state.file.sync_all().await?;
        drop(state.file);

        let computed_sha = hex::encode(state.hasher.finalize());
        let ok = computed_sha == state.offer.sha256 && state.bytes_received == state.offer.size;

        if ok {
            fs::rename(&state.part_path, &state.final_path).await?;
            crate::mark_downloaded_async(&state.final_path).await;
            let _ = fs::remove_file(&state.meta_path).await;
            self.emit_finished(
                &state.from_peer_id,
                state.offer.transfer_id,
                &state.resolved_rel,
                FileAckStatus::VerifiedSha256,
                Some(state.final_path),
            );
            Ok(Some(ControlMessage::FileAck {
                transfer_id: state.offer.transfer_id,
                status: FileAckStatus::VerifiedSha256,
                bytes_received: state.bytes_received,
                sha256: computed_sha,
                error: None,
            }))
        } else {
            let _ = fs::remove_file(&state.part_path).await;
            let _ = fs::remove_file(&state.meta_path).await;
            self.emit_finished(
                &state.from_peer_id,
                state.offer.transfer_id,
                &state.resolved_rel,
                FileAckStatus::HashMismatch,
                None,
            );
            Ok(Some(ControlMessage::FileAck {
                transfer_id: state.offer.transfer_id,
                status: FileAckStatus::HashMismatch,
                bytes_received: state.bytes_received,
                sha256: computed_sha,
                error: Some("SHA-256 verification failed".to_owned()),
            }))
        }
    }

    pub fn register_inline_image(
        &mut self,
        from_peer_id: &str,
        device_name: &str,
        path: ConnectionPath,
        item_id: String,
        transfer_id: u32,
        mime: String,
        sha256: String,
        sensitive: bool,
        created_at: u64,
    ) -> bool {
        let key = (from_peer_id.to_owned(), transfer_id);
        if !self.incoming_images.contains_key(&key) {
            let in_progress_for_peer = self
                .incoming_images
                .keys()
                .filter(|(p, _)| p == from_peer_id)
                .count();
            if in_progress_for_peer >= MAX_INLINE_IMAGES_PER_PEER {
                return false;
            }
        }
        let total_buffered: usize = self
            .incoming_images
            .values()
            .map(|state| state.chunks.len())
            .sum();
        if total_buffered >= MAX_INLINE_IMAGE_TOTAL_BYTES {
            return false;
        }
        self.incoming_images.insert(
            key,
            IncomingImageState {
                from_peer_id: from_peer_id.to_owned(),
                device_name: device_name.to_owned(),
                path,
                item_id,
                mime,
                sha256,
                sensitive,
                created_at,
                chunks: Vec::new(),
                hasher: Sha256::new(),
            },
        );
        true
    }

    pub fn handle_inline_image_frame(
        &mut self,
        from_peer_id: &str,
        header: DataChunkHeader,
        payload: &[u8],
    ) -> bool {
        let key = (from_peer_id.to_owned(), header.transfer_id);
        let Some(mut img) = self.incoming_images.remove(&key) else {
            return false;
        };
        if !payload.is_empty() {
            let other_bytes: usize = self
                .incoming_images
                .values()
                .map(|state| state.chunks.len())
                .sum();
            let next_total = other_bytes
                .saturating_add(img.chunks.len())
                .saturating_add(payload.len());
            if next_total > MAX_INLINE_IMAGE_TOTAL_BYTES {
                return false;
            }
            img.hasher.update(payload);
            img.chunks.extend_from_slice(payload);
        }
        if (header.flags & FLAG_EOF) == 0 {
            self.incoming_images.insert(key, img);
            return true;
        }
        let computed = hex::encode(img.hasher.finalize());
        if computed != img.sha256 {
            return false;
        }
        if let Some(tx) = &self.events_tx {
            let _ = tx.send(CoreEvent::ClipboardReceived {
                peer_id: img.from_peer_id,
                device_name: img.device_name,
                path: img.path,
                item_id: img.item_id,
                kind: ClipboardKind::Image,
                mime: img.mime,
                text: None,
                image_bytes: Some(img.chunks),
                sha256: img.sha256,
                sensitive: img.sensitive,
                created_at: img.created_at,
            });
        }
        true
    }

    fn emit_finished(
        &self,
        peer_id: &str,
        transfer_id: u32,
        rel_path: &str,
        status: FileAckStatus,
        saved_path: Option<PathBuf>,
    ) {
        if let Some(tx) = &self.events_tx {
            let _ = tx.send(CoreEvent::TransferFinished {
                peer_id: peer_id.to_owned(),
                transfer_id,
                rel_path: rel_path.to_owned(),
                status,
                saved_path,
            });
        }
    }
}

fn sidecar_path(target: &Path, suffix: &str) -> PathBuf {
    let mut os: OsString = target.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

async fn is_symlink(path: &Path) -> Result<bool, CoreError> {
    match fs::symlink_metadata(path).await {
        Ok(meta) => Ok(meta.file_type().is_symlink()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

async fn resolve_safe_target_path(
    canonical_base: &Path,
    clean_rel: &str,
) -> Result<Option<PathBuf>, CoreError> {
    let segments: Vec<&str> = clean_rel.split('/').collect();
    if segments.is_empty() {
        return Ok(None);
    }

    let mut cur = canonical_base.to_path_buf();
    for dir_seg in &segments[..segments.len() - 1] {
        cur.push(dir_seg);
        match fs::symlink_metadata(&cur).await {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                    return Ok(None);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&cur).await?;
            }
            Err(e) => return Err(e.into()),
        }
    }

    let canonical_parent = fs::canonicalize(&cur).await?;
    if !canonical_parent.starts_with(canonical_base) {
        return Ok(None);
    }

    cur.push(segments[segments.len() - 1]);
    match fs::symlink_metadata(&cur).await {
        Ok(meta) => {
            if meta.file_type().is_symlink() || meta.file_type().is_dir() {
                return Ok(None);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }

    Ok(Some(cur))
}

async fn open_readonly_nofollow(path: &Path) -> Result<File, CoreError> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    Ok(opts.open(path).await?)
}

async fn sha256_file_nofollow_async(path: &Path) -> Result<String, CoreError> {
    let mut file = open_readonly_nofollow(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; CHUNK_SIZE];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

async fn create_new_part_file(part_path: &Path) -> Result<File, CoreError> {
    match fs::remove_file(part_path).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    Ok(opts.open(part_path).await?)
}

async fn write_partial_meta(meta_path: &Path, offer: &FileOfferInfo) -> Result<(), CoreError> {
    let meta = PartialMeta {
        offer_sha256: offer.sha256.clone(),
        total_size: offer.size,
    };
    let json = serde_json::to_vec(&meta)
        .map_err(|e| CoreError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, e)))?;
    match fs::remove_file(meta_path).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(meta_path).await?;
    file.write_all(&json).await?;
    file.flush().await?;
    Ok(())
}

async fn try_prepare_resume(
    part_path: &Path,
    meta_path: &Path,
    offer: &FileOfferInfo,
) -> Result<Option<(u64, Sha256, File)>, CoreError> {
    let Ok(meta_lstat) = fs::symlink_metadata(meta_path).await else {
        return Ok(None);
    };
    if !meta_lstat.file_type().is_file() {
        return Ok(None);
    }
    let mut meta_file = open_readonly_nofollow(meta_path).await?;
    let mut meta_bytes = Vec::new();
    meta_file.read_to_end(&mut meta_bytes).await?;

    let Ok(meta) = serde_json::from_slice::<PartialMeta>(&meta_bytes) else {
        return Ok(None);
    };
    if meta.offer_sha256 != offer.sha256 || meta.total_size != offer.size {
        return Ok(None);
    }
    let Ok(part_meta) = fs::symlink_metadata(part_path).await else {
        return Ok(None);
    };
    if !part_meta.file_type().is_file() {
        return Ok(None);
    }

    let part_len = part_meta.len().min(offer.size);
    let aligned = (part_len / (CHUNK_SIZE as u64)) * (CHUNK_SIZE as u64);

    let mut opts = OpenOptions::new();
    opts.read(true).write(true);
    #[cfg(unix)]
    {
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(part_path).await?;
    file.set_len(aligned).await?;
    file.seek(SeekFrom::Start(0)).await?;

    let mut hasher = Sha256::new();
    let mut remaining = aligned;
    let mut buf = vec![0u8; CHUNK_SIZE];
    while remaining > 0 {
        let to_read = (remaining as usize).min(CHUNK_SIZE);
        let n = file.read(&mut buf[..to_read]).await?;
        if n == 0 {
            return Ok(None);
        }
        hasher.update(&buf[..n]);
        remaining -= n as u64;
    }

    file.seek(SeekFrom::Start(aligned)).await?;
    Ok(Some((aligned, hasher, file)))
}

async fn find_unique_rename(
    base_dir: &Path,
    clean_rel: &str,
) -> Result<(String, PathBuf), CoreError> {
    let (dir_part, file_name) = match clean_rel.rfind('/') {
        Some(idx) => (&clean_rel[..idx], &clean_rel[idx + 1..]),
        None => ("", clean_rel),
    };

    for idx in 1..10_000u32 {
        let candidate_name = make_rename_candidate(file_name, idx);
        let candidate_rel = if dir_part.is_empty() {
            candidate_name
        } else {
            format!("{dir_part}/{candidate_name}")
        };
        let mut candidate_path = base_dir.to_path_buf();
        for seg in candidate_rel.split('/') {
            candidate_path.push(seg);
        }
        let part_path = sidecar_path(&candidate_path, ".klipdrop.part");
        let meta_path = sidecar_path(&candidate_path, ".klipdrop.meta");
        let exists_main = fs::symlink_metadata(&candidate_path).await.is_ok();
        let exists_part = fs::symlink_metadata(&part_path).await.is_ok();
        let exists_meta = fs::symlink_metadata(&meta_path).await.is_ok();
        if !exists_main && !exists_part && !exists_meta {
            return Ok((candidate_rel, candidate_path));
        }
    }

    Err(CoreError::Io(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "unable to find unique rename candidate",
    )))
}

fn make_rename_candidate(name: &str, index: u32) -> String {
    match name.rfind('.') {
        Some(dot) if dot > 0 => format!("{} ({}){}", &name[..dot], index, &name[dot..]),
        _ => format!("{name} ({index})"),
    }
}

async fn available_disk_space_async(path: &Path) -> Option<u64> {
    let owned = path.to_path_buf();
    tokio::task::spawn_blocking(move || available_disk_space_sync(&owned))
        .await
        .ok()
        .flatten()
}

#[cfg(unix)]
fn available_disk_space_sync(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc == 0 {
        Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
    } else {
        None
    }
}

#[cfg(windows)]
fn available_disk_space_sync(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    extern "system" {
        fn GetDiskFreeSpaceExW(
            lpDirectoryName: *const u16,
            lpFreeBytesAvailableToCaller: *mut u64,
            lpTotalNumberOfBytes: *mut u64,
            lpTotalNumberOfFreeBytes: *mut u64,
        ) -> i32;
    }
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut free_bytes: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        Some(free_bytes)
    } else {
        None
    }
}

#[cfg(not(any(unix, windows)))]
fn available_disk_space_sync(_path: &Path) -> Option<u64> {
    None
}
