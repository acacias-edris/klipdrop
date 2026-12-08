import { DurableObject } from "cloudflare:workers";
import {
  isValidPeerId,
  isValidRoomCode,
  MAX_PEERS_PER_ROOM,
  MAX_SIGNALING_BYTES,
  parseClientSignalingMessage,
} from "./protocol";
import { getClientIp, ipKey } from "./rate-limit";
import {
  BROKER_TURN_TTL_SECONDS,
  mintTurnCredentialsForPeer,
  PUBLIC_STUN_URL,
  resolveRelayCapMb,
  revokeTurnCredential,
} from "./turn";
import type { Env, PeerAttachment, PeerInfo, SignalingEnvelope } from "./types";

const textEncoder = new TextEncoder();
const MAX_TURN_CREDS_PER_HOUR = 6;
const TURN_WINDOW_MS = 60 * 60 * 1000;
const UNJOINED_TIMEOUT_MS = 10_000;
const UNJOINED_ALARM_MS = 15_000;
const SOCKET_RATE_LIMIT_MAX = 120;
const SOCKET_RATE_LIMIT_WINDOW_MS = 10_000;

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return new Uint8Array(buf);
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    out[i] = byte;
  }
  return out;
}

async function verifyResumeToken(providedToken: string, expectedHashHex: string): Promise<boolean> {
  const expected = fromHex(expectedHashHex);
  if (!expected) return false;
  const actual = await sha256Bytes(providedToken);
  if (actual.byteLength !== expected.byteLength) return false;
  return crypto.subtle.timingSafeEqual(actual, expected);
}

function toPeerInfo(att: PeerAttachment): PeerInfo | null {
  if (!att.joined || !att.deviceName || !att.os || !att.publicKey) {
    return null;
  }
  return {
    peerId: att.peerId,
    deviceName: att.deviceName,
    os: att.os,
    publicKey: att.publicKey,
    guestMode: att.guestMode,
  };
}

function safeCloseSocket(ws: WebSocket, code: number, reason: string): void {
  // RFC 6455 forbids calling close() with 1005, 1006, or 1015
  const validCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
  try {
    ws.close(validCode, reason.slice(0, 123));
    console.log(`[safeCloseSocket] closed code=${validCode} readyState=${ws.readyState}`);
  } catch (err) {
    console.error(`[safeCloseSocket] error:`, err);
  }
}

