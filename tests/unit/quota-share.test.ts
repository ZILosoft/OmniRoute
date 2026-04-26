/**
 * Tests for the per-API-key quota share service (migration 028).
 *
 * Covers:
 *   - resolveWindowBounds for each window type (daily / weekly / monthly /
 *     provider_session fallback when no snapshot exists).
 *   - checkApiKeyShare fast path when no caps are configured.
 *
 * The DB-touching paths (getKeyConsumption / share_pct) are exercised
 * indirectly via integration tests; here we keep the unit suite hermetic.
 */
import test from "node:test";
import assert from "node:assert/strict";

// The quotaShare module imports getDbInstance lazily inside its query helpers
// only — pure window-bounds logic does not touch SQLite, so the module loads
// fine in unit tests.
const quotaShare = await import("../../src/lib/quotaShare/index.ts");
const { resolveWindowBounds, checkApiKeyShare, buildShareResponseHeaders } = quotaShare;

test("resolveWindowBounds(daily) anchors to UTC midnight and resets +24h", () => {
  const now = new Date(Date.UTC(2026, 3, 26, 14, 30, 0)); // 2026-04-26T14:30:00Z
  const bounds = resolveWindowBounds("daily", null, now);
  assert.equal(bounds.effectiveWindow, "daily");
  assert.equal(bounds.fromIso, "2026-04-26T00:00:00.000Z");
  assert.equal(bounds.toIso, now.toISOString());
  assert.equal(bounds.resetAtIso, "2026-04-27T00:00:00.000Z");
});

test("resolveWindowBounds(weekly) anchors to Monday 00:00 UTC", () => {
  // 2026-04-26 is a Sunday → previous Monday is 2026-04-20
  const now = new Date(Date.UTC(2026, 3, 26, 9, 0, 0));
  const bounds = resolveWindowBounds("weekly", null, now);
  assert.equal(bounds.effectiveWindow, "weekly");
  assert.equal(bounds.fromIso, "2026-04-20T00:00:00.000Z");
  assert.equal(bounds.resetAtIso, "2026-04-27T00:00:00.000Z");
});

test("resolveWindowBounds(monthly) anchors to first of month UTC", () => {
  const now = new Date(Date.UTC(2026, 3, 26, 9, 0, 0));
  const bounds = resolveWindowBounds("monthly", null, now);
  assert.equal(bounds.effectiveWindow, "monthly");
  assert.equal(bounds.fromIso, "2026-04-01T00:00:00.000Z");
  assert.equal(bounds.resetAtIso, "2026-05-01T00:00:00.000Z");
});

test("resolveWindowBounds(provider_session) falls back to daily without connectionId", () => {
  const now = new Date(Date.UTC(2026, 3, 26, 14, 30, 0));
  const bounds = resolveWindowBounds("provider_session", null, now);
  assert.equal(bounds.effectiveWindow, "daily");
  assert.equal(bounds.fromIso, "2026-04-26T00:00:00.000Z");
});

test("checkApiKeyShare returns allowed=true with zero used when no caps configured", () => {
  const result = checkApiKeyShare({
    apiKeyId: "key-1",
    connectionId: "conn-1",
    quotaWindow: "daily",
    quotaWindowMaxTokens: null,
    quotaWindowMaxCostUsd: null,
    maxQuotaSharePct: null,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.used.tokens, 0);
  assert.equal(result.used.costUsd, 0);
  assert.equal(result.bounds.effectiveWindow, "daily");
});

test("buildShareResponseHeaders emits documented headers for allowed result", () => {
  const result = checkApiKeyShare({
    apiKeyId: "key-2",
    connectionId: null,
    quotaWindow: "daily",
    quotaWindowMaxTokens: null,
    quotaWindowMaxCostUsd: null,
    maxQuotaSharePct: null,
  });
  const headers = buildShareResponseHeaders(result);
  assert.equal(headers["x-quota-share-window"], "daily");
  assert.match(headers["x-quota-share-window-from"], /T00:00:00\.000Z$/);
  assert.equal(headers["x-quota-share-used-tokens"], "0");
  assert.equal(headers["x-quota-share-used-cost-usd"], "0.000000");
  assert.ok(!headers["x-quota-share-reason"]);
});
