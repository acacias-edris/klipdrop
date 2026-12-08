use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use klipdrop_core::discovery::LanSignalServer;
use klipdrop_core::identity::{LocalIdentity, TrustedDeviceStore};
use klipdrop_core::peer::{
    classify_candidate_path, PeerManager, PeerRuntimeOptions, RelayBudgetStore,
    GUEST_MAX_FILES_PER_BATCH,
};
use klipdrop_core::protocol::{
    utc_date_string, ClipboardKind, ConnectionPath, DuplicatePolicy, FileAckStatus, PeerJoinedPayload,
    PeerMetadata, PeerOs, SignalingBody, SignalingMessage, LARGE_FILE_DIRECT_THRESHOLD_BYTES,
    RELAY_DAILY_LIMIT_MB,
};
use klipdrop_core::transfer::{sha256_bytes_hex, sha256_file_async};
use klipdrop_core::{CoreError, CoreEvent};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use webrtc::peer_connection::RTCIceCandidateType;

fn loopback_options() -> PeerRuntimeOptions {
    PeerRuntimeOptions {
        udp_addrs: vec!["127.0.0.1:0".to_owned()],
        allow_http_lan_fallback: false,
        require_approval_for_untrusted: false,
    }
}

async fn recv_matching<F>(
    rx: &mut broadcast::Receiver<CoreEvent>,
    timeout_secs: u64,
    mut pred: F,
) -> CoreEvent
where
    F: FnMut(&CoreEvent) -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs.max(20));
    loop {
        let now = tokio::time::Instant::now();
        assert!(now < deadline, "timed out waiting for expected CoreEvent");
        match tokio::time::timeout(deadline - now, rx.recv()).await {
            Ok(Ok(ev)) => {
                if pred(&ev) {
                    return ev;
                }
            }
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(e)) => panic!("event channel closed: {e}"),
            Err(_) => panic!("timed out waiting for expected CoreEvent"),
        }
    }
}

