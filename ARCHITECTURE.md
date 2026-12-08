# KlipDrop — System Architecture (`ARCHITECTURE.md`)

## 1. Architectural Overview & Design Principles

KlipDrop is a zero-account, local-first universal clipboard and file bridge providing **100% Native ↔ Web protocol parity** across Desktop (Windows, macOS, Linux), Mobile (Android, iOS/iPadOS), and Zero-Install Web browsers.

### Core Invariants
1. **Single Shared Wire Protocol (`packages/protocol/PROTOCOL.md`):** Both the TypeScript browser engine (`apps/web`) and the Rust core engine (`crates/klipdrop-core`) implement the exact same signaling JSON schema, WebRTC dual-DataChannel layout, 16-byte binary chunk framing, and SHA-256 deduplication handshake.
2. **No WebRTC in Desktop/Mobile WebViews:** Linux WebKitGTK disables/breaks `RTCPeerConnection` by default, and WebView-based file transfers risk OOM crashes and suspend when windows minimize to tray. All native networking, mDNS discovery, DTLS/WebRTC DataChannels, and streaming disk I/O execute in Rust (`crates/klipdrop-core`), while React (`packages/ui` + `apps/web`) serves as a thin presentation shell.
3. **Zero Central Storage & Zero Accounts:** KlipDrop stores zero user accounts, zero contact graphs, and zero file payloads in the cloud. Signaling rooms are ephemeral in-memory/SQLite Durable Objects that hibernate when idle.
4. **Explicit Connection Path Visibility:** Every active peer link is classified in real time and surfaced in the UI (`DESIGN_SYSTEM.md`):
   - `LAN Direct` (`--status-lan`): Direct RFC1918 local network path (unlimited, $0 cloud).
   - `P2P Direct` (`--status-p2p`): Direct STUN-punched UDP/DTLS tunnel across networks (unlimited, $0 relay).
   - `Encrypted Relay` (`--status-relay`): Cloudflare Realtime TURN fallback (DTLS end-to-end encrypted, 1 GB/day local soft cap).

---

## 2. Smart Hybrid Mode — Exact Data Flows

### 2A. Native ↔ Native on Same Wi-Fi (100% Offline LAN Mode)

Works with zero internet connectivity (WAN disconnected) between any combination of Windows, macOS, Linux, Android, and iOS native apps.

```text
[Native Peer A: klipdrop-core]                    [Native Peer B: klipdrop-core]
        |                                                 |
        |-- 1. mDNS Multicast (_klipdrop._tcp.local.) --->| (Advertises device_id, fp, local_ws_port)
        |<-- 2. mDNS Discovery & TXT Record Resolution ---|
        |                                                 |
        |-- 3. Direct LAN WebSocket (ws://<LAN_IP>:<port>) ->| (Local signaling only; zero internet)
        |<-- 4. SDP Offer / Answer + Host ICE Candidates --|
        |                                                 |
        |== 5. Direct LAN WebRTC (DTLS + SCTP) ==========| (Host IP: 192.168.x.x / 10.x.x.x)
        |      ├─ DataChannel "control" (JSON)            |
        |      └─ DataChannel "data"    (64 KiB Binary)   |
```

1. **mDNS Service Advertisement & Browsing (`discovery.rs`):**
   - Each native instance binds an ephemeral local TCP listener on `0.0.0.0:0` for direct LAN signaling and registers `_klipdrop._tcp.local.` via `mdns-sd`.
   - TXT record attributes: `v=1`, `id=<device_id>`, `fp=<ed25519_fp_prefix>`, `name=<device_name>`, `os=<os_tag>`.
2. **Tie-Breaker & Direct LAN Handshake:**
   - When two native peers discover each other on the same subnet, the peer with the lexicographically smaller `device_id` initiates a direct WebSocket connection to `ws://<peer_lan_ip>:<advertised_port>/lan-signal`.
   - `PeerConnectionBuilder` initializes with empty `iceServers` (pure host candidates) and `.with_udp_addrs(vec!["0.0.0.0:0"])` so `webrtc` 0.21 binds all active LAN interfaces.
