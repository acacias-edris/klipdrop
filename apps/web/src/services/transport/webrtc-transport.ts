import { safeRandomUUID, type ClipboardKind, type ControlMessage } from "@klipdrop/protocol";
import type { ClipboardItem, DuplicatePolicy } from "@klipdrop/ui";
import { getOrCreateIdentity, setPeerTrusted } from "../identity";
import { setDirectOnlyLargeFiles as persistDirectOnlyLargeFiles } from "../relay-budget";
import { RtcManager } from "../rtc-manager";
import { sha256TextHex } from "../sha256";
import { formatBytes, TransferEngine } from "../transfer-engine";
import type { TransportAdapter, TransportCallbacks } from "./types";

export class WebRtcTransport implements TransportAdapter {
  readonly kind = "webrtc" as const;
  readonly canPickDirectory =
    typeof window !== "undefined" && "showDirectoryPicker" in window;

  private readonly callbacks: TransportCallbacks;
  private rtc: RtcManager | null = null;
  private engine: TransferEngine | null = null;
  private clipboardPaused = false;
  private guestModeActive = false;
  private readonly sensitiveTexts = new Map<string, { text: string; expiresAt: number }>();

  constructor(callbacks: TransportCallbacks, initiallyPaused = false) {
    this.callbacks = callbacks;
    this.clipboardPaused = initiallyPaused;
  }

  async start(roomCode: string, guestMode: boolean): Promise<void> {
    this.guestModeActive = guestMode;
    const identity = await getOrCreateIdentity(guestMode);
    this.callbacks.onIdentityReady({
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      os: identity.os,
      publicKeyB64Url: identity.publicKeyB64Url,
    });

    let engine: TransferEngine;
    const rtc = new RtcManager(identity, {
      onPeersChanged: (nextPeers) => this.callbacks.onPeersChanged(nextPeers),
      onPeerChannelsReady: (peerId) => {
        engine.flushPendingFiles(peerId);
      },
      onControlMessage: (fromPeerId, meta, path, trusted, msg: ControlMessage) => {
        if (msg.type === "guest_drop_mode") {
          if (msg.enabled && !msg.clipboardVisible) {
            this.guestModeActive = true;
          }
          this.callbacks.onGuestDropModeUpdated(msg.enabled, msg.clipboardVisible);
          return;
        }
        if (msg.type === "clipboard_item") {
          if (
            this.clipboardPaused ||
            this.guestModeActive ||
            !trusted ||
            this.rtc?.isPeerGuest(fromPeerId)
          ) {
            return;
          }
          if (msg.kind === "image") {
            engine.handleControlMessage(fromPeerId, meta.deviceName, path, msg);
            return;
          }
          if (msg.sensitive) {
            this.sensitiveTexts.set(msg.itemId, {
              text: msg.text ?? "",
              expiresAt: Date.now() + 60_000,
            });
          }
          const nextClip: ClipboardItem = {
            id: msg.itemId,
            kind: msg.kind,
            content: msg.sensitive ? "" : (msg.text ?? ""),
            sourceDevice: meta.deviceName,
            sourcePath: path,
            relativeTime: "Just now",
            sensitive: msg.sensitive,
            masked: msg.sensitive,
            ...(msg.sensitive ? { expiresAt: Date.now() + 60_000 } : {}),
          };
          this.callbacks.onClipboardItem(nextClip);
          return;
        }
        engine.handleControlMessage(fromPeerId, meta.deviceName, path, msg);
      },
      onDataFrame: (fromPeerId, frame) => {
        engine.handleDataFrame(fromPeerId, frame);
      },
      onNotice: (message) => this.callbacks.onNotice(message),
      onRelayBudgetChanged: (remaining, cap) =>
        this.callbacks.onRelayBudgetChanged(remaining, cap),
    });

    engine = new TransferEngine(rtc, {
      onTransferUpsert: (item) => this.callbacks.onTransferUpsert(item),
      onInlineImageReceived: (_fromPeerId, deviceName, path, blob) => {
        if (this.clipboardPaused || this.guestModeActive) return;
        const previewUrl = URL.createObjectURL(blob);
        this.callbacks.onClipboardItem({
          id: `clip-img-${Date.now()}`,
          kind: "image",
          content: `screenshot_${new Date().toISOString().slice(11, 19).replace(/:/g, "")}.png`,
          imageCaption: `From ${deviceName}`,
          imageSizeLabel: formatBytes(blob.size),
          imagePreviewUrl: previewUrl,
          sourceDevice: deviceName,
          sourcePath: path,
          relativeTime: "Just now",
        });
      },
      onPendingQueueChanged: (count) => this.callbacks.onPendingQueueChanged(count),
      onError: (message) => this.callbacks.onError(message),
      onNotice: (message) => this.callbacks.onNotice(message),
    });

    this.rtc = rtc;
    this.engine = engine;
    await rtc.connect(roomCode, guestMode);
    this.callbacks.onRoomReady(roomCode);
  }