export class RoomBroker extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Synchronous SQLite init (idempotent across hibernation wakes)
    this.ensureSchema();

    // Respond to "ping" heartbeats without waking the hibernated isolate
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS turn_creds (
        username TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        issued_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_turn_creds_peer ON turn_creds(peer_id);
      CREATE TABLE IF NOT EXISTS room_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    this.ensureSchema();

    const url = new URL(request.url);
    const room = url.searchParams.get("room");
    const peerId = url.searchParams.get("peerId");
    const guestQuery = url.searchParams.get("guest") === "1";
    const providedResumeToken = url.searchParams.get("resumeToken");

    if (!isValidRoomCode(room)) {
      return new Response("Invalid room code", { status: 400 });
    }
    if (!isValidPeerId(peerId)) {
      return new Response("Invalid peerId", { status: 400 });
    }

    // Verify resumeToken before closing any existing socket with the same peerId
    const existingSockets = this.ctx.getWebSockets(peerId);
    if (existingSockets.length > 0) {
      if (!providedResumeToken) {
        return new Response("Peer already connected (resumeToken required)", { status: 409 });
      }
      let authorized = false;
      for (const oldWs of existingSockets) {
        const oldAtt = oldWs.deserializeAttachment() as PeerAttachment | null;
        if (
          oldAtt?.resumeTokenHash &&
          (await verifyResumeToken(providedResumeToken, oldAtt.resumeTokenHash))
        ) {
          authorized = true;
          break;
        }
      }
      if (!authorized) {
        return new Response("Conflict: invalid resumeToken", { status: 409 });
      }
      for (const oldWs of existingSockets) {
        const oldAtt = oldWs.deserializeAttachment() as PeerAttachment | null;
        if (oldAtt) {
          oldWs.serializeAttachment({ ...oldAtt, joined: false } satisfies PeerAttachment);
        }
        safeCloseSocket(oldWs, 1000, "Replaced by new connection");
      }
    }

    const activeCount = this.ctx
      .getWebSockets()
      .filter((sock) => !existingSockets.includes(sock)).length;

    if (activeCount >= MAX_PEERS_PER_ROOM) {
      return new Response("Room is full (max 8 peers)", { status: 403 });
    }

    const now = Date.now();
    const resumeToken = crypto.randomUUID();
    const resumeTokenHash = toHex(await sha256Bytes(resumeToken));

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    const initialAttachment: PeerAttachment = {
      peerId,
      room,
      ipKey: ipKey(getClientIp(request)),
      deviceName: null,
      os: null,
      publicKey: null,
      guestMode: guestQuery,
      guestQuery,
      isHost: false,
      joined: false,
      turnIssuedAt: [],
      resumeTokenHash,
      connectedAt: now,
      msgWindowStart: now,
      msgCount: 0,
    };

    // Hibernation API: do NOT call server.accept()
    this.ctx.acceptWebSocket(server, [peerId]);
    server.serializeAttachment(initialAttachment);

    const currentAlarm = await this.ctx.storage.getAlarm();
    const targetAlarm = now + UNJOINED_ALARM_MS;
    console.log(`[RoomBroker] fetch room=${room} peer=${peerId} currentAlarm=${currentAlarm} targetAlarm=${targetAlarm} now=${now}`);
    if (currentAlarm === null || currentAlarm > targetAlarm) {
      await this.ctx.storage.setAlarm(targetAlarm);
      console.log(`[RoomBroker] setAlarm -> ${await this.ctx.storage.getAlarm()}`);
    }

    const welcomeMsg: SignalingEnvelope<
      "welcome",
      { peerId: string; resumeToken: string }
    > = {
      v: 1,
      type: "welcome",
      room,
      from: "broker",
      to: peerId,
      ts: now,
      payload: { peerId, resumeToken },
    };
    this.trySend(server, JSON.stringify(welcomeMsg));

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSchema();
    const byteLength =
      typeof message === "string"
        ? textEncoder.encode(message).byteLength
        : message.byteLength;

    if (byteLength > MAX_SIGNALING_BYTES) {
      const att = ws.deserializeAttachment() as PeerAttachment | null;
      if (att) {
        ws.serializeAttachment({ ...att, joined: false } satisfies PeerAttachment);
      }
      try {
        ws.close(1009, "Message Too Big");
      } catch {
        // Ignore if already closed
      }
      if (att?.joined) {
        this.broadcastPeerLeft(att.room, att.peerId, ws);
      }
      if (att) {
        await this.revokePeerTurnCredentials(att.peerId);
      }
      return;
    }

    if (typeof message !== "string") {
      safeCloseSocket(ws, 1003, "Binary frames are not supported");
      return;
    }

    const rawAttachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (!rawAttachment) {
      safeCloseSocket(ws, 1011, "Missing peer metadata");
      return;
    }

    const now = Date.now();
    const windowExpired = now - (rawAttachment.msgWindowStart ?? 0) >= SOCKET_RATE_LIMIT_WINDOW_MS;
    const nextWindowStart = windowExpired ? now : rawAttachment.msgWindowStart;
    const nextMsgCount = windowExpired ? 1 : (rawAttachment.msgCount ?? 0) + 1;

    if (nextMsgCount > SOCKET_RATE_LIMIT_MAX) {
      ws.serializeAttachment({
        ...rawAttachment,
        joined: false,
        msgWindowStart: nextWindowStart,
        msgCount: nextMsgCount,
      } satisfies PeerAttachment);
      safeCloseSocket(ws, 4029, "Message rate limit exceeded");
      if (rawAttachment.joined) {
        this.broadcastPeerLeft(rawAttachment.room, rawAttachment.peerId, ws);
      }
      await this.revokePeerTurnCredentials(rawAttachment.peerId);
      await this.cleanupIfRoomEmpty(ws);
      return;
    }

    const attachment: PeerAttachment = {
      ...rawAttachment,
      msgWindowStart: nextWindowStart,
      msgCount: nextMsgCount,
    };
    ws.serializeAttachment(attachment);

    const parsed = parseClientSignalingMessage(
      message,
      attachment.room,
      attachment.peerId
    );
    if (!parsed.ok) {
      this.sendError(ws, attachment.room, parsed.code, parsed.reason);
      return;
    }

    const envelope = parsed.message;

    if (envelope.type === "join_room") {
      const peer = envelope.payload;
      let hostPeerId = this.getHostPeerId();
      let isHost = false;
      if (!attachment.guestQuery && !peer.guestMode) {
        if (!hostPeerId || hostPeerId === attachment.peerId) {
          hostPeerId = attachment.peerId;
          this.setHostPeerId(hostPeerId);
          isHost = true;
        }
      }

      const effectiveGuest = !isHost && (attachment.guestQuery || peer.guestMode);
      const effectivePeer: PeerInfo = {
        ...peer,
        guestMode: effectiveGuest,
      };

      const updated: PeerAttachment = {
        ...attachment,
        deviceName: effectivePeer.deviceName,
        os: effectivePeer.os,
        publicKey: effectivePeer.publicKey,
        guestMode: effectiveGuest,
        isHost,
        joined: true,
      };
      ws.serializeAttachment(updated);

      const fullRoster = this.collectRoster();
      const hostOnlyRoster = hostPeerId
        ? fullRoster.filter((entry) => entry.peerId === hostPeerId)
        : [];

      const fullJoinedJson = JSON.stringify({
        v: 1,
        type: "peer_joined",
        room: attachment.room,
        from: "broker",
        to: null,
        ts: Date.now(),
        payload: { peer: effectivePeer, roster: fullRoster },
      } satisfies SignalingEnvelope<"peer_joined", { peer: PeerInfo; roster: PeerInfo[] }>);

      const guestSelfJoinedJson = JSON.stringify({
        v: 1,
        type: "peer_joined",
        room: attachment.room,
        from: "broker",
        to: null,
        ts: Date.now(),
        payload: { peer: effectivePeer, roster: hostOnlyRoster },
      } satisfies SignalingEnvelope<"peer_joined", { peer: PeerInfo; roster: PeerInfo[] }>);

      for (const sock of this.ctx.getWebSockets()) {
        const sockAtt = sock.deserializeAttachment() as PeerAttachment | null;
        if (!sockAtt?.joined || sockAtt.room !== attachment.room) continue;
        if (!sockAtt.guestMode) {
          this.trySend(sock, fullJoinedJson);
        } else if (sock === ws || isHost) {
          // Guest sockets receive only the host's roster entry (never other peers' names/keys).
          this.trySend(sock, guestSelfJoinedJson);
        }
      }
      return;
    }

    // All other signaling frames require completed join_room
    if (!attachment.joined) {
      if (envelope.type === "turn_request") {
        this.sendError(
          ws,
          attachment.room,
          "turn_denied",
          "Must complete join_room before requesting TURN credentials"
        );
      } else {
        this.sendError(ws, attachment.room, "not_joined", "Must send join_room first");
      }
      return;
    }

    if (envelope.type === "turn_request") {
      await this.handleTurnRequest(ws, attachment);
      return;
    }

    const targetPeerId = envelope.to;
    if (!targetPeerId) {
      this.sendError(ws, attachment.room, "invalid_target", "Missing target peerId");
      return;
    }

    if (attachment.guestMode) {
      const hostPeerId = this.getHostPeerId();
      if (!hostPeerId || targetPeerId !== hostPeerId) {
        this.sendError(
          ws,
          attachment.room,
          "guest_target_denied",
          "Guests may only signal the room host"
        );
        return;
      }
    }

    const targetSockets = this.ctx.getWebSockets(targetPeerId);
    const serialized = JSON.stringify(envelope);
    let delivered = false;

    for (const target of targetSockets) {
      if (target === ws) continue;
      const targetAtt = target.deserializeAttachment() as PeerAttachment | null;
      if (
        targetAtt?.joined &&
        targetAtt.room === attachment.room &&
        targetAtt.peerId === targetPeerId
      ) {
        if (this.trySend(target, serialized)) {
          delivered = true;
        }
      }
    }

    if (!delivered) {
      this.sendError(
        ws,
        attachment.room,
        "peer_not_found",
        `Target peer ${targetPeerId} is not in room ${attachment.room}`
      );
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.ensureSchema();
    const att = ws.deserializeAttachment() as PeerAttachment | null;
    if (att) {
      ws.serializeAttachment({ ...att, joined: false } satisfies PeerAttachment);
    }
    safeCloseSocket(ws, code, reason || "Closed");
    if (att?.joined) {
      this.broadcastPeerLeft(att.room, att.peerId, ws);
    }
    if (att) {
      await this.revokePeerTurnCredentials(att.peerId);
    }
    await this.cleanupIfRoomEmpty(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.ensureSchema();
    const att = ws.deserializeAttachment() as PeerAttachment | null;
    if (att) {
      ws.serializeAttachment({ ...att, joined: false } satisfies PeerAttachment);
    }
    safeCloseSocket(ws, 1011, "WebSocket error");
    if (att?.joined) {
      this.broadcastPeerLeft(att.room, att.peerId, ws);
    }
    if (att) {
      await this.revokePeerTurnCredentials(att.peerId);
    }
    await this.cleanupIfRoomEmpty(ws);
  }

  async alarm(): Promise<void> {
    console.log(`[RoomBroker] alarm() fired at ${Date.now()} sockets=${this.ctx.getWebSockets().length}`);
    this.ensureSchema();
    const now = Date.now();
    const closedSockets = new Set<WebSocket>();
    let nextAlarmAt: number | null = null;

    for (const sock of this.ctx.getWebSockets()) {
      const att = sock.deserializeAttachment() as PeerAttachment | null;
      console.log(`[RoomBroker] alarm sock att=`, JSON.stringify(att));
      if (!att) {
        safeCloseSocket(sock, 4008, "Join timeout");
        closedSockets.add(sock);
        continue;
      }
      if (!att.joined) {
        console.log(`[RoomBroker] alarm unjoined age=${now - att.connectedAt}`);
        if (now - att.connectedAt >= UNJOINED_TIMEOUT_MS) {
          safeCloseSocket(sock, 4008, "Join timeout");
          closedSockets.add(sock);
          await this.revokePeerTurnCredentials(att.peerId);
        } else {
          const deadline = att.connectedAt + UNJOINED_TIMEOUT_MS + 500;
          nextAlarmAt = nextAlarmAt === null ? deadline : Math.min(nextAlarmAt, deadline);
        }
      }
    }

    const remaining = this.ctx
      .getWebSockets()
      .filter((sock) => !closedSockets.has(sock));
    console.log(`[RoomBroker] alarm done remaining=${remaining.length} closed=${closedSockets.size}`);
    if (remaining.length === 0 && closedSockets.size === 0) {
      await this.ctx.storage.deleteAll();
      console.log(`[RoomBroker] alarm deleteAll done`);
    } else if (nextAlarmAt !== null) {
      await this.ctx.storage.setAlarm(nextAlarmAt);
    }
  }

  private async cleanupIfRoomEmpty(closingWs?: WebSocket): Promise<void> {
    const remaining = this.ctx
      .getWebSockets()
      .filter((sock) => sock !== closingWs);
    if (remaining.length === 0) {
      await this.ctx.storage.deleteAll();
    }
  }

  private async handleTurnRequest(ws: WebSocket, attachment: PeerAttachment): Promise<void> {
    const distinctPeers = new Set<string>();
    for (const sock of this.ctx.getWebSockets()) {
      const att = sock.deserializeAttachment() as PeerAttachment | null;
      if (att?.joined && att.room === attachment.room) {
        distinctPeers.add(att.peerId);
      }
    }

    if (distinctPeers.size < 2) {
      this.sendError(
        ws,
        attachment.room,
        "turn_denied",
        "At least 2 distinct joined peers are required for TURN credentials"
      );
      return;
    }

    const now = Date.now();
    const recentIssued = (attachment.turnIssuedAt ?? []).filter(
      (ts) => ts > now - TURN_WINDOW_MS
    );

    if (recentIssued.length >= MAX_TURN_CREDS_PER_HOUR) {
      ws.serializeAttachment({
        ...attachment,
        turnIssuedAt: recentIssued,
      } satisfies PeerAttachment);
      this.sendError(
        ws,
        attachment.room,
        "turn_rate_limited",
        "TURN credential refresh limit reached (max 6 per hour)"
      );
      return;
    }

    const relayCapMb = resolveRelayCapMb(this.env);
    if (this.env.TURN_DISABLED === "true") {
      this.sendTurnCredentials(ws, attachment.room, attachment.peerId, {
        ttl: BROKER_TURN_TTL_SECONDS,
        relayCapMb,
        fallback: "stun-only",
        iceServers: [{ urls: [PUBLIC_STUN_URL] }],
      });
      return;
    }

    const budget = this.env.TURN_BUDGET.get(this.env.TURN_BUDGET.idFromName("global"));
    const allow = await budget.allowIssue(
      attachment.ipKey,
      attachment.room,
      attachment.peerId
    );
    if (!allow.allowed) {
      if (allow.reason === "blocked") {
        this.sendError(
          ws,
          attachment.room,
          "turn_denied",
          "TURN issuance blocked for this room or client"
        );
      } else {
        this.sendTurnCredentials(ws, attachment.room, attachment.peerId, {
          ttl: BROKER_TURN_TTL_SECONDS,
          relayCapMb,
          fallback: "stun-only",
          iceServers: [{ urls: [PUBLIC_STUN_URL] }],
        });
      }
      return;
    }

    const minted = await mintTurnCredentialsForPeer(
      this.env,
      attachment.room,
      attachment.peerId
    );
    if (!minted.ok) {
      this.sendError(ws, attachment.room, "turn_unavailable", minted.error);
      return;
    }

    if (minted.usernames.length > 0) {
      for (const username of minted.usernames) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO turn_creds (username, peer_id, issued_at) VALUES (?, ?, ?)",
          username,
          attachment.peerId,
          now
        );
      }
      await budget.recordIssued(
        minted.customIdentifier,
        attachment.room,
        attachment.peerId,
        attachment.ipKey,
        minted.usernames
      );
    }

    ws.serializeAttachment({
      ...attachment,
      turnIssuedAt: [...recentIssued, now],
    } satisfies PeerAttachment);

    this.sendTurnCredentials(ws, attachment.room, attachment.peerId, {
      ttl: minted.ttl,
      relayCapMb: minted.relayCapMb,
      ...(minted.fallback ? { fallback: minted.fallback } : {}),
      iceServers: minted.iceServers,
    });
  }

  private sendTurnCredentials(
    ws: WebSocket,
    room: string,
    peerId: string,
    payload: {
      ttl: number;
      relayCapMb: number;
      fallback?: string;
      iceServers: unknown[];
    }
  ): void {
    const msg: SignalingEnvelope<"turn_credentials", typeof payload> = {
      v: 1,
      type: "turn_credentials",
      room,
      from: "broker",
      to: peerId,
      ts: Date.now(),
      payload,
    };
    this.trySend(ws, JSON.stringify(msg));
  }

  private async revokePeerTurnCredentials(peerId: string): Promise<void> {
    this.ensureSchema();
    const rows = this.ctx.storage.sql
      .exec<{ username: string }>(
        "SELECT username FROM turn_creds WHERE peer_id = ?",
        peerId
      )
      .toArray();
    if (rows.length === 0) return;

    await Promise.allSettled(
      rows.map((row) => revokeTurnCredential(this.env, row.username))
    );
    this.ctx.storage.sql.exec("DELETE FROM turn_creds WHERE peer_id = ?", peerId);
  }

  private getHostPeerId(): string | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM room_state WHERE key = 'host_peer_id' LIMIT 1"
      )
      .toArray()[0];
    return row?.value ?? null;
  }

  private setHostPeerId(peerId: string): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO room_state (key, value) VALUES ('host_peer_id', ?)",
      peerId
    );
  }

  private clearHostPeerIdIfMatch(peerId: string): void {
    const hostPeerId = this.getHostPeerId();
    if (hostPeerId === peerId) {
      this.ctx.storage.sql.exec("DELETE FROM room_state WHERE key = 'host_peer_id'");
    }
  }

  private collectRoster(excludeWs?: WebSocket): PeerInfo[] {
    const roster: PeerInfo[] = [];
    for (const sock of this.ctx.getWebSockets()) {
      if (sock === excludeWs) continue;
      const att = sock.deserializeAttachment() as PeerAttachment | null;
      if (!att) continue;
      const info = toPeerInfo(att);
      if (info) roster.push(info);
    }
    return roster;
  }

  private broadcastPeerLeft(room: string, peerId: string, leavingWs: WebSocket): void {
    const leavingAtt = leavingWs.deserializeAttachment() as PeerAttachment | null;
    const leavingWasHost = leavingAtt?.isHost === true || this.getHostPeerId() === peerId;
    if (leavingWasHost) {
      this.clearHostPeerIdIfMatch(peerId);
    }
    const hostPeerId = this.getHostPeerId();
    const fullRoster = this.collectRoster(leavingWs);
    const hostOnlyRoster = hostPeerId
      ? fullRoster.filter((entry) => entry.peerId === hostPeerId)
      : [];

    const fullLeftJson = JSON.stringify({
      v: 1,
      type: "peer_left",
      room,
      from: "broker",
      to: null,
      ts: Date.now(),
      payload: { peerId, roster: fullRoster },
    } satisfies SignalingEnvelope<"peer_left", { peerId: string; roster: PeerInfo[] }>);

    const guestLeftJson = JSON.stringify({
      v: 1,
      type: "peer_left",
      room,
      from: "broker",
      to: null,
      ts: Date.now(),
      payload: { peerId, roster: hostOnlyRoster },
    } satisfies SignalingEnvelope<"peer_left", { peerId: string; roster: PeerInfo[] }>);

    for (const sock of this.ctx.getWebSockets()) {
      if (sock === leavingWs) continue;
      const att = sock.deserializeAttachment() as PeerAttachment | null;
      if (!att?.joined || att.room !== room) continue;
      if (!att.guestMode) {
        this.trySend(sock, fullLeftJson);
      } else if (leavingWasHost) {
        this.trySend(sock, guestLeftJson);
      }
    }
  }

  private sendError(ws: WebSocket, room: string, code: string, message: string): void {
    const errMsg = {
      v: 1,
      type: "error",
      room,
      from: "broker",
      to: null,
      ts: Date.now(),
      payload: { code, message },
    };
    this.trySend(ws, JSON.stringify(errMsg));
  }

  private trySend(ws: WebSocket, data: string): boolean {
    try {
      ws.send(data);
      return true;
    } catch {
      return false;
    }
  }
}
