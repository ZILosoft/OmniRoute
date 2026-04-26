/**
 * Quota Share — per-API-key window quotas for shared upstream subscriptions.
 *
 * Used when several users share a single provider connection (e.g. one
 * Claude Pro subscription split between two API keys). Aggregates per-key
 * consumption from `usage_history` and compares it to the limits stored on
 * the API key (`quota_window`, `quota_window_max_tokens`,
 * `quota_window_max_cost_usd`, `max_quota_share_pct`).
 *
 * @module lib/quotaShare
 */

import { getDbInstance } from "@/lib/db/core";

export type QuotaWindowType = "daily" | "weekly" | "monthly" | "provider_session";

export interface QuotaWindowBounds {
  /** ISO-8601 timestamp (inclusive). */
  fromIso: string;
  /** ISO-8601 timestamp (inclusive upper bound — usually `now`). */
  toIso: string;
  /** ISO-8601 timestamp when the window resets and counters drop. */
  resetAtIso: string | null;
  /** Effective window — `provider_session` falls back to `daily` if no snapshot. */
  effectiveWindow: QuotaWindowType;
}

export interface ConsumptionRow {
  tokens: number;
  costUsd: number;
}

export interface CheckArgs {
  apiKeyId: string;
  connectionId: string | null;
  quotaWindow: QuotaWindowType | null | undefined;
  quotaWindowMaxTokens: number | null | undefined;
  quotaWindowMaxCostUsd: number | null | undefined;
  maxQuotaSharePct: number | null | undefined;
  now?: Date;
}

export interface CheckResult {
  allowed: boolean;
  /** Which limit tripped, if any. */
  reason?: "tokens" | "cost_usd" | "share_pct";
  /** Human-readable message for 429 body. */
  message?: string;
  bounds: QuotaWindowBounds;
  used: ConsumptionRow;
  /** Connection-wide consumption — used when share_pct trips. */
  connectionUsed?: ConsumptionRow;
  /** Soft caps that were configured. Useful for response headers. */
  limits: {
    tokens: number | null;
    costUsd: number | null;
    sharePct: number | null;
  };
}

interface DbLike {
  prepare: <TRow = unknown>(
    sql: string
  ) => {
    all: (...params: unknown[]) => TRow[];
    get: (...params: unknown[]) => TRow | undefined;
  };
}

