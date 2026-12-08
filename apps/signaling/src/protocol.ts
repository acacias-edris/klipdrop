import type {
  IceCandidatePayload,
  PeerInfo,
  PeerOs,
  SdpAnswerPayload,
  SdpOfferPayload,
  ValidatedClientMessage,
} from "./types";

export const MAX_SIGNALING_BYTES = 32_768; // 32 KiB per PROTOCOL.md §1
export const MAX_PEERS_PER_ROOM = 8;

// 6 uppercase alphanumeric chars excluding 0/O and 1/I (allows L so canonical "KLP742" is accepted)
const ROOM_CODE_REGEX = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;
const PEER_ID_REGEX = /^[A-Za-z0-9_-]{4,64}$/;
const VALID_OS_SET = new Set<PeerOs>([
  "windows",
  "macos",
  "linux",
  "android",
  "ios",
  "web",
]);

export function isValidRoomCode(room: string | null | undefined): room is string {
  return typeof room === "string" && ROOM_CODE_REGEX.test(room);
}

export function isValidPeerId(peerId: string | null | undefined): peerId is string {
  return typeof peerId === "string" && PEER_ID_REGEX.test(peerId);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePeerInfo(payload: unknown, expectedPeerId: string): PeerInfo | null {
  if (!isPlainObject(payload)) return null;
  const { peerId, deviceName, os, publicKey, guestMode } = payload;

  if (peerId !== expectedPeerId) return null;
  if (typeof deviceName !== "string" || deviceName.trim().length === 0 || deviceName.length > 128) {
    return null;
  }
  if (typeof os !== "string" || !VALID_OS_SET.has(os as PeerOs)) {
    return null;
  }
  if (typeof publicKey !== "string" || publicKey.trim().length === 0 || publicKey.length > 256) {
    return null;
  }
  if (typeof guestMode !== "boolean") {
    return null;
  }

  return {
    peerId,
    deviceName: deviceName.trim(),
    os: os as PeerOs,
    publicKey: publicKey.trim(),
    guestMode,
  };
}

function parseSdpOfferPayload(payload: unknown): SdpOfferPayload | null {
  if (!isPlainObject(payload)) return null;
  if (payload.type !== "offer" || typeof payload.sdp !== "string" || payload.sdp.length === 0) {
    return null;
  }
  return { type: "offer", sdp: payload.sdp };
}

function parseSdpAnswerPayload(payload: unknown): SdpAnswerPayload | null {
  if (!isPlainObject(payload)) return null;
  if (payload.type !== "answer" || typeof payload.sdp !== "string" || payload.sdp.length === 0) {
    return null;
  }
  return { type: "answer", sdp: payload.sdp };
}

function parseIceCandidatePayload(payload: unknown): IceCandidatePayload | null {
  if (!isPlainObject(payload)) return null;
  if (typeof payload.candidate !== "string") return null;

  const result: IceCandidatePayload = { candidate: payload.candidate };
  if (payload.sdpMid !== undefined) {
    if (payload.sdpMid !== null && typeof payload.sdpMid !== "string") return null;
    result.sdpMid = payload.sdpMid;
  }
  if (payload.sdpMLineIndex !== undefined) {
    if (
      payload.sdpMLineIndex !== null &&
      (typeof payload.sdpMLineIndex !== "number" || !Number.isInteger(payload.sdpMLineIndex))
    ) {
      return null;
    }
    result.sdpMLineIndex = payload.sdpMLineIndex;
  }
  if (payload.usernameFragment !== undefined) {
    if (payload.usernameFragment !== null && typeof payload.usernameFragment !== "string") {
      return null;
    }
    result.usernameFragment = payload.usernameFragment;
  }
  return result;
}

export type ParseResult =
  | { ok: true; message: ValidatedClientMessage }
  | { ok: false; code: string; reason: string };

export function parseClientSignalingMessage(
  rawText: string,
  expectedRoom: string,
  expectedPeerId: string
): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, code: "invalid_json", reason: "Payload must be valid JSON" };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, code: "invalid_envelope", reason: "Payload must be a JSON object" };
  }

  const { v, type, room, from, to, ts, payload } = parsed;
  if (v !== 1) {
    return { ok: false, code: "unsupported_version", reason: "Protocol version v must equal 1" };
  }
  if (room !== expectedRoom) {
    return { ok: false, code: "room_mismatch", reason: "Envelope room does not match socket room" };
  }
  if (from !== expectedPeerId) {
    return { ok: false, code: "sender_mismatch", reason: "Envelope from does not match socket peerId" };
  }
  const timestamp = typeof ts === "number" && Number.isFinite(ts) ? ts : Date.now();

  if (type === "join_room") {
    const peer = parsePeerInfo(payload, expectedPeerId);
    if (!peer) {
      return { ok: false, code: "invalid_join_payload", reason: "Invalid join_room payload" };
    }
    return {
      ok: true,
      message: {
        v: 1,
        type: "join_room",
        room: expectedRoom,
        from: expectedPeerId,
        to: null,
        ts: timestamp,
        payload: peer,
      },
    };
  }

  if (type === "sdp_offer" || type === "sdp_answer" || type === "ice_candidate") {
    if (!isValidPeerId(typeof to === "string" ? to : null) || to === expectedPeerId) {
      return { ok: false, code: "invalid_target", reason: "Missing or invalid target peerId" };
    }
    const targetPeerId = to as string;

    if (type === "sdp_offer") {
      const sdp = parseSdpOfferPayload(payload);
      if (!sdp) {
        return { ok: false, code: "invalid_sdp_offer", reason: "Invalid sdp_offer payload" };
      }
      return {
        ok: true,
        message: {
          v: 1,
          type: "sdp_offer",
          room: expectedRoom,
          from: expectedPeerId,
          to: targetPeerId,
          ts: timestamp,
          payload: sdp,
        },
      };
    }

    if (type === "sdp_answer") {
      const sdp = parseSdpAnswerPayload(payload);
      if (!sdp) {
        return { ok: false, code: "invalid_sdp_answer", reason: "Invalid sdp_answer payload" };
      }
      return {
        ok: true,
        message: {
          v: 1,
          type: "sdp_answer",
          room: expectedRoom,
          from: expectedPeerId,
          to: targetPeerId,
          ts: timestamp,
          payload: sdp,
        },
      };
    }

    const candidate = parseIceCandidatePayload(payload);
    if (!candidate) {
      return { ok: false, code: "invalid_ice_candidate", reason: "Invalid ice_candidate payload" };
    }
    return {
      ok: true,
      message: {
        v: 1,
        type: "ice_candidate",
        room: expectedRoom,
        from: expectedPeerId,
        to: targetPeerId,
        ts: timestamp,
        payload: candidate,
      },
    };
  }

  if (type === "turn_request") {
    let ttl: number | undefined;
    if (payload !== undefined && payload !== null) {
      if (!isPlainObject(payload)) {
        return { ok: false, code: "invalid_turn_request", reason: "Invalid turn_request payload" };
      }
      if (payload.ttl !== undefined) {
        if (typeof payload.ttl !== "number" || !Number.isFinite(payload.ttl) || payload.ttl <= 0) {
          return { ok: false, code: "invalid_turn_request", reason: "Invalid turn_request ttl" };
        }
        ttl = payload.ttl;
      }
    }
    return {
      ok: true,
      message: {
        v: 1,
        type: "turn_request",
        room: expectedRoom,
        from: expectedPeerId,
        to: null,
        ts: timestamp,
        payload: ttl !== undefined ? { ttl } : {},
      },
    };
  }

  return {
    ok: false,
    code: "unsupported_type",
    reason: "Only join_room, sdp_offer, sdp_answer, ice_candidate, and turn_request are accepted",
  };
}
