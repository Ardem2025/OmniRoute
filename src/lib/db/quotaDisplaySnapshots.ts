import { getDbInstance, isBuildPhase, isCloud } from "./core";
import {
  bumpAvailabilityCacheVersion,
  bumpQuotaDisplaySnapshotsVersion,
  getQuotaDisplaySnapshotsVersion,
  registerDbStateResetter,
} from "./stateReset";

export interface QuotaDisplaySnapshot {
  connection_id: string;
  window_key: string;
  remaining_percentage: number | null;
  next_reset_at: string | null;
  created_at: string;
  raw_data: string | null;
}

const QUOTA_DISPLAY_SNAPSHOTS_TTL_MS = 5_000;

interface QuotaDisplaySnapshotsCacheEntry {
  data: QuotaDisplaySnapshot[];
  expiresAt: number;
  version: number;
}

let quotaDisplaySnapshotsCache = new WeakMap<object, QuotaDisplaySnapshotsCacheEntry>();

export function invalidateQuotaDisplaySnapshotsCache(): void {
  bumpQuotaDisplaySnapshotsVersion();
  bumpAvailabilityCacheVersion();
  quotaDisplaySnapshotsCache = new WeakMap<object, QuotaDisplaySnapshotsCacheEntry>();
}

registerDbStateResetter(invalidateQuotaDisplaySnapshotsCache);

export const QUOTA_DISPLAY_SNAPSHOTS_SQL = `SELECT connection_id, window_key, remaining_percentage, next_reset_at, created_at, raw_data
FROM (
  WITH RECURSIVE pairs(provider, connection_id, window_key) AS (
    SELECT c.provider, c.id, (
      SELECT s.window_key
      FROM quota_snapshots s
      WHERE s.provider = c.provider AND s.connection_id = c.id
      ORDER BY s.window_key ASC
      LIMIT 1
    )
    FROM provider_connections c
    WHERE c.provider <> 'codex'
    UNION ALL
    SELECT p.provider, p.connection_id, (
      SELECT s.window_key
      FROM quota_snapshots s
      WHERE s.provider = p.provider
        AND s.connection_id = p.connection_id
        AND s.window_key > p.window_key
      ORDER BY s.window_key ASC
      LIMIT 1
    )
    FROM pairs p
    WHERE p.window_key IS NOT NULL
  )
  SELECT
    s.connection_id,
    s.window_key,
    s.remaining_percentage,
    s.next_reset_at,
    s.created_at,
    s.raw_data
  FROM pairs p
  JOIN quota_snapshots s ON s.id = (
    SELECT s2.id
    FROM quota_snapshots s2
    WHERE s2.provider = p.provider
      AND s2.connection_id = p.connection_id
      AND s2.window_key = p.window_key
    ORDER BY s2.created_at DESC, s2.id DESC
    LIMIT 1
  )
  WHERE p.window_key IS NOT NULL
)`;

/** Display-only bulk read. Keep tombstones: filtering before projection revives old cache rows. */
export function getQuotaDisplaySnapshots(): QuotaDisplaySnapshot[] {
  if (isBuildPhase || isCloud) return [];
  const db = getDbInstance();
  const now = Date.now();
  const version = getQuotaDisplaySnapshotsVersion();
  const cached = quotaDisplaySnapshotsCache.get(db);
  if (cached && cached.version === version && cached.expiresAt > now) {
    return cached.data;
  }

  const rows = db.prepare(QUOTA_DISPLAY_SNAPSHOTS_SQL).all() as QuotaDisplaySnapshot[];
  quotaDisplaySnapshotsCache.set(db, {
    data: rows,
    expiresAt: now + QUOTA_DISPLAY_SNAPSHOTS_TTL_MS,
    version,
  });
  return rows;
}
