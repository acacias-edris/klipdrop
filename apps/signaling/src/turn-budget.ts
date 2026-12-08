import { DurableObject } from "cloudflare:workers";
import { isSecretConfigured, revokeTurnCredential } from "./turn";
import type { Env } from "./types";

const MONTHLY_EGRESS_CAP_BYTES = 800 * 1_000_000_000; // 800 GB/month
const DAILY_IDENTIFIER_CAP_BYTES = 2 * 1_000_000_000; // 2 GB / 24h (2x client soft cap)
const BLOCK_DURATION_MS = 24 * 60 * 60 * 1000;
const ISSUED_RETENTION_MS = 48 * 60 * 60 * 1000;
const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";

interface GraphQlTurnGroup {
  dimensions?: {
    customIdentifier?: string;
  };
  sum?: {
    egressBytes?: number;
  };
}

interface GraphQlResponse {
  data?: {
    viewer?: {
      accounts?: Array<{
        callsTurnUsageAdaptiveGroups?: GraphQlTurnGroup[];
      }>;
    };
  };
  errors?: unknown[];
}

function currentUtcMonthKey(now = Date.now()): string {
  const d = new Date(now);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export class TurnBudget extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS budget_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blocked_entities (
        entity_key TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS issued_creds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        custom_identifier TEXT NOT NULL,
        room TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        ip_key TEXT NOT NULL,
        username TEXT NOT NULL,
        issued_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_issued_creds_cid ON issued_creds(custom_identifier);
      CREATE TABLE IF NOT EXISTS rate_hits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rate_hits_lookup ON rate_hits(bucket, key, ts);
      CREATE TABLE IF NOT EXISTS rate_distinct (
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        sub_key TEXT NOT NULL,
        ts INTEGER NOT NULL,
        PRIMARY KEY (bucket, key, sub_key)
      );
      CREATE INDEX IF NOT EXISTS idx_rate_distinct_lookup ON rate_distinct(bucket, key, ts);
    `);
  }

  async allowIssue(
    ipKeyVal: string,
    room?: string,
    peerId?: string
  ): Promise<{ allowed: boolean; reason?: string }> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM blocked_entities WHERE expires_at <= ?", now);

    const monthKey = currentUtcMonthKey(now);
    const storedMonth = this.getState("month_key");
    if (storedMonth !== monthKey) {
      this.setState("month_key", monthKey);
      this.setState("monthly_egress_bytes", "0");
      this.setState("global_blocked", "0");
    }

    if (this.getState("global_blocked") === "1") {
      return { allowed: false, reason: "monthly_budget_exhausted" };
    }

    const keysToCheck = [`ip:${ipKeyVal}`];
    if (room) keysToCheck.push(`room:${room}`);
    if (room && peerId) keysToCheck.push(`id:r-${room}-p-${peerId}`);

    for (const entityKey of keysToCheck) {
      const row = this.ctx.storage.sql
        .exec<{ entity_key: string }>(
          "SELECT entity_key FROM blocked_entities WHERE entity_key = ? AND expires_at > ? LIMIT 1",
          entityKey,
          now
        )
        .toArray()[0];
      if (row) {
        return { allowed: false, reason: "blocked" };
      }
    }

    return { allowed: true };
  }

  async recordIssued(
    customIdentifier: string,
    room: string,
    peerId: string,
    ipKeyVal: string,
    usernames: string[]
  ): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "DELETE FROM issued_creds WHERE issued_at < ?",
      now - ISSUED_RETENTION_MS
    );

    for (const username of usernames) {
      this.ctx.storage.sql.exec(
        "INSERT INTO issued_creds (custom_identifier, room, peer_id, ip_key, username, issued_at) VALUES (?, ?, ?, ?, ?, ?)",
        customIdentifier,
        room,
        peerId,
        ipKeyVal,
        username,
        now
      );
    }
  }

  async consumeLimit(
    bucket: string,
    key: string,
    maxHits: number,
    windowMs: number
  ): Promise<{ allowed: boolean; retryAfterSec: number }> {
    const now = Date.now();
    const cutoff = now - windowMs;
    this.ctx.storage.sql.exec(
      "DELETE FROM rate_hits WHERE bucket = ? AND key = ? AND ts <= ?",
      bucket,
      key,
      cutoff
    );

    const rows = this.ctx.storage.sql
      .exec<{ ts: number }>(
        "SELECT ts FROM rate_hits WHERE bucket = ? AND key = ? ORDER BY ts ASC",
        bucket,
        key
      )
      .toArray();

    if (rows.length >= maxHits) {
      const oldest = rows[0]?.ts ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO rate_hits (bucket, key, ts) VALUES (?, ?, ?)",
      bucket,
      key,
      now
    );
    return { allowed: true, retryAfterSec: 0 };
  }

  async consumeDistinctLimit(
    bucket: string,
    key: string,
    subKey: string,
    maxHits: number,
    windowMs: number
  ): Promise<{ allowed: boolean; retryAfterSec: number }> {
    const now = Date.now();
    const cutoff = now - windowMs;
    this.ctx.storage.sql.exec(
      "DELETE FROM rate_distinct WHERE bucket = ? AND key = ? AND ts <= ?",
      bucket,
      key,
      cutoff
    );

    const existing = this.ctx.storage.sql
      .exec<{ sub_key: string }>(
        "SELECT sub_key FROM rate_distinct WHERE bucket = ? AND key = ? AND sub_key = ? LIMIT 1",
        bucket,
        key,
        subKey
      )
      .toArray()[0];

    if (!existing) {
      const rows = this.ctx.storage.sql
        .exec<{ ts: number }>(
          "SELECT ts FROM rate_distinct WHERE bucket = ? AND key = ? ORDER BY ts ASC",
          bucket,
          key
        )
        .toArray();

      if (rows.length >= maxHits) {
        const oldest = rows[0]?.ts ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
        return { allowed: false, retryAfterSec };
      }
    }

    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO rate_distinct (bucket, key, sub_key, ts) VALUES (?, ?, ?, ?)",
      bucket,
      key,
      subKey,
      now
    );
    return { allowed: true, retryAfterSec: 0 };
  }

  async runAnalyticsCheck(): Promise<void> {
    if (
      !isSecretConfigured(this.env.CF_ACCOUNT_ID) ||
      !isSecretConfigured(this.env.CF_ANALYTICS_TOKEN)
    ) {
      return;
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const monthStart = new Date(now);
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const monthStartIso = monthStart.toISOString();
    const dayAgoIso = new Date(now - 24 * 60 * 60 * 1000).toISOString();

    // 1. Monthly global egress breaker (800 GB/month)
    const monthlyQuery = `
      query MonthlyTurnUsage($accountTag: String!, $start: Time!, $end: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            callsTurnUsageAdaptiveGroups(
              filter: { datetimeMinute_geq: $start, datetimeMinute_leq: $end }
              limit: 1
            ) {
              sum {
                egressBytes
              }
            }
          }
        }
      }
    `;

    const monthlyRes = await this.queryGraphQl(monthlyQuery, {
      accountTag: this.env.CF_ACCOUNT_ID,
      start: monthStartIso,
      end: nowIso,
    });

    const monthlyGroups =
      monthlyRes?.data?.viewer?.accounts?.[0]?.callsTurnUsageAdaptiveGroups ?? [];
    let monthlyEgress = 0;
    for (const group of monthlyGroups) {
      monthlyEgress += Number(group.sum?.egressBytes ?? 0);
    }

    const monthKey = currentUtcMonthKey(now);
    this.setState("month_key", monthKey);
    this.setState("monthly_egress_bytes", String(monthlyEgress));
    this.setState(
      "global_blocked",
      monthlyEgress >= MONTHLY_EGRESS_CAP_BYTES ? "1" : "0"
    );

    // 2. Per-customIdentifier 24h abuse check (> 2 GB in 24h)
    const perIdQuery = `
      query DailyTurnUsageByIdentifier($accountTag: String!, $start: Time!, $end: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            callsTurnUsageAdaptiveGroups(
              filter: { datetimeMinute_geq: $start, datetimeMinute_leq: $end }
              limit: 100
              orderBy: [sum_egressBytes_DESC]
            ) {
              dimensions {
                customIdentifier
              }
              sum {
                egressBytes
              }
            }
          }
        }
      }
    `;

    const perIdRes = await this.queryGraphQl(perIdQuery, {
      accountTag: this.env.CF_ACCOUNT_ID,
      start: dayAgoIso,
      end: nowIso,
    });

    const idGroups =
      perIdRes?.data?.viewer?.accounts?.[0]?.callsTurnUsageAdaptiveGroups ?? [];

    const expiresAt = now + BLOCK_DURATION_MS;
    for (const group of idGroups) {
      const egress = Number(group.sum?.egressBytes ?? 0);
      const cid = group.dimensions?.customIdentifier?.trim();
      if (!cid || egress <= DAILY_IDENTIFIER_CAP_BYTES) continue;

      this.blockEntity(`id:${cid}`, "daily_egress_exceeded", expiresAt);

      const matches = this.ctx.storage.sql
        .exec<{ room: string; ip_key: string; username: string }>(
          "SELECT DISTINCT room, ip_key, username FROM issued_creds WHERE custom_identifier = ?",
          cid
        )
        .toArray();

      const usernamesToRevoke = new Set<string>();
      for (const row of matches) {
        if (row.room) {
          this.blockEntity(`room:${row.room}`, "daily_egress_exceeded", expiresAt);
        }
        if (row.ip_key) {
          this.blockEntity(`ip:${row.ip_key}`, "daily_egress_exceeded", expiresAt);
        }
        if (row.username) {
          usernamesToRevoke.add(row.username);
        }
      }

      if (usernamesToRevoke.size > 0) {
        await Promise.allSettled(
          Array.from(usernamesToRevoke).map((username) =>
            revokeTurnCredential(this.env, username)
          )
        );
        this.ctx.storage.sql.exec(
          "DELETE FROM issued_creds WHERE custom_identifier = ?",
          cid
        );
      }
    }
  }

  private async queryGraphQl(
    query: string,
    variables: Record<string, string>
  ): Promise<GraphQlResponse | null> {
    try {
      const res = await fetch(GRAPHQL_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.env.CF_ANALYTICS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
      });
      if (!res.ok) return null;
      return (await res.json()) as GraphQlResponse;
    } catch {
      return null;
    }
  }

  private blockEntity(entityKey: string, reason: string, expiresAt: number): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO blocked_entities (entity_key, reason, expires_at) VALUES (?, ?, ?)",
      entityKey,
      reason,
      expiresAt
    );
  }

  private getState(key: string): string | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM budget_state WHERE key = ? LIMIT 1",
        key
      )
      .toArray()[0];
    return row?.value ?? null;
  }

  private setState(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO budget_state (key, value) VALUES (?, ?)",
      key,
      value
    );
  }
}
