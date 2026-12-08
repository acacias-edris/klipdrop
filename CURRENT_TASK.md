# Phase 4 · `crates/klipdrop-core` — Rust Networking & Transfer Core (`CURRENT_TASK.md`)

> **Scope:** Pure async Rust core library with **zero Tauri/GUI dependencies** (reused identically by Phase 5 Desktop Tauri v2, Milestone 2 Android, and Milestone 3 iOS).
>
> **Byte-for-Byte Contracts:** `packages/protocol/PROTOCOL.md`, `packages/protocol/src/types.ts`, `packages/protocol/src/framing.ts`, `apps/web/src/services/rtc-manager.ts`, `apps/web/src/services/identity.ts`, `apps/web/src/services/transfer-engine.ts`, `ARCHITECTURE.md`, and `DOCS_REFERENCE.md`.
>
> **8 GB RAM Guard:** `.cargo/config.toml` is already locked to `jobs = 2`, `debug = 0`, `incremental = true`. Close Brave before initial `cargo test` builds.

---

## 0. Target Module Layout

```text
Cargo.toml                          # Root Cargo workspace (members = ["crates/klipdrop-core"])
crates/klipdrop-core/
├── Cargo.toml                      # Minimal rustls-only dependencies (NO OpenSSL)
├── src/
│   ├── lib.rs                      # Public API, KdpEngine (CoreCommand / CoreEvent), platform traits, CoreError
│   ├── identity.rs                 # Ed25519 keypair (44-byte SPKI parity), KD-XXXX-XXXX-XXXX ID, hello sig, trusted store
│   ├── protocol.rs                 # Exact TS-parity JSON envelopes + 16-byte Big-Endian DataFrame codec + path sanitizer
│   ├── discovery.rs                # Offline LAN mDNS (_klipdrop._tcp.local.) + local /lan-signal WebSocket server
│   ├── peer.rs                     # webrtc 0.21 dual DataChannel peer (Cloudflare WS + LAN WS), ICE path classifier, relay budget
│   └── transfer.rs                 # Async tokio::fs chunked reader/writer, SHA-256 dedup (skip|rename|overwrite), .klipdrop.part resume
└── tests/
    ├── protocol_parity.rs          # Binary framing vectors, JSON wire parity, path traversal guard
    ├── transfer_disk.rs            # Streaming SHA-256, skip/rename/overwrite, chunk-aligned resume, abort cleanup
    └── webrtc_e2e.rs               # Local two-peer WebRTC DataChannel handshake, clipboard sync, 5 MiB transfer & dedup skip
```

---

## 1. Workspace & Minimal `Cargo.toml` (8 GB RAM + Zero OpenSSL)

- [ ] Create root workspace `Cargo.toml`:

  ```toml
  [workspace]
  resolver = "2"
  members = ["crates/klipdrop-core"]
  ```