3. **Cryptographic Authentication & Promotion:**
   - Immediately upon `control` DataChannel `OnOpen`, both peers exchange signed `hello` frames (`hello.rs`).
   - If the peer's Ed25519 public key exists in the local Trusted Device Store, the connection auto-promotes to `Trusted` (`LAN Direct`), enabling automatic background desktop clipboard sync and auto-accept file drops. Unpaired LAN peers require a one-time TOFU confirmation click before any payload is accepted.

---

### 2B. Webpage ↔ Native or Cross-Network (Cloudflare Edge Signaling + ICE Waterfall)

Used whenever at least one peer is a zero-install browser tab (`apps/web`), devices are on separate networks (e.g., 5G cellular + home Wi-Fi), or corporate/campus Wi-Fi enforces AP isolation / VPN split-tunneling.

```text
[Peer A: Web or Native]          [Cloudflare Edge]              [Peer B: Web or Native]
        |                                |                                |
        |-- 1. POST /api/turn-credentials ->| (Worker mints 1h TURN/STUN) |
        |<-- 2. { iceServers, relayCapMb } -|                             |
        |                                |                                |
        |-- 3. WSS /ws?room=KLP742 ----->| [RoomBroker SQLite DO]         |
        |      (acceptWebSocket + Hibernation) <---- 4. WSS /ws?room=KLP742 -|
        |                                |                                |
        |-- 5. join_room / sdp_offer / ice_candidate ->|--- Relays JSON ->|
        |<-- 6. peer_joined / sdp_answer / ice_candidate --|--------------|
        |                                                                 |
        |== 7. ICE Connectivity Waterfall (DTLS 1.2/1.3 E2EE) ===========|
        |      Priority 1: Host Candidate       -> [LAN Direct]           |
        |      Priority 2: STUN srflx/prflx     -> [P2P Direct]           |
        |      Priority 3: Cloudflare TURN 443  -> [Encrypted Relay]      |
```

1. **Short-Lived ICE Credential Fetch (`apps/signaling/src/turn.ts`):**
   - Before opening `RTCPeerConnection`, each client calls `POST /api/turn-credentials` with its room session token.
   - The Worker calls `POST https://rtc.live.cloudflare.com/v1/turn/keys/{CF_TURN_TOKEN_ID}/credentials/generate-ice-servers` with `{"ttl": 3600, "customIdentifier": "room-<ROOM>"}` and returns `stun:stun.cloudflare.com:3478` plus ephemeral `turn/turns` servers.
   - If the client has exhausted its local 1 GB/day relay cap or enabled *"Direct/LAN Only for Large Files"*, the client strips `turn:`/`turns:` entries from `iceServers` before constructing `RTCPeerConnection`.
2. **Hibernating Durable Object Signaling (`apps/signaling/src/room-broker.ts`):**
   - `GET /ws?room=<CODE>&peerId=<ID>` routes via `env.ROOM_BROKER.getByName(room)` to a SQLite-backed Durable Object (`new_sqlite_classes = ["RoomBroker"]` on the Workers Free plan).
   - `RoomBroker` accepts sockets via `this.ctx.acceptWebSocket(server, [peerId])`, persists lightweight peer metadata with `server.serializeAttachment(...)`, and responds to `"ping"` frames with `"pong"` via `setWebSocketAutoResponse` without waking the isolate.
   - Once WebRTC `control` and `data` channels reach `open`, peers either keep the hibernated WS idle (0 GB-s compute cost) for multi-peer rooms or close it cleanly in 1:1 sessions.
