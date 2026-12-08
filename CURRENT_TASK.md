# CURRENT_TASK.md — Phase 6A Security Hardening & Final UI Polish

> **Objective:** Fix every P0 and P1 item below before deploying the signaling Worker to Cloudflare and tagging `v0.1.0`. The P0s cover TURN quota abuse, path traversal on received files, unsafe opener commands, password-manager leaks and guest privilege escalation. The P1s cover over-broad Tauri permissions, clipboard echo loops, peer hijacking, disk/memory exhaustion, missing download marks and the UI polish from the final desktop and mobile screenshots.
>
> **Rules:**
> - Follow `AGENTS.md` and `DESIGN_SYSTEM.md`.
> - Do NOT break `?demo=1` or Native ↔ Web protocol parity (`packages/protocol/PROTOCOL.md`). Every new wire message (`turn_request`, `turn_credentials`, `welcome`) must be added to `PROTOCOL.md` and implemented in both `apps/web` and `crates/klipdrop-core`.
> - No blocking I/O inside `#[tauri::command]`. Wrap OS clipboard calls in `tokio::task::spawn_blocking`.
> - **Inspect before editing.** These files were not part of the audit, so read them first and adapt the fixes to what's actually there: `crates/klipdrop-core/src/protocol.rs` (`sanitize_rel_path`), `apps/desktop/src-tauri/src/clipboard_codec.rs` (`EchoGuard`, `classify_clipboard_text`, `decode_png_to_rgba`), the core engine dispatch (where `PendingOffer.is_guest` is set and where incoming `clipboard_item` messages are handled), the Tauri command handlers (`open_external_url`, `open_file_in_folder`, `pick_save_folder`), `tauri.conf.json`, `build.rs`, and the UI components in `packages/ui` / `apps/web`.

**Execution order:** P0-1 → P0-2 → P0-4 → P0-5 → P0-3 → P1-3 → P1-4 → P1-1 → P1-2 → P1-5 → P1-6 → P2.

---

## P0 — Release Blockers

### P0-1: Stop Unauthenticated TURN Quota Drain

