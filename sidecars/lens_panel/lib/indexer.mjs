/**
 * WAL-aware incremental SQLite indexer & telemetry query engine for AGY Lens.
 * Source conversation DBs are ALWAYS opened strictly read-only.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  normalizeWorkspaceUri,
  parseGenMetadata,
  parseStep15Metadata,
  parseTrajectoryMetaBlob,
} from './protobuf.mjs';
import { calculateTurnCost, computeTurnCostUsd, inferPool, normalizeModelId, resolveRate, resolveRateWithMeta, withPricingObservations } from './pricing.mjs';
import {
  buildSyncMeta,
  ensureSyncSchema,
  evaluateRemoteRollupRow,
  hasSyncSchema,
  normalizeDeviceScope,
  parsePeerFromScope,
  queryRemoteRollupsForAnalytics,
} from './sync_schema.mjs';
import { computeCacheObservatory } from './cache_observatory.mjs';
import {
  computeRequestSpeedSummary,
  computeSessionCacheFreshness,
  queryRequestsPage,
} from './request_speed.mjs';
import {
  buildTurnAccountSql,
  ensureAccountSchema,
  hasAccountSchema,
  normalizeAccountIdFilter,
  rebuildAccountIntervals,
  resolveConversationAccount,
} from './accounts.mjs';
import {
  getTurnsTableMeta,
  loadAccountQueryContext,
  loadCanonicalIndexedFilesMap,
  queryAggregatedSpend,
  queryRawTurnsInRange,
  withReadSnapshot,
} from './turn_query.mjs';

const MAX_GEN_METADATA_BYTES = 2097152; // 2 MB cap
const UUID_DB_RE = /^([0-9a-f-]{8,})\.db$/i;
export const CONVERSATION_ID_RE = /^[0-9a-f-]{8,64}$/i;

export function isValidConversationId(id) {
  return typeof id === 'string' && CONVERSATION_ID_RE.test(id.trim());
}

export function resolveDataDir({ create = true } = {}) {
  const dir =
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-lens', 'lens_panel', 'data');
  if (create) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function resolveSourceDirs() {
  let desktopDir = join(homedir(), '.gemini', 'antigravity');
  const envDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (envDataDir) {
    for (let d = envDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        desktopDir = dirname(d);
        break;
      }
    }
  }
  const cliDir = join(homedir(), '.gemini', 'antigravity-cli');
  return { desktop: desktopDir, cli: cliDir };
}

const readOnlyTelemetryDbs = new WeakSet();
const ephemeralMemoryTelemetryDbs = new WeakSet();

// High-bit versioned magic tag (0xA100) distinguishes per-source readiness bitmasks
// from legacy unversioned PRAGMA user_version values (e.g. 0 or 1).
export const INDEX_READY_MAGIC_MASK = 0xff00;
export const INDEX_READY_MAGIC_V2 = 0xa100;
export const INDEX_READY_BIT_CLI = 1;
export const INDEX_READY_BIT_DESKTOP = 2;

export function decodeIndexedSourceBits(userVersion) {
  const v = Number(userVersion || 0);
  if ((v & INDEX_READY_MAGIC_MASK) !== INDEX_READY_MAGIC_V2) return 0;
  return v & (INDEX_READY_BIT_CLI | INDEX_READY_BIT_DESKTOP);
}

export function isReadOnlyTelemetryDb(db) {
  return Boolean(db && readOnlyTelemetryDbs.has(db));
}

export function isEphemeralMemoryTelemetryDb(db) {
  return Boolean(db && ephemeralMemoryTelemetryDbs.has(db));
}

export function openTelemetryCacheDb(
  dataDir,
  { readOnly = false, timeout = 8000, forceEphemeralMemory = false } = {}
) {
  const dbPath = join(dataDir, 'telemetry_cache.db');
  const busyTimeout = Number.isFinite(timeout) && timeout >= 0 ? Math.trunc(timeout) : 8000;
  if (readOnly) {
    if (!forceEphemeralMemory && existsSync(dbPath)) {
      let db = new DatabaseSync(dbPath, { readOnly: true, timeout: busyTimeout });
      try {
        db.exec(`PRAGMA busy_timeout = ${busyTimeout};`);
      } catch {
        // Ignore PRAGMA errors on strictly read-only snapshots.
      }
      try {
        // Probe read access: a sealed single-file WAL-mode DB inside a read-only directory (0555)
        // cannot create -shm and fails with SQLITE_READONLY_DIRECTORY (1544).
        // Only fall back to immutable=1 when ALL 3 safety guards hold:
        // 1. Exact error is SQLITE_READONLY_DIRECTORY (1544) (never bypass SQLITE_BUSY / locking errors).
        // 2. No active -wal or -journal sidecar exists (never ignore uncheckpointed writes).
        // 3. The DB file itself has no write permission bits (mode & 0o222 === 0, genuinely sealed snapshot).
        db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      } catch (probeErr) {
        const isReadonlyDirErr = Number(probeErr?.errcode) === 1544;
        let isSealedReadOnlyFile = false;
        if (isReadonlyDirErr && !existsSync(dbPath + '-wal') && !existsSync(dbPath + '-journal')) {
          try {
            isSealedReadOnlyFile = (statSync(dbPath).mode & 0o222) === 0;
          } catch {
            isSealedReadOnlyFile = false;
          }
        }
        try {
          db.close();
        } catch {
          // ignore close error
        }
        if (isSealedReadOnlyFile) {
          const immutableUri = `${pathToFileURL(dbPath).href}?immutable=1`;
          db = new DatabaseSync(immutableUri, { readOnly: true, timeout: busyTimeout });
          try {
            db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
          } catch (immErr) {
            try {
              db.close();
            } catch {
              // ignore close error
            }
            throw immErr;
          }
        } else {
          throw probeErr;
        }
      }
      readOnlyTelemetryDbs.add(db);
      return { db, dbPath, readOnly: true, ephemeralMemory: false };
    }
    // Empty dataDir in --read-only mode: provide an ephemeral in-memory schema without writing to disk.
    // Indexing into this in-memory DB never writes to disk and avoids false-zero reports when source DBs exist.
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE indexed_files (
        db_path TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        source TEXT NOT NULL,
        db_mtime_ms REAL NOT NULL,
        db_size INTEGER NOT NULL,
        wal_mtime_ms REAL NOT NULL,
        wal_size INTEGER NOT NULL,
        max_step15_idx INTEGER NOT NULL DEFAULT -1,
        max_gen_idx INTEGER NOT NULL DEFAULT -1,
        title TEXT NOT NULL DEFAULT '',
        workspace TEXT NOT NULL DEFAULT '',
        last_activity_ms INTEGER NOT NULL DEFAULT 0,
        indexed_at INTEGER NOT NULL
      );
      CREATE INDEX idx_indexed_files_conv ON indexed_files(conversation_id);
      CREATE TABLE turns (
        conversation_id TEXT NOT NULL,
        step_idx INTEGER NOT NULL,
        source TEXT NOT NULL,
        created_at_ms INTEGER,
        first_token_at_ms INTEGER,
        completed_at_ms INTEGER,
        ttft_ms INTEGER,
        gen_ms INTEGER,
        model_enum INTEGER,
        raw_model_id TEXT,
        canonical_model_id TEXT,
        display_name TEXT,
        pool TEXT,
        provider_enum INTEGER,
        provider_request_id TEXT NOT NULL DEFAULT '',
        uncached_in INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_create INTEGER NOT NULL DEFAULT 0,
        thinking_out INTEGER NOT NULL DEFAULT 0,
        visible_out INTEGER NOT NULL DEFAULT 0,
        total_out INTEGER NOT NULL DEFAULT 0,
        context_est INTEGER,
        compact_limit INTEGER,
        PRIMARY KEY (conversation_id, step_idx)
      );
      CREATE INDEX idx_turns_completed ON turns(completed_at_ms);
      CREATE INDEX idx_turns_source_completed ON turns(source, completed_at_ms);
      CREATE INDEX idx_turns_conv_src_step ON turns(conversation_id, source, step_idx);
      CREATE INDEX idx_turns_pool_completed_src ON turns(pool, completed_at_ms, source);
      CREATE TABLE model_enums (
        model_enum INTEGER PRIMARY KEY,
        raw_model_id TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE quota_anchors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pool TEXT NOT NULL,
        window_type TEXT NOT NULL,
        remaining_pct REAL NOT NULL,
        precision_step REAL NOT NULL,
        captured_at INTEGER NOT NULL,
        reset_at INTEGER,
        reset_source TEXT NOT NULL DEFAULT '',
        reset_precision_ms INTEGER,
        anchor_source TEXT NOT NULL DEFAULT 'manual',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_quota_pool_win ON quota_anchors(pool, window_type, captured_at);
      CREATE TABLE quota_global_resets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reset_at INTEGER NOT NULL,
        pools TEXT NOT NULL DEFAULT 'gemini',
        windows TEXT NOT NULL DEFAULT '7d,5h',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_quota_global_resets_time ON quota_global_resets(reset_at ASC, id ASC);
    `);
    ensureAccountSchema(db);
  ensureSyncSchema(db);
    readOnlyTelemetryDbs.add(db);
    ephemeralMemoryTelemetryDbs.add(db);
    return { db, dbPath, readOnly: true, ephemeralMemory: true };
  }

  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: 8000 });
  db.exec('PRAGMA busy_timeout = 8000;');
  const curMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase();
  if (curMode !== 'wal') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(`
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS indexed_files (
      db_path TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      source TEXT NOT NULL,
      db_mtime_ms REAL NOT NULL,
      db_size INTEGER NOT NULL,
      wal_mtime_ms REAL NOT NULL,
      wal_size INTEGER NOT NULL,
      max_step15_idx INTEGER NOT NULL DEFAULT -1,
      max_gen_idx INTEGER NOT NULL DEFAULT -1,
      title TEXT NOT NULL DEFAULT '',
      workspace TEXT NOT NULL DEFAULT '',
      last_activity_ms INTEGER NOT NULL DEFAULT 0,
      indexed_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS turns (
      conversation_id TEXT NOT NULL,
      step_idx INTEGER NOT NULL,
      source TEXT NOT NULL,
      created_at_ms INTEGER,
      first_token_at_ms INTEGER,
      completed_at_ms INTEGER,
      ttft_ms INTEGER,
      gen_ms INTEGER,
      model_enum INTEGER,
      raw_model_id TEXT,
      canonical_model_id TEXT,
      display_name TEXT,
      pool TEXT,
      provider_enum INTEGER,
      provider_request_id TEXT NOT NULL DEFAULT '',
      uncached_in INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_create INTEGER NOT NULL DEFAULT 0,
      thinking_out INTEGER NOT NULL DEFAULT 0,
      visible_out INTEGER NOT NULL DEFAULT 0,
      total_out INTEGER NOT NULL DEFAULT 0,
      context_est INTEGER,
      compact_limit INTEGER,
      PRIMARY KEY (conversation_id, step_idx)
    );
    CREATE INDEX IF NOT EXISTS idx_turns_completed ON turns(completed_at_ms);
    CREATE INDEX IF NOT EXISTS idx_turns_source_completed ON turns(source, completed_at_ms);
    CREATE INDEX IF NOT EXISTS idx_turns_conv_src_step ON turns(conversation_id, source, step_idx);

    CREATE TABLE IF NOT EXISTS model_enums (
      model_enum INTEGER PRIMARY KEY,
      raw_model_id TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quota_anchors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pool TEXT NOT NULL,
      window_type TEXT NOT NULL,
      remaining_pct REAL NOT NULL,
      precision_step REAL NOT NULL,
      captured_at INTEGER NOT NULL,
      reset_at INTEGER,
      reset_source TEXT NOT NULL DEFAULT '',
      reset_precision_ms INTEGER,
      anchor_source TEXT NOT NULL DEFAULT 'manual',
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quota_pool_win ON quota_anchors(pool, window_type, captured_at);

    CREATE TABLE IF NOT EXISTS quota_global_resets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reset_at INTEGER NOT NULL,
      pools TEXT NOT NULL DEFAULT 'gemini',
      windows TEXT NOT NULL DEFAULT '7d,5h',
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quota_global_resets_time ON quota_global_resets(reset_at ASC, id ASC);
  `);

  // Safe migration for pre-existing cache DBs missing provider_request_id.
  const cols = db.prepare('PRAGMA table_info(turns)').all();
  if (!cols.some((c) => c.name === 'provider_request_id')) {
    db.exec("ALTER TABLE turns ADD COLUMN provider_request_id TEXT NOT NULL DEFAULT ''");
  }

  // Safe migration for pre-existing cache DBs missing quota reset provenance / anchor source columns.
  const quotaCols = db.prepare('PRAGMA table_info(quota_anchors)').all();
  if (!quotaCols.some((c) => c.name === 'reset_source')) {
    db.exec("ALTER TABLE quota_anchors ADD COLUMN reset_source TEXT NOT NULL DEFAULT ''");
  }
  if (!quotaCols.some((c) => c.name === 'reset_precision_ms')) {
    db.exec('ALTER TABLE quota_anchors ADD COLUMN reset_precision_ms INTEGER');
  }
  if (!quotaCols.some((c) => c.name === 'anchor_source')) {
    db.exec("ALTER TABLE quota_anchors ADD COLUMN anchor_source TEXT NOT NULL DEFAULT 'manual'");
  }

  // Migrate legacy turns tagged pool='argon' into the unified 'gemini' pool.
  db.exec("UPDATE turns SET pool = 'gemini' WHERE pool = 'argon'");

  // Backfill legacy rows missing reset_source: deduplicate identical inherited reset_at copies
  // while seeding from any already-migrated explicit/legacy anchors in the same (pool, window_type).
  const unmigratedResetRows = db
    .prepare(
      `SELECT id, pool, window_type, reset_at, captured_at
       FROM quota_anchors
       WHERE reset_at IS NOT NULL AND (reset_source IS NULL OR reset_source = '')
       ORDER BY pool ASC, window_type ASC, captured_at ASC, id ASC`
    )
    .all();
  if (unmigratedResetRows.length > 0) {
    const allResetRows = db
      .prepare(
        `SELECT id, pool, window_type, reset_at, reset_source
         FROM quota_anchors
         WHERE reset_at IS NOT NULL
         ORDER BY pool ASC, window_type ASC, captured_at ASC, id ASC`
      )
      .all();
    const markLegacy = db.prepare("UPDATE quota_anchors SET reset_source = 'legacy' WHERE id = ?");
    const clearInheritedCopy = db.prepare(
      "UPDATE quota_anchors SET reset_at = NULL, reset_source = '', reset_precision_ms = NULL WHERE id = ?"
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      const lastResetByPair = new Map();
      for (const row of allResetRows) {
        const key = `${row.pool}|${row.window_type}`;
        const prevReset = lastResetByPair.get(key);
        const isMigrated = row.reset_source === 'explicit' || row.reset_source === 'legacy';
        if (isMigrated) {
          lastResetByPair.set(key, Number(row.reset_at));
        } else if (prevReset != null && Number(row.reset_at) === Number(prevReset)) {
          clearInheritedCopy.run(row.id);
        } else {
          markLegacy.run(row.id);
          lastResetByPair.set(key, Number(row.reset_at));
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      console.error(`[agy-lens/indexer] Legacy quota_anchors migration failed: ${err?.message || err}`);
    }
  }

  // Self-heal legacy 0-token turns captured mid-stream (status=2) before v1.2.1.
  // Rewinds only affected conversations' high-water marks while preserving quota_anchors.
  const zeroConvs = db
    .prepare(
      `SELECT conversation_id, source, MIN(step_idx) AS min_zero_idx
       FROM turns
       WHERE (uncached_in + cache_read + cache_create + total_out) = 0
       GROUP BY conversation_id, source`
    )
    .all();
  if (zeroConvs.length > 0) {
    const rewindFile = db.prepare(
      `UPDATE indexed_files
       SET max_step15_idx = MIN(max_step15_idx, ?),
           max_gen_idx = -1,
           db_mtime_ms = 0,
           wal_mtime_ms = 0,
           wal_size = -1
       WHERE conversation_id = ? AND source = ?`
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of zeroConvs) {
        rewindFile.run(Math.max(-1, Number(row.min_zero_idx) - 1), row.conversation_id, row.source);
      }
      db.exec('DELETE FROM turns WHERE (uncached_in + cache_read + cache_create + total_out) = 0');
      db.exec('COMMIT');
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
  }

  ensureAccountSchema(db);
  ensureSyncSchema(db);

  // Purely additive composite index for pool-scoped range scans, sparse-pool rollover LIMIT 1 seeks,
  // and instant legacy pool='argon' checks. Wrapped in try/catch so multi-process write-lock contention
  // on very large DBs never blocks startup; all queries degrade gracefully if absent.
  try {
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_turns_pool_completed_src ON turns(pool, completed_at_ms, source);'
    );
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_indexed_files_conv ON indexed_files(conversation_id);'
    );
  } catch (err) {
    console.warn(
      `[agy-lens/indexer] Deferred additive index creation (will retry on next open): ${err?.message || err}`
    );
  }

  return { db, dbPath, readOnly: false };
}

function statDbAndWal(dbPath) {
  const dbStat = statSync(dbPath);
  let walMtimeMs = 0;
  let walSize = 0;
  try {
    const w = statSync(dbPath + '-wal');
    if (w.size > 0) {
      walMtimeMs = w.mtimeMs;
      walSize = w.size;
    }
  } catch {
    // No active -wal file.
  }
  return {
    dbMtimeMs: dbStat.mtimeMs,
    dbSize: dbStat.size,
    walMtimeMs,
    walSize,
    newestMtimeMs: Math.max(dbStat.mtimeMs, walMtimeMs),
  };
}

function listConversationDbs(sourceDirs, enabledSources, failedSources = null, missingDirs = null) {
  const results = [];
  for (const source of enabledSources) {
    const baseDir = sourceDirs[source];
    if (!baseDir) continue;
    const convDir = join(baseDir, 'conversations');
    let entries;
    try {
      entries = readdirSync(convDir);
    } catch (err) {
      // Readiness probes tolerate an uninstalled host. Scans must distinguish it from an empty directory.
      if (err.code === 'ENOENT') {
        if (!missingDirs) continue;
        missingDirs.add(source);
      }
      failedSources?.add(source);
      continue;
    }
    for (const name of entries) {
      const m = UUID_DB_RE.exec(name);
      if (!m) continue;
      results.push({
        source,
        conversationId: m[1],
        dbPath: join(convDir, name),
      });
    }
  }
  return results;
}

function loadSummariesMap(sourceDirs, enabledSources) {
  const map = new Map();
  for (const source of enabledSources) {
    const baseDir = sourceDirs[source];
    if (!baseDir) continue;
    const sumPath = join(baseDir, 'conversation_summaries.db');
    if (!existsSync(sumPath)) continue;
    let sdb;
    try {
      sdb = new DatabaseSync(sumPath, { readOnly: true, timeout: 50 });
      const rows = sdb
        .prepare('SELECT conversation_id, title, workspace_uris FROM conversation_summaries')
        .all();
      for (const r of rows) {
        if (!r.conversation_id) continue;
        let ws = '';
        if (r.workspace_uris) {
          try {
            const arr = JSON.parse(r.workspace_uris);
            if (Array.isArray(arr) && arr[0]) ws = normalizeWorkspaceUri(arr[0]);
          } catch {
            // ignore malformed JSON
          }
        }
        const existing = map.get(r.conversation_id);
        map.set(r.conversation_id, {
          title: r.title || existing?.title || '',
          workspace: ws || existing?.workspace || '',
        });
      }
    } catch {
      // Ignore busy/missing summaries DB.
    } finally {
      try {
        sdb?.close();
      } catch {
        // ignore
      }
    }
  }
  return map;
}

function loadLearnedEnums(cacheDb) {
  const map = new Map();
  const rows = cacheDb.prepare('SELECT model_enum, raw_model_id, display_name FROM model_enums').all();
  for (const r of rows) {
    map.set(Number(r.model_enum), { rawModelId: r.raw_model_id, displayName: r.display_name });
  }
  return map;
}

function indexSingleDb(cacheDb, entry, summariesMap, learnedEnums, staging = false) {
  const prefix = staging ? 'temp.rebuild_' : 'main.';
  if (isReadOnlyTelemetryDb(cacheDb) && !isEphemeralMemoryTelemetryDb(cacheDb)) {
    return { changed: false, readOnly: true };
  }
  let stats;
  try {
    stats = statDbAndWal(entry.dbPath);
  } catch (err) {
    return { changed: false, error: err.code === 'ENOENT' ? 'missing' : 'stat_failed' };
  }

  const prev = cacheDb
    .prepare(
      `SELECT db_mtime_ms, db_size, wal_mtime_ms, wal_size, max_step15_idx, max_gen_idx, title, workspace, last_activity_ms FROM ${prefix}indexed_files WHERE db_path = ?`
    )
    .get(entry.dbPath);

  if (
    prev &&
    prev.db_mtime_ms === stats.dbMtimeMs &&
    prev.db_size === stats.dbSize &&
    prev.wal_mtime_ms === stats.walMtimeMs &&
    prev.wal_size === stats.walSize
  ) {
    return { changed: false };
  }

  const lastStepIdx = prev ? prev.max_step15_idx : -1;
  const lastGenIdx = prev ? prev.max_gen_idx : -1;

  let srcDb;
  let stepRows = [];
  let genRows = [];
  let workspace = prev?.workspace || '';
  try {
    srcDb = new DatabaseSync(entry.dbPath, { readOnly: true, timeout: 50 });
    stepRows = srcDb
      .prepare(
        'SELECT idx, status, metadata FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx ASC'
      )
      .all(lastStepIdx);
    genRows = srcDb
      .prepare(
        `SELECT idx, data FROM gen_metadata WHERE idx > ? AND length(data) <= ${MAX_GEN_METADATA_BYTES} ORDER BY idx ASC`
      )
      .all(lastGenIdx);

    if (!workspace) {
      const tm = srcDb
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get();
      if (tm?.data) {
        workspace = parseTrajectoryMetaBlob(tm.data).workspace || '';
      }
    }
  } catch (err) {
    return { changed: false, error: err.message };
  } finally {
    try {
      srcDb?.close();
    } catch {
      // ignore
    }
  }

  const sumInfo = summariesMap.get(entry.conversationId);
  if (!workspace && sumInfo?.workspace) workspace = sumInfo.workspace;
  const title = sumInfo?.title || prev?.title || '';

  const genByStepIdx = new Map();
  let maxGenIdx = lastGenIdx;
  const newEnumEntries = [];

  for (const row of genRows) {
    if (row.idx > maxGenIdx) maxGenIdx = row.idx;
    if (!row.data) continue;
    const parsed = parseGenMetadata(row.data, { includeBreakdown: false });
    if (parsed.modelEnum && parsed.modelId) {
      learnedEnums.set(Number(parsed.modelEnum), {
        rawModelId: parsed.modelId,
        displayName: parsed.displayName || '',
      });
      newEnumEntries.push([Number(parsed.modelEnum), parsed.modelId, parsed.displayName || '']);
    }
    if (parsed.stepIdxs.length > 0) {
      genByStepIdx.set(parsed.stepIdxs[0], parsed);
    }
  }

  const enumIdMap = new Map();
  for (const [k, v] of learnedEnums.entries()) {
    enumIdMap.set(k, v.rawModelId);
  }

  let maxStepIdx = lastStepIdx;
  let hitInFlight = false;
  let lastActivityMs = prev?.last_activity_ms || 0;
  const now = Date.now();
  const insertedStepIdxs = new Set();

  const insertTurn = cacheDb.prepare(`
    INSERT OR REPLACE INTO ${prefix}turns (
      conversation_id, step_idx, source,
      created_at_ms, first_token_at_ms, completed_at_ms, ttft_ms, gen_ms,
      model_enum, raw_model_id, canonical_model_id, display_name, pool, provider_enum, provider_request_id,
      uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out,
      context_est, compact_limit
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM ${prefix}turns WHERE conversation_id = ? AND step_idx = ? AND source <> ?
      )
  `);

  const upsertEnum = cacheDb.prepare(`
    INSERT OR REPLACE INTO ${prefix}model_enums (model_enum, raw_model_id, display_name, updated_at)
    VALUES (?, ?, ?, ?)
  `);

  const upsertFile = cacheDb.prepare(`
    INSERT OR REPLACE INTO ${prefix}indexed_files (
      db_path, conversation_id, source,
      db_mtime_ms, db_size, wal_mtime_ms, wal_size,
      max_step15_idx, max_gen_idx, title, workspace, last_activity_ms, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Rebuilds already have a source-wide transaction confined to TEMP.
  if (!staging) cacheDb.exec('BEGIN IMMEDIATE');
  try {
    for (const [mEnum, rawId, disp] of newEnumEntries) {
      upsertEnum.run(mEnum, rawId, disp, now);
    }

    for (const sRow of stepRows) {
      const meta = parseStep15Metadata(sRow.metadata);
      const totalTokens =
        (meta.uncachedIn || 0) +
        (meta.cacheRead || 0) +
        (meta.cacheCreate || 0) +
        (meta.totalOut || 0);
      const isInFlight =
        sRow.status === 1 ||
        sRow.status === 2 ||
        (meta.completedAtMs == null && totalTokens === 0);

      if (isInFlight) {
        // Hold high-water mark before any still-streaming step so its final usage is indexed on completion.
        hitInFlight = true;
        if (meta.createdAtMs && meta.createdAtMs > lastActivityMs) {
          lastActivityMs = meta.createdAtMs;
        }
        continue;
      }

      if (totalTokens === 0) {
        // Terminated step (e.g. cancelled/errored) with zero usage: skip turn row but advance watermark.
        if (!hitInFlight && sRow.idx > maxStepIdx) maxStepIdx = sRow.idx;
        continue;
      }

      if (!hitInFlight && sRow.idx > maxStepIdx) maxStepIdx = sRow.idx;
      const gen = genByStepIdx.get(sRow.idx);

      const modelEnum = gen?.modelEnum ?? meta.modelEnum ?? null;
      const learned = modelEnum !== null ? learnedEnums.get(Number(modelEnum)) : null;
      const rawModelId = gen?.modelId || learned?.rawModelId || '';
      const canonicalModelId = normalizeModelId(rawModelId, modelEnum, enumIdMap);
      const displayName =
        gen?.displayName || learned?.displayName || rawModelId || canonicalModelId;
      const pool = inferPool(canonicalModelId, rawModelId);
      const completedAtMs = meta.completedAtMs ?? meta.firstTokenAtMs ?? meta.createdAtMs ?? 0;
      if (completedAtMs > lastActivityMs) lastActivityMs = completedAtMs;

      const inserted = insertTurn.run(
        entry.conversationId,
        sRow.idx,
        entry.source,
        meta.createdAtMs,
        meta.firstTokenAtMs,
        completedAtMs,
        gen?.ttftMs ?? meta.ttftMs,
        gen?.genMs ?? meta.genMs,
        modelEnum,
        rawModelId,
        canonicalModelId,
        displayName,
        pool,
        meta.providerEnum,
        meta.providerRequestId || '',
        meta.uncachedIn,
        meta.cacheRead,
        meta.cacheCreate,
        meta.thinkingOut,
        meta.visibleOut,
        meta.totalOut,
        gen?.contextEst ?? null,
        gen?.compactLimit ?? null,
        entry.conversationId,
        sRow.idx,
        entry.source
      );
      if (!inserted.changes) throw new Error('Cross-source turn ownership collision');
      insertedStepIdxs.add(sRow.idx);
    }

    // Backfill gen_metadata fields onto already-indexed turns if gen_metadata landed after step_type=15.
    if (genByStepIdx.size > 0) {
      const updateTurnGen = cacheDb.prepare(`
        UPDATE ${prefix}turns
        SET raw_model_id = COALESCE(NULLIF(?, ''), raw_model_id),
            canonical_model_id = ?,
            display_name = COALESCE(NULLIF(?, ''), display_name),
            pool = ?,
            ttft_ms = COALESCE(?, ttft_ms),
            gen_ms = COALESCE(?, gen_ms),
            context_est = COALESCE(?, context_est),
            compact_limit = COALESCE(?, compact_limit)
        WHERE conversation_id = ? AND step_idx = ? AND source = ?
      `);
      for (const [stepIdx, gen] of genByStepIdx.entries()) {
        if (insertedStepIdxs.has(stepIdx)) continue;
        const canonical = normalizeModelId(gen.modelId, gen.modelEnum, enumIdMap);
        updateTurnGen.run(
          gen.modelId,
          canonical,
          gen.displayName,
          inferPool(canonical, gen.modelId),
          gen.ttftMs,
          gen.genMs,
          gen.contextEst,
          gen.compactLimit,
          entry.conversationId,
          stepIdx,
          entry.source
        );
      }
    }

    upsertFile.run(
      entry.dbPath,
      entry.conversationId,
      entry.source,
      stats.dbMtimeMs,
      stats.dbSize,
      hitInFlight ? 0 : stats.walMtimeMs,
      hitInFlight ? -1 : stats.walSize,
      maxStepIdx,
      hitInFlight ? lastGenIdx : maxGenIdx,
      title,
      workspace,
      lastActivityMs,
      now
    );
    if (!staging) cacheDb.exec('COMMIT');
  } catch (err) {
    if (staging) throw err;
    try {
      cacheDb.exec('ROLLBACK');
    } catch {
      // ignore
    }
    return { changed: false, error: err.message };
  }

  return { changed: true };
}

const INCREMENTAL_INDEX_COALESCE_MS = 1500;
const indexMetaByDb = new WeakMap();

function getIndexMeta(cacheDb) {
  let meta = indexMetaByDb.get(cacheDb);
  if (!meta) {
    meta = { revision: 0, lastScanByKey: new Map(), bySource: {} };
    indexMetaByDb.set(cacheDb, meta);
  }
  return meta;
}

export function getDbIndexRevision(cacheDb) {
  return getIndexMeta(cacheDb).revision;
}

/**
 * Shared disk-cache readiness check for both `--read-only` startup and hot-attach.
 * Prevents false-zero drops when a disk DB exists with empty tables, only quota anchors,
 * or only one source scanned while another required source has unindexed local sessions.
 */
