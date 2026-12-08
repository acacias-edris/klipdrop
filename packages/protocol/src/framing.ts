import {
  CHUNK_SIZE,
  DATA_HEADER_BYTES,
  ROOM_CODE_ALPHABET,
  type ControlMessage,
  type DataChunkHeader,
  type DecodedDataFrame,
} from "./types";

const ROOM_CODE_VALID_REGEX = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;

/**
 * Encodes a 16-byte Big-Endian binary chunk header + payload bytes per PROTOCOL.md §2.2.
 */
export function encodeDataFrame(
  header: DataChunkHeader,
  payload: Uint8Array
): Uint8Array {
  if (!Number.isInteger(header.transferId) || header.transferId < 0 || header.transferId > 0xffffffff) {
    throw new RangeError(`Invalid transferId: ${header.transferId}`);
  }
  if (!Number.isInteger(header.chunkIndex) || header.chunkIndex < 0 || header.chunkIndex > 0xffffffff) {
    throw new RangeError(`Invalid chunkIndex: ${header.chunkIndex}`);
  }
  if (payload.byteLength > CHUNK_SIZE) {
    throw new RangeError(`Payload exceeds CHUNK_SIZE (${CHUNK_SIZE} bytes): ${payload.byteLength}`);
  }
  if (header.payloadLen !== payload.byteLength) {
    throw new RangeError(
      `Header payloadLen (${header.payloadLen}) must equal payload.byteLength (${payload.byteLength})`
    );
  }

  const frame = new Uint8Array(DATA_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, DATA_HEADER_BYTES);
  view.setUint32(0, header.transferId >>> 0, false);
  view.setUint32(4, header.chunkIndex >>> 0, false);
  view.setUint32(8, header.payloadLen >>> 0, false);
  view.setUint32(12, header.flags >>> 0, false);
  frame.set(payload, DATA_HEADER_BYTES);
  return frame;
}

/**
 * Decodes a 16-byte Big-Endian binary chunk frame into header fields + zero-copy payload view.
 */
export function decodeDataFrame(input: ArrayBuffer | Uint8Array): DecodedDataFrame {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < DATA_HEADER_BYTES) {
    throw new RangeError(`Data frame too short: ${bytes.byteLength} bytes`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, DATA_HEADER_BYTES);
  const transferId = view.getUint32(0, false);
  const chunkIndex = view.getUint32(4, false);
  const payloadLen = view.getUint32(8, false);
  const flags = view.getUint32(12, false);

  if (payloadLen > CHUNK_SIZE) {
    throw new RangeError(`Frame payloadLen exceeds CHUNK_SIZE: ${payloadLen}`);
  }
  if (bytes.byteLength !== DATA_HEADER_BYTES + payloadLen) {
    throw new RangeError(
      `Frame length mismatch: expected ${DATA_HEADER_BYTES + payloadLen}, got ${bytes.byteLength}`
    );
  }

  return {
    header: { transferId, chunkIndex, payloadLen, flags },
    payload: bytes.subarray(DATA_HEADER_BYTES),
  };
}

