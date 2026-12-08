import {
  encodeControlMessage,
  parseControlMessage,
  decodeDataFrame,
  PROTOCOL_VERSION,
  RELAY_DAILY_LIMIT_MB,
  type ControlMessage,
  type DecodedDataFrame,
  type IceServerEntry,
  type PeerMetadata,
  type PeerOs,
  type SignalingMessage,
  type TurnCredentialsResponse,
} from "@klipdrop/protocol";
import type { ConnectionPath, PeerDevice } from "@klipdrop/ui";
import {
  generateNonce,
  isPeerTrusted,
  verifyHelloSignature,
  type LocalIdentity,
} from "./identity";
import {
  addRelayBytes,
  getDirectOnlyLargeFiles,
  getRelayRemainingMb,
} from "./relay-budget";

interface PeerSession {
  meta: PeerMetadata;
  pc: RTCPeerConnection;
  controlChannel: RTCDataChannel | null;
  dataChannel: RTCDataChannel | null;
  path: ConnectionPath;
  trusted: boolean;
  verified: boolean;
  isGuestPeer: boolean;
  pendingIce: RTCIceCandidateInit[];
  lastPairBytes: number;
  makingOffer: boolean;
}

export interface RtcManagerCallbacks {
  onPeersChanged: (peers: PeerDevice[]) => void;
  onPeerChannelsReady?: (peerId: string) => void;
  onControlMessage: (fromPeerId: string, meta: PeerMetadata, path: ConnectionPath, trusted: boolean, msg: ControlMessage) => void;
  onDataFrame: (fromPeerId: string, frame: DecodedDataFrame) => void;
  onNotice: (message: string) => void;
  onRelayBudgetChanged: (remainingMb: number, capMb: number) => void;
}

const DEFAULT_STUN: IceServerEntry[] = [{ urls: ["stun:stun.cloudflare.com:3478"] }];

export function resolveSignalingEndpoints(): { wsBase: string; httpBase: string } {
  const configured = (import.meta.env.VITE_SIGNALING_URL as string | undefined)?.trim();
  if (configured) {
    const clean = configured.replace(/\/+$/, "");
    const wsBase = clean.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
    const httpBase = clean.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
    return { wsBase, httpBase };
  }
  const rawHost = typeof window !== "undefined" ? window.location.hostname : "127.0.0.1";
  const host = !rawHost || rawHost === "tauri.localhost" ? "127.0.0.1" : rawHost;
  return {
    wsBase: `ws://${host}:8787`,
    httpBase: `http://${host}:8787`,
  };
}

function isRfc1918OrLocalIp(address: string | undefined): boolean {
  if (!address) return false;
  if (address.endsWith(".local")) return true;
  if (address === "127.0.0.1" || address === "::1") return true;
  if (/^10\./.test(address)) return true;
  if (/^192\.168\./.test(address)) return true;
  const match172 = /^172\.(\d+)\./.exec(address);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^(fc|fd|fe80)/i.test(address)) return true;
  return false;
}

function extractDtlsFingerprint(sdp: string | undefined): string {
  if (!sdp) return "none";
  const match = /a=fingerprint:\S+\s+([A-Fa-f0-9:]+)/.exec(sdp);
  return match?.[1]?.toUpperCase() ?? "none";
}

function stripTurnServers(servers: IceServerEntry[]): IceServerEntry[] {
  const result: IceServerEntry[] = [];
  for (const entry of servers) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    const filtered = urls.filter((u) => !/^turns?:/i.test(u));
    if (filtered.length > 0) {
      result.push({ urls: filtered });
    }
  }
  return result;
}

export class RtcManager {
  private readonly identity: LocalIdentity;
  private readonly callbacks: RtcManagerCallbacks;
  private readonly sessions = new Map<string, PeerSession>();

  private ws: WebSocket | null = null;
  private wsBase = "";
  private heartbeatTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private manuallyDisconnected = false;
  private statsTimer: number | null = null;
  private visibilityHandler: (() => void) | null = null;
  private onlineHandler: (() => void) | null = null;
  private roomCode = "";
  private localGuestMode = false;
  private hostGuestDropEnabled = false;
  private iceServers: IceServerEntry[] = DEFAULT_STUN;
  private relayCapMb = RELAY_DAILY_LIMIT_MB;

  constructor(identity: LocalIdentity, callbacks: RtcManagerCallbacks) {
    this.identity = identity;
    this.callbacks = callbacks;
  }

  getLocalDeviceId(): string {
    return this.identity.deviceId;
  }

  getRoomCode(): string {
    return this.roomCode;
  }

