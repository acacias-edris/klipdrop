use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use klipdrop_core::identity::{
    compute_sas_6digit, verify_hello, HelloAuth, LocalIdentity, ED25519_SPKI_PREFIX,
};
use klipdrop_core::protocol::{
    decode_control_message, decode_data_frame, encode_control_message, encode_data_frame,
    format_room_code, is_valid_room_code, parse_signaling_frame, sanitize_rel_path,
    ClipboardKind, ControlMessage, DataChunkHeader, FileAcceptAction, FileAckStatus,
    IceCandidatePayload, IceServerEntry, IceServerUrls, ParsedSignalingFrame, PeerJoinedPayload,
    PeerLeftPayload, PeerMetadata, PeerOs, ProtocolError, SdpAnswerPayload, SdpOfferPayload,
    SignalingBody, SignalingEnvelope, SignalingErrorPayload, SignalingMessage,
    TurnCredentialsResponse, CHUNK_SIZE, FLAG_EOF, PROTOCOL_VERSION,
};
use tempfile::TempDir;

#[test]
fn data_frame_big_endian_exact_test_vector() {
    let header = DataChunkHeader {
        transfer_id: 1001,
        chunk_index: 7,
        payload_len: 4,
        flags: FLAG_EOF,
    };
    let payload = [0xDE, 0xAD, 0xBE, 0xEF];
    let encoded = encode_data_frame(header, &payload).expect("encode_data_frame");

    let expected: [u8; 20] = [
        0x00, 0x00, 0x03, 0xE9, // transfer_id = 1001
        0x00, 0x00, 0x00, 0x07, // chunk_index = 7
        0x00, 0x00, 0x00, 0x04, // payload_len = 4
        0x00, 0x00, 0x00, 0x01, // flags = 0x01
        0xDE, 0xAD, 0xBE, 0xEF, // payload
    ];
    assert_eq!(encoded.as_ref(), &expected);

    let (decoded_hdr, decoded_payload) = decode_data_frame(&encoded).expect("decode_data_frame");
    assert_eq!(decoded_hdr, header);
    assert_eq!(decoded_payload, &payload);
}

#[test]
fn data_frame_rejects_malformed_frames() {
    // < 16 bytes
    assert!(matches!(
        decode_data_frame(&[0u8; 15]),
        Err(ProtocolError::FrameTooShort { len: 15 })
    ));

    // payload_len > CHUNK_SIZE (65_536)
    let mut oversized = [0u8; 16];
    oversized[8..12].copy_from_slice(&((CHUNK_SIZE as u32) + 1).to_be_bytes());
    assert!(matches!(
        decode_data_frame(&oversized),
        Err(ProtocolError::PayloadTooLarge { .. })
    ));

    // Truncated payload (header says 4, buffer has 2)
    let mut truncated = [0u8; 18];
    truncated[8..12].copy_from_slice(&4u32.to_be_bytes());
    assert!(matches!(
        decode_data_frame(&truncated),
        Err(ProtocolError::FrameLengthMismatch {
            expected: 20,
            actual: 18
        })
    ));

    // Trailing extra byte (header says 4, buffer has 5)
    let mut trailing = [0u8; 21];
    trailing[8..12].copy_from_slice(&4u32.to_be_bytes());
    assert!(matches!(
        decode_data_frame(&trailing),
        Err(ProtocolError::FrameLengthMismatch {
            expected: 20,
            actual: 21
        })
    ));
}

