import {
  CHUNK_SIZE,
  FLAG_ABORT,
  FLAG_EOF,
  FLAG_INLINE_IMAGE,
  HIGH_WATER_MARK,
  LARGE_FILE_DIRECT_THRESHOLD_BYTES,
  LOW_WATER_MARK,
  RELAY_DAILY_LIMIT_MB,
  encodeDataFrame,
  safeRandomUUID,
  sanitizeRelPath,
  type ClipboardItemMessage,
  type ControlMessage,
  type DecodedDataFrame,
  type FileAcceptAction,
  type FileAcceptMessage,
  type FileAckMessage,
  type FileOfferMessage,
} from "@klipdrop/protocol";
import type { ConnectionPath, DuplicatePolicy, TransferItem } from "@klipdrop/ui";
import { getDirectOnlyLargeFiles, isRelayCapReached } from "./relay-budget";
import type { RtcManager } from "./rtc-manager";
import { StreamingSha256, sha256BlobStreaming } from "./sha256";

const MOBILE_SAFARI_WARN_BYTES = 300 * 1024 * 1024;

interface OutgoingState {
  id: string;
  transferId: number;
  peerId: string;
  file: File;
  policy: DuplicatePolicy;
  canceled: boolean;
  acceptResolver?: (msg: FileAcceptMessage) => void;
  ackResolver?: (msg: FileAckMessage) => void;
}

interface IncomingFileState {
  id: string;
  transferId: number;
  fromPeerId: string;
  deviceName: string;
  offer: FileOfferMessage;
  resolvedName: string;
  hasher: StreamingSha256;
  bytesReceived: number;
  startedAt: number;
  writable: FileSystemWritableFileStream | null;
  opfsDir: FileSystemDirectoryHandle | null;
  opfsTempName: string | null;
  memoryChunks: Uint8Array[];
}

interface IncomingImageState {
  fromPeerId: string;
  deviceName: string;
  path: ConnectionPath;
  mime: string;
  sha256: string;
  chunks: Uint8Array[];
  hasher: StreamingSha256;
}

export interface TransferEngineCallbacks {
  onTransferUpsert: (item: TransferItem) => void;
  onInlineImageReceived: (
    fromPeerId: string,
    deviceName: string,
    path: ConnectionPath,
    blob: Blob,
    sha256: string
  ) => void;
  onPendingQueueChanged?: (pendingFilesCount: number) => void;
  onError?: (message: string) => void;
  onNotice: (message: string) => void;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function isMobileSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/i.test(ua) && /Safari/i.test(ua) && !/CriOS|FxiOS/i.test(ua);
}

function makeRenameCandidate(name: string, index: number): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return `${name} (${index})`;
  return `${name.slice(0, dot)} (${index})${name.slice(dot)}`;
}

