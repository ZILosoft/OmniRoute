/**
 * quotaPreflight.ts — Feature 04
 * Quota Preflight & Troca Proativa de Conta
 *
 * Toggle: providerSpecificData.quotaPreflightEnabled (default: false)
 * Providers register quota fetchers via registerQuotaFetcher().
 * Graceful degradation when no fetcher registered.
 */

export interface PreflightQuotaResult {
  proceed: boolean;
  reason?: string;
  quotaPercent?: number;
  resetAt?: string | null;
}

export interface QuotaInfo {
  used: number;
  total: number;
  percentUsed: number;
  resetAt?: string | null;
}

export type QuotaFetcher = (
  connectionId: string,
  connection?: Record<string, unknown>
) => Promise<QuotaInfo | null>;

const DEFAULT_EXHAUSTION_THRESHOLD = 0.95;
const WARN_THRESHOLD = 0.8;

const quotaFetcherRegistry = new Map<string, QuotaFetcher>();

export function registerQuotaFetcher(provider: string, fetcher: QuotaFetcher): void {
  quotaFetcherRegistry.set(provider, fetcher);
}

export function isQuotaPreflightEnabled(connection: Record<string, unknown>): boolean {
  const psd = connection?.providerSpecificData as Record<string, unknown> | undefined;
  return psd?.quotaPreflightEnabled === true;
}

/**
 * Resolve the exhaustion threshold (fraction in (0, 1]) for a connection.
 * Priority: explicit `connection.maxQuotaCapPct` (top-level column from
 * migration 028) → `providerSpecificData.maxQuotaCapPct` → default 0.95.
 */
export function resolveExhaustionThreshold(connection: Record<string, unknown>): number {
  const top = (connection as { maxQuotaCapPct?: unknown })?.maxQuotaCapPct;
  if (typeof top === "number" && Number.isFinite(top) && top > 0 && top <= 1) {
    return top;
  }
  const psd = connection?.providerSpecificData as Record<string, unknown> | undefined;
  const psdValue = psd?.maxQuotaCapPct;
  if (typeof psdValue === "number" && Number.isFinite(psdValue) && psdValue > 0 && psdValue <= 1) {
    return psdValue;
  }
  return DEFAULT_EXHAUSTION_THRESHOLD;
}

export async function preflightQuota(
  provider: string,
  connectionId: string,
  connection: Record<string, unknown>
): Promise<PreflightQuotaResult> {
  if (!isQuotaPreflightEnabled(connection)) {
    return { proceed: true };
  }

  const fetcher = quotaFetcherRegistry.get(provider);
  if (!fetcher) {
    return { proceed: true };
  }

  let quota: QuotaInfo | null = null;
  try {
    quota = await fetcher(connectionId, connection);
  } catch {
    return { proceed: true };
  }

  if (!quota) {
    return { proceed: true };
  }

  const { percentUsed } = quota;
  const exhaustionThreshold = resolveExhaustionThreshold(connection);

  if (percentUsed >= exhaustionThreshold) {
    console.info(
      `[QuotaPreflight] ${provider}/${connectionId}: ${(percentUsed * 100).toFixed(1)}% used (cap ${(
        exhaustionThreshold * 100
      ).toFixed(0)}%) — switching`
    );
    return {
      proceed: false,
      reason: "quota_exhausted",
      quotaPercent: percentUsed,
      resetAt: quota.resetAt ?? null,
    };
  }

  if (percentUsed >= WARN_THRESHOLD) {
    console.warn(
      `[QuotaPreflight] ${provider}/${connectionId}: ${(percentUsed * 100).toFixed(1)}% used — approaching limit`
    );
  }

  return { proceed: true, quotaPercent: percentUsed };
}