export function encodeControlMessage(message: ControlMessage): string {
  return JSON.stringify(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseControlMessage(raw: string): ControlMessage {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
    throw new Error("Control message must be a JSON object with a string type");
  }

  switch (parsed.type) {
    case "hello": {
      if (
        parsed.v !== 1 ||
        typeof parsed.deviceId !== "string" ||
        typeof parsed.deviceName !== "string" ||
        typeof parsed.os !== "string" ||
        typeof parsed.publicKey !== "string" ||
        typeof parsed.nonce !== "string" ||
        typeof parsed.sig !== "string" ||
        typeof parsed.trusted !== "boolean"
      ) {
        throw new Error("Invalid hello control message");
      }
      return parsed as unknown as ControlMessage;
    }
    case "clipboard_item": {
      if (
        typeof parsed.itemId !== "string" ||
        typeof parsed.kind !== "string" ||
        typeof parsed.mime !== "string" ||
        (parsed.text !== null && typeof parsed.text !== "string") ||
        (parsed.imageTransferId !== null && typeof parsed.imageTransferId !== "number") ||
        typeof parsed.byteLength !== "number" ||
        typeof parsed.sha256 !== "string" ||
        typeof parsed.sensitive !== "boolean" ||
        typeof parsed.createdAt !== "number"
      ) {
        throw new Error("Invalid clipboard_item control message");
      }
      return parsed as unknown as ControlMessage;
    }
    case "file_offer": {
      if (
        typeof parsed.transferId !== "number" ||
        parsed.transferId < 1 ||
        typeof parsed.batchId !== "string" ||
        typeof parsed.relPath !== "string" ||
        typeof parsed.size !== "number" ||
        parsed.size < 0 ||
        typeof parsed.mime !== "string" ||
        typeof parsed.sha256 !== "string" ||
        typeof parsed.mtimeMs !== "number"
      ) {
        throw new Error("Invalid file_offer control message");
      }
      return parsed as unknown as ControlMessage;
    }
    case "file_accept": {
      if (
        typeof parsed.transferId !== "number" ||
        typeof parsed.action !== "string" ||
        typeof parsed.resolvedName !== "string" ||
        typeof parsed.resumeOffset !== "number" ||
        parsed.resumeOffset < 0 ||
        parsed.resumeOffset % CHUNK_SIZE !== 0
      ) {
        throw new Error("Invalid file_accept control message");
      }
      return parsed as unknown as ControlMessage;
    }
    case "file_ack": {
      if (
        typeof parsed.transferId !== "number" ||
        typeof parsed.status !== "string" ||
        typeof parsed.bytesReceived !== "number" ||
        typeof parsed.sha256 !== "string" ||
        (parsed.error !== null && typeof parsed.error !== "string")
      ) {
        throw new Error("Invalid file_ack control message");
      }
      return parsed as unknown as ControlMessage;
    }
    case "guest_drop_mode": {
      if (
        typeof parsed.enabled !== "boolean" ||
        typeof parsed.maxFiles !== "number" ||
        typeof parsed.maxTotalBytes !== "number" ||
        typeof parsed.clipboardVisible !== "boolean"
      ) {
        throw new Error("Invalid guest_drop_mode control message");
      }
      return parsed as unknown as ControlMessage;
    }
    default:
      throw new Error(`Unsupported control message type: ${parsed.type}`);
  }
}

function isWindowsReservedName(lowerSeg: string): boolean {
  const stem = lowerSeg.split(".")[0] ?? "";
  if (stem === "con" || stem === "prn" || stem === "aux" || stem === "nul") {
    return true;
  }
  return /^(com|lpt)[1-9]$/.test(stem);
}

const utf8Encoder = new TextEncoder();

/**
 * Guards against path traversal, bidi spoofing, control chars, and reserved names.
 * Returns NFC-normalized slash-delimited relative path or null if unsafe.
 */
export function sanitizeRelPath(relPath: string): string | null {
  const norm = relPath.normalize("NFC");
  if (!norm || utf8Encoder.encode(norm).byteLength > 1024 || norm.startsWith("/")) {
    return null;
  }
  const segments = norm.split("/");
  if (segments.length === 0 || segments.length > 16) return null;

  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || utf8Encoder.encode(seg).byteLength > 255) {
      return null;
    }
    if (seg.endsWith(" ") || seg.endsWith(".")) {
      return null;
    }
    for (let i = 0; i < seg.length; i++) {
      const code = seg.charCodeAt(i);
      const ch = seg[i]!;
      if (
        code < 0x20 ||
        code === 0x7f ||
        (code >= 0x80 && code <= 0x9f) ||
        '\\:*?"<>|'.includes(ch) ||
        (code >= 0x200b && code <= 0x200f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069) ||
        code === 0x061c ||
        code === 0xfeff
      ) {
        return null;
      }
    }
    const lower = seg.toLowerCase();
    if (
      isWindowsReservedName(lower) ||
      lower.endsWith(".klipdrop.part") ||
      lower.endsWith(".klipdrop.meta")
    ) {
      return null;
    }
  }
  return segments.join("/");
}

export function normalizeRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function isValidRoomCode(raw: string): boolean {
  return ROOM_CODE_VALID_REGEX.test(normalizeRoomCode(raw));
}

export function formatRoomCode(code: string): string {
  const clean = normalizeRoomCode(code);
  if (clean.length === 6) {
    return `${clean.slice(0, 3)}-${clean.slice(3)}`;
  }
  return clean;
}

/**
 * Generates an RFC 4122 v4 UUID safely across both Secure Contexts (HTTPS / localhost)
 * and plain-HTTP LAN origins (`window.isSecureContext === false`) where
 * `crypto.randomUUID` is unavailable.
 */
export function safeRandomUUID(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function generateRoomCode(): string {
  const random = new Uint8Array(6);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(random);
  } else {
    for (let i = 0; i < 6; i++) {
      random[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = "";
  for (let i = 0; i < 6; i++) {
    const byte = random[i] ?? 0;
    out += ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length];
  }
  return out;
}
