import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(__dirname, "..");
const TEST_PORT = 18787;
const TEST_DISABLED_PORT = 18788;
const BASE_URL = process.env.SIGNALING_URL ?? `http://127.0.0.1:${TEST_PORT}`;
const WS_BASE_URL = BASE_URL.replace(/^http/, "ws");

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitForReady(url, timeoutMs = 25_000) {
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

function startMockCloudflareTurnServer() {
  let credCounter = 0;
  const generated = [];
  const revoked = [];

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      if (
        req.method === "POST" &&
        reqUrl.pathname.endsWith("/credentials/generate-ice-servers")
      ) {
        credCounter += 1;
        const username = `mock-turn-user-${credCounter}`;
        let parsedBody = {};
        try {
          parsedBody = JSON.parse(body || "{}");
        } catch {
          // ignore
        }
        generated.push({ username, body: parsedBody });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            iceServers: [
              { urls: ["stun:stun.cloudflare.com:3478"] },
              {
                urls: ["turns:turn.cloudflare.com:443?transport=tcp"],
                username,
                credential: "mock-turn-pass",
              },
            ],
          })
        );
        return;
      }

      const revokeMatch = /\/credentials\/([^/]+)\/revoke$/.exec(reqUrl.pathname);
      if (req.method === "POST" && revokeMatch) {
        revoked.push(decodeURIComponent(revokeMatch[1]));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ revoked: true }));
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });
  });

  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        generated,
        revoked,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

function startWranglerDev(port, extraVars = {}) {
  const wranglerBin = resolve(APP_DIR, "node_modules/.bin/wrangler");
  const persistDir = `/tmp/klipdrop-wrangler-state-${port}`;
  rmSync(persistDir, { recursive: true, force: true });
  const args = [
    "dev",
    "--port",
    String(port),
    "--inspector-port",
    "0",
    "--local",
    "--persist-to",
    persistDir,
  ];
  for (const [k, v] of Object.entries(extraVars)) {
    args.push("--var", `${k}:${v}`);
  }
  const child = spawn(wranglerBin, args, {
    cwd: APP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: "/tmp/klipdrop-wrangler-home",
      XDG_CONFIG_HOME: "/tmp/klipdrop-wrangler-config",
      NO_D1_WARNING: "true",
    },
  });

  let logs = "";
  child.stdout?.on("data", (chunk) => {
    logs += chunk.toString();
  });
  child.stderr?.on("data", (chunk) => {
    logs += chunk.toString();
  });

  return { child, getLogs: () => logs };
}

function connectPeer(wsBase, room, peerId, resumeToken) {
  return new Promise((resolvePromise, reject) => {
    const tokenPart = resumeToken ? `&resumeToken=${encodeURIComponent(resumeToken)}` : "";
    const ws = new WebSocket(`${wsBase}/ws?room=${room}&peerId=${peerId}${tokenPart}`);
    const queue = [];
    const waiters = [];
    let closedInfo = null;
    const closeWaiters = [];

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

    ws.on("close", (code, reason) => {
      closedInfo = { code, reason: reason.toString() };
      while (closeWaiters.length > 0) {
        const w = closeWaiters.shift();
        clearTimeout(w.timer);
        w.resolve(closedInfo);
      }
    });

    ws.once("open", () => {
      ws._receiver?.on("conclude", () => {
  setTimeout(() => {
    if (ws.readyState === WebSocket.CLOSING) {
      ws.terminate();
    }
  }, 50);
});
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
          if (closedInfo) return Promise.resolve(closedInfo);
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`Timed out waiting for close on ${peerId}`)),
              timeoutMs
            );
            closeWaiters.push({ resolve: res, timer });
          });
        },
        close() {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, "test done");
          }
        },
      });
    });

    ws.once("unexpected-response", (_req, incoming) => {
      const err = new Error(`Unexpected HTTP status ${incoming.statusCode}`);
      err.statusCode = incoming.statusCode;
      reject(err);
    });
    ws.once("error", reject);
  });
}

function sendJoin(peer, room, peerId, deviceName, os, publicKey, guestMode = false) {
  peer.ws.send(
    JSON.stringify({
      v: 1,
      type: "join_room",
      room,
      from: peerId,
      to: null,
      ts: Date.now(),
      payload: { peerId, deviceName, os, publicKey, guestMode },
    })
  );
}

function hasTurnUrl(iceServers) {
  return (iceServers ?? []).some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => /^turns?:/i.test(u));
  });
}

