/**
 * Sync SQLite schema migrations & remote rollup query helpers.
 *
 * Invariants:
 * - Never mutates local `turns`, `indexed_files`, `account_switches`, or `account_intervals`.
 * - Remote telemetry lives in isolated tables (`sync_peers`, `remote_usage_rollups`,
 *   `sync_tombstones`, `sync_account_aliases`) that survive `rebuildIndex()`.
 * - Uses one strict endpoint convention `(startExcl, endIncl]` across local and remote quota queries,
 *   separating strictly contained buckets from boundary-straddling buckets so exact quota math
 *   never charges pre-anchor spend against a fresh balance.
 */
import { createHash } from 'node:crypto';
import { DEFAULT_ACCOUNT_ID, normalizeAccountIdFilter } from './accounts.mjs';
import { evaluatePricingBucketRow, listLongContextThresholds, resolveRate } from './pricing.mjs';

export const REMOTE_LONG_CTX_DEFAULT_THRESHOLD = 200_000;

function parseLcCustomMap(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeLcCustomEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const n = (v) => Math.max(0, Math.round(Number(v || 0)));
  return {
    turns: n(entry.turns),
    ui: n(entry.ui),
    cr: n(entry.cr),
    cc: n(entry.cc),
    tho: n(entry.tho),
    vis: n(entry.vis),
    tot: n(entry.tot),
  };
}

export function sanitizeLcCustomMap(raw) {
  const src = parseLcCustomMap(raw);
  if (!src) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(src)) {
    if (count >= 16) break;
    const thr = Number(k);
    if (!Number.isFinite(thr) || thr <= 0 || thr > 1e9) continue;
    const norm = normalizeLcCustomEntry(v);
    if (!norm) continue;
    out[String(thr)] = norm;
    count++;
  }
  return count > 0 ? out : null;
}

export function mergeLcCustomJson(aRaw, bRaw) {
  const a = sanitizeLcCustomMap(aRaw);
  const b = sanitizeLcCustomMap(bRaw);
  if (!a && !b) return '';
  const merged = {};
  for (const src of [a, b]) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src)) {
      if (!merged[k]) {
        merged[k] = { ...v };
      } else {
        merged[k].turns += v.turns;
        merged[k].ui += v.ui;
        merged[k].cr += v.cr;
        merged[k].cc += v.cc;
        merged[k].tho += v.tho;
        merged[k].vis += v.vis;
        merged[k].tot += v.tot;
      }
    }
  }
  return Object.keys(merged).length > 0 ? JSON.stringify(merged) : '';
}

function resolveBandForThreshold(cid, localThr, pricingState, thresholdsByModel = null) {
  const map = thresholdsByModel || listLongContextThresholds(pricingState);
  const list = map.get(cid) || [];
  const idx = list.indexOf(localThr);
  return idx >= 0 ? idx + 1 : 1;
}

/**
 * Split a `remote_usage_rollups` row into exact `(shortPart, longPart)` token subsets
 * matching receiver's effective `localThr` without breaking v1.17 200k semantics or account merges.
 */
export function resolveRemoteRollupLongContextSplit(r, pricingState, thresholdsByModel = null) {
  const cid = r.canonical_model_id || 'unknown';
  const dayBucket = Math.floor(Number(r.bucket_ms || 0) / 86_400_000);
  const tsMs = Number(r.last_turn_ms || 0) > 0 ? Number(r.last_turn_ms) : dayBucket === 0 ? 1 : dayBucket * 86_400_000;
  const rate = resolveRate(cid, tsMs, pricingState);
  const localThr = rate && Number(rate.long_context_threshold) > 0 ? Number(rate.long_context_threshold) : 0;

  const total = {
    turns: Math.max(0, Number(r.turns_count || 0)),
    ui: Math.max(0, Number(r.uncached_in || 0)),
    cr: Math.max(0, Number(r.cache_read || 0)),
    cc: Math.max(0, Number(r.cache_create || 0)),
    tho: Math.max(0, Number(r.thinking_out || 0)),
    vis: Math.max(0, Number(r.visible_out || 0)),
    tot: Math.max(0, Number(r.total_out || 0)),
  };

  if (localThr <= 0) {
    return { rate, lcBand: 0, shortPart: total, longPart: null, longContextTurns: 0, thresholdMismatch: false };
  }

  const lcBand = resolveBandForThreshold(cid, localThr, pricingState, thresholdsByModel);

  // Standard 200k receiver: base `long_ctx` column is ALWAYS strict `> 200,000` semantics!
  if (localThr === REMOTE_LONG_CTX_DEFAULT_THRESHOLD) {
    if (r.long_ctx) {
      return { rate, lcBand, shortPart: null, longPart: total, longContextTurns: total.turns, thresholdMismatch: false };
    }
    return { rate, lcBand: 0, shortPart: total, longPart: null, longContextTurns: 0, thresholdMismatch: false };
  }

  // Provable bounds from exact 200k base bucketing (always exact even across merged custom-threshold rows!):
  // - If localThr > 200k and long_ctx=0, every turn was <= 200k < localThr -> 100% short.
  // - If localThr < 200k and long_ctx=1, every turn was > 200k > localThr -> 100% long.
  if (localThr > REMOTE_LONG_CTX_DEFAULT_THRESHOLD && !r.long_ctx) {
    return { rate, lcBand: 0, shortPart: total, longPart: null, longContextTurns: 0, thresholdMismatch: false };
  }
  if (localThr < REMOTE_LONG_CTX_DEFAULT_THRESHOLD && r.long_ctx) {
    return { rate, lcBand, shortPart: null, longPart: total, longContextTurns: total.turns, thresholdMismatch: false };
  }

  // Ambiguous band ((localThr, 200k] when localThr < 200k, or (200k, localThr] when localThr > 200k):
  // use exact threshold split recorded in `lc_custom_json`.
  const customMap = parseLcCustomMap(r.lc_custom_json);
  const matchKey = String(localThr);
  if (customMap && Object.prototype.hasOwnProperty.call(customMap, matchKey)) {
    const rawSub = normalizeLcCustomEntry(customMap[matchKey]);
    if (rawSub) {
      const longPart = {
        turns: Math.min(total.turns, rawSub.turns),
        ui: Math.min(total.ui, rawSub.ui),
        cr: Math.min(total.cr, rawSub.cr),
        cc: Math.min(total.cc, rawSub.cc),
        tho: Math.min(total.tho, rawSub.tho),
        vis: Math.min(total.vis, rawSub.vis),
        tot: Math.min(total.tot, rawSub.tot),
      };
      const shortPart = {
        turns: Math.max(0, total.turns - longPart.turns),
        ui: Math.max(0, total.ui - longPart.ui),
        cr: Math.max(0, total.cr - longPart.cr),
        cc: Math.max(0, total.cc - longPart.cc),
        tho: Math.max(0, total.tho - longPart.tho),
        vis: Math.max(0, total.vis - longPart.vis),
        tot: Math.max(0, total.tot - longPart.tot),
      };
      const hasLong = longPart.turns > 0 || longPart.ui > 0 || longPart.cr > 0 || longPart.cc > 0 || longPart.tot > 0;
      const hasShort = shortPart.turns > 0 || shortPart.ui > 0 || shortPart.cr > 0 || shortPart.cc > 0 || shortPart.tot > 0;
      return {
        rate,
        lcBand: hasLong ? lcBand : 0,
        shortPart: hasShort ? shortPart : null,
        longPart: hasLong ? longPart : null,
        longContextTurns: longPart.turns,
        thresholdMismatch: false,
      };
    }
  }

  // Threshold mismatch on ambiguous bucket (cannot safely re-split without per-turn prompt sizes): price conservatively as short
  return { rate, lcBand: 0, shortPart: total, longPart: null, longContextTurns: 0, thresholdMismatch: true };
}

