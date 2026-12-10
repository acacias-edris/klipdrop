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
  setPeerTrusted,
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

function reconnectTokenStorageKey(room: string, peerId: string): string {
  return `klipdrop_reconnect_${room}_${peerId}`;
}

function loadStoredReconnectToken(room: string, peerId: string): string | null {
  if (typeof window === "undefined" || !room || !peerId) return null;
  try {
    const token = window.sessionStorage.getItem(reconnectTokenStorageKey(room, peerId));
    return token && token.trim().length > 0 ? token.trim() : null;
  } catch {
    return null;
  }
}

function saveStoredReconnectToken(room: string, peerId: string, token: string): void {
  if (typeof window === "undefined" || !room || !peerId || !token) return;
  try {
    window.sessionStorage.setItem(reconnectTokenStorageKey(room, peerId), token);
  } catch {
    // Ignore storage errors in restricted browsing contexts
  }
}

export function resolveSignalingEndpoints(): { wsBase: string; httpBase: string } {
  const rawHost = typeof window !== "undefined" ? window.location.hostname : "127.0.0.1";
  const host = !rawHost || rawHost === "tauri.localhost" ? "127.0.0.1" : rawHost;
  const configured = (import.meta.env.VITE_SIGNALING_URL as string | undefined)?.trim();

  if (configured) {
    const clean = configured.replace(/\/+$/, "");
    const repaired = clean.startsWith(":")
      ? `ws://${host}${clean}`
      : clean.replace(/^(wss?|https?):\/\/:/i, `$1://${host}:`);

    try {
      const parsed = new URL(repaired);
      if (parsed.hostname) {
        const base = `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`.replace(
          /\/+$/,
          ""
        );
        return {
          wsBase: base.replace(/^https:/, "wss:").replace(/^http:/, "ws:"),
          httpBase: base.replace(/^wss:/, "https:").replace(/^ws:/, "http:"),
        };
      }
    } catch {
      // Fall back to current origin host when VITE_SIGNALING_URL is malformed.
    }
  }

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
  private pageHideHandler: (() => void) | null = null;
  private pageShowHandler: ((event: PageTransitionEvent) => void) | null = null;
  private roomCode = "";
  private localGuestMode = false;
  private hostGuestDropEnabled = false;
  private iceServers: IceServerEntry[] = DEFAULT_STUN;
  private relayCapMb = RELAY_DAILY_LIMIT_MB;
  private turnRefreshTimer: number | null = null;
  private turnRequestedForRoom = false;
  private turnPendingResolvers: Array<() => void> = [];
  private resumeToken: string | null = null;
  private signalQueue: Promise<void> = Promise.resolve();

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
        if (!session.trusted) {
          session.isGuestPeer = true;
        }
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
      this.emitPeers();
    }
  }

  isPeerGuest(peerId: string): boolean {
    const s = this.sessions.get(peerId);
    if (!s) return this.hostGuestDropEnabled;
    return s.isGuestPeer || (this.hostGuestDropEnabled && !s.trusted);
  }

  getPeerPublicKey(peerId: string): string | null {
    return this.sessions.get(peerId)?.meta.publicKey ?? null;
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
    if (!session || this.localGuestMode || session.isGuestPeer) return;
    if (trusted && this.hostGuestDropEnabled && !session.trusted) {
      return;
    }
    if (session.meta.publicKey) {
      setPeerTrusted(session.meta.publicKey, peerId, session.meta.deviceName, trusted);
    }
    session.trusted = trusted;
    this.emitPeers();
  }

  async connect(roomCode: string, guestMode: boolean): Promise<void> {
    this.disconnect();
    this.manuallyDisconnected = false;
    this.reconnectAttempt = 0;
    this.roomCode = roomCode;
    this.localGuestMode = guestMode;
    this.turnRequestedForRoom = false;
    this.resumeToken = loadStoredReconnectToken(roomCode, this.identity.deviceId);
    this.signalQueue = Promise.resolve();
    this.clearTurnTimers();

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
    this.clearTurnTimers();
    this.turnRequestedForRoom = false;
    this.resumeToken = null;
    this.signalQueue = Promise.resolve();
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

    const guestSuffix = this.localGuestMode ? "&guest=1" : "";
    const resumeSuffix = this.resumeToken
      ? `&resumeToken=${encodeURIComponent(this.resumeToken)}`
      : "";
    const wsUrl = `${this.wsBase}/ws?room=${encodeURIComponent(this.roomCode)}&peerId=${encodeURIComponent(
      this.identity.deviceId
    )}${guestSuffix}${resumeSuffix}`;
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
      if (this.ws !== ws) return;
      if (typeof event.data !== "string" || event.data === "pong") return;
      try {
        const msg = JSON.parse(event.data) as SignalingMessage;
        if (msg.type === "welcome") {
          if (msg.payload?.resumeToken) {
            this.resumeToken = msg.payload.resumeToken;
            saveStoredReconnectToken(
              this.roomCode,
              this.identity.deviceId,
              msg.payload.resumeToken
            );
          }
          return;
        }
        if (msg.type === "turn_credentials") {
          this.applyTurnCredentials(msg.payload);
          return;
        }
        if (msg.type === "error") {
          if (
            msg.payload.code === "turn_denied" ||
            msg.payload.code === "turn_rate_limited" ||
            msg.payload.code === "turn_unavailable"
          ) {
            while (this.turnPendingResolvers.length > 0) {
              const resolve = this.turnPendingResolvers.shift();
              resolve?.();
            }
          }
          this.callbacks.onNotice(msg.payload.message);
          return;
        }
        this.signalQueue = this.signalQueue
          .then(async () => {
            if (this.ws !== ws || this.manuallyDisconnected) return;
            await this.handleSignal(msg);
          })
          .catch(() => {
            // Keep signaling queue alive after transient errors
          });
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

      this.pageHideHandler = () => {
        this.manuallyDisconnected = true;
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        if (this.heartbeatTimer !== null) {
          window.clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (
          this.ws &&
          (this.ws.readyState === WebSocket.OPEN ||
            this.ws.readyState === WebSocket.CONNECTING)
        ) {
          try {
            this.ws.close(1000, "Page refresh");
          } catch {
            // Ignore close errors during page unload
          }
        }
      };
      window.addEventListener("pagehide", this.pageHideHandler);
      window.addEventListener("beforeunload", this.pageHideHandler);

      this.pageShowHandler = (event: PageTransitionEvent) => {
        if (event.persisted && this.roomCode) {
          this.manuallyDisconnected = false;
          this.openWebSocket();
        }
      };
      window.addEventListener("pageshow", this.pageShowHandler);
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
    if (this.pageHideHandler && typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.pageHideHandler);
      window.removeEventListener("beforeunload", this.pageHideHandler);
      this.pageHideHandler = null;
    }
    if (this.pageShowHandler && typeof window !== "undefined") {
      window.removeEventListener("pageshow", this.pageShowHandler);
      this.pageShowHandler = null;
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
      if (skipGuests && (session.isGuestPeer || (this.hostGuestDropEnabled && !session.trusted))) {
        continue;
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

  private clearTurnTimers(): void {
    if (this.turnRefreshTimer !== null) {
      window.clearTimeout(this.turnRefreshTimer);
      this.turnRefreshTimer = null;
    }
    while (this.turnPendingResolvers.length > 0) {
      const resolve = this.turnPendingResolvers.shift();
      resolve?.();
    }
  }

  private hasTurnServer(servers: IceServerEntry[]): boolean {
    return servers.some((entry) => {
      const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
      return urls.some((u) => /^turns?:/i.test(u));
    });
  }

  private sendTurnRequest(): void {
    if (this.manuallyDisconnected || !this.roomCode || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.sendSignal({
      v: PROTOCOL_VERSION,
      type: "turn_request",
      room: this.roomCode,
      from: this.identity.deviceId,
      to: null,
      ts: Date.now(),
      payload: {},
    });
  }

  private async requestTurnCredentialsAndWait(timeoutMs = 1500): Promise<void> {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.turnRequestedForRoom = true;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve();
      };
      const timer = window.setTimeout(done, timeoutMs);
      this.turnPendingResolvers.push(done);
      this.sendTurnRequest();
    });
  }

  private applyTurnCredentials(payload: TurnCredentialsResponse): void {
    while (this.turnPendingResolvers.length > 0) {
      const resolve = this.turnPendingResolvers.shift();
      resolve?.();
    }

    this.relayCapMb = payload.relayCapMb || RELAY_DAILY_LIMIT_MB;
    const rawServers =
      Array.isArray(payload.iceServers) && payload.iceServers.length > 0
        ? payload.iceServers
        : DEFAULT_STUN;
    const blockTurn =
      getDirectOnlyLargeFiles() || getRelayRemainingMb(this.relayCapMb) <= 0;
    const effective = blockTurn ? stripTurnServers(rawServers) : rawServers;
    this.iceServers = effective.length > 0 ? effective : DEFAULT_STUN;

    for (const session of this.sessions.values()) {
      try {
        session.pc.setConfiguration({
          iceServers: this.iceServers as RTCIceServer[],
        });
      } catch {
        // Ignore if peer connection is already closing
      }
    }

    if (this.turnRefreshTimer !== null) {
      window.clearTimeout(this.turnRefreshTimer);
      this.turnRefreshTimer = null;
    }

    if (this.hasTurnServer(this.iceServers) && !this.manuallyDisconnected) {
      const ttlSec = typeof payload.ttl === "number" && payload.ttl > 0 ? payload.ttl : 600;
      const refreshMs = Math.max(15, Math.floor(ttlSec * 0.8)) * 1000;
      this.turnRefreshTimer = window.setTimeout(() => {
        this.turnRefreshTimer = null;
        this.sendTurnRequest();
      }, refreshMs);
    }

    this.callbacks.onRelayBudgetChanged(
      getRelayRemainingMb(this.relayCapMb),
      this.relayCapMb
    );
  }

  private async handleSignal(msg: SignalingMessage): Promise<void> {
    switch (msg.type) {
      case "welcome": {
        if (msg.payload?.resumeToken) {
          this.resumeToken = msg.payload.resumeToken;
          saveStoredReconnectToken(
            this.roomCode,
            this.identity.deviceId,
            msg.payload.resumeToken
          );
        }
        break;
      }
      case "peer_joined": {
        const joinedId = msg.payload.peer.peerId;
        const selfJoined = joinedId === this.identity.deviceId;
        if (
          msg.payload.roster.length >= 2 &&
          !this.turnRequestedForRoom &&
          !getDirectOnlyLargeFiles() &&
          getRelayRemainingMb(this.relayCapMb) > 0
        ) {
          await this.requestTurnCredentialsAndWait(1500);
        }
        for (const peer of msg.payload.roster) {
          if (peer.peerId === this.identity.deviceId) continue;
          const existing = this.sessions.get(peer.peerId);
          const peerRejoined = joinedId === peer.peerId;
          const needsRefresh =
            existing &&
            (peerRejoined ||
              selfJoined ||
              existing.pc.connectionState === "failed" ||
              existing.pc.connectionState === "closed" ||
              existing.pc.connectionState === "disconnected");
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
      case "turn_credentials": {
        this.applyTurnCredentials(msg.payload);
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
        if (this.sessions.get(msg.from) !== session) return;
        await this.flushPendingIce(session);
        const answer = await session.pc.createAnswer();
        if (this.sessions.get(msg.from) !== session) return;
        await session.pc.setLocalDescription(answer);
        if (this.sessions.get(msg.from) !== session) return;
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
        if (this.sessions.get(msg.from) !== session) return;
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
        if (
          msg.payload.code === "turn_denied" ||
          msg.payload.code === "turn_rate_limited" ||
          msg.payload.code === "turn_unavailable"
        ) {
          while (this.turnPendingResolvers.length > 0) {
            const resolve = this.turnPendingResolvers.shift();
            resolve?.();
          }
        }
        this.callbacks.onNotice(msg.payload.message);
        break;
      }
    }
  }

  private async ensurePeerSession(meta: PeerMetadata): Promise<void> {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers as RTCIceServer[],
    });

    const initialTrusted =
      !this.localGuestMode && !meta.guestMode && isPeerTrusted(meta.publicKey);
    const isGuestPeer = meta.guestMode || (this.hostGuestDropEnabled && !initialTrusted);
    const session: PeerSession = {
      meta,
      pc,
      controlChannel: null,
      dataChannel: null,
      path: "p2p",
      trusted: isGuestPeer ? false : initialTrusted,
      verified: false,
      isGuestPeer,
      pendingIce: [],
      lastPairBytes: 0,
      makingOffer: false,
    };
    this.sessions.set(meta.peerId, session);

    pc.addEventListener("icecandidate", (event) => {
      if (!event.candidate || this.sessions.get(meta.peerId) !== session) return;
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
      if (this.sessions.get(meta.peerId) !== session) return;
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.closePeer(meta.peerId);
        this.emitPeers();
      } else if (pc.connectionState === "connected") {
        void this.pollStats();
      }
    });

    pc.addEventListener("datachannel", (event) => {
      if (this.sessions.get(meta.peerId) !== session) return;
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
        if (this.sessions.get(meta.peerId) !== session) return;
        await pc.setLocalDescription(offer);
        if (this.sessions.get(meta.peerId) !== session) return;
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
        if (this.sessions.get(session.meta.peerId) !== session) return;
        void this.sendHello(session);
      });
      channel.addEventListener("message", (event) => {
        if (this.sessions.get(session.meta.peerId) !== session) return;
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
        if (this.sessions.get(session.meta.peerId) !== session) return;
        this.maybeNotifyPeerReady(session);
      });
      channel.addEventListener("message", (event) => {
        if (this.sessions.get(session.meta.peerId) !== session) return;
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
      const inStore =
        !this.localGuestMode && !session.isGuestPeer && isPeerTrusted(msg.publicKey);
      if (this.hostGuestDropEnabled && !inStore) {
        session.isGuestPeer = true;
      }
      session.trusted = !session.isGuestPeer && ok && inStore;
      if (!this.localGuestMode && session.isGuestPeer) {
        this.sendControl(session.meta.peerId, {
          type: "guest_drop_mode",
          enabled: true,
          maxFiles: 50,
          maxTotalBytes: 536_870_912,
          clipboardVisible: false,
        });
      }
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
    this.sessions.delete(peerId);
    try {
      session.controlChannel?.close();
      session.dataChannel?.close();
      session.pc.close();
    } catch {
      // Ignore teardown errors
    }
  }

  private emitPeers(): void {
    const remainingMb = getRelayRemainingMb(this.relayCapMb);
    const list: PeerDevice[] = [
      {
        id: this.identity.deviceId,
        name: this.identity.deviceName,
        os: this.identity.os,
        path: "local",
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
        isGuest: session.isGuestPeer,
        trusted: session.trusted,
        ...(session.path === "relay"
          ? { relayRemainingMb: remainingMb, relayCapMb: this.relayCapMb }
          : {}),
      });
    }

    this.callbacks.onPeersChanged(list);
  }
}