- [ ] Create `crates/klipdrop-core/Cargo.toml` using **pure `rustls`** everywhere (`default-features = false` on `reqwest` and `tokio-tungstenite`, trimmed `tokio` features instead of `"full"`, and `rand = "0.8"` matching `ed25519-dalek` 2's `rand_core` 0.6):

  ```toml
  [package]
  name = "klipdrop-core"
  version = "0.1.0"
  edition = "2021"

  [dependencies]
  # WebRTC 0.21 (defaults: runtime-tokio + crypto-ring; zero OpenSSL)
  webrtc = "0.21"
  async-trait = "0.1"
  bytes = "1"

  # Trimmed Tokio runtime (avoids compiling unused features on 8 GB RAM)
  tokio = { version = "1", features = ["rt-multi-thread", "macros", "sync", "time", "net", "fs", "io-util"] }

  # Signaling WebSocket client/server (rustls only, NO native-tls / OpenSSL)
  tokio-tungstenite = { version = "0.26", default-features = false, features = ["connect", "handshake", "rustls-tls-webpki-roots"] }
  futures-util = { version = "0.3", default-features = false, features = ["sink", "std"] }

  # Offline LAN discovery
  mdns-sd = "0.13"

  # TURN credentials HTTP fetch (rustls only, NO OpenSSL C-build)
  reqwest = { version = "0.12", default-features = false, features = ["json", "rustls-tls-webpki-roots"] }

  # Wire protocol serialization & utilities
  serde = { version = "1", features = ["derive"] }
  serde_json = "1"
  thiserror = "2"
  tracing = "0.1"
  uuid = { version = "1", features = ["v4"] }

  # Identity & integrity
  sha2 = "0.10"
  ed25519-dalek = { version = "2", features = ["rand_core"] }
  rand = "0.8"
  base64 = "0.22"
  hex = "0.4"

  [dev-dependencies]
  tempfile = "3"
  ```

- [ ] Verify `cargo tree -p klipdrop-core | grep -i openssl` returns **empty** (zero OpenSSL transitive dependencies).

---

## 2. `src/identity.rs` — Cryptographic Identity & Trusted Store (WebCrypto Parity)

- [ ] Define the fixed 12-byte X.509 Ed25519 SPKI DER prefix:

  ```rust
  pub const ED25519_SPKI_PREFIX: [u8; 12] = [
      0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
  ];
  ```

- [ ] Implement `LocalIdentity`:
  - `load_or_create(data_dir: &Path, device_name: String, os: PeerOs) -> Result<Self, CoreError>`:
    - Persists 32-byte Ed25519 seed in `<data_dir>/identity.key` (sets `0o600` permissions on Unix via `std::os::unix::fs::PermissionsExt`).
    - Computes `spki_bytes = [ED25519_SPKI_PREFIX, verifying_key.to_bytes()]` (44 bytes).
    - Encodes `public_key_b64url` with `base64::engine::general_purpose::URL_SAFE_NO_PAD`.
    - Derives `device_id` identically to `apps/web/src/services/identity.ts`:
      - `hash_hex = hex::encode_upper(Sha256::digest(&spki_bytes))`
      - `format!("KD-{}-{}-{}", &hash_hex[0..4], &hash_hex[4..8], &hash_hex[8..12])`
  - `sign_hello(&self, local_dtls_fp: &str, remote_dtls_fp: &str, nonce: &str) -> String`:
    - Signs UTF-8 bytes of `format!("klipdrop-v1:{local_dtls_fp}:{remote_dtls_fp}:{nonce}")` and returns Base64url-no-pad signature.
  - `verify_hello(public_key_b64url: &str, sig_b64url: &str, remote_dtls_fp: &str, local_dtls_fp: &str, nonce: &str) -> bool`:
    - Builds `message = format!("klipdrop-v1:{remote_dtls_fp}:{local_dtls_fp}:{nonce}")` and decodes `public_key_b64url`.
    - **44-byte key (SPKI):** validates `ED25519_SPKI_PREFIX`, slices `[12..44]` as the Ed25519 verifying key, and verifies the Base64url Ed25519 signature over `message`.
    - **32-byte key (HTTP-LAN fallback, NOT Ed25519):** a plain-HTTP LAN browser tab without `crypto.subtle` sends 32 random bytes as its "public key" and signs with `hex(SHA-256(raw_key_bytes || message_utf8))` (see `getOrCreateIdentity` fallback in `identity.ts`). Only when `allow_http_lan_fallback: bool` is `true` (default `false`), recompute that digest and compare it to `sig` case-insensitively in constant time. Never treat a 32-byte key as an Ed25519 verifying key.
    - Returns `HelloAuth::Ed25519 | HelloAuth::HttpLanFallback` (or `None` on failure). `HttpLanFallback` proves nothing cryptographically (the raw key is public), so such peers are **never auto-promoted to Trusted** and always require the manual TOFU confirmation.
    - Rust itself always emits a 44-byte SPKI key and a real Ed25519 signature.
  - `compute_sas_6digit(pubkey_a: &str, pubkey_b: &str, fp_a: &str, fp_b: &str) -> String`:
    - Inputs are the wire strings: Base64url `publicKey` values and uppercased colon-hex DTLS fingerprints.
    - Sorts `(pubkey_a, pubkey_b)` and `(fp_a, fp_b)` by byte order (Rust `str` ordering; identical to JS default sort for ASCII).
    - Hashes the UTF-8 bytes of `format!("{pk_lo}|{pk_hi}|{fp_lo}|{fp_hi}")` with SHA-256 (`|` never appears in Base64url or fingerprints, so the input is unambiguous).
    - Returns `format!("{:06}", u32::from_be_bytes(digest[0..4]) % 1_000_000)`.
    - The web app does not implement SAS yet: add this exact rule and the test vector from §8A to `packages/protocol/PROTOCOL.md` so the future TypeScript version matches byte-for-byte.
- [ ] Implement `TrustedDeviceStore` backed by `<data_dir>/trusted_devices.json` (`HashMap<String, TrustedPeerRecord>` keyed by `public_key`): `is_trusted`, `set_trusted`, `list_trusted`, atomic write via temp file + rename.

---

## 3. `src/protocol.rs` — Byte-for-Byte Wire & Framing Parity (`framing.ts`)

- [ ] Export exact constants matching `packages/protocol/src/types.ts`:

  ```rust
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
  ```

- [ ] Define core enums with exact lowercase JSON values:
  - `PeerOs`: `Windows | Macos | Linux | Android | Ios | Web` (`#[serde(rename_all = "lowercase")]`).
  - `ConnectionPath`: `Lan | P2p | Relay` (`#[serde(rename_all = "lowercase")]`), with `pub fn display_label(&self) -> &'static str` returning `"LAN Direct"`, `"P2P Direct"`, `"Encrypted Relay"`.
  - `ClipboardKind`: `Text | Url | Otp | Image`.
  - `DuplicatePolicy`: `Skip | Rename | Overwrite`.
  - `FileAcceptAction`: `Accept | Skip | Rename | Overwrite`.
  - `FileAckStatus`: `VerifiedSha256 | Skipped | Aborted | HashMismatch | Error` (`#[serde(rename_all = "snake_case")]`).
- [ ] Define **Signaling JSON structs** matching `apps/signaling/src/protocol.ts` and `packages/protocol/src/types.ts`:
  - `PeerMetadata` (`#[serde(rename_all = "camelCase")]`): `peer_id`, `device_name`, `os`, `public_key`, `guest_mode`.
  - `SignalingEnvelope<T>`: `v: u8`, `#[serde(rename = "type")] msg_type: String`, `room: String`, `from: String`, `to: Option<String>` (MUST serialize `None` as `null` — do NOT add `skip_serializing_if`), `ts: u64`, `payload: T`.
  - Typed `SignalingMessage` enum (or helpers) covering `join_room`, `peer_joined { peer, roster }`, `peer_left { peerId, roster }`, `sdp_offer { type: "offer", sdp }`, `sdp_answer { type: "answer", sdp }`, `ice_candidate { candidate, sdpMid, sdpMLineIndex, usernameFragment }`, and `error { code, message }`.
  - `IceServerUrls` (`#[serde(untagged)] enum IceServerUrls { Single(String), Multiple(Vec<String>) }`), `IceServerEntry { urls, username, credential }`, and `TurnCredentialsResponse { ttl, relay_cap_mb, ice_servers, fallback }`.
- [ ] Define **`ControlMessage` enum** (`#[serde(tag = "type", rename_all = "snake_case")]`, every variant `#[serde(rename_all = "camelCase")]`):
  - `Hello { v: u8, device_id: String, device_name: String, os: PeerOs, public_key: String, nonce: String, sig: String, trusted: bool }`
  - `ClipboardItem { item_id: String, kind: ClipboardKind, mime: String, text: Option<String>, image_transfer_id: Option<u32>, byte_length: u64, sha256: String, sensitive: bool, created_at: u64 }`
  - `FileOffer { transfer_id: u32, batch_id: String, rel_path: String, size: u64, mime: String, sha256: String, mtime_ms: u64 }`
  - `FileAccept { transfer_id: u32, action: FileAcceptAction, resolved_name: String, resume_offset: u64 }`
  - `FileAck { transfer_id: u32, status: FileAckStatus, bytes_received: u64, sha256: String, error: Option<String> }`
  - `GuestDropMode { enabled: bool, max_files: u32, max_total_bytes: u64, clipboard_visible: bool }`
  - Add `ControlMessage::validate(&self) -> Result<(), ProtocolError>`:
    - `Hello`: `v == 1`.
    - `FileOffer`: `transfer_id >= 1`.
    - `FileAccept`: for `Accept | Rename | Overwrite`, enforce `resume_offset % (CHUNK_SIZE as u64) == 0`; for `Skip`, tolerate any `resume_offset` on decode (interoperates with `transfer-engine.ts`), while Rust **always emits `resume_offset: 0` on `Skip`** (interoperates with `framing.ts`).
- [ ] Define **16-byte Big-Endian Binary Data Frame Codec** matching `encodeDataFrame` / `decodeDataFrame` in `framing.ts` byte-for-byte:

  ```rust
  #[derive(Debug, Clone, Copy, PartialEq, Eq)]
  pub struct DataChunkHeader {
      pub transfer_id: u32,
      pub chunk_index: u32,
      pub payload_len: u32,
      pub flags: u32,
  }
  ```

  - `encode_data_frame(header: DataChunkHeader, payload: &[u8]) -> Result<Bytes, ProtocolError>`:
    - Validates `payload.len() <= CHUNK_SIZE` and `header.payload_len as usize == payload.len()`.
    - Writes `[0..4] = transfer_id.to_be_bytes()`, `[4..8] = chunk_index.to_be_bytes()`, `[8..12] = payload_len.to_be_bytes()`, `[12..16] = flags.to_be_bytes()`, then appends `payload`.
  - `decode_data_frame(raw: &[u8]) -> Result<(DataChunkHeader, &[u8]), ProtocolError>` (zero-copy slice) + `decode_data_frame_bytes(raw: Bytes) -> Result<(DataChunkHeader, Bytes), ProtocolError>`:
    - Rejects `raw.len() < DATA_HEADER_BYTES`, `payload_len > CHUNK_SIZE as u32`, or `raw.len() != DATA_HEADER_BYTES + payload_len as usize`.
- [ ] Implement `sanitize_rel_path(rel_path: &str) -> Option<String>` matching `framing.ts`:
  - Rejects empty string, leading `/`, `\`, `\0`, Windows drive prefix (`[A-Za-z]:`), empty segments (`a//b`), `.`, and `..`.
- [ ] Implement room code helpers: `normalize_room_code`, `is_valid_room_code` (accepts 6 chars from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`, including `L` for `KLP742`), `format_room_code` (`KLP-742`), and `generate_room_code` (samples from `ROOM_CODE_ALPHABET`).

---

## 4. `src/discovery.rs` — Offline LAN mDNS + Local WebSocket Signaling Fallback

- [ ] Constants:
  - `MDNS_SERVICE_TYPE = "_klipdrop._tcp.local."`
  - `LAN_SIGNAL_PATH = "/lan-signal"`
- [ ] Implement `LanDiscoveryConfig` & `DiscoveredLanPeer`:
  - `DiscoveredLanPeer { device_id, device_name, os, fp_prefix, addrs: Vec<IpAddr>, ws_port: u16, ws_url: String }`.
- [ ] **Local Signaling WebSocket Server (`LanSignalServer`):**
  - Binds `tokio::net::TcpListener::bind("0.0.0.0:0").await` so OS assigns an ephemeral port (or explicit port in tests).
  - Accepts incoming TCP connections and upgrades via `tokio_tungstenite::accept_hdr_async` (validates path starts with `/lan-signal`, enforces `MAX_SIGNALING_FRAME_BYTES = 32_768`).
  - Uses the **exact same `SignalingEnvelope` JSON messages** (`join_room`, `sdp_offer`, `sdp_answer`, `ice_candidate`) over the direct LAN WebSocket so `peer.rs` runs a single unified signaling state machine for both Cloudflare WS and LAN WS.
  - Emits incoming LAN WebSocket sessions over an `mpsc::Sender<IncomingLanSignal>` to `peer.rs`.
- [ ] **mDNS Broadcaster & Browser (`LanDiscovery` via `mdns-sd`):**
  - Registers `_klipdrop._tcp.local.` with instance name `format!("klipdrop-{}", identity.device_id)`, host `<hostname>.local.`, bound `ws_port`, and TXT records:
    - `v=1`
    - `id=<device_id>`
    - `fp=<first 16 chars of public_key_b64url>`
    - `name=<device_name>`
    - `os=<os_tag>`
  - Spawns async browser task subscribing to `mdns.browse(MDNS_SERVICE_TYPE)`:
    - Filters out self (`txt["id"] == self_device_id`).
    - Prefers IPv4 RFC1918 addresses over link-local IPv6 when building `ws://<ip>:<port>/lan-signal`.
    - Emits `DiscoveryEvent::PeerFound(DiscoveredLanPeer)` and `DiscoveryEvent::PeerRemoved(device_id)`.
  - Tie-breaker rule per `ARCHITECTURE.md §2A`: only the peer with `self.device_id < remote.device_id` dials `ws://<remote_lan_ip>:<ws_port>/lan-signal`; the higher-ID peer waits on its local `LanSignalServer`.
  - Clean `shutdown()` unregisters mDNS service, shuts down `ServiceDaemon`, and aborts listener task.

---

## 5. `src/peer.rs` — `webrtc` 0.21 Dual-Channel Peer & Connection Path Classifier

- [ ] **Dual Signaling Transport Abstraction:**
  - `SignalingMode::Cloudflare { ws_base: String, http_base: String, room_code: String, guest_mode: bool }`
    - Fetches ICE servers via `reqwest` `POST {http_base}/api/turn-credentials` with `{"room": room_code}` (5s timeout, falls back to `stun:stun.cloudflare.com:3478` on network/offline failure).
    - Strips `turn:` / `turns:` servers if local daily relay cap is reached (`relay_budget.is_cap_reached()`) OR `direct_only_large_files` is enabled.
    - Connects `tokio-tungstenite` to `{ws_base}/ws?room={room}&peerId={device_id}`, sends `join_room`, runs 25s `"ping"` heartbeat (ignoring `"pong"`), and reconnects with exponential backoff (`500ms * 2^n`, max `8s`) on unexpected disconnect.
  - `SignalingMode::LocalLan { remote_ws_url: String }` (dialer) or accepted `LanSignalServer` stream (listener):
    - Uses **empty `ice_servers`** (`vec![]`) so WebRTC exchanges pure LAN host candidates with zero internet access.
- [ ] **`webrtc` 0.21 `PeerConnection` Setup (matching `DOCS_REFERENCE.md §4`):**
  - Builds `RTCIceServer` list via `RTCConfigurationBuilder::default().with_ice_servers(servers).build()`.
  - Builds `PeerConnection` via `PeerConnectionBuilder::new().with_configuration(config).with_handler(handler).with_udp_addrs(vec!["0.0.0.0:0"]).build().await`.
  - `PeerConnectionEventHandler` implementation:
    - `on_ice_candidate`: converts `event.candidate.to_json()` into `IceCandidatePayload` and queues over signaling channel.
    - `on_data_channel`: attaches incoming `"control"` or `"data"` `Arc<dyn DataChannel>` and spawns `while let Some(ev) = dc.poll().await` reader loop.
    - `on_connection_state_change`: cleans up on `Failed`/`Closed`, triggers immediate ICE path inspection on `Connected`.
  - **Glare Tie-Breaker & SDP/ICE Buffering:**
    - Peer with `self.device_id < remote.peer_id` is Offerer: creates ordered `"control"` and `"data"` DataChannels before `create_offer(None)`.
    - Buffers incoming remote `ice_candidate` messages in `pending_ice: Vec<RTCIceCandidateInit>` until `set_remote_description` completes, then flushes immediately (matching `rtc-manager.ts`).
    - On `peer_joined` for an existing peer whose connection is `failed`/`closed`/`disconnected`, tears down stale session and renegotiates cleanly.
- [ ] **Mutual `hello` Handshake & Guest Guard:**
  - Extracts uppercased DTLS fingerprint from local and remote SDP (`a=fingerprint:\S+\s+([A-Fa-f0-9:]+)`, fallback `"none"`).
  - Immediately on `control` `DataChannelEvent::OnOpen`, sends signed `ControlMessage::Hello` (and `GuestDropMode` if host has guest drop enabled for a guest peer).
  - Rejects and drops any `ClipboardItem` or `FileOffer` received before remote `Hello` signature verification succeeds.
- [ ] **Guest Peer Rules (`ARCHITECTURE.md` Guest Drop Mode, matching `rtc-manager.ts`):**
  - Marks a session as guest when the remote `PeerMetadata.guest_mode == true` (`isGuestPeer` in `rtc-manager.ts`).
  - **Never sends `ClipboardItem`** to guest peers (skip them when broadcasting clipboard items).
  - **Never calls `TrustedDeviceStore::set_trusted`** for guest peers and never auto-promotes them, even if their key is already in the store.
  - When the host has guest drop enabled, sends `GuestDropMode { enabled: true, max_files: 50, max_total_bytes: 536_870_912, clipboard_visible: false }` to guest peers (same defaults as `rtc-manager.ts`).
  - Rejects guest `FileOffer`s beyond `max_files` or `max_total_bytes` per batch, and requires explicit host approval (`CoreEvent::FileOfferReceived` -> `CoreCommand::RespondFileOffer`) before any guest file is written to `<download_dir>/Guest-<YYYY-MM-DD>/`.
- [ ] **Live Connection Path Detection (`LAN Direct` / `P2P Direct` / `Encrypted Relay`) & Relay Metering:**
  - Polls active peer connection stats every `1,000 ms` (plus immediately on `Connected`).
  - Classifies selected/nominated candidate pair identically to `rtc-manager.ts`:
    1. If `SignalingMode::LocalLan` -> always `ConnectionPath::Lan` (`LAN Direct`).
    2. If local OR remote candidate type is `relay` -> `ConnectionPath::Relay` (`Encrypted Relay`).
    3. If both are `host` OR both IPs satisfy `is_rfc1918_or_local_ip` (`127.0.0.1`, `::1`, `10/8`, `192.168/16`, `172.16/12`, `fc/fd/fe80`, `.local`) -> `ConnectionPath::Lan` (`LAN Direct`).
    4. Otherwise (`srflx` / `prflx`) -> `ConnectionPath::P2p` (`P2P Direct`).
  - `RelayBudgetStore` persisted in `<data_dir>/state.json` keyed by UTC date (`relay_bytes_YYYY-MM-DD`):
    - Adds positive byte deltas when path is `ConnectionPath::Relay` and emits `CoreEvent::RelayQuotaUpdated { remaining_mb, cap_mb }`.
    - Blocks new file offers over `Relay` when `remaining_mb == 0` OR (`direct_only_large_files && file_size > 25 MiB`), while still allowing `< 32 KiB` clipboard text/URL/OTP items.

---

## 6. `src/transfer.rs` — Async Chunked Disk I/O, SHA-256 Dedup & Resume

- [ ] **Streaming SHA-256 Helper (`sha256_file_async`):**
  - Uses `tokio::fs::File` + 64 KiB reusable buffer (`vec![0u8; CHUNK_SIZE]`) + `sha2::Sha256` -> lowercase 64-char hex string. Never loads full files into RAM.
- [ ] **Outgoing File Sender (`send_file`):**
  1. Streams source file with `sha256_file_async` to compute digest.
  2. Allocates monotonic non-zero `transfer_id: u32`, sends `ControlMessage::FileOffer`, and awaits matching `FileAccept` via `tokio::sync::oneshot`.
  3. If `accept.action == FileAcceptAction::Skip`: awaits `FileAck` (with 5s timeout) and marks transfer `Skipped` with zero data frames sent.
  4. Otherwise validates `resume_offset <= file_size` and `resume_offset % 65_536 == 0`, seeks `tokio::fs::File` with `AsyncSeekExt::seek(SeekFrom::Start(resume_offset))`, sets `chunk_index = (resume_offset / 65_536) as u32`.
  5. **Backpressure Loop (PROTOCOL.md §2.3):**
     - Before each `dc.send(&frame).await`, checks `dc.buffered_amount().await`.
     - While `buffered_amount >= HIGH_WATER_MARK (1 MiB)`, sleeps `Duration::from_millis(5)` until `buffered_amount <= LOW_WATER_MARK (256 KiB)` or cancel token triggers.
  6. Sets `FLAG_EOF` **on the final data chunk itself** (the chunk where `offset + payload_len == file_size`), exactly like `transfer-engine.ts`. No separate empty EOF frame is sent, except for 0-byte files, which send a single 16-byte header with `chunk_index = 0, payload_len = 0, flags = FLAG_EOF`.
  7. On cancellation, sends a single 16-byte `FLAG_ABORT` frame with `chunk_index = 0, payload_len = 0` (matching `transfer-engine.ts`) and aborts cleanly.
  8. Awaits `FileAck` (`verified_sha256` vs `hash_mismatch`/`error`) and emits `CoreEvent::TransferFinished`.
- [ ] **Incoming File Receiver (`IncomingTransferManager`):**
  1. Validates `rel_path` via `sanitize_rel_path`; on `None`, immediately replies `FileAck { status: Error, error: Some("invalid_path") }`.
  2. Resolves target under configured `download_dir` (or `<download_dir>/Guest-<YYYY-MM-DD>/` for guest peers) and verifies canonicalized parent stays within `download_dir`.
  3. **Duplicate & Resume Resolution Order (PROTOCOL.md §3):**
     - **Case A — Exact Duplicate Check:** If target file exists AND `metadata.len() == offer.size`, compute `sha256_file_async(&target)`. If equal to `offer.sha256`:
       - Reply `FileAccept { action: Skip, resolved_name, resume_offset: 0 }` + `FileAck { status: Skipped, bytes_received: 0, sha256: offer.sha256, error: None }`.
     - **Case B — Chunk-Aligned Resume Check:** Check `<target>.klipdrop.part` + `<target>.klipdrop.meta` JSON (`{ offer_sha256, total_size }`). If meta matches `offer.sha256` and `offer.size`:
       - Compute `aligned = (part_len / 65_536) * 65_536`.
       - Truncate `.klipdrop.part` to `aligned`, pre-seed incremental `Sha256` by streaming the existing `0..aligned` bytes from disk, open `.klipdrop.part` for writing at `SeekFrom::Start(aligned)`, and reply `FileAccept { action: Accept, resolved_name, resume_offset: aligned }`.
     - **Case C — Name Collision with Different Hash:** Apply `DuplicatePolicy`:
       - `Skip`: reply `FileAccept { action: Skip, resume_offset: 0 }` + `FileAck { status: Skipped, ... }`.
       - `Rename`: probe `<stem> (1).<ext>`, `<stem> (2).<ext>`, ... until unused path is found; reply `FileAccept { action: Rename, resolved_name, resume_offset: 0 }`.
       - `Overwrite`: stage into `<target>.klipdrop.part` and replace `<target>` atomically only after `FLAG_EOF` + SHA-256 verification succeeds; reply `FileAccept { action: Overwrite, resolved_name, resume_offset: 0 }`.
  4. **Chunk Write & Atomic Commit** (process each frame in this order):
     1. **`FLAG_ABORT` first:** if set, skip `chunk_index` validation (web abort frames always carry `chunk_index = 0`), close the handle, delete `.klipdrop.part` + `.klipdrop.meta`, and emit `TransferFinished { status: Aborted }`.
     2. **Validate `chunk_index`** equals the expected next index (starting at `resume_offset / 65_536`).
     3. **Write the payload** (if `payload_len > 0`) to `<target>.klipdrop.part`, update `Sha256`, and emit throttled `CoreEvent::TransferProgress` (every >= 100 ms or EOF).
     4. **Then, if `FLAG_EOF` is set** (it arrives on the last data chunk, or on a single empty frame for 0-byte files): flush & sync `.klipdrop.part`, finalize SHA-256:
        - Match: `tokio::fs::rename(&part_path, &final_path)` + remove `.klipdrop.meta` -> send `FileAck { status: VerifiedSha256 }`.
        - Mismatch: delete `.klipdrop.part` + `.klipdrop.meta` -> send `FileAck { status: HashMismatch }`.
- [ ] **Inline Clipboard Images (`FLAG_INLINE_IMAGE`):**
  - Supports sending/receiving PNG clipboard screenshots via `ClipboardItem { kind: Image, image_transfer_id }` + `data` channel chunks tagged `FLAG_INLINE_IMAGE` (+ `FLAG_EOF` on the last data chunk, same rule as files), verifying SHA-256 before emitting `CoreEvent::ClipboardReceived`.

---

## 7. `src/lib.rs` — Engine Facade & Platform Traits (Phase 5 & Mobile Runway)

- [ ] Define `CoreError` (`thiserror::Error`) covering `Protocol`, `Io`, `WebRtc`, `Signaling`, `Discovery`, `Identity`, `RelayCapExceeded`, `Canceled`.
- [ ] Define platform injection traits (zero Tauri/OS UI coupling):
  - `ClipboardBackend` (`read_text`, `write_text`, `write_secret`, `read_image_png`, `write_image_png`)
  - `StorageBackend` (`default_download_dir`, `data_dir`)
  - `NotificationBackend` (`notify_transfer_done`, `notify_otp`)
- [ ] Define `CoreCommand` enum (`CreateRoom`, `JoinRoom`, `LeaveRoom`, `SendClipboard`, `OfferFiles`, `RespondFileOffer`, `CancelTransfer`, `SetDuplicatePolicy`, `SetRelayPolicy`, `SetDeviceTrusted`, `UnpairDevice`, `Shutdown`).
- [ ] Define `CoreEvent` enum (`RoomReady`, `PeerDiscoveredLan`, `PeerConnected`, `PeerDisconnected`, `ClipboardReceived`, `FileOfferReceived`, `TransferProgress`, `TransferFinished`, `RelayQuotaUpdated`, `Notice`, `Error`).
- [ ] Expose `KdpEngine::start(config) -> Result<KdpEngineHandle, CoreError>` returning `(mpsc::Sender<CoreCommand>, broadcast::Receiver<CoreEvent>)`.

---

## 8. Unit & Integration Test Acceptance Criteria

All tests MUST pass under `cargo test -p klipdrop-core` with **zero compiler warnings** (`RUSTFLAGS="-D warnings" cargo test -p klipdrop-core`).

### A. Protocol Parity (`tests/protocol_parity.rs`)

- [ ] **16-byte Big-Endian Test Vectors:** Encoding `{ transfer_id: 1001, chunk_index: 7, payload_len: 4, flags: 0x01 }` with payload `[0xDE, 0xAD, 0xBE, 0xEF]` produces exact bytes:

  ```text
  [0x00, 0x00, 0x03, 0xE9, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x01, 0xDE, 0xAD, 0xBE, 0xEF]
  ```

- [ ] **Frame Error Rejection:** Decoder rejects frames `< 16` bytes, `payload_len > 65_536`, and trailing/truncated byte length mismatches.
- [ ] **JSON Wire Parity:** Round-trip every `SignalingEnvelope` and `ControlMessage` variant and assert exact `camelCase` JSON keys (`transferId`, `resumeOffset`, `imageTransferId`, `clipboardVisible`, `"to": null`) and `IceServerUrls` single-string vs string-array deserialization.
- [ ] **Identity SPKI Parity:** Confirm `LocalIdentity::public_key_b64url` decodes to 44 bytes beginning with `ED25519_SPKI_PREFIX`, `device_id` matches `^KD-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$`, and `verify_hello` succeeds for valid signatures and rejects tampered DTLS fingerprints or nonces.
- [ ] **HTTP-LAN Fallback Hello Vector:** With raw key bytes `0x00..=0x1F` (`public_key_b64url = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"`) and message `"klipdrop-v1:AA:AA:AA:BB:BB:BB:nonce-123"`, the expected `sig` is:

  ```text
  1bc877ce98db07c1abc9403d10d3b391a50b46c3988ba8f6c6829dbb4ca06eba
  ```

  `verify_hello` returns `HttpLanFallback` for it only when `allow_http_lan_fallback = true`, rejects it when `false`, rejects a tampered nonce, and never marks the peer Trusted automatically.
- [ ] **SAS Vector & Symmetry:** `compute_sas_6digit("pubkey-bob", "pubkey-alice", "BB:BB:BB", "AA:AA:AA")` hashes `"pubkey-alice|pubkey-bob|AA:AA:AA|BB:BB:BB"` and returns `"316966"`; swapping either argument pair returns the same value.
- [ ] **Path Traversal Guard:** `sanitize_rel_path` accepts `"Trip-Photos/IMG_0421.jpg"` and rejects `""`, `"/etc/passwd"`, `"../.bashrc"`, `"a/../../b"`, `"C:\\Windows\\win.ini"`, `"C:foo.txt"`, `"foo//bar"`, `"a/./b"`, and `"bad\0name"`.

### B. Disk Transfer, Dedup & Resume (`tests/transfer_disk.rs`)

- [ ] **Exact Duplicate Skip:** Pre-populate a 256 KiB file in `TempDir`; handling a matching `FileOffer` returns `FileAccept { action: Skip, resume_offset: 0 }` + `FileAck { status: Skipped, bytes_received: 0 }` without modifying disk.
- [ ] **Collision Policies (`skip` | `rename` | `overwrite`):** Pre-populate `report.pdf` with different content:
  - `Skip` -> leaves original intact, emits `Skipped`.
  - `Rename` -> writes incoming bytes to `report (1).pdf` (and `report (2).pdf` if `(1)` exists), preserving original.
  - `Overwrite` -> replaces `report.pdf` atomically on valid SHA-256, and preserves original `report.pdf` untouched if incoming stream has a corrupt hash (`HashMismatch`).
- [ ] **Chunk-Aligned Resume (`resumeOffset > 0`):** Pre-populate `.klipdrop.part` with `150_000` bytes (unaligned) + valid `.klipdrop.meta`; receiver truncates to `131_072` (`2 * 65_536`), requests `resumeOffset: 131_072`, accepts remaining chunks from `chunk_index = 2`, verifies full-file SHA-256 across all bytes, and atomically renames to final path.
- [ ] **EOF on Last Data Chunk (Web Parity):** A 150_000-byte transfer sent as chunks `0`, `1`, `2` where chunk `2` carries the final 18_928 bytes **and** `FLAG_EOF` produces the full file with a matching SHA-256 (the EOF chunk's payload is written before finalizing). The Rust sender emits exactly 3 frames for that file, with `FLAG_EOF` only on the last.
- [ ] **Zero-Byte File & Abort Cleanup:** 0-byte transfer succeeds with a single empty `FLAG_EOF` frame (`payload_len = 0`). A `FLAG_ABORT` frame with `chunk_index = 0` arriving after chunk `3` is accepted (no out-of-order error), and deletes `.klipdrop.part` and `.klipdrop.meta`.

### C. Local Discovery & End-to-End WebRTC (`tests/webrtc_e2e.rs`)

- [ ] **LAN Signaling Loopback:** Spin up `LanSignalServer` on `127.0.0.1:0` and verify two local `klipdrop-core` peers perform offer/answer + host ICE exchange over `/lan-signal` with **zero internet / empty `iceServers`**.
- [ ] **Full Native ↔ Native DataChannel E2E:**
  - Both peers verify each other's Ed25519 `hello` signature and classify the link as `ConnectionPath::Lan` (`LAN Direct`).
  - Peer A sends a `ClipboardItem` (text + OTP) -> Peer B receives matching item.
  - Peer A transfers a deterministic **5 MiB** temp file to Peer B -> Peer B writes file to `TempDir`, sends `FileAck { status: VerifiedSha256 }`, and disk SHA-256 matches source.
  - Peer A immediately re-sends the exact same 5 MiB file -> Peer B replies `Skip` (`resume_offset: 0`) and `FileAck { status: Skipped }` with 0 data chunks transferred.
- [ ] **Guest Peer Guard:** With a guest peer (`guest_mode = true`) connected, a clipboard broadcast reaches the trusted peer but not the guest; the guest receives `GuestDropMode { enabled: true, clipboard_visible: false }`; its key is never written to `trusted_devices.json`; an approved guest file lands in `Guest-<YYYY-MM-DD>/`; and an offer batch over `max_files` or `max_total_bytes` is rejected.
- [ ] **Relay Path Classification & Guardrail Unit Test:** Verify candidate classifier maps `relay` -> `ConnectionPath::Relay`, `srflx`/`prflx` -> `ConnectionPath::P2p`, `host` RFC1918 -> `ConnectionPath::Lan`, and `RelayBudgetStore` blocks file offers once `1024 MiB` daily quota is reached while allowing `< 32 KiB` clipboard items.

---

## 9. Definition of Done (Phase 4 Gate)

- [ ] `cargo tree -p klipdrop-core | grep -i openssl` outputs nothing.
- [ ] `RUSTFLAGS="-D warnings" cargo test -p klipdrop-core` passes 100% cleanly on Linux Mint.
- [ ] The SAS rule and test vector are recorded in `packages/protocol/PROTOCOL.md`.
- [ ] Update `TASK_STATE.md` to mark Phase 4 complete and commit before starting Phase 5 (`apps/desktop`).
