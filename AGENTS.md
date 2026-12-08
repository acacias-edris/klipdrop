# KlipDrop — AI Engineering Constitution

## Tech Stack (Locked)
- Monorepo: pnpm workspaces (`packages/protocol`, `packages/ui`, `apps/web`, `apps/signaling`, `apps/desktop`) + Cargo workspace (`crates/klipdrop-core`, `apps/desktop/src-tauri`).
- UI: React 19, Vite, TypeScript (strict), Tailwind CSS v4.
- Desktop Shell: Tauri v2 (2.13.x), Rust (`webrtc` 0.21, `mdns-sd`, `tokio`, `tauri-plugin-clipboard-manager` 2.5.x).
- Edge Signaling: Cloudflare Workers + SQLite Durable Objects (WebSocket Hibernation) + Cloudflare Realtime TURN.

## Hard Architectural Rules
1. **No WebRTC inside Tauri WebView:** Linux WebKitGTK breaks `RTCPeerConnection`. All Desktop WebRTC, mDNS, file disk streaming, and clipboard watching MUST live in Rust (`crates/klipdrop-core`). Browser WebRTC lives strictly in `apps/web`.
2. **Protocol Parity:** Both `apps/web` (TypeScript) and `crates/klipdrop-core` (Rust) MUST obey `packages/protocol/PROTOCOL.md` byte-for-byte.
3. **Design System Lock:** NEVER invent ad-hoc hex colors, arbitrary shadows, or random font sizes. Read and obey `DESIGN_SYSTEM.md` and `packages/ui/src/styles/tokens.css` exclusively.When any installed UI skill conflicts with `DESIGN_SYSTEM.md`, `DESIGN_SYSTEM.md` wins.
4. **Zero-Account & Privacy First:** Never add login screens, email discovery, or cloud file storage. Respect `writeSecret` / password-manager pause toggle on desktop clipboard sync.
5. **Async Rust Only:** Never run blocking file/network I/O inside `#[tauri::command]` handlers.
6. **File Hygiene:** Keep all files modular (<300 lines where sensible). Never commit `.env`, `.dev.vars`, or `qa-screenshots/`.

## Beginner Architecture Summary Rule
After every completed task, append a 4-bullet "What Changed & Why (Plain English)" summary in your final message so the developer understands every new file and concept.