async function runTests(mockTurn) {
  // 1. POST /api/turn-credentials without Origin header returns STUN-only (no turn: URLs)
  const anonTurnRes = await fetch(`${BASE_URL}/api/turn-credentials`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room: "KLP742" }),
  });
  assert.equal(anonTurnRes.status, 200);
  const anonTurnJson = await anonTurnRes.json();
  assert.equal(anonTurnJson.fallback, "stun-only");
  assert.ok(!hasTurnUrl(anonTurnJson.iceServers), "Anonymous REST endpoint must never return TURN URLs");
  assert.ok(
    anonTurnJson.iceServers.some((s) =>
      Array.isArray(s.urls) && s.urls.includes("stun:stun.cloudflare.com:3478")
    )
  );

  // 2. Verify CORS allowlist and rejection for untrusted origin
  for (const allowedOrigin of ["http://localhost:5173", "tauri://localhost", "http://tauri.localhost"]) {
    const okRes = await fetch(`${BASE_URL}/api/turn-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: allowedOrigin },
      body: JSON.stringify({ room: "KLP742" }),
    });
    assert.equal(okRes.status, 200, `${allowedOrigin} must be allowed`);
    assert.equal(okRes.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
    const body = await okRes.json();
    assert.ok(!hasTurnUrl(body.iceServers));
  }

  const badOriginRes = await fetch(`${BASE_URL}/api/turn-credentials`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example.com" },
    body: JSON.stringify({ room: "KLP742" }),
  });
  assert.equal(badOriginRes.status, 403);

  // 3. Connect two peers, verify welcome + resumeToken, TURN gate, SDP relay, and rate limit
  const room = "KLP742";
  const peerAId = "KD-3B81-4E09-A12C";
  const peerBId = "KD-9F2A-7C14-B80E";

  const peerA = await connectPeer(WS_BASE_URL, room, peerAId);
  const welcomeA = await peerA.nextMessage((m) => m.type === "welcome");
  assert.equal(welcomeA.payload.peerId, peerAId);
  assert.ok(typeof welcomeA.payload.resumeToken === "string" && welcomeA.payload.resumeToken.length > 10);

  // Duplicate peerId without resumeToken or wrong resumeToken -> 409
  const dupNoTokenStatus = await new Promise((res) => {
    const ws = new WebSocket(`${WS_BASE_URL}/ws?room=${room}&peerId=${peerAId}`);
    ws.once("unexpected-response", (_req, incoming) => res(incoming.statusCode));
    ws.once("error", () => {});
  });
  assert.equal(dupNoTokenStatus, 409, "Duplicate peerId without resumeToken must return 409");

  const dupBadTokenStatus = await new Promise((res) => {
    const ws = new WebSocket(`${WS_BASE_URL}/ws?room=${room}&peerId=${peerAId}&resumeToken=wrong-token`);
    ws.once("unexpected-response", (_req, incoming) => res(incoming.statusCode));
    ws.once("error", () => {});
  });
  assert.equal(dupBadTokenStatus, 409, "Duplicate peerId with wrong resumeToken must return 409");

  // Join peerA alone, then test turn_request -> turn_denied
  sendJoin(
    peerA,
    room,
    peerAId,
    "Pixel 9 Pro",
    "android",
    "MCowBQYDK2VwAyEA2bN9mK4xR7vL1pQ8wZ3cT6yH0jF5dG2sA9uI4oE7nM"
  );
  const joinedA = await peerA.nextMessage(
    (m) => m.type === "peer_joined" && m.payload?.peer?.peerId === peerAId
  );
  assert.equal(joinedA.payload.roster.length, 1);

  peerA.ws.send(
    JSON.stringify({ v: 1, type: "turn_request", room, from: peerAId, to: null, ts: Date.now(), payload: {} })
  );
  const turnDenied1 = await peerA.nextMessage((m) => m.type === "error");
  assert.equal(turnDenied1.payload.code, "turn_denied", "turn_request with 1 joined peer must return turn_denied");

  // Reconnect peerA with valid resumeToken (replaces old socket cleanly)
  const peerA2 = await connectPeer(WS_BASE_URL, room, peerAId, welcomeA.payload.resumeToken);
  const welcomeA2 = await peerA2.nextMessage((m) => m.type === "welcome");
  assert.ok(welcomeA2.payload.resumeToken);
  await peerA.waitForClose();
  sendJoin(
    peerA2,
    room,
    peerAId,
    "Pixel 9 Pro",
    "android",
    "MCowBQYDK2VwAyEA2bN9mK4xR7vL1pQ8wZ3cT6yH0jF5dG2sA9uI4oE7nM"
  );
  await peerA2.nextMessage((m) => m.type === "peer_joined" && m.payload?.peer?.peerId === peerAId);

  const peerB = await connectPeer(WS_BASE_URL, room, peerBId);
  await peerB.nextMessage((m) => m.type === "welcome");

  try {
    sendJoin(
      peerB,
      room,
      peerBId,
      "Mint-Laptop",
      "linux",
      "MCowBQYDK2VwAyEA9x7kL2mP4vQ8rT1wZ6nB3cF5hJ0dS8aG2yU4iO6pE1M"
    );

    const joinedBOnA = await peerA2.nextMessage(
      (m) => m.type === "peer_joined" && m.payload?.peer?.peerId === peerBId
    );
    const joinedBOnB = await peerB.nextMessage(
      (m) => m.type === "peer_joined" && m.payload?.peer?.peerId === peerBId
    );
    assert.equal(joinedBOnA.payload.roster.length, 2);
    assert.equal(joinedBOnB.payload.roster.length, 2);

    // turn_request with 2 joined peers -> turn_credentials with ttl: 600, 7th -> turn_rate_limited
    for (let i = 1; i <= 6; i++) {
      peerB.ws.send(
        JSON.stringify({ v: 1, type: "turn_request", room, from: peerBId, to: null, ts: Date.now(), payload: {} })
      );
      const creds = await peerB.nextMessage((m) => m.type === "turn_credentials");
      assert.equal(creds.payload.ttl, 600);
      assert.ok(hasTurnUrl(creds.payload.iceServers), "2-peer room should mint TURN servers");
    }
    assert.ok(mockTurn.generated.some((g) => g.body.customIdentifier === `r-${room}-p-${peerBId}`));

    peerB.ws.send(
      JSON.stringify({ v: 1, type: "turn_request", room, from: peerBId, to: null, ts: Date.now(), payload: {} })
    );
    const rateLimited = await peerB.nextMessage((m) => m.type === "error");
    assert.equal(rateLimited.payload.code, "turn_rate_limited", "7th turn_request in an hour must fail");

    // PeerA2 sends SDP offer to PeerB
    const sampleSdp = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
    peerA2.ws.send(
      JSON.stringify({
        v: 1,
        type: "sdp_offer",
        room,
        from: peerAId,
        to: peerBId,
        ts: Date.now(),
        payload: { type: "offer", sdp: sampleSdp },
      })
    );
    const relayedOffer = await peerB.nextMessage((m) => m.type === "sdp_offer");
    assert.equal(relayedOffer.payload.sdp, sampleSdp);

    // Non-signaling JSON rejected with unsupported_type
    peerA2.ws.send(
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
    const errReply = await peerA2.nextMessage((m) => m.type === "error");
    assert.equal(errReply.payload.code, "unsupported_type");

    // 4. Verify >32 KiB payload closes socket with code 1009 AND revokes TURN credentials
    const closePromise = peerB.waitForClose();
    const leftPromise = peerA2.nextMessage(
      (m) => m.type === "peer_left" && m.payload?.peerId === peerBId
    );
    peerB.ws.send("x".repeat(33_000));
    const closeEvent = await closePromise;
    assert.equal(closeEvent.code, 1009, "Payloads >32 KiB must close with code 1009");
    await leftPromise;

    await sleep(150);
    assert.ok(mockTurn.revoked.length >= 1, "Closing peer socket must revoke issued TURN credentials");

    // 5. Verify max 8 peers per room (PeerA2 is 1; connect 7 more, 9th fails with 403)
    const extraPeers = [];
    try {
      for (let i = 2; i <= 8; i++) {
        extraPeers.push(await connectPeer(WS_BASE_URL, room, `KD-EXTRA-${i}`));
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

    // 6. Per-socket message rate: 121 messages in 10 s -> close code 4029
    const floodPeer = await connectPeer(WS_BASE_URL, "FLW222", "KD-FLOOD-1");
    await floodPeer.nextMessage((m) => m.type === "welcome");
    const floodClosePromise = floodPeer.waitForClose(5_000);
    for (let i = 0; i < 121; i++) {
      if (floodPeer.ws.readyState !== WebSocket.OPEN) break;
      floodPeer.ws.send(
        JSON.stringify({
          v: 1,
          type: "turn_request",
          room: "FLW222",
          from: "KD-FLOOD-1",
          to: null,
          ts: Date.now(),
          payload: {},
        })
      );
    }
    const floodClose = await floodClosePromise;
    assert.equal(floodClose.code, 4029, "121 messages in 10s must close with code 4029");

    // 7. Verify invalid room code rejection & brute-force rate limit (429 after 10 attempts)
    const invalidRes = await fetch(`${BASE_URL}/ws?room=000000&peerId=${peerAId}`);
    assert.equal(invalidRes.status, 426);
    const getInvalidWsStatus = () =>
      new Promise((res) => {
        const badWs = new WebSocket(`${WS_BASE_URL}/ws?room=000000&peerId=${peerAId}`);
        badWs.once("unexpected-response", (_req, incoming) => res(incoming.statusCode));
        badWs.once("error", () => {});
      });
    assert.equal(await getInvalidWsStatus(), 400);
    let sawRateLimit = false;
    for (let i = 0; i < 12; i++) {
      const status = await getInvalidWsStatus();
      if (status === 429) {
        sawRateLimit = true;
        break;
      }
    }
    assert.ok(sawRateLimit, "Repeated invalid room attempts must trigger 429 rate limit");

    // 8. A socket that never joins is closed after ~10s (alarm at 15s, code 4008)
    const idlePeer = await connectPeer(WS_BASE_URL, "KDL999", "KD-IDLE-1");
    await idlePeer.nextMessage((m) => m.type === "welcome");
    const idleClose = await idlePeer.waitForClose(22_000);
    assert.equal(idleClose.code, 4008, "Unjoined socket must be closed by alarm with code 4008");
  } finally {
    peerA.close();
    peerA2.close();
    peerB.close();
  }
}

async function runTurnDisabledTest(mockTurn) {
  const serverDisabled = startWranglerDev(TEST_DISABLED_PORT, {
    ALLOW_DEV_ORIGINS: "true",
    TURN_DISABLED: "true",
    CF_TURN_TOKEN_ID: "test-token-id",
    CF_TURN_API_TOKEN: "test-api-token",
    CF_TURN_API_BASE: mockTurn.baseUrl,
  });
  const disabledHttp = `http://127.0.0.1:${TEST_DISABLED_PORT}`;
  const disabledWs = `ws://127.0.0.1:${TEST_DISABLED_PORT}`;
  try {
    await waitForReady(disabledHttp);
    const p1 = await connectPeer(disabledWs, "D2S222", "KD-DIS-1");
    const p2 = await connectPeer(disabledWs, "D2S222", "KD-DIS-2");
    try {
      await p1.nextMessage((m) => m.type === "welcome");
      await p2.nextMessage((m) => m.type === "welcome");
      sendJoin(p1, "D2S222", "KD-DIS-1", "D1", "linux", "pk1");
      sendJoin(p2, "D2S222", "KD-DIS-2", "D2", "linux", "pk2");
      await p2.nextMessage((m) => m.type === "peer_joined" && m.payload.roster.length === 2);

      p2.ws.send(
        JSON.stringify({ v: 1, type: "turn_request", room: "D2S222", from: "KD-DIS-2", to: null, ts: Date.now(), payload: {} })
      );
      const creds = await p2.nextMessage((m) => m.type === "turn_credentials");
      assert.equal(creds.payload.fallback, "stun-only");
      assert.ok(!hasTurnUrl(creds.payload.iceServers), "TURN_DISABLED=true must return STUN-only");
    } finally {
      p1.close();
      p2.close();
    }
  } finally {
    serverDisabled.child.kill("SIGTERM");
  }
}

async function main() {
  const mockTurn = await startMockCloudflareTurnServer();
  let server = null;
  if (!process.env.SIGNALING_URL) {
    server = startWranglerDev(TEST_PORT, {
      ALLOW_DEV_ORIGINS: "true",
      TURN_DISABLED: "false",
      CF_TURN_TOKEN_ID: "test-token-id",
      CF_TURN_API_TOKEN: "test-api-token",
      CF_TURN_API_BASE: mockTurn.baseUrl,
    });
  }

  try {
    await waitForReady(BASE_URL);
    await runTests(mockTurn);
    if (!process.env.SIGNALING_URL) {
      await runTurnDisabledTest(mockTurn);
    }
    console.log(
      "PASS: KlipDrop signaling security & protocol tests passed (REST STUN-only, in-band TURN ttl=600, 6/hr limit, TURN_DISABLED, CF revoke, 409 resumeToken, 10s unjoined alarm 4008, 120/10s rate limit 4029)."
    );
  } catch (err) {
    if (server) {
      console.error("--- wrangler dev logs ---\n" + server.getLogs());
    }
    throw err;
  } finally {
    if (server) {
      server.child.kill("SIGTERM");
    }
    await mockTurn.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
