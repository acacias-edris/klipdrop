import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(__dirname, "..");
const TEST_PORT = 18787;
const BASE_URL = process.env.SIGNALING_URL ?? `http://127.0.0.1:${TEST_PORT}`;
const WS_BASE_URL = BASE_URL.replace(/^http/, "ws");

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitForReady(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // Server still booting
    }
    await sleep(250);
  }
  throw new Error(`Signaling server did not become ready at ${url}/health within ${timeoutMs}ms`);
}

function startWranglerDev() {
  const wranglerBin = resolve(APP_DIR, "node_modules/.bin/wrangler");
  const child = spawn(
    wranglerBin,
    ["dev", "--port", String(TEST_PORT), "--inspector-port", "0", "--local"],
    {
      cwd: APP_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        HOME: "/tmp/klipdrop-wrangler-home",
        XDG_CONFIG_HOME: "/tmp/klipdrop-wrangler-config",
        NO_D1_WARNING: "true",
      },
    }
  );

  let logs = "";
  child.stdout?.on("data", (chunk) => {
    logs += chunk.toString();
  });
  child.stderr?.on("data", (chunk) => {
    logs += chunk.toString();
  });

  return { child, getLogs: () => logs };
}

function connectPeer(room, peerId) {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(`${WS_BASE_URL}/ws?room=${room}&peerId=${peerId}`);
    const queue = [];
    const waiters = [];

    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      const idx = waiters.findIndex((w) => w.predicate(msg));
      if (idx !== -1) {
        const [waiter] = waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.once("open", () => {
      resolvePromise({
        ws,
        nextMessage(predicate, timeoutMs = 5_000) {
          const existingIdx = queue.findIndex(predicate);
          if (existingIdx !== -1) {
            return Promise.resolve(queue.splice(existingIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === res);
              if (i !== -1) waiters.splice(i, 1);
              rej(new Error(`Timed out waiting for message on ${peerId}`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
        waitForClose(timeoutMs = 5_000) {
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`Timed out waiting for close on ${peerId}`)),
              timeoutMs
            );
            ws.once("close", (code, reason) => {
              clearTimeout(timer);
              res({ code, reason: reason.toString() });
            });
          });
        },
        close() {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, "test done");
          }
        },
      });
    });

    ws.once("error", reject);
  });
}