  setHostGuestDropEnabled(enabled: boolean): void {
    this.hostGuestDropEnabled = enabled;
    if (enabled) {
      for (const session of this.sessions.values()) {
        if (session.isGuestPeer) {
          this.sendControl(session.meta.peerId, {
            type: "guest_drop_mode",
            enabled: true,
            maxFiles: 50,
            maxTotalBytes: 536_870_912,
            clipboardVisible: false,
          });
        }
      }
    }
  }

  getPeerSessionInfo(peerId: string): {
    path: ConnectionPath;
    dataChannel: RTCDataChannel | null;
    controlChannel: RTCDataChannel | null;
    isGuestPeer: boolean;
    deviceName: string;
  } | null {
    const s = this.sessions.get(peerId);
    if (!s) return null;
    return {
      path: s.path,
      dataChannel: s.dataChannel,
      controlChannel: s.controlChannel,
      isGuestPeer: s.isGuestPeer,
      deviceName: s.meta.deviceName,
    };
  }

  getOpenPeerIds(): string[] {
    const ids: string[] = [];
    for (const [peerId, session] of this.sessions.entries()) {
      if (session.controlChannel?.readyState === "open") {
        ids.push(peerId);
      }
    }
    return ids;
  }

  updatePeerTrust(peerId: string, trusted: boolean): void {
    const session = this.sessions.get(peerId);
    if (!session) return;
    session.trusted = trusted;
    this.emitPeers();
  }

  async connect(roomCode: string, guestMode: boolean): Promise<void> {
    this.disconnect();
    this.manuallyDisconnected = false;
    this.reconnectAttempt = 0;
    this.roomCode = roomCode;
    this.localGuestMode = guestMode;

    const { wsBase, httpBase } = resolveSignalingEndpoints();
    this.wsBase = wsBase;
    await this.fetchIceServers(httpBase, roomCode);

    this.attachLifecycleListeners();
    this.openWebSocket();

    this.statsTimer = window.setInterval(() => {
      void this.pollStats();
    }, 1_000);
    this.emitPeers();
  }

