interface WindowBucket {
  timestamps: number[];
  distinctKeys?: Map<string, number>;
}

const MAX_TRACKED_KEYS = 4_096;

/**
 * Lightweight in-memory sliding-window rate limiter per Worker isolate.
 * Rejects brute-force probes before invoking Durable Objects to protect
 * Cloudflare Workers Free Plan request quotas.
 */
export class SlidingWindowLimiter {
  private readonly buckets = new Map<string, WindowBucket>();
  private readonly maxHits: number;
  private readonly windowMs: number;

  constructor(maxHits: number, windowMs: number) {
    this.maxHits = maxHits;
    this.windowMs = windowMs;
  }

  consume(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    this.pruneIfNeeded(now);
    const cutoff = now - this.windowMs;
    const bucket = this.buckets.get(key) ?? { timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

    if (bucket.timestamps.length >= this.maxHits) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.buckets.set(key, bucket);
      return { allowed: false, retryAfterSec };
    }

    bucket.timestamps.push(now);
    this.buckets.set(key, bucket);
    return { allowed: true, retryAfterSec: 0 };
  }

  consumeDistinct(
    key: string,
    subKey: string,
    now = Date.now()
  ): { allowed: boolean; retryAfterSec: number } {
    this.pruneIfNeeded(now);
    const cutoff = now - this.windowMs;
    const bucket = this.buckets.get(key) ?? { timestamps: [], distinctKeys: new Map() };
    const distinct = bucket.distinctKeys ?? new Map<string, number>();

    for (const [k, ts] of distinct.entries()) {
      if (ts <= cutoff) {
        distinct.delete(k);
      }
    }

    if (!distinct.has(subKey) && distinct.size >= this.maxHits) {
      let oldest = now;
      for (const ts of distinct.values()) {
        if (ts < oldest) oldest = ts;
      }
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      bucket.distinctKeys = distinct;
      this.buckets.set(key, bucket);
      return { allowed: false, retryAfterSec };
    }

    distinct.set(subKey, now);
    bucket.distinctKeys = distinct;
    this.buckets.set(key, bucket);
    return { allowed: true, retryAfterSec: 0 };
  }

  private pruneIfNeeded(now: number): void {
    if (this.buckets.size < MAX_TRACKED_KEYS) {
      return;
    }
    const cutoff = now - this.windowMs;
    for (const [key, bucket] of this.buckets.entries()) {
      const hasFreshTs = bucket.timestamps.some((t) => t > cutoff);
      let hasFreshDistinct = false;
      if (bucket.distinctKeys) {
        for (const ts of bucket.distinctKeys.values()) {
          if (ts > cutoff) {
            hasFreshDistinct = true;
            break;
          }
        }
      }
      if (!hasFreshTs && !hasFreshDistinct) {
        this.buckets.delete(key);
      }
    }
    // Hard cap fallback: evict oldest inserted entries if still above limit
    while (this.buckets.size >= MAX_TRACKED_KEYS) {
      const firstKey = this.buckets.keys().next().value;
      if (firstKey === undefined) break;
      this.buckets.delete(firstKey);
    }
  }
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return "local";
}

// 15 TURN credential requests per 10 minutes per IP (ARCHITECTURE.md §4)
export const turnRateLimiter = new SlidingWindowLimiter(15, 10 * 60 * 1000);

// 10 invalid room attempts per 10 minutes per IP
export const invalidRoomLimiter = new SlidingWindowLimiter(10, 10 * 60 * 1000);

// 20 distinct room probes per 10 minutes per IP (anti-enumeration)
export const roomProbeLimiter = new SlidingWindowLimiter(20, 10 * 60 * 1000);
