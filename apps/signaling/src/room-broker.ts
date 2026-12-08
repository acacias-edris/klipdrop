import { DurableObject } from "cloudflare:workers";
import {
  isValidPeerId,
  isValidRoomCode,
  MAX_PEERS_PER_ROOM,
  MAX_SIGNALING_BYTES,
  parseClientSignalingMessage,
} from "./protocol";
import type { Env, PeerAttachment, PeerInfo, SignalingEnvelope } from "./types";

const textEncoder = new TextEncoder();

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
  } catch {
    // Socket may already be closed
  }
}

export class RoomBroker extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Synchronous SQLite init (idempotent across hibernation wakes)
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // Respond to "ping" heartbeats without waking the hibernated isolate
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    const url = new URL(request.url);
    const room = url.searchParams.get("room");
    const peerId = url.searchParams.get("peerId");

    if (!isValidRoomCode(room)) {
      return new Response("Invalid room code", { status: 400 });
    }
    if (!isValidPeerId(peerId)) {
      return new Response("Invalid peerId", { status: 400 });
    }

    // Replace any stale socket from the same peerId before enforcing capacity
    const staleSockets = this.ctx.getWebSockets(peerId);
    for (const oldWs of staleSockets) {
      const oldAtt = oldWs.deserializeAttachment() as PeerAttachment | null;
      if (oldAtt) {
        oldWs.serializeAttachment({ ...oldAtt, joined: false } satisfies PeerAttachment);
      }
      safeCloseSocket(oldWs, 1000, "Replaced by new connection");
    }

    const activeCount = this.ctx
      .getWebSockets()
      .filter((sock) => !staleSockets.includes(sock)).length;

    if (activeCount >= MAX_PEERS_PER_ROOM) {
      return new Response("Room is full (max 8 peers)", { status: 403 });
    }

    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO room_meta (key, value) VALUES (?, ?)",
      "room",
      room
    );

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    const initialAttachment: PeerAttachment = {
      peerId,
      room,
      deviceName: null,
      os: null,
      publicKey: null,
      guestMode: false,
      joined: false,
    };

    // Hibernation API: do NOT call server.accept()
    this.ctx.acceptWebSocket(server, [peerId]);
    server.serializeAttachment(initialAttachment);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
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
      return;
    }

    if (typeof message !== "string") {
      safeCloseSocket(ws, 1003, "Binary frames are not supported");
      return;
    }

    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (!attachment) {
      safeCloseSocket(ws, 1011, "Missing peer metadata");
      return;
    }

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
      const updated: PeerAttachment = {
        peerId: attachment.peerId,
        room: attachment.room,
        deviceName: peer.deviceName,
        os: peer.os,
        publicKey: peer.publicKey,
        guestMode: peer.guestMode,
        joined: true,
      };
      ws.serializeAttachment(updated);

      const roster = this.collectRoster();
      const joinedMsg: SignalingEnvelope<
        "peer_joined",
        { peer: PeerInfo; roster: PeerInfo[] }
      > = {
        v: 1,
        type: "peer_joined",
        room: attachment.room,
        from: "broker",
        to: null,
        ts: Date.now(),
        payload: { peer, roster },
      };

      const serialized = JSON.stringify(joinedMsg);
      for (const sock of this.ctx.getWebSockets()) {
        const sockAtt = sock.deserializeAttachment() as PeerAttachment | null;
        if (sockAtt?.joined && sockAtt.room === attachment.room) {
          this.trySend(sock, serialized);
        }
      }
      return;
    }

    // sdp_offer, sdp_answer, ice_candidate require completed join_room
    if (!attachment.joined) {
      this.sendError(ws, attachment.room, "not_joined", "Must send join_room first");
      return;
    }

    const targetPeerId = envelope.to;
    if (!targetPeerId) {
      this.sendError(ws, attachment.room, "invalid_target", "Missing target peerId");
      return;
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
    const att = ws.deserializeAttachment() as PeerAttachment | null;
    if (att) {
      ws.serializeAttachment({ ...att, joined: false } satisfies PeerAttachment);
    }
    safeCloseSocket(ws, code, reason || "Closed");
    if (att?.joined) {
      this.broadcastPeerLeft(att.room, att.peerId, ws);
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as PeerAttachment | null;
    if (att) {
      ws.serializeAttachment({ ...att, joined: false } satisfies PeerAttachment);
    }
    safeCloseSocket(ws, 1011, "WebSocket error");
    if (att?.joined) {
      this.broadcastPeerLeft(att.room, att.peerId, ws);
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
    const roster = this.collectRoster(leavingWs);
    const leftMsg: SignalingEnvelope<
      "peer_left",
      { peerId: string; roster: PeerInfo[] }
    > = {
      v: 1,
      type: "peer_left",
      room,
      from: "broker",
      to: null,
      ts: Date.now(),
      payload: { peerId, roster },
    };
    const serialized = JSON.stringify(leftMsg);
    for (const sock of this.ctx.getWebSockets()) {
      if (sock === leavingWs) continue;
      const att = sock.deserializeAttachment() as PeerAttachment | null;
      if (att?.joined && att.room === room) {
        this.trySend(sock, serialized);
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
