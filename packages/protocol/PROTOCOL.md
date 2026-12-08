# KlipDrop — Wire & DataChannel Protocol Specification (`PROTOCOL.md`)

**Protocol Version:** `1` (`v = 1`)  
**Applicability:** Byte-for-byte mandatory contract across `apps/signaling` (TypeScript), `apps/web` (TypeScript), and `crates/klipdrop-core` (Rust).

---

## 1. Signaling WebSocket Control Messages

### Transport & Framing Rules
- **Endpoint:** `wss://<SIGNALING_URL>/ws?room=<ROOM_CODE>&peerId=<PEER_ID>` (or `ws://<LAN_IP>:<PORT>/lan-signal` in offline Native ↔ Native mode).
- **Room Code Format:** 6 uppercase alphanumeric characters excluding ambiguous glyphs (`0/O`, `1/I`) using alphabet `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`, e.g., `KLP742` (hyphen stripped on wire).
- **Max Frame Size:** `32,768` bytes (`32 KiB`). Frames exceeding `32 KiB` are dropped and close the socket with code `1009` (Message Too Big).
- **Heartbeat:** Client sends raw string `"ping"` every `25,000 ms`; Durable Object responds `"pong"` via `setWebSocketAutoResponse` without waking the hibernated isolate.
- **Offerer Glare Tie-Breaker:** When two peers meet in a room, the peer with `self.peerId < remote.peerId` (lexicographical ASCII comparison) acts as the **Offerer** and creates both WebRTC DataChannels.

### Standard JSON Envelope
Every signaling JSON frame uses this top-level envelope:

```json
{
  "v": 1,
  "type": "<message_type>",
  "room": "KLP742",
  "from": "KD-9F2A-7C14-B80E",
  "to": "KD-3B81-4E09-A12C",
  "ts": 1796736000000,
  "payload": {}
}
```
*(Note: `to` is `null` for room-scoped messages sent to the broker such as `join_room`.)*

### 1.1 `join_room` (Client → Signaling Broker)
Sent immediately after WebSocket `open` to register peer metadata in the room.

```json
{
  "v": 1,
  "type": "join_room",
  "room": "KLP742",
  "from": "KD-9F2A-7C14-B80E",
  "to": null,
  "ts": 1796736000000,
  "payload": {
    "peerId": "KD-9F2A-7C14-B80E",
    "deviceName": "Mint-Laptop",
    "os": "linux",
    "publicKey": "MCowBQYDK2VwAyEA9x7kL2mP4vQ8rT1wZ6nB3cF5hJ0dS8aG2yU4iO6pE1M",
    "guestMode": false
  }
}
```
- `os`: One of `"windows" | "macos" | "linux" | "android" | "ios" | "web"`.
- `publicKey`: Base64url-encoded 32-byte Ed25519 public key.

### 1.2 `peer_joined` (Signaling Broker → Room Peers)
Broadcast by `RoomBroker` to all connected sockets in the room whenever a peer completes `join_room`. Includes the full active room roster (max 8 peers) so late joiners see existing peers immediately.

```json
{
  "v": 1,
  "type": "peer_joined",
  "room": "KLP742",
  "from": "broker",
  "to": null,
  "ts": 1796736000050,
  "payload": {
    "peer": {
      "peerId": "KD-3B81-4E09-A12C",
      "deviceName": "Pixel 9 Pro",
      "os": "android",
      "publicKey": "MCowBQYDK2VwAyEA2bN9mK4xR7vL1pQ8wZ3cT6yH0jF5dG2sA9uI4oE7nM",
      "guestMode": false
    },
    "roster": [
      {
        "peerId": "KD-9F2A-7C14-B80E",
        "deviceName": "Mint-Laptop",
        "os": "linux",
        "publicKey": "MCowBQYDK2VwAyEA9x7kL2mP4vQ8rT1wZ6nB3cF5hJ0dS8aG2yU4iO6pE1M",
        "guestMode": false
      },
      {
        "peerId": "KD-3B81-4E09-A12C",
        "deviceName": "Pixel 9 Pro",
        "os": "android",
        "publicKey": "MCowBQYDK2VwAyEA2bN9mK4xR7vL1pQ8wZ3cT6yH0jF5dG2sA9uI4oE7nM",
        "guestMode": false
      }
    ]
  }
}
```