/**
 * Evaluate API-equivalent USD & cache savings for a `remote_usage_rollups` row
 * using `pricing.mjs`'s canonical `evaluatePricingBucketRow()` schema.
 */
export function evaluateRemoteRollupRow(r, pricingState) {
  const cid = r.canonical_model_id || 'unknown';
  const dayBucket = Math.floor(Number(r.bucket_ms || 0) / 86_400_000);
  const thresholdsByModel = listLongContextThresholds(pricingState);
  const split = resolveRemoteRollupLongContextSplit(r, pricingState, thresholdsByModel);

  const evalPart = (part, lcBand) => {
    if (!part) return { costUsd: 0, cacheSavedUsd: 0, unpriced: false, pool: null, pricingSource: null };
    const ntho = Math.max(0, part.vis, part.tot - part.tho);
    const ev = evaluatePricingBucketRow(
      { cid, day_bucket: dayBucket, lc_band: lcBand, ui: part.ui, cr: part.cr, cc: part.cc, tho: part.tho, ntho },
      pricingState,
      thresholdsByModel
    );
    let cacheSavedUsd = 0;
    if (!ev.unpriced && part.cr > 0) {
      const tsMs = dayBucket === 0 ? 1 : dayBucket * 86_400_000;
      const rate = split.rate || resolveRate(cid, tsMs, pricingState);
      if (rate) {
        const inR = lcBand > 0 && rate.input_above_per_1m != null ? rate.input_above_per_1m : rate.input_per_1m;
        const crR =
          lcBand > 0 && rate.cache_read_above_per_1m != null
            ? rate.cache_read_above_per_1m
            : rate.cache_read_per_1m ?? inR;
        cacheSavedUsd = Math.max(0, (part.cr * (inR - crR)) / 1e6);
      }
    }
    return { ...ev, cacheSavedUsd };
  };

  const evShort = evalPart(split.shortPart, 0);
  const evLong = evalPart(split.longPart, split.lcBand);
  const ref = split.longPart ? evLong : evShort;
  return {
    pool: ref.pool || r.pool || 'gemini',
    pricingSource: ref.pricingSource || 'default',
    unpriced: Boolean((split.shortPart && evShort.unpriced) || (split.longPart && evLong.unpriced)),
    costUsd: Number(evShort.costUsd || 0) + Number(evLong.costUsd || 0),
    cacheSavedUsd: Number(evShort.cacheSavedUsd || 0) + Number(evLong.cacheSavedUsd || 0),
    longContext: split.longContextTurns > 0,
    longContextTurns: split.longContextTurns,
    longCtxThresholdMismatch: split.thresholdMismatch,
  };
}
import { getCachedStmt } from './turn_query.mjs';

export const FINE_BUCKET_MS = 60_000; // 1-minute buckets for recent <= 8d
export const COARSE_BUCKET_MS = 3_600_000; // 1-hour buckets for > 8d..400d
export const FINE_RETENTION_MS = 8 * 86_400_000;
export const COARSE_RETENTION_MS = 400 * 86_400_000;
export const PEER_STALE_THRESHOLD_MS = 2 * 3_600_000;