  disconnect(): void {
    this.manuallyDisconnected = true;
    this.detachLifecycleListeners();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "Leaving room");
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    for (const peerId of Array.from(this.sessions.keys())) {
      this.closePeer(peerId);
    }
    this.emitPeers();
  }

  private openWebSocket(): void {
    if (this.manuallyDisconnected || !this.roomCode || !this.wsBase) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const wsUrl = `${this.wsBase}/ws?room=${encodeURIComponent(this.roomCode)}&peerId=${encodeURIComponent(
      this.identity.deviceId
    )}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.sendSignal({
        v: PROTOCOL_VERSION,
        type: "join_room",
        room: this.roomCode,
        from: this.identity.deviceId,
        to: null,
        ts: Date.now(),
        payload: {
          peerId: this.identity.deviceId,
          deviceName: this.identity.deviceName,
          os: this.identity.os,
          publicKey: this.identity.publicKeyB64Url,
          guestMode: this.localGuestMode,
        },
      });

      if (this.heartbeatTimer !== null) {
        window.clearInterval(this.heartbeatTimer);
      }
      this.heartbeatTimer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send("ping");
        }
      }, 25_000);
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      try {
        const msg = JSON.parse(event.data) as SignalingMessage;
        void this.handleSignal(msg);
      } catch {
        // Ignore malformed signaling frames
      }
    });

    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      if (this.heartbeatTimer !== null) {
        window.clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.ws = null;
      this.scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      // Let close handler drive JS backoff reconnect without page reload
    });
  }

  private scheduleReconnect(): void {
    if (this.manuallyDisconnected || this.reconnectTimer !== null) return;
    const delayMs = Math.min(8_000, 500 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 6);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.openWebSocket();
    }, delayMs);
  }

  private attachLifecycleListeners(): void {
    this.detachLifecycleListeners();
    if (typeof document !== "undefined") {
      this.visibilityHandler = () => {
        if (document.visibilityState === "visible" && !this.manuallyDisconnected) {
          if (this.reconnectTimer !== null) {
            window.clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          this.openWebSocket();
        }
      };
      document.addEventListener("visibilitychange", this.visibilityHandler);
    }
    if (typeof window !== "undefined") {
      this.onlineHandler = () => {
        if (!this.manuallyDisconnected) {
          if (this.reconnectTimer !== null) {
            window.clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          this.openWebSocket();
        }
      };
      window.addEventListener("online", this.onlineHandler);
    }
  }

  private detachLifecycleListeners(): void {
    if (this.visibilityHandler && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.onlineHandler && typeof window !== "undefined") {
      window.removeEventListener("online", this.onlineHandler);
      this.onlineHandler = null;
    }
  }

  sendControl(peerId: string, message: ControlMessage): boolean {
    const session = this.sessions.get(peerId);
    if (!session || session.controlChannel?.readyState !== "open") {
      return false;
    }
    session.controlChannel.send(encodeControlMessage(message));
    return true;
  }

  broadcastControl(message: ControlMessage, skipGuests = false): number {
    let sent = 0;
    const encoded = encodeControlMessage(message);
    for (const session of this.sessions.values()) {
      if (skipGuests && (session.isGuestPeer || this.hostGuestDropEnabled)) {
        if (session.isGuestPeer) continue;
      }
      if (session.controlChannel?.readyState === "open") {
        session.controlChannel.send(encoded);
        sent += 1;
      }
    }
    return sent;
  }

  private async fetchIceServers(httpBase: string, roomCode: string): Promise<void> {
    try {
      const res = await fetch(`${httpBase}/api/turn-credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ room: roomCode }),
      });
      if (!res.ok) {
        this.iceServers = DEFAULT_STUN;
        return;
      }
      const data = (await res.json()) as TurnCredentialsResponse;
      this.relayCapMb = data.relayCapMb || RELAY_DAILY_LIMIT_MB;
      const servers = Array.isArray(data.iceServers) && data.iceServers.length > 0
        ? data.iceServers
        : DEFAULT_STUN;
      this.iceServers = getDirectOnlyLargeFiles() ? stripTurnServers(servers) : servers;
      this.callbacks.onRelayBudgetChanged(
        getRelayRemainingMb(this.relayCapMb),
        this.relayCapMb
      );
    } catch {
      this.iceServers = DEFAULT_STUN;
    }
  }

  private sendSignal(msg: SignalingMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private async handleSignal(msg: SignalingMessage): Promise<void> {
    switch (msg.type) {
      case "peer_joined": {
        const selfJoined = msg.payload.peer.peerId === this.identity.deviceId;
        for (const peer of msg.payload.roster) {
          if (peer.peerId === this.identity.deviceId) continue;
          const existing = this.sessions.get(peer.peerId);
          const needsRefresh =
            existing &&
            (existing.pc.connectionState === "failed" ||
              existing.pc.connectionState === "closed" ||
              existing.pc.connectionState === "disconnected" ||
              (selfJoined &&
                (existing.controlChannel?.readyState !== "open" ||
                  existing.dataChannel?.readyState !== "open")));
          if (needsRefresh) {
            this.closePeer(peer.peerId);
          }
          if (!this.sessions.has(peer.peerId)) {
            await this.ensurePeerSession(peer);
          }
        }
        this.emitPeers();
        break;
      }
      case "peer_left": {
        this.closePeer(msg.payload.peerId);
        this.emitPeers();
        break;
      }
      case "sdp_offer": {
        const session = this.sessions.get(msg.from);
        if (!session) return;
        await session.pc.setRemoteDescription(msg.payload);
        await this.flushPendingIce(session);
        const answer = await session.pc.createAnswer();
        await session.pc.setLocalDescription(answer);
        if (session.pc.localDescription) {
          this.sendSignal({
            v: PROTOCOL_VERSION,
            type: "sdp_answer",
            room: this.roomCode,
            from: this.identity.deviceId,
            to: msg.from,
            ts: Date.now(),
            payload: { type: "answer", sdp: session.pc.localDescription.sdp },
          });
        }
        break;
      }
      case "sdp_answer": {
        const session = this.sessions.get(msg.from);
        if (!session) return;
        await session.pc.setRemoteDescription(msg.payload);
        await this.flushPendingIce(session);
        break;
      }
      case "ice_candidate": {
        const session = this.sessions.get(msg.from);
        if (!session) return;
        if (session.pc.remoteDescription) {
          await session.pc.addIceCandidate(msg.payload).catch(() => {});
        } else {
          session.pendingIce.push(msg.payload);
        }
        break;
      }
      case "error": {
        this.callbacks.onNotice(msg.payload.message);
        break;
      }
    }
  }

  private async ensurePeerSession(meta: PeerMetadata): Promise<void> {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers as RTCIceServer[],
    });

    const session: PeerSession = {
      meta,
      pc,
      controlChannel: null,
      dataChannel: null,
      path: "p2p",
      trusted: isPeerTrusted(meta.publicKey),
      verified: false,
      isGuestPeer: meta.guestMode,
      pendingIce: [],
      lastPairBytes: 0,
      makingOffer: false,
    };
    this.sessions.set(meta.peerId, session);

    pc.addEventListener("icecandidate", (event) => {
      if (!event.candidate) return;
      this.sendSignal({
        v: PROTOCOL_VERSION,
        type: "ice_candidate",
        room: this.roomCode,
        from: this.identity.deviceId,
        to: meta.peerId,
        ts: Date.now(),
        payload: {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
          usernameFragment: event.candidate.usernameFragment,
        },
      });
    });

    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.closePeer(meta.peerId);
        this.emitPeers();
      } else if (pc.connectionState === "connected") {
        void this.pollStats();
      }
    });

    pc.addEventListener("datachannel", (event) => {
      this.attachDataChannel(session, event.channel);
    });

    // Offerer Glare Tie-Breaker per PROTOCOL.md §1
    if (this.identity.deviceId < meta.peerId) {
      const control = pc.createDataChannel("control", { ordered: true });
      const data = pc.createDataChannel("data", { ordered: true });
      this.attachDataChannel(session, control);
      this.attachDataChannel(session, data);

      session.makingOffer = true;
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (pc.localDescription) {
          this.sendSignal({
            v: PROTOCOL_VERSION,
            type: "sdp_offer",
            room: this.roomCode,
            from: this.identity.deviceId,
            to: meta.peerId,
            ts: Date.now(),
            payload: { type: "offer", sdp: pc.localDescription.sdp },
          });
        }
      } finally {
        session.makingOffer = false;
      }
    }
  }

  private attachDataChannel(session: PeerSession, channel: RTCDataChannel): void {
    if (channel.label === "control") {
      session.controlChannel = channel;
      channel.addEventListener("open", () => {
        void this.sendHello(session);
      });
      channel.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        try {
          const msg = parseControlMessage(event.data);
          void this.handleControlMessage(session, msg);
        } catch {
          // Ignore invalid control frames
        }
      });
    } else if (channel.label === "data") {
      channel.binaryType = "arraybuffer";
      session.dataChannel = channel;
      channel.addEventListener("open", () => {
        this.maybeNotifyPeerReady(session);
      });
      channel.addEventListener("message", (event) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        try {
          const frame = decodeDataFrame(event.data);
          this.callbacks.onDataFrame(session.meta.peerId, frame);
        } catch {
          // Drop malformed binary frames
        }
      });
    }
  }

  private maybeNotifyPeerReady(session: PeerSession): void {
    if (
      session.verified &&
      session.controlChannel?.readyState === "open" &&
      session.dataChannel?.readyState === "open"
    ) {
      this.callbacks.onPeerChannelsReady?.(session.meta.peerId);
    }
  }

  private async sendHello(session: PeerSession): Promise<void> {
    const localFp = extractDtlsFingerprint(session.pc.localDescription?.sdp);
    const remoteFp = extractDtlsFingerprint(session.pc.remoteDescription?.sdp);
    const nonce = generateNonce();
    const signingInput = `klipdrop-v1:${localFp}:${remoteFp}:${nonce}`;
    const sig = await this.identity.signHelloPayload(signingInput);

    this.sendControl(session.meta.peerId, {
      type: "hello",
      v: PROTOCOL_VERSION,
      deviceId: this.identity.deviceId,
      deviceName: this.identity.deviceName,
      os: this.identity.os,
      publicKey: this.identity.publicKeyB64Url,
      nonce,
      sig,
      trusted: session.trusted,
    });

    if (!this.localGuestMode && (session.isGuestPeer || this.hostGuestDropEnabled)) {
      this.sendControl(session.meta.peerId, {
        type: "guest_drop_mode",
        enabled: true,
        maxFiles: 50,
        maxTotalBytes: 536_870_912,
        clipboardVisible: false,
      });
    }
  }

  private async handleControlMessage(session: PeerSession, msg: ControlMessage): Promise<void> {
    if (msg.type === "hello") {
      const localFp = extractDtlsFingerprint(session.pc.localDescription?.sdp);
      const remoteFp = extractDtlsFingerprint(session.pc.remoteDescription?.sdp);
      const expected = `klipdrop-v1:${remoteFp}:${localFp}:${msg.nonce}`;
      const ok = await verifyHelloSignature(msg.publicKey, msg.sig, expected);
      session.verified = ok;
      session.meta = {
        ...session.meta,
        deviceName: msg.deviceName,
        os: msg.os as PeerOs,
        publicKey: msg.publicKey,
      };
      session.trusted = isPeerTrusted(msg.publicKey);
      this.emitPeers();
      this.maybeNotifyPeerReady(session);
      return;
    }

    if (!session.verified) {
      return;
    }

    this.callbacks.onControlMessage(
      session.meta.peerId,
      session.meta,
      session.path,
      session.trusted,
      msg
    );
  }

  private async flushPendingIce(session: PeerSession): Promise<void> {
    while (session.pendingIce.length > 0) {
      const cand = session.pendingIce.shift();
      if (cand) {
        await session.pc.addIceCandidate(cand).catch(() => {});
      }
    }
  }

  private async pollStats(): Promise<void> {
    let anyChanged = false;
    let relayDeltaTotal = 0;

    for (const session of this.sessions.values()) {
      if (session.pc.connectionState === "closed") continue;
      try {
        const stats = await session.pc.getStats();
        let selectedPair: Record<string, unknown> | undefined;
        let selectedPairId: string | undefined;

        stats.forEach((report) => {
          const rec = report as unknown as Record<string, unknown>;
          if (rec.type === "transport" && typeof rec.selectedCandidatePairId === "string") {
            selectedPairId = rec.selectedCandidatePairId;
          }
        });

        if (selectedPairId) {
          selectedPair = stats.get(selectedPairId) as unknown as Record<string, unknown> | undefined;
        }
        if (!selectedPair) {
          stats.forEach((report) => {
            const rec = report as unknown as Record<string, unknown>;
            if (
              rec.type === "candidate-pair" &&
              (rec.selected === true || rec.nominated === true || rec.state === "succeeded")
            ) {
              selectedPair = rec;
            }
          });
        }

        if (!selectedPair) continue;

        const localCand = stats.get(String(selectedPair.localCandidateId ?? "")) as
          | Record<string, unknown>
          | undefined;
        const remoteCand = stats.get(String(selectedPair.remoteCandidateId ?? "")) as
          | Record<string, unknown>
          | undefined;

        const localType = String(localCand?.candidateType ?? "");
        const remoteType = String(remoteCand?.candidateType ?? "");
        const localAddr = String(localCand?.address ?? localCand?.ip ?? "");
        const remoteAddr = String(remoteCand?.address ?? remoteCand?.ip ?? "");

        let nextPath: ConnectionPath = "p2p";
        if (localType === "relay" || remoteType === "relay") {
          nextPath = "relay";
        } else if (
          (localType === "host" && remoteType === "host") ||
          (isRfc1918OrLocalIp(localAddr) && isRfc1918OrLocalIp(remoteAddr))
        ) {
          nextPath = "lan";
        }

        if (session.path !== nextPath) {
          session.path = nextPath;
          anyChanged = true;
        }

        if (nextPath === "relay") {
          const totalBytes =
            Number(selectedPair.bytesSent ?? 0) + Number(selectedPair.bytesReceived ?? 0);
          if (session.lastPairBytes > 0 && totalBytes > session.lastPairBytes) {
            relayDeltaTotal += totalBytes - session.lastPairBytes;
          }
          session.lastPairBytes = totalBytes;
        }
      } catch {
        // Ignore transient getStats failures during teardown
      }
    }

    if (relayDeltaTotal > 0) {
      addRelayBytes(relayDeltaTotal);
      this.callbacks.onRelayBudgetChanged(
        getRelayRemainingMb(this.relayCapMb),
        this.relayCapMb
      );
      anyChanged = true;
    }

    if (anyChanged) {
      this.emitPeers();
    }
  }

  private closePeer(peerId: string): void {
    const session = this.sessions.get(peerId);
    if (!session) return;
    try {
      session.controlChannel?.close();
      session.dataChannel?.close();
      session.pc.close();
    } catch {
      // Ignore teardown errors
    }
    this.sessions.delete(peerId);
  }

  private emitPeers(): void {
    const remainingMb = getRelayRemainingMb(this.relayCapMb);
    const list: PeerDevice[] = [
      {
        id: this.identity.deviceId,
        name: this.identity.deviceName,
        os: this.identity.os,
        path: "lan",
        isThisDevice: true,
        trusted: true,
      },
    ];

    for (const session of this.sessions.values()) {
      list.push({
        id: session.meta.peerId,
        name: session.meta.deviceName,
        os: session.meta.os,
        path: session.path,
        trusted: session.trusted,
        ...(session.path === "relay"
          ? { relayRemainingMb: remainingMb, relayCapMb: this.relayCapMb }
          : {}),
      });
    }

    this.callbacks.onPeersChanged(list);
  }
}