### 1.3 `sdp_offer` (Offerer → Answerer via Broker)

```json
{
  "v": 1,
  "type": "sdp_offer",
  "room": "KLP742",
  "from": "KD-3B81-4E09-A12C",
  "to": "KD-9F2A-7C14-B80E",
  "ts": 1796736000120,
  "payload": {
    "type": "offer",
    "sdp": "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n..."
  }
}
```

### 1.4 `sdp_answer` (Answerer → Offerer via Broker)

```json
{
  "v": 1,
  "type": "sdp_answer",
  "room": "KLP742",
  "from": "KD-9F2A-7C14-B80E",
  "to": "KD-3B81-4E09-A12C",
  "ts": 1796736000190,
  "payload": {
    "type": "answer",
    "sdp": "v=0\r\no=- 8129401293847123491 2 IN IP4 127.0.0.1\r\n..."
  }
}
```

### 1.5 `ice_candidate` (Peer → Peer Trickle ICE via Broker)

```json
{
  "v": 1,
  "type": "ice_candidate",
  "room": "KLP742",
  "from": "KD-9F2A-7C14-B80E",
  "to": "KD-3B81-4E09-A12C",
  "ts": 1796736000230,
  "payload": {
    "candidate": "candidate:842163049 1 udp 1677729535 192.168.1.42 54321 typ host generation 0",
    "sdpMid": "0",
    "sdpMLineIndex": 0,
    "usernameFragment": "a1b2"
  }
}
```

### 1.6 `turn_request` & `turn_credentials` (In-Band Authenticated WS TURN Issuance)
`POST /api/turn-credentials` returns public STUN-only fallback (`stun:stun.cloudflare.com:3478`, `"fallback": "stun-only"`) for unauthenticated bootstrap. Ephemeral Cloudflare TURN credentials (`ttl: 600`) are issued exclusively in-band over the RoomBroker WebSocket after `join_room` completes and at least 2 distinct joined peers are present in the room (max 6 credentials/hour per peer).

**Request (`turn_request`, Client → Signaling Broker):**
```json
{
  "v": 1,
  "type": "turn_request",
  "room": "KLP742",
  "from": "KD-9F2A-7C14-B80E",
  "to": null,
  "ts": 1796736000010,
  "payload": {}
}
```

**Response (`turn_credentials`, Signaling Broker → Client):**
```json
{
  "v": 1,
  "type": "turn_credentials",
  "room": "KLP742",
  "from": "broker",
  "to": "KD-9F2A-7C14-B80E",
  "ts": 1796736000045,
  "payload": {
    "ttl": 600,
    "relayCapMb": 1024,
    "iceServers": [
      {
        "urls": [
          "stun:stun.cloudflare.com:3478",
          "stun:stun.cloudflare.com:53"
        ]
      },
      {
        "urls": [
          "turn:turn.cloudflare.com:3478?transport=udp",
          "turn:turn.cloudflare.com:53?transport=udp",
          "turn:turn.cloudflare.com:3478?transport=tcp",
          "turn:turn.cloudflare.com:80?transport=tcp",
          "turns:turn.cloudflare.com:5349?transport=tcp",
          "turns:turn.cloudflare.com:443?transport=tcp"
        ],
        "username": "<ephemeral-username>",
        "credential": "<ephemeral-password>"
      }
    ]
  }
}
```

---

### 1.7 `welcome` (Signaling Broker → Client on WebSocket Upgrade)
Sent by `RoomBroker` immediately upon WebSocket accept to deliver a single-peer `resumeToken` used to authenticate reconnects for the same `peerId` (clients pass `&resumeToken=<token>` on reconnect; mismatches return HTTP `409 Conflict`).

