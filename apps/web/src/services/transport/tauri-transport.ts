import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  isValidRoomCode,
  type ClipboardKind,
  type FileAckStatus,
  type PeerOs,
} from "@klipdrop/protocol";
import type {
  ClipboardItem,
  ConnectionPath,
  DuplicatePolicy,
  PeerDevice,
  TransferItem,
} from "@klipdrop/ui";
import { resolveSignalingEndpoints } from "../rtc-manager";
import { formatBytes } from "../transfer-engine";
import type {
  TransportAdapter,
  TransportCallbacks,
  TransportIdentity,
} from "./types";

interface DesktopPeerDto {
  id: string;
  name: string;
  os: PeerOs;
  publicKey: string;
  path: ConnectionPath;
  trusted: boolean;
  isGuest: boolean;
}

interface DesktopBootstrapDto {
  identity: TransportIdentity;
  roomCode: string;
  guestMode: boolean;
  clipboardPaused: boolean;
  copyReceivedImages: boolean;
  downloadDir: string;
  duplicatePolicy: DuplicatePolicy;
  directOnlyLargeFiles: boolean;
  relayRemainingMb: number;
  relayCapMb: number;
  peers: DesktopPeerDto[];
}

type DesktopUiEvent =
  | { type: "room_ready"; roomCode: string }
  | { type: "peer_joined"; peer: DesktopPeerDto }
  | { type: "peer_connected"; peer: DesktopPeerDto }
  | { type: "peer_path_updated"; peerId: string; path: ConnectionPath }
  | { type: "peer_disconnected"; peerId: string }
  | {
      type: "clipboard_received";
      itemId: string;
      kind: ClipboardKind;
      mime: string;
      text: string | null;
      imageBase64: string | null;
      imageBytesLen: number;
      peerId: string;
      deviceName: string;
      path: ConnectionPath;
      sensitive: boolean;
      masked?: boolean;
      createdAt: number;
      isLocal: boolean;
    }
  | {
      type: "file_offer_received";
      peerId: string;
      deviceName: string;
      transferId: number;
      batchId: string;
      relPath: string;
      size: number;
      sha256: string;
      isGuest: boolean;
    }
  | {
      type: "transfer_started";
      peerId: string;
      transferId: number;
      relPath: string;
      totalBytes: number;
      outgoing: boolean;
    }
  | {
      type: "transfer_progress";
      peerId: string;
      transferId: number;
      relPath: string;
      bytesTransferred: number;
      totalBytes: number;
      outgoing: boolean;
    }
  | {
      type: "transfer_finished";
      peerId: string;
      transferId: number;
      relPath: string;
      status: FileAckStatus;
      savedPath: string | null;
      outgoing: boolean;
    }
  | { type: "relay_quota_updated"; remainingMb: number; capMb: number }
  | {
      type: "guest_drop_mode_updated";
      peerId: string;
      enabled: boolean;
      maxFiles: number;
      maxTotalBytes: number;
      clipboardVisible: boolean;
    }
  | { type: "clipboard_paused_changed"; paused: boolean }
  | { type: "copy_received_images_changed"; enabled: boolean }
  | { type: "download_dir_changed"; downloadDir: string }
  | { type: "notice"; message: string }
  | { type: "error"; message: string };

interface NativeTransferMeta {
  startedAt: number;
  totalBytes: number;
  policy: DuplicatePolicy;
  filename: string;
  targetDevice: string;
  direction: "send" | "receive";
}

