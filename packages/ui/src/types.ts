export type ConnectionPath = "local" | "lan" | "p2p" | "relay";

export type DeviceOs = "windows" | "macos" | "linux" | "android" | "ios" | "web";

export type ClipboardKind = "text" | "url" | "otp" | "image";

export type DuplicatePolicy = "skip" | "rename" | "overwrite";

export type TransferStatus = "active" | "completed" | "skipped" | "failed";

export interface PeerDevice {
  id: string;
  name: string;
  os: DeviceOs;
  path: ConnectionPath;
  isThisDevice?: boolean;
  isGuest?: boolean;
  trusted: boolean;
  relayRemainingMb?: number;
  relayCapMb?: number;
}

export interface ClipboardItem {
  id: string;
  kind: ClipboardKind;
  content: string;
  sourceDevice: string;
  sourcePath: ConnectionPath;
  relativeTime: string;
  imagePreviewUrl?: string;
  imageCaption?: string;
  imageSizeLabel?: string;
  sensitive?: boolean;
  masked?: boolean;
  expiresAt?: number;
}

export interface TransferItem {
  id: string;
  filename: string;
  sizeLabel: string;
  speedMbpsLabel: string;
  progressPercent: number;
  status: TransferStatus;
  policy: DuplicatePolicy;
  targetDevice: string;
  direction: "send" | "receive";
  savedPath?: string;
}