```json
{
  "v": 1,
  "type": "welcome",
  "room": "KLP742",
  "from": "broker",
  "to": "KD-9F2A-7C14-B80E",
  "ts": 1796736000005,
  "payload": {
    "peerId": "KD-9F2A-7C14-B80E",
    "resumeToken": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

---

## 2. WebRTC DataChannel Dual-Channel Schema

The Offerer creates two ordered, reliable SCTP DataChannels prior to `createOffer()`:
1. **`control` (`ordered: true`):** UTF-8 JSON control messages (`<= 65,536` bytes per frame).
2. **`data` (`ordered: true`):** Raw binary frames (`16-byte` header + `<= 65,536-byte` payload).

---

### 2.1 `control` Channel JSON Messages

#### `hello` (Mutual Cryptographic Handshake — Must Be First Frame on `control`)
```json
{
  "type": "hello",
  "v": 1,
  "deviceId": "KD-9F2A-7C14-B80E",
  "deviceName": "Mint-Laptop",
  "os": "linux",
  "publicKey": "MCowBQYDK2VwAyEA9x7kL2mP4vQ8rT1wZ6nB3cF5hJ0dS8aG2yU4iO6pE1M",
  "nonce": "r9K2mP7vQ1xL4nB8c",
  "sig": "<base64url_ed25519_sig_over_utf8('klipdrop-v1:' + local_dtls_fp + ':' + remote_dtls_fp + ':' + nonce)>",
  "trusted": true
}
```
- Peers MUST reject any `clipboard_item` or `file_offer` received before `hello` signature verification succeeds.

#### `clipboard_item` (Live Scratchpad & Universal Clipboard Sync)
```json
{
  "type": "clipboard_item",
  "itemId": "550e8400-e29b-41d4-a716-446655440000",
  "kind": "text",
  "mime": "text/plain",
  "text": "482910",
  "imageTransferId": null,
  "byteLength": 6,
  "sha256": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
  "sensitive": false,
  "createdAt": 1796736010000
}
```
- `kind`: `"text" | "url" | "otp" | "image"`.
- For `kind: "image"` (e.g., PNG screenshot), `text` is `null`, `imageTransferId` is a non-zero `u32`, and the PNG bytes stream immediately over the `data` channel with `FLAG_INLINE_IMAGE` (`0x02`) set.
- `sensitive: true`: Instructs receiving native desktop clients to call `write_secret()` so OS clipboard history managers omit the item.

#### `file_offer` (Sender → Receiver Transfer Metadata & Hash Pre-Check)
```json
{
  "type": "file_offer",
  "transferId": 1001,
  "batchId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "relPath": "Trip-Photos/IMG_0421.jpg",
  "size": 4829104,
  "mime": "image/jpeg",
  "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "mtimeMs": 1796735900000
}
```
- `transferId`: Session-unique unsigned 32-bit integer (`1..=4294967295`).
- `relPath`: Forward-slash-delimited relative path (`/`). Receivers MUST sanitize every path segment against `..`, `.`, drive letters (`C:`), and NUL bytes before resolving on disk.

#### `file_accept` (Receiver → Sender Disposition & Resume Offset)
```json
{
  "type": "file_accept",
  "transferId": 1001,
  "action": "accept",
  "resolvedName": "Trip-Photos/IMG_0421.jpg",
  "resumeOffset": 0
}
```
- `action`:
  - `"accept"`: Stream file bytes starting at `resumeOffset`.
  - `"skip"`: File already exists with matching SHA-256 (or user chose Skip); sender sends zero `data` chunks.
  - `"rename"`: File exists with different hash; receiver created unique target name in `resolvedName` (e.g., `"Trip-Photos/IMG_0421 (1).jpg"`) and streams from `resumeOffset: 0`.
  - `"overwrite"`: Receiver truncates existing target file and streams from `resumeOffset: 0`.
- `resumeOffset`: Byte offset into the source file. MUST be an exact multiple of `65,536` (`resumeOffset % 65536 === 0`).

#### `file_ack` (Receiver → Sender Completion / Verification Receipt)
```json
{
  "type": "file_ack",
  "transferId": 1001,
  "status": "verified_sha256",
  "bytesReceived": 4829104,
  "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "error": null
}
```
- `status`: `"verified_sha256" | "skipped" | "aborted" | "hash_mismatch" | "error"`.

#### `guest_drop_mode` (Host → Guest Peer Session Restrictions)
```json
{
  "type": "guest_drop_mode",
  "enabled": true,
  "maxFiles": 50,
  "maxTotalBytes": 536870912,
  "clipboardVisible": false
}
```
- Sent immediately after `hello` when the room was opened with `?guest=1`. Enforces one-way drop-only permissions (`clipboardVisible: false`).

---

### 2.2 `data` Channel Binary Chunk Framing

Every binary message sent over the `data` channel consists of a **16-byte Big-Endian Header** followed by `payload_len` bytes of raw payload (`0 <= payload_len <= 65,536`).

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                        transfer_id_u32                        |  Bytes 0..4
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                        chunk_index_u32                        |  Bytes 4..8
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                        payload_len_u32                        |  Bytes 8..12
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                           flags_u32                           |  Bytes 12..16
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
|                  payload bytes (0 .. 65,536)                  |  Bytes 16..(16 + payload_len)
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| Field | Offset | Type | Description |
| :--- | :--- | :--- | :--- |
| `transfer_id_u32` | `0..4` | `u32` BE | Matches `file_offer.transferId` or `clipboard_item.imageTransferId`. |
| `chunk_index_u32` | `4..8` | `u32` BE | Zero-based chunk sequence number (`byte_offset = chunk_index_u32 * 65536`). |
| `payload_len_u32` | `8..12` | `u32` BE | Exact byte length of payload following the 16-byte header (`0..=65536`). |
| `flags_u32` | `12..16` | `u32` BE | Bitmask: `0x01` = `FLAG_EOF`, `0x02` = `FLAG_INLINE_IMAGE`, `0x04` = `FLAG_ABORT`. |
| `payload` | `16..` | `[u8]` | Raw file slice (`max 65,536 bytes` = `64 KiB`; total max frame = `65,552 bytes`). |

### 2.3 Backpressure & Buffer Threshold Rules (Safari / Firefox / Chrome / Rust)

1. **Fixed 64 KiB Chunk Ceiling (`CHUNK_SIZE = 65_536`):**
   - Keeping every binary frame at `<= 65,552` bytes avoids cross-browser SCTP `maxMessageSize` fragmentation bugs in Safari, Firefox, Chromium, and Rust `webrtc` `0.21`.
2. **Dual-Watermark Flow Control:**
   - **`HIGH_WATER_MARK = 1,048,576` bytes (`1 MiB`)**
   - **`LOW_WATER_MARK = 262,144` bytes (`256 KiB`)**
3. **Browser (`apps/web`) Sender Loop:**
   - Initialize `dataChannel.binaryType = "arraybuffer"` and `dataChannel.bufferedAmountLowThreshold = 262_144`.
   - Before reading the next `64 KiB` slice from `File.slice()` / OPFS:
     - If `dataChannel.bufferedAmount >= 1_048_576`, pause and `await` a Promise resolved by either `dataChannel.onbufferedamountlow` OR a `50 ms` safety poll timer (guards against Safari stalls where `bufferedamountlow` does not fire after rapid bursts).
4. **Rust (`crates/klipdrop-core`, `webrtc` `0.21`) Sender Loop:**
   - Read `64 KiB` chunks asynchronously via `tokio::io::AsyncReadExt::read_exact` / `read`.
   - Before `dc.send(&Bytes)`, check `dc.buffered_amount().await`. While `buffered_amount >= 1_048_576`, yield with `tokio::time::sleep(Duration::from_millis(5)).await` until `buffered_amount <= 262_144`.
   - Caps peak RAM per active transfer to `~1.25 MiB` even for multi-gigabyte video streams.

---

## 3. SHA-256 Fast Duplicate-Check & Resume Handshake

Eliminates redundant re-transfers when syncing updated folders or re-sending photo batches, and enables seamless mid-file recovery across Wi-Fi drops.

```text
Sender                                                    Receiver
  |                                                          |
  |-- 1. Stream file in 64 KiB blocks -> compute SHA-256     |
  |-- 2. control: file_offer { transferId, relPath,          |
  |                size, sha256, mtimeMs } ----------------->|
  |                                                          |-- 3. Sanitize relPath & check disk:
  |                                                          |      (a) Target exists + SHA-256 matches?
  |                                                          |      (b) Partial .klipdrop.part exists?
  |                                                          |      (c) Name collision + hash differs?
  |                                                          |
  |<-- 4a. [Match] control: file_accept { action: "skip",    |
  |                         resumeOffset: size } ------------|
  |<-- 4b. [Match] control: file_ack { status: "skipped",    |
  |                         bytesReceived: 0, sha256 } ------|  (0 data bytes sent!)
  |                                                          |
  |   --- OR if new / resume / rename / overwrite ---        |
  |                                                          |
  |<-- 4c. control: file_accept { action: "accept"|"rename"| |
  |                 "overwrite", resolvedName, resumeOffset }|
  |                                                          |
  |-- 5. Seek to resumeOffset (chunk_index = offset / 65536) |
  |-- 6. data: [16B header | 64 KiB payload] * N ----------->|  (Writes to <name>.klipdrop.part)
  |-- 7. data: [16B header (FLAG_EOF) | final slice] ------->|  (Verifies full file SHA-256,
  |                                                          |   atomic rename -> <resolvedName>)
  |<-- 8. control: file_ack { status: "verified_sha256",     |
  |                           bytesReceived, sha256 } -------|