3. **ICE Candidate Waterfall & Live Classification:**
   - **Stage 1 (`LAN Direct`):** Even when paired via QR/Cloudflare Worker, ICE tests RFC1918 host candidates first. On home/non-isolated Wi-Fi, WebRTC upgrades to direct local LAN transfer at full Wi-Fi speed.
   - **Stage 2 (`P2P Direct`):** Across NATs (5G ↔ Wi-Fi), `stun:stun.cloudflare.com:3478` punches a direct UDP hole (`srflx`/`prflx`).
   - **Stage 3 (`Encrypted Relay`):** Behind Symmetric NAT, carrier CGNAT, or strict port-443-only corporate firewalls, ICE falls back to `turns:turn.cloudflare.com:443?transport=tcp`. All data remains end-to-end encrypted by WebRTC DTLS; Cloudflare TURN forwards opaque ciphertext only.

---

## 3. Device Identity, Pairing & Trust Model

### Cryptographic Identity (Zero Accounts)
- **Key Generation:** Each client generates an **Ed25519** signing keypair on first launch:
  - **Native (`klipdrop-core`):** Generated via `ed25519-dalek` and stored in OS-protected app data (`identity.key` with `0600` permissions / OS keystore).
  - **Web (`apps/web`):** Generated via WebCrypto Ed25519 (with IndexedDB persistence) per browser profile; ephemeral session keys are used when running in Guest Drop Mode.
- **Device Fingerprint (`deviceId`):** Base32-encoded first 128 bits of `SHA-256(ed25519_public_key)` (e.g., `KD-9F2A-7C14-B80E`).

### Trust-On-First-Use (TOFU) Pairing Flows
1. **QR Code Pairing (Out-of-Band Authenticated):**
   - Host displays QR encoding: `https://<VITE_APP_URL>/?room=KLP742&fp=<base64url_ed25519_pubkey>`.
   - Joiner scans QR, joins room `KLP742`, and verifies that the host's `hello.publicKey` hashes to `fp` AND that `hello.sig` validly signs `(local_dtls_fingerprint || remote_dtls_fingerprint || nonce)`.
   - Because `fp` came via optical QR scan, signaling MitM substitution is mathematically impossible.
2. **Manual 6-Character Pairing Code (`KLP-742`):**
   - When entered manually without a QR scan, both peers compute a 6-digit **Short Authentication String (SAS)**:
     `SAS = uint32_be(SHA-256(sort(pubkey_A, pubkey_B) || sort(dtls_fp_A, dtls_fp_B))[0..4]) % 1_000_000`
   - Both screens display the matching 6-digit verification number during initial pairing approval. Confirming pins both public keys into the local **Trusted Device Store**.

### Trusted Auto-Accept & Privacy Boundaries
- **Trusted Devices (`trusted_devices.json` / IndexedDB):**
  - Subsequent sessions authenticate silently via Ed25519 challenge-response in `hello`.
  - **Auto-Accept Files:** Incoming files from trusted devices stream directly into the user's configured directory (`~/Downloads/KlipDrop` default) without confirmation popups.
  - **Auto-Sync Clipboard (Desktop ↔ Desktop & Desktop → Android):** Automatically updates OS clipboard while honoring:
    1. **Echo Suppression:** Computes `SHA-256` of every incoming clip; native clipboard watchers ignore local changes matching the last received hash within a 2,000 ms window.
    2. **Pause Switch & Password-Manager Guard:** Respects the UI *"Pause Clipboard Sync"* toggle, `tauri-plugin-clipboard-manager` `write_secret` (omits sensitive clips from OS clipboard history), and Android `ClipDescription.EXTRA_IS_SENSITIVE`.
- **Guest Drop Mode (`guest_drop_mode`):**
  - Host generates a temporary link `?room=KLP742&guest=1`.
  - Guest peers receive `guest_drop_mode { enabled: true, clipboardVisible: false }`. The host never broadcasts `clipboard_item` messages to guest peers, guest keys are never persisted to the Trusted Device Store, and incoming guest files land in a quarantined `~/Downloads/KlipDrop/Guest-<YYYY-MM-DD>/` subfolder after explicit host approval.

