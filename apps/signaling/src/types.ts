import type { RoomBroker } from "./room-broker";

export interface Env {
  ROOM_BROKER: DurableObjectNamespace<RoomBroker>;
  CF_TURN_TOKEN_ID?: string;
  CF_TURN_API_TOKEN?: string;
  VITE_APP_URL?: string;
  RELAY_DAILY_LIMIT_MB?: string;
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
  deviceName: string | null;
  os: PeerOs | null;
  publicKey: string | null;
  guestMode: boolean;
  joined: boolean;
}

export type ClientSignalingType =
  | "join_room"
  | "sdp_offer"
  | "sdp_answer"
  | "ice_candidate";

export type BrokerSignalingType = "peer_joined" | "peer_left";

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

export type ValidatedClientMessage =
  | SignalingEnvelope<"join_room", PeerInfo>
  | SignalingEnvelope<"sdp_offer", SdpOfferPayload>
  | SignalingEnvelope<"sdp_answer", SdpAnswerPayload>
  | SignalingEnvelope<"ice_candidate", IceCandidatePayload>;
