import type { RoomBroker } from "./room-broker";
import type { TurnBudget } from "./turn-budget";

export interface Env {
  ROOM_BROKER: DurableObjectNamespace<RoomBroker>;
  TURN_BUDGET: DurableObjectNamespace<TurnBudget>;
  CF_TURN_TOKEN_ID?: string;
  CF_TURN_API_TOKEN?: string;
  CF_TURN_API_BASE?: string;
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  VITE_APP_URL?: string;
  RELAY_DAILY_LIMIT_MB?: string;
  TURN_DISABLED?: string;
  ALLOW_DEV_ORIGINS?: string;
}

export type PeerOs = "windows" | "macos" | "linux" | "android" | "ios" | "web";

export interface PeerInfo {
  peerId: string;
  deviceName: string;
  os: PeerOs;
  publicKey: string;
  guestMode: boolean;
}

export interface PeerAttachment {
  peerId: string;
  room: string;
  ipKey: string;
  deviceName: string | null;
  os: PeerOs | null;
  publicKey: string | null;
  guestMode: boolean;
  guestQuery: boolean;
  isHost: boolean;
  joined: boolean;
  turnIssuedAt: number[];
  resumeTokenHash: string;
  replaced?: boolean;
  connectedAt: number;
  msgWindowStart: number;
  msgCount: number;
}

export type ClientSignalingType =
  | "join_room"
  | "sdp_offer"
  | "sdp_answer"
  | "ice_candidate"
  | "turn_request";

export type BrokerSignalingType =
  | "welcome"
  | "peer_joined"
  | "peer_left"
  | "turn_credentials";

export interface SignalingEnvelope<TType extends string = string, TPayload = unknown> {
  v: 1;
  type: TType;
  room: string;
  from: string;
  to: string | null;
  ts: number;
  payload: TPayload;
}

export interface SdpOfferPayload {
  type: "offer";
  sdp: string;
}

export interface SdpAnswerPayload {
  type: "answer";
  sdp: string;
}

export interface IceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export interface TurnRequestPayload {
  ttl?: number;
}

export type ValidatedClientMessage =
  | SignalingEnvelope<"join_room", PeerInfo>
  | SignalingEnvelope<"sdp_offer", SdpOfferPayload>
  | SignalingEnvelope<"sdp_answer", SdpAnswerPayload>
  | SignalingEnvelope<"ice_candidate", IceCandidatePayload>
  | SignalingEnvelope<"turn_request", TurnRequestPayload>;