#[tokio::test]
async fn lan_signaling_loopback_clipboard_5mib_transfer_and_dedup_skip() {
    let dir_a = TempDir::new().unwrap();
    let dir_b = TempDir::new().unwrap();
    let dl_a = TempDir::new().unwrap();
    let dl_b = TempDir::new().unwrap();
    let src_dir = TempDir::new().unwrap();

    let id_a = LocalIdentity::load_or_create(dir_a.path(), "Peer-A".to_owned(), PeerOs::Linux).unwrap();
    let id_b = LocalIdentity::load_or_create(dir_b.path(), "Peer-B".to_owned(), PeerOs::Linux).unwrap();

    let mut trust_a = TrustedDeviceStore::load(dir_a.path()).unwrap();
    trust_a
        .set_trusted(
            id_b.public_key_b64url.clone(),
            id_b.device_id.clone(),
            id_b.device_name.clone(),
            true,
        )
        .unwrap();
    let mut trust_b = TrustedDeviceStore::load(dir_b.path()).unwrap();
    trust_b
        .set_trusted(
            id_a.public_key_b64url.clone(),
            id_a.device_id.clone(),
            id_a.device_name.clone(),
            true,
        )
        .unwrap();

    let (ev_tx_a, mut ev_rx_a) = broadcast::channel(128);
    let (ev_tx_b, mut ev_rx_b) = broadcast::channel(128);

    let mut mgr_a = PeerManager::new(
        id_a.clone(),
        trust_a,
        RelayBudgetStore::in_memory(),
        dl_a.path().to_path_buf(),
        DuplicatePolicy::Rename,
        ev_tx_a,
        loopback_options(),
    );
    let mut mgr_b = PeerManager::new(
        id_b.clone(),
        trust_b,
        RelayBudgetStore::in_memory(),
        dl_b.path().to_path_buf(),
        DuplicatePolicy::Rename,
        ev_tx_b,
        loopback_options(),
    );

    let (in_tx, mut in_rx) = mpsc::channel(4);
    let server = LanSignalServer::bind("127.0.0.1:0".parse().unwrap(), in_tx)
        .await
        .unwrap();
    let ws_url = server.ws_url("127.0.0.1");

    let accept_task = tokio::spawn(async move {
        let incoming = in_rx.recv().await.expect("incoming LAN signal");
        mgr_b.accept_lan_signal(incoming, "LAN000".to_owned())
            .await
            .unwrap();
        mgr_b
    });

    mgr_a
        .connect_lan_dial(ws_url, "LAN000".to_owned())
        .await
        .unwrap();
    let mgr_b = accept_task.await.unwrap();

    // Both peers verify Ed25519 Hello and classify link as LAN Direct.
    recv_matching(&mut ev_rx_a, 15, |ev| {
        matches!(
            ev,
            CoreEvent::PeerConnected {
                peer_id,
                path: ConnectionPath::Lan,
                trusted: true,
                ..
            } if peer_id == &id_b.device_id
        )
    })
    .await;
    recv_matching(&mut ev_rx_b, 15, |ev| {
        matches!(
            ev,
            CoreEvent::PeerConnected {
                peer_id,
                path: ConnectionPath::Lan,
                trusted: true,
                ..
            } if peer_id == &id_a.device_id
        )
    })
    .await;

    // Exchange sensitive OTP clipboard item.
    let sent_count = mgr_a
        .send_clipboard(
            ClipboardKind::Otp,
            "text/plain".to_owned(),
            Some("482910".to_owned()),
            None,
            true,
        )
        .await
        .unwrap();
    assert_eq!(sent_count, 1);

    let clip_ev = recv_matching(&mut ev_rx_b, 10, |ev| {
        matches!(ev, CoreEvent::ClipboardReceived { .. })
    })
    .await;
    match clip_ev {
        CoreEvent::ClipboardReceived {
            kind,
            text,
            sensitive,
            path,
            ..
        } => {
            assert_eq!(kind, ClipboardKind::Otp);
            assert_eq!(text.as_deref(), Some("482910"));
            assert!(sensitive);
            assert_eq!(path, ConnectionPath::Lan);
        }
        other => panic!("unexpected event: {other:?}"),
    }

    // Transfer deterministic 5 MiB temp file.
    let file_size = 5 * 1024 * 1024;
    let payload: Vec<u8> = (0..file_size).map(|i| ((i * 37 + 13) % 251) as u8).collect();
    let expected_sha = sha256_bytes_hex(&payload);
    let src_path = src_dir.path().join("sample-5mb.bin");
    tokio::fs::write(&src_path, &payload).await.unwrap();

    let tids = mgr_a
        .offer_files(&id_b.device_id, vec![src_path.clone()])
        .await
        .unwrap();
    assert_eq!(tids.len(), 1);

    let fin_b = recv_matching(&mut ev_rx_b, 30, |ev| {
        matches!(
            ev,
            CoreEvent::TransferFinished {
                status: FileAckStatus::VerifiedSha256,
                ..
            }
        )
    })
    .await;
    let fin_a = recv_matching(&mut ev_rx_a, 30, |ev| {
        matches!(
            ev,
            CoreEvent::TransferFinished {
                status: FileAckStatus::VerifiedSha256,
                ..
            }
        )
    })
    .await;
    assert!(matches!(
        fin_a,
        CoreEvent::TransferFinished {
            status: FileAckStatus::VerifiedSha256,
            ..
        }
    ));
    let saved_path = match fin_b {
        CoreEvent::TransferFinished { saved_path, .. } => saved_path.unwrap(),
        other => panic!("unexpected event: {other:?}"),
    };
    assert_eq!(sha256_file_async(&saved_path).await.unwrap(), expected_sha);

    // Immediately re-send identical 5 MiB file -> receiver skips with 0 data chunks sent.
    let tids2 = mgr_a
        .offer_files(&id_b.device_id, vec![src_path])
        .await
        .unwrap();
    assert_eq!(tids2.len(), 1);

    let skip_b = recv_matching(&mut ev_rx_b, 15, |ev| {
        matches!(
            ev,
            CoreEvent::TransferFinished {
                status: FileAckStatus::Skipped,
                ..
            }
        )
    })
    .await;
    let skip_a = recv_matching(&mut ev_rx_a, 15, |ev| {
        matches!(
            ev,
            CoreEvent::TransferFinished {
                status: FileAckStatus::Skipped,
                ..
            }
        )
    })
    .await;
    assert!(matches!(
        skip_b,
        CoreEvent::TransferFinished {
            status: FileAckStatus::Skipped,
            ..
        }
    ));
    assert!(matches!(
        skip_a,
        CoreEvent::TransferFinished {
            status: FileAckStatus::Skipped,
            ..
        }
    ));

    mgr_a.shutdown().await;
    mgr_b.shutdown().await;
    server.shutdown();
}