```

### Receiver Resolution Rules
1. **Path Traversal Guard:** Reject `file_offer` immediately (`file_ack { status: "error", error: "invalid_path" }`) if `relPath` is empty, starts with `/`, contains `\`, contains any `..` segment, or contains Windows drive/device prefixes.
2. **Exact Duplicate Skip (`action: "skip"`):**
   - If `resolvedPath` already exists on disk with `file.size === offer.size`, the receiver hashes the local file in `64 KiB` streaming chunks.
   - If `local_sha256 === offer.sha256`, the receiver immediately emits `file_accept { action: "skip", resumeOffset: offer.size }` and `file_ack { status: "skipped", bytesReceived: 0, sha256: offer.sha256 }`. Zero binary chunks cross the network.
3. **Chunk-Aligned Resume (`resumeOffset > 0`):**
   - Incomplete transfers write to `<resolvedName>.klipdrop.part` alongside a small sidecar `<resolvedName>.klipdrop.meta` storing `{ offer_sha256, total_size }`.
   - If a matching `.klipdrop.part` exists for the same `offer.sha256` and `offer.size`, the receiver truncates it down to the nearest `64 KiB` boundary (`resumeOffset = Math.floor(partBytes / 65536) * 65536`) and requests `file_accept { action: "accept", resumeOffset }`.
4. **Collision Policy (`skip` | `rename` | `overwrite`):**
   - When `resolvedPath` exists with a **different** SHA-256, the receiver applies the peer/session duplicate policy:
     - `skip`: Emits `file_accept { action: "skip" }` + `file_ack { status: "skipped" }`.
     - `rename` (default safe policy): Finds first available `"<stem> (1).<ext>"`, `"<stem> (2).<ext>"`, and sends `file_accept { action: "rename", resolvedName, resumeOffset: 0 }`.
     - `overwrite`: Writes to `<resolvedName>.klipdrop.part` and atomically replaces `<resolvedName>` only after `FLAG_EOF` and `computed_sha256 === offer.sha256` succeed.

---

## 4. Short Authentication String (SAS) Verification

When pairing manually via a 6-character room code (`KLP-742`) without optical QR key pinning, both peers derive a symmetric 6-digit Short Authentication String (SAS) from their wire `publicKey` strings (Base64url) and uppercased colon-hex DTLS fingerprints:

1. Sort `(pubkey_a, pubkey_b)` by UTF-8 byte order (`pk_lo <= pk_hi`).
2. Sort `(fp_a, fp_b)` by UTF-8 byte order (`fp_lo <= fp_hi`).
3. Concatenate with `|` (which cannot appear in Base64url or colon-hex fingerprints):
   `input = "{pk_lo}|{pk_hi}|{fp_lo}|{fp_hi}"`
4. Compute `digest = SHA-256(utf8(input))`.
5. Take the big-endian `u32` of `digest[0..4]`, modulo `1_000_000`, zero-padded to 6 digits (`"{:06}"`).

### Canonical Test Vector
- Inputs: `pubkey_a = "pubkey-bob"`, `pubkey_b = "pubkey-alice"`, `fp_a = "BB:BB:BB"`, `fp_b = "AA:AA:AA"`
- Sorted input string: `"pubkey-alice|pubkey-bob|AA:AA:AA|BB:BB:BB"`
- Expected 6-digit SAS: `"316966"` (invariant under swapping `(pubkey_a, pubkey_b)` or `(fp_a, fp_b)`)
