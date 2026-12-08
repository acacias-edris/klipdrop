
## 1. Cloudflare Workers: SQLite Durable Object + WebSocket Hibernation (Free Plan)

### `wrangler.toml` (`new_sqlite_classes` Migration)

```toml
name = "klipdrop-signaling"
main = "src/index.ts"
compatibility_date = "2026-12-01"
upload_source_maps = true

[[durable_objects.bindings]]
name = "ROOM_BROKER"
class_name = "RoomBroker"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["RoomBroker"]

```

Declarative alternative supported on current Wrangler versions (mutually exclusive with `[[migrations]]`—never declare both in the same Worker):

```toml
[exports.RoomBroker]
type = "durable-object"
storage = "sqlite"

```

### Minimal Worker & Hibernating Durable Object (`src/index.ts`)

```ts
import { DurableObject } from "cloudflare:workers";

export interface Env {
  ROOM_BROKER: DurableObjectNamespace<RoomBroker>;
}

interface PeerAttachment {
  peerId: string;
}

export class RoomBroker extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Synchronous SQLite init (safe to re-run on wake from hibernation)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // Answer heartbeat pings without waking the hibernated isolate
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    const peerId = new URL(request.url).searchParams.get("peerId") ?? crypto.randomUUID();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Use Hibernation API (do NOT call server.accept())
    this.ctx.acceptWebSocket(server, [peerId]);
    server.serializeAttachment({ peerId } satisfies PeerAttachment);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws) {
        peer.send(text);
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    ws.close(code, reason);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    ws.close(1011, "WebSocket error");
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      const room = url.searchParams.get("room") ?? "default";
      const stub = env.ROOM_BROKER.getByName(room);
      return stub.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

```

### Workers Free Plan Constraints

| Resource | Free Plan Limit / Rule |
| --- | --- |
| Storage backend | SQLite only (`new_sqlite_classes` or `storage = "sqlite"`); `new_classes` (legacy KV) is Paid-only |
| Requests | 100,000 / day (20:1 incoming WebSocket message billing ratio) |
| Compute duration | 13,000 GB-s / day (0 GB-s billed while hibernated) |
| SQLite storage | 5 GB total stored; 50M rows read / 100K rows written per day |

---

## 2. Cloudflare Realtime TURN: Short-Lived Credentials REST API

### Endpoint & Headers

* **Method & URL:** `POST [https://rtc.live.cloudflare.com/v1/turn/keys/](https://rtc.live.cloudflare.com/v1/turn/keys/){CF_TURN_TOKEN_ID}/credentials/generate-ice-servers`
* **Headers:** `Authorization: Bearer {CF_TURN_API_TOKEN}`, `Content-Type: application/json`

### Request JSON Payload

```json
{
  "ttl": 3600,
  "customIdentifier": "room-KLP742"
}

```

* `ttl`: Credential lifetime in seconds (max `172800` / 48 hours).
* `customIdentifier`: Optional tag for GraphQL TURN analytics.

### Response JSON Format (`RTCIceServer[]` Ready)

```json
{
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

```

### Worker Helper (`src/turn.ts`)

```ts
export interface TurnEnv {
  CF_TURN_TOKEN_ID: string;
  CF_TURN_API_TOKEN: string;
}

export async function generateIceServers(env: TurnEnv, customIdentifier?: string): Promise<Response> {
  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_TOKEN_ID}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ttl: 3600,
        ...(customIdentifier ? { customIdentifier } : {}),
      }),
    }
  );

  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json" },
  });
}

```

---

## 3. Tauri v2 (`2.13+`): `TrayIcon` + `tauri-plugin-clipboard-manager` (`2.5+`)

### `src-tauri/Cargo.toml`

```toml
[dependencies]
tauri = { version = "2.13", features = ["tray-icon"] }
tauri-plugin-clipboard-manager = "2.5"

```

### `src-tauri/capabilities/default.json`

```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "default",
  "description": "Default desktop capabilities for tray and clipboard",
  "windows": ["main"],
  "permissions": [
    "core:default",
    "clipboard-manager:allow-read-text",
    "clipboard-manager:allow-write-text",
    "clipboard-manager:allow-write-secret"
  ]
}

```

### Rust Setup (`src-tauri/src/lib.rs`)