**Why:**
- Right now anyone can POST to `/api/turn-credentials`: `room` is optional, and requests without an `Origin` header (curl, scripts) skip the CORS check.
- The 15/10-min limiter is in-memory per Worker isolate (so it's not global) and keys on the full IP (so IPv6 /64 rotation gets around it).
- A TTL limits how long a credential works, not how many bytes it moves. One relayed stream at ~100 Mbps moves ~45 GB/hour.
- The 1 GB/day relay cap only exists in the client.

**Key point:** an attacker can open 2 sockets in their own room, so the "≥2 peers" gate below adds friction but doesn't stop abuse. **The server-side budget breaker (step 5) is the real control.**

**Files:**
- `apps/signaling/src/turn.ts`
- `apps/signaling/src/index.ts`
- `apps/signaling/src/room-broker.ts`
- `apps/signaling/src/protocol.ts`
- `apps/signaling/src/types.ts`
- `apps/signaling/src/rate-limit.ts`
- `apps/signaling/src/cors.ts`
- `apps/signaling/src/turn-budget.ts` (new)
- `apps/signaling/wrangler.toml`
- `apps/web/src/services/rtc-manager.ts`
- `crates/klipdrop-core/src/peer.rs`
- `packages/protocol/PROTOCOL.md`

**Requirements:**
1. **Remove anonymous minting.** `POST /api/turn-credentials` must stop minting TURN. Keep the route so old clients still work, but have it return only `{ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }], fallback: "stun-only" }`.
2. **Issue credentials inside `RoomBroker`.** Add a client→broker `turn_request` frame and a broker→client `turn_credentials` frame. Only issue when:
   - the requesting socket has completed `join_room`, AND
   - at least **2 distinct joined peers** are in the room, AND
   - that peer has received **≤ 6 credentials in the last hour** (tracked in the socket attachment).

   Otherwise reply with `error { code: "turn_denied" | "turn_rate_limited" }`.
3. **Short TTL, per-peer identifier, revocation:**
   - `ttl: 600`.
   - `customIdentifier: "r-<ROOM>-p-<peerId>"`. Never use the shared `"klipdrop-session"`.
   - Store each issued `username` in DO SQLite (`turn_creds(username, peer_id, issued_at)`).
   - In `webSocketClose` / `webSocketError`, revoke all of that peer's usernames with `POST https://rtc.live.cloudflare.com/v1/turn/keys/{id}/credentials/{username}/revoke`, then delete the rows.
   - Check whether revoking also ends a live allocation (the docs only say the credential is revoked).
4. **Refresh without dropping transfers:**
   - Clients send a new `turn_request` at 80% of the TTL and apply the result with `pc.setConfiguration()` (web), or the equivalent in `peer.rs` (verify what webrtc 0.21 supports).
   - While the selected candidate pair is `relay`, the signaling WebSocket must stay open. Change the "close WS cleanly in 1:1 sessions" rule to apply only to LAN/P2P paths.
5. **Global budget breaker (required):**
   - **Manual kill switch:** if `env.TURN_DISABLED === "true"`, `RoomBroker` always answers STUN-only.
   - **Automatic breaker:** add a `TurnBudget` SQLite Durable Object and a Cron Trigger every 5 min. The cron queries Cloudflare GraphQL analytics for TURN egress grouped by `customIdentifier` (confirm the dataset and field names), then:
     - stops all issuance at **800 GB for the calendar month**;
     - revokes and blocks any identifier, room or IP key that goes over **2 GB in 24 h**. An honest client stops itself at 1 GB/day, so going over 2× that means a modified client.
   - Before minting, `RoomBroker` calls `TURN_BUDGET.getByName("global").allowIssue(ipKey)`.
   - Also set up a Cloudflare billing/usage notification as a last line of defense.
6. **Shared rate limiting:**
   - Replace the per-isolate limiters with a shared DO-based limiter (`turnRateLimiter`, `roomProbeLimiter`, `invalidRoomLimiter`).
   - Optionally put a Workers Rate Limiting binding (`[[ratelimits]]` in `wrangler.toml`; check the current syntax) in front for bursts. Its period only supports 10 s or 60 s, so it can't replace the 10-minute windows.
   - Key limits by `ipKey()`: IPv4 /32, IPv6 /64.
   - In production, trust only `CF-Connecting-IP` and drop the `X-Forwarded-For` fallback.
7. **Hygiene:**
   - `turn.ts`: remove `upstreamStatus` from the 502 body. Enforce the 4,096-byte cap on the bytes actually read, since chunked requests skip `Content-Length`.
   - `cors.ts`: only include `http://localhost:5173` when `env.ALLOW_DEV_ORIGINS === "true"`. Origin checks are not authentication, so don't describe them as anti-abuse.
   - `room-broker.ts`: delete the unused `room_meta` table and its `INSERT OR IGNORE`, since `serializeAttachment()` already keeps the metadata. `turn_creds` replaces it.

```ts
// rate-limit.ts
export function ipKey(ip: string): string {
  if (!ip.includes(":")) return `4:${ip}`;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `6:${full.slice(0, 4).map((x) => x.padStart(4, "0")).join(":")}`;
}
```

```toml
# wrangler.toml (additions)
[triggers]
crons = ["*/5 * * * *"]
# durable_objects binding TURN_BUDGET → class TurnBudget; migration new_sqlite_classes = ["TurnBudget"]
# secrets: CF_ACCOUNT_ID, CF_ANALYTICS_TOKEN (read-only Analytics); vars: TURN_DISABLED, ALLOW_DEV_ORIGINS
```

---

### P0-2: Path Traversal, Symlink Escape & Unsafe Auto-Accept on Received Files

**Why:** In `handle_file_offer`, `fs::create_dir_all(parent)` runs *before* the canonical-path check. So an offer like `../../.config/autostart/x.desktop` gets rejected, but only after it has already created directories outside the download root. Safety also depends entirely on `sanitize_rel_path`, which wasn't audited. The open and resume code follows symlinks. Progress and finish events show the raw remote `rel_path` to the user.

**Files:**
- `crates/klipdrop-core/src/protocol.rs`
- `crates/klipdrop-core/src/transfer.rs`
- `crates/klipdrop-core/tests/transfer_disk.rs`

**Requirements:**
1. **`sanitize_rel_path`: reject (return `None`) any offer path that:**
   - is empty, longer than 1,024 bytes total, or has a segment longer than 255 bytes, or is more than 16 segments deep;
   - starts with `/`, or contains `\`, `\0`, ASCII control characters (< 0x20, 0x7F), `:` (blocks `C:` drive prefixes and NTFS alternate data streams) or any of `*?"<>|`;
   - has a segment that is `.` or `..`, is empty (`a//b`), or ends with a space or dot;
   - has a segment that matches a Windows reserved name, case-insensitive, with or without an extension: `CON PRN AUX NUL COM1–COM9 LPT1–LPT9`;
   - contains bidi or zero-width characters (U+200B–U+200F, U+202A–U+202E, U+2066–U+2069, U+061C, U+FEFF), which can make `invoice‮fdp.exe` display as a PDF;
   - has a segment ending in `.klipdrop.part` or `.klipdrop.meta` (case-insensitive), which would collide with the transfer sidecar files;
   - has any `Path::components()` value other than `Component::Normal(_)`, checked as a backup after the string rules.

   Also normalize the path to Unicode NFC before checking.
2. **Fix the directory-creation order:**
   - Replace `create_dir_all(parent)` → `canonicalize` → `starts_with` with a walk that goes one segment at a time from the canonical download root.
   - For each segment, call `symlink_metadata`:
     - existing real directory → continue;
     - symlink or file → reject with `invalid_path`;
     - missing → `fs::create_dir` that single level.
   - Keep `canonical_parent.starts_with(&canonical_base)` as a final backup.
3. **Open files safely:**
   - Create the `.part` file with `remove_file` (ignore NotFound) followed by `OpenOptions::create_new(true)`.
   - On `#[cfg(unix)]`, also set `.mode(0o600).custom_flags(libc::O_NOFOLLOW)`.
   - In `try_prepare_resume`, reject the `.part` and `.meta` files unless `symlink_metadata` reports a regular file, and open them with `O_NOFOLLOW`.
   - Never set the execute bit on received files.
4. **Show only the cleaned path:** store `resolved_rel` in `ActiveIncomingFile`, and use it in every `TransferStarted`, `TransferProgress` and `TransferFinished` event and in notifications. Never put `state.offer.rel_path` in events.
5. **Dotfile and executable guard:** even from **Trusted** peers, never auto-accept an offer if any segment starts with `.` (`.bashrc`, `.ssh/…`, `.git/…`) or the file has a risky extension: `.desktop .lnk .url .bat .cmd .ps1 .vbs .js .sh .command .app .exe .msi .scr .jar .appimage`. Queue it as a `PendingOffer` that needs explicit manual approval.

```rust
// protocol.rs — reference implementation (adapt to existing signature)
pub fn sanitize_rel_path(raw: &str) -> Option<String> {
    use unicode_normalization::UnicodeNormalization;
    let norm: String = raw.nfc().collect();
    if norm.is_empty() || norm.len() > 1024 || norm.starts_with('/') { return None; }
    let mut out = Vec::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.len() > 255 { return None; }
        if seg.ends_with(' ') || seg.ends_with('.') { return None; }
        if seg.chars().any(|c| c.is_control() || r#"\:*?"<>|"#.contains(c)
            || matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
                         | '\u{2066}'..='\u{2069}' | '\u{061C}' | '\u{FEFF}')) { return None; }
        let lower = seg.to_ascii_lowercase();
        if is_windows_reserved(&lower) || lower.ends_with(".klipdrop.part")
            || lower.ends_with(".klipdrop.meta") { return None; }
        out.push(seg.to_owned());
    }
    (out.len() <= 16).then(|| out.join("/"))
}
fn is_windows_reserved(lower: &str) -> bool {
    let stem = lower.split('.').next().unwrap_or("");
    matches!(stem, "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt")) && stem.len() == 4
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}
```

---

### P0-3: Harden the `open_external_url` and `open_file_in_folder` Commands

**Files:** `apps/desktop/src-tauri/src/` (command handlers; find them first), `packages/ui/src/components/ClipboardCard.tsx`

Peers control the text, URLs and filenames shown in the UI, so any opener can be triggered by remote content.

**Requirements:**
1. **`open_external_url`:** parse the string with the `url` crate in Rust and allow only `https` or `http` schemes with a non-empty host. Reject everything else: `file:`, `smb:`, `ms-msdt:`, `search-ms:`, `javascript:`, `data:`, custom schemes.
2. **`open_file_in_folder`:**
   - Take a **transfer ID**, not a path from JS. Look up the `saved_path` recorded in Rust.
   - Canonicalize it and assert `starts_with(canonical_download_dir)`.
   - Only **reveal** the item in its folder (e.g. tauri-plugin-opener `reveal_item_in_dir`). Never open or launch a received file.
3. **UI rendering (`ClipboardCard.tsx`):** only make a link clickable after `new URL(text)` succeeds with an `http:`/`https:` protocol, and send clicks through `open_external_url`. Never use `dangerouslySetInnerHTML` for clip text, filenames or device names.

---

### P0-4: Password-Manager Leak Guard & Sensitive Clip Hygiene

**Why:**
- `poll_once_blocking` sends any text that `classify_clipboard_text` accepts. It never checks for the markers password managers set, so passwords copied from KeePassXC, 1Password or Bitwarden reach every trusted peer. `write_secret` only protects the receiving side.
- `emit_local_clipboard` sends plaintext to the webview even when `sensitive` is true.
- `notify_otp` shows the code on the lock screen.

**Files:**
- `apps/desktop/src-tauri/src/clipboard_concealed.rs` (new)
- `apps/desktop/src-tauri/src/clipboard_sync.rs`
- `packages/ui/src/components/ClipboardCard.tsx`
- `apps/web/src/App.tsx`

**Requirements:**
1. **Check for concealment markers before reading clipboard text** (`is_concealed()`, called at the top of `poll_once_blocking`):
   - **Windows:** the format `ExcludeClipboardContentFromMonitorProcessing` or `Clipboard Viewer Ignore` is present, OR `CanIncludeInClipboardHistory` / `CanUploadToCloudClipboard` is present with DWORD value `0`.
   - **macOS:** `NSPasteboard.generalPasteboard.types` contains `org.nspasteboard.ConcealedType`, `org.nspasteboard.TransientType`, `org.nspasteboard.AutoGeneratedType` or `com.agilebits.onepassword`.
   - **Linux:** the clipboard targets include `x-kde-passwordManagerHint` (Wayland: `wl-clipboard-rs` MIME types; X11: `TARGETS` via `x11rb`).
   - If a marker is present, record the current change token or hash as "seen" in `EchoGuard`, so the clip isn't sent once the marker clears, then `return PollUpdate::None`.
2. **Mask sensitive clips everywhere:**
   - In `emit_local_clipboard` and the remote `ClipboardReceived` path, send `text: None` plus `masked: true` to the webview when `sensitive` is true.
   - Cards show `••••••`. Copy runs through a Rust `copy_item(item_id)` command, which uses `write_secret` on desktop. The optional eye toggle fetches the text from Rust on demand.
   - Never persist sensitive cards to `localStorage` or IndexedDB. Remove them from memory and the DOM after 60 s.
3. **Clear secrets automatically:** after any `write_secret`, spawn a task that waits 45 s and clears the clipboard only if its hash still matches the secret.
4. **OTP notification:** change the `notify_otp` body to `"Code from {app_name} copied"`. Never include the code.

---

### P0-5: Host-Enforced Guest Drop Mode Isolation

**Why:** `parsePeerInfo` accepts the joining peer's own `guestMode` boolean. Someone with a guest link can claim `false`, get a normal pairing prompt, and skip quarantine.

**Files:**
- `crates/klipdrop-core/src/peer.rs` (+ engine dispatch)
- `apps/web/src/services/rtc-manager.ts`
- `apps/signaling/src/protocol.ts`
- `apps/signaling/src/room-broker.ts`

**Requirements:**
1. Never use a peer's self-reported `guestMode` to grant anything. Tie Guest Drop Mode to the **host's** local room state, preferably by rotating to a dedicated temporary guest room code. In that state, the host treats every peer that isn't already trusted as a guest:
   - The host sends no `clipboard_item` messages to guests, and drops any `clipboard_item` received from guests or untrusted peers.
   - Every incoming offer needs manual approval and is saved only under `<download_dir>/Guest-<YYYY-MM-DD>/`.
   - Guest keys are never written to the Trusted Device Store, and the pairing/TOFU prompt is never offered to guests.
2. In `RoomBroker`, send guest sockets only the host's roster entry, so other peers' device names and keys aren't exposed.

---

## P1 — Hardening & Final Screenshot Polish

### P1-1: Minimize Tauri v2 WebView Capabilities & Lock Down the CSP

**Files:**
- `apps/desktop/src-tauri/capabilities/default.json`
- `apps/desktop/src-tauri/capabilities/mobile.json` (new)
- `apps/desktop/src-tauri/build.rs`
- `apps/desktop/src-tauri/tauri.conf.json`
- `apps/desktop/src-tauri/Cargo.toml`

**Requirements:**
1. **Remove all** `clipboard-manager:*`, `fs:*` and `core:tray:default` from the webview. All clipboard I/O goes through Rust commands, so writes go through `EchoGuard` and reads respect the pause toggle. The tray is built in Rust.
2. Declare app commands in `build.rs` with `tauri_build::AppManifest::new().commands(&[...])`, so each command is denied unless a capability grants it.
3. `pick_save_folder` opens the native dialog in Rust and never accepts a path from JS. Refuse the home folder root, `~/.config`, `~/.ssh`, `~/Library`, `%APPDATA%`, Startup folders and system directories.
4. If `tauri-plugin-fs` isn't used from JS, remove it from `Cargo.toml`.
5. Add a separate mobile capability file with `"platforms": ["android", "iOS"]`.
6. CSP: the native webview does no networking (Rust handles signaling and WebRTC), so `connect-src` should allow only IPC, not the signaling origin. Set `freezePrototype: true`.

```json
// capabilities/default.json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "main-window",
  "description": "Thin UI shell; clipboard/fs/network live in Rust",
  "windows": ["main"],
  "platforms": ["linux", "macOS", "windows"],
  "permissions": [
    "core:default",
    "notification:allow-is-permission-granted",
    "notification:allow-request-permission",
    "allow-get-state", "allow-push-clip", "allow-copy-item",
    "allow-respond-file-offer", "allow-pick-save-folder",
    "allow-open-save-folder", "allow-open-external-url", "allow-open-file-in-folder"
  ]
}
```

```json
// tauri.conf.json → app.security
"csp": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
"freezePrototype": true
```

---

### P1-2: Fix Clipboard Echo / Infinite Loop Edge Cases

**Files:**
- `apps/desktop/src-tauri/src/clipboard_sync.rs`
- `apps/desktop/src-tauri/src/clipboard_codec.rs`
- `crates/klipdrop-core/src/lib.rs`

**Requirements:**
1. **Normalize text before hashing:** convert `\r\n` → `\n` and strip trailing `\0`, so Windows ↔ Linux/macOS text can't loop.
2. **Check images by reading them back:** images are already hashed as RGBA, but each OS can change the pixels when writing (alpha, DIB conversion, color profile). In `apply_remote_clip`, immediately read the clipboard back after `write_image` / `write_text` and record *that* digest as suppressed too. This stops Windows ↔ macOS image ping-pong, which burns relay quota.
3. **Replace the 2 s window** with an LRU of the last **32** `(item_id, normalized_hash)` entries with a **10-minute** expiry, checked under the existing guard mutex.
4. **Never re-broadcast:** a clip that came from a remote peer must never be sent on to other peers, even in multi-peer rooms.
5. **"Copy latest" and card Copy** go through the Rust `copy_item(item_id)` command, which calls `suppress_*` before writing. JS must never write to the clipboard directly.

---

### P1-3: Prevent Peer Hijacking / Kick DoS in `RoomBroker` & Align the Room Alphabet

**Files:**
- `apps/signaling/src/room-broker.ts`
- `apps/signaling/src/protocol.ts`
- `apps/signaling/src/types.ts`
- `packages/protocol/PROTOCOL.md`
- room-code generators in `apps/web` and `crates/klipdrop-core`

**Requirements:**
1. **Reconnect token:**
   - On the first upgrade, generate `resumeToken = crypto.randomUUID()`, store its hash in the attachment, and send it in a `welcome` frame.
   - A later upgrade with the same `peerId` must include the token (compare with `crypto.subtle.timingSafeEqual`) before the old socket is closed. Otherwise return **`409 Conflict`**.
2. **Clean up sockets that never join:**
   - Store `connectedAt` and call `ctx.storage.setAlarm(now + 15_000)`.
   - In `alarm()`, close sockets that haven't joined after 10 s (code 4008).
   - When the room is empty, run `ctx.storage.deleteAll()`.
3. **Per-socket message rate:** allow at most 120 messages per 10 s per socket. Over that, close with code 4029.
4. **Room alphabet:** `ROOM_CODE_REGEX` allows `L`. Make the 6-character alphabet identical in `protocol.ts`, `apps/web`, `crates/klipdrop-core` and `PROTOCOL.md`.

---

### P1-4: Disk & Memory Exhaustion from Peers

**Files:**
- `crates/klipdrop-core/src/transfer.rs`
- `apps/desktop/src-tauri/src/clipboard_codec.rs`

**Requirements:**
1. In `handle_data_frame`, if `bytes_received + payload.len() > offer.size`, delete the `.part` and `.meta` files and send a `FileAck` error `size_exceeded`. Right now the size is only checked at EOF.
2. In `handle_file_offer`:
   - Reject when `offer.size + 1 GiB` is more than the free space (`fs4::available_space`).
   - Allow at most **8 active transfers** and **256 pending offers** per peer.
3. Cap inline clipboard images at **16 MiB** in total and at most 4 in progress per peer. Today `incoming_images` grows without limit.
4. In `decode_png_to_rgba`, use `png::Decoder::new_with_limits` and reject images over ~40 megapixels, so a small PNG can't decode into gigabytes.

---

### P1-5: Mark Received Files as Downloaded (Mark-of-the-Web / Quarantine)

**Files:**
- `crates/klipdrop-core/src/lib.rs` (`StorageBackend`)
- the desktop `StorageBackend` implementation in `apps/desktop/src-tauri/src/`

**Requirements:** add `mark_downloaded(path)`, called after the final `rename`:
- **Windows:** write a `Zone.Identifier` stream with `[ZoneTransfer]\r\nZoneId=3`.
- **macOS:** set the `com.apple.quarantine` extended attribute.
- **Linux:** no-op.

This matters more because trusted peers' files are auto-accepted.

---

### P1-6: Final UI/UX Polish from the Desktop + Mobile Screenshots

**Files:**
- `packages/ui/src/components/ClipboardCard.tsx`
- `packages/ui` device radar and file transfer panels
- `apps/web/src/App.tsx` (mobile composer, empty state, save-folder row)
- `apps/desktop/src-tauri/src/clipboard_sync.rs`
- `crates/klipdrop-core/src/protocol.rs` (`ConnectionPath`)

**Requirements:**
1. **Hide the pairing code (security):** `THV-9RF` is always visible in Device Radar, so it leaks in screen shares and over the shoulder. Show it only in the Pair Device modal, behind a reveal button with an expiry countdown. Rotate it after a successful pairing or after 10 minutes.
2. **Fix how this device is shown:** "acacia · This Device" has a `LAN Direct` badge, and the radar counter says `1` while showing "Waiting for peers".
   - Add `ConnectionPath::Local`, and use it in `emit_local_clipboard` instead of the hardcoded `ConnectionPath::Lan`.
   - Show a neutral "This device" chip.
   - Count only remote peers (shows `0`).
3. **Fix contradictory File Transfers messages:** with no peers it says both "Pair a device to send files" and "Drop files anywhere in this window to start streaming". With 0 peers, turn off the window drop target and show one message: "Pair a device, then drop files here". Raise the muted grey text to WCAG AA (≥ 4.5:1).
4. **Fix the cut-off save folder:** `Save folder: /home/acacia/Downloa...` hides where files go. Show `~` for the home folder (`~/Downloads/KlipDrop`), and if it's still too long, cut from the middle so the final folder name stays visible. Add a `title` tooltip with the full path, and keep it readable next to `Open` and `Change`.
5. **Fix the mobile empty-state wording:** below 768px, replace "push above" with "use the box below". Keep "push above" on desktop (768px and up).
6. **Uncramp the mobile composer (390px):** change the button label from `Send Clipboard` to `Send` (`aria-label="Send clipboard"`) to give the input ~70px more room. Behavior:
   - Empty input → tapping reads the clipboard (which triggers the iOS paste prompt).
   - Typed text → sends the text.

   Use the same verb on desktop: change `Push` to `Send`. Placeholder: `Paste text, URL, or code…`.
7. **Show peer status on mobile:** nothing on mobile shows the device has 0 peers. Add a quiet "0 devices · Tap + to pair" hint when `peers.length === 0`, and turn off `Send` until a peer is connected. Add `aria-label="Pair Device"` to the top-right `+` button.
8. **Card Copy button and clamping:**
   - Show a `Copy` pill in the card's top-right metadata row on hover (`opacity-0 group-hover:opacity-100`, always visible on touch devices), with `gap-2` before the timestamp.
   - Limit long text to 5 lines (`line-clamp-5`) with a `Show more` / `Show less` toggle.
   - Copy calls `copy_item` (P1-2).
9. **Masked sensitive cards:** see P0-4 step 2.
10. **iOS safe areas (check on device):** add `viewport-fit=cover`, `padding-bottom: env(safe-area-inset-bottom)` on the bottom nav, and keep the composer above the on-screen keyboard.

---

## P2 — Follow-ups (only after the P0s and P1s pass)

- **Header and controls:**
  - Show `Sync · 0 devices` instead of `Sync Active` when no peers are connected.
  - Add `aria-label`s to the theme and `+` icon buttons.
  - Show `⌘V` instead of `Ctrl+V` on macOS.
  - Make sure the `C` "Copy latest" shortcut doesn't fire while typing in an input.
- **Copy:** remove the developer wording "Direct P2P stream · 64 KiB chunks · SHA-256 deduplication" from the empty state.
- **TURN usage:** clients try ICE with STUN only first, and send `turn_request` only if they haven't connected within about 5 s (then ICE restart). This cuts how many credentials are issued and makes abuse easier to spot.
- **Linux:** test background clipboard polling on GNOME and KDE Wayland. Apps that aren't focused may not see clipboard changes through XWayland.
- **Android:** let users choose which devices get mirrored OTPs. By default they go to every trusted device, including web tabs.
- **Docs:** in `ARCHITECTURE.md` §2B and §4, remove the "room session token" claim and the "CORS as anti-abuse" wording. Document the `turn_request` flow, the 600 s TTL with refresh, revoke-on-close, and the budget breaker.
- **QA hygiene:** add `qa-screenshots/` to `.gitignore` and take any public screenshots with `?demo=1`. The current desktop screenshot shows real clipboard text.

---

## Verification Gate (Definition of Done)

Run everything below and confirm zero errors and zero warnings before committing:

1. **`cargo test -p klipdrop-core`** — all existing tests pass, plus new tests in `tests/transfer_disk.rs` that reject:
   - `../../.bashrc`, `a/../../b`, `/etc/passwd`, `foo\..\bar`, `C:evil.txt`, `report.txt:ads`, `a\0b`
   - `NUL.txt`, `com3.log`, `a//b`, `a/./b`, `x.klipdrop.meta`, `invoice\u{202E}fdp.exe`
   - a 17-level-deep path
   - a pre-existing symlinked subfolder inside the download root
   - a stream that goes past `offer.size`

   It must also show that rejected offers create **no** directories outside the download root, and that `.bashrc` or `.desktop` offers from trusted peers become pending, not auto-accepted.
2. **`pnpm -r typecheck`** and **`pnpm --filter @klipdrop/web build`** exit 0 with zero TypeScript errors.
3. **`node apps/signaling/scripts/test-signaling.mjs`** checks:
   - `POST /api/turn-credentials` without an Origin header returns STUN-only (no `turn:` URLs).
   - `turn_request` with 1 joined peer → `turn_denied`; with 2 joined peers → `turn_credentials` with `ttl: 600`; the 7th request in an hour → `turn_rate_limited`.
   - `TURN_DISABLED=true` → STUN-only.
   - Closing the socket triggers a revoke call (mock the Cloudflare endpoint).
   - A duplicate `peerId` without a valid `resumeToken` → `409`.
   - A socket that never joins is closed after about 10 s.
   - 121 messages in 10 s → close code 4029.
4. **Manual security checks:**
   - Copy a password from KeePassXC (Linux), 1Password or Bitwarden (macOS/Windows): it is **not** sent.
   - An OTP notification doesn't show the code.
   - A secret is cleared from the clipboard after 45 s.
   - An image synced Windows ↔ macOS doesn't loop (watch relay MB stay flat).
5. **Visual check** on Desktop (Linux Tauri) and Mobile (390px Brave DevTools):
   - The pairing code is hidden outside the modal, the device has no `LAN Direct` badge, and the radar count is `0`.
   - The File Transfers panel shows one consistent message.
   - Mobile says "use the box below", the `Send` button leaves room for the placeholder, and a 0-peer hint appears.
   - `~/Downloads/KlipDrop` displays fully.
   - `Copy` appears on card hover, and long text is limited to 5 lines.
   - Sensitive cards are masked.
6. Update `TASK_STATE.md` and end with the 4-bullet Beginner Architecture Summary.