async function runTests() {
  // 1. Verify /api/turn-credentials STUN fallback + strict CORS
  const allowedOrigin = "http://localhost:5173";
  const turnRes = await fetch(`${BASE_URL}/api/turn-credentials`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: allowedOrigin,
    },
    body: JSON.stringify({ room: "KLP742" }),
  });
  assert.equal(turnRes.status, 200, "TURN credentials endpoint should return 200");
  assert.equal(turnRes.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
  const turnJson = await turnRes.json();
  assert.equal(turnJson.ttl, 3600);
  assert.ok(Array.isArray(turnJson.iceServers) && turnJson.iceServers.length >= 1);
  assert.ok(
    turnJson.iceServers.some((s) =>
      Array.isArray(s.urls) && s.urls.includes("stun:stun.cloudflare.com:3478")
    ),
    "Should include public Cloudflare STUN fallback when secrets are absent"
  );

  // 2. Verify strict CORS allowlist (Tauri origins) and rejection for untrusted origin
  for (const tauriOrigin of ["tauri://localhost", "http://tauri.localhost"]) {
    const okRes = await fetch(`${BASE_URL}/api/turn-credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: tauriOrigin,
      },
      body: JSON.stringify({ room: "KLP742" }),
    });
    assert.equal(okRes.status, 200, `${tauriOrigin} must be allowed`);
    assert.equal(okRes.headers.get("Access-Control-Allow-Origin"), tauriOrigin);
  }

  const badOriginRes = await fetch(`${BASE_URL}/api/turn-credentials`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://evil.example.com",
    },
    body: JSON.stringify({ room: "KLP742" }),
  });
  assert.equal(badOriginRes.status, 403, "Disallowed Origin must be rejected with 403");

  // 3. Connect two WebSocket clients to room KLP742 and verify SDP offer forwarding
  const room = "KLP742";
  const peerAId = "KD-3B81-4E09-A12C";
  const peerBId = "KD-9F2A-7C14-B80E";

  const peerA = await connectPeer(room, peerAId);
  const peerB = await connectPeer(room, peerBId);

  try {
    peerA.ws.send(
      JSON.stringify({
        v: 1,
        type: "join_room",
        room,
        from: peerAId,
        to: null,
        ts: Date.now(),
        payload: {
          peerId: peerAId,
          deviceName: "Pixel 9 Pro",
          os: "android",
          publicKey: "MCowBQYDK2VwAyEA2bN9mK4xR7vL1pQ8wZ3cT6yH0jF5dG2sA9uI4oE7nM",
          guestMode: false,
        },
      })
    );

    const joinedA = await peerA.nextMessage(
      (m) => m.type === "peer_joined" && m.payload?.peer?.peerId === peerAId
    );
    assert.equal(joinedA.payload.roster.length, 1);

    peerB.ws.send(
      JSON.stringify({
        v: 1,
        type: "join_room",
        room,
        from: peerBId,
        to: null,
        ts: Date.now(),
        payload: {
          peerId: peerBId,
          deviceName: "Mint-Laptop",
          os: "linux",
          publicKey: "MCowBQYDK2VwAyEA9x7kL2mP4vQ8rT1wZ6nB3cF5hJ0dS8aG2yU4iO6pE1M",
          guestMode: false,
        },
      })
    );

    const joinedBOnA = await peerA.nextMessage(
      (m) => m.type === "peer_joined" && m.payload?.peer?.peerId === peerBId
    );
    const joinedBOnB = await peerB.nextMessage(
      (m) => m.type === "peer_joined" && m.payload?.peer?.peerId === peerBId
    );
    assert.equal(joinedBOnA.payload.roster.length, 2);
    assert.equal(joinedBOnB.payload.roster.length, 2);

    // PeerA sends SDP offer to PeerB
    const sampleSdp = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
    peerA.ws.send(
      JSON.stringify({
        v: 1,
        type: "sdp_offer",
        room,
        from: peerAId,
        to: peerBId,
        ts: Date.now(),
        payload: {
          type: "offer",
          sdp: sampleSdp,
        },
      })
    );

    const relayedOffer = await peerB.nextMessage((m) => m.type === "sdp_offer");
    assert.equal(relayedOffer.from, peerAId);
    assert.equal(relayedOffer.to, peerBId);
    assert.equal(relayedOffer.room, room);
    assert.equal(relayedOffer.payload.type, "offer");
    assert.equal(relayedOffer.payload.sdp, sampleSdp);

    // Non-signaling JSON must be rejected with error to sender and never relayed
    peerA.ws.send(
      JSON.stringify({
        v: 1,
        type: "clipboard_item",
        room,
        from: peerAId,
        to: peerBId,
        ts: Date.now(),
        payload: { text: "secret" },
      })
    );
    const errReply = await peerA.nextMessage((m) => m.type === "error");
    assert.equal(errReply.payload.code, "unsupported_type");

    // 4. Verify >32 KiB payload closes socket with code 1009 and notifies remaining peer
    const closePromise = peerB.waitForClose();
    const leftPromise = peerA.nextMessage(
      (m) => m.type === "peer_left" && m.payload?.peerId === peerBId
    );
    peerB.ws.send("x".repeat(33_000));
    const closeEvent = await closePromise;
    assert.equal(closeEvent.code, 1009, "Payloads >32 KiB must close with code 1009");
    const leftMsg = await leftPromise;
    assert.equal(leftMsg.payload.roster.length, 1);

    // 5. Verify max 8 peers per room (PeerA is 1; connect 7 more, 9th fails with 403)
    const extraPeers = [];
    try {
      for (let i = 2; i <= 8; i++) {
        extraPeers.push(await connectPeer(room, `KD-EXTRA-${i}`));
      }
      const ninthStatus = await new Promise((res) => {
        const ws9 = new WebSocket(`${WS_BASE_URL}/ws?room=${room}&peerId=KD-EXTRA-9`);
        ws9.once("unexpected-response", (_req, incoming) => res(incoming.statusCode));
        ws9.once("error", () => {});
      });
      assert.equal(ninthStatus, 403, "9th peer in a room must be rejected with 403");
    } finally {
      for (const p of extraPeers) p.close();
    }

    // 6. Verify invalid room code rejection & brute-force rate limit (429 after 10 attempts)
    const invalidRes = await fetch(`${BASE_URL}/ws?room=000000&peerId=${peerAId}`);
    assert.equal(invalidRes.status, 426); // Missing Upgrade header checked first
    const getInvalidWsStatus = () =>
      new Promise((res) => {
        const badWs = new WebSocket(`${WS_BASE_URL}/ws?room=000000&peerId=${peerAId}`);
        badWs.once("unexpected-response", (_req, incoming) => res(incoming.statusCode));
        badWs.once("error", () => {});
      });
    assert.equal(await getInvalidWsStatus(), 400, "Invalid room code 000000 must fail with 400");
    let sawRateLimit = false;
    for (let i = 0; i < 12; i++) {
      const status = await getInvalidWsStatus();
      if (status === 429) {
        sawRateLimit = true;
        break;
      }
    }
    assert.ok(sawRateLimit, "Repeated invalid room attempts must trigger 429 rate limit");
  } finally {
    peerA.close();
    peerB.close();
  }
}

async function main() {
  let server = null;
  if (!process.env.SIGNALING_URL) {
    server = startWranglerDev();
  }

  try {
    await waitForReady(BASE_URL);
    await runTests();
    console.log("PASS: KlipDrop signaling smoke tests passed (TURN STUN fallback, CORS, room join, SDP offer relay, >32KB close 1009, invalid room guard).");
  } catch (err) {
    if (server) {
      console.error("--- wrangler dev logs ---\n" + server.getLogs());
    }
    throw err;
  } finally {
    if (server) {
      server.child.kill("SIGTERM");
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
