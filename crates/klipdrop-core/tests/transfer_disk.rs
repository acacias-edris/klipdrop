use std::sync::Arc;

use async_trait::async_trait;
use bytes::Bytes;
use klipdrop_core::protocol::{
    decode_data_frame, encode_data_frame, ConnectionPath, ControlMessage, DataChunkHeader,
    DuplicatePolicy, FileAcceptAction, FileAckStatus, CHUNK_SIZE, FLAG_ABORT, FLAG_EOF,
    FLAG_INLINE_IMAGE,
};
use klipdrop_core::transfer::{
    sha256_bytes_hex, sha256_file_async, stream_file_frames, CancelFlag, DataChannelSink,
    FileOfferInfo, IncomingTransferManager, OfferGateResult,
};
use klipdrop_core::CoreError;
use tempfile::TempDir;
use tokio::sync::Mutex;

#[derive(Default)]
struct MockSink {
    frames: Mutex<Vec<Bytes>>,
}

#[async_trait]
impl DataChannelSink for MockSink {
    async fn send_bytes(&self, data: Bytes) -> Result<(), CoreError> {
        self.frames.lock().await.push(data);
        Ok(())
    }

    async fn outstanding_bytes(&self) -> Result<usize, CoreError> {
        Ok(0)
    }
}

fn deterministic_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| seed.wrapping_add((i % 251) as u8).wrapping_mul(31))
        .collect()
}

