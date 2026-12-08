import { isValidRoomCode } from "./protocol";
import { consumeInvalidRoomLimit, consumeTurnRateLimit, getClientIp } from "./rate-limit";
import type { Env } from "./types";

export const PUBLIC_STUN_URL = "stun:stun.cloudflare.com:3478";
export const REST_FALLBACK_TTL_SECONDS = 3600;
export const BROKER_TURN_TTL_SECONDS = 600;
const DEFAULT_RELAY_CAP_MB = 1024;
const MAX_TURN_REQUEST_BODY_BYTES = 4096;

interface TurnRequestBody {
  room?: unknown;
  ttl?: unknown;
}

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

interface CloudflareTurnResponse {
  iceServers?: IceServerEntry | IceServerEntry[];
}

export function isSecretConfigured(value: string | undefined): value is string {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("replace_with_")) return false;
  return true;
}

export function resolveRelayCapMb(env: Env): number {
  const parsedCap = Number(env.RELAY_DAILY_LIMIT_MB);
  return Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : DEFAULT_RELAY_CAP_MB;
}

export function getCfTurnApiBase(env: Env): string {
  const custom = env.CF_TURN_API_BASE?.trim();
  if (custom) {
    return custom.replace(/\/+$/, "");
  }
  return "https://rtc.live.cloudflare.com";
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

async function readBodyWithByteLimit(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false }> {
  const headerLen = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    return { ok: false };
  }
  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false };
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

/**
 * Legacy REST endpoint retained for STUN-only bootstrap.
 * Ephemeral TURN credentials are minted exclusively inside RoomBroker after join_room.
 */
export async function handleTurnCredentials(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405, { Allow: "POST, OPTIONS" });
  }

  const clientIp = getClientIp(request);
  const limit = await consumeTurnRateLimit(env, clientIp);
  if (!limit.allowed) {
    return jsonResponse(
      { error: "Too many TURN credential requests. Try again later." },
      429,
      { "Retry-After": String(limit.retryAfterSec) }
    );
  }

  const bodyResult = await readBodyWithByteLimit(request, MAX_TURN_REQUEST_BODY_BYTES);
  if (!bodyResult.ok) {
    return jsonResponse({ error: "Request body too large" }, 413);
  }

  const rawBody = bodyResult.text;
  if (rawBody.trim().length > 0) {
    let parsed: TurnRequestBody;
    try {
      parsed = JSON.parse(rawBody) as TurnRequestBody;
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    if (parsed && typeof parsed === "object" && parsed.room !== undefined && parsed.room !== null) {
      if (typeof parsed.room !== "string" || !isValidRoomCode(parsed.room)) {
        const invalidLimit = await consumeInvalidRoomLimit(env, clientIp);
        if (!invalidLimit.allowed) {
          return jsonResponse(
            { error: "Too many invalid room attempts" },
            429,
            { "Retry-After": String(invalidLimit.retryAfterSec) }
          );
        }
        return jsonResponse({ error: "Invalid room code" }, 400);
      }
    }
  }

  const relayCapMb = resolveRelayCapMb(env);
  return jsonResponse({
    ttl: REST_FALLBACK_TTL_SECONDS,
    relayCapMb,
    fallback: "stun-only",
    iceServers: [{ urls: [PUBLIC_STUN_URL] }],
  });
}

export type MintTurnResult =
  | {
      ok: true;
      ttl: number;
      relayCapMb: number;
      fallback?: string;
      iceServers: IceServerEntry[];
      usernames: string[];
      customIdentifier: string;
    }
  | {
      ok: false;
      error: string;
    };

export async function mintTurnCredentialsForPeer(
  env: Env,
  room: string,
  peerId: string
): Promise<MintTurnResult> {
  const relayCapMb = resolveRelayCapMb(env);
  const customIdentifier = `r-${room}-p-${peerId}`;

  if (env.TURN_DISABLED === "true") {
    return {
      ok: true,
      ttl: BROKER_TURN_TTL_SECONDS,
      relayCapMb,
      fallback: "stun-only",
      iceServers: [{ urls: [PUBLIC_STUN_URL] }],
      usernames: [],
      customIdentifier,
    };
  }

  if (!isSecretConfigured(env.CF_TURN_TOKEN_ID) || !isSecretConfigured(env.CF_TURN_API_TOKEN)) {
    return {
      ok: true,
      ttl: BROKER_TURN_TTL_SECONDS,
      relayCapMb,
      fallback: "stun-only",
      iceServers: [{ urls: [PUBLIC_STUN_URL] }],
      usernames: [],
      customIdentifier,
    };
  }

  const endpoint = `${getCfTurnApiBase(env)}/v1/turn/keys/${encodeURIComponent(
    env.CF_TURN_TOKEN_ID
  )}/credentials/generate-ice-servers`;

  let cfRes: Response;
  try {
    cfRes = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ttl: BROKER_TURN_TTL_SECONDS,
        customIdentifier,
      }),
    });
  } catch {
    return { ok: false, error: "Failed to mint TURN credentials" };
  }

  if (!cfRes.ok) {
    return { ok: false, error: "Failed to mint TURN credentials" };
  }

  const data = (await cfRes.json()) as CloudflareTurnResponse;
  const normalizedServers: IceServerEntry[] = Array.isArray(data.iceServers)
    ? data.iceServers
    : data.iceServers && typeof data.iceServers === "object"
      ? [data.iceServers]
      : [{ urls: [PUBLIC_STUN_URL] }];

  const usernames = new Set<string>();
  for (const entry of normalizedServers) {
    if (typeof entry.username === "string" && entry.username.length > 0) {
      usernames.add(entry.username);
    }
  }

  return {
    ok: true,
    ttl: BROKER_TURN_TTL_SECONDS,
    relayCapMb,
    iceServers: normalizedServers.length > 0 ? normalizedServers : [{ urls: [PUBLIC_STUN_URL] }],
    usernames: Array.from(usernames),
    customIdentifier,
  };
}

export async function revokeTurnCredential(env: Env, username: string): Promise<boolean> {
  if (
    !username ||
    !isSecretConfigured(env.CF_TURN_TOKEN_ID) ||
    !isSecretConfigured(env.CF_TURN_API_TOKEN)
  ) {
    return false;
  }

  const endpoint = `${getCfTurnApiBase(env)}/v1/turn/keys/${encodeURIComponent(
    env.CF_TURN_TOKEN_ID
  )}/credentials/${encodeURIComponent(username)}/revoke`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
        "Content-Type": "application/json",
      },
    });
    return res.ok;
  } catch {
    return false;
  }
}