function base64ToBlobUrl(b64: string, mime: string): string {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mime || "image/png" });
  return URL.createObjectURL(blob);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export class TauriInvokeTransport implements TransportAdapter {
  readonly kind = "tauri" as const;
  readonly canPickDirectory = true;

  private readonly callbacks: TransportCallbacks;
  private localIdentity: TransportIdentity | null = null;
  private readonly peers = new Map<string, DesktopPeerDto>();
  private readonly transfers = new Map<number, NativeTransferMeta>();
  private defaultPolicy: DuplicatePolicy = "rename";
  private relayRemainingMb = 1024;
  private relayCapMb = 1024;
  private unlistenEvent: UnlistenFn | null = null;
  private unlistenDragDrop: UnlistenFn | null = null;
  private activeTargetPeerId = "";
  private disposed = false;

  constructor(callbacks: TransportCallbacks) {
    this.callbacks = callbacks;
  }

  setTargetPeerId(peerId: string): void {
    this.activeTargetPeerId = peerId;
  }

  async start(roomCode: string, guestMode: boolean): Promise<void> {
    this.disposed = false;
    this.cleanupListeners();

    this.unlistenEvent = await listen<DesktopUiEvent>("klipdrop://event", (event) => {
      if (!this.disposed) {
        this.handleNativeEvent(event.payload);
      }
    });
    if (this.disposed) {
      this.cleanupListeners();
      return;
    }

    try {
      const win = getCurrentWebviewWindow();
      const unlisten = await win.onDragDropEvent((event) => {
        if (!this.disposed && event.payload.type === "drop" && event.payload.paths.length > 0) {
          const targetId =
            this.activeTargetPeerId || Array.from(this.peers.keys())[0] || "";
          if (!targetId) {
            this.callbacks.onNotice("Pair a device before dropping files");
            return;
          }
          void this.sendFilePaths(targetId, event.payload.paths).catch((err) => {
            const detail = err instanceof Error ? err.message : String(err);
            this.callbacks.onError(`File send failed: ${detail}`);
          });
        }
      });
      if (this.disposed) {
        unlisten();
        this.cleanupListeners();
        return;
      }
      this.unlistenDragDrop = unlisten;
    } catch {
      // Non-fatal if window drag-drop subscription is unavailable
    }

    const bootstrap = await invoke<DesktopBootstrapDto>("get_desktop_bootstrap");
    if (this.disposed) {
      this.cleanupListeners();
      return;
    }

    this.localIdentity = bootstrap.identity;
    this.defaultPolicy = bootstrap.duplicatePolicy;
    this.relayRemainingMb = bootstrap.relayRemainingMb;
    this.relayCapMb = bootstrap.relayCapMb;
    this.peers.clear();
    for (const peer of bootstrap.peers) {
      this.peers.set(peer.id, peer);
    }

    this.callbacks.onIdentityReady(bootstrap.identity);
    this.callbacks.onDownloadDirChanged?.(bootstrap.downloadDir);
    this.callbacks.onClipboardPausedChanged?.(bootstrap.clipboardPaused);
    this.callbacks.onCopyReceivedImagesChanged?.(bootstrap.copyReceivedImages);
    this.callbacks.onRelayBudgetChanged(bootstrap.relayRemainingMb, bootstrap.relayCapMb);
    this.emitPeers();

    await this.joinRoom(roomCode, guestMode);
  }

  async joinRoom(roomCode: string, guestMode: boolean): Promise<void> {
    if (this.disposed) return;
    const { wsBase, httpBase } = resolveSignalingEndpoints();
    const normalized = await invoke<string>("join_room", {
      roomCode,
      guestMode,
      wsBase,
      httpBase,
    });
    if (this.disposed) return;
    if (isValidRoomCode(normalized)) {
      this.callbacks.onRoomReady(normalized);
    }
  }

  disconnect(): void {
    this.disposed = true;
    this.cleanupListeners();
  }

  private cleanupListeners(): void {
    if (this.unlistenEvent) {
      this.unlistenEvent();
      this.unlistenEvent = null;
    }
    if (this.unlistenDragDrop) {
      this.unlistenDragDrop();
      this.unlistenDragDrop = null;
    }
  }

  async sendTextClip(
    text: string,
    kind: ClipboardKind,
    sensitive: boolean,
    itemId?: string
  ): Promise<boolean> {
    await invoke("send_clipboard_text", {
      text,
      kind,
      sensitive,
      itemId: itemId ?? null,
    });
    return true;
  }

  async sendImageClip(blob: Blob, mime: string, itemId?: string): Promise<number> {
    const imageBase64 = await blobToBase64(blob);
    await invoke("send_clipboard_image", {
      imageBase64,
      mime,
      itemId: itemId ?? null,
    });
    return this.peers.size;
  }

  async copyItem(itemId: string): Promise<void> {
    await invoke("copy_item", { itemId });
  }

  async revealSensitiveItem(itemId: string): Promise<string | null> {
    return invoke<string | null>("reveal_sensitive_item", { itemId });
  }

  async sendFiles(peerId: string, _files: File[]): Promise<void> {
    await this.pickAndSendFiles(peerId);
  }

  async pickAndSendFiles(peerId: string): Promise<void> {
    const paths = await invoke<string[]>("pick_files");
    if (paths.length > 0) {
      await this.sendFilePaths(peerId, paths);
    }
  }

  async sendFilePaths(peerId: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await invoke("offer_files", { peerId, paths });
  }

  async respondFileOffer(
    peerId: string,
    transferId: number,
    accept: boolean,
    policy?: DuplicatePolicy
  ): Promise<void> {
    await invoke("respond_file_offer", {
      peerId,
      transferId,
      accept,
      policy: policy ?? null,
    });
  }

  async cancelTransfer(uiTransferId: string): Promise<void> {
    const raw = uiTransferId.replace(/^tx-native-/, "");
    const transferId = Number(raw);
    if (!Number.isFinite(transferId) || transferId <= 0) return;
    await invoke("cancel_transfer", { transferId });
  }

  async setDefaultPolicy(policy: DuplicatePolicy): Promise<void> {
    this.defaultPolicy = policy;
    await invoke("set_duplicate_policy", { policy });
  }

  async updateTransferPolicy(
    uiTransferId: string,
    policy: DuplicatePolicy
  ): Promise<void> {
    const raw = uiTransferId.replace(/^tx-native-/, "");
    const transferId = Number(raw);
    const meta = this.transfers.get(transferId);
    if (meta) {
      meta.policy = policy;
    }
    await this.setDefaultPolicy(policy);
  }

  async setDeviceTrusted(
    peerId: string,
    deviceName: string,
    trusted: boolean
  ): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.trusted = trusted;
    this.emitPeers();
    await invoke("set_device_trusted", {
      publicKey: peer.publicKey,
      deviceId: peerId,
      deviceName,
      trusted,
    });
  }

  async setHostGuestDropEnabled(enabled: boolean): Promise<void> {
    await invoke("set_host_guest_drop_enabled", { enabled });
  }

  async setClipboardPaused(paused: boolean): Promise<void> {
    await invoke("set_clipboard_paused", { paused });
  }

  async setCopyReceivedImages(enabled: boolean): Promise<void> {
    await invoke("set_copy_received_images", { enabled });
  }

  async setDirectOnlyLargeFiles(enabled: boolean): Promise<void> {
    await invoke("set_relay_policy", { directOnlyLargeFiles: enabled });
  }

  async pickSaveDirectory(): Promise<string | null> {
    return invoke<string | null>("pick_download_folder");
  }

  async openSaveFolder(): Promise<void> {
    await invoke("open_save_folder");
  }

  async openFileInFolder(uiTransferId: string): Promise<void> {
    const raw = uiTransferId.replace(/^tx-native-/, "");
    const transferId = Number(raw);
    if (!Number.isInteger(transferId) || transferId <= 0) {
      throw new Error("invalid transfer id");
    }
    await invoke("open_file_in_folder", { transferId });
  }

  async openExternalUrl(url: string): Promise<void> {
    await invoke("open_external_url", { url });
  }

  private emitPeers(): void {
    const id = this.localIdentity;
    const list: PeerDevice[] = [
      {
        id: id?.deviceId ?? "local-desktop",
        name: id?.deviceName ?? "Desktop",
        os: id?.os ?? "linux",
        path: "local",
        isThisDevice: true,
        trusted: true,
      },
    ];

    const remotes = Array.from(this.peers.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const remote of remotes) {
      list.push({
        id: remote.id,
        name: remote.name,
        os: remote.os,
        path: remote.path,
        isGuest: remote.isGuest,
        trusted: remote.trusted,
        ...(remote.path === "relay"
          ? {
              relayRemainingMb: this.relayRemainingMb,
              relayCapMb: this.relayCapMb,
            }
          : {}),
      });
    }
    this.callbacks.onPeersChanged(list);
  }

  private handleNativeEvent(ev: DesktopUiEvent): void {
    switch (ev.type) {
      case "room_ready":
        if (isValidRoomCode(ev.roomCode)) {
          this.callbacks.onRoomReady(ev.roomCode);
        }
        break;
      case "peer_joined":
        if (!this.peers.has(ev.peer.id)) {
          this.peers.set(ev.peer.id, ev.peer);
          this.emitPeers();
        }
        break;
      case "peer_connected":
        this.peers.set(ev.peer.id, ev.peer);
        this.emitPeers();
        break;
      case "peer_path_updated": {
        const peer = this.peers.get(ev.peerId);
        if (peer) {
          peer.path = ev.path;
          this.emitPeers();
        }
        break;
      }
      case "peer_disconnected":
        this.peers.delete(ev.peerId);
        this.emitPeers();
        break;
      case "clipboard_received": {
        let imagePreviewUrl: string | undefined;
        if (ev.kind === "image" && ev.imageBase64) {
          imagePreviewUrl = base64ToBlobUrl(ev.imageBase64, ev.mime);
        }
        const isMasked = Boolean(ev.masked || ev.sensitive);
        const item: ClipboardItem = {
          id: ev.itemId,
          kind: ev.kind,
          content:
            ev.kind === "image"
              ? `screenshot_${new Date(ev.createdAt || Date.now())
                  .toISOString()
                  .slice(11, 19)
                  .replace(/:/g, "")}.png`
              : isMasked
                ? ""
                : ev.text ?? "",
          sourceDevice: ev.deviceName,
          sourcePath: ev.path,
          relativeTime: "Just now",
          sensitive: ev.sensitive,
          masked: isMasked,
          ...(ev.sensitive ? { expiresAt: Date.now() + 60_000 } : {}),
          ...(imagePreviewUrl
            ? {
                imagePreviewUrl,
                imageCaption: ev.isLocal
                  ? "Synced from Desktop clipboard"
                  : `From ${ev.deviceName}`,
                imageSizeLabel: formatBytes(ev.imageBytesLen),
              }
            : {}),
        };
        this.callbacks.onClipboardItem(item);
        break;
      }
      case "file_offer_received":
        this.callbacks.onFileOfferReceived?.({
          peerId: ev.peerId,
          deviceName: ev.deviceName,
          transferId: ev.transferId,
          batchId: ev.batchId,
          relPath: ev.relPath,
          size: ev.size,
          sha256: ev.sha256,
          isGuest: ev.isGuest,
        });
        break;
      case "transfer_started": {
        const peerName = this.peers.get(ev.peerId)?.name ?? ev.peerId;
        const meta: NativeTransferMeta = {
          startedAt: performance.now(),
          totalBytes: ev.totalBytes,
          policy: this.defaultPolicy,
          filename: ev.relPath,
          targetDevice: peerName,
          direction: ev.outgoing ? "send" : "receive",
        };
        this.transfers.set(ev.transferId, meta);
        const item: TransferItem = {
          id: `tx-native-${ev.transferId}`,
          filename: ev.relPath,
          sizeLabel: formatBytes(ev.totalBytes),
          speedMbpsLabel: ev.outgoing ? "Hashing…" : "Receiving…",
          progressPercent: 0,
          status: "active",
          policy: meta.policy,
          targetDevice: peerName,
          direction: meta.direction,
        };
        this.callbacks.onTransferUpsert(item);
        break;
      }
      case "transfer_progress": {
        const existing = this.transfers.get(ev.transferId);
        const peerName =
          existing?.targetDevice ?? this.peers.get(ev.peerId)?.name ?? ev.peerId;
        const meta: NativeTransferMeta = existing ?? {
          startedAt: performance.now(),
          totalBytes: ev.totalBytes,
          policy: this.defaultPolicy,
          filename: ev.relPath,
          targetDevice: peerName,
          direction: ev.outgoing ? "send" : "receive",
        };
        this.transfers.set(ev.transferId, meta);
        const elapsedSec = Math.max(0.05, (performance.now() - meta.startedAt) / 1000);
        const mbPerSec = ev.bytesTransferred / (1024 * 1024) / elapsedSec;
        const pct =
          ev.totalBytes > 0
            ? Math.min(100, Math.round((ev.bytesTransferred / ev.totalBytes) * 100))
            : 100;
        this.callbacks.onTransferUpsert({
          id: `tx-native-${ev.transferId}`,
          filename: ev.relPath,
          sizeLabel: formatBytes(ev.totalBytes),
          speedMbpsLabel: `${mbPerSec.toFixed(1)} MB/s`,
          progressPercent: pct,
          status: "active",
          policy: meta.policy,
          targetDevice: peerName,
          direction: meta.direction,
        });
        break;
      }
      case "transfer_finished": {
        const existing = this.transfers.get(ev.transferId);
        const peerName =
          existing?.targetDevice ?? this.peers.get(ev.peerId)?.name ?? ev.peerId;
        const totalBytes = existing?.totalBytes ?? 0;
        const direction =
          existing?.direction ?? (ev.outgoing ? "send" : "receive");
        const policy = existing?.policy ?? this.defaultPolicy;
        const elapsedSec = existing
          ? Math.max(0.05, (performance.now() - existing.startedAt) / 1000)
          : 0.1;
        const mbPerSec = totalBytes / (1024 * 1024) / elapsedSec;

        let status: TransferItem["status"] = "completed";
        let progressPercent = 100;
        let speedMbpsLabel = `${mbPerSec.toFixed(1)} MB/s`;

        if (ev.status === "skipped") {
          status = "skipped";
          progressPercent = 0;
          speedMbpsLabel = "0.0 MB/s";
        } else if (ev.status !== "verified_sha256") {
          status = "failed";
          progressPercent = 0;
          speedMbpsLabel = ev.status === "aborted" ? "Canceled" : "Failed";
        }

        this.callbacks.onTransferUpsert(
          {
            id: `tx-native-${ev.transferId}`,
            filename: ev.relPath,
            sizeLabel: totalBytes > 0 ? formatBytes(totalBytes) : "Verified",
            speedMbpsLabel,
            progressPercent,
            status,
            policy,
            targetDevice: peerName,
            direction,
          },
          ev.savedPath ?? undefined
        );
        break;
      }
      case "relay_quota_updated":
        this.relayRemainingMb = ev.remainingMb;
        this.relayCapMb = ev.capMb;
        this.callbacks.onRelayBudgetChanged(ev.remainingMb, ev.capMb);
        this.emitPeers();
        break;
      case "guest_drop_mode_updated":
        this.callbacks.onGuestDropModeUpdated(ev.enabled, ev.clipboardVisible);
        break;
      case "clipboard_paused_changed":
        this.callbacks.onClipboardPausedChanged?.(ev.paused);
        break;
      case "copy_received_images_changed":
        this.callbacks.onCopyReceivedImagesChanged?.(ev.enabled);
        break;
      case "download_dir_changed":
        this.callbacks.onDownloadDirChanged?.(ev.downloadDir);
        break;
      case "notice":
        this.callbacks.onNotice(ev.message);
        break;
      case "error":
        this.callbacks.onError(ev.message);
        break;
    }
  }
}