interface SnapshotRow {
  next_reset_at?: string | null;
  window_duration_ms?: number | null;
  remaining_percentage?: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function startOfUtcWeek(d: Date): Date {
  const day = startOfUtcDay(d);
  // Treat Monday as the first day of the week.
  const dow = day.getUTCDay(); // 0=Sun..6=Sat
  const offset = (dow + 6) % 7;
  return new Date(day.getTime() - offset * DAY_MS);
}

function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

function loadLatestSnapshot(connectionId: string): SnapshotRow | null {
  const db = getDbInstance() as unknown as DbLike;
  const row = db
    .prepare<SnapshotRow>(
      "SELECT next_reset_at, window_duration_ms, remaining_percentage FROM quota_snapshots WHERE connection_id = ? ORDER BY created_at DESC LIMIT 1"
    )
    .get(connectionId);
  return row ?? null;
}

/**
 * Resolve the [from, to] window for the given quota window type.
 *
 * For `provider_session` we look at the latest `quota_snapshots` row for the
 * connection and pin the window to `[next_reset_at - window_duration_ms,
 * next_reset_at]`. If no snapshot exists we fall back to `daily`.
 */
export function resolveWindowBounds(
  windowType: QuotaWindowType,
  connectionId: string | null,
  now: Date = new Date()
): QuotaWindowBounds {
  const nowIso = now.toISOString();

  if (windowType === "provider_session") {
    if (!connectionId) {
      return resolveWindowBounds("daily", null, now);
    }
    const snap = loadLatestSnapshot(connectionId);
    const resetAt = snap?.next_reset_at ? new Date(snap.next_reset_at) : null;
    const durationMs =
      typeof snap?.window_duration_ms === "number" && snap.window_duration_ms > 0
        ? snap.window_duration_ms
        : 0;
    if (
      resetAt &&
      !isNaN(resetAt.getTime()) &&
      durationMs > 0 &&
      resetAt.getTime() > now.getTime()
    ) {
      const from = new Date(resetAt.getTime() - durationMs);
      return {
        fromIso: from.toISOString(),
        toIso: nowIso,
        resetAtIso: resetAt.toISOString(),
        effectiveWindow: "provider_session",
      };
    }
    return resolveWindowBounds("daily", connectionId, now);
  }

  if (windowType === "weekly") {
    const from = startOfUtcWeek(now);
    return {
      fromIso: from.toISOString(),
      toIso: nowIso,
      resetAtIso: new Date(from.getTime() + WEEK_MS).toISOString(),
      effectiveWindow: "weekly",
    };
  }

  if (windowType === "monthly") {
    const from = startOfUtcMonth(now);
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return {
      fromIso: from.toISOString(),
      toIso: nowIso,
      resetAtIso: next.toISOString(),
      effectiveWindow: "monthly",
    };
  }

  // daily
  const from = startOfUtcDay(now);
  return {
    fromIso: from.toISOString(),
    toIso: nowIso,
    resetAtIso: new Date(from.getTime() + DAY_MS).toISOString(),
    effectiveWindow: "daily",
  };
}

interface SumRow {
  tokens?: number | null;
  cost?: number | null;
}

/** Sum input+output tokens and cost_usd from usage_history within the window. */
export function getKeyConsumption(
  apiKeyId: string,
  connectionId: string | null,
  bounds: QuotaWindowBounds
): ConsumptionRow {
  if (!apiKeyId) return { tokens: 0, costUsd: 0 };
  const db = getDbInstance() as unknown as DbLike;

  const sql = connectionId
    ? `SELECT
         COALESCE(SUM(tokens_input), 0) + COALESCE(SUM(tokens_output), 0) AS tokens,
         COALESCE(SUM(cost_usd), 0) AS cost
       FROM usage_history
       WHERE api_key_id = ?
         AND connection_id = ?
         AND timestamp >= ?
         AND timestamp <= ?`
    : `SELECT
         COALESCE(SUM(tokens_input), 0) + COALESCE(SUM(tokens_output), 0) AS tokens,
         COALESCE(SUM(cost_usd), 0) AS cost
       FROM usage_history
       WHERE api_key_id = ?
         AND timestamp >= ?
         AND timestamp <= ?`;

  const row = connectionId
    ? db.prepare<SumRow>(sql).get(apiKeyId, connectionId, bounds.fromIso, bounds.toIso)
    : db.prepare<SumRow>(sql).get(apiKeyId, bounds.fromIso, bounds.toIso);

  return {
    tokens: typeof row?.tokens === "number" ? row.tokens : 0,
    costUsd: typeof row?.cost === "number" ? row.cost : 0,
  };
}

/** Total consumption across all keys on the connection (for share_pct denominator). */
export function getConnectionConsumption(
  connectionId: string,
  bounds: QuotaWindowBounds
): ConsumptionRow {
  if (!connectionId) return { tokens: 0, costUsd: 0 };
  const db = getDbInstance() as unknown as DbLike;
  const row = db
    .prepare<SumRow>(
      `SELECT
         COALESCE(SUM(tokens_input), 0) + COALESCE(SUM(tokens_output), 0) AS tokens,
         COALESCE(SUM(cost_usd), 0) AS cost
       FROM usage_history
       WHERE connection_id = ?
         AND timestamp >= ?
         AND timestamp <= ?`
    )
    .get(connectionId, bounds.fromIso, bounds.toIso);
  return {
    tokens: typeof row?.tokens === "number" ? row.tokens : 0,
    costUsd: typeof row?.cost === "number" ? row.cost : 0,
  };
}

/**
 * Check whether the given API key may proceed with one more request against
 * `connectionId`. Returns `{ allowed: true, ... }` when no limit configured.
 */
export function checkApiKeyShare(args: CheckArgs): CheckResult {
  const now = args.now ?? new Date();
  const window: QuotaWindowType = args.quotaWindow ?? "daily";
  const bounds = resolveWindowBounds(window, args.connectionId, now);

  const tokensLimit =
    typeof args.quotaWindowMaxTokens === "number" && args.quotaWindowMaxTokens > 0
      ? args.quotaWindowMaxTokens
      : null;
  const costLimit =
    typeof args.quotaWindowMaxCostUsd === "number" && args.quotaWindowMaxCostUsd > 0
      ? args.quotaWindowMaxCostUsd
      : null;
  const sharePctLimit =
    typeof args.maxQuotaSharePct === "number" &&
    args.maxQuotaSharePct > 0 &&
    args.maxQuotaSharePct <= 100
      ? args.maxQuotaSharePct
      : null;

  const limits = { tokens: tokensLimit, costUsd: costLimit, sharePct: sharePctLimit };

  // Fast path — no caps configured at all.
  if (tokensLimit === null && costLimit === null && sharePctLimit === null) {
    return {
      allowed: true,
      bounds,
      used: { tokens: 0, costUsd: 0 },
      limits,
    };
  }

  const used = getKeyConsumption(args.apiKeyId, args.connectionId, bounds);

  if (tokensLimit !== null && used.tokens >= tokensLimit) {
    return {
      allowed: false,
      reason: "tokens",
      message: `Quota window token limit reached: ${used.tokens} / ${tokensLimit} (${bounds.effectiveWindow})`,
      bounds,
      used,
      limits,
    };
  }
  if (costLimit !== null && used.costUsd >= costLimit) {
    return {
      allowed: false,
      reason: "cost_usd",
      message: `Quota window cost limit reached: $${used.costUsd.toFixed(4)} / $${costLimit.toFixed(2)} (${bounds.effectiveWindow})`,
      bounds,
      used,
      limits,
    };
  }
  if (sharePctLimit !== null && args.connectionId) {
    const total = getConnectionConsumption(args.connectionId, bounds);
    // Use tokens as the natural denominator. If both denominators are zero
    // there's nothing to share against yet — let the request through.
    const denominator = total.tokens > 0 ? total.tokens : 0;
    const share = denominator > 0 ? (used.tokens / denominator) * 100 : 0;
    if (share >= sharePctLimit) {
      return {
        allowed: false,
        reason: "share_pct",
        message: `Quota share limit reached: ${share.toFixed(1)}% / ${sharePctLimit}% of connection (${bounds.effectiveWindow})`,
        bounds,
        used,
        connectionUsed: total,
        limits,
      };
    }
    return { allowed: true, bounds, used, connectionUsed: total, limits };
  }

  return { allowed: true, bounds, used, limits };
}

/** Build standard headers describing the share state — for 200 and 429 responses alike. */
export function buildShareResponseHeaders(result: CheckResult): Record<string, string> {
  const out: Record<string, string> = {
    "x-quota-share-window": result.bounds.effectiveWindow,
    "x-quota-share-window-from": result.bounds.fromIso,
    "x-quota-share-window-to": result.bounds.toIso,
    "x-quota-share-used-tokens": String(result.used.tokens),
    "x-quota-share-used-cost-usd": result.used.costUsd.toFixed(6),
  };
  if (result.bounds.resetAtIso) {
    out["x-quota-share-reset-at"] = result.bounds.resetAtIso;
  }
  if (result.limits.tokens !== null) {
    out["x-quota-share-limit-tokens"] = String(result.limits.tokens);
  }
  if (result.limits.costUsd !== null) {
    out["x-quota-share-limit-cost-usd"] = result.limits.costUsd.toFixed(6);
  }
  if (result.limits.sharePct !== null) {
    out["x-quota-share-limit-pct"] = String(result.limits.sharePct);
  }
  if (result.reason) {
    out["x-quota-share-reason"] = result.reason;
  }
  return out;
}
