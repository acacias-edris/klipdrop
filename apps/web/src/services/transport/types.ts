import type { ClipboardKind, PeerOs } from "@klipdrop/protocol";
import type {
  ClipboardItem,
  DuplicatePolicy,
  PeerDevice,
  TransferItem,
} from "@klipdrop/ui";

export function isTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  );
}

export interface TransportIdentity {
  deviceId: string;
  deviceName: string;
  os: PeerOs;
  publicKeyB64Url: string;
}

export interface PendingFileOffer {
  peerId: string;
  deviceName: string;
  transferId: number;
  batchId: string;
  relPath: string;
  size: number;
  sha256: string;
  isGuest: boolean;
}

export interface TransportCallbacks {
  onIdentityReady: (identity: TransportIdentity) => void;
  onRoomReady: (roomCode: string) => void;
  onPeersChanged: (peers: PeerDevice[]) => void;
  onClipboardItem: (item: ClipboardItem) => void;
  onTransferUpsert: (item: TransferItem, savedPath?: string) => void;
  onFileOfferReceived?: (offer: PendingFileOffer) => void;
  onGuestDropModeUpdated: (enabled: boolean, clipboardVisible: boolean) => void;
  onRelayBudgetChanged: (remainingMb: number, capMb: number) => void;
  onPendingQueueChanged: (count: number) => void;
  onDownloadDirChanged?: (dirNameOrPath: string) => void;
  onClipboardPausedChanged?: (paused: boolean) => void;
  onCopyReceivedImagesChanged?: (enabled: boolean) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
}

export interface TransportAdapter {
  readonly kind: "webrtc" | "tauri";
  readonly canPickDirectory: boolean;
  start(roomCode: string, guestMode: boolean): Promise<void>;
  joinRoom(roomCode: string, guestMode: boolean): Promise<void>;
  disconnect(): Promise<void> | void;
  sendTextClip(
    text: string,
    kind: ClipboardKind,
    sensitive: boolean,
    itemId?: string
  ): Promise<boolean>;
  sendImageClip(blob: Blob, mime: string, itemId?: string): Promise<number>;
  copyItem?(itemId: string): Promise<void>;
  revealSensitiveItem?(itemId: string): Promise<string | null>;
  sendFiles(peerId: string, files: File[]): Promise<void>;
  pickAndSendFiles?(peerId: string): Promise<void>;
  sendFilePaths?(peerId: string, paths: string[]): Promise<void>;
  respondFileOffer?(
    peerId: string,
    transferId: number,
    accept: boolean,
    policy?: DuplicatePolicy
  ): Promise<void>;
  cancelTransfer(uiTransferId: string): Promise<void> | void;
  setDefaultPolicy(policy: DuplicatePolicy): Promise<void> | void;
  updateTransferPolicy(uiTransferId: string, policy: DuplicatePolicy): Promise<void> | void;
  setDeviceTrusted(
    peerId: string,
    deviceName: string,
    trusted: boolean
  ): Promise<void> | void;
  setHostGuestDropEnabled(enabled: boolean): Promise<void> | void;
  setClipboardPaused(paused: boolean): Promise<void> | void;
  setCopyReceivedImages?(enabled: boolean): Promise<void> | void;
  setDirectOnlyLargeFiles(enabled: boolean): Promise<void> | void;
  pickSaveDirectory(): Promise<string | null>;
  openSaveFolder?(): Promise<void>;
  openFileInFolder?(uiTransferId: string): Promise<void>;
  openExternalUrl?(url: string): Promise<void>;
}
