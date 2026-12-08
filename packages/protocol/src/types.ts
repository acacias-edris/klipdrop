export const PROTOCOL_VERSION = 1 as const;

export const MAX_SIGNALING_FRAME_BYTES = 32_768;
export const DATA_HEADER_BYTES = 16;
export const CHUNK_SIZE = 65_536; // 64 KiB
export const HIGH_WATER_MARK = 1_048_576; // 1 MiB
export const LOW_WATER_MARK = 262_144; // 256 KiB
export const RELAY_DAILY_LIMIT_MB = 1024;
export const LARGE_FILE_DIRECT_THRESHOLD_BYTES = 25 * 1024 * 1024; // 25 MiB

export const FLAG_EOF = 0x01;
export const FLAG_INLINE_IMAGE = 0x02;
export const FLAG_ABORT = 0x04;

export const ROOM_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export type PeerOs = "windows" | "macos" | "linux" | "android" | "ios" | "web";

export type ClipboardKind = "text" | "url" | "otp" | "image";

export type FileAcceptAction = "accept" | "skip" | "rename" | "overwrite";

export type FileAckStatus =
  | "verified_sha256"
  | "skipped"
  | "aborted"
  | "hash_mismatch"
  | "error";

export interface PeerMetadata {
  peerId: string;
  deviceName: string;
  os: PeerOs;
  publicKey: string;
  guestMode: boolean;
}

export interface SignalingEnvelope<TType extends string = string, TPayload = unknown> {
  v: 1;
  type: TType;
  room: string;
  from: string;
  to: string | null;
  ts: number;
  payload: TPayload;
}

export type JoinRoomMessage = SignalingEnvelope<"join_room", PeerMetadata>;

export type PeerJoinedMessage = SignalingEnvelope<
  "peer_joined",
  { peer: PeerMetadata; roster: PeerMetadata[] }
>;

export type PeerLeftMessage = SignalingEnvelope<
  "peer_left",
  { peerId: string; roster: PeerMetadata[] }
>;

export type SdpOfferMessage = SignalingEnvelope<
  "sdp_offer",
  { type: "offer"; sdp: string }
>;

export type SdpAnswerMessage = SignalingEnvelope<
  "sdp_answer",
  { type: "answer"; sdp: string }
>;

export type IceCandidateMessage = SignalingEnvelope<
  "ice_candidate",
  {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
    usernameFragment?: string | null;
  }
>;

export type SignalingErrorMessage = SignalingEnvelope<
  "error",
  { code: string; message: string }
>;

export type TurnRequestMessage = SignalingEnvelope<
  "turn_request",
  { ttl?: number }
>;

export type TurnCredentialsMessage = SignalingEnvelope<
  "turn_credentials",
  TurnCredentialsResponse
>;

export type WelcomeMessage = SignalingEnvelope<
  "welcome",
  { peerId: string; resumeToken: string }
>;

export type SignalingMessage =
  | JoinRoomMessage
  | PeerJoinedMessage
  | PeerLeftMessage
  | SdpOfferMessage
  | SdpAnswerMessage
  | IceCandidateMessage
  | TurnRequestMessage
  | TurnCredentialsMessage
  | WelcomeMessage
  | SignalingErrorMessage;

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface TurnCredentialsResponse {
  ttl: number;
  relayCapMb: number;
  iceServers: IceServerEntry[];
  fallback?: string;
}

export interface HelloMessage {
  type: "hello";
  v: 1;
  deviceId: string;
  deviceName: string;
  os: PeerOs;
  publicKey: string;
  nonce: string;
  sig: string;
  trusted: boolean;
}

export interface ClipboardItemMessage {
  type: "clipboard_item";
  itemId: string;
  kind: ClipboardKind;
  mime: string;
  text: string | null;
  imageTransferId: number | null;
  byteLength: number;
  sha256: string;
  sensitive: boolean;
  createdAt: number;
}

export interface FileOfferMessage {
  type: "file_offer";
  transferId: number;
  batchId: string;
  relPath: string;
  size: number;
  mime: string;
  sha256: string;
  mtimeMs: number;
}

export interface FileAcceptMessage {
  type: "file_accept";
  transferId: number;
  action: FileAcceptAction;
  resolvedName: string;
  resumeOffset: number;
}

export interface FileAckMessage {
  type: "file_ack";
  transferId: number;
  status: FileAckStatus;
  bytesReceived: number;
  sha256: string;
  error: string | null;
}

export interface GuestDropModeMessage {
  type: "guest_drop_mode";
  enabled: boolean;
  maxFiles: number;
  maxTotalBytes: number;
  clipboardVisible: boolean;
}

export type ControlMessage =
  | HelloMessage
  | ClipboardItemMessage
  | FileOfferMessage
  | FileAcceptMessage
  | FileAckMessage
  | GuestDropModeMessage;

export interface DataChunkHeader {
  transferId: number;
  chunkIndex: number;
  payloadLen: number;
  flags: number;
}

export interface DecodedDataFrame {
  header: DataChunkHeader;
  payload: Uint8Array;
}
