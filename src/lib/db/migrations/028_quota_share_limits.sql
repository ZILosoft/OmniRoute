-- 028_quota_share_limits.sql
-- Per-API-key window quotas + per-connection global cap.
-- Lets multiple users share one upstream subscription (e.g. Claude Pro)
-- by capping how much each API key can consume in a rolling window.

-- API key per-window quotas
ALTER TABLE api_keys ADD COLUMN quota_window TEXT;
ALTER TABLE api_keys ADD COLUMN quota_window_max_tokens INTEGER;
ALTER TABLE api_keys ADD COLUMN quota_window_max_cost_usd REAL;
ALTER TABLE api_keys ADD COLUMN max_quota_share_pct REAL;

-- Per-connection global usage cap (overrides hardcoded 0.95 in quotaPreflight).
-- Stored as fraction in [0..1] to match percentUsed in quotaPreflight.
ALTER TABLE provider_connections ADD COLUMN max_quota_cap_pct REAL;

-- Cost tracking on usage_history rows so quota share can use a USD metric.
ALTER TABLE usage_history ADD COLUMN cost_usd REAL DEFAULT 0;

-- Aggregation indexes used by the quota-share consumption queries.
CREATE INDEX IF NOT EXISTS idx_uh_api_key_id ON usage_history(api_key_id);
CREATE INDEX IF NOT EXISTS idx_uh_connection_id ON usage_history(connection_id);
CREATE INDEX IF NOT EXISTS idx_uh_api_key_conn_ts
  ON usage_history(api_key_id, connection_id, timestamp);