const _hasSyncSchemaCache = new WeakMap();
const _hasRollupCustomLcCache = new WeakMap();

export function hasRollupCustomLcColumn(db) {
  if (!db) return false;
  if (_hasRollupCustomLcCache.get(db) === true) return true;
  try {
    const cols = db.prepare('PRAGMA table_info(remote_usage_rollups)').all();
    const ok = cols.some((c) => c.name === 'lc_custom_json');
    // Only cache positive existence so a long-lived read-only connection picks up later migrations automatically
    if (ok) _hasRollupCustomLcCache.set(db, true);
    return ok;
  } catch {
    return false;
  }
}

export function hasSyncSchema(db) {
  if (!db) return false;
  if (_hasSyncSchemaCache.get(db) === true) return true;
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_usage_rollups'")
      .get();
    const ok = Boolean(row);
    if (ok) _hasSyncSchemaCache.set(db, true);
    return ok;
  } catch {
    return false;
  }
}

export function computeDeterministicAnchorUid(row, originMachineId = '') {
  const raw = [
    'anchor:v1',
    originMachineId || '',
    row.account_id || DEFAULT_ACCOUNT_ID,
    row.pool || '',
    row.window_type || '',
    Number(row.captured_at || 0),
    Number(row.remaining_pct || 0).toFixed(4),
    row.reset_at ?? '',
    row.anchor_source || '',
  ].join('|');
  return 'anc_' + createHash('sha256').update(raw, 'utf-8').digest('hex').slice(0, 20);
}

export function computeDeterministicResetUid(row, originMachineId = '') {
  const raw = [
    'reset:v1',
    originMachineId || '',
    Number(row.reset_at || 0),
    row.pools || '',
    row.windows || '',
  ].join('|');
  return 'rst_' + createHash('sha256').update(raw, 'utf-8').digest('hex').slice(0, 20);
}

/**
 * Idempotently ensure all sync columns and isolated sync tables exist.
 * Safe to invoke on every `openTelemetryCacheDb()` and read-only ephemeral memory DBs.
 */
