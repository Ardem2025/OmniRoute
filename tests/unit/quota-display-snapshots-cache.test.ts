import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omni-quota-display-cache-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const coreDb = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const quotaSnapshotsDb = await import("../../src/lib/db/quotaSnapshots.ts");
const cleanupDb = await import("../../src/lib/db/cleanup.ts");
const readCacheDb = await import("../../src/lib/db/readCache.ts");
const displaySnapshotsDb = await import("../../src/lib/db/quotaDisplaySnapshots.ts");

const LEGACY_ROW_NUMBER_SQL = `SELECT connection_id, window_key, remaining_percentage, next_reset_at, created_at, raw_data
FROM (
  SELECT s.*, ROW_NUMBER() OVER (
    PARTITION BY s.connection_id, s.window_key ORDER BY s.created_at DESC, s.id DESC
  ) AS rn
  FROM quota_snapshots s
  JOIN provider_connections c ON c.id = s.connection_id AND c.provider = s.provider
  WHERE c.provider <> 'codex'
) WHERE rn = 1`;

function sortSnapshots(rows: displaySnapshotsDb.QuotaDisplaySnapshot[]) {
  return [...rows].sort((a, b) => {
    const connCmp = a.connection_id.localeCompare(b.connection_id);
    if (connCmp !== 0) return connCmp;
    return a.window_key.localeCompare(b.window_key);
  });
}