---

## 4. Relay Guardrail Design ($0 Infrastructure Protection)

Cloudflare Realtime TURN includes **1,000 GB/month** free outbound relay traffic ($0.05/GB thereafter), while `LAN Direct` and `P2P Direct` cost **$0** regardless of volume.

### Client-Side 1 GB/Day (`RELAY_DAILY_LIMIT_MB = 1024`) Soft Cap
1. **Accurate Byte Metering:**
   - Every 1,000 ms during active transfers, the transport engine inspects WebRTC ICE stats (`selectedCandidatePair`).
   - Whenever `localCandidate.candidateType === "relay"` or `remoteCandidate.candidateType === "relay"`, delta bytes sent/received on the `data` channel are added to `relay_bytes_<YYYY-MM-DD_UTC>` (persisted in `localStorage` on Web and `state.json` in `klipdrop-core`).
2. **Tiered UX Enforcement:**
   - **0 – 819 MB (<80%):** Normal `Encrypted Relay` badge (`--status-relay`) displaying remaining daily MB (e.g., `Encrypted Relay · 840 MB left today`).
   - **820 – 1,023 MB (80–99%):** Subtle amber notice suggesting connecting both devices to the same Wi-Fi for unlimited `LAN Direct` speed.
   - **>= 1,024 MB (100% Cap Reached):**
     - New file offers over `Encrypted Relay` are blocked with an actionable prompt (*"1 GB daily relay cap reached. Connect to the same Wi-Fi for unlimited LAN transfer, or retry tomorrow."*).
     - Small `clipboard_item` text/URL/OTP messages (`< 32 KB`) remain permitted so critical link/OTP handoffs never fail.
     - Users can also enable **"Direct/LAN Only for Large Files (>25 MB)"** in settings to strip TURN candidates automatically for oversized transfers.
3. **Edge Worker Anti-Abuse (`apps/signaling`):**
   - `POST /api/turn-credentials` enforces strict `Origin` CORS validation, per-IP sliding-window rate limits (max 15 credential requests / 10 minutes), and issues `ttl: 3600` (1-hour expiry) tokens tagged with `customIdentifier` so abusive rooms can be audited in Cloudflare GraphQL analytics.

---

## 5. `crates/klipdrop-core` Cross-Platform Architecture (Desktop → Android → iOS)

`crates/klipdrop-core` is a pure async Rust library (`tokio` + `webrtc` 0.21 + `mdns-sd` + `ed25519-dalek` + `sha2`) with **zero Tauri or OS-GUI crate dependencies**.

```text
+-------------------------------------------------------------------+
|               Shared Presentation UI (packages/ui + apps/web)      |
+---------------------------------+---------------------------------+
                                  | TransportAdapter (TS Interface)
        +-------------------------+-------------------------+
        | (Browser Build)                                   | (Tauri v2 Native Build)
        v                                                   v
+-----------------------+                   +-------------------------------+
| WebRtcTransport (TS)  |                   | TauriInvokeTransport (TS/IPC) |
| Browser RTCPeerConn   |                   +---------------+---------------+
+-----------------------+                                   | #[tauri::command] & Events
                                                            v
                                            +-------------------------------+
                                            |   Tauri v2 Shell (src-tauri)  |
                                            |  - Desktop (Win/Mac/Linux)    |
                                            |  - Android (M2 Kotlin Plugin) |
                                            |  - iOS     (M3 Swift Plugin)  |
                                            +---------------+---------------+
                                                            | Tokio Channels
                                                            v
                                            +-------------------------------+
                                            |     crates/klipdrop-core      |
                                            |  - KdpEngine (Command/Event)  |
                                            |  - peer.rs (webrtc 0.21)      |
                                            |  - discovery.rs (mdns-sd)     |
                                            |  - transfer.rs (tokio::fs)    |
                                            |  - identity.rs (Ed25519/TOFU) |
                                            +---------------+---------------+
                                                            | Platform Traits
                                  +-------------------------+-------------------------+
                                  v                         v                         v
                         [ClipboardBackend]        [StorageBackend]         [NotificationBackend]
```