async fn start_mock_room_broker() -> (String, String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_base = format!("ws://{addr}");
    let http_base = format!("http://{addr}");

    let task = tokio::spawn(async move {
        let peers: Arc<Mutex<HashMap<String, (PeerMetadata, mpsc::UnboundedSender<String>)>>> =
            Arc::new(Mutex::new(HashMap::new()));

        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let peers = peers.clone();
            tokio::spawn(async move {
                let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let (mut write, mut read) = ws.split();
                let (tx, mut rx) = mpsc::unbounded_channel::<String>();
                let write_task = tokio::spawn(async move {
                    while let Some(txt) = rx.recv().await {
                        if write.send(WsMessage::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                });

                let mut my_id: Option<String> = None;
                while let Some(Ok(WsMessage::Text(text))) = read.next().await {
                    if text == "ping" {
                        let _ = tx.send("pong".to_owned());
                        continue;
                    }
                    let Ok(sig) = serde_json::from_str::<SignalingMessage>(&text) else {
                        continue;
                    };
                    match sig.body {
                        SignalingBody::JoinRoom(meta) => {
                            my_id = Some(meta.peer_id.clone());
                            let mut guard = peers.lock().await;
                            guard.insert(meta.peer_id.clone(), (meta.clone(), tx.clone()));
                            let roster: Vec<PeerMetadata> =
                                guard.values().map(|(m, _)| m.clone()).collect();
                            let joined = SignalingMessage::new(
                                sig.room.clone(),
                                "broker",
                                None,
                                SignalingBody::PeerJoined(PeerJoinedPayload {
                                    peer: meta,
                                    roster,
                                }),
                            );
                            if let Ok(raw) = serde_json::to_string(&joined) {
                                for (_, ptx) in guard.values() {
                                    let _ = ptx.send(raw.clone());
                                }
                            }
                        }
                        _ => {
                            if let Some(target) = &sig.to {
                                let guard = peers.lock().await;
                                if let Some((_, ptx)) = guard.get(target) {
                                    let _ = ptx.send(text.to_string());
                                }
                            }
                        }
                    }
                }
                if let Some(id) = my_id {
                    peers.lock().await.remove(&id);
                }
                write_task.abort();
            });
        }
    });

    (ws_base, http_base, task)
}

#[tokio::test]
async fn guest_peer_guard_clipboard_isolation_approval_and_batch_limits() {
    let (ws_base, http_base, broker_task) = start_mock_room_broker().await;

    let dir_host = TempDir::new().unwrap();
    let dir_trusted = TempDir::new().unwrap();
    let dir_guest = TempDir::new().unwrap();
    let dl_host = TempDir::new().unwrap();
    let dl_trusted = TempDir::new().unwrap();
    let dl_guest = TempDir::new().unwrap();
    let guest_src = TempDir::new().unwrap();

    let id_host =
        LocalIdentity::load_or_create(dir_host.path(), "Host".to_owned(), PeerOs::Linux).unwrap();
    let id_trusted =
        LocalIdentity::load_or_create(dir_trusted.path(), "Trusted".to_owned(), PeerOs::Linux)
            .unwrap();
    let id_guest =
        LocalIdentity::load_or_create(dir_guest.path(), "Guest".to_owned(), PeerOs::Web).unwrap();

    let mut trust_host = TrustedDeviceStore::load(dir_host.path()).unwrap();
    trust_host
        .set_trusted(
            id_trusted.public_key_b64url.clone(),
            id_trusted.device_id.clone(),
            id_trusted.device_name.clone(),
            true,
        )
        .unwrap();
    let mut trust_trusted = TrustedDeviceStore::load(dir_trusted.path()).unwrap();
    trust_trusted
        .set_trusted(
            id_host.public_key_b64url.clone(),
            id_host.device_id.clone(),
            id_host.device_name.clone(),
            true,
        )
        .unwrap();
    let trust_guest = TrustedDeviceStore::load(dir_guest.path()).unwrap();

    let (ev_tx_host, mut ev_rx_host) = broadcast::channel(128);
    let (ev_tx_trusted, mut ev_rx_trusted) = broadcast::channel(128);
    let (ev_tx_guest, mut ev_rx_guest) = broadcast::channel(128);

    let mut mgr_host = PeerManager::new(
        id_host.clone(),
        trust_host,
        RelayBudgetStore::in_memory(),
        dl_host.path().to_path_buf(),
        DuplicatePolicy::Rename,
        ev_tx_host,
        loopback_options(),
    );
    let mut mgr_trusted = PeerManager::new(
        id_trusted.clone(),
        trust_trusted,
        RelayBudgetStore::in_memory(),
        dl_trusted.path().to_path_buf(),
        DuplicatePolicy::Rename,
        ev_tx_trusted,
        loopback_options(),
    );
    let mut mgr_guest = PeerManager::new(
        id_guest.clone(),
        trust_guest,
        RelayBudgetStore::in_memory(),
        dl_guest.path().to_path_buf(),
        DuplicatePolicy::Rename,
        ev_tx_guest,
        loopback_options(),
    );

    mgr_host
        .connect_cloudflare(ws_base.clone(), http_base.clone(), "KLP742".to_owned(), false)
        .await
        .unwrap();
    mgr_trusted
        .connect_cloudflare(ws_base.clone(), http_base.clone(), "KLP742".to_owned(), false)
        .await
        .unwrap();
    mgr_guest
        .connect_cloudflare(ws_base, http_base, "KLP742".to_owned(), true)
        .await
        .unwrap();

    // Wait for Host to see both Trusted and Guest peers (in either connection order).
    let (mut saw_trusted, mut saw_guest) = (false, false);
    recv_matching(&mut ev_rx_host, 15, |ev| {
        if let CoreEvent::PeerConnected {
            peer_id,
            trusted,
            is_guest,
            ..
        } = ev
        {
            if peer_id == &id_trusted.device_id && *trusted && !*is_guest {
                saw_trusted = true;
            } else if peer_id == &id_guest.device_id && !*trusted && *is_guest {
                saw_guest = true;
            }
        }
        saw_trusted && saw_guest
    })
    .await;

    recv_matching(&mut ev_rx_trusted, 15, |ev| {
        matches!(ev, CoreEvent::PeerConnected { peer_id, .. } if peer_id == &id_host.device_id)
    })
    .await;

    // Guest receives PeerConnected (from Host) and GuestDropMode { enabled: true, clipboard_visible: false }.
    let (mut guest_saw_host, mut guest_saw_mode) = (false, false);
    recv_matching(&mut ev_rx_guest, 15, |ev| {
        match ev {
            CoreEvent::PeerConnected { peer_id, .. } if peer_id == &id_host.device_id => {
                guest_saw_host = true;
            }
            CoreEvent::GuestDropModeUpdated {
                enabled: true,
                clipboard_visible: false,
                ..
            } => {
                guest_saw_mode = true;
            }
            _ => {}
        }
        guest_saw_host && guest_saw_mode
    })
    .await;

    // Host broadcasts clipboard -> Trusted receives it, Guest does NOT.
    mgr_host
        .send_clipboard(
            ClipboardKind::Text,
            "text/plain".to_owned(),
            Some("secret-host-clip".to_owned()),
            None,
            false,
        )
        .await
        .unwrap();

    recv_matching(&mut ev_rx_trusted, 10, |ev| {
        matches!(ev, CoreEvent::ClipboardReceived { text: Some(t), .. } if t == "secret-host-clip")
    })
    .await;

    let guest_got_clip = tokio::time::timeout(Duration::from_millis(400), async {
        loop {
            if let Ok(CoreEvent::ClipboardReceived { .. }) = ev_rx_guest.recv().await {
                return true;
            }
        }
    })
    .await;
    assert!(guest_got_clip.is_err(), "guest peer must not receive clipboard items");

    // Guest key cannot be persisted to trusted_devices.json.
    assert!(mgr_host
        .set_device_trusted(
            id_guest.public_key_b64url.clone(),
            id_guest.device_id.clone(),
            "Guest".to_owned(),
            true
        )
        .await
        .is_err());
    let reloaded_store = TrustedDeviceStore::load(dir_host.path()).unwrap();
    assert!(!reloaded_store.is_trusted(&id_guest.public_key_b64url));

    // Guest offers a file -> requires explicit approval -> lands in Guest-<YYYY-MM-DD>/.
    let guest_file = guest_src.path().join("guest_note.txt");
    tokio::fs::write(&guest_file, b"hello from guest")
        .await
        .unwrap();
    let tids = mgr_guest
        .offer_files(&id_host.device_id, vec![guest_file])
        .await
        .unwrap();
    assert_eq!(tids.len(), 1);

    let offer_ev = recv_matching(&mut ev_rx_host, 10, |ev| {
        matches!(ev, CoreEvent::FileOfferReceived { is_guest: true, .. })
    })
    .await;
    let offer_tid = match offer_ev {
        CoreEvent::FileOfferReceived { transfer_id, .. } => transfer_id,
        other => panic!("unexpected event: {other:?}"),
    };

    let expected_guest_dir = dl_host.path().join(format!("Guest-{}", utc_date_string()));
    assert!(!expected_guest_dir.join("guest_note.txt").exists());

    mgr_host
        .respond_file_offer(&id_guest.device_id, offer_tid, true, None)
        .await
        .unwrap();

    recv_matching(&mut ev_rx_host, 15, |ev| {
        matches!(
            ev,
            CoreEvent::TransferFinished {
                status: FileAckStatus::VerifiedSha256,
                ..
            }
        )
    })
    .await;
    assert_eq!(
        tokio::fs::read(expected_guest_dir.join("guest_note.txt"))
            .await
            .unwrap(),
        b"hello from guest"
    );

    // Guest offer batch exceeding max_files (50) has the 51st offer rejected.
    let mut batch_files = Vec::new();
    for i in 0..=(GUEST_MAX_FILES_PER_BATCH as usize) {
        let p = guest_src.path().join(format!("f_{i}.txt"));
        tokio::fs::write(&p, b"x").await.unwrap();
        batch_files.push(p);
    }
    let _ = mgr_guest
        .offer_files(&id_host.device_id, batch_files)
        .await
        .unwrap();

    let rejected_ev = recv_matching(&mut ev_rx_guest, 15, |ev| {
        matches!(
            ev,
            CoreEvent::TransferFinished {
                status: FileAckStatus::Error,
                ..
            }
        )
    })
    .await;
    assert!(matches!(
        rejected_ev,
        CoreEvent::TransferFinished {
            status: FileAckStatus::Error,
            ..
        }
    ));

    mgr_host.shutdown().await;
    mgr_trusted.shutdown().await;
    mgr_guest.shutdown().await;
    broker_task.abort();
}

#[test]
fn relay_path_classification_and_budget_guardrails() {
    assert_eq!(
        classify_candidate_path(
            false,
            Some(RTCIceCandidateType::Relay),
            Some(RTCIceCandidateType::Host),
            Some("198.51.100.1"),
            Some("192.168.1.10"),
        ),
        ConnectionPath::Relay
    );
    assert_eq!(
        classify_candidate_path(
            false,
            Some(RTCIceCandidateType::Srflx),
            Some(RTCIceCandidateType::Prflx),
            Some("203.0.113.5"),
            Some("198.51.100.9"),
        ),
        ConnectionPath::P2p
    );
    assert_eq!(
        classify_candidate_path(
            false,
            Some(RTCIceCandidateType::Host),
            Some(RTCIceCandidateType::Host),
            Some("192.168.1.5"),
            Some("192.168.1.9"),
        ),
        ConnectionPath::Lan
    );
    assert_eq!(
        classify_candidate_path(
            true,
            Some(RTCIceCandidateType::Srflx),
            Some(RTCIceCandidateType::Relay),
            None,
            None,
        ),
        ConnectionPath::Lan
    );

    let dir = TempDir::new().unwrap();
    let mut store = RelayBudgetStore::load(dir.path()).unwrap();

    // Direct-only large files blocks > 25 MiB even before daily cap is hit.
    store.set_direct_only_large_files(true).unwrap();
    assert!(matches!(
        store.can_send_file_over_relay(LARGE_FILE_DIRECT_THRESHOLD_BYTES + 1, RELAY_DAILY_LIMIT_MB),
        Err(CoreError::RelayCapExceeded)
    ));
    assert!(store
        .can_send_file_over_relay(1024, RELAY_DAILY_LIMIT_MB)
        .is_ok());

    store.set_direct_only_large_files(false).unwrap();
    store
        .add_bytes_today(RELAY_DAILY_LIMIT_MB * 1024 * 1024)
        .unwrap();
    assert!(store.is_cap_reached(RELAY_DAILY_LIMIT_MB));
    assert_eq!(store.remaining_mb(RELAY_DAILY_LIMIT_MB), 0);
    assert!(matches!(
        store.can_send_file_over_relay(1024, RELAY_DAILY_LIMIT_MB),
        Err(CoreError::RelayCapExceeded)
    ));
}

#[tokio::test]
async fn cloudflare_signaling_tolerates_unknown_frames_emits_peer_joined_and_sends_offer() {
    let dir = TempDir::new().unwrap();
    let dl = TempDir::new().unwrap();
    let id = LocalIdentity::load_or_create(dir.path(), "Desktop-Host".to_owned(), PeerOs::Linux)
        .unwrap();
    let trust = TrustedDeviceStore::load(dir.path()).unwrap();
    let (ev_tx, mut ev_rx) = broadcast::channel(64);
    let mut mgr = PeerManager::new(
        id.clone(),
        trust,
        RelayBudgetStore::in_memory(),
        dl.path().to_path_buf(),
        DuplicatePolicy::Rename,
        ev_tx,
        loopback_options(),
    );

    let remote_peer_id = "KD-FFFF-FFFF-FFFE".to_owned();
    assert!(
        id.device_id < remote_peer_id,
        "expected random test device_id {} to sort before {}",
        id.device_id,
        remote_peer_id
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_base = format!("ws://{addr}");
    let http_base = format!("http://{addr}");

    let (offer_tx, mut offer_rx) = mpsc::unbounded_channel::<String>();
    let (ws_accept_count_tx, mut ws_accept_count_rx) = mpsc::unbounded_channel::<()>();

    let remote_for_srv = remote_peer_id.clone();
    let broker_task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
                continue;
            };
            let _ = ws_accept_count_tx.send(());
            let (mut write, mut read) = ws.split();
            let offer_tx = offer_tx.clone();
            let remote_id = remote_for_srv.clone();
            tokio::spawn(async move {
                while let Some(Ok(WsMessage::Text(text))) = read.next().await {
                    if text == "ping" {
                        let _ = write.send(WsMessage::Text("pong".into())).await;
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) else {
                        continue;
                    };
                    let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if kind == "join_room" {
                        // Send unknown message type and non-fatal malformed JSON first.
                        let _ = write
                            .send(WsMessage::Text(
                                r#"{"v":1,"type":"unsupported_future_event","room":"KLP742","from":"broker","to":null,"ts":1,"payload":{}}"#.into(),
                            ))
                            .await;
                        let _ = write
                            .send(WsMessage::Text("{bad json".into()))
                            .await;

                        let local_peer = val.get("payload").cloned().unwrap();
                        let remote_peer = serde_json::json!({
                            "peerId": remote_id,
                            "deviceName": "Android Chrome",
                            "os": "android",
                            "publicKey": "",
                            "guestMode": false
                        });
                        let joined = serde_json::json!({
                            "v": 1,
                            "type": "peer_joined",
                            "room": "KLP742",
                            "from": "broker",
                            "to": null,
                            "ts": 1733691696123u64,
                            "payload": {
                                "peer": remote_peer,
                                "roster": [local_peer, remote_peer]
                            }
                        });
                        let _ = write.send(WsMessage::Text(joined.to_string().into())).await;
                    } else if kind == "sdp_offer" {
                        let _ = offer_tx.send(text.to_string());
                    }
                }
            });
        }
    });

    mgr.connect_cloudflare(ws_base, http_base, "KLP742".to_owned(), false)
        .await
        .unwrap();

    // Must open WebSocket once without tearing down on unknown/malformed frames.
    tokio::time::timeout(Duration::from_secs(5), ws_accept_count_rx.recv())
        .await
        .expect("WS accepted")
        .unwrap();

    // PeerJoined must surface immediately before DTLS/DataChannels finish.
    let joined_ev = recv_matching(&mut ev_rx, 10, |ev| {
        matches!(ev, CoreEvent::PeerJoined { peer_id, .. } if peer_id == &remote_peer_id)
    })
    .await;
    assert!(matches!(
        joined_ev,
        CoreEvent::PeerJoined { peer_id, .. } if peer_id == remote_peer_id
    ));

    // Offerer must emit sdp_offer over the same WS connection.
    let offer_json = tokio::time::timeout(Duration::from_secs(10), offer_rx.recv())
        .await
        .expect("received sdp_offer from desktop Offerer")
        .unwrap();
    let parsed_offer: SignalingMessage = serde_json::from_str(&offer_json).unwrap();
    assert_eq!(parsed_offer.to.as_deref(), Some(remote_peer_id.as_str()));
    assert!(matches!(parsed_offer.body, SignalingBody::SdpOffer(_)));

    // Confirm no spurious reconnect happened after receiving unknown/malformed frames.
    let extra_accept =
        tokio::time::timeout(Duration::from_millis(700), ws_accept_count_rx.recv()).await;
    assert!(
        extra_accept.is_err(),
        "signaling WS must stay open without reconnecting on unknown message types"
    );

    mgr.shutdown().await;
    broker_task.abort();
}