  async joinRoom(roomCode: string, guestMode: boolean): Promise<void> {
    this.disconnect();
    await this.start(roomCode, guestMode);
  }

  disconnect(): void {
    this.rtc?.disconnect();
    this.rtc = null;
    this.engine = null;
    this.sensitiveTexts.clear();
  }

  async sendTextClip(
    text: string,
    kind: ClipboardKind,
    sensitive: boolean,
    itemIdArg?: string
  ): Promise<boolean> {
    if (!this.rtc) return false;
    const itemId = itemIdArg || safeRandomUUID();
    if (sensitive) {
      this.sensitiveTexts.set(itemId, {
        text,
        expiresAt: Date.now() + 60_000,
      });
    }
    const byteLength = new TextEncoder().encode(text).byteLength;
    this.rtc.broadcastControl(
      {
        type: "clipboard_item",
        itemId,
        kind,
        mime: "text/plain",
        text,
        imageTransferId: null,
        byteLength,
        sha256: sha256TextHex(text),
        sensitive,
        createdAt: Date.now(),
      },
      true
    );
    return true;
  }

  async copyItem(itemId: string): Promise<void> {
    const text = await this.revealSensitiveItem(itemId);
    if (text && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
  }

  async revealSensitiveItem(itemId: string): Promise<string | null> {
    const now = Date.now();
    for (const [key, entry] of this.sensitiveTexts.entries()) {
      if (entry.expiresAt <= now) {
        this.sensitiveTexts.delete(key);
      }
    }
    return this.sensitiveTexts.get(itemId)?.text ?? null;
  }

  async sendImageClip(blob: Blob, mime: string): Promise<number> {
    if (!this.engine) return 0;
    return this.engine.sendInlineImage(blob, mime);
  }

  async sendFiles(peerId: string, files: File[]): Promise<void> {
    if (!this.engine) {
      throw new Error("Transfer engine is still initializing");
    }
    await this.engine.sendFiles(peerId, files);
  }

  cancelTransfer(uiTransferId: string): void {
    this.engine?.cancelTransfer(uiTransferId);
  }

  setDefaultPolicy(policy: DuplicatePolicy): void {
    this.engine?.setDefaultPolicy(policy);
  }

  updateTransferPolicy(uiTransferId: string, policy: DuplicatePolicy): void {
    this.engine?.updatePolicyForTransfer(uiTransferId, policy);
  }

  setDeviceTrusted(peerId: string, deviceName: string, trusted: boolean): void {
    if (this.guestModeActive || this.rtc?.isPeerGuest(peerId)) {
      return;
    }
    const pubKey = this.rtc?.getPeerPublicKey(peerId);
    if (!pubKey) return;
    setPeerTrusted(pubKey, peerId, deviceName, trusted);
    this.rtc?.updatePeerTrust(peerId, trusted);
  }

  setHostGuestDropEnabled(enabled: boolean): void {
    this.rtc?.setHostGuestDropEnabled(enabled);
  }

  setClipboardPaused(paused: boolean): void {
    this.clipboardPaused = paused;
  }

  setDirectOnlyLargeFiles(enabled: boolean): void {
    persistDirectOnlyLargeFiles(enabled);
  }

  async pickSaveDirectory(): Promise<string | null> {
    if (!this.canPickDirectory) return null;
    try {
      const picker = (
        window as unknown as {
          showDirectoryPicker: () => Promise<FileSystemDirectoryHandle>;
        }
      ).showDirectoryPicker;
      const dir = await picker();
      this.engine?.setSaveDirectory(dir);
      return dir.name;
    } catch {
      return null;
    }
  }
}