### Core Interface (`crates/klipdrop-core/src/lib.rs`)
- **Command Channel (`mpsc::Sender<CoreCommand>`):** `CreateRoom`, `JoinRoom`, `SendClipboard`, `OfferFiles`, `RespondFileOffer`, `CancelTransfer`, `SetClipboardPaused`, `SetRelayPolicy`, `SetDeviceTrusted`, `UnpairDevice`.
- **Event Broadcast (`broadcast::Receiver<CoreEvent>`):** `RoomReady`, `PeerDiscoveredLan`, `PeerConnected { path_type }`, `PeerDisconnected`, `ClipboardReceived`, `FileOfferReceived`, `TransferProgress`, `TransferFinished`, `RelayQuotaUpdated`, `Error`.
- **Platform Dependency Injection Traits:**
  - `ClipboardBackend`: `read_text()`, `write_text()`, `write_secret()`, `read_image_png()`, `write_image_png()`.
  - `StorageBackend`: `default_download_dir()`, `sanitize_and_resolve(rel_path)`, `file_sha256(path)`.
  - `NotificationBackend`: `notify_transfer_done(filename, path)`, `notify_otp(code, app_name)`.

### Milestone Expansion Path
- **Milestone 1 — Tauri v2 Desktop (`apps/desktop/src-tauri`):**
  - Wires `TrayIconBuilder` (left-click show/focus, menu: Open, Pause Clipboard Sync, Copy Pairing Code, Quit) so closing the window hides to tray while `KdpEngine` continues transfers and clipboard sync.
  - Implements `ClipboardBackend` via `tauri-plugin-clipboard-manager` (`2.5+`) and a 350 ms background poll task with SHA-256 echo suppression.
- **Milestone 2 — Tauri v2 Mobile: Native Android (`pnpm tauri android init`):**
  - Cross-compiles `klipdrop-core` cleanly for `aarch64-linux-android` using `rustls-tls` (zero OpenSSL C-build dependencies).
  - Thin Kotlin plugin (`AndroidBridgePlugin.kt`) provides:
    1. **Foreground Service (`FOREGROUND_SERVICE_DATA_SYNC`):** Keeps `KdpEngine` alive with screen locked during large video transfers and auto-applies incoming Desktop → Android clips.
    2. **Zero-Setup Push:** Android Share Sheet (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`), Quick Settings Tile, and text-selection context action.
    3. **Optional OTP Mirror:** `NotificationListenerService` forwarding 4–8 digit SMS/auth codes via `CoreCommand::SendClipboard { kind: "otp" }`.
    4. **3-Tier Android → Desktop Clipboard Sync:** Standard 1-Tap (default), **Shizuku AIDL `UserService`** 0-tap listener (honoring `ClipDescription.EXTRA_IS_SENSITIVE`), and GitHub/F-Droid APK `ADB READ_LOGS` fallback.
- **Milestone 3 — Tauri v2 Mobile: Native iOS / iPadOS (`pnpm tauri ios init`):**
  - Built in GitHub Actions `macos-latest` runner (`aarch64-apple-ios`) with zero protocol changes.
  - Thin Swift plugin (`IosBridgePlugin.swift`) connects an **iOS Share Extension / Action Extension** via a shared **App Group** (`group.com.klipdrop.shared`) into `KdpEngine`, uses `UIApplication.beginBackgroundTask` for reliable transfer completion, exposes saved files directly in the iOS **Files** app, and adds a Lock-Screen Widget ("Send Clipboard") alongside the Safari PWA fallback.