function resetStorage() {
  coreDb.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(() => {
  resetStorage();
});

test.after(() => {
  coreDb.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("getQuotaDisplaySnapshots matches ROW_NUMBER() parity across edge cases", async () => {
  const connA = await providersDb.createProviderConnection({
    provider: "antigravity",
    accessToken: "tok-a",
    isActive: true,
  });
  const connB = await providersDb.createProviderConnection({
    provider: "claude",
    accessToken: "tok-b",
    isActive: true,
  });
  const connEmpty = await providersDb.createProviderConnection({
    provider: "openrouter",
    accessToken: "tok-empty",
    isActive: true,
  });
  const connCodex = await providersDb.createProviderConnection({
    provider: "codex",
    accessToken: "tok-codex",
    isActive: true,
  });

  const db = coreDb.getDbInstance();
  const insert = db.prepare(
    `INSERT INTO quota_snapshots
     (provider, connection_id, window_key, remaining_percentage, is_exhausted, next_reset_at, window_duration_ms, raw_data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  // connA: multiple windows, created_at tie broken by id DESC, retired window tombstone, NULL fields
  insert.run("antigravity", connA.id, "5h", 80, 0, "2026-12-07T12:00:00Z", 18000000, '{"v":1}', "2026-12-07T10:00:00.000Z");
  insert.run("antigravity", connA.id, "5h", 45, 0, "2026-12-07T12:00:00Z", 18000000, '{"v":2}', "2026-12-07T10:00:00.000Z");
  insert.run("antigravity", connA.id, "weekly", 90, 0, null, 604800000, null, "2026-12-07T09:00:00.000Z");
  insert.run("antigravity", connA.id, "retired_win", 10, 0, null, null, quotaSnapshotsDb.RETIRED_QUOTA_WINDOW_RAW_DATA, "2026-12-07T11:00:00.000Z");
  // Provider mismatch row for connA must be excluded
  insert.run("claude", connA.id, "5h", 1, 1, null, null, '{"mismatch":true}', "2026-12-07T11:59:00.000Z");

  // connB: NULL remaining_percentage
  insert.run("claude", connB.id, "session", null, 0, null, null, '{"fractionReported":false}', "2026-12-07T08:00:00.000Z");

  // connCodex: must be excluded
  insert.run("codex", connCodex.id, "weekly", 50, 0, null, null, null, "2026-12-07T10:00:00.000Z");

  // Orphan connection_id: must be excluded
  insert.run("antigravity", "non-existent-conn", "5h", 99, 0, null, null, null, "2026-12-07T10:00:00.000Z");

  assert.ok(connEmpty.id);

  const actual = sortSnapshots(displaySnapshotsDb.getQuotaDisplaySnapshots());
  const expected = sortSnapshots(
    db.prepare(LEGACY_ROW_NUMBER_SQL).all() as displaySnapshotsDb.QuotaDisplaySnapshot[]
  );

  assert.deepEqual(actual, expected);
  assert.equal(actual.length, 4);
  const connA5h = actual.find((r) => r.connection_id === connA.id && r.window_key === "5h");
  assert.equal(connA5h?.remaining_percentage, 45);
  assert.equal(connA5h?.raw_data, '{"v":2}');
});

test("EXPLAIN QUERY PLAN uses idx_quota_snapshots_display_cover with zero TEMP B-TREE", () => {
  const db = coreDb.getDbInstance();
  assert.match(displaySnapshotsDb.QUOTA_DISPLAY_SNAPSHOTS_SQL, /^\s*SELECT\b/i);

  const planRows = db
    .prepare(`EXPLAIN QUERY PLAN ${displaySnapshotsDb.QUOTA_DISPLAY_SNAPSHOTS_SQL}`)
    .all() as Array<{ detail: string }>;
  const details = planRows.map((r) => r.detail).join("\n");

  assert.match(details, /idx_quota_snapshots_display_cover/);
  assert.doesNotMatch(details, /TEMP B-TREE/i);
});

test("5s TTL cache hits and invalidates on writes, deletes, readCache, and resetDbInstance", async () => {
  const conn = await providersDb.createProviderConnection({
    provider: "antigravity",
    accessToken: "tok-cache",
    isActive: true,
  });

  quotaSnapshotsDb.saveQuotaSnapshot({
    provider: "antigravity",
    connection_id: conn.id,
    window_key: "5h",
    remaining_percentage: 75,
    is_exhausted: 0,
    next_reset_at: "2026-12-07T15:00:00.000Z",
    window_duration_ms: 18000000,
    raw_data: '{"step":1}',
  });

  const first = displaySnapshotsDb.getQuotaDisplaySnapshots();
  assert.equal(first.length, 1);
  assert.equal(first[0].remaining_percentage, 75);

  // Direct SQL insert bypasses saveQuotaSnapshot -> cache hit returns stale reference within 5s TTL
  const db = coreDb.getDbInstance();
  db.prepare(
    `INSERT INTO quota_snapshots
     (provider, connection_id, window_key, remaining_percentage, is_exhausted, next_reset_at, window_duration_ms, raw_data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run("antigravity", conn.id, "5h_ttl", 60, 0, null, null, '{"step":2}', "2026-12-07T00:00:00.000Z");

  const cachedHit = displaySnapshotsDb.getQuotaDisplaySnapshots();
  assert.equal(cachedHit, first);
  assert.equal(cachedHit.length, 1);

  // TTL expiry refreshes from DB
  const realNow = Date.now;
  try {
    const baseNow = realNow();
    Date.now = () => baseNow + 5_001;
    const afterTtl = displaySnapshotsDb.getQuotaDisplaySnapshots();
    assert.notEqual(afterTtl, first);
    assert.equal(afterTtl.length, 2);
    assert.equal(afterTtl.find((r) => r.window_key === "5h_ttl")?.remaining_percentage, 60);
  } finally {
    Date.now = realNow;
  }

  // saveQuotaSnapshot invalidates immediately
  await new Promise((resolve) => setTimeout(resolve, 10));
  quotaSnapshotsDb.saveQuotaSnapshot({
    provider: "antigravity",
    connection_id: conn.id,
    window_key: "5h",
    remaining_percentage: 40,
    is_exhausted: 0,
    next_reset_at: "2026-12-07T15:00:00.000Z",
    window_duration_ms: 18000000,
    raw_data: '{"step":3}',
  });
  const afterSave = displaySnapshotsDb.getQuotaDisplaySnapshots();
  assert.equal(afterSave.find((r) => r.window_key === "5h")?.remaining_percentage, 40);

  // invalidateDbCache("connections") invalidates immediately
  db.prepare(
    `INSERT INTO quota_snapshots
     (provider, connection_id, window_key, remaining_percentage, is_exhausted, next_reset_at, window_duration_ms, raw_data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run("antigravity", conn.id, "5h_readcache", 35, 0, null, null, '{"step":4}', "2026-12-07T00:00:00.000Z");
  readCacheDb.invalidateDbCache("connections");
  const afterReadCache = displaySnapshotsDb.getQuotaDisplaySnapshots();
  assert.equal(afterReadCache.find((r) => r.window_key === "5h_readcache")?.remaining_percentage, 35);

  // cleanupOldSnapshots invalidates immediately when rows are deleted
  db.prepare(
    `INSERT INTO quota_snapshots
     (provider, connection_id, window_key, remaining_percentage, is_exhausted, next_reset_at, window_duration_ms, raw_data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run("antigravity", conn.id, "old_win", 12, 0, null, null, null, "2000-01-01T00:00:00.000Z");
  displaySnapshotsDb.invalidateQuotaDisplaySnapshotsCache();
  assert.equal(displaySnapshotsDb.getQuotaDisplaySnapshots().length, 4);
  const deletedOld = await quotaSnapshotsDb.cleanupOldSnapshots(30);
  assert.equal(deletedOld, 1);
  assert.equal(displaySnapshotsDb.getQuotaDisplaySnapshots().length, 3);

  // deleteProviderConnection invalidates immediately
  await providersDb.deleteProviderConnection(conn.id);
  assert.equal(displaySnapshotsDb.getQuotaDisplaySnapshots().length, 0);

  // purgeQuotaSnapshots invalidates immediately
  const conn2 = await providersDb.createProviderConnection({
    provider: "antigravity",
    accessToken: "tok-purge",
    isActive: true,
  });
  quotaSnapshotsDb.saveQuotaSnapshot({
    provider: "antigravity",
    connection_id: conn2.id,
    window_key: "5h",
    remaining_percentage: 88,
    is_exhausted: 0,
    next_reset_at: null,
    window_duration_ms: null,
    raw_data: null,
  });
  assert.equal(displaySnapshotsDb.getQuotaDisplaySnapshots().length, 1);
  await cleanupDb.purgeQuotaSnapshots();
  assert.equal(displaySnapshotsDb.getQuotaDisplaySnapshots().length, 0);

  // resetDbInstance invalidates immediately
  const conn3 = await providersDb.createProviderConnection({
    provider: "antigravity",
    accessToken: "tok-reset",
    isActive: true,
  });
  quotaSnapshotsDb.saveQuotaSnapshot({
    provider: "antigravity",
    connection_id: conn3.id,
    window_key: "5h",
    remaining_percentage: 91,
    is_exhausted: 0,
    next_reset_at: null,
    window_duration_ms: null,
    raw_data: null,
  });
  const beforeReset = displaySnapshotsDb.getQuotaDisplaySnapshots();
  assert.equal(beforeReset.length, 1);
  coreDb.resetDbInstance();
  const afterResetSameDb = displaySnapshotsDb.getQuotaDisplaySnapshots();
  assert.notEqual(afterResetSameDb, beforeReset);
  assert.equal(afterResetSameDb.length, 1);

  // Swapping/wiping the backing DB after resetDbInstance must not leak cached rows
  resetStorage();
  assert.equal(displaySnapshotsDb.getQuotaDisplaySnapshots().length, 0);
});

test("synthetic multi-thousand-row benchmark stays < 50ms cold and < 5ms warm", async () => {
  const connIds: string[] = [];
  for (let c = 0; c < 20; c++) {
    const conn = await providersDb.createProviderConnection({
      provider: "antigravity",
      accessToken: `tok-bench-${c}`,
      isActive: true,
    });
    connIds.push(conn.id);
  }

  const db = coreDb.getDbInstance();
  const insert = db.prepare(
    `INSERT INTO quota_snapshots
     (provider, connection_id, window_key, remaining_percentage, is_exhausted, next_reset_at, window_duration_ms, raw_data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  // 20 connections * 10 windows * 100 snapshots = 20,000 rows
  db.transaction(() => {
    for (const connId of connIds) {
      for (let w = 0; w < 10; w++) {
        const windowKey = `win_${String(w).padStart(2, "0")}`;
        for (let s = 0; s < 100; s++) {
          const ts = new Date(Date.UTC(2026, 11, 1, 0, s, 0)).toISOString();
          insert.run("antigravity", connId, windowKey, 100 - s, 0, null, null, null, ts);
        }
      }
    }
  })();

  displaySnapshotsDb.invalidateQuotaDisplaySnapshotsCache();
  const coldStart = performance.now();
  const coldRows = displaySnapshotsDb.getQuotaDisplaySnapshots();
  const coldMs = performance.now() - coldStart;

  const warmStart = performance.now();
  const warmRows = displaySnapshotsDb.getQuotaDisplaySnapshots();
  const warmMs = performance.now() - warmStart;

  assert.equal(coldRows.length, 200);
  assert.equal(warmRows, coldRows);
  assert.ok(coldMs < 50, `Expected cold skip-scan < 50ms, got ${coldMs.toFixed(2)}ms`);
  assert.ok(warmMs < 5, `Expected warm cache hit < 5ms, got ${warmMs.toFixed(2)}ms`);
});
