import type { Env } from "./types";

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
}

export const TURN_RATE_LIMIT = { bucket: "turn", maxHits: 15, windowMs: 10 * 60 * 1000 } as const;
export const INVALID_ROOM_RATE_LIMIT = { bucket: "invalid_room", maxHits: 10, windowMs: 10 * 60 * 1000 } as const;
export const ROOM_PROBE_RATE_LIMIT = { bucket: "room_probe", maxHits: 20, windowMs: 10 * 60 * 1000 } as const;

export function ipKey(ip: string): string {
  const normalized = ip.trim();
  if (normalized.startsWith("::ffff:") && normalized.includes(".")) {
    return `4:${normalized.slice(7)}`;
  }
  if (!normalized.includes(":")) return `4:${normalized}`;
  const [head, tail = ""] = normalized.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `6:${full.slice(0, 4).map((x) => x.padStart(4, "0")).join(":")}`;
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  return "127.0.0.1";
}

function getTurnBudgetStub(env: Env) {
  return env.TURN_BUDGET.get(env.TURN_BUDGET.idFromName("global"));
}

export async function consumeTurnRateLimit(env: Env, ip: string): Promise<RateLimitResult> {
  const budget = getTurnBudgetStub(env);
  return budget.consumeLimit(
    TURN_RATE_LIMIT.bucket,
    ipKey(ip),
    TURN_RATE_LIMIT.maxHits,
    TURN_RATE_LIMIT.windowMs
  );
}

export async function consumeInvalidRoomLimit(env: Env, ip: string): Promise<RateLimitResult> {
  const budget = getTurnBudgetStub(env);
  return budget.consumeLimit(
    INVALID_ROOM_RATE_LIMIT.bucket,
    ipKey(ip),
    INVALID_ROOM_RATE_LIMIT.maxHits,
    INVALID_ROOM_RATE_LIMIT.windowMs
  );
}

export async function consumeRoomProbeLimit(
  env: Env,
  ip: string,
  room: string
): Promise<RateLimitResult> {
  const budget = getTurnBudgetStub(env);
  return budget.consumeDistinctLimit(
    ROOM_PROBE_RATE_LIMIT.bucket,
    ipKey(ip),
    room,
    ROOM_PROBE_RATE_LIMIT.maxHits,
    ROOM_PROBE_RATE_LIMIT.windowMs
  );
}