```rust
use tauri::AppHandle;
use tauri_plugin_clipboard_manager::ClipboardExt;

#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager,
};

#[tauri::command]
async fn read_clipboard_text(app: AppHandle) -> Result<String, String> {
    app.clipboard().read_text().map_err(|e| e.to_string())
}

#[tauri::command]
async fn write_clipboard_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

#[tauri::command]
async fn write_clipboard_secret(app: AppHandle, secret: String) -> Result<(), String> {
    // clipboard-manager 2.5+: asks OS clipboard managers to omit from history
    app.clipboard().write_secret(secret).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            #[cfg(desktop)]
            {
                let show_i = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
                let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

                let mut builder = TrayIconBuilder::with_id("main-tray")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            if let Some(win) = tray.app_handle().get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                    });

                if let Some(icon) = app.default_window_icon() {
                    builder = builder.icon(icon.clone());
                }

                let _tray = builder.build(app)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_clipboard_text,
            write_clipboard_text,
            write_clipboard_secret
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

```

### Frontend TypeScript (`@tauri-apps/plugin-clipboard-manager` `^2.5.0`)

```ts
import { readText, writeText, writeSecret } from "@tauri-apps/plugin-clipboard-manager";

const text = await readText();
await writeText("Public link or snippet");
await writeSecret("sensitive-otp-or-credential");

```

---

## 4. Rust `webrtc` Crate (`0.21` Line): Async DataChannel + SDP + ICE Exchange

### `Cargo.toml`

```toml
[dependencies]
webrtc = "0.21"
async-trait = "0.1"
tokio = { version = "1", features = ["full"] }

```

### Minimal Async Peer, DataChannel, SDP & Trickle ICE (`src/webrtc_peer.rs`)

```rust
use std::sync::Arc;
use async_trait::async_trait;
use tokio::sync::mpsc;
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler,
    RTCConfigurationBuilder, RTCIceCandidateInit, RTCIceServer,
    RTCPeerConnectionIceEvent, RTCSessionDescription,
};

struct SignalingHandler {
    ice_tx: mpsc::UnboundedSender<RTCIceCandidateInit>,
}

#[async_trait]
impl PeerConnectionEventHandler for SignalingHandler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        // Convert RTCIceCandidate -> RTCIceCandidateInit for JSON signaling
        if let Ok(init) = event.candidate.to_json() {
            let _ = self.ice_tx.send(init);
        }
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        // Spawn a reader task; webrtc 0.21 uses dc.poll().await instead of on_message callbacks
        tokio::spawn(async move {
            while let Some(ev) = dc.poll().await {
                match ev {
                    DataChannelEvent::OnOpen => {
                        let _ = dc.send_text("ack-open").await;
                    }
                    DataChannelEvent::OnMessage(msg) => {
                        if msg.is_string {
                            println!("text: {}", String::from_utf8_lossy(&msg.data));
                        } else {
                            println!("binary: {} bytes", msg.data.len());
                        }
                    }
                    DataChannelEvent::OnClose => break,
                    _ => {}
                }
            }
        });
    }
}

pub async fn build_peer(
    ice_servers: Vec<RTCIceServer>,
    ice_tx: mpsc::UnboundedSender<RTCIceCandidateInit>,
) -> webrtc::error::Result<Arc<dyn PeerConnection>> {
    let config = RTCConfigurationBuilder::default()
        .with_ice_servers(ice_servers)
        .build();

    // Wildcard "0.0.0.0:0" expands per local interface to emit usable host candidates
    let pc = PeerConnectionBuilder::new()
        .with_configuration(config)
        .with_handler(Arc::new(SignalingHandler { ice_tx }))
        .with_udp_addrs(vec!["0.0.0.0:0"])
        .build()
        .await?;

    Ok(Arc::new(pc))
}

// Offerer: create DataChannel before creating SDP offer
pub async fn create_offer_with_dc(
    pc: &Arc<dyn PeerConnection>,
) -> webrtc::error::Result<(Arc<dyn DataChannel>, RTCSessionDescription)> {
    let dc = pc.create_data_channel("control", None).await?;
    let offer = pc.create_offer(None).await?;
    pc.set_local_description(offer.clone()).await?;
    Ok((dc, offer))
}

// Answerer: apply remote offer and generate SDP answer
pub async fn accept_offer(
    pc: &Arc<dyn PeerConnection>,
    remote_offer: RTCSessionDescription,
) -> webrtc::error::Result<RTCSessionDescription> {
    pc.set_remote_description(remote_offer).await?;
    let answer = pc.create_answer(None).await?;
    pc.set_local_description(answer.clone()).await?;
    Ok(answer)
}

// Apply remote SDP answer and incoming trickle ICE candidates
pub async fn apply_remote_signal(
    pc: &Arc<dyn PeerConnection>,
    remote_answer: Option<RTCSessionDescription>,
    remote_candidate: Option<RTCIceCandidateInit>,
) -> webrtc::error::Result<()> {
    if let Some(answer) = remote_answer {
        pc.set_remote_description(answer).await?;
    }
    if let Some(candidate) = remote_candidate {
        pc.add_ice_candidate(candidate).await?;
    }
    Ok(())
}

```