#[test]
fn json_wire_parity_signaling_and_control() {
    let meta = PeerMetadata {
        peer_id: "KD-1111-2222-3333".to_owned(),
        device_name: "Mint-Box".to_owned(),
        os: PeerOs::Linux,
        public_key: "pubkey-1".to_owned(),
        guest_mode: false,
    };

    // SignalingEnvelope with to = None must serialize `"to":null`.
    let env = SignalingEnvelope {
        v: PROTOCOL_VERSION,
        msg_type: "join_room".to_owned(),
        room: "KLP742".to_owned(),
        from: meta.peer_id.clone(),
        to: None,
        ts: 1796736000000,
        payload: meta.clone(),
    };
    let env_json = serde_json::to_string(&env).unwrap();
    assert!(env_json.contains(r#""to":null"#));
    assert!(env_json.contains(r#""deviceName":"Mint-Box""#));
    assert!(env_json.contains(r#""guestMode":false"#));
    let env_back: SignalingEnvelope<PeerMetadata> = serde_json::from_str(&env_json).unwrap();
    assert_eq!(env_back, env);

    // Every SignalingMessage variant round-trips cleanly.
    let sig_variants = vec![
        SignalingMessage::new("KLP742", &meta.peer_id, None, SignalingBody::JoinRoom(meta.clone())),
        SignalingMessage::new(
            "KLP742",
            "broker",
            None,
            SignalingBody::PeerJoined(PeerJoinedPayload {
                peer: meta.clone(),
                roster: vec![meta.clone()],
            }),
        ),
        SignalingMessage::new(
            "KLP742",
            "broker",
            None,
            SignalingBody::PeerLeft(PeerLeftPayload {
                peer_id: meta.peer_id.clone(),
                roster: vec![],
            }),
        ),
        SignalingMessage::new(
            "KLP742",
            &meta.peer_id,
            Some("KD-AAAA-BBBB-CCCC".to_owned()),
            SignalingBody::SdpOffer(SdpOfferPayload::new("v=0\r\n".to_owned())),
        ),
        SignalingMessage::new(
            "KLP742",
            "KD-AAAA-BBBB-CCCC",
            Some(meta.peer_id.clone()),
            SignalingBody::SdpAnswer(SdpAnswerPayload::new("v=0\r\n".to_owned())),
        ),
        SignalingMessage::new(
            "KLP742",
            &meta.peer_id,
            Some("KD-AAAA-BBBB-CCCC".to_owned()),
            SignalingBody::IceCandidate(IceCandidatePayload {
                candidate: "candidate:1 1 udp 1 192.168.1.2 5000 typ host".to_owned(),
                sdp_mid: Some("0".to_owned()),
                sdp_m_line_index: Some(0),
                username_fragment: Some("frag".to_owned()),
            }),
        ),
        SignalingMessage::new(
            "KLP742",
            "broker",
            None,
            SignalingBody::Error(SignalingErrorPayload {
                code: "room_full".to_owned(),
                message: "Room full".to_owned(),
            }),
        ),
    ];
    for sig in sig_variants {
        let s = serde_json::to_string(&sig).unwrap();
        let back: SignalingMessage = serde_json::from_str(&s).unwrap();
        assert_eq!(back, sig);
    }

    // IceServerUrls single string vs array deserialization.
    let turn_json = r#"{
        "ttl": 3600,
        "relayCapMb": 1024,
        "iceServers": [
            { "urls": "stun:stun.cloudflare.com:3478" },
            { "urls": ["turn:turn.cloudflare.com:3478?transport=udp"], "username": "u", "credential": "p" }
        ]
    }"#;
    let turn: TurnCredentialsResponse = serde_json::from_str(turn_json).unwrap();
    assert_eq!(
        turn.ice_servers[0],
        IceServerEntry {
            urls: IceServerUrls::Single("stun:stun.cloudflare.com:3478".to_owned()),
            username: None,
            credential: None,
        }
    );
    assert_eq!(
        turn.ice_servers[1].urls,
        IceServerUrls::Multiple(vec!["turn:turn.cloudflare.com:3478?transport=udp".to_owned()])
    );

    // Every ControlMessage variant round-trips with exact camelCase keys.
    let ctrl_variants = vec![
        ControlMessage::Hello {
            v: 1,
            device_id: "KD-1111-2222-3333".to_owned(),
            device_name: "Mint".to_owned(),
            os: PeerOs::Linux,
            public_key: "pk".to_owned(),
            nonce: "n".to_owned(),
            sig: "s".to_owned(),
            trusted: true,
        },
        ControlMessage::ClipboardItem {
            item_id: "item-1".to_owned(),
            kind: ClipboardKind::Image,
            mime: "image/png".to_owned(),
            text: None,
            image_transfer_id: Some(42),
            byte_length: 128,
            sha256: "abc".to_owned(),
            sensitive: false,
            created_at: 100,
        },
        ControlMessage::FileOffer {
            transfer_id: 1001,
            batch_id: "b1".to_owned(),
            rel_path: "dir/file.bin".to_owned(),
            size: 1024,
            mime: "application/octet-stream".to_owned(),
            sha256: "deadbeef".to_owned(),
            mtime_ms: 200,
        },
        ControlMessage::FileAccept {
            transfer_id: 1001,
            action: FileAcceptAction::Accept,
            resolved_name: "dir/file.bin".to_owned(),
            resume_offset: CHUNK_SIZE as u64,
        },
        ControlMessage::FileAck {
            transfer_id: 1001,
            status: FileAckStatus::VerifiedSha256,
            bytes_received: 1024,
            sha256: "deadbeef".to_owned(),
            error: None,
        },
        ControlMessage::GuestDropMode {
            enabled: true,
            max_files: 50,
            max_total_bytes: 536_870_912,
            clipboard_visible: false,
        },
    ];

    let serialized: Vec<String> = ctrl_variants
        .iter()
        .map(|m| encode_control_message(m).unwrap())
        .collect();
    assert!(serialized[1].contains(r#""imageTransferId":42"#));
    assert!(serialized[1].contains(r#""text":null"#));
    assert!(serialized[2].contains(r#""transferId":1001"#));
    assert!(serialized[3].contains(r#""resumeOffset":65536"#));
    assert!(serialized[4].contains(r#""error":null"#));
    assert!(serialized[5].contains(r#""clipboardVisible":false"#));

    for (raw, orig) in serialized.iter().zip(ctrl_variants.iter()) {
        let decoded = decode_control_message(raw).unwrap();
        assert_eq!(&decoded, orig);
    }
}

#[test]
fn identity_spki_and_hello_signature_parity() {
    let dir = TempDir::new().unwrap();
    let id = LocalIdentity::load_or_create(dir.path(), "Mint-Laptop".to_owned(), PeerOs::Linux)
        .unwrap();

    let spki_bytes = URL_SAFE_NO_PAD.decode(&id.public_key_b64url).unwrap();
    assert_eq!(spki_bytes.len(), 44);
    assert_eq!(&spki_bytes[..12], &ED25519_SPKI_PREFIX);

    assert!(id.device_id.starts_with("KD-"));
    let parts: Vec<&str> = id.device_id.split('-').collect();
    assert_eq!(parts.len(), 4);
    for p in &parts[1..] {
        assert_eq!(p.len(), 4);
        assert!(p.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_lowercase()));
    }

    // Reloading from the same directory yields identical device_id and public key.
    let reloaded =
        LocalIdentity::load_or_create(dir.path(), "Mint-Laptop".to_owned(), PeerOs::Linux).unwrap();
    assert_eq!(reloaded.device_id, id.device_id);
    assert_eq!(reloaded.public_key_b64url, id.public_key_b64url);

    let sig = id.sign_hello("AA:AA:AA", "BB:BB:BB", "nonce-1");
    assert_eq!(
        verify_hello(
            &id.public_key_b64url,
            &sig,
            "AA:AA:AA",
            "BB:BB:BB",
            "nonce-1",
            false
        ),
        Some(HelloAuth::Ed25519)
    );
    // Rejects tampered DTLS fingerprint or nonce.
    assert_eq!(
        verify_hello(
            &id.public_key_b64url,
            &sig,
            "AA:AA:CC",
            "BB:BB:BB",
            "nonce-1",
            false
        ),
        None
    );
    assert_eq!(
        verify_hello(
            &id.public_key_b64url,
            &sig,
            "AA:AA:AA",
            "BB:BB:BB",
            "nonce-2",
            false
        ),
        None
    );
}

#[test]
fn http_lan_fallback_hello_vector() {
    let pubkey = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    let expected_sig = "1bc877ce98db07c1abc9403d10d3b391a50b46c3988ba8f6c6829dbb4ca06eba";

    // Rejected when allow_http_lan_fallback = false.
    assert_eq!(
        verify_hello(pubkey, expected_sig, "AA:AA:AA", "BB:BB:BB", "nonce-123", false),
        None
    );

    // Accepted as HttpLanFallback when allow_http_lan_fallback = true.
    assert_eq!(
        verify_hello(pubkey, expected_sig, "AA:AA:AA", "BB:BB:BB", "nonce-123", true),
        Some(HelloAuth::HttpLanFallback)
    );

    // Rejected on tampered nonce even when fallback is enabled.
    assert_eq!(
        verify_hello(pubkey, expected_sig, "AA:AA:AA", "BB:BB:BB", "nonce-999", true),
        None
    );
}

#[test]
fn sas_vector_and_symmetry() {
    let sas1 = compute_sas_6digit("pubkey-bob", "pubkey-alice", "BB:BB:BB", "AA:AA:AA");
    assert_eq!(sas1, "316966");

    let sas2 = compute_sas_6digit("pubkey-alice", "pubkey-bob", "AA:AA:AA", "BB:BB:BB");
    assert_eq!(sas2, "316966");

    let sas3 = compute_sas_6digit("pubkey-bob", "pubkey-alice", "AA:AA:AA", "BB:BB:BB");
    assert_eq!(sas3, "316966");
}

#[test]
fn path_traversal_guard_and_room_codes() {
    assert_eq!(
        sanitize_rel_path("Trip-Photos/IMG_0421.jpg").as_deref(),
        Some("Trip-Photos/IMG_0421.jpg")
    );
    for unsafe_path in [
        "",
        "/etc/passwd",
        "../.bashrc",
        "a/../../b",
        "C:\\Windows\\win.ini",
        "C:foo.txt",
        "foo//bar",
        "a/./b",
        "bad\0name",
    ] {
        assert_eq!(sanitize_rel_path(unsafe_path), None, "expected rejection for {unsafe_path:?}");
    }

    assert!(is_valid_room_code("KLP742"));
    assert!(is_valid_room_code("klp-742"));
    assert_eq!(format_room_code("klp742"), "KLP-742");
    assert!(!is_valid_room_code("KLP042")); // 0 is excluded
}

#[test]
fn deserializes_literal_room_broker_and_web_signaling_json() {
    let raw_peer_joined = r#"{
        "v": 1,
        "type": "peer_joined",
        "room": "KLP742",
        "from": "broker",
        "to": null,
        "ts": 1733691696123,
        "payload": {
            "peer": {
                "peerId": "KD-DEAD-BEEF-CAFE",
                "deviceName": "Linux Desktop",
                "os": "linux",
                "publicKey": "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                "guestMode": false
            },
            "roster": [
                {
                    "peerId": "KD-AAAA-BBBB-CCCC",
                    "deviceName": "Android Chrome",
                    "os": "android",
                    "publicKey": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
                    "guestMode": false
                },
                {
                    "peerId": "KD-DEAD-BEEF-CAFE",
                    "deviceName": "Linux Desktop",
                    "os": "linux",
                    "publicKey": "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                    "guestMode": false
                }
            ]
        }
    }"#;
    let parsed_joined: SignalingMessage =
        serde_json::from_str(raw_peer_joined).expect("deserialize literal peer_joined");
    match parsed_joined.body {
        SignalingBody::PeerJoined(p) => {
            assert_eq!(p.peer.peer_id, "KD-DEAD-BEEF-CAFE");
            assert_eq!(p.roster.len(), 2);
            assert_eq!(p.roster[0].os, PeerOs::Android);
        }
        other => panic!("unexpected body: {other:?}"),
    }

    let raw_sdp_offer = r#"{
        "v": 1,
        "type": "sdp_offer",
        "room": "KLP742",
        "from": "KD-AAAA-BBBB-CCCC",
        "to": "KD-DEAD-BEEF-CAFE",
        "ts": 1733691696456,
        "payload": {
            "type": "offer",
            "sdp": "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n"
        }
    }"#;
    let parsed_offer: SignalingMessage =
        serde_json::from_str(raw_sdp_offer).expect("deserialize literal sdp_offer");
    assert!(matches!(parsed_offer.body, SignalingBody::SdpOffer(_)));

    let raw_sdp_answer = r#"{
        "v": 1,
        "type": "sdp_answer",
        "room": "KLP742",
        "from": "KD-DEAD-BEEF-CAFE",
        "to": "KD-AAAA-BBBB-CCCC",
        "ts": 1733691696789,
        "payload": {
            "type": "answer",
            "sdp": "v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\ns=-\r\n"
        }
    }"#;
    let parsed_answer: SignalingMessage =
        serde_json::from_str(raw_sdp_answer).expect("deserialize literal sdp_answer");
    assert!(matches!(parsed_answer.body, SignalingBody::SdpAnswer(_)));

    let raw_ice = r#"{
        "v": 1,
        "type": "ice_candidate",
        "room": "KLP742",
        "from": "KD-AAAA-BBBB-CCCC",
        "to": "KD-DEAD-BEEF-CAFE",
        "ts": 1733691696999,
        "payload": {
            "candidate": "candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host generation 0 ufrag abcd network-id 1",
            "sdpMid": "0",
            "sdpMLineIndex": 0,
            "usernameFragment": "abcd"
        }
    }"#;
    let parsed_ice: SignalingMessage =
        serde_json::from_str(raw_ice).expect("deserialize literal ice_candidate");
    assert!(matches!(parsed_ice.body, SignalingBody::IceCandidate(_)));

    let raw_peer_left = r#"{
        "v": 1,
        "type": "peer_left",
        "room": "KLP742",
        "from": "broker",
        "to": null,
        "ts": 1733691697000,
        "payload": {
            "peerId": "KD-AAAA-BBBB-CCCC",
            "roster": []
        }
    }"#;
    let parsed_left: SignalingMessage =
        serde_json::from_str(raw_peer_left).expect("deserialize literal peer_left");
    assert!(matches!(parsed_left.body, SignalingBody::PeerLeft(_)));

    let raw_error = r#"{
        "v": 1,
        "type": "error",
        "room": "KLP742",
        "from": "broker",
        "to": null,
        "ts": 1733691697100,
        "payload": {
            "code": "peer_not_found",
            "message": "Target peer is not in room"
        }
    }"#;
    let parsed_err: SignalingMessage =
        serde_json::from_str(raw_error).expect("deserialize literal error");
    assert!(matches!(parsed_err.body, SignalingBody::Error(_)));
}

#[test]
fn deserializes_resilient_signaling_and_turn_edge_cases() {
    // Missing/null/empty fields, unknown OS fallback, float ts, null ICE optionals.
    let raw_http_lan_joined = r#"{
        "v": 1,
        "type": "peer_joined",
        "room": "KLP742",
        "from": "broker",
        "to": null,
        "ts": 1733691696123.0,
        "payload": {
            "peer": {
                "peerId": "KD-9999-8888-7777",
                "deviceName": "Unknown LAN Tablet",
                "os": "chromeos",
                "publicKey": null
            },
            "roster": [
                {
                    "peerId": "KD-9999-8888-7777",
                    "deviceName": "Unknown LAN Tablet",
                    "os": "chromeos",
                    "publicKey": ""
                }
            ]
        }
    }"#;
    let parsed = parse_signaling_frame(raw_http_lan_joined).expect("lenient peer_joined parse");
    match parsed {
        ParsedSignalingFrame::Message(sig) => match sig.body {
            SignalingBody::PeerJoined(payload) => {
                assert_eq!(payload.peer.os, PeerOs::Web);
                assert_eq!(payload.peer.public_key, "");
                assert!(!payload.peer.guest_mode);
                assert_eq!(sig.ts, 1733691696123);
            }
            other => panic!("unexpected signaling body: {other:?}"),
        },
        other => panic!("unexpected frame result: {other:?}"),
    }

    let raw_ice_nulls = r#"{
        "v": 1,
        "type": "ice_candidate",
        "room": "KLP742",
        "from": "KD-9999-8888-7777",
        "to": "KD-1111-2222-3333",
        "ts": 1733691696500,
        "payload": {
            "candidate": "",
            "sdpMid": null,
            "sdpMLineIndex": null,
            "usernameFragment": null
        }
    }"#;
    let parsed_ice: SignalingMessage =
        serde_json::from_str(raw_ice_nulls).expect("deserialize end-of-candidates ice_candidate");
    assert!(matches!(parsed_ice.body, SignalingBody::IceCandidate(_)));

    let minimal_turn: TurnCredentialsResponse =
        serde_json::from_str(r#"{ "iceServers": [] }"#).expect("minimal turn response");
    assert_eq!(minimal_turn.ttl, 3600);
    assert_eq!(minimal_turn.relay_cap_mb, 1024);

    let raw_unknown = r#"{
        "v": 1,
        "type": "future_room_notice",
        "room": "KLP742",
        "from": "broker",
        "to": null,
        "ts": 1733691697999,
        "payload": { "hello": "world" }
    }"#;
    assert_eq!(
        parse_signaling_frame(raw_unknown).expect("unknown type must not fail"),
        ParsedSignalingFrame::UnknownType("future_room_notice".to_owned())
    );
}