export function isDiskCacheReadyForSources(db, requiredSources = ['desktop', 'cli']) {
  if (!db) return false;
  try {
    const coreCount = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM sqlite_master
           WHERE type = 'table'
             AND name IN ('indexed_files', 'turns', 'model_enums', 'quota_anchors', 'quota_global_resets')`
        )
        .get()?.c || 0
    );
    if (coreCount < 5) return false;

    const req =
      Array.isArray(requiredSources) && requiredSources.length > 0
        ? [...new Set(requiredSources.filter((s) => s === 'cli' || s === 'desktop'))]
        : ['desktop', 'cli'];
    if (req.length === 0) return true;

    const diskUserVer = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
    const readyBits = decodeIndexedSourceBits(diskUserVer);
    const reqMask =
      (req.includes('cli') ? INDEX_READY_BIT_CLI : 0) |
      (req.includes('desktop') ? INDEX_READY_BIT_DESKTOP : 0);

    // 1. Writer explicitly completed indexing all required sources (covers truly empty DBs too).
    if (reqMask > 0 && (readyBits & reqMask) === reqMask) {
      return true;
    }

    // 2. Check per-source readiness: each required source needs either its completion bit or indexed rows.
    let anySourceHasRows = false;
    const unreadySources = [];
    for (const src of req) {
      const bit = src === 'cli' ? INDEX_READY_BIT_CLI : INDEX_READY_BIT_DESKTOP;
      const hasRows = Boolean(
        db
          .prepare(
            'SELECT EXISTS(SELECT 1 FROM turns WHERE source = ?) OR EXISTS(SELECT 1 FROM indexed_files WHERE source = ?) AS ok'
          )
          .get(src, src)?.ok
      );
      if (hasRows) anySourceHasRows = true;
      if ((readyBits & bit) !== 0 || hasRows) continue;
      unreadySources.push(src);
    }
    if (unreadySources.length === 0) return true;

    // 3. Never switch/bind to disk if ANY unready required source has local conversation DBs on disk
    //    or its source directory failed to read (would drop real in-memory sessions to 0).
    const sourceDirs = resolveSourceDirs();
    for (const src of unreadySources) {
      const failedDirs = new Set();
      if (listConversationDbs(sourceDirs, [src], failedDirs).length > 0 || failedDirs.has(src)) {
        return false;
      }
    }

    // 4. No unready source has local sessions to lose: allow attach if writer already scanned
    //    another source (versioned bitmask), has indexed rows, or has persisted user metadata
    //    (legacy DBs / tests on empty HOME).
    if (readyBits > 0 || diskUserVer === INDEX_READY_MAGIC_V2 || anySourceHasRows) return true;
    const hasQuotaMeta = Boolean(
      db
        .prepare(
          'SELECT EXISTS(SELECT 1 FROM quota_anchors) OR EXISTS(SELECT 1 FROM quota_global_resets) AS ok'
        )
        .get()?.ok
    );
    if (hasQuotaMeta) return true;
    try {
      const hasAccountMeta = Boolean(
        db
          .prepare(
            `SELECT
               EXISTS(SELECT 1 FROM accounts WHERE id != 'default')
               OR EXISTS(SELECT 1 FROM account_switches)
               OR EXISTS(SELECT 1 FROM conversation_account_overrides) AS ok`
          )
          .get()?.ok
      );
      if (hasAccountMeta) return true;
    } catch {
      // Pre-M1 DB without accounts tables.
    }
    return false;
  } catch {
    return false;
  }
}

const MIRROR_USER_META_TABLES = [
  'accounts',
  'account_switches',
  'account_intervals',
  'conversation_account_overrides',
  'quota_anchors',
  'quota_global_resets',
];

/**
 * Copy read-only user metadata (accounts, switches, overrides, quota anchors/resets)
 * from an unready disk DB into the ephemeral in-memory fallback DB so `--read-only`
 * panels preserve custom accounts and quota anchors while waiting for disk indexing.
 * Never copies `turns` or `indexed_files` and never writes to disk.
 */
export function mirrorUserMetadataFromDiskDb(diskDb, memDb) {
  if (!diskDb || !memDb || !isEphemeralMemoryTelemetryDb(memDb)) return false;
  try {
    const diskTables = new Set(
      diskDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name)
    );
    const plan = [];
    for (const tbl of MIRROR_USER_META_TABLES) {
      if (!diskTables.has(tbl)) continue;
      const diskCols = new Set(diskDb.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name));
      const memCols = memDb.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name);
      const commonCols = memCols.filter((c) => diskCols.has(c));
      if (commonCols.length === 0) continue;
      const colList = commonCols.join(', ');
      const rows = diskDb.prepare(`SELECT ${colList} FROM ${tbl}`).all();
      plan.push({ tbl, commonCols, colList, rows });
    }
    if (plan.length === 0) return false;

    memDb.exec('BEGIN IMMEDIATE');
    try {
      let copiedAccounts = false;
      let copiedSwitches = false;
      let copiedIntervals = false;
      for (const { tbl, commonCols, colList, rows } of plan) {
        if (tbl === 'accounts' && rows.length === 0) {
          // Do not wipe the default account seed if the disk DB hasn't seeded accounts yet.
          continue;
        }
        memDb.exec(`DELETE FROM ${tbl}`);
        if (rows.length > 0) {
          const ph = commonCols.map(() => '?').join(', ');
          const ins = memDb.prepare(`INSERT INTO ${tbl} (${colList}) VALUES (${ph})`);
          for (const row of rows) {
            ins.run(...commonCols.map((c) => row[c]));
          }
        }
        if (tbl === 'accounts') copiedAccounts = true;
        if (tbl === 'account_switches') copiedSwitches = true;
        if (tbl === 'account_intervals' && rows.length > 0) copiedIntervals = true;
      }
      if (copiedAccounts && !memDb.prepare("SELECT 1 FROM accounts WHERE id = 'default' LIMIT 1").get()) {
        ensureAccountSchema(memDb);
      }
      if (copiedSwitches && !copiedIntervals) {
        rebuildAccountIntervals(memDb);
      }
      memDb.exec('COMMIT');
      return true;
    } catch (err) {
      try {
        memDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
      return false;
    }
  } catch {
    return false;
  }
}

function scanSources(cacheDb, sources, staging) {
  const sourceDirs = resolveSourceDirs();
  const failedSources = new Set();
  const missingDirs = new Set();
  const entries = listConversationDbs(sourceDirs, sources, failedSources, missingDirs);
  const bySource = {};
  const complete = [];
  let learnedEnums = loadLearnedEnums(cacheDb);
  let changedDbs = 0;
  for (const source of sources) {
    const files = entries.filter((entry) => entry.source === source);
    const paths = new Set(files.map((entry) => entry.dbPath));
    const stats = {
      discovered: files.length,
      changed: 0,
      missing: 0,
      unreadable: failedSources.has(source) && !missingDirs.has(source) ? 1 : 0,
    };
    bySource[source] = stats;
    if (!stats.unreadable) {
      for (const row of cacheDb.prepare('SELECT db_path FROM indexed_files WHERE source = ?').iterate(source)) {
        if (!paths.has(row.db_path)) stats.missing++;
      }
      if (missingDirs.has(source)) stats.missing = Math.max(1, stats.missing);
    }
    if (failedSources.has(source)) continue;

    const summaries = loadSummariesMap(sourceDirs, [source]);
    const enums = staging ? new Map(learnedEnums) : learnedEnums;
    // A failed source rolls back its entire TEMP contribution, including learned enums.
    if (staging) cacheDb.exec('BEGIN DEFERRED');
    try {
      for (const entry of files) {
        const res = indexSingleDb(cacheDb, entry, summaries, enums, staging);
        if (res.changed) stats.changed++;
        if (res.error) {
          if (res.error === 'missing') stats.missing++;
          else stats.unreadable++;
          failedSources.add(source);
        }
      }
      if (staging) {
        // Do not publish a partial directory if files appeared or vanished during the scan.
        const current = listConversationDbs(sourceDirs, [source], failedSources, missingDirs);
        if (
          stats.changed !== files.length ||
          current.length !== paths.size ||
          current.some((entry) => !paths.has(entry.dbPath))
        ) {
          failedSources.add(source);
        }
        if (failedSources.has(source)) {
          cacheDb.exec('ROLLBACK');
          stats.changed = 0;
        } else {
          cacheDb.exec('COMMIT');
          learnedEnums = enums;
        }
      }
    } catch (err) {
      if (staging && cacheDb.isTransaction) cacheDb.exec('ROLLBACK');
      throw err;
    }
    if (!failedSources.has(source)) complete.push(source);
    changedDbs += stats.changed;
  }
  return { scannedDbs: entries.length, changedDbs, bySource, complete, failedSources: [...failedSources], missingDirs };
}

function recordScan(cacheDb, scan, started, published = false) {
  const meta = getIndexMeta(cacheDb);
  meta.lastScanAt = Date.now();
  Object.assign(meta.bySource, scan.bySource);
  if (published || scan.changedDbs > 0) {
    meta.revision++;
    meta.lastIndexedChangeAt = meta.lastScanAt;
  }
  const { scannedDbs, changedDbs, failedSources } = scan;
  return { scannedDbs, changedDbs, failedSources, elapsedMs: meta.lastScanAt - started };
}

function sourceBits(sources) {
  return (sources.includes('cli') ? INDEX_READY_BIT_CLI : 0) |
    (sources.includes('desktop') ? INDEX_READY_BIT_DESKTOP : 0);
}

function markSourcesReady(cacheDb, bits) {
  const current = cacheDb.prepare('PRAGMA user_version').get().user_version;
  const next = INDEX_READY_MAGIC_V2 | decodeIndexedSourceBits(current) | bits;
  if (next !== current) cacheDb.exec(`PRAGMA user_version = ${next}`);
}

export function runIncrementalIndex(cacheDb, { sources = ['desktop', 'cli'], force = false } = {}) {
  const isMemoryDb = isEphemeralMemoryTelemetryDb(cacheDb);
  if (isReadOnlyTelemetryDb(cacheDb) && !isMemoryDb) {
    return { scannedDbs: 0, changedDbs: 0, elapsedMs: 0, readOnly: true };
  }
  const t0 = Date.now();
  const meta = getIndexMeta(cacheDb);
  sources = [...new Set(sources.filter((s) => s === 'desktop' || s === 'cli'))];
  const sourcesKey = [...sources].sort().join(',');
  if (!force) {
    const prev = meta.lastScanByKey.get(sourcesKey);
    if (prev && t0 - prev.at < INCREMENTAL_INDEX_COALESCE_MS) {
      return {
        scannedDbs: prev.scannedDbs,
        failedSources: [...prev.failedSources],
        changedDbs: 0,
        elapsedMs: 0,
        coalesced: true,
      };
    }
  }
  const scan = scanSources(cacheDb, sources, false);
  const bits = sourceBits(scan.complete);
  // An empty machine still needs a scan marker for hot-attach, without declaring absent hosts ready.
  const emptyScan =
    sources.length > 0 && scan.missingDirs.size === sources.length &&
    !cacheDb.prepare('SELECT 1 FROM indexed_files LIMIT 1').get() &&
    !cacheDb.prepare('SELECT 1 FROM turns LIMIT 1').get();
  if (!isMemoryDb && !cacheDb.isTransaction && (bits || emptyScan) && meta.markedSourceBits !== bits) {
    try {
      cacheDb.exec('BEGIN IMMEDIATE');
      markSourcesReady(cacheDb, bits);
      cacheDb.exec('COMMIT');
      meta.markedSourceBits = bits;
    } catch {
      // Retry on the next scan after transient write contention.
      if (cacheDb.isTransaction) cacheDb.exec('ROLLBACK');
    }
  }
  meta.lastScanByKey.set(sourcesKey, {
    at: Date.now(), scannedDbs: scan.scannedDbs, failedSources: [...scan.failedSources],
  });
  return recordScan(cacheDb, scan, t0);
}

function isStaleIndexLock(lockStat, ownerFile) {
  if (Date.now() - lockStat.mtimeMs <= 2 * 60 * 1000) return false;
  if (!existsSync(ownerFile)) return true;
  // Large rebuilds can outlive the stale-lock window.
  const contents = readFileSync(ownerFile, 'utf-8');
  let pid;
  try {
    pid = JSON.parse(contents)?.pid;
  } catch (err) {
    if (err instanceof SyntaxError) return true;
    throw err;
  }
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

function acquireIndexLock(dataDir) {
  if (!dataDir) return () => {};
  const lockDir = join(dataDir, '.index.lock');
  const ownerFile = join(lockDir, 'owner.json');
  const token = randomUUID();
  try {
    mkdirSync(lockDir);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const busy = new Error('Another index rebuild is currently in progress');
    const staleDir = `${lockDir}.stale-${token}`;
    try {
      const stale = statSync(lockDir);
      if (!isStaleIndexLock(stale, ownerFile)) throw busy;
      // Serialize contenders that observed the same stale directory. Creating the
      // marker advances mtime, so a crashed reclaimer can itself age out.
      mkdirSync(join(lockDir, `.reclaim-${stale.mtimeMs}`));
      const current = statSync(lockDir);
      if (current.ino !== stale.ino || current.birthtimeMs !== stale.birthtimeMs) throw busy;
      renameSync(lockDir, staleDir);
      rmSync(staleDir, { recursive: true, force: true });
      mkdirSync(lockDir);
    } catch (reclaimErr) {
      if (['ENOENT', 'EBUSY', 'EEXIST'].includes(reclaimErr.code)) throw busy;
      throw reclaimErr;
    }
  }
  const release = () => {
    try {
      if (JSON.parse(readFileSync(ownerFile, 'utf-8'))?.token !== token) return;
      rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  };
  try {
    writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, ts: Date.now(), token }), 'utf-8');
  } catch (err) {
    release();
    throw err;
  }
  return release;
}

export function rebuildIndex(cacheDb, { sources = ['desktop', 'cli'], dataDir = null } = {}) {
  if (isReadOnlyTelemetryDb(cacheDb) && !isEphemeralMemoryTelemetryDb(cacheDb)) {
    return { scannedDbs: 0, changedDbs: 0, elapsedMs: 0, readOnly: true };
  }
  if (cacheDb.isTransaction) throw new Error('Cannot rebuild inside a transaction');
  const started = Date.now();
  const release = acquireIndexLock(dataDir);
  const meta = getIndexMeta(cacheDb);
  try {
    const revision = meta.revision;
    const version = cacheDb.prepare('PRAGMA main.data_version').get().data_version;
    // Clone the actual column order, including caches upgraded with ALTER TABLE.
    cacheDb.exec(`
      CREATE TEMP TABLE rebuild_turns AS SELECT * FROM main.turns WHERE 0;
      CREATE UNIQUE INDEX temp.rebuild_turn_pk ON rebuild_turns(conversation_id, step_idx);
      CREATE TEMP TABLE rebuild_indexed_files AS SELECT * FROM main.indexed_files WHERE 0;
      CREATE UNIQUE INDEX temp.rebuild_file_pk ON rebuild_indexed_files(db_path);
      CREATE TEMP TABLE rebuild_model_enums AS SELECT * FROM main.model_enums WHERE 0;
      CREATE UNIQUE INDEX temp.rebuild_enum_pk ON rebuild_model_enums(model_enum);
    `);
    const requested = [...new Set(sources.filter((s) => s === 'desktop' || s === 'cli'))];
    const scan = scanSources(cacheDb, requested, true);
    if (!scan.complete.length) return recordScan(cacheDb, scan, started);

    cacheDb.exec('BEGIN IMMEDIATE');
    try {
      // data_version changes on commits from other connections. Check under the writer lock.
      if (revision !== meta.revision || version !== cacheDb.prepare('PRAGMA main.data_version').get().data_version) {
        throw new Error('Concurrent writer changed the index during rebuild');
      }
      const conflict = cacheDb.prepare(`
        SELECT 1 FROM temp.rebuild_turns r JOIN main.turns t USING (conversation_id, step_idx)
        WHERE t.source NOT IN (${scan.complete.map(() => '?').join(', ')}) LIMIT 1
      `).get(...scan.complete);
      if (conflict) throw new Error('Cross-source turn ownership collision');
      for (const source of scan.complete) {
        cacheDb.prepare('DELETE FROM main.turns WHERE source = ?').run(source);
        cacheDb.prepare('DELETE FROM main.indexed_files WHERE source = ?').run(source);
      }
      cacheDb.exec(`
        INSERT INTO main.turns SELECT * FROM temp.rebuild_turns;
        INSERT INTO main.indexed_files SELECT * FROM temp.rebuild_indexed_files;
        INSERT OR REPLACE INTO main.model_enums SELECT * FROM temp.rebuild_model_enums;
      `);
      if (!isEphemeralMemoryTelemetryDb(cacheDb)) markSourcesReady(cacheDb, sourceBits(scan.complete));
      cacheDb.exec('COMMIT');
    } catch (err) {
      if (cacheDb.isTransaction) cacheDb.exec('ROLLBACK');
      throw err;
    }
    meta.lastScanByKey.clear();
    return recordScan(cacheDb, scan, started, true);
  } finally {
    try {
      cacheDb.exec(`
        DROP TABLE IF EXISTS temp.rebuild_turns;
        DROP TABLE IF EXISTS temp.rebuild_indexed_files;
        DROP TABLE IF EXISTS temp.rebuild_model_enums;
      `);
    } finally {
      release();
    }
  }
}

export function getIndexStatus(cacheDb, pricingState = null) {
  return withReadSnapshot(cacheDb, () => readIndexStatus(cacheDb, pricingState));
}

function readIndexStatus(cacheDb, pricingState) {
  const rows = cacheDb
    .prepare(
      'SELECT source, COUNT(*) as cnt, MAX(indexed_at) as last_at FROM indexed_files GROUP BY source'
    )
    .all();
  let desktopDbs = 0;
  let cliDbs = 0;
  let lastIndexedAt = null;
  for (const r of rows) {
    if (r.source === 'desktop') desktopDbs = r.cnt;
    if (r.source === 'cli') cliDbs = r.cnt;
    if (r.last_at && (!lastIndexedAt || r.last_at > lastIndexedAt)) {
      lastIndexedAt = r.last_at;
    }
  }
  const indexedTurns = cacheDb.prepare('SELECT COUNT(*) AS cnt FROM turns').get().cnt;
  const nullCompletedTurns = cacheDb.prepare(
    'SELECT COUNT(*) AS cnt FROM turns WHERE completed_at_ms IS NULL OR completed_at_ms <= 0'
  ).get().cnt;
  let unpricedRatio = null;
  if (pricingState) {
    pricingState = withPricingObservations(pricingState, cacheDb);
    // resolveRate falls back to the earliest slice. Rate availability depends only on the model.
    const models = cacheDb.prepare(`
      SELECT COALESCE(NULLIF(canonical_model_id, ''), 'unknown') AS model, COUNT(*) AS cnt
      FROM turns GROUP BY 1
    `);
    let unpriced = 0;
    for (const row of models.iterate()) {
      if (!resolveRate(row.model, Date.now(), pricingState)) unpriced += row.cnt;
    }
    unpricedRatio = indexedTurns ? unpriced / indexedTurns : 0;
  }
  const meta = getIndexMeta(cacheDb);
  const sourceStatus = (source, indexed) => ({
    discovered: null, indexed, changed: null, missing: null, unreadable: null,
    ...meta.bySource[source],
  });
  return {
    desktopDbs,
    cliDbs,
    indexedTurns,
    lastIndexedAt,
    bySource: {
      desktop: sourceStatus('desktop', desktopDbs),
      cli: sourceStatus('cli', cliDbs),
    },
    lastScanAt: meta.lastScanAt ?? null,
    lastIndexedChangeAt: meta.lastIndexedChangeAt ?? lastIndexedAt,
    nullCompletedTurns,
    unpricedRatio,
  };
}

function findConversationEntry(sourceDirs, conversationId) {
  if (!isValidConversationId(conversationId)) return null;
  const cleanId = conversationId.trim();
  for (const source of ['desktop', 'cli']) {
    const p = join(sourceDirs[source], 'conversations', `${cleanId}.db`);
    if (existsSync(p)) {
      return { source, conversationId: cleanId, dbPath: p };
    }
  }
  return null;
}

function discoverActiveConversationEntry(sourceDirs, sources = ['desktop', 'cli']) {
  const enabledSources = Array.isArray(sources) && sources.length > 0 ? sources : ['desktop', 'cli'];

  // 1. Prefer active Desktop presence/*.lock when desktop source is enabled.
  if (enabledSources.includes('desktop')) {
    const presenceDir = join(sourceDirs.desktop, 'presence');
    if (existsSync(presenceDir)) {
      let best = null;
      try {
        for (const name of readdirSync(presenceDir)) {
          if (!name.endsWith('.lock')) continue;
          const cid = name.slice(0, -5);
          if (!isValidConversationId(cid)) continue;
          const dbPath = join(sourceDirs.desktop, 'conversations', `${cid}.db`);
          if (!existsSync(dbPath)) continue;
          const m = statDbAndWal(dbPath).newestMtimeMs;
          if (!best || m > best.mtimeMs) {
            best = { source: 'desktop', conversationId: cid, dbPath, mtimeMs: m };
          }
        }
      } catch {
        // ignore
      }
      if (best) return best;
    }
  }

  // 2. Fallback: global newest DB/WAL across ALL enabled sources (so newer CLI sessions win on headless machines).
  const list = listConversationDbs(sourceDirs, enabledSources);
  let best = null;
  for (const entry of list) {
    try {
      const m = statDbAndWal(entry.dbPath).newestMtimeMs;
      if (!best || m > best.mtimeMs) {
        best = { ...entry, mtimeMs: m };
      }
    } catch {
      // ignore
    }
  }
  return best;
}

const CANONICAL_INDEXED_FILES_SQL = `(
  SELECT conversation_id, source, title, workspace, db_mtime_ms, wal_mtime_ms, last_activity_ms
  FROM (
    SELECT
      conversation_id, source, title, workspace, db_mtime_ms, wal_mtime_ms, last_activity_ms,
      ROW_NUMBER() OVER (
        PARTITION BY source, conversation_id
        ORDER BY COALESCE(last_activity_ms, 0) DESC, COALESCE(indexed_at, 0) DESC, db_path DESC
      ) AS rn
    FROM indexed_files
  )
  WHERE rn = 1
)`;

export function listRecentConversations(
  cacheDb,
  { limit = 15, sources = ['desktop', 'cli'], accountId = 'all' } = {}
) {
  const enabledSources = Array.isArray(sources) && sources.length > 0 ? sources : ['desktop', 'cli'];
  const cap = Math.max(1, Math.min(50, Math.round(Number(limit) || 15)));
  const accFilter = normalizeAccountIdFilter(accountId);
  runIncrementalIndex(cacheDb, { sources: enabledSources });

  const placeholders = enabledSources.map(() => '?').join(', ');
  const useAcc = hasAccountSchema(cacheDb);
  let rows;
  if (useAcc) {
    const accWhere = accFilter !== 'all' ? 'WHERE resolved_acc = ?' : '';
    const params =
      accFilter !== 'all'
        ? [...enabledSources, ...enabledSources, accFilter, cap]
        : [...enabledSources, ...enabledSources, cap];
    rows = cacheDb
      .prepare(
        `WITH turn_agg AS (
           SELECT conversation_id, source,
                  COUNT(*) AS turns,
                  MAX(step_idx) AS max_step_idx,
                  MIN(CASE WHEN COALESCE(completed_at_ms, created_at_ms, 0) > 0 THEN COALESCE(completed_at_ms, created_at_ms) END) AS first_turn_ms,
                  MAX(CASE WHEN COALESCE(completed_at_ms, created_at_ms, 0) > 0 THEN COALESCE(completed_at_ms, created_at_ms) END) AS last_turn_ms
           FROM turns
           WHERE source IN (${placeholders})
           GROUP BY conversation_id, source
         ),
         base AS (
           SELECT f.conversation_id, f.source, f.title, f.workspace,
                  MAX(f.db_mtime_ms, f.wal_mtime_ms, f.last_activity_ms) AS recent_ms,
                  ta.max_step_idx,
                  COALESCE(ta.turns, 0) AS turns,
                  ta.first_turn_ms,
                  ta.last_turn_ms
           FROM ${CANONICAL_INDEXED_FILES_SQL} f
           LEFT JOIN turn_agg ta
             ON ta.conversation_id = f.conversation_id AND ta.source = f.source
           WHERE f.source IN (${placeholders})
         ),
         attributed AS (
           SELECT b.*,
                  CASE WHEN _cao.account_id IS NOT NULL THEN 1 ELSE 0 END AS has_override,
                  CASE
                    WHEN _cao.account_id IS NOT NULL THEN _cao.account_id
                    WHEN COALESCE(b.last_turn_ms, 0) <= 0 THEN 'unattributed'
                    ELSE COALESCE(_ai.account_id, 'default')
                  END AS resolved_acc
           FROM base b
           LEFT JOIN conversation_account_overrides _cao
             ON _cao.conversation_id = b.conversation_id
           LEFT JOIN account_intervals _ai
             ON _ai.source = b.source
            AND COALESCE(b.last_turn_ms, 0) > 0
            AND b.last_turn_ms >= _ai.from_ms
            AND b.last_turn_ms < _ai.to_ms
         ),
         top_rows AS (
           SELECT * FROM attributed
           ${accWhere}
           ORDER BY recent_ms DESC
           LIMIT ?
         )
         SELECT tr.*,
                t_last.canonical_model_id AS last_model
         FROM top_rows tr
         LEFT JOIN turns t_last
           ON t_last.conversation_id = tr.conversation_id
          AND t_last.step_idx = tr.max_step_idx
         ORDER BY tr.recent_ms DESC`
      )
      .all(...params);
  } else {
    rows = cacheDb
      .prepare(
        `WITH turn_agg AS (
           SELECT conversation_id, source,
                  COUNT(*) AS turns,
                  MAX(step_idx) AS max_step_idx,
                  MIN(CASE WHEN COALESCE(completed_at_ms, created_at_ms, 0) > 0 THEN COALESCE(completed_at_ms, created_at_ms) END) AS first_turn_ms,
                  MAX(CASE WHEN COALESCE(completed_at_ms, created_at_ms, 0) > 0 THEN COALESCE(completed_at_ms, created_at_ms) END) AS last_turn_ms
           FROM turns
           WHERE source IN (${placeholders})
           GROUP BY conversation_id, source
         ),
         top_rows AS (
           SELECT f.conversation_id, f.source, f.title, f.workspace,
                  MAX(f.db_mtime_ms, f.wal_mtime_ms, f.last_activity_ms) AS recent_ms,
                  ta.max_step_idx,
                  COALESCE(ta.turns, 0) AS turns,
                  ta.first_turn_ms,
                  ta.last_turn_ms,
                  'default' AS resolved_acc,
                  0 AS has_override
           FROM ${CANONICAL_INDEXED_FILES_SQL} f
           LEFT JOIN turn_agg ta
             ON ta.conversation_id = f.conversation_id AND ta.source = f.source
           WHERE f.source IN (${placeholders})
           ORDER BY recent_ms DESC
           LIMIT ?
         )
         SELECT tr.*,
                t_last.canonical_model_id AS last_model
         FROM top_rows tr
         LEFT JOIN turns t_last
           ON t_last.conversation_id = tr.conversation_id
          AND t_last.step_idx = tr.max_step_idx
         ORDER BY tr.recent_ms DESC`
      )
      .all(...enabledSources, ...enabledSources, cap);
  }

  return rows.map((r) => ({
    conversationId: r.conversation_id,
    source: r.source,
    title: r.title || '',
    workspace: r.workspace || '',
    lastActiveMs: Math.round(Number(r.recent_ms || 0)),
    firstTurnMs: r.first_turn_ms != null ? Math.round(Number(r.first_turn_ms)) : null,
    lastModel: r.last_model || '',
    turns: Number(r.turns || 0),
    accountId: r.resolved_acc || 'default',
    hasAccountOverride: Boolean(r.has_override),
  }));
}

function readLatestBreakdown(dbPath) {
  let srcDb;
  try {
    srcDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 50 });
    const row = srcDb
      .prepare(
        `SELECT data FROM gen_metadata WHERE length(data) <= ${MAX_GEN_METADATA_BYTES} ORDER BY idx DESC LIMIT 1`
      )
      .get();
    if (!row?.data) return null;
    return parseGenMetadata(row.data, { includeBreakdown: true });
  } catch {
    return null;
  } finally {
    try {
      srcDb?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Build per-turn Prompt Cache diagnostic rows from ordered session turns.
 * Shared by live session snapshots and the standalone demo server.
 */
export function buildSessionCacheTurnRows(turns, turnCosts = null) {
  const rows = [];
  if (!Array.isArray(turns) || turns.length === 0) return rows;

  let prevHitRatio = null;
  let prevDenom = 0;

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const prev = i > 0 ? turns[i - 1] : null;
    const cacheRead = Math.max(0, Number(t.cache_read || 0));
    const uncachedIn = Math.max(0, Number(t.uncached_in || 0));
    const cacheCreate = Math.max(0, Number(t.cache_create || 0));
    const denom = cacheRead + uncachedIn + cacheCreate;
    const hitRatio = denom > 0 ? cacheRead / denom : 0;
    const firstTurn = i === 0;
    const cold = cacheRead === 0;
    const drop = Boolean(
      !cold && prevHitRatio !== null && prevHitRatio >= 0.4 && hitRatio < prevHitRatio - 0.25
    );

    const curStart = Number(t.created_at_ms || 0);
    const prevEnd = prev ? Number(prev.completed_at_ms || 0) : 0;
    const idleGapMs =
      prev && curStart > 0 && prevEnd > 0 ? Math.max(0, curStart - prevEnd) : null;

    const modelSwitched = Boolean(
      prev &&
        prev.canonical_model_id &&
        t.canonical_model_id &&
        prev.canonical_model_id !== t.canonical_model_id
    );
    const compacted = Boolean(prev && prevDenom > 20000 && denom < prevDenom * 0.65);

    const costObj = Array.isArray(turnCosts) ? turnCosts[i] : null;
    const costUsd = costObj && Number.isFinite(costObj.costUsd) ? costObj.costUsd : null;

    rows.push({
      stepIdx: t.step_idx,
      completedAt: t.completed_at_ms || t.created_at_ms || 0,
      cacheRead,
      uncachedIn,
      cacheCreate,
      hitRatio,
      prevHitRatio: prev ? prevHitRatio : null,
      firstTurn,
      cold,
      drop,
      idleGapMs,
      modelSwitched,
      compacted,
      modelName: t.display_name || t.canonical_model_id || '',
      costUsd,
    });

    prevHitRatio = hitRatio;
    prevDenom = denom;
  }

  return rows;
}

const SESSION_CHART_TURNS = 48;

/**
 * Module-gated single-conversation telemetry for `GET /api/session`.
 * Never scans all conversation DBs.
 */
export function getSessionSnapshot(
  cacheDb,
  pricingState,
  { conversationId = '', modules = null, sources = ['desktop', 'cli'], gapBreakpointsSec = null } = {}
) {
  const sourceDirs = resolveSourceDirs();
  const entry = conversationId
    ? findConversationEntry(sourceDirs, conversationId)
    : discoverActiveConversationEntry(sourceDirs, sources);

  if (!entry) {
    return {
      conversationId: conversationId || null,
      source: null,
      title: '',
      workspace: '',
      found: false,
      indexedAt: Date.now(),
      liveContext: null,
      cacheDiagnostics: null,
      ioFlow: null,
    };
  }

  const summariesMap = loadSummariesMap(sourceDirs, [entry.source]);
  const learnedEnums = loadLearnedEnums(cacheDb);
  if (indexSingleDb(cacheDb, entry, summariesMap, learnedEnums).changed) {
    const meta = getIndexMeta(cacheDb);
    meta.revision++;
    meta.lastIndexedChangeAt = Date.now();
  }

  pricingState = withPricingObservations(pricingState, cacheDb);
  const fileRow = cacheDb
    .prepare('SELECT title, workspace, indexed_at FROM indexed_files WHERE db_path = ?')
    .get(entry.dbPath);
  const turns = cacheDb
    .prepare('SELECT * FROM turns WHERE conversation_id = ? AND source = ? ORDER BY step_idx ASC')
    .iterate(entry.conversationId, entry.source);

  const wantAll = !modules || modules.size === 0;
  const wantLive = wantAll || modules.has('live-context');
  const wantCache = wantAll || modules.has('cache-diagnostics');
  const wantIo = wantAll || modules.has('io-flow');

  let totalUncachedIn = 0;
  let totalCacheRead = 0;
  let totalCacheCreate = 0;
  let totalThinkingOut = 0;
  let totalVisibleOut = 0;
  let totalOut = 0;
  let totalCostUsd = 0;
  let totalSavedUsd = 0;
  let longContextTurns = 0;
  let unpricedTurns = 0;
  let ttftSum = 0;
  let ttftCnt = 0;
  let genSum = 0;
  let genCnt = 0;

  let totalTurns = 0;
  let firstTurnMs = null;
  let latestTurn = null;
  let minStart = Infinity;
  let maxEnd = 0;
  let sessionTruncations = 0;
  const chartTurns = [];
  const turnCosts = [];

  for (const t of turns) {
    totalTurns++;
    const start = t.created_at_ms || t.completed_at_ms;
    const end = t.completed_at_ms || t.created_at_ms;
    if (firstTurnMs === null && end > 0) firstTurnMs = end;
    if (start && start < minStart) minStart = start;
    if (end && end > maxEnd) maxEnd = end;
    if (wantLive && isBoundaryCutTurnPair(latestTurn, t)) sessionTruncations++;
    latestTurn = t;
    if (!wantCache && !wantIo) continue;

    const cost = calculateTurnCost(t, pricingState);
    if (wantCache) {
      // Keep one extra row internally so even the returned predecessor has accurate diagnostics.
      chartTurns.push(t);
      turnCosts.push(cost);
      if (chartTurns.length > SESSION_CHART_TURNS + 2) {
        chartTurns.shift();
        turnCosts.shift();
      }
    }
    totalUncachedIn += t.uncached_in;
    totalCacheRead += t.cache_read;
    totalCacheCreate += t.cache_create;
    totalThinkingOut += t.thinking_out;
    totalVisibleOut += t.visible_out;
    totalOut += t.total_out;
    totalCostUsd += cost.costUsd;
    totalSavedUsd += cost.cacheSavedUsd;
    if (cost.longContext) longContextTurns++;
    if (cost.unpriced) unpricedTurns++;
    if (t.ttft_ms != null && t.ttft_ms >= 0) {
      ttftSum += t.ttft_ms;
      ttftCnt++;
    }
    if (t.gen_ms != null && t.gen_ms >= 0) {
      genSum += t.gen_ms;
      genCnt++;
    }
  }

  let liveContext = null;
  if (wantLive) {
    const latestGen = readLatestBreakdown(entry.dbPath);
    const modelId =
      latestTurn?.canonical_model_id ||
      normalizeModelId(latestGen?.modelId || '', latestGen?.modelEnum ?? null);
    const displayName = latestTurn?.display_name || latestGen?.displayName || modelId;
    const contextUsed = latestGen?.contextEst ?? latestTurn?.context_est ?? 0;
    const compactLimit = latestGen?.compactLimit ?? latestTurn?.compact_limit ?? 512000;
    const ratio = compactLimit > 0 ? contextUsed / compactLimit : 0;

    const sessionDurationMs = Number.isFinite(minStart) && maxEnd >= minStart ? maxEnd - minStart : 0;

    const lastReplyAtMs = latestTurn
      ? Number(latestTurn.completed_at_ms || latestTurn.created_at_ms || 0) || null
      : null;
    const latestIn = latestTurn
      ? Number(latestTurn.uncached_in || 0) +
        Number(latestTurn.cache_read || 0) +
        Number(latestTurn.cache_create || 0)
      : 0;
    const lastTurnCold = Boolean(latestTurn && latestIn > 0 && Number(latestTurn.cache_read || 0) === 0);
    const lastTurnHitRatio = latestTurn && latestIn > 0 ? Number(latestTurn.cache_read || 0) / latestIn : null;
    let lastTurnDurationMs = null;
    if (latestTurn) {
      const cAt = Number(latestTurn.created_at_ms || 0);
      const dAt = Number(latestTurn.completed_at_ms || 0);
      if (dAt > 0 && cAt > 0 && dAt >= cAt) {
        lastTurnDurationMs = dAt - cAt;
      } else {
        const sumMs =
          (latestTurn.ttft_ms != null && Number(latestTurn.ttft_ms) >= 0 ? Number(latestTurn.ttft_ms) : 0) +
          (latestTurn.gen_ms != null && Number(latestTurn.gen_ms) >= 0 ? Number(latestTurn.gen_ms) : 0);
        if (sumMs > 0) lastTurnDurationMs = sumMs;
      }
    }
    const cacheFreshness =
      lastReplyAtMs && modelId
        ? computeSessionCacheFreshness(cacheDb, {
            modelId,
            sources,
            gapBreakpointsSec: gapBreakpointsSec || undefined,
          })
        : null;

    liveContext = {
      modelId,
      displayName,
      pool: latestTurn?.pool && latestTurn.pool !== 'argon' ? latestTurn.pool : inferPool(modelId),
      contextUsed,
      compactLimit,
      ratio,
      turnCount: totalTurns,
      sessionDurationMs,
      lastReplyAtMs,
      lastTurnCold,
      lastTurnDurationMs,
      lastTurnHitRatio,
      truncations: sessionTruncations,
      cacheFreshness,
      breakdown: latestGen?.breakdown || [],
    };
  }

  let cacheDiagnostics = null;
  let ioFlow = null;

  if (wantCache) {
    const turnCacheRows = buildSessionCacheTurnRows(chartTurns, turnCosts).slice(-SESSION_CHART_TURNS - 1);
    const last = turnCacheRows.length > 0 ? turnCacheRows[turnCacheRows.length - 1] : null;
    const sessDenom = totalCacheRead + totalUncachedIn + totalCacheCreate;
    cacheDiagnostics = {
      lastTurn: last
        ? {
            hitRatio: last.hitRatio,
            cacheRead: last.cacheRead,
            uncachedIn: last.uncachedIn,
            cold: last.cold,
            firstTurn: last.firstTurn,
            drop: last.drop,
          }
        : { hitRatio: 0, cacheRead: 0, uncachedIn: 0, cold: true, firstTurn: true, drop: false },
      session: {
        hitRatio: sessDenom > 0 ? totalCacheRead / sessDenom : 0,
        totalCacheRead,
        totalUncachedIn,
        cacheSavedUsd: totalSavedUsd,
      },
      totalTurns,
      chartTruncated: totalTurns > SESSION_CHART_TURNS,
      turns: turnCacheRows,
    };
  }

  if (wantIo) {
    ioFlow = {
      uncachedIn: totalUncachedIn,
      cacheRead: totalCacheRead,
      cacheCreate: totalCacheCreate,
      thinkingOut: totalThinkingOut,
      visibleOut: totalVisibleOut,
      totalOut,
      totalTokens: totalUncachedIn + totalCacheRead + totalCacheCreate + totalOut,
      avgTtftMs: ttftCnt > 0 ? Math.round(ttftSum / ttftCnt) : 0,
      avgGenMs: genCnt > 0 ? Math.round(genSum / genCnt) : 0,
      costUsd: totalCostUsd,
      longContextTurns,
      unpricedTurns,
    };
  }

  const latestTurnTs = latestTurn
    ? Number(latestTurn.completed_at_ms || latestTurn.created_at_ms || 0)
    : Number(fileRow?.indexed_at || Date.now());
  const resolvedAcc = resolveConversationAccount(cacheDb, entry.conversationId, {
    source: entry.source,
    atMs: latestTurnTs,
  });

  return {
    conversationId: entry.conversationId,
    source: entry.source,
    title: fileRow?.title || '',
    workspace: fileRow?.workspace || '',
    found: true,
    indexedAt: fileRow?.indexed_at || Date.now(),
    firstTurnMs,
    accountId: resolvedAcc.accountId,
    hasAccountOverride: resolvedAcc.hasOverride,
    liveContext,
    cacheDiagnostics,
    ioFlow,
  };
}

export function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseLocalDateRange(dateStr) {
  const s = String(dateStr || '').trim();
  const dtM = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (dtM) {
    const y = Number(dtM[1]);
    const mo = Number(dtM[2]) - 1;
    const da = Number(dtM[3]);
    const hh = Number(dtM[4]);
    const mm = Number(dtM[5]);
    const ss = dtM[6] != null ? Number(dtM[6]) : null;
    if (hh > 23 || mm > 59 || (ss != null && ss > 59)) return null;
    const d = new Date(y, mo, da, hh, mm, ss ?? 0, 0);
    if (
      d.getFullYear() !== y ||
      d.getMonth() !== mo ||
      d.getDate() !== da ||
      d.getHours() !== hh ||
      d.getMinutes() !== mm
    ) {
      return null;
    }
    const start = d.getTime();
    const end =
      ss != null
        ? new Date(y, mo, da, hh, mm, ss, 999).getTime()
        : new Date(y, mo, da, hh, mm, 59, 999).getTime();
    return { start, end };
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const da = Number(m[3]);
  const d = new Date(y, mo, da, 0, 0, 0, 0);
  if (d.getFullYear() !== y || d.getMonth() !== mo || d.getDate() !== da) return null;
  const start = d.getTime();
  const end = new Date(y, mo, da, 23, 59, 59, 999).getTime();
  return { start, end };
}

export function isValidCustomRangeBound(raw) {
  if (raw == null || raw === '') return true;
  if (parseLocalDateRange(raw) !== null) return true;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0;
  if (typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0;
  }
  return false;
}

export function resolveTimeRange(rangeKey = '7d', fromParam = null, toParam = null, nowMs = Date.now()) {
  const key = ['today', '5h', '7d', '30d', '90d', 'all', 'custom'].includes(rangeKey)
    ? rangeKey
    : '7d';

  if (key === 'today') {
    const d = new Date(nowMs);
    const fromMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
    return { key, fromMs, toMs: nowMs };
  }
  if (key === '5h') return { key, fromMs: nowMs - 5 * 3600 * 1000, toMs: nowMs };
  if (key === '7d') return { key, fromMs: nowMs - 7 * 86400 * 1000, toMs: nowMs };
  if (key === '30d') return { key, fromMs: nowMs - 30 * 86400 * 1000, toMs: nowMs };
  if (key === '90d') return { key, fromMs: nowMs - 90 * 86400 * 1000, toMs: nowMs };
  if (key === 'all') return { key, fromMs: 0, toMs: nowMs };

  let fromMs = 0;
  let toMs = nowMs;
  const parsedFrom = fromParam ? parseLocalDateRange(fromParam) : null;
  const parsedTo = toParam ? parseLocalDateRange(toParam) : null;
  if (fromParam) {
    fromMs = parsedFrom ? parsedFrom.start : Number(fromParam) || 0;
  }
  if (toParam) {
    toMs = parsedTo ? parsedTo.end : Number(toParam) || nowMs;
  }
  if (fromMs > toMs) {
    if (parsedFrom && parsedTo) {
      fromMs = parsedTo.start;
      toMs = parsedFrom.end;
    } else {
      [fromMs, toMs] = [toMs, fromMs];
    }
  }
  return { key: 'custom', fromMs, toMs };
}

const calendarTrendsCache = new WeakMap();

function getCalendarCacheForDb(cacheDb) {
  let map = calendarTrendsCache.get(cacheDb);
  if (!map) {
    map = new Map();
    calendarTrendsCache.set(cacheDb, map);
  }
  return map;
}

function buildCalendarCacheKey(cacheDb, pricingState, { sources, workspace, accountId, nowMs }) {
  const hasAcc = hasAccountSchema(cacheDb);
  const dbFp = cacheDb
    .prepare(
      hasAcc
        ? `SELECT
            (SELECT COUNT(*) FROM turns) AS tc,
            (SELECT COALESCE(MAX(rowid), 0) FROM turns) AS tmr,
            (SELECT COALESCE(MAX(completed_at_ms), 0) FROM turns) AS tmx,
            (SELECT COUNT(*) FROM indexed_files) AS fc,
            (SELECT COALESCE(MAX(indexed_at), 0) FROM indexed_files) AS fmx,
            (SELECT COALESCE(MAX(last_activity_ms), 0) FROM indexed_files) AS fla,
            (SELECT COUNT(*) FROM accounts) AS ac,
            (SELECT COUNT(*) FROM account_switches) AS sc,
            (SELECT COALESCE(MAX(id), 0) FROM account_switches) AS smx,
            (SELECT COALESCE(MAX(effective_from_ms), 0) FROM account_switches) AS sme,
            (SELECT COALESCE(GROUP_CONCAT(source || ':' || from_ms || ':' || to_ms || ':' || account_id, ','), '')
               FROM (SELECT source, from_ms, to_ms, account_id FROM account_intervals ORDER BY source, from_ms)) AS aiv,
            (SELECT COUNT(*) FROM conversation_account_overrides) AS oc,
            (SELECT COUNT(DISTINCT account_id) FROM conversation_account_overrides) AS oac,
            (SELECT COALESCE(MAX(updated_at), 0) FROM conversation_account_overrides) AS omx`
        : `SELECT
            (SELECT COUNT(*) FROM turns) AS tc,
            (SELECT COALESCE(MAX(rowid), 0) FROM turns) AS tmr,
            (SELECT COALESCE(MAX(completed_at_ms), 0) FROM turns) AS tmx,
            (SELECT COUNT(*) FROM indexed_files) AS fc,
            (SELECT COALESCE(MAX(indexed_at), 0) FROM indexed_files) AS fmx,
            (SELECT COALESCE(MAX(last_activity_ms), 0) FROM indexed_files) AS fla`
    )
    .get();
  const pricingFp = [
    pricingState?.defaults?.version || '',
    pricingState?.remote?.fetchedAt || '',
    pricingState?.remote?.cacheVersion || '',
    pricingState?.overrides || {},
    [...(pricingState?.dynamicEnumMap || [])],
  ];
  const dbPart = hasAcc
    ? [
        dbFp.tc,
        dbFp.tmr,
        dbFp.tmx,
        dbFp.fc,
        dbFp.fmx,
        dbFp.fla,
        dbFp.ac,
        dbFp.sc,
        dbFp.smx,
        dbFp.sme,
        dbFp.aiv,
        dbFp.oc,
        dbFp.oac,
        dbFp.omx,
      ]
    : [dbFp.tc, dbFp.tmr, dbFp.tmx, dbFp.fc, dbFp.fmx, dbFp.fla];
  const tzOff = new Date(nowMs).getTimezoneOffset();
  return JSON.stringify([sources, workspace, accountId, localDateKey(nowMs), tzOff, dbPart, pricingFp]);
}

function buildWorkspaceConvPairs(canonicalFilesMap, workspace, sources) {
  if (!workspace) return null;
  const srcSet = new Set(sources || []);
  const pairs = new Set();
  for (const [key, info] of canonicalFilesMap.entries()) {
    if (srcSet.size > 0 && !srcSet.has(info.source)) continue;
    if (info.workspace === workspace) {
      pairs.add(key);
    }
  }
  return pairs;
}

function queryTurnsWithWorkspace(
  cacheDb,
  { sources, fromMs, toMs, workspace = '', accountId = 'all' }
) {
  if (!sources || sources.length === 0) return [];
  const startExcl = Math.max(0, Math.ceil(Number(fromMs) || 0) - 1);
  const endIncl = Math.floor(Number(toMs));
  if (endIncl <= startExcl) return [];

  return withReadSnapshot(cacheDb, () => {
    const canonicalFilesMap = loadCanonicalIndexedFilesMap(cacheDb);
    const allowedConvPairs = buildWorkspaceConvPairs(canonicalFilesMap, workspace, sources);
    if (allowedConvPairs && allowedConvPairs.size === 0) return [];

    const accCtx = loadAccountQueryContext(cacheDb);
    const rows = queryRawTurnsInRange(cacheDb, {
      accCtx,
      accountId,
      startExcl,
      endIncl,
      allowedSources: sources,
      includeNullCompleted: true,
      selectColsAliased: 't.*',
      enrichAccount: true,
      allowedConvPairs,
    });
    for (const r of rows) {
      const f = canonicalFilesMap.get(`${r.source || ''}:${r.conversation_id || ''}`);
      r.workspace = f?.workspace || '';
      r.title = f?.title || '';
    }
    return rows;
  });
}

export function normalizeAnalyticsDeviceScope(raw) {
  return raw === 'peers_only' ? raw : normalizeDeviceScope(raw, 'local_only');
}

function isPeerOnlyScope(scope) {
  return scope === 'peers_only' || Boolean(parsePeerFromScope(scope));
}

export function getRequests(cacheDb, pricingState, { workspace = '', deviceScope, ...options } = {}) {
  pricingState = withPricingObservations(pricingState, cacheDb);
  if (isPeerOnlyScope(normalizeAnalyticsDeviceScope(deviceScope))) {
    return queryRequestsPage(cacheDb, pricingState, { ...options, sources: [] });
  }
  if (!workspace) return queryRequestsPage(cacheDb, pricingState, options);

  // Scope the pager's unqualified "turns" reads to canonical local conversations.
  // Keep rowid for cost sorting. Rolling back the savepoint removes both TEMP objects.
  cacheDb.exec('SAVEPOINT request_workspace');
  try {
    cacheDb.prepare(`
      CREATE TEMP TABLE request_conversations AS
      SELECT source, conversation_id FROM ${CANONICAL_INDEXED_FILES_SQL} WHERE workspace = ?
    `).run(workspace);
    cacheDb.exec(`
      CREATE TEMP VIEW turns AS
      SELECT t.rowid AS rowid, t.* FROM main.turns t
      JOIN temp.request_conversations c USING (source, conversation_id)
    `);
    return queryRequestsPage(cacheDb, pricingState, options);
  } finally {
    cacheDb.exec('ROLLBACK TO request_workspace; RELEASE request_workspace');
  }
}

function queryWideIo(cacheDb, pricingState, range, sources, workspace, accountId) {
  return withReadSnapshot(cacheDb, () => {
    const options = {
      startExcl: Math.max(0, Math.ceil(range.fromMs) - 1),
      endIncl: Math.floor(range.toMs),
      allowedSources: sources,
      includeNullCompleted: true,
      accCtx: loadAccountQueryContext(cacheDb),
      accountId,
      allowedConvPairs: workspace
        ? buildWorkspaceConvPairs(loadCanonicalIndexedFilesMap(cacheDb), workspace, sources)
        : null,
    };
    const { buckets, turnsCount } = queryAggregatedSpend(cacheDb, pricingState, {
      ...options,
      includeIoStats: true,
    });
    // Regrouping fractional USD changes floating-point rounding. Keep the original
    // addition order, reading only pricing inputs and no per-turn session metadata.
    const rows = queryRawTurnsInRange(cacheDb, {
      ...options,
      selectColsAliased: `t.completed_at_ms, t.created_at_ms, t.canonical_model_id,
        t.uncached_in, t.cache_read, t.cache_create, t.thinking_out, t.visible_out, t.total_out`,
    });
    let costUsd = 0;
    for (const row of rows) costUsd += computeTurnCostUsd(row, pricingState);
    return { buckets, turnsCount, costUsd };
  });
}

/**
 * Multi-DB analytics for `GET /api/analytics`.
 */
export function getAnalytics(
  cacheDb,
  pricingState,
  {
    range = '7d',
    from = null,
    to = null,
    sources = ['desktop', 'cli'],
    modules = null,
    workspace = '',
    gapBreakpointsSec = null,
    accountId = 'all',
    deviceScope = 'local_only',
    localMachineId = '',
    localDatasetId = '',
  } = {}
) {
  const nowMs = Date.now();
  const activeSources = [...new Set(sources.filter((s) => s === 'desktop' || s === 'cli'))];
  const accFilter = normalizeAccountIdFilter(accountId);
  const normDeviceScope = normalizeAnalyticsDeviceScope(deviceScope);
  const isRemoteOnly = isPeerOnlyScope(normDeviceScope);
  const includeRemote = normDeviceScope !== 'local_only' && !workspace && hasSyncSchema(cacheDb);
  const remoteExcludedByWorkspace = Boolean(normDeviceScope !== 'local_only' && workspace);
  const indexStats = runIncrementalIndex(cacheDb, { sources: activeSources });
  pricingState = withPricingObservations(pricingState, cacheDb);
  const rangeObj = resolveTimeRange(range, from, to, nowMs);

  const wantAll = !modules || modules.size === 0;
  const wantIo = wantAll || modules.has('io-flow');
  const wantModel = wantAll || modules.has('model-cost');
  const wantCal = wantAll || modules.has('calendar-trends');
  const wantObs = wantAll || modules.has('cache-observatory');
  const wantReqSpeed = wantAll || modules.has('request-speed');

  let wideIo = null;
  if (
    wantIo && !wantModel && !wantReqSpeed && !isRemoteOnly &&
    activeSources.length > 0 && rangeObj.toMs - rangeObj.fromMs >= 30 * 86_400_000
  ) {
    const { cols } = getTurnsTableMeta(cacheDb);
    const required = ['created_at_ms', 'thinking_out', 'visible_out', 'ttft_ms', 'gen_ms'];
    if (required.every((column) => cols.has(column))) {
      wideIo = queryWideIo(cacheDb, pricingState, rangeObj, activeSources, workspace, accFilter);
    }
  }
  const turns =
    !wideIo && !isRemoteOnly && (wantIo || wantModel || wantReqSpeed)
      ? queryTurnsWithWorkspace(cacheDb, {
          sources: activeSources,
          fromMs: rangeObj.fromMs,
          toMs: rangeObj.toMs,
          workspace,
          accountId: accFilter,
        })
      : [];
  const remoteRows =
    includeRemote && (wantIo || wantModel)
      ? queryRemoteRollupsForAnalytics(cacheDb, {
          fromMs: rangeObj.fromMs,
          toMs: rangeObj.toMs,
          sources: activeSources,
          accountId: accFilter,
          deviceScope: normDeviceScope,
        })
      : [];

  let uncachedIn = 0;
  let cacheRead = 0;
  let cacheCreate = 0;
  let thinkingOut = 0;
  let visibleOut = 0;
  let totalOut = 0;
  let totalCostUsd = 0;
  let cacheSavedUsd = 0;
  let unpricedTurns = 0;
  let longContextTurns = 0;
  let ttftSum = 0;
  let ttftCnt = 0;
  let genSum = 0;
  let genCnt = 0;
  let minTs = Infinity;
  let maxTs = 0;

  const modelMap = new Map();
  const wsMap = new Map();
  const sessionMap = new Map();

  if (wideIo) {
    totalCostUsd = wideIo.costUsd;
    for (const b of wideIo.buckets) {
      uncachedIn += b.raw_ui;
      cacheRead += b.raw_cr;
      cacheCreate += b.raw_cc;
      thinkingOut += b.raw_thinking;
      visibleOut += b.raw_visible;
      totalOut += b.raw_tot_out;
      if (b.unpriced) unpricedTurns += b.cnt;
      if (b.longContext) longContextTurns += b.cnt;
      ttftSum += b.ttft_sum ?? 0;
      ttftCnt += b.ttft_count;
      genSum += b.gen_sum ?? 0;
      genCnt += b.gen_count;
      if (b.first_ms > 0) minTs = Math.min(minTs, b.first_ms);
      if (b.last_ms > maxTs) maxTs = b.last_ms;
    }
  }

  for (const t of turns) {
    const cost = calculateTurnCost(t, pricingState);
    const tTokens = t.uncached_in + t.cache_read + t.cache_create + t.total_out;

    uncachedIn += t.uncached_in;
    cacheRead += t.cache_read;
    cacheCreate += t.cache_create;
    thinkingOut += t.thinking_out;
    visibleOut += t.visible_out;
    totalOut += t.total_out;
    totalCostUsd += cost.costUsd;
    cacheSavedUsd += cost.cacheSavedUsd;
    if (cost.unpriced) unpricedTurns++;
    if (cost.longContext) longContextTurns++;
    if (t.ttft_ms != null && t.ttft_ms >= 0) {
      ttftSum += t.ttft_ms;
      ttftCnt++;
    }
    if (t.gen_ms != null && t.gen_ms >= 0) {
      genSum += t.gen_ms;
      genCnt++;
    }
    if (t.completed_at_ms > 0) {
      if (t.completed_at_ms < minTs) minTs = t.completed_at_ms;
      if (t.completed_at_ms > maxTs) maxTs = t.completed_at_ms;
    }

    if (wantModel) {
      const mKey = t.canonical_model_id || 'unknown';
      let m = modelMap.get(mKey);
      if (!m) {
        m = {
          canonicalId: mKey,
          displayName: t.display_name || mKey,
          pool: cost.pool || t.pool || 'gemini',
          turns: 0,
          uncachedIn: 0,
          cacheRead: 0,
          cacheCreate: 0,
          totalOut: 0,
          thinkingOut: 0,
          longContextTurns: 0,
          costUsd: 0,
          cacheSavedUsd: 0,
          pricingSource: cost.pricingSource,
        };
        modelMap.set(mKey, m);
      }
      m.turns++;
      m.uncachedIn += t.uncached_in;
      m.cacheRead += t.cache_read;
      m.cacheCreate += t.cache_create;
      m.totalOut += t.total_out;
      m.thinkingOut += t.thinking_out;
      if (cost.longContext) m.longContextTurns++;
      m.costUsd += cost.costUsd;
      m.cacheSavedUsd += cost.cacheSavedUsd;
      if (cost.pricingSource === 'override') m.pricingSource = 'override';

      const wsKey = t.workspace || '(unknown)';
      let w = wsMap.get(wsKey);
      if (!w) {
        w = { workspace: wsKey, turns: 0, totalTokens: 0, costUsd: 0 };
        wsMap.set(wsKey, w);
      }
      w.turns++;
      w.totalTokens += tTokens;
      w.costUsd += cost.costUsd;

      if (t.conversation_id) {
        const sKey = t.conversation_id;
        let s = sessionMap.get(sKey);
        if (!s) {
          s = {
            conversationId: t.conversation_id,
            source: t.source || 'cli',
            title: t.title || '',
            workspace: t.workspace || '',
            turns: 0,
            totalTokens: 0,
            cacheRead: 0,
            promptIn: 0,
            peakContextTokens: 0,
            costUsd: 0,
            cacheSavedUsd: 0,
            lastTs: 0,
            modelCosts: new Map(),
          };
          sessionMap.set(sKey, s);
        }
        s.turns++;
        s.totalTokens += tTokens;
        s.cacheRead += t.cache_read;
        const turnPromptIn = t.uncached_in + t.cache_read + t.cache_create;
        s.promptIn += turnPromptIn;
        if (turnPromptIn > s.peakContextTokens) s.peakContextTokens = turnPromptIn;
        s.costUsd += cost.costUsd;
        s.cacheSavedUsd += cost.cacheSavedUsd;
        if (!s.title && t.title) s.title = t.title;
        if (!s.workspace && t.workspace) s.workspace = t.workspace;
        if (t.completed_at_ms > s.lastTs) s.lastTs = t.completed_at_ms;
        const mcEntry = s.modelCosts.get(mKey) || { displayName: t.display_name || mKey, costUsd: 0, turns: 0 };
        mcEntry.costUsd += cost.costUsd;
        mcEntry.turns++;
        s.modelCosts.set(mKey, mcEntry);
      }
    }
  }

  let totalTurnCount = wideIo?.turnsCount ?? turns.length;
  for (const r of remoteRows) {
    const evaluated = evaluateRemoteRollupRow(r, pricingState);
    const rTurns = Number(r.turns_count || 0);
    totalTurnCount += rTurns;
    uncachedIn += Number(r.uncached_in || 0);
    cacheRead += Number(r.cache_read || 0);
    cacheCreate += Number(r.cache_create || 0);
    thinkingOut += Number(r.thinking_out || 0);
    visibleOut += Number(r.visible_out || 0);
    totalOut += Number(r.total_out || 0);
    totalCostUsd += Number(evaluated?.costUsd || 0);
    cacheSavedUsd += Number(evaluated?.cacheSavedUsd || 0);
    if (evaluated?.unpriced) unpricedTurns += rTurns;
    if (evaluated?.longContextTurns > 0) longContextTurns += Number(evaluated.longContextTurns);
    if (r.first_turn_ms > 0 && r.first_turn_ms < minTs) minTs = r.first_turn_ms;
    if (r.last_turn_ms > maxTs) maxTs = r.last_turn_ms;

    if (wantModel) {
      const mKey = r.canonical_model_id || 'unknown';
      let m = modelMap.get(mKey);
      if (!m) {
        m = {
          canonicalId: mKey,
          displayName: mKey,
          pool: evaluated?.pool || r.pool || 'gemini',
          turns: 0,
          uncachedIn: 0,
          cacheRead: 0,
          cacheCreate: 0,
          totalOut: 0,
          thinkingOut: 0,
          longContextTurns: 0,
          costUsd: 0,
          cacheSavedUsd: 0,
          pricingSource: evaluated?.pricingSource || 'default',
        };
        modelMap.set(mKey, m);
      }
      m.turns += rTurns;
      m.uncachedIn += Number(r.uncached_in || 0);
      m.cacheRead += Number(r.cache_read || 0);
      m.cacheCreate += Number(r.cache_create || 0);
      m.totalOut += Number(r.total_out || 0);
      m.thinkingOut += Number(r.thinking_out || 0);
      if (evaluated?.longContextTurns > 0) m.longContextTurns += Number(evaluated.longContextTurns);
      m.costUsd += Number(evaluated?.costUsd || 0);
      m.cacheSavedUsd += Number(evaluated?.cacheSavedUsd || 0);
    }
  }

  const totalTokens = uncachedIn + cacheRead + cacheCreate + totalOut;
  let spanHours;
  if (rangeObj.key === 'all') {
    spanHours = Number.isFinite(minTs) && maxTs > minTs ? Math.max(0.25, (maxTs - minTs) / 3600000) : 1;
  } else {
    spanHours = Math.max(0.25, (Math.min(nowMs, rangeObj.toMs) - rangeObj.fromMs) / 3600000);
  }

  const ioFlow = wantIo
    ? {
        uncachedIn,
        cacheRead,
        cacheCreate,
        thinkingOut,
        visibleOut,
        totalOut,
        totalTokens,
        turns: totalTurnCount,
        burnTokensPerHr: totalTokens / spanHours,
        burnUsdPerHr: totalCostUsd / spanHours,
        avgTtftMs: ttftCnt > 0 ? Math.round(ttftSum / ttftCnt) : 0,
        avgGenMs: genCnt > 0 ? Math.round(genSum / genCnt) : 0,
        costUsd: totalCostUsd,
        longContextTurns,
        unpricedTurns,
      }
    : null;

  let modelCost = null;
  if (wantModel) {
    const models = [...modelMap.values()]
      .map((m) => {
        const denom = m.cacheRead + m.uncachedIn + m.cacheCreate;
        return {
          canonicalId: m.canonicalId,
          displayName: m.displayName,
          pool: m.pool,
          turns: m.turns,
          uncachedIn: m.uncachedIn,
          cacheRead: m.cacheRead,
          totalOut: m.totalOut,
          thinkingOut: m.thinkingOut,
          cacheHitRatio: denom > 0 ? m.cacheRead / denom : 0,
          longContextTurns: m.longContextTurns,
          costUsd: m.costUsd,
          cacheSavedUsd: m.cacheSavedUsd,
          share: totalCostUsd > 0 ? m.costUsd / totalCostUsd : totalTurnCount > 0 ? m.turns / totalTurnCount : 0,
          pricingSource: m.pricingSource,
        };
      })
      .sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns);

    const workspaces = [...wsMap.values()].sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns);
    const allSessions = [...sessionMap.values()].map((s) => {
      let primaryModel = '';
      let primaryDisplayName = '';
      let bestCost = -1;
      let bestTurns = -1;
      for (const [mid, info] of s.modelCosts.entries()) {
        if (info.costUsd > bestCost || (info.costUsd === bestCost && info.turns > bestTurns)) {
          bestCost = info.costUsd;
          bestTurns = info.turns;
          primaryModel = mid;
          primaryDisplayName = info.displayName;
        }
      }
      return {
        conversationId: s.conversationId,
        source: s.source,
        title: s.title,
        workspace: s.workspace,
        primaryModel,
        primaryDisplayName,
        turns: s.turns,
        totalTokens: s.totalTokens,
        peakContextTokens: s.peakContextTokens,
        cacheHitRatio: s.promptIn > 0 ? s.cacheRead / s.promptIn : 0,
        costUsd: s.costUsd,
        cacheSavedUsd: s.cacheSavedUsd,
        lastTs: s.lastTs,
      };
    });

    // Union of Top-20 across all 4 UI sort keys (cost, turns, tokens, cache) so every sort tab shows true Top 20.
    const topSessionMap = new Map();
    const takeTop = (cmp) => {
      const sorted = [...allSessions].sort(cmp);
      for (const item of sorted.slice(0, 20)) {
        const key = `${item.source}:${item.conversationId}`;
        if (!topSessionMap.has(key)) topSessionMap.set(key, item);
      }
    };
    takeTop((a, b) => b.costUsd - a.costUsd || b.turns - a.turns);
    takeTop((a, b) => b.turns - a.turns || b.costUsd - a.costUsd);
    takeTop((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);
    takeTop((a, b) => b.cacheHitRatio - a.cacheHitRatio || b.turns - a.turns);
    const topSessions = [...topSessionMap.values()].sort(
      (a, b) => b.costUsd - a.costUsd || b.turns - a.turns
    );

    const pricingNotices = { autoMerged: [], unpriced: [] };
    for (const m of models) {
      if (m.canonicalId === 'unknown') continue;
      const rate = resolveRateWithMeta(m.canonicalId, nowMs, pricingState);
      if (rate?.autoMerged) {
        m.inheritedFrom = rate.resolvedCanonicalId;
        m.matchedBy = rate.matchedBy;
        pricingNotices.autoMerged.push({
          canonicalId: m.canonicalId,
          targetCanonicalId: rate.resolvedCanonicalId,
          matchedBy: rate.matchedBy,
          turns: m.turns,
        });
      } else if (!rate) {
        pricingNotices.unpriced.push({ canonicalId: m.canonicalId, turns: m.turns });
      }
    }

    modelCost = {
      pricingNotices,
      totalCostUsd,
      cacheSavedUsd,
      unpricedTurns,
      longContextTurns,
      models,
      workspaces,
      topSessions,
    };
  }

  let calendarTrends = null;
  if (wantCal) {
    const calCacheKey = `${buildCalendarCacheKey(cacheDb, pricingState, {
      sources: activeSources,
      workspace,
      accountId: accFilter,
      nowMs,
    })}|${normDeviceScope}`;
    const dbCalCache = getCalendarCacheForDb(cacheDb);
    const cachedCal = normDeviceScope === 'local_only' ? dbCalCache.get(calCacheKey) : null;
    if (cachedCal) {
      calendarTrends = cachedCal;
    } else {
      const dayMap = new Map();
      const hourDayMatrix = Array.from({ length: 7 }, () => Array(24).fill(0));
      const CAL_BUCKET_MS = 900_000; // 15-min UTC bucket (exact for all standard/fractional-hour TZ)

      if (!isRemoteOnly && activeSources.length > 0 && nowMs > 0) {
        withReadSnapshot(cacheDb, () => {
          let allowedConvPairs = null;
          if (workspace) {
            const canonicalFilesMap = loadCanonicalIndexedFilesMap(cacheDb);
            allowedConvPairs = buildWorkspaceConvPairs(canonicalFilesMap, workspace, activeSources);
            if (allowedConvPairs.size === 0) return;
          }
          const accCtx = loadAccountQueryContext(cacheDb);
          const agg = queryAggregatedSpend(cacheDb, pricingState, {
            accCtx,
            accountId: accFilter,
            startExcl: 0,
            endIncl: Math.floor(nowMs),
            allowedSources: activeSources,
            includeNullCompleted: false,
            includeRawTokens: true,
            bucketDivisorMs: CAL_BUCKET_MS,
            allowedConvPairs,
          });

          const bucketSlotCache = new Map();
          const splitBuckets = new Set();

          for (const b of agg.buckets) {
            const tb = Number(b.time_bucket);
            if (!Number.isFinite(tb)) continue;
            let slot = bucketSlotCache.get(tb);
            if (slot === undefined) {
              const bStart = Math.max(1, tb * CAL_BUCKET_MS);
              const bEnd = Math.min(Math.floor(nowMs), tb * CAL_BUCKET_MS + (CAL_BUCKET_MS - 1));
              const dtStart = new Date(bStart);
              const dtEnd = new Date(bEnd);
              const dkStart = localDateKey(bStart);
              const dkEnd = localDateKey(bEnd);
              if (
                dkStart === dkEnd &&
                dtStart.getDay() === dtEnd.getDay() &&
                dtStart.getHours() === dtEnd.getHours()
              ) {
                slot = { dk: dkStart, dow: dtStart.getDay(), hr: dtStart.getHours() };
              } else {
                // Rare mid-15-min historical timezone/DST transition: fall back to exact row-level loop for this single bucket.
                slot = null;
                splitBuckets.add(tb);
              }
              bucketSlotCache.set(tb, slot);
            }
            if (!slot) continue;

            const cnt = Number(b.cnt || 0);
            if (cnt <= 0) continue;
            const rawUi = Number(b.raw_ui || 0);
            const rawCr = Number(b.raw_cr || 0);
            const rawCc = Number(b.raw_cc || 0);
            const rawTotOut = Number(b.raw_tot_out || 0);
            const costUsd = Number(b.costUsd || 0);

            let d = dayMap.get(slot.dk);
            if (!d) {
              d = { date: slot.dk, turns: 0, totalTokens: 0, costUsd: 0, cacheRead: 0, uncachedIn: 0, cacheCreate: 0 };
              dayMap.set(slot.dk, d);
            }
            d.turns += cnt;
            d.totalTokens += rawUi + rawCr + rawCc + rawTotOut;
            d.costUsd += costUsd;
            d.cacheRead += rawCr;
            d.uncachedIn += rawUi;
            d.cacheCreate += rawCc;
            hourDayMatrix[slot.dow][slot.hr] += costUsd;
          }

          for (const tb of splitBuckets) {
            const bStart = Math.max(1, tb * CAL_BUCKET_MS);
            const bEnd = Math.min(Math.floor(nowMs), tb * CAL_BUCKET_MS + (CAL_BUCKET_MS - 1));
            const rawTurns = queryRawTurnsInRange(cacheDb, {
              accCtx,
              accountId: accFilter,
              startExcl: Math.max(0, bStart - 1),
              endIncl: bEnd,
              allowedSources: activeSources,
              includeNullCompleted: false,
              allowedConvPairs,
            });
            for (const t of rawTurns) {
              if (!t.completed_at_ms) continue;
              const cost = calculateTurnCost(t, pricingState);
              const dk = localDateKey(t.completed_at_ms);
              let d = dayMap.get(dk);
              if (!d) {
                d = { date: dk, turns: 0, totalTokens: 0, costUsd: 0, cacheRead: 0, uncachedIn: 0, cacheCreate: 0 };
                dayMap.set(dk, d);
              }
              d.turns++;
              d.totalTokens += t.uncached_in + t.cache_read + t.cache_create + t.total_out;
              d.costUsd += cost.costUsd;
              d.cacheRead += t.cache_read;
              d.uncachedIn += t.uncached_in;
              d.cacheCreate += t.cache_create;
              const dt = new Date(t.completed_at_ms);
              hourDayMatrix[dt.getDay()][dt.getHours()] += cost.costUsd;
            }
          }
        });
      }

      if (includeRemote && activeSources.length > 0 && nowMs > 0) {
        const remoteCalRows = queryRemoteRollupsForAnalytics(cacheDb, {
          fromMs: 1,
          toMs: Math.floor(nowMs),
          sources: activeSources,
          accountId: accFilter,
          deviceScope: normDeviceScope,
        });
        for (const r of remoteCalRows) {
          const evaluated = evaluateRemoteRollupRow(r, pricingState);
          const refTs = Number(r.bucket_ms || r.first_turn_ms || 0);
          if (refTs <= 0) continue;
          const dk = localDateKey(refTs);
          let d = dayMap.get(dk);
          if (!d) {
            d = { date: dk, turns: 0, totalTokens: 0, costUsd: 0, cacheRead: 0, uncachedIn: 0, cacheCreate: 0 };
            dayMap.set(dk, d);
          }
          const costUsd = Number(evaluated?.costUsd || 0);
          d.turns += Number(r.turns_count || 0);
          d.totalTokens +=
            Number(r.uncached_in || 0) +
            Number(r.cache_read || 0) +
            Number(r.cache_create || 0) +
            Number(r.total_out || 0);
          d.costUsd += costUsd;
          d.cacheRead += Number(r.cache_read || 0);
          d.uncachedIn += Number(r.uncached_in || 0);
          d.cacheCreate += Number(r.cache_create || 0);
          const dt = new Date(refTs);
          hourDayMatrix[dt.getDay()][dt.getHours()] += costUsd;
        }
      }

      const days = [...dayMap.values()]
        .map((d) => {
          const denom = d.cacheRead + d.uncachedIn + d.cacheCreate;
          return {
            date: d.date,
            turns: d.turns,
            totalTokens: d.totalTokens,
            costUsd: d.costUsd,
            cacheHitRatio: denom > 0 ? d.cacheRead / denom : 0,
          };
        })
        .sort((a, b) => a.date.localeCompare(b.date));

      const todayKey = localDateKey(nowMs);
      const todayEntry = dayMap.get(todayKey);
      const todayCostUsd = todayEntry ? todayEntry.costUsd : 0;

      let prev7Sum = 0;
      for (let i = 1; i <= 7; i++) {
        const k = localDateKey(nowMs - i * 86400 * 1000);
        prev7Sum += dayMap.get(k)?.costUsd || 0;
      }
      const avg7dCostUsd = prev7Sum / 7;
      const deltaVs7dPct = avg7dCostUsd > 0 ? ((todayCostUsd - avg7dCostUsd) / avg7dCostUsd) * 100 : null;

      let streakDays = 0;
      const startOffset = dayMap.has(todayKey) ? 0 : 1;
      const maxStreakProbe = dayMap.size + 2;
      for (let i = startOffset; i < maxStreakProbe; i++) {
        const k = localDateKey(nowMs - i * 86400 * 1000);
        if (dayMap.has(k) && dayMap.get(k).turns > 0) {
          streakDays++;
        } else {
          break;
        }
      }

      calendarTrends = {
        days,
        streakDays,
        todayCostUsd,
        avg7dCostUsd,
        deltaVs7dPct,
        hourDayMatrix,
      };
      if (dbCalCache.size >= 16) {
        const firstKey = dbCalCache.keys().next().value;
        dbCalCache.delete(firstKey);
      }
      dbCalCache.set(calCacheKey, calendarTrends);
    }
  }

  const cacheObservatory = wantObs
    ? computeCacheObservatory(cacheDb, pricingState, {
        sources: activeSources,
        fromMs: rangeObj.fromMs,
        toMs: rangeObj.toMs,
        workspace,
        gapBreakpointsSec,
        accountId: accFilter,
      })
    : null;

  const requestSpeed = wantReqSpeed ? computeRequestSpeedSummary(turns, pricingState) : null;
  const syncMeta = hasSyncSchema(cacheDb)
    ? buildSyncMeta(cacheDb, {
        localMachineId,
        localDatasetId,
        analyticsDeviceScope: normDeviceScope,
        remoteExcludedByWorkspace,
        nowMs,
      })
    : null;

  return {
    range: rangeObj,
    sources: activeSources,
    accountId: accFilter,
    deviceScope: normDeviceScope,
    indexStats,
    ioFlow,
    modelCost,
    calendarTrends,
    cacheObservatory,
    requestSpeed,
    syncMeta,
  };
}

export function getDayDetail(
  cacheDb,
  pricingState,
  { date, sources = ['desktop', 'cli'], accountId = 'all' } = {}
) {
  const bounds = parseLocalDateRange(date);
  if (!bounds) {
    return { date: date || '', totals: { turns: 0, totalTokens: 0, costUsd: 0 }, conversations: [], models: [] };
  }
  const activeSources = [...new Set(sources.filter((s) => s === 'desktop' || s === 'cli'))];
  const accFilter = normalizeAccountIdFilter(accountId);
  runIncrementalIndex(cacheDb, { sources: activeSources });
  pricingState = withPricingObservations(pricingState, cacheDb);

  const turns = queryTurnsWithWorkspace(cacheDb, {
    sources: activeSources,
    fromMs: bounds.start,
    toMs: bounds.end,
    accountId: accFilter,
  });

  const convMap = new Map();
  const modelMap = new Map();
  let totalTurns = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;

  for (const t of turns) {
    const cost = calculateTurnCost(t, pricingState);
    const tTokens = t.uncached_in + t.cache_read + t.cache_create + t.total_out;
    totalTurns++;
    totalTokens += tTokens;
    totalCostUsd += cost.costUsd;

    const cKey = `${t.source}:${t.conversation_id}`;
    let c = convMap.get(cKey);
    if (!c) {
      c = {
        conversationId: t.conversation_id,
        source: t.source,
        title: t.title || t.conversation_id.slice(0, 8),
        workspace: t.workspace || '',
        turns: 0,
        totalTokens: 0,
        costUsd: 0,
        modelSet: new Set(),
      };
      convMap.set(cKey, c);
    }
    c.turns++;
    c.totalTokens += tTokens;
    c.costUsd += cost.costUsd;
    c.modelSet.add(t.canonical_model_id || 'unknown');

    const mKey = t.canonical_model_id || 'unknown';
    let m = modelMap.get(mKey);
    if (!m) {
      m = {
        canonicalId: mKey,
        displayName: t.display_name || mKey,
        pool: cost.pool || t.pool || 'gemini',
        turns: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      modelMap.set(mKey, m);
    }
    m.turns++;
    m.totalTokens += tTokens;
    m.costUsd += cost.costUsd;
  }

  const conversations = [...convMap.values()]
    .map((c) => ({
      conversationId: c.conversationId,
      source: c.source,
      title: c.title,
      workspace: c.workspace,
      turns: c.turns,
      totalTokens: c.totalTokens,
      costUsd: c.costUsd,
      models: [...c.modelSet],
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns);

  const models = [...modelMap.values()].sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns);

  return {
    date,
    totals: { turns: totalTurns, totalTokens, costUsd: totalCostUsd },
    conversations,
    models,
  };
}

function isBoundaryCutTurnPair(prev, cur) {
  if (!prev || !cur) return false;
  const prevRead = Number(prev.cache_read || 0);
  const prevIn = Number(prev.uncached_in || 0) + prevRead + Number(prev.cache_create || 0);
  const curRead = Number(cur.cache_read || 0);
  const curIn = Number(cur.uncached_in || 0) + curRead + Number(cur.cache_create || 0);
  if (prevIn <= 0 || curIn <= 0) return false;

  const prevHit = prevRead / prevIn;
  const curHit = curRead / curIn;
  const modelSwitched = Boolean(
    prev.canonical_model_id &&
      cur.canonical_model_id &&
      prev.canonical_model_id !== cur.canonical_model_id
  );
  const compacted = prevIn > 20000 && curIn < prevIn * 0.65;
  return (
    !modelSwitched &&
    !compacted &&
    prevHit >= 0.7 &&
    curHit < 0.4 &&
    curRead >= 5000 &&
    curRead <= 28000
  );
}

/**
 * Fast indexed SQLite summary for Mini Mode (`GET /api/mini-summary`).
 * Returns recent 5h health/usage/speed and today's total spend scoped to accountId.
 */
export function getMiniSummary(
  cacheDb,
  pricingState,
  {
    sources = ['desktop', 'cli'],
    accountId = 'all',
    conversationId = '',
    nowMs = Date.now(),
    skipIndex = false,
  } = {}
) {
  const activeSources = (Array.isArray(sources) ? sources : ['desktop', 'cli']).filter(
    (s) => s === 'desktop' || s === 'cli'
  );
  const accFilter = normalizeAccountIdFilter(accountId);
  const cleanConvId = typeof conversationId === 'string' && isValidConversationId(conversationId.trim())
    ? conversationId.trim()
    : '';

  const makeAgg = () => ({
    turns: 0,
    cacheRead: 0,
    uncachedIn: 0,
    totalOut: 0,
    totalIn: 0,
    truncations: 0,
    cost: 0,
    ttftSum: 0,
    ttftCnt: 0,
    genOutSum: 0,
    genMsSum: 0,
  });

  const pushTurn = (agg, t, prev, turnCost) => {
    agg.turns++;
    const cr = Math.max(0, Number(t.cache_read || 0));
    const uc = Math.max(0, Number(t.uncached_in || 0));
    const cc = Math.max(0, Number(t.cache_create || 0));
    const to = Math.max(0, Number(t.total_out || 0));
    agg.cacheRead += cr;
    agg.uncachedIn += uc + cc;
    agg.totalOut += to;
    agg.totalIn += cr + uc + cc;
    agg.cost += turnCost;
    if (t.ttft_ms != null && Number.isFinite(Number(t.ttft_ms)) && Number(t.ttft_ms) >= 0) {
      agg.ttftSum += Number(t.ttft_ms);
      agg.ttftCnt++;
    }
    if (
      t.gen_ms != null &&
      Number.isFinite(Number(t.gen_ms)) &&
      Number(t.gen_ms) > 0 &&
      Number(t.total_out || 0) > 0
    ) {
      agg.genOutSum += Number(t.total_out);
      agg.genMsSum += Number(t.gen_ms);
    }
    if (isBoundaryCutTurnPair(prev, t)) {
      agg.truncations++;
    }
  };

  const finalizeAgg = (agg) => ({
    turns: agg.turns,
    cacheHitRatio: agg.totalIn > 0 ? agg.cacheRead / agg.totalIn : 0,
    truncations: agg.truncations,
    costUsd: Math.round(agg.cost * 10000) / 10000,
    uncachedIn: agg.uncachedIn,
    cacheRead: agg.cacheRead,
    totalOut: agg.totalOut,
    avgTtftMs: agg.ttftCnt > 0 ? Math.round(agg.ttftSum / agg.ttftCnt) : null,
    decodeTps: agg.genMsSum > 0 ? Math.round(((agg.genOutSum * 1000) / agg.genMsSum) * 10) / 10 : null,
  });

  if (!skipIndex && activeSources.length > 0) {
    runIncrementalIndex(cacheDb, { sources: activeSources });
  }
  pricingState = withPricingObservations(pricingState, cacheDb);

  if (activeSources.length === 0) {
    const empty = finalizeAgg(makeAgg());
    return {
      accountId: accFilter,
      sources: activeSources,
      conversationId: cleanConvId,
      recent5h: { ...empty },
      today: { ...empty },
      session: { ...empty },
    };
  }

  const from5hMs = nowMs - 5 * 3600 * 1000;
  const d = new Date(nowMs);
  const todayStartMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  const minMs = Math.min(from5hMs, todayStartMs);

  const placeholders = activeSources.map(() => '?').join(',');
  const hasAcc = hasAccountSchema(cacheDb);
  const useAcc = accFilter !== 'all' && hasAcc;
  const accSql = hasAcc ? buildTurnAccountSql('t') : null;

  let sql = `
    SELECT t.*
    FROM turns t
    ${hasAcc ? accSql.joinSql : ''}
    WHERE t.source IN (${placeholders})
      AND ((t.completed_at_ms >= ? AND t.completed_at_ms <= ?)
        OR (t.completed_at_ms IS NULL AND t.created_at_ms >= ? AND t.created_at_ms <= ?))
  `;
  const params = [...activeSources, minMs, nowMs, minMs, nowMs];
  if (useAcc) {
    sql += ` AND (${accSql.exprSql}) = ?`;
    params.push(accFilter);
  }
  sql += ' ORDER BY t.source ASC, t.conversation_id ASC, t.step_idx ASC';

  const rows = cacheDb.prepare(sql).all(...params);

  const agg5h = makeAgg();
  const aggToday = makeAgg();

  let prevConvKey = '';
  let prevTurn = null;

  for (const t of rows) {
    const ts = Number(t.completed_at_ms || t.created_at_ms || 0);
    if (ts <= 0) continue;
    const convKey = `${t.source}:${t.conversation_id}`;
    const prev = convKey === prevConvKey ? prevTurn : null;
    prevConvKey = convKey;
    prevTurn = t;

    const cost = calculateTurnCost(t, pricingState);
    const turnCost = cost && !cost.unpriced ? cost.costUsd : 0;

    if (ts >= todayStartMs && ts <= nowMs) {
      pushTurn(aggToday, t, prev, turnCost);
    }
    if (ts >= from5hMs && ts <= nowMs) {
      pushTurn(agg5h, t, prev, turnCost);
    }
  }

  const aggSession = makeAgg();
  if (cleanConvId) {
    const sessRows = cacheDb
      .prepare(
        `SELECT * FROM turns
         WHERE conversation_id = ? AND source IN (${placeholders})
         ORDER BY source ASC, step_idx ASC`
      )
      .all(cleanConvId, ...activeSources);
    let prevSessSrc = '';
    let prevSessTurn = null;
    for (const t of sessRows) {
      const prev = t.source === prevSessSrc ? prevSessTurn : null;
      prevSessSrc = t.source;
      prevSessTurn = t;
      const cost = calculateTurnCost(t, pricingState);
      const turnCost = cost && !cost.unpriced ? cost.costUsd : 0;
      pushTurn(aggSession, t, prev, turnCost);
    }
  }

  return {
    accountId: accFilter,
    sources: activeSources,
    conversationId: cleanConvId,
    recent5h: finalizeAgg(agg5h),
    today: finalizeAgg(aggToday),
    session: finalizeAgg(aggSession),
  };
}
