-- Covering index for getQuotaDisplaySnapshots() loose index skip-scan
CREATE INDEX IF NOT EXISTS idx_quota_snapshots_display_cover
  ON quota_snapshots(provider, connection_id, window_key, created_at DESC, id DESC, remaining_percentage, next_reset_at, raw_data);