async function waitForLowBuffer(dc: RTCDataChannel): Promise<void> {
  if (dc.bufferedAmount < HIGH_WATER_MARK) return;
  dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      dc.removeEventListener("bufferedamountlow", onLow);
      window.clearInterval(poll);
      resolve();
    };
    const onLow = () => {
      if (dc.bufferedAmount <= LOW_WATER_MARK) finish();
    };
    dc.addEventListener("bufferedamountlow", onLow);
    const poll = window.setInterval(() => {
      if (dc.readyState !== "open" || dc.bufferedAmount <= LOW_WATER_MARK) {
        finish();
      }
    }, 50);
  });
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export class TransferEngine {
  private readonly rtc: RtcManager;
  private readonly callbacks: TransferEngineCallbacks;
  private readonly outgoing = new Map<number, OutgoingState>();
  private readonly outgoingByUiId = new Map<string, OutgoingState>();
  private readonly incomingFiles = new Map<number, IncomingFileState>();
  private readonly incomingImages = new Map<number, IncomingImageState>();
  private readonly completedHashes = new Map<string, string>();
  private pendingFiles: Array<{ peerId: string; files: File[] }> = [];
  private nextTransferId = Math.floor(Math.random() * 100_000) + 1;
  private saveDirectory: FileSystemDirectoryHandle | null = null;
  private defaultPolicy: DuplicatePolicy = "rename";

  constructor(rtc: RtcManager, callbacks: TransferEngineCallbacks) {
    this.rtc = rtc;
    this.callbacks = callbacks;
  }

  setSaveDirectory(dir: FileSystemDirectoryHandle | null): void {
    this.saveDirectory = dir;
  }

  setDefaultPolicy(policy: DuplicatePolicy): void {
    this.defaultPolicy = policy;
  }

  updatePolicyForTransfer(uiId: string, policy: DuplicatePolicy): void {
    const out = this.outgoingByUiId.get(uiId);
    if (out) out.policy = policy;
  }

  cancelTransfer(uiId: string): void {
    const out = this.outgoingByUiId.get(uiId);
    if (!out) return;
    out.canceled = true;
    const session = this.rtc.getPeerSessionInfo(out.peerId);
    if (session?.dataChannel?.readyState === "open") {
      try {
        const frame = encodeDataFrame(
          { transferId: out.transferId, chunkIndex: 0, payloadLen: 0, flags: FLAG_ABORT },
          new Uint8Array(0)
        );
        session.dataChannel.send(frame.buffer as ArrayBuffer);
      } catch {
        // Ignore send errors on abort
      }
    }
  }

  getPendingFileCount(): number {
    return this.pendingFiles.reduce((sum, entry) => sum + entry.files.length, 0);
  }

  flushPendingFiles(peerId: string): void {
    if (this.pendingFiles.length === 0) return;
    const session = this.rtc.getPeerSessionInfo(peerId);
    if (
      !session ||
      session.controlChannel?.readyState !== "open" ||
      session.dataChannel?.readyState !== "open"
    ) {
      return;
    }

    const toFlush: File[] = [];
    const remaining: Array<{ peerId: string; files: File[] }> = [];
    for (const entry of this.pendingFiles) {
      if (entry.peerId === peerId || entry.peerId === "__next_open__") {
        toFlush.push(...entry.files);
      } else {
        remaining.push(entry);
      }
    }

    if (toFlush.length === 0) return;
    this.pendingFiles = remaining;
    this.callbacks.onPendingQueueChanged?.(this.getPendingFileCount());
    void this.sendFiles(peerId, toFlush).catch((err) => {
      this.reportError("Failed to flush queued files", err);
    });
  }

  async sendFiles(peerId: string, files: FileList | File[]): Promise<void> {
    try {
      const fileArray = Array.from(files);
      if (fileArray.length === 0) return;

      const session = this.rtc.getPeerSessionInfo(peerId);
      if (
        !session ||
        session.controlChannel?.readyState !== "open" ||
        session.dataChannel?.readyState !== "open"
      ) {
        this.pendingFiles.push({ peerId, files: fileArray });
        const total = this.getPendingFileCount();
        this.callbacks.onPendingQueueChanged?.(total);
        this.callbacks.onNotice(
          `Waiting for reconnect to send ${total} file${total === 1 ? "" : "s"}...`
        );
        return;
      }

      const batchId = safeRandomUUID();
      for (const file of fileArray) {
        if (session.path === "relay") {
          if (isRelayCapReached(RELAY_DAILY_LIMIT_MB)) {
            this.callbacks.onNotice(
              "1 GB daily relay cap reached. Connect to the same Wi-Fi for unlimited LAN transfer."
            );
            continue;
          }
          if (getDirectOnlyLargeFiles() && file.size > LARGE_FILE_DIRECT_THRESHOLD_BYTES) {
            this.callbacks.onNotice(
              `Blocked ${file.name}: Direct/LAN Only for Large Files (>25 MB) is enabled.`
            );
            continue;
          }
        }

        if (isMobileSafari() && file.size > MOBILE_SAFARI_WARN_BYTES) {
          this.callbacks.onNotice(
            `${file.name} (${formatBytes(file.size)}) exceeds mobile Safari's 300 MB safe buffer.`
          );
        }

        void this.runOutgoingFile(peerId, session.deviceName, batchId, file).catch((err) => {
          this.reportError(`Failed to send ${file.name}`, err);
        });
      }
    } catch (err) {
      this.reportError("Failed to queue files for transfer", err);
      throw err;
    }
  }

  async sendInlineImage(blob: Blob, mime: string): Promise<number> {
    const openPeers = this.rtc.getOpenPeerIds();
    const imageTransferId = this.allocateTransferId();
    const sha256 = await sha256BlobStreaming(blob);
    const clipMsg: ClipboardItemMessage = {
      type: "clipboard_item",
      itemId: safeRandomUUID(),
      kind: "image",
      mime,
      text: null,
      imageTransferId,
      byteLength: blob.size,
      sha256,
      sensitive: false,
      createdAt: Date.now(),
    };

    let sentCount = 0;
    for (const peerId of openPeers) {
      const session = this.rtc.getPeerSessionInfo(peerId);
      if (!session || session.isGuestPeer) continue;
      if (session.controlChannel?.readyState !== "open" || session.dataChannel?.readyState !== "open") {
        continue;
      }
      this.rtc.sendControl(peerId, clipMsg);
      await this.streamBlobFrames(session.dataChannel, imageTransferId, blob, FLAG_INLINE_IMAGE);
      sentCount += 1;
    }
    return sentCount;
  }

  handleControlMessage(
    fromPeerId: string,
    deviceName: string,
    path: ConnectionPath,
    msg: ControlMessage
  ): void {
    switch (msg.type) {
      case "clipboard_item": {
        if (msg.kind === "image" && msg.imageTransferId) {
          this.incomingImages.set(msg.imageTransferId, {
            fromPeerId,
            deviceName,
            path,
            mime: msg.mime || "image/png",
            sha256: msg.sha256,
            chunks: [],
            hasher: new StreamingSha256(),
          });
        }
        break;
      }
      case "file_offer": {
        void this.handleIncomingOffer(fromPeerId, deviceName, msg);
        break;
      }
      case "file_accept": {
        const out = this.outgoing.get(msg.transferId);
        out?.acceptResolver?.(msg);
        break;
      }
      case "file_ack": {
        const out = this.outgoing.get(msg.transferId);
        out?.ackResolver?.(msg);
        break;
      }
    }
  }

  handleDataFrame(fromPeerId: string, frame: DecodedDataFrame): void {
    const { transferId, flags } = frame.header;
    if ((flags & FLAG_INLINE_IMAGE) !== 0) {
      void this.handleIncomingImageChunk(transferId, frame);
      return;
    }

    const incoming = this.incomingFiles.get(transferId);
    if (!incoming || incoming.fromPeerId !== fromPeerId) return;

    if ((flags & FLAG_ABORT) !== 0) {
      void this.abortIncoming(incoming, "Sender canceled transfer");
      return;
    }

    void this.writeIncomingFileChunk(incoming, frame);
  }

  private allocateTransferId(): number {
    const id = this.nextTransferId;
    this.nextTransferId = id >= 0xffffffff ? 1 : id + 1;
    return id;
  }

  private async runOutgoingFile(
    peerId: string,
    targetName: string,
    batchId: string,
    file: File
  ): Promise<void> {
    const transferId = this.allocateTransferId();
    const uiId = `tx-out-${transferId}`;
    const state: OutgoingState = {
      id: uiId,
      transferId,
      peerId,
      file,
      policy: this.defaultPolicy,
      canceled: false,
    };
    this.outgoing.set(transferId, state);
    this.outgoingByUiId.set(uiId, state);

    const emitUi = (
      status: TransferItem["status"],
      progressPercent: number,
      speedMbpsLabel: string
    ) => {
      this.callbacks.onTransferUpsert({
        id: uiId,
        filename: file.name,
        sizeLabel: formatBytes(file.size),
        speedMbpsLabel,
        progressPercent,
        status,
        policy: state.policy,
        targetDevice: targetName,
        direction: "send",
      });
    };

    emitUi("active", 0, "Hashing…");
    try {
      const sha256 = await sha256BlobStreaming(file);
      if (state.canceled) {
        emitUi("failed", 0, "Canceled");
        return;
      }

      const acceptPromise = new Promise<FileAcceptMessage>((resolve) => {
        state.acceptResolver = resolve;
      });
      const ackPromise = new Promise<FileAckMessage>((resolve) => {
        state.ackResolver = resolve;
      });

      this.rtc.sendControl(peerId, {
        type: "file_offer",
        transferId,
        batchId,
        relPath: file.name,
        size: file.size,
        mime: file.type || "application/octet-stream",
        sha256,
        mtimeMs: file.lastModified || Date.now(),
      });

      const accept = await acceptPromise;
      if (accept.action === "skip") {
        await ackPromise.catch(() => {});
        emitUi("skipped", 0, "0.0 MB/s");
        return;
      }

      const session = this.rtc.getPeerSessionInfo(peerId);
      const dc = session?.dataChannel;
      if (!dc || dc.readyState !== "open") {
        emitUi("failed", 0, "Disconnected");
        return;
      }

      const startedAt = performance.now();
      let offset = accept.resumeOffset;
      let chunkIndex = Math.floor(offset / CHUNK_SIZE);

      if (file.size === 0) {
        const eofFrame = encodeDataFrame(
          { transferId, chunkIndex: 0, payloadLen: 0, flags: FLAG_EOF },
          new Uint8Array(0)
        );
        dc.send(eofFrame.buffer as ArrayBuffer);
      } else {
        while (offset < file.size) {
          if (state.canceled || dc.readyState !== "open") {
            emitUi("failed", Math.round((offset / file.size) * 100), "Canceled");
            return;
          }
          await waitForLowBuffer(dc);
          const end = Math.min(file.size, offset + CHUNK_SIZE);
          const sliceBytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
          const isLast = end >= file.size;
          const chunkFrame = encodeDataFrame(
            {
              transferId,
              chunkIndex,
              payloadLen: sliceBytes.byteLength,
              flags: isLast ? FLAG_EOF : 0,
            },
            sliceBytes
          );
          dc.send(chunkFrame.buffer as ArrayBuffer);
          offset = end;
          chunkIndex += 1;
          const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
          const mbps = offset / (1024 * 1024) / elapsedSec;
          emitUi("active", Math.min(99, Math.round((offset / file.size) * 100)), `${mbps.toFixed(1)} MB/s`);
        }
      }

      const ack = await ackPromise;
      if (ack.status === "verified_sha256") {
        const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const mbps = file.size / (1024 * 1024) / elapsedSec;
        emitUi("completed", 100, `${mbps.toFixed(1)} MB/s`);
      } else {
        emitUi("failed", 100, ack.error ?? ack.status);
      }
    } catch (err) {
      this.reportError(`Failed to send ${file.name}`, err);
      emitUi("failed", 0, "Error");
    } finally {
      this.outgoing.delete(transferId);
      this.outgoingByUiId.delete(uiId);
    }
  }

  private reportError(context: string, err: unknown): void {
    console.error(`${context}:`, err);
    const detail = err instanceof Error ? err.message : String(err);
    const fullMessage = `${context}: ${detail}`;
    if (this.callbacks.onError) {
      this.callbacks.onError(fullMessage);
    } else {
      this.callbacks.onNotice(fullMessage);
    }
  }

  private async streamBlobFrames(
    dc: RTCDataChannel,
    transferId: number,
    blob: Blob,
    baseFlags: number
  ): Promise<void> {
    let offset = 0;
    let chunkIndex = 0;
    while (offset < blob.size) {
      await waitForLowBuffer(dc);
      const end = Math.min(blob.size, offset + CHUNK_SIZE);
      const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      const flags = baseFlags | (end >= blob.size ? FLAG_EOF : 0);
      const frame = encodeDataFrame(
        { transferId, chunkIndex, payloadLen: bytes.byteLength, flags },
        bytes
      );
      dc.send(frame.buffer as ArrayBuffer);
      offset = end;
      chunkIndex += 1;
    }
  }

  private async handleIncomingOffer(
    fromPeerId: string,
    deviceName: string,
    offer: FileOfferMessage
  ): Promise<void> {
    const cleanPath = sanitizeRelPath(offer.relPath);
    if (!cleanPath) {
      this.rtc.sendControl(fromPeerId, {
        type: "file_ack",
        transferId: offer.transferId,
        status: "error",
        bytesReceived: 0,
        sha256: "",
        error: "invalid_path",
      });
      return;
    }

    if (isMobileSafari() && offer.size > MOBILE_SAFARI_WARN_BYTES) {
      this.callbacks.onNotice(
        `Incoming ${cleanPath} (${formatBytes(offer.size)}) exceeds mobile Safari's 300 MB soft limit.`
      );
    }

    const baseName = cleanPath.split("/").pop() || "download.bin";
    const uiId = `tx-in-${fromPeerId}-${offer.transferId}`;
    const existingSha = this.completedHashes.get(baseName);

    if (existingSha && existingSha === offer.sha256) {
      this.emitDuplicateSkip(fromPeerId, deviceName, uiId, baseName, offer);
      return;
    }

    let action: FileAcceptAction = "accept";
    let resolvedName = baseName;
    let writable: FileSystemWritableFileStream | null = null;
    let opfsDir: FileSystemDirectoryHandle | null = null;
    let opfsTempName: string | null = null;

    if (this.saveDirectory) {
      const resolved = await this.resolveDirectoryTarget(baseName, offer, uiId, fromPeerId, deviceName);
      if (!resolved) return;
      action = resolved.action;
      resolvedName = resolved.resolvedName;
      writable = resolved.writable;
    } else if (existingSha) {
      if (this.defaultPolicy === "skip") {
        this.emitDuplicateSkip(fromPeerId, deviceName, uiId, baseName, offer);
        return;
      }
      if (this.defaultPolicy === "rename") {
        action = "rename";
        resolvedName = makeRenameCandidate(baseName, 1);
      } else {
        action = "overwrite";
      }
    }

    if (!writable && typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
      try {
        opfsDir = await navigator.storage.getDirectory();
        opfsTempName = `klipdrop-${offer.transferId}-${Date.now()}.part`;
        const handle = await opfsDir.getFileHandle(opfsTempName, { create: true });
        if (typeof handle.createWritable === "function") {
          writable = await handle.createWritable();
        }
      } catch {
        opfsDir = null;
        opfsTempName = null;
        writable = null;
      }
    }

    const state: IncomingFileState = {
      id: uiId,
      transferId: offer.transferId,
      fromPeerId,
      deviceName,
      offer,
      resolvedName,
      hasher: new StreamingSha256(),
      bytesReceived: 0,
      startedAt: performance.now(),
      writable,
      opfsDir,
      opfsTempName,
      memoryChunks: [],
    };
    this.incomingFiles.set(offer.transferId, state);

    this.callbacks.onTransferUpsert({
      id: uiId,
      filename: resolvedName,
      sizeLabel: formatBytes(offer.size),
      speedMbpsLabel: "0.0 MB/s",
      progressPercent: 0,
      status: "active",
      policy: this.defaultPolicy,
      targetDevice: deviceName,
      direction: "receive",
    });

    this.rtc.sendControl(fromPeerId, {
      type: "file_accept",
      transferId: offer.transferId,
      action,
      resolvedName,
      resumeOffset: 0,
    });
  }

  private async resolveDirectoryTarget(
    baseName: string,
    offer: FileOfferMessage,
    uiId: string,
    fromPeerId: string,
    deviceName: string
  ): Promise<{
    action: FileAcceptAction;
    resolvedName: string;
    writable: FileSystemWritableFileStream;
  } | null> {
    if (!this.saveDirectory) return null;
    let candidateName = baseName;
    let action: FileAcceptAction = "accept";

    try {
      const existingHandle = await this.saveDirectory.getFileHandle(baseName);
      const existingFile = await existingHandle.getFile();
      if (existingFile.size === offer.size) {
        const localHash = await sha256BlobStreaming(existingFile);
        if (localHash === offer.sha256) {
          this.emitDuplicateSkip(fromPeerId, deviceName, uiId, baseName, offer);
          return null;
        }
      }
      if (this.defaultPolicy === "skip") {
        this.emitDuplicateSkip(fromPeerId, deviceName, uiId, baseName, offer);
        return null;
      }
      if (this.defaultPolicy === "overwrite") {
        action = "overwrite";
      } else {
        action = "rename";
        for (let i = 1; i < 100; i++) {
          const next = makeRenameCandidate(baseName, i);
          try {
            await this.saveDirectory.getFileHandle(next);
          } catch {
            candidateName = next;
            break;
          }
        }
      }
    } catch {
      // File does not exist yet
    }

    const targetHandle = await this.saveDirectory.getFileHandle(candidateName, { create: true });
    const writable = await targetHandle.createWritable();
    return { action, resolvedName: candidateName, writable };
  }

  private emitDuplicateSkip(
    fromPeerId: string,
    deviceName: string,
    uiId: string,
    filename: string,
    offer: FileOfferMessage
  ): void {
    this.rtc.sendControl(fromPeerId, {
      type: "file_accept",
      transferId: offer.transferId,
      action: "skip",
      resolvedName: filename,
      resumeOffset: offer.size,
    });
    this.rtc.sendControl(fromPeerId, {
      type: "file_ack",
      transferId: offer.transferId,
      status: "skipped",
      bytesReceived: 0,
      sha256: offer.sha256,
      error: null,
    });
    this.callbacks.onTransferUpsert({
      id: uiId,
      filename,
      sizeLabel: formatBytes(offer.size),
      speedMbpsLabel: "0.0 MB/s",
      progressPercent: 0,
      status: "skipped",
      policy: "skip",
      targetDevice: deviceName,
      direction: "receive",
    });
  }

  private async writeIncomingFileChunk(
    incoming: IncomingFileState,
    frame: DecodedDataFrame
  ): Promise<void> {
    if (frame.payload.byteLength > 0) {
      incoming.hasher.update(frame.payload);
      incoming.bytesReceived += frame.payload.byteLength;
      if (incoming.writable) {
        await incoming.writable.write(new Uint8Array(frame.payload));
      } else {
        incoming.memoryChunks.push(new Uint8Array(frame.payload));
      }
    }

    const total = Math.max(1, incoming.offer.size);
    const elapsedSec = Math.max(0.05, (performance.now() - incoming.startedAt) / 1000);
    const mbps = incoming.bytesReceived / (1024 * 1024) / elapsedSec;
    const isEof = (frame.header.flags & FLAG_EOF) !== 0;

    if (!isEof) {
      this.callbacks.onTransferUpsert({
        id: incoming.id,
        filename: incoming.resolvedName,
        sizeLabel: formatBytes(incoming.offer.size),
        speedMbpsLabel: `${mbps.toFixed(1)} MB/s`,
        progressPercent: Math.min(99, Math.round((incoming.bytesReceived / total) * 100)),
        status: "active",
        policy: this.defaultPolicy,
        targetDevice: incoming.deviceName,
        direction: "receive",
      });
      return;
    }

    this.incomingFiles.delete(incoming.transferId);
    const computed = incoming.hasher.digestHex();
    const ok = computed === incoming.offer.sha256;

    if (incoming.writable) {
      await incoming.writable.close();
    }

    if (ok && incoming.opfsDir && incoming.opfsTempName) {
      const handle = await incoming.opfsDir.getFileHandle(incoming.opfsTempName);
      const savedFile = await handle.getFile();
      triggerBrowserDownload(savedFile, incoming.resolvedName);
      await incoming.opfsDir.removeEntry(incoming.opfsTempName).catch(() => {});
    } else if (ok && !this.saveDirectory) {
      const blob = new Blob(
        incoming.memoryChunks.map((c) => c.buffer as ArrayBuffer),
        { type: incoming.offer.mime }
      );
      triggerBrowserDownload(blob, incoming.resolvedName);
    }

    if (ok) {
      this.completedHashes.set(incoming.resolvedName, computed);
    }

    this.rtc.sendControl(incoming.fromPeerId, {
      type: "file_ack",
      transferId: incoming.transferId,
      status: ok ? "verified_sha256" : "hash_mismatch",
      bytesReceived: incoming.bytesReceived,
      sha256: computed,
      error: ok ? null : "SHA-256 verification failed",
    });

    this.callbacks.onTransferUpsert({
      id: incoming.id,
      filename: incoming.resolvedName,
      sizeLabel: formatBytes(incoming.offer.size),
      speedMbpsLabel: `${mbps.toFixed(1)} MB/s`,
      progressPercent: 100,
      status: ok ? "completed" : "failed",
      policy: this.defaultPolicy,
      targetDevice: incoming.deviceName,
      direction: "receive",
    });
  }

  private async abortIncoming(incoming: IncomingFileState, reason: string): Promise<void> {
    this.incomingFiles.delete(incoming.transferId);
    if (incoming.writable) {
      await incoming.writable.abort().catch(() => {});
    }
    if (incoming.opfsDir && incoming.opfsTempName) {
      await incoming.opfsDir.removeEntry(incoming.opfsTempName).catch(() => {});
    }
    this.callbacks.onTransferUpsert({
      id: incoming.id,
      filename: incoming.resolvedName,
      sizeLabel: formatBytes(incoming.offer.size),
      speedMbpsLabel: "Canceled",
      progressPercent: 0,
      status: "failed",
      policy: this.defaultPolicy,
      targetDevice: incoming.deviceName,
      direction: "receive",
    });
    this.callbacks.onNotice(reason);
  }

  private async handleIncomingImageChunk(
    transferId: number,
    frame: DecodedDataFrame
  ): Promise<void> {
    const img = this.incomingImages.get(transferId);
    if (!img) return;
    if (frame.payload.byteLength > 0) {
      img.hasher.update(frame.payload);
      img.chunks.push(new Uint8Array(frame.payload));
    }
    if ((frame.header.flags & FLAG_EOF) === 0) return;

    this.incomingImages.delete(transferId);
    if (img.hasher.digestHex() !== img.sha256) return;

    const blob = new Blob(
      img.chunks.map((c) => c.buffer as ArrayBuffer),
      { type: img.mime }
    );
    this.callbacks.onInlineImageReceived(
      img.fromPeerId,
      img.deviceName,
      img.path,
      blob,
      img.sha256
    );
  }
}