export function ensureSyncSchema(db, { localMachineId = '', readOnly = false } = {}) {
  if (!db || readOnly) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_peers (
      machine_id TEXT PRIMARY KEY,
      dataset_id TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT '',
      arch TEXT NOT NULL DEFAULT '',
      app_version TEXT NOT NULL DEFAULT '',
      active_accounts_json TEXT NOT NULL DEFAULT '{}',
      last_seq INTEGER NOT NULL DEFAULT 0,
      last_manifest_sha256 TEXT NOT NULL DEFAULT '',
      last_generated_at INTEGER NOT NULL DEFAULT 0,
      last_heartbeat_at INTEGER NOT NULL DEFAULT 0,
      last_contact_at INTEGER NOT NULL DEFAULT 0,
      last_coverage_at INTEGER NOT NULL DEFAULT 0,
      rollup_hashes_json TEXT NOT NULL DEFAULT '{}',
      ignored INTEGER NOT NULL DEFAULT 0,
      fork_detected INTEGER NOT NULL DEFAULT 0,
      fork_info_json TEXT NOT NULL DEFAULT '',
      quarantined_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      sync_group_id TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS remote_usage_rollups (
      machine_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      bucket_ms INTEGER NOT NULL,
      bucket_size_ms INTEGER NOT NULL,
      source TEXT NOT NULL,
      canonical_model_id TEXT NOT NULL,
      pool TEXT NOT NULL,
      long_ctx INTEGER NOT NULL DEFAULT 0,
      turns_count INTEGER NOT NULL,
      uncached_in INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_create INTEGER NOT NULL,
      thinking_out INTEGER NOT NULL,
      visible_out INTEGER NOT NULL,
      total_out INTEGER NOT NULL,
      first_turn_ms INTEGER NOT NULL,
      last_turn_ms INTEGER NOT NULL,
      lc_custom_json TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx)
    );
    CREATE INDEX IF NOT EXISTS idx_remote_rollups_acc_time
      ON remote_usage_rollups(account_id, bucket_ms, last_turn_ms);
    CREATE INDEX IF NOT EXISTS idx_remote_rollups_machine_size
      ON remote_usage_rollups(machine_id, bucket_size_ms, bucket_ms);

    CREATE TABLE IF NOT EXISTS sync_tombstones (
      kind TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      merged_into TEXT NOT NULL DEFAULT '',
      deleted_at INTEGER NOT NULL,
      origin_machine_id TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (kind, entity_id)
    );

    CREATE TABLE IF NOT EXISTS sync_account_aliases (
      source_machine_id TEXT NOT NULL,
      remote_account_id TEXT NOT NULL,
      local_account_id TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (source_machine_id, remote_account_id)
    );
  `);

  // Safe additive column migration on sync_peers
  const peerCols = db.prepare('PRAGMA table_info(sync_peers)').all();
  if (peerCols.length > 0 && !peerCols.some((c) => c.name === 'sync_group_id')) {
    db.exec("ALTER TABLE sync_peers ADD COLUMN sync_group_id TEXT NOT NULL DEFAULT ''");
  }

  if (peerCols.length > 0 && !peerCols.some((c) => c.name === 'last_heartbeat_at')) {
    db.exec('ALTER TABLE sync_peers ADD COLUMN last_heartbeat_at INTEGER NOT NULL DEFAULT 0');
  }

  // Safe additive column migration on remote_usage_rollups
  const rollupCols = db.prepare('PRAGMA table_info(remote_usage_rollups)').all();
  if (rollupCols.length > 0 && !rollupCols.some((c) => c.name === 'lc_custom_json')) {
    db.exec("ALTER TABLE remote_usage_rollups ADD COLUMN lc_custom_json TEXT NOT NULL DEFAULT ''");
    _hasRollupCustomLcCache.set(db, true);
  }

  // Safe additive column migrations on accounts
  const accCols = db.prepare('PRAGMA table_info(accounts)').all();
  if (accCols.length > 0) {
    if (!accCols.some((c) => c.name === 'updated_at')) {
      db.exec('ALTER TABLE accounts ADD COLUMN updated_at INTEGER');
    }
    if (!accCols.some((c) => c.name === 'field_versions_json')) {
      db.exec("ALTER TABLE accounts ADD COLUMN field_versions_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!accCols.some((c) => c.name === 'origin_machine_id')) {
      db.exec("ALTER TABLE accounts ADD COLUMN origin_machine_id TEXT NOT NULL DEFAULT ''");
    }
  }

  // Safe additive column migrations on quota_anchors
  const qaCols = db.prepare('PRAGMA table_info(quota_anchors)').all();
  if (qaCols.length > 0) {
    if (!qaCols.some((c) => c.name === 'origin_machine_id')) {
      db.exec("ALTER TABLE quota_anchors ADD COLUMN origin_machine_id TEXT NOT NULL DEFAULT ''");
    }
    if (!qaCols.some((c) => c.name === 'anchor_uid')) {
      db.exec("ALTER TABLE quota_anchors ADD COLUMN anchor_uid TEXT NOT NULL DEFAULT ''");
    }
    if (!qaCols.some((c) => c.name === 'probe_started_at')) {
      db.exec('ALTER TABLE quota_anchors ADD COLUMN probe_started_at INTEGER');
    }
    if (!qaCols.some((c) => c.name === 'probe_finished_at')) {
      db.exec('ALTER TABLE quota_anchors ADD COLUMN probe_finished_at INTEGER');
    }
    if (!qaCols.some((c) => c.name === 'pool_scope')) {
      db.exec("ALTER TABLE quota_anchors ADD COLUMN pool_scope TEXT NOT NULL DEFAULT 'shared'");
    }
    // Backfill empty anchor_uid deterministically & disambiguate duplicate legacy rows BEFORE creating unique index
    const missingAnchors = db
      .prepare(
        "SELECT id, account_id, pool, window_type, remaining_pct, captured_at, reset_at, anchor_source, origin_machine_id FROM quota_anchors WHERE anchor_uid = '' OR anchor_uid IS NULL ORDER BY id ASC"
      )
      .all();
    if (missingAnchors.length > 0) {
      const seenUids = new Set(
        db
          .prepare("SELECT anchor_uid FROM quota_anchors WHERE anchor_uid != '' AND anchor_uid IS NOT NULL")
          .all()
          .map((r) => r.anchor_uid)
      );
      const upd = db.prepare(
        "UPDATE quota_anchors SET anchor_uid = ?, origin_machine_id = CASE WHEN origin_machine_id = '' THEN ? ELSE origin_machine_id END WHERE id = ?"
      );
      for (const row of missingAnchors) {
        const origin = row.origin_machine_id || localMachineId || '';
        let uid = computeDeterministicAnchorUid(row, origin);
        if (seenUids.has(uid)) uid = `${uid}_${row.id}`;
        seenUids.add(uid);
        upd.run(uid, origin, row.id);
      }
    }
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_quota_anchors_uid ON quota_anchors(anchor_uid) WHERE anchor_uid != ''"
    );
  }

  // Safe additive column migrations on quota_global_resets
  const qrCols = db.prepare('PRAGMA table_info(quota_global_resets)').all();
  if (qrCols.length > 0) {
    if (!qrCols.some((c) => c.name === 'origin_machine_id')) {
      db.exec("ALTER TABLE quota_global_resets ADD COLUMN origin_machine_id TEXT NOT NULL DEFAULT ''");
    }
    if (!qrCols.some((c) => c.name === 'reset_uid')) {
      db.exec("ALTER TABLE quota_global_resets ADD COLUMN reset_uid TEXT NOT NULL DEFAULT ''");
    }
    const missingResets = db
      .prepare(
        "SELECT id, reset_at, pools, windows, origin_machine_id FROM quota_global_resets WHERE reset_uid = '' OR reset_uid IS NULL ORDER BY id ASC"
      )
      .all();
    if (missingResets.length > 0) {
      const seenUids = new Set(
        db
          .prepare("SELECT reset_uid FROM quota_global_resets WHERE reset_uid != '' AND reset_uid IS NOT NULL")
          .all()
          .map((r) => r.reset_uid)
      );
      const upd = db.prepare(
        "UPDATE quota_global_resets SET reset_uid = ?, origin_machine_id = CASE WHEN origin_machine_id = '' THEN ? ELSE origin_machine_id END WHERE id = ?"
      );
      for (const row of missingResets) {
        const origin = row.origin_machine_id || localMachineId || '';
        let uid = computeDeterministicResetUid(row, origin);
        if (seenUids.has(uid)) uid = `${uid}_${row.id}`;
        seenUids.add(uid);
        upd.run(uid, origin, row.id);
      }
    }
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_quota_global_resets_uid ON quota_global_resets(reset_uid) WHERE reset_uid != ''"
    );
  }

  // Note: legacy v1.16 `tier_changed_at` reconciliation is handled authoritatively during sync
  // (when the originating author machine emits explicit `tier.changedAt`) rather than heuristically
  // guessing at startup, so genuine legacy cross-device `free -> pro` cutoffs are never wiped.

  // One-time self-heal for stale email-based sync_account_aliases where `remote_account_id` already
  // exists as its own local account ID. Strictly limited to `reason = 'email'` AND non-'default'
  // IDs (since 'default' is per-machine and legitimately aliases to different accounts across peers),
  // so explicit `merge_adopt` / `redirect` merge mappings and cross-machine 'default' aliases are
  // always preserved.
  const staleAliases = db
    .prepare(
      `SELECT a.source_machine_id, a.remote_account_id, a.local_account_id
       FROM sync_account_aliases a
       JOIN accounts acc ON acc.id = a.remote_account_id
       WHERE a.reason = 'email'
         AND a.remote_account_id != 'default'
         AND a.remote_account_id != a.local_account_id
         AND NOT EXISTS (
           SELECT 1 FROM sync_tombstones t
           WHERE t.kind = 'account_merge' AND t.entity_id = a.remote_account_id
         )`
    )
    .all();
  if (staleAliases.length > 0) {
    const delAlias = db.prepare(
      "DELETE FROM sync_account_aliases WHERE source_machine_id = ? AND remote_account_id = ? AND reason = 'email' AND remote_account_id != 'default'"
    );
    for (const sa of staleAliases) {
      delAlias.run(sa.source_machine_id, sa.remote_account_id);
    }
  }

  _hasSyncSchemaCache.set(db, true);
}

export function normalizeDeviceScope(raw, fallback = 'local_only') {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  if (s === 'local_only' || s === 'all_devices') return s;
  if (s.startsWith('peer:') && s.length > 5 && /^peer:[a-zA-Z0-9_-]{3,48}$/.test(s)) {
    return s;
  }
  return fallback;
}

export function parsePeerFromScope(deviceScope) {
  if (typeof deviceScope === 'string' && deviceScope.startsWith('peer:')) {
    return deviceScope.slice(5);
  }
  return null;
}

export function listSyncPeers(db, { nowMs = Date.now(), includeIgnored = true } = {}) {
  if (!db || !hasSyncSchema(db)) return [];
  const sql = includeIgnored
    ? 'SELECT * FROM sync_peers ORDER BY ignored ASC, last_contact_at DESC, machine_id ASC'
    : 'SELECT * FROM sync_peers WHERE ignored = 0 ORDER BY last_contact_at DESC, machine_id ASC';
  const rows = db.prepare(sql).all();
  return rows.map((r) => {
    let activeAccounts = {};
    try {
      activeAccounts = JSON.parse(r.active_accounts_json || '{}') || {};
    } catch {
      activeAccounts = {};
    }
    let forkInfo = null;
    if (r.fork_info_json) {
      try {
        forkInfo = JSON.parse(r.fork_info_json);
      } catch {
        forkInfo = { raw: r.fork_info_json };
      }
    }
    const lastContactAt = Number(r.last_contact_at || 0);
    const lastGeneratedAt = Number(r.last_generated_at || 0);
    // Contact is the receiver's polling time. Only authenticated publisher
    // timestamps advance freshness for a live checkpoint.
    const lastHeartbeatAt = Number(r.last_heartbeat_at || 0);
    const freshnessRef = Math.max(lastGeneratedAt, lastHeartbeatAt) || lastContactAt;
    const stalenessMs = freshnessRef > 0 ? Math.max(0, nowMs - freshnessRef) : null;
    const stale = !r.ignored && (stalenessMs == null || stalenessMs > PEER_STALE_THRESHOLD_MS);
    return {
      machineId: r.machine_id,
      datasetId: r.dataset_id || '',
      displayName: r.display_name || r.machine_id,
      platform: r.platform || '',
      arch: r.arch || '',
      appVersion: r.app_version || '',
      activeAccounts,
      lastSeq: Number(r.last_seq || 0),
      lastManifestSha256: r.last_manifest_sha256 || '',
      lastGeneratedAt: Number(r.last_generated_at || 0),
      lastContactAt,
      lastHeartbeatAt,
      lastCoverageAt: Number(r.last_coverage_at || 0),
      ignored: Boolean(r.ignored),
      forkDetected: Boolean(r.fork_detected),
      forkInfo,
      quarantinedCount: Number(r.quarantined_count || 0),
      lastError: r.last_error || '',
      stalenessMs,
      stale,
    };
  });
}

/**
 * Load query-time alias map: (source_machine_id + '|' + remote_account_id) -> local_account_id,
 * plus merged account redirect chains from sync_tombstones.
 */
export function loadSyncAliasResolver(db) {
  const aliasMap = new Map();
  const redirectMap = new Map();
  if (!db || !hasSyncSchema(db)) {
    return {
      resolveAccountId(_machineId, accountId) {
        return accountId;
      },
      matchingRemoteAccountIds(localAccountId) {
        return [localAccountId];
      },
    };
  }

  for (const row of getCachedStmt(
    db,
    'SELECT source_machine_id, remote_account_id, local_account_id FROM sync_account_aliases'
  ).all()) {
    aliasMap.set(`${row.source_machine_id}|${row.remote_account_id}`, row.local_account_id);
  }
  for (const row of getCachedStmt(
    db,
    "SELECT entity_id, merged_into FROM sync_tombstones WHERE kind = 'account_merge' AND merged_into != ''"
  ).all()) {
    redirectMap.set(row.entity_id, row.merged_into);
  }

  function followRedirects(id) {
    let cur = id;
    const seen = new Set();
    for (let depth = 0; depth < 8; depth++) {
      const next = redirectMap.get(cur);
      if (!next || seen.has(next)) break;
      seen.add(cur);
      cur = next;
    }
    return cur;
  }

  function resolveAccountId(machineId, remoteAccountId) {
    const direct = aliasMap.get(`${machineId}|${remoteAccountId}`) || remoteAccountId;
    return followRedirects(direct);
  }

  return { resolveAccountId, aliasMap, redirectMap };
}

/**
 * Query remote rollup rows for analytics (`all_devices` or `peer:<machineId>`).
 * Uses exact time overlap `[fromMs, toMs]` on `last_turn_ms >= fromMs AND first_turn_ms <= toMs`
 * for analytics range dashboards (while quota math uses strict `(startExcl, endIncl]` below).
 */
export function queryRemoteRollupsForAnalytics(
  db,
  {
    fromMs = 0,
    toMs = Number.MAX_SAFE_INTEGER,
    sources = ['desktop', 'cli'],
    accountId = 'all',
    deviceScope = 'local_only',
  } = {}
) {
  if (!db || !hasSyncSchema(db) || deviceScope === 'local_only') return [];
  const activeSources = [...new Set((sources || []).filter((s) => s === 'desktop' || s === 'cli'))];
  if (activeSources.length === 0) return [];

  const peerFilter = parsePeerFromScope(deviceScope);
  const accFilter = normalizeAccountIdFilter(accountId);
  const resolver = loadSyncAliasResolver(db);

  const srcPlaceholders = activeSources.map(() => '?').join(', ');
  const params = [fromMs, toMs, ...activeSources];
  let machineClause = '';
  if (peerFilter) {
    machineClause = 'AND r.machine_id = ? AND p.ignored = 0 AND p.fork_detected = 0';
    params.push(peerFilter);
  } else {
    machineClause = 'AND p.ignored = 0 AND p.fork_detected = 0';
  }

  const lcCustomSel = hasRollupCustomLcColumn(db) ? 'r.lc_custom_json' : "'' AS lc_custom_json";
  const sql = `
    SELECT r.machine_id, r.account_id, r.bucket_ms, r.bucket_size_ms, r.source,
           r.canonical_model_id, r.pool, r.long_ctx, ${lcCustomSel}, r.turns_count,
           r.uncached_in, r.cache_read, r.cache_create,
           r.thinking_out, r.visible_out, r.total_out,
           r.first_turn_ms, r.last_turn_ms
    FROM remote_usage_rollups r
    JOIN sync_peers p ON p.machine_id = r.machine_id
    WHERE r.last_turn_ms >= ? AND r.first_turn_ms <= ?
      AND r.source IN (${srcPlaceholders})
      ${machineClause}
  `;
  const rows = db.prepare(sql).all(...params);
  if (accFilter === 'all') return rows;
  return rows.filter((r) => resolver.resolveAccountId(r.machine_id, r.account_id) === accFilter);
}

/**
 * Exact contained vs boundary-straddling spend query over remote rollups for quota window `(startExcl, endIncl]`.
 *
 * Guarantees (Codex P0-3):
 * - Single endpoint convention `(startExcl, endIncl]` matching local turns queries.
 * - Strictly contained: `first_turn_ms > startExcl AND last_turn_ms <= endIncl` -> exactSpend.
 * - Boundary-straddling: bucket touches startExcl or endIncl -> excluded from exactSpend,
 *   tracked in `ambiguousSpendUsd` & `ambiguousRowCount` so calibration regression excludes it!
 * - Unpriced models are counted in `unpricedTurns` so calibration marks spend incomplete.
 */
export function queryRemoteQuotaSpend(
  db,
  pricingState,
  {
    pool = null,
    accountId = 'all',
    startExcl = 0,
    endIncl = Number.MAX_SAFE_INTEGER,
    sources = ['desktop', 'cli'],
    peerMachineId = null,
  } = {}
) {
  const empty = {
    exactSpendUsd: 0,
    minSpendUsd: 0,
    maxSpendUsd: 0,
    ambiguousSpendUsd: 0,
    ambiguousRowCount: 0,
    ambiguousBuckets: [],
    turns: 0,
    unpricedTurns: 0,
    contributingPeers: [],
  };
  if (!db || !hasSyncSchema(db) || endIncl <= startExcl) return empty;
  const activeSources = [...new Set((sources || []).filter((s) => s === 'desktop' || s === 'cli'))];
  if (activeSources.length === 0) return empty;

  const accFilter = normalizeAccountIdFilter(accountId);
  const resolver = loadSyncAliasResolver(db);
  const srcPh = activeSources.map(() => '?').join(', ');
  const params = [startExcl, endIncl, ...activeSources];
  let poolClause = '';
  if (pool) {
    poolClause = 'AND r.pool = ?';
    params.push(pool);
  }
  let peerClause = 'AND p.ignored = 0 AND p.fork_detected = 0';
  if (peerMachineId) {
    peerClause = 'AND r.machine_id = ?';
    params.push(peerMachineId);
  }

  const lcCustomSel = hasRollupCustomLcColumn(db) ? 'r.lc_custom_json' : "'' AS lc_custom_json";
  // Fetch all buckets that could possibly intersect (startExcl, endIncl]
  const rows = db
    .prepare(
      `SELECT r.machine_id, r.account_id, r.bucket_ms, r.bucket_size_ms, r.source,
              r.canonical_model_id, r.pool, r.long_ctx, ${lcCustomSel}, r.turns_count,
              r.uncached_in, r.cache_read, r.cache_create,
              r.thinking_out, r.visible_out, r.total_out,
              r.first_turn_ms, r.last_turn_ms
       FROM remote_usage_rollups r
       JOIN sync_peers p ON p.machine_id = r.machine_id
       WHERE r.last_turn_ms > ? AND r.first_turn_ms <= ?
         AND r.source IN (${srcPh})
         ${poolClause}
         ${peerClause}`
    )
    .all(...params);

  let exactSpendUsd = 0;
  let ambiguousSpendUsd = 0;
  let ambiguousRowCount = 0;
  const ambiguousBuckets = [];
  let turns = 0;
  let unpricedTurns = 0;
  let maxLastTurnMs = 0;
  const peersSet = new Set();

  for (const r of rows) {
    if (accFilter !== 'all' && resolver.resolveAccountId(r.machine_id, r.account_id) !== accFilter) {
      continue;
    }
    const evaluated = evaluateRemoteRollupRow(r, pricingState);
    const costUsd = Number(evaluated?.costUsd || 0);
    const rowTurns = Number(r.turns_count || 0);
    const unpriced = Boolean(evaluated?.unpriced);
    const rowLastMs = Number(r.last_turn_ms || 0);
    if (rowLastMs > maxLastTurnMs) maxLastTurnMs = rowLastMs;

    const strictlyContained = r.first_turn_ms > startExcl && r.last_turn_ms <= endIncl;
    peersSet.add(r.machine_id);
    if (strictlyContained) {
      exactSpendUsd += costUsd;
      turns += rowTurns;
      if (unpriced) unpricedTurns += rowTurns;
    } else {
      ambiguousSpendUsd += costUsd;
      ambiguousRowCount += 1;
      ambiguousBuckets.push({
        key: `${r.machine_id}|${r.account_id}|${r.bucket_ms}|${r.bucket_size_ms}|${r.source}|${r.canonical_model_id}|${r.pool}|${r.long_ctx}`,
        costUsd,
      });
      if (unpriced) unpricedTurns += rowTurns;
    }
  }

  return {
    exactSpendUsd,
    minSpendUsd: exactSpendUsd,
    maxSpendUsd: exactSpendUsd + ambiguousSpendUsd,
    ambiguousSpendUsd,
    ambiguousRowCount,
    ambiguousBuckets,
    turns,
    unpricedTurns,
    maxLastTurnMs,
    contributingPeers: [...peersSet],
  };
}

/**
 * Query strictly-contained remote rollup rows in `(startExcl, endIncl]` and project them
 * as turn-compatible synthetic records for quota segment calibration & post-anchor spend math.
 *
 * Preserves the exact `(startExcl, endIncl]` containment invariant and per-row `long_ctx` pricing
 * classification (`long_ctx_override`) so aggregated short-context buckets never falsely trigger
 * long-context pricing tiers.
 */
export function queryRemoteQuotaTurns(
  db,
  {
    pool = null,
    accountId = 'all',
    startExcl = 0,
    endIncl = Number.MAX_SAFE_INTEGER,
    sources = ['desktop', 'cli'],
    peerMachineId = null,
  } = {}
) {
  if (!db || !hasSyncSchema(db) || endIncl <= startExcl) return [];
  const activeSources = [...new Set((sources || []).filter((s) => s === 'desktop' || s === 'cli'))];
  if (activeSources.length === 0) return [];

  const accFilter = normalizeAccountIdFilter(accountId);
  const resolver = loadSyncAliasResolver(db);
  const srcPh = activeSources.map(() => '?').join(', ');
  const params = [startExcl, endIncl, ...activeSources];
  let poolClause = '';
  if (pool) {
    poolClause = 'AND r.pool = ?';
    params.push(pool);
  }
  let peerClause = 'AND p.ignored = 0 AND p.fork_detected = 0';
  if (peerMachineId) {
    peerClause = 'AND r.machine_id = ?';
    params.push(peerMachineId);
  }

  const lcCustomSel = hasRollupCustomLcColumn(db) ? 'r.lc_custom_json' : "'' AS lc_custom_json";
  const rows = db
    .prepare(
      `SELECT r.machine_id, r.account_id, r.bucket_ms, r.source,
              r.canonical_model_id, r.pool, r.long_ctx, ${lcCustomSel}, r.turns_count,
              r.uncached_in, r.cache_read, r.cache_create,
              r.thinking_out, r.visible_out, r.total_out,
              r.first_turn_ms, r.last_turn_ms
       FROM remote_usage_rollups r
       JOIN sync_peers p ON p.machine_id = r.machine_id
       WHERE r.first_turn_ms > ? AND r.last_turn_ms <= ?
         AND r.source IN (${srcPh})
         ${poolClause}
         ${peerClause}
       ORDER BY r.last_turn_ms ASC, r.first_turn_ms ASC`
    )
    .all(...params);

  const out = [];
  for (const r of rows) {
    if (accFilter !== 'all' && resolver.resolveAccountId(r.machine_id, r.account_id) !== accFilter) {
      continue;
    }
    const firstMs = Number(r.first_turn_ms || r.bucket_ms || 0);
    const lastMs = Number(r.last_turn_ms || r.bucket_ms || 0);
    out.push({
      canonical_model_id: r.canonical_model_id || 'unknown',
      raw_model_id: r.canonical_model_id || 'unknown',
      completed_at_ms: lastMs,
      created_at_ms: firstMs,
      uncached_in: Math.max(0, Number(r.uncached_in || 0)),
      cache_read: Math.max(0, Number(r.cache_read || 0)),
      cache_create: Math.max(0, Number(r.cache_create || 0)),
      thinking_out: Math.max(0, Number(r.thinking_out || 0)),
      visible_out: Math.max(0, Number(r.visible_out || 0)),
      total_out: Math.max(0, Number(r.total_out || 0)),
      long_ctx_override: Boolean(r.long_ctx),
      lc_custom_json: String(r.lc_custom_json || ''),
      _isRemoteRollup: true,
      _spanStartMs: firstMs,
      _spanEndMs: lastMs,
    });
  }
  return out;
}

/**
 * Find earliest remote turn timestamp in `(startExcl, endIncl]` for cycle rollover inference.
 */
export function findFirstRemoteTurnAfter(
  db,
  {
    pool = null,
    accountId = 'all',
    startExcl = 0,
    endIncl = Number.MAX_SAFE_INTEGER,
    sources = ['desktop', 'cli'],
  } = {}
) {
  if (!db || !hasSyncSchema(db) || endIncl <= startExcl) return null;
  const activeSources = [...new Set((sources || []).filter((s) => s === 'desktop' || s === 'cli'))];
  if (activeSources.length === 0) return null;

  const accFilter = normalizeAccountIdFilter(accountId);
  const resolver = loadSyncAliasResolver(db);
  const srcPh = activeSources.map(() => '?').join(', ');
  const params = [startExcl, endIncl, ...activeSources];
  let poolClause = '';
  if (pool) {
    poolClause = 'AND r.pool = ?';
    params.push(pool);
  }

  const rows = db
    .prepare(
      `SELECT r.machine_id, r.account_id, r.first_turn_ms
       FROM remote_usage_rollups r
       JOIN sync_peers p ON p.machine_id = r.machine_id
       WHERE r.first_turn_ms > ? AND r.first_turn_ms <= ?
         AND r.source IN (${srcPh})
         ${poolClause}
         AND p.ignored = 0 AND p.fork_detected = 0
       ORDER BY r.first_turn_ms ASC`
    )
    .all(...params);

  for (const r of rows) {
    if (accFilter !== 'all' && resolver.resolveAccountId(r.machine_id, r.account_id) !== accFilter) {
      continue;
    }
    const ts = Number(r.first_turn_ms || 0);
    if (Number.isFinite(ts) && ts > startExcl && ts <= endIncl) return ts;
  }
  return null;
}

/**
 * Build sync health metadata for quota & analytics payloads.
 */
export function buildSyncMeta(
  db,
  {
    localMachineId = '',
    localDatasetId = '',
    analyticsDeviceScope = 'local_only',
    quotaDeviceScope = 'local_only',
    remoteExcludedByWorkspace = false,
    nowMs = Date.now(),
  } = {}
) {
  const peers = listSyncPeers(db, { nowMs, includeIgnored: true });
  const activePeers = peers.filter((p) => !p.ignored);
  const ignoredPeers = peers.filter((p) => p.ignored);
  const stalePeers = activePeers.filter((p) => p.stale && !p.forkDetected);
  const forkedPeers = activePeers.filter((p) => p.forkDetected);

  // Detect duplicate datasets (e.g. user cloned DB directory to another machine)
  const datasetOwners = new Map();
  if (localDatasetId) datasetOwners.set(localDatasetId, [localMachineId || 'local']);
  for (const p of activePeers) {
    if (!p.datasetId) continue;
    const arr = datasetOwners.get(p.datasetId) || [];
    arr.push(p.machineId);
    datasetOwners.set(p.datasetId, arr);
  }
  const duplicateDatasets = [];
  for (const [datasetId, owners] of datasetOwners.entries()) {
    if (owners.length > 1) {
      duplicateDatasets.push({ datasetId, machineIds: owners });
    }
  }

  let maxPeerStalenessMs = 0;
  for (const p of activePeers) {
    if (p.stalenessMs != null && p.stalenessMs > maxPeerStalenessMs) {
      maxPeerStalenessMs = p.stalenessMs;
    }
  }

  return {
    localMachineId,
    analyticsDeviceScope,
    quotaDeviceScope,
    remoteExcludedByWorkspace,
    peerCount: peers.length,
    activePeerCount: activePeers.length,
    ignoredPeerCount: ignoredPeers.length,
    maxPeerStalenessMs,
    stalePeers: stalePeers.map((p) => ({
      machineId: p.machineId,
      displayName: p.displayName,
      lastGeneratedAt: p.lastGeneratedAt,
      lastHeartbeatAt: p.lastHeartbeatAt,
      lastContactAt: p.lastContactAt,
      stalenessMs: p.stalenessMs,
    })),
    forkedPeers: forkedPeers.map((p) => ({
      machineId: p.machineId,
      displayName: p.displayName,
      forkInfo: p.forkInfo,
    })),
    duplicateDatasets,
    peers: peers.map((p) => ({
      machineId: p.machineId,
      displayName: p.displayName,
      platform: p.platform,
      arch: p.arch,
      activeAccounts: p.activeAccounts,
      lastGeneratedAt: p.lastGeneratedAt,
      lastHeartbeatAt: p.lastHeartbeatAt,
      lastContactAt: p.lastContactAt,
      lastCoverageAt: p.lastCoverageAt,
      stalenessMs: p.stalenessMs,
      stale: p.stale,
      ignored: p.ignored,
      forkDetected: p.forkDetected,
      lastError: p.lastError,
    })),
  };
}
