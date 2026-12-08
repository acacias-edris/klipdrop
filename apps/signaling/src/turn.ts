import { isValidRoomCode } from "./protocol";
import { getClientIp, invalidRoomLimiter, turnRateLimiter } from "./rate-limit";
import type { Env } from "./types";

const DEFAULT_TTL_SECONDS = 3600; // 1-hour TTL per ARCHITECTURE.md §4
const DEFAULT_RELAY_CAP_MB = 1024;
const PUBLIC_STUN_URL = "stun:stun.cloudflare.com:3478";

interface TurnRequestBody {
  room?: unknown;
  ttl?: unknown;
}

interface CloudflareTurnResponse {
  iceServers?: unknown[];
}

function isSecretConfigured(value: string | undefined): value is string {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("replace_with_")) return false;
  return true;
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

export async function handleTurnCredentials(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405, { Allow: "POST, OPTIONS" });
  }

  const clientIp = getClientIp(request);
  const limit = turnRateLimiter.consume(clientIp);
  if (!limit.allowed) {
    return jsonResponse(
      { error: "Too many TURN credential requests. Try again later." },
      429,
      { "Retry-After": String(limit.retryAfterSec) }
    );
  }

  let room: string | undefined;
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (contentLength > 4096) {
    return jsonResponse({ error: "Request body too large" }, 413);
  }

  const rawBody = await request.text();
  if (rawBody.trim().length > 0) {
    let parsed: TurnRequestBody;
    try {
      parsed = JSON.parse(rawBody) as TurnRequestBody;
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    if (parsed && typeof parsed === "object" && parsed.room !== undefined && parsed.room !== null) {
      if (typeof parsed.room !== "string" || !isValidRoomCode(parsed.room)) {
        const invalidLimit = invalidRoomLimiter.consume(clientIp);
        if (!invalidLimit.allowed) {
          return jsonResponse(
            { error: "Too many invalid room attempts" },
            429,
            { "Retry-After": String(invalidLimit.retryAfterSec) }
          );
        }
        return jsonResponse({ error: "Invalid room code" }, 400);
      }
      room = parsed.room;
    }
  }

  const parsedCap = Number(env.RELAY_DAILY_LIMIT_MB);
  const relayCapMb =
    Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : DEFAULT_RELAY_CAP_MB;

  // Graceful fallback to public STUN-only during local `wrangler dev` when secrets are absent
  if (!isSecretConfigured(env.CF_TURN_TOKEN_ID) || !isSecretConfigured(env.CF_TURN_API_TOKEN)) {
    return jsonResponse({
      ttl: DEFAULT_TTL_SECONDS,
      relayCapMb,
      fallback: "stun-only",
      iceServers: [{ urls: [PUBLIC_STUN_URL] }],
    });
  }

  const customIdentifier = room ? `room-${room}` : "klipdrop-session";
  const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
    env.CF_TURN_TOKEN_ID
  )}/credentials/generate-ice-servers`;

  const cfRes = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ttl: DEFAULT_TTL_SECONDS,
      customIdentifier,
    }),
  });

  if (!cfRes.ok) {
    return jsonResponse(
      { error: "Failed to mint TURN credentials", upstreamStatus: cfRes.status },
      502
    );
  }

  const data = (await cfRes.json()) as CloudflareTurnResponse;
  return jsonResponse({
    ttl: DEFAULT_TTL_SECONDS,
    relayCapMb,
    iceServers: Array.isArray(data.iceServers)
      ? data.iceServers
      : [{ urls: [PUBLIC_STUN_URL] }],
  });
}