#[tokio::test]
async fn exact_duplicate_skip_without_disk_modification() {
    let dir = TempDir::new().unwrap();
    let content = deterministic_bytes(256 * 1024, 7);
    let target = dir.path().join("photo.bin");
    tokio::fs::write(&target, &content).await.unwrap();
    let sha = sha256_bytes_hex(&content);

    let mut mgr = IncomingTransferManager::new(dir.path().to_path_buf(), DuplicatePolicy::Rename, None);
    let responses = mgr
        .handle_file_offer(
            "peer-1",
            false,
            FileOfferInfo {
                transfer_id: 1,
                batch_id: "b1".to_owned(),
                rel_path: "photo.bin".to_owned(),
                size: content.len() as u64,
                mime: "application/octet-stream".to_owned(),
                sha256: sha.clone(),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(responses.len(), 2);
    assert_eq!(
        responses[0],
        ControlMessage::FileAccept {
            transfer_id: 1,
            action: FileAcceptAction::Skip,
            resolved_name: "photo.bin".to_owned(),
            resume_offset: 0,
        }
    );
    assert_eq!(
        responses[1],
        ControlMessage::FileAck {
            transfer_id: 1,
            status: FileAckStatus::Skipped,
            bytes_received: 0,
            sha256: sha,
            error: None,
        }
    );
    assert_eq!(tokio::fs::read(&target).await.unwrap(), content);
}

#[tokio::test]
async fn collision_policies_skip_rename_and_overwrite() {
    let dir = TempDir::new().unwrap();
    let original = b"original-report-bytes".to_vec();
    let target = dir.path().join("report.pdf");
    tokio::fs::write(&target, &original).await.unwrap();

    let incoming_v1 = deterministic_bytes(1024, 3);
    let incoming_sha = sha256_bytes_hex(&incoming_v1);

    // 1. Skip preserves original.
    let mut mgr = IncomingTransferManager::new(dir.path().to_path_buf(), DuplicatePolicy::Skip, None);
    let resp = mgr
        .handle_file_offer(
            "peer-1",
            false,
            FileOfferInfo {
                transfer_id: 1,
                batch_id: "b1".to_owned(),
                rel_path: "report.pdf".to_owned(),
                size: incoming_v1.len() as u64,
                mime: "application/pdf".to_owned(),
                sha256: incoming_sha.clone(),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(resp.len(), 2);
    assert!(matches!(
        resp[0],
        ControlMessage::FileAccept {
            action: FileAcceptAction::Skip,
            ..
        }
    ));
    assert_eq!(tokio::fs::read(&target).await.unwrap(), original);

    // 2. Rename creates report (1).pdf then report (2).pdf.
    mgr.set_default_policy(DuplicatePolicy::Rename);
    for (tid, expected_name) in [(2u32, "report (1).pdf"), (3u32, "report (2).pdf")] {
        let resp = mgr
            .handle_file_offer(
                "peer-1",
                false,
                FileOfferInfo {
                    transfer_id: tid,
                    batch_id: "b1".to_owned(),
                    rel_path: "report.pdf".to_owned(),
                    size: incoming_v1.len() as u64,
                    mime: "application/pdf".to_owned(),
                    sha256: incoming_sha.clone(),
                    mtime_ms: 1,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            resp[0],
            ControlMessage::FileAccept {
                transfer_id: tid,
                action: FileAcceptAction::Rename,
                resolved_name: expected_name.to_owned(),
                resume_offset: 0,
            }
        );
        let ack = mgr
            .handle_data_frame(
                "peer-1",
                DataChunkHeader {
                    transfer_id: tid,
                    chunk_index: 0,
                    payload_len: incoming_v1.len() as u32,
                    flags: FLAG_EOF,
                },
                &incoming_v1,
            )
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            ack,
            ControlMessage::FileAck {
                status: FileAckStatus::VerifiedSha256,
                ..
            }
        ));
        assert_eq!(
            tokio::fs::read(dir.path().join(expected_name)).await.unwrap(),
            incoming_v1
        );
    }
    assert_eq!(tokio::fs::read(&target).await.unwrap(), original);

    // 3. Overwrite with corrupt hash preserves original untouched.
    mgr.set_default_policy(DuplicatePolicy::Overwrite);
    let resp = mgr
        .handle_file_offer(
            "peer-1",
            false,
            FileOfferInfo {
                transfer_id: 4,
                batch_id: "b2".to_owned(),
                rel_path: "report.pdf".to_owned(),
                size: incoming_v1.len() as u64,
                mime: "application/pdf".to_owned(),
                sha256: incoming_sha.clone(),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        resp[0],
        ControlMessage::FileAccept {
            action: FileAcceptAction::Overwrite,
            ..
        }
    ));
    let corrupt = deterministic_bytes(incoming_v1.len(), 99);
    let ack = mgr
        .handle_data_frame(
            "peer-1",
            DataChunkHeader {
                transfer_id: 4,
                chunk_index: 0,
                payload_len: corrupt.len() as u32,
                flags: FLAG_EOF,
            },
            &corrupt,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        ack,
        ControlMessage::FileAck {
            status: FileAckStatus::HashMismatch,
            ..
        }
    ));
    assert_eq!(tokio::fs::read(&target).await.unwrap(), original);

    // 4. Overwrite with valid hash replaces atomically.
    let _ = mgr
        .handle_file_offer(
            "peer-1",
            false,
            FileOfferInfo {
                transfer_id: 5,
                batch_id: "b3".to_owned(),
                rel_path: "report.pdf".to_owned(),
                size: incoming_v1.len() as u64,
                mime: "application/pdf".to_owned(),
                sha256: incoming_sha,
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();
    let ack = mgr
        .handle_data_frame(
            "peer-1",
            DataChunkHeader {
                transfer_id: 5,
                chunk_index: 0,
                payload_len: incoming_v1.len() as u32,
                flags: FLAG_EOF,
            },
            &incoming_v1,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        ack,
        ControlMessage::FileAck {
            status: FileAckStatus::VerifiedSha256,
            ..
        }
    ));
    assert_eq!(tokio::fs::read(&target).await.unwrap(), incoming_v1);
}

#[tokio::test]
async fn chunk_aligned_resume_truncates_and_verifies_full_sha256() {
    let dir = TempDir::new().unwrap();
    let full = deterministic_bytes(150_000, 11);
    let full_sha = sha256_bytes_hex(&full);

    let target = dir.path().join("video.bin");
    let part_path = dir.path().join("video.bin.klipdrop.part");
    let meta_path = dir.path().join("video.bin.klipdrop.meta");

    // Pre-populate 150,000 bytes (unaligned) where trailing bytes past 131,072 are garbage.
    let mut partial = full[..131_072].to_vec();
    partial.extend(vec![0xFFu8; 150_000 - 131_072]);
    tokio::fs::write(&part_path, &partial).await.unwrap();
    tokio::fs::write(
        &meta_path,
        format!(r#"{{"offer_sha256":"{full_sha}","total_size":150000}}"#),
    )
    .await
    .unwrap();

    let mut mgr = IncomingTransferManager::new(dir.path().to_path_buf(), DuplicatePolicy::Rename, None);
    let resp = mgr
        .handle_file_offer(
            "peer-1",
            false,
            FileOfferInfo {
                transfer_id: 10,
                batch_id: "b1".to_owned(),
                rel_path: "video.bin".to_owned(),
                size: 150_000,
                mime: "application/octet-stream".to_owned(),
                sha256: full_sha.clone(),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(
        resp[0],
        ControlMessage::FileAccept {
            transfer_id: 10,
            action: FileAcceptAction::Accept,
            resolved_name: "video.bin".to_owned(),
            resume_offset: 131_072,
        }
    );

    // Send chunk 2 (final 18,928 bytes + FLAG_EOF).
    let tail = &full[131_072..];
    let ack = mgr
        .handle_data_frame(
            "peer-1",
            DataChunkHeader {
                transfer_id: 10,
                chunk_index: 2,
                payload_len: tail.len() as u32,
                flags: FLAG_EOF,
            },
            tail,
        )
        .await
        .unwrap()
        .unwrap();

    assert_eq!(
        ack,
        ControlMessage::FileAck {
            transfer_id: 10,
            status: FileAckStatus::VerifiedSha256,
            bytes_received: 150_000,
            sha256: full_sha.clone(),
            error: None,
        }
    );
    assert_eq!(sha256_file_async(&target).await.unwrap(), full_sha);
    assert!(!part_path.exists());
    assert!(!meta_path.exists());
}

#[tokio::test]
async fn eof_on_last_data_chunk_and_sender_frame_count() {
    let src_dir = TempDir::new().unwrap();
    let dst_dir = TempDir::new().unwrap();

    let data = deterministic_bytes(150_000, 42);
    let sha = sha256_bytes_hex(&data);
    let src_file = src_dir.path().join("payload.bin");
    tokio::fs::write(&src_file, &data).await.unwrap();

    let sink = Arc::new(MockSink::default());
    let cancel = CancelFlag::new();
    stream_file_frames(21, &src_file, 150_000, 0, sink.as_ref(), &cancel, None)
        .await
        .unwrap();

    let frames = sink.frames.lock().await.clone();
    assert_eq!(frames.len(), 3);

    let (h0, _) = decode_data_frame(&frames[0]).unwrap();
    let (h1, _) = decode_data_frame(&frames[1]).unwrap();
    let (h2, _) = decode_data_frame(&frames[2]).unwrap();
    assert_eq!((h0.chunk_index, h0.payload_len, h0.flags), (0, CHUNK_SIZE as u32, 0));
    assert_eq!((h1.chunk_index, h1.payload_len, h1.flags), (1, CHUNK_SIZE as u32, 0));
    assert_eq!((h2.chunk_index, h2.payload_len, h2.flags), (2, 18_928, FLAG_EOF));

    let mut mgr = IncomingTransferManager::new(dst_dir.path().to_path_buf(), DuplicatePolicy::Rename, None);
    let _ = mgr
        .handle_file_offer(
            "peer-1",
            false,
            FileOfferInfo {
                transfer_id: 21,
                batch_id: "b1".to_owned(),
                rel_path: "payload.bin".to_owned(),
                size: 150_000,
                mime: "application/octet-stream".to_owned(),
                sha256: sha.clone(),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();

    let mut final_ack = None;
    for raw in &frames {
        let (hdr, payload) = decode_data_frame(raw).unwrap();
        if let Some(ack) = mgr.handle_data_frame("peer-1", hdr, payload).await.unwrap() {
            final_ack = Some(ack);
        }
    }
    assert!(matches!(
        final_ack,
        Some(ControlMessage::FileAck {
            status: FileAckStatus::VerifiedSha256,
            bytes_received: 150_000,
            ..
        })
    ));
    assert_eq!(
        sha256_file_async(&dst_dir.path().join("payload.bin")).await.unwrap(),
        sha
    );
}

#[tokio::test]
async fn zero_byte_file_and_abort_cleanup() {
    let src_dir = TempDir::new().unwrap();
    let dst_dir = TempDir::new().unwrap();

    // 1. Zero-byte file emits single empty FLAG_EOF frame and verifies.
    let empty_file = src_dir.path().join("empty.txt");
    tokio::fs::write(&empty_file, b"").await.unwrap();
    let empty_sha = sha256_bytes_hex(b"");

    let sink = Arc::new(MockSink::default());
    stream_file_frames(30, &empty_file, 0, 0, sink.as_ref(), &CancelFlag::new(), None)
        .await
        .unwrap();
    let frames = sink.frames.lock().await.clone();
    assert_eq!(frames.len(), 1);
    let (h0, p0) = decode_data_frame(&frames[0]).unwrap();
    assert_eq!(h0, DataChunkHeader {
        transfer_id: 30,
        chunk_index: 0,
        payload_len: 0,
        flags: FLAG_EOF,
    });
    assert!(p0.is_empty());

    let mut mgr = IncomingTransferManager::new(dst_dir.path().to_path_buf(), DuplicatePolicy::Rename, None);
    let _ = mgr
        .handle_file_offer(
            "peer-1",
            false,
            FileOfferInfo {
                transfer_id: 30,
                batch_id: "b1".to_owned(),
                rel_path: "empty.txt".to_owned(),
                size: 0,
                mime: "text/plain".to_owned(),
                sha256: empty_sha.clone(),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();
    let ack = mgr
        .handle_data_frame("peer-1", h0, p0)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        ack,
        ControlMessage::FileAck {
            transfer_id: 30,
            status: FileAckStatus::VerifiedSha256,
            bytes_received: 0,
            sha256: empty_sha,
            error: None,
        }
    );
    assert_eq!(
        tokio::fs::read(dst_dir.path().join("empty.txt")).await.unwrap().len(),
        0
    );

    // 2. Abort frame with chunk_index = 0 arriving after chunk 3 cleans up sidecars without error.
    let _ = mgr
        .handle_file_offer(
            "peer-1",
            false,
            FileOfferInfo {
                transfer_id: 31,
                batch_id: "b2".to_owned(),
                rel_path: "aborted.bin".to_owned(),
                size: 512 * 1024,
                mime: "application/octet-stream".to_owned(),
                sha256: "0".repeat(64),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();

    for idx in 0..4u32 {
        let chunk = vec![0xAAu8; CHUNK_SIZE];
        let res = mgr
            .handle_data_frame(
                "peer-1",
                DataChunkHeader {
                    transfer_id: 31,
                    chunk_index: idx,
                    payload_len: CHUNK_SIZE as u32,
                    flags: 0,
                },
                &chunk,
            )
            .await
            .unwrap();
        assert!(res.is_none());
    }

    let abort_frame = encode_data_frame(
        DataChunkHeader {
            transfer_id: 31,
            chunk_index: 0,
            payload_len: 0,
            flags: FLAG_ABORT,
        },
        &[],
    )
    .unwrap();
    let (ah, ap) = decode_data_frame(&abort_frame).unwrap();
    let ack = mgr.handle_data_frame("peer-1", ah, ap).await.unwrap().unwrap();
    assert!(matches!(
        ack,
        ControlMessage::FileAck {
            status: FileAckStatus::Aborted,
            ..
        }
    ));
    assert!(!dst_dir.path().join("aborted.bin.klipdrop.part").exists());
    assert!(!dst_dir.path().join("aborted.bin.klipdrop.meta").exists());
    assert!(!dst_dir.path().join("aborted.bin").exists());
}

#[tokio::test]
async fn rejects_traversal_reserved_bidi_depth_and_symlink_escape() {
    let outer = TempDir::new().unwrap();
    let download_root = outer.path().join("downloads");
    tokio::fs::create_dir_all(&download_root).await.unwrap();

    let mut mgr =
        IncomingTransferManager::new(download_root.clone(), DuplicatePolicy::Rename, None);

    let deep_17 = (0..16).map(|i| format!("d{i}")).collect::<Vec<_>>().join("/") + "/file.txt";
    let rejected_paths = vec![
        "../../.bashrc",
        "../../outside_dir/x.txt",
        "a/../../b",
        "/etc/passwd",
        r"foo\..\bar",
        "C:evil.txt",
        "report.txt:ads",
        "a\0b",
        "NUL.txt",
        "com3.log",
        "a//b",
        "a/./b",
        "x.klipdrop.meta",
        "invoice\u{202E}fdp.exe",
        deep_17.as_str(),
    ];

    for (idx, raw_path) in rejected_paths.iter().enumerate() {
        let tid = 100 + idx as u32;
        let resp = mgr
            .handle_file_offer(
                "peer-evil",
                false,
                FileOfferInfo {
                    transfer_id: tid,
                    batch_id: "evil".to_owned(),
                    rel_path: (*raw_path).to_owned(),
                    size: 12,
                    mime: "text/plain".to_owned(),
                    sha256: "0".repeat(64),
                    mtime_ms: 1,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(resp.len(), 1, "expected single error ack for {raw_path:?}");
        assert!(
            matches!(
                resp[0],
                ControlMessage::FileAck {
                    status: FileAckStatus::Error,
                    error: Some(ref e),
                    ..
                } if e == "invalid_path"
            ),
            "expected invalid_path for {raw_path:?}, got {:?}",
            resp[0]
        );
    }

    assert!(
        !outer.path().join("outside_dir").exists(),
        "rejected offers must not create directories outside download root"
    );
    assert!(!outer.path().join(".bashrc").exists());

    // Pre-existing symlinked subfolder inside download_root must be rejected.
    #[cfg(unix)]
    {
        let escape_target = outer.path().join("escape_target");
        tokio::fs::create_dir_all(&escape_target).await.unwrap();
        std::os::unix::fs::symlink(&escape_target, download_root.join("linked_sub")).unwrap();

        let resp = mgr
            .handle_file_offer(
                "peer-evil",
                false,
                FileOfferInfo {
                    transfer_id: 200,
                    batch_id: "evil".to_owned(),
                    rel_path: "linked_sub/pwn.txt".to_owned(),
                    size: 5,
                    mime: "text/plain".to_owned(),
                    sha256: "0".repeat(64),
                    mtime_ms: 1,
                },
                None,
            )
            .await
            .unwrap();
        assert!(matches!(
            resp[0],
            ControlMessage::FileAck {
                status: FileAckStatus::Error,
                error: Some(ref e),
                ..
            } if e == "invalid_path"
        ));
        assert!(!escape_target.join("pwn.txt").exists());
    }
}

#[tokio::test]
async fn trusted_peer_dotfiles_and_executables_require_manual_approval() {
    let dir = TempDir::new().unwrap();
    let mut mgr = IncomingTransferManager::new(dir.path().to_path_buf(), DuplicatePolicy::Rename, None);

    for (idx, risky) in [".bashrc", "sub/.ssh/authorized_keys", "evil.desktop", "run.sh"]
        .iter()
        .enumerate()
    {
        let tid = 300 + idx as u32;
        let decision = mgr.gate_incoming_offer(
            "trusted-peer",
            "Trusted-Box",
            true,
            false,
            true,
            FileOfferInfo {
                transfer_id: tid,
                batch_id: "b1".to_owned(),
                rel_path: (*risky).to_owned(),
                size: 16,
                mime: "text/plain".to_owned(),
                sha256: "0".repeat(64),
                mtime_ms: 1,
            },
        );
        assert_eq!(
            decision,
            OfferGateResult::QueuePending {
                clean_rel: (*risky).to_owned()
            },
            "expected pending approval for {risky:?}"
        );
        assert!(
            mgr.take_pending_offer("trusted-peer", tid).is_some(),
            "pending offer must be queued for {risky:?}"
        );
    }

    let safe = mgr.gate_incoming_offer(
        "trusted-peer",
        "Trusted-Box",
        true,
        false,
        true,
        FileOfferInfo {
            transfer_id: 399,
            batch_id: "b1".to_owned(),
            rel_path: "photos/vacation.jpg".to_owned(),
            size: 16,
            mime: "image/jpeg".to_owned(),
            sha256: "0".repeat(64),
            mtime_ms: 1,
        },
    );
    assert_eq!(
        safe,
        OfferGateResult::AutoAccept {
            clean_rel: "photos/vacation.jpg".to_owned()
        }
    );
}

#[tokio::test]
async fn rejects_stream_exceeding_offer_size_and_cleans_sidecars() {
    let dir = TempDir::new().unwrap();
    let mut mgr = IncomingTransferManager::new(dir.path().to_path_buf(), DuplicatePolicy::Rename, None);

    let data = b"hello world!";
    let responses = mgr
        .handle_file_offer(
            "peer-size",
            false,
            FileOfferInfo {
                transfer_id: 501,
                batch_id: "b-size".to_owned(),
                rel_path: "bounded.txt".to_owned(),
                size: 5,
                mime: "text/plain".to_owned(),
                sha256: sha256_bytes_hex(&data[..5]),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();
    assert!(matches!(responses[0], ControlMessage::FileAccept { .. }));

    let ack = mgr
        .handle_data_frame(
            "peer-size",
            DataChunkHeader {
                transfer_id: 501,
                chunk_index: 0,
                flags: FLAG_EOF,
                payload_len: data.len() as u32,
            },
            data,
        )
        .await
        .unwrap();
    match ack {
        Some(ControlMessage::FileAck { status, error, .. }) => {
            assert_eq!(status, FileAckStatus::Error);
            assert_eq!(error.as_deref(), Some("size_exceeded"));
        }
        other => panic!("expected size_exceeded FileAck, got {other:?}"),
    }

    assert!(!dir.path().join("bounded.txt").exists());
    assert!(!dir.path().join("bounded.txt.klipdrop.part").exists());
    assert!(!dir.path().join("bounded.txt.klipdrop.meta").exists());
}

#[tokio::test]
async fn enforces_active_transfer_pending_offer_disk_space_and_inline_image_caps() {
    let dir = TempDir::new().unwrap();
    let mut mgr = IncomingTransferManager::new(dir.path().to_path_buf(), DuplicatePolicy::Rename, None);

    // Reject absurdly huge offer when offer.size + 1 GiB > available disk space.
    let space_res = mgr
        .handle_file_offer(
            "peer-cap",
            false,
            FileOfferInfo {
                transfer_id: 1,
                batch_id: "b-space".to_owned(),
                rel_path: "sub/huge.bin".to_owned(),
                size: u64::MAX - 2048,
                mime: "application/octet-stream".to_owned(),
                sha256: "0".repeat(64),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        &space_res[0],
        ControlMessage::FileAck {
            status: FileAckStatus::Error,
            error: Some(err),
            ..
        } if err == "insufficient_disk_space"
    ));
    assert!(!dir.path().join("sub").exists());

    // Enforce max 8 active transfers per peer.
    for tid in 10..18u32 {
        let res = mgr
            .handle_file_offer(
                "peer-active",
                false,
                FileOfferInfo {
                    transfer_id: tid,
                    batch_id: "b-active".to_owned(),
                    rel_path: format!("f{tid}.txt"),
                    size: 16,
                    mime: "text/plain".to_owned(),
                    sha256: format!("{tid:064x}"),
                    mtime_ms: 1,
                },
                None,
            )
            .await
            .unwrap();
        assert!(matches!(res[0], ControlMessage::FileAccept { .. }));
    }
    let ninth = mgr
        .handle_file_offer(
            "peer-active",
            false,
            FileOfferInfo {
                transfer_id: 18,
                batch_id: "b-active".to_owned(),
                rel_path: "f18.txt".to_owned(),
                size: 16,
                mime: "text/plain".to_owned(),
                sha256: "1".repeat(64),
                mtime_ms: 1,
            },
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        &ninth[0],
        ControlMessage::FileAck {
            status: FileAckStatus::Error,
            error: Some(err),
            ..
        } if err == "too_many_active_transfers"
    ));

    // Enforce max 256 pending offers per peer.
    for tid in 1000..1256u32 {
        let gate = mgr.gate_incoming_offer(
            "peer-pending",
            "PendingPeer",
            false,
            false,
            true,
            FileOfferInfo {
                transfer_id: tid,
                batch_id: "b-pend".to_owned(),
                rel_path: format!("p{tid}.txt"),
                size: 4,
                mime: "text/plain".to_owned(),
                sha256: "2".repeat(64),
                mtime_ms: 1,
            },
        );
        assert!(matches!(gate, OfferGateResult::QueuePending { .. }));
    }
    let gate_257 = mgr.gate_incoming_offer(
        "peer-pending",
        "PendingPeer",
        false,
        false,
        true,
        FileOfferInfo {
            transfer_id: 1256,
            batch_id: "b-pend".to_owned(),
            rel_path: "p1256.txt".to_owned(),
            size: 4,
            mime: "text/plain".to_owned(),
            sha256: "2".repeat(64),
            mtime_ms: 1,
        },
    );
    assert_eq!(
        gate_257,
        OfferGateResult::RejectLimit {
            error: "too_many_pending_offers"
        }
    );

    // Enforce max 4 in-progress inline images per peer and 16 MiB total buffer cap.
    for tid in 1..=4u32 {
        assert!(mgr.register_inline_image(
            "img-peer",
            "ImgPeer",
            ConnectionPath::Lan,
            format!("item-{tid}"),
            tid,
            "image/png".to_owned(),
            "a".repeat(64),
            false,
            1,
        ));
    }
    assert!(!mgr.register_inline_image(
        "img-peer",
        "ImgPeer",
        ConnectionPath::Lan,
        "item-5".to_owned(),
        5,
        "image/png".to_owned(),
        "a".repeat(64),
        false,
        1,
    ));

    let five_mib = vec![7u8; 5 * 1024 * 1024];
    for (idx, tid) in [1u32, 2, 3].iter().enumerate() {
        assert!(mgr.handle_inline_image_frame(
            "img-peer",
            DataChunkHeader {
                transfer_id: *tid,
                chunk_index: idx as u32,
                flags: FLAG_INLINE_IMAGE,
                payload_len: five_mib.len() as u32,
            },
            &five_mib,
        ));
    }
    // 4th 5 MiB chunk would push total past 16 MiB -> rejected and drops state.
    assert!(!mgr.handle_inline_image_frame(
        "img-peer",
        DataChunkHeader {
            transfer_id: 4,
            chunk_index: 0,
            flags: FLAG_INLINE_IMAGE,
            payload_len: five_mib.len() as u32,
        },
        &five_mib,
    ));
}
