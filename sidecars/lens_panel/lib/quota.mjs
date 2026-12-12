/**
 * Subscription quota alignment anchors & hierarchical single-cycle calibrator.
 * Completely independent of CLI; stores user-recorded anchors in telemetry_cache.db.
 *
 * Key design invariants:
 * - Only explicit user-provided reset_at values are persisted; cycle reset inheritance
 *   is computed dynamically at read time so editing/deleting anchors never leaves stale copies.
 * - Reset timestamps carry precision intervals [resetLo, resetHi] so coarse countdowns
 *   (e.g. "6d 23h") converge via interval intersection instead of falsely splitting cycles.
 * - Two-pass cycle segmentation clusters explicit resets first, then assigns anchors with
 *   conservative ambiguity-band handling (defaulting boundary anchors to the older cycle).
 */
import { randomBytes } from 'node:crypto';
import { calculateTurnCost, withPricingObservations } from './pricing.mjs';
import {
  buildSyncMeta,
  findFirstRemoteTurnAfter,
  hasSyncSchema,
  listSyncPeers,
  normalizeDeviceScope,
  queryRemoteQuotaSpend,
  queryRemoteQuotaTurns,
} from './sync_schema.mjs';
import { calibrateQuotaCycle, evaluateCalibrationWeightedSpend } from './quota_calibrator.mjs';
import { computeQuotaPacing, rankRecommendedAccounts } from './quota_pacing.mjs';
import {
  DEFAULT_ACCOUNT_ID,
  buildTurnAccountSql,
  hasAccountSchema,
  listAccountsState,
  normalizeAccountIdFilter,
  normalizeAccountTier,
  readHistoryPage,
} from './accounts.mjs';
import {
  DEFAULT_QUOTA_ESTIMATION_SETTINGS,
  HIERARCHY_CONSTANTS,
  computeHierarchicalPoolEstimate,
  effectiveTierChangedAt,
  loadQuotaEstimationSettings,
  sanitizeQuotaEstimationSettings,
} from './quota_hierarchy.mjs';
import {
  dbHasLegacyArgonPool,
  dbHasNullCompletedAtTurns as tqHasNullCompletedAtTurns,
  findFirstTurnTimestampAfter,
  loadAccountQueryContext,
  queryAggregatedSpend,
  queryRawTurnsInRange,
  withReadSnapshot,
} from './turn_query.mjs';

const tailEffectiveUsdBySummary = new WeakMap();

export const VALID_POOLS = ['gemini', '3p'];
export const VALID_WINDOWS = ['5h', '7d'];
export const WINDOW_DURATION_MS = {
  '5h': 5 * 3600 * 1000,
  '7d': 7 * 86400 * 1000,
};

const DAY_MS = 86400 * 1000;
const HOUR_MS = 3600 * 1000;
const REL_MIN_MS = 5 * 60 * 1000;
const MIN_MS = 60 * 1000;
const SEC_MS = 1000;
const DEFAULT_LEGACY_PRECISION_MS = HOUR_MS;
const DEFAULT_EXPLICIT_PRECISION_MS = MIN_MS;
const FUTURE_CAPTURE_TOL_MS = MIN_MS;
const FALLBACK_SPAN_TOL_MS = 5 * MIN_MS;

export function getWindowDurationMs(windowType) {
  const wt = normalizeWindowType(windowType);
  return wt ? WINDOW_DURATION_MS[wt] : 0;
}

export function normalizePool(pool) {
  const s = String(pool || '').trim().toLowerCase();
  if (s === 'third-party' || s === 'third_party' || s === '3p') return '3p';
  if (s === 'gemini') return 'gemini';
  return null;
}

export function normalizeWindowType(win) {
  const s = String(win || '').trim().toLowerCase();
  if (s === '5h' || s === '5hr') return '5h';
  if (s === '7d' || s === 'weekly') return '7d';
  return null;
}

export function normalizeResetPrecisionMs(rawPrecisionMs, source = 'explicit') {
  if (rawPrecisionMs !== null && rawPrecisionMs !== undefined && rawPrecisionMs !== '') {
    const n = Number(rawPrecisionMs);
    if (Number.isFinite(n) && n > 0) {
      if (n >= DAY_MS) return DAY_MS;
      if (n >= HOUR_MS) return HOUR_MS;
      if (n >= REL_MIN_MS) return REL_MIN_MS;
      if (n >= MIN_MS) return MIN_MS;
      return SEC_MS;
    }
  }
  return source === 'explicit' ? DEFAULT_EXPLICIT_PRECISION_MS : DEFAULT_LEGACY_PRECISION_MS;
}

/**
 * Convert a point resetAt + input granularity into an uncertainty envelope [lo, hi].
 * - Day-only countdowns (e.g. "5d"): [-12h, +24h] (covers floor & round)
 * - Hour-level countdowns (e.g. "6d 23h"): [-30m, +60m] (covers floor & round)
 * - Relative minute countdowns (e.g. "3h20m" with capture-time jitter): [-5m, +5m]
 * - Absolute minute timestamps (e.g. "11-28 10:30", "18:30"): [-90s, +90s]
 * - Exact second / ISO timestamps: [-5s, +5s]
 */
export function buildResetInterval(resetAt, precisionMs = DEFAULT_EXPLICIT_PRECISION_MS) {
  const ts = Math.round(Number(resetAt));
  const p = normalizeResetPrecisionMs(precisionMs, 'explicit');
  if (p >= DAY_MS) {
    return { lo: ts - 12 * HOUR_MS, hi: ts + 24 * HOUR_MS, precisionMs: DAY_MS };
  }
  if (p >= HOUR_MS) {
    return { lo: ts - 30 * MIN_MS, hi: ts + 60 * MIN_MS, precisionMs: HOUR_MS };
  }
  if (p >= REL_MIN_MS) {
    return { lo: ts - 5 * MIN_MS, hi: ts + 5 * MIN_MS, precisionMs: REL_MIN_MS };
  }
  if (p >= MIN_MS) {
    return { lo: ts - 90 * SEC_MS, hi: ts + 90 * SEC_MS, precisionMs: MIN_MS };
  }
  return { lo: ts - 5 * SEC_MS, hi: ts + 5 * SEC_MS, precisionMs: SEC_MS };
}

export function detectPrecisionStep(remainingPct, rawInput = null) {
  if (rawInput !== null && rawInput !== undefined && String(rawInput).trim() !== '') {
    const cleaned = String(rawInput).trim().replace(/%$/, '').trim();
    const dotIdx = cleaned.indexOf('.');
    if (dotIdx === -1) return 1.0;
    const decDigits = cleaned.slice(dotIdx + 1).replace(/[^0-9]/g, '').length;
    if (decDigits >= 2) return 0.01;
    if (decDigits === 1) return 0.1;
    return 1.0;
  }
  const rounded = Math.round(Number(remainingPct) * 100) / 100;
  if (Math.round(rounded * 100) % 10 !== 0) return 0.01;
  if (Math.round(rounded * 10) % 10 !== 0) return 0.1;
  return 1.0;
}

/**
 * Retained for compatibility with demo/external callers: resolves an inheritable resetAt in memory.
 * Note: addQuotaAnchor no longer persists inherited reset_at values into SQLite.
 */
export function resolveInheritedResetAt(prevAnchor, capturedAt, remainingPct, explicitResetAt = null) {
  if (explicitResetAt !== null && explicitResetAt !== undefined) {
    return explicitResetAt;
  }
  if (
    prevAnchor &&
    prevAnchor.reset_at != null &&
    prevAnchor.reset_at > capturedAt &&
    remainingPct <= prevAnchor.remaining_pct + 2.0
  ) {
    return prevAnchor.reset_at;
  }
  return null;
}

function getResetValidationToleranceMs(windowType) {
  return windowType === '5h' ? 30 * MIN_MS : 90 * MIN_MS;
}

export function validateResetAtForWindow(capturedAt, resetAt, windowType) {
  const windowMs = getWindowDurationMs(windowType);
  if (!windowMs) throw new Error('Invalid windowType (expected 5h or 7d)');
  const tol = getResetValidationToleranceMs(windowType);
  if (resetAt < capturedAt - tol) {
    throw new Error(`resetAt cannot be earlier than capturedAt for ${windowType} window`);
  }
  if (resetAt > capturedAt + windowMs + tol) {
    throw new Error(
      `resetAt exceeds ${windowType} window duration from capturedAt (check if 7d countdown was entered into 5h)`
    );
  }
}

const VALID_ANCHOR_SOURCES = new Set(['manual', 'auto_agy_cli', 'auto_statusline', 'external_snapshot']);

function normalizeAnchorSource(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_ANCHOR_SOURCES.has(s) ? s : 'manual';
}

export function addQuotaAnchor(cacheDb, payload, nowMs = Date.now()) {
  const pool = normalizePool(payload?.pool);
  if (!pool) throw new Error('Invalid pool (expected gemini or 3p)');

  const windowType = normalizeWindowType(payload?.windowType ?? payload?.window);
  if (!windowType) throw new Error('Invalid windowType (expected 5h or 7d)');

  const num = Number(payload?.remainingPct);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new Error('remainingPct must be a number in [0, 100]');
  }
  const remainingPct = Math.round(num * 100) / 100;
  const rawPrecision = Number(payload?.precisionStep);
  const precisionStep =
    Number.isFinite(rawPrecision) && rawPrecision >= 0.001 && rawPrecision <= 10
      ? Math.round(rawPrecision * 1000) / 1000
      : detectPrecisionStep(remainingPct, payload?.rawInput);

  const rawCapturedAt =
    payload?.capturedAt !== undefined && payload?.capturedAt !== null && payload?.capturedAt !== ''
      ? Number(payload.capturedAt)
      : nowMs;
  if (!Number.isFinite(rawCapturedAt) || rawCapturedAt <= 0) {
    throw new Error('Invalid capturedAt timestamp');
  }
  const capturedAt = Math.round(rawCapturedAt);
  if (capturedAt > nowMs + FUTURE_CAPTURE_TOL_MS) {
    throw new Error('capturedAt cannot be in the future');
  }

  // Persist ONLY explicit user-provided resetAt; inheritance is derived dynamically at read time.
  let resetAt = null;
  let resetSource = '';
  let resetPrecisionMs = null;
  if (payload?.resetAt !== undefined && payload?.resetAt !== null && payload?.resetAt !== '') {
    const r = Number(payload.resetAt);
    if (!Number.isFinite(r) || r <= 0) throw new Error('Invalid resetAt timestamp');
    resetAt = Math.round(r);
    validateResetAtForWindow(capturedAt, resetAt, windowType);
    resetSource = 'explicit';
    resetPrecisionMs = normalizeResetPrecisionMs(payload?.resetPrecisionMs, 'explicit');
  }

  const note = typeof payload?.note === 'string' ? payload.note.trim().slice(0, 240) : '';
  const anchorSource = normalizeAnchorSource(payload?.anchorSource);

  const qaCols = cacheDb.prepare('PRAGMA table_info(quota_anchors)').all();
  const hasAccCol = qaCols.some((c) => c.name === 'account_id');
  const hasSourceCol = qaCols.some((c) => c.name === 'anchor_source');
  const hasAnchorUidCol = qaCols.some((c) => c.name === 'anchor_uid');
  const hasOriginCol = qaCols.some((c) => c.name === 'origin_machine_id');
  const hasProbeStartCol = qaCols.some((c) => c.name === 'probe_started_at');
  const hasProbeEndCol = qaCols.some((c) => c.name === 'probe_finished_at');
  const hasPoolScopeCol = qaCols.some((c) => c.name === 'pool_scope');
  let accountId = DEFAULT_ACCOUNT_ID;

  const requireActiveAccount = Boolean(payload?.requireActiveAccount);
  const useAccTable = hasAccCol && hasAccountSchema(cacheDb);

  if (useAccTable) {
    const rawAcc = payload?.accountId != null ? String(payload.accountId).trim() : '';
    const totalCnt = Number(
      cacheDb.prepare('SELECT COUNT(*) as cnt FROM accounts').get()?.cnt || 0
    );
    if (!rawAcc) {
      if (totalCnt >= 2) {
        throw new Error('accountId is required when multiple accounts are configured');
      }
      accountId = DEFAULT_ACCOUNT_ID;
    } else {
      if (!requireActiveAccount) {
        const accRow = cacheDb.prepare('SELECT id FROM accounts WHERE id = ?').get(rawAcc);
        if (!accRow) throw new Error(`Account "${rawAcc}" not found`);
      }
      accountId = rawAcc;
    }
  } else if (hasAccCol && payload?.accountId) {
    accountId = String(payload.accountId).trim() || DEFAULT_ACCOUNT_ID;
  }

  const cols = [];
  const vals = [];
  if (hasAccCol) {
    cols.push('account_id');
    vals.push(accountId);
  }
  cols.push('pool', 'window_type', 'remaining_pct', 'precision_step', 'captured_at', 'reset_at', 'reset_source', 'reset_precision_ms');
  vals.push(pool, windowType, remainingPct, precisionStep, capturedAt, resetAt, resetSource, resetPrecisionMs);
  if (hasSourceCol) {
    cols.push('anchor_source');
    vals.push(anchorSource);
  }
  if (hasAnchorUidCol) {
    cols.push('anchor_uid');
    vals.push(
      typeof payload?.anchorUid === 'string' && payload.anchorUid.trim()
        ? payload.anchorUid.trim()
        : `anc_${randomBytes(10).toString('hex')}`
    );
  }
  if (hasOriginCol) {
    cols.push('origin_machine_id');
    vals.push(typeof payload?.originMachineId === 'string' ? payload.originMachineId.trim() : '');
  }
  if (hasProbeStartCol) {
    cols.push('probe_started_at');
    vals.push(payload?.probeStartedAt != null ? Math.round(Number(payload.probeStartedAt)) : null);
  }
  if (hasProbeEndCol) {
    cols.push('probe_finished_at');
    vals.push(payload?.probeFinishedAt != null ? Math.round(Number(payload.probeFinishedAt)) : null);
  }
  if (hasPoolScopeCol) {
    cols.push('pool_scope');
    vals.push(typeof payload?.poolScope === 'string' && payload.poolScope.trim() ? payload.poolScope.trim() : 'shared');
  }
  cols.push('note', 'created_at');
  vals.push(note, nowMs);

  const placeholders = cols.map(() => '?').join(', ');
  if (requireActiveAccount && useAccTable) {
    // Single-statement atomic guard: SQLite verifies the target account still exists and is
    // unarchived under the same write lock as the INSERT, preventing cross-connection TOCTOU races.
    const info = cacheDb
      .prepare(
        `INSERT INTO quota_anchors (${cols.join(', ')})
         SELECT ${placeholders}
         WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ? AND archived_at IS NULL)`
      )
      .run(...vals, accountId);
    if (Number(info?.changes || 0) === 0) {
      const accRow = cacheDb.prepare('SELECT id, archived_at FROM accounts WHERE id = ?').get(accountId);
      const err = new Error(
        accRow ? `Account "${accountId}" is archived` : `Account "${accountId}" not found`
      );
      err.code = accRow ? 'ACCOUNT_ARCHIVED' : 'ACCOUNT_MISSING';
      throw err;
    }
    return Number(info.lastInsertRowid);
  }

  const info = cacheDb
    .prepare(`INSERT INTO quota_anchors (${cols.join(', ')}) VALUES (${placeholders})`)
    .run(...vals);

  return Number(info.lastInsertRowid);
}

export function updateQuotaAnchor(cacheDb, payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid update payload');
  }
  const numId = Number(payload.id);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('Invalid anchor id');
  }
  const existing = cacheDb.prepare('SELECT * FROM quota_anchors WHERE id = ?').get(numId);
  if (!existing) {
    throw new Error(`Anchor #${numId} not found`);
  }

  let nextResetAt = existing.reset_at ?? null;
  let nextResetSource = existing.reset_source || '';
  let nextResetPrecisionMs = existing.reset_precision_ms ?? null;

  if (Object.prototype.hasOwnProperty.call(payload, 'resetAt')) {
    if (payload.resetAt === null || payload.resetAt === '' || payload.resetAt === undefined) {
      nextResetAt = null;
      nextResetSource = '';
      nextResetPrecisionMs = null;
    } else {
      const r = Number(payload.resetAt);
      if (!Number.isFinite(r) || r <= 0) throw new Error('Invalid resetAt timestamp');
      nextResetAt = Math.round(r);
      validateResetAtForWindow(Number(existing.captured_at), nextResetAt, existing.window_type);
      nextResetSource = 'explicit';
      nextResetPrecisionMs = normalizeResetPrecisionMs(payload?.resetPrecisionMs, 'explicit');
    }
  } else if (
    Object.prototype.hasOwnProperty.call(payload, 'resetPrecisionMs') &&
    nextResetAt != null
  ) {
    nextResetPrecisionMs = normalizeResetPrecisionMs(
      payload.resetPrecisionMs,
      nextResetSource || 'explicit'
    );
  }

  const nextNote =
    Object.prototype.hasOwnProperty.call(payload, 'note') && typeof payload.note === 'string'
      ? payload.note.trim().slice(0, 240)
      : existing.note || '';

  const qaCols = cacheDb.prepare('PRAGMA table_info(quota_anchors)').all();
  const hasAccCol = qaCols.some((c) => c.name === 'account_id');
  let nextAccountId = existing.account_id || DEFAULT_ACCOUNT_ID;
  if (hasAccCol && Object.prototype.hasOwnProperty.call(payload, 'accountId')) {
    const rawAcc = String(payload.accountId || '').trim();
    if (!rawAcc) throw new Error('accountId cannot be empty');
    if (hasAccountSchema(cacheDb)) {
      const accRow = cacheDb.prepare('SELECT id FROM accounts WHERE id = ?').get(rawAcc);
      if (!accRow) throw new Error(`Account "${rawAcc}" not found`);
    }
    nextAccountId = rawAcc;
  }

  const hasUidCol = qaCols.some((c) => c.name === 'anchor_uid');
  const shouldRotateUid = hasUidCol && Boolean(existing.anchor_uid) && hasSyncSchema(cacheDb);
  const nextAnchorUid = shouldRotateUid ? `anc_${randomBytes(10).toString('hex')}` : existing.anchor_uid || '';

  const runUpdate = () => {
    if (shouldRotateUid) {
      // Tombstone previous anchor_uid & rotate to fresh UID so edits converge across synced peers (Codex P1)
      cacheDb
        .prepare(
          `INSERT OR REPLACE INTO sync_tombstones (kind, entity_id, merged_into, deleted_at, origin_machine_id)
           VALUES ('quota_anchor', ?, '', ?, ?)`
        )
        .run(existing.anchor_uid, Date.now(), existing.origin_machine_id || '');
    }
    const info = hasAccCol
      ? hasUidCol
        ? cacheDb
            .prepare(
              `UPDATE quota_anchors
               SET account_id = ?, reset_at = ?, reset_source = ?, reset_precision_ms = ?, note = ?, anchor_uid = ?
               WHERE id = ?`
            )
            .run(nextAccountId, nextResetAt, nextResetSource, nextResetPrecisionMs, nextNote, nextAnchorUid, numId)
        : cacheDb
            .prepare(
              `UPDATE quota_anchors
               SET account_id = ?, reset_at = ?, reset_source = ?, reset_precision_ms = ?, note = ?
               WHERE id = ?`
            )
            .run(nextAccountId, nextResetAt, nextResetSource, nextResetPrecisionMs, nextNote, numId)
      : cacheDb
          .prepare(
            `UPDATE quota_anchors
             SET reset_at = ?, reset_source = ?, reset_precision_ms = ?, note = ?
             WHERE id = ?`
          )
          .run(nextResetAt, nextResetSource, nextResetPrecisionMs, nextNote, numId);
    return info.changes > 0;
  };

  if (cacheDb.isTransaction) return runUpdate();
  cacheDb.exec('BEGIN IMMEDIATE');
  try {
    const ok = runUpdate();
    cacheDb.exec('COMMIT');
    return ok;
  } catch (err) {
    try { cacheDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function deleteQuotaAnchor(cacheDb, id, { originMachineId = '' } = {}) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('Invalid anchor id');
  }
  const runDel = () => {
    if (hasSyncSchema(cacheDb)) {
      const qaCols = cacheDb.prepare('PRAGMA table_info(quota_anchors)').all();
      if (qaCols.some((c) => c.name === 'anchor_uid')) {
        const existing = cacheDb
          .prepare('SELECT anchor_uid, origin_machine_id FROM quota_anchors WHERE id = ?')
          .get(numId);
        if (existing?.anchor_uid) {
          cacheDb
            .prepare(
              `INSERT OR REPLACE INTO sync_tombstones (kind, entity_id, merged_into, deleted_at, origin_machine_id)
               VALUES ('quota_anchor', ?, '', ?, ?)`
            )
            .run(existing.anchor_uid, Date.now(), originMachineId || existing.origin_machine_id || '');
        }
      }
    }
    const info = cacheDb.prepare('DELETE FROM quota_anchors WHERE id = ?').run(numId);
    return info.changes > 0;
  };
  if (cacheDb.isTransaction) return runDel();
  cacheDb.exec('BEGIN IMMEDIATE');
  try {
    const ok = runDel();
    cacheDb.exec('COMMIT');
    return ok;
  } catch (err) {
    try { cacheDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function ensureGlobalResetsSchema(cacheDb) {
  if (!cacheDb) return;
  cacheDb.exec(`
    CREATE TABLE IF NOT EXISTS quota_global_resets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reset_at INTEGER NOT NULL,
      pools TEXT NOT NULL DEFAULT 'gemini',
      windows TEXT NOT NULL DEFAULT '7d,5h',
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quota_global_resets_time
      ON quota_global_resets(reset_at ASC, id ASC);
  `);
}

function normalizeGlobalResetPools(raw, { strict = false } = {}) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,]+/).filter(Boolean)
      : [];
  const out = [];
  for (const item of arr) {
    const s = String(item || '').trim().toLowerCase();
    if (s === 'all' || s === 'both') {
      for (const p of VALID_POOLS) {
        if (!out.includes(p)) out.push(p);
      }
      continue;
    }
    const p = normalizePool(s);
    if (p && !out.includes(p)) out.push(p);
    else if (strict && s) throw new Error(`Invalid pool "${item}" (expected gemini, 3p, or all)`);
  }
  if (strict && arr.length > 0 && out.length === 0) {
    throw new Error('At least one valid pool is required');
  }
  return out.length > 0 ? out : ['gemini'];
}

function normalizeGlobalResetWindows(raw, { strict = false } = {}) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,]+/).filter(Boolean)
      : [];
  const out = [];
  for (const item of arr) {
    const w = normalizeWindowType(item);
    if (w && !out.includes(w)) out.push(w);
    else if (strict && String(item || '').trim()) {
      throw new Error(`Invalid window "${item}" (expected 5h or 7d)`);
    }
  }
  if (strict && arr.length > 0 && out.length === 0) {
    throw new Error('At least one valid window is required');
  }
  return out.length > 0 ? out : ['7d', '5h'];
}

function formatGlobalResetRow(row) {
  return {
    id: Number(row.id),
    resetAt: Math.round(Number(row.reset_at)),
    pools: normalizeGlobalResetPools(row.pools),
    windows: normalizeGlobalResetWindows(row.windows),
    note: row.note || '',
    createdAt: Math.round(Number(row.created_at || 0)),
  };
}

export function listQuotaGlobalResets(cacheDb) {
  if (!cacheDb) return [];
  try {
    const exists = cacheDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quota_global_resets'")
      .get();
    if (!exists) return [];
    const rows = cacheDb
      .prepare('SELECT * FROM quota_global_resets ORDER BY reset_at DESC, id DESC')
      .all();
    return rows.map(formatGlobalResetRow);
  } catch {
    return [];
  }
}

export function listGlobalResetsPage(db, { cursor, limit = 50 } = {}) {
  return readHistoryPage(db, {
    table: 'quota_global_resets', timeColumn: 'reset_at', format: formatGlobalResetRow, cursor, limit,
  });
}

export function addQuotaGlobalReset(cacheDb, payload = {}, nowMs = Date.now()) {
  if (!cacheDb) throw new Error('Database is required');
  ensureGlobalResetsSchema(cacheDb);

  const rawResetAt =
    payload?.resetAt !== undefined && payload?.resetAt !== null && payload?.resetAt !== ''
      ? Number(payload.resetAt)
      : nowMs;
  if (!Number.isFinite(rawResetAt) || rawResetAt <= 0) {
    throw new Error('Invalid resetAt timestamp');
  }
  const resetAt = Math.round(rawResetAt);
  if (resetAt > nowMs + FUTURE_CAPTURE_TOL_MS) {
    throw new Error('resetAt cannot be in the future');
  }

  const pools = normalizeGlobalResetPools(payload?.pools ?? payload?.pool ?? 'gemini', { strict: true });
  const windows = normalizeGlobalResetWindows(payload?.windows ?? '7d,5h', { strict: true });
  const note = typeof payload?.note === 'string' ? payload.note.trim().slice(0, 240) : '';
  const createdAt = Math.round(nowMs);

  const qrCols = cacheDb.prepare('PRAGMA table_info(quota_global_resets)').all();
  const hasUid = qrCols.some((c) => c.name === 'reset_uid');
  const hasOrigin = qrCols.some((c) => c.name === 'origin_machine_id');
  const resetUid =
    typeof payload?.resetUid === 'string' && payload.resetUid.trim()
      ? payload.resetUid.trim()
      : `rst_${randomBytes(10).toString('hex')}`;
  const originMachineId = typeof payload?.originMachineId === 'string' ? payload.originMachineId.trim() : '';

  const info =
    hasUid && hasOrigin
      ? cacheDb
          .prepare(
            `INSERT INTO quota_global_resets (reset_at, pools, windows, note, created_at, origin_machine_id, reset_uid)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(resetAt, pools.join(','), windows.join(','), note, createdAt, originMachineId, resetUid)
      : cacheDb
          .prepare(
            `INSERT INTO quota_global_resets (reset_at, pools, windows, note, created_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(resetAt, pools.join(','), windows.join(','), note, createdAt);

  return {
    id: Number(info.lastInsertRowid),
    resetAt,
    pools,
    windows,
    note,
    createdAt,
    resetUid,
    originMachineId,
  };
}

export function deleteQuotaGlobalReset(cacheDb, id, { originMachineId = '' } = {}) {
  if (!cacheDb) throw new Error('Database is required');
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('Invalid global reset id');
  }
  ensureGlobalResetsSchema(cacheDb);
  const runDel = () => {
    if (hasSyncSchema(cacheDb)) {
      const qrCols = cacheDb.prepare('PRAGMA table_info(quota_global_resets)').all();
      if (qrCols.some((c) => c.name === 'reset_uid')) {
        const existing = cacheDb
          .prepare('SELECT reset_uid, origin_machine_id FROM quota_global_resets WHERE id = ?')
          .get(numId);
        if (existing?.reset_uid) {
          cacheDb
            .prepare(
              `INSERT OR REPLACE INTO sync_tombstones (kind, entity_id, merged_into, deleted_at, origin_machine_id)
               VALUES ('quota_reset', ?, '', ?, ?)`
            )
            .run(existing.reset_uid, Date.now(), originMachineId || existing.origin_machine_id || '');
        }
      }
    }
    const info = cacheDb.prepare('DELETE FROM quota_global_resets WHERE id = ?').run(numId);
    return info.changes > 0;
  };
  if (cacheDb.isTransaction) return runDel();
  cacheDb.exec('BEGIN IMMEDIATE');
  try {
    const ok = runDel();
    cacheDb.exec('COMMIT');
    return ok;
  } catch (err) {
    try { cacheDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function getReboundThreshold(a0, a1) {
  const s0 = Number(a0?.precision_step ?? a0?.precisionStep ?? 1) || 1;
  const s1 = Number(a1?.precision_step ?? a1?.precisionStep ?? 1) || 1;
  return Math.max(2.0, 2 * Math.max(s0, s1));
}

function extractAuthoritativeReset(row) {
  if (row?.reset_at == null) return null;
  const rawSource = String(row.reset_source || '').trim().toLowerCase();
  if (rawSource === 'inherited') return null;
  const ts = Number(row.reset_at);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const source = rawSource === 'explicit' ? 'explicit' : 'legacy';
  const rawPrec = row.reset_precision_ms ?? row.resetPrecisionMs ?? null;
  const precisionMs =
    rawPrec != null && Number(rawPrec) > 0
      ? normalizeResetPrecisionMs(rawPrec, source)
      : source === 'explicit'
        ? DEFAULT_EXPLICIT_PRECISION_MS
        : DEFAULT_LEGACY_PRECISION_MS;
  const interval = buildResetInterval(ts, precisionMs);
  return {
    resetAt: Math.round(ts),
    source,
    isManual: normalizeAnchorSource(row.anchor_source ?? row.anchorSource) === 'manual',
    precisionMs: interval.precisionMs,
    lo: interval.lo,
    hi: interval.hi,
    createdAt: Number(row.created_at ?? row.createdAt ?? row.captured_at ?? 0),
    id: Number(row.id ?? 0),
    capturedAt: Number(row.captured_at ?? 0),
    row,
  };
}

function isNewerOrHigherPriorityReset(candidate, current) {
  if (candidate.source === 'explicit' && current.source !== 'explicit') return true;
  if (candidate.source !== 'explicit' && current.source === 'explicit') return false;
  if (candidate.precisionMs !== current.precisionMs) {
    return candidate.precisionMs < current.precisionMs;
  }
  if (candidate.isManual !== current.isManual) {
    return Boolean(candidate.isManual);
  }
  if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt;
  return candidate.id >= current.id;
}

function splitGapRun(run, windowMs) {
  if (!run || run.length === 0) return [];
  const groups = [[run[0]]];
  for (let i = 1; i < run.length; i++) {
    const prev = run[i - 1];
    const cur = run[i];
    const active = groups[groups.length - 1];
    const spanExceeded =
      windowMs > 0 && cur.captured_at - active[0].captured_at > windowMs + FALLBACK_SPAN_TOL_MS;
    const pctJumpedUp = cur.remaining_pct > prev.remaining_pct + getReboundThreshold(prev, cur);
    if (spanExceeded || pctJumpedUp) {
      groups.push([cur]);
    } else {
      active.push(cur);
    }
  }
  return groups;
}

function splitInternalRebounds(anchors, explicitRowSet) {
  if (!anchors || anchors.length <= 1) return [anchors];
  const groups = [[anchors[0]]];
  for (let i = 1; i < anchors.length; i++) {
    const prev = anchors[i - 1];
    const cur = anchors[i];
    const pctJumpedUp = cur.remaining_pct > prev.remaining_pct + getReboundThreshold(prev, cur);
    // Only split inside an explicit-reset cycle when a later non-explicit anchor clearly rebounded
    // (e.g. an early reset occurred and user forgot to enter the new reset time).
    if (pctJumpedUp && !explicitRowSet.has(cur)) {
      groups.push([cur]);
    } else {
      groups[groups.length - 1].push(cur);
    }
  }
  return groups;
}

function hasReboundBeforeEntry(sorted, fromCapturedAt, entryRow) {
  if (!Array.isArray(sorted) || !entryRow) return false;
  const targetIdx = sorted.indexOf(entryRow);
  const endIdx = targetIdx >= 0 ? targetIdx : sorted.length;
  let minRow = null;
  for (let i = 0; i <= endIdx && i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.captured_at < fromCapturedAt) continue;
    if (minRow && cur.remaining_pct > minRow.remaining_pct + getReboundThreshold(minRow, cur)) {
      return true;
    }
    if (!minRow || cur.remaining_pct < minRow.remaining_pct) {
      minRow = cur;
    }
  }
  return false;
}

/**
 * Two-pass cycle segmentation for ordered anchors of a single (pool, window_type).
 * Pass 1: Cluster explicit/legacy reset_at readings into cycle windows using interval overlap
 *         and 3-tier classification (shift > W/2 or early-reset forward shift with rebound /
 *         pre-new-start history -> new cycle; overlap -> intersect;
 *         disjoint within W/2 inside the same cycle -> correction conflict resolved by explicit & latest created_at).
 * Pass 2: Assign all anchors by captured_at into cycle windows. Early-superseded slots are
 *         clamped to the next slot's start so subsequent new-cycle anchors are never captured
 *         by an overlapped older slot. Anchors in the boundary ambiguity band [startLo, startHi)
 *         default to the older cycle unless they clearly show post-reset rebound or near-100%
 *         remaining. Unassigned gaps fall back to max-span and adaptive-rebound segmentation.
 */
export function buildCycleDescriptors(orderedAnchors, windowType = null) {
  if (!orderedAnchors || orderedAnchors.length === 0) return [];
  const sorted = [...orderedAnchors].sort(
    (a, b) => (a.captured_at - b.captured_at) || ((a.id || 0) - (b.id || 0))
  );
  const inferredWt =
    windowType || sorted[0]?.window_type || sorted[0]?.windowType || null;
  const windowMs = getWindowDurationMs(inferredWt);

  // Pass 1: Cluster explicit/legacy resets.
  const resetEntries = [];
  for (const row of sorted) {
    const info = extractAuthoritativeReset(row);
    if (info) resetEntries.push(info);
  }

  const clusters = [];
  for (const entry of resetEntries) {
    let matched = null;
    for (let i = clusters.length - 1; i >= 0; i--) {
      const cl = clusters[i];
      const delta = entry.resetAt - cl.resetAt;
      const absDelta = Math.abs(delta);
      const intervalsOverlap = Math.max(cl.resetLo, entry.lo) <= Math.min(cl.resetHi, entry.hi);

      // Clearly a later cycle if reset shifted forward > W/2 or capture crossed resetHi.
      if (windowMs > 0 && (delta > windowMs / 2 || entry.capturedAt > cl.resetHi)) {
        break;
      }
      // Early reset / cycle shift within W/2: reset moved strictly forward beyond precision
      // uncertainty, and either quota clearly rebounded since cl or all resets in cl were
      // captured strictly before the new cycle even began.
      if (entry.lo > cl.resetHi) {
        const lastMemberCap = cl.entries[cl.entries.length - 1]?.capturedAt ?? cl.winner.capturedAt;
        const newStartLo = windowMs > 0 ? entry.lo - windowMs : null;
        if (
          hasReboundBeforeEntry(sorted, lastMemberCap, entry.row) ||
          (newStartLo != null && lastMemberCap < newStartLo)
        ) {
          break;
        }
      }
      if (intervalsOverlap || (windowMs > 0 && absDelta <= windowMs / 2)) {
        matched = cl;
        break;
      }
      if (windowMs === 0 && absDelta <= FALLBACK_SPAN_TOL_MS) {
        matched = cl;
        break;
      }
    }

    if (!matched) {
      clusters.push({
        resetAt: entry.resetAt,
        resetLo: entry.lo,
        resetHi: entry.hi,
        source: entry.source,
        precisionMs: entry.precisionMs,
        winner: entry,
        resetConflict: false,
        members: new Set([entry.row]),
        entries: [entry],
      });
      continue;
    }

    matched.members.add(entry.row);
    matched.entries.push(entry);

    const overlapLo = Math.max(matched.resetLo, entry.lo);
    const overlapHi = Math.min(matched.resetHi, entry.hi);

    if (overlapLo <= overlapHi) {
      // Same cycle: intersect intervals to sharpen precision.
      matched.resetLo = overlapLo;
      matched.resetHi = overlapHi;
      if (entry.source === 'explicit' && matched.source !== 'explicit') {
        matched.source = 'explicit';
      }
      const prevWinner = matched.winner;
      const preferCandidate =
        (entry.source === 'explicit' && prevWinner.source !== 'explicit') ||
        (entry.source === prevWinner.source && entry.precisionMs < prevWinner.precisionMs) ||
        (entry.source === prevWinner.source &&
          entry.precisionMs === prevWinner.precisionMs &&
          isNewerOrHigherPriorityReset(entry, prevWinner));
      if (preferCandidate) {
        matched.winner = entry;
        matched.precisionMs = Math.min(matched.precisionMs, entry.precisionMs);
      }
      // Keep representative resetAt centered inside the converged interval when winner lies outside,
      // or use converged midpoint for equal-coarse readings.
      if (matched.winner.resetAt >= overlapLo && matched.winner.resetAt <= overlapHi) {
        matched.resetAt =
          matched.precisionMs >= HOUR_MS
            ? Math.round((overlapLo + overlapHi) / 2)
            : matched.winner.resetAt;
      } else {
        matched.resetAt = Math.round((overlapLo + overlapHi) / 2);
      }
    } else {
      // Disjoint within W/2 -> correction conflict; explicit & latest created_at wins.
      matched.resetConflict = true;
      if (isNewerOrHigherPriorityReset(entry, matched.winner)) {
        matched.winner = entry;
        matched.resetAt = entry.resetAt;
        matched.resetLo = entry.lo;
        matched.resetHi = entry.hi;
        matched.source = entry.source;
        matched.precisionMs = entry.precisionMs;
      }
    }
  }

  clusters.sort((a, b) => a.resetAt - b.resetAt);

  // Build explicit cycle slots.
  const explicitSlots = clusters.map((cl) => ({
    hasReset: true,
    startLo: windowMs > 0 ? cl.resetLo - windowMs : null,
    startHi: windowMs > 0 ? cl.resetHi - windowMs : null,
    startMs: windowMs > 0 ? cl.resetAt - windowMs : null,
    resetLo: cl.resetLo,
    resetHi: cl.resetHi,
    endMs: cl.resetAt,
    resetSource: cl.source,
    resetPrecisionMs: cl.precisionMs,
    resetConflict: cl.resetConflict,
    members: cl.members,
    anchors: [],
  }));

  // Clamp any slot superseded early by a subsequent explicit cycle so Pass 2 does not
  // route new-cycle anchors into the older overlapping slot and spend windows stay disjoint.
  for (let k = 0; k < explicitSlots.length - 1; k++) {
    const slot = explicitSlots[k];
    const nextSlot = explicitSlots[k + 1];
    if (nextSlot.startLo != null && slot.resetHi != null && slot.resetHi > nextSlot.startLo) {
      const floorLo = slot.startLo != null ? slot.startLo : -Infinity;
      const floorHi = slot.startHi != null ? slot.startHi : floorLo;
      slot.resetLo = Math.max(floorLo, Math.min(slot.resetLo, nextSlot.startLo));
      slot.resetHi = Math.max(slot.resetLo, Math.min(slot.resetHi, nextSlot.startHi ?? nextSlot.startLo));
      if (nextSlot.startMs != null && slot.endMs != null) {
        slot.endMs = Math.max(slot.startMs ?? floorLo, Math.min(slot.endMs, nextSlot.startMs));
      }
    }
  }

  if (explicitSlots.length === 0) {
    return splitGapRun(sorted, windowMs).map((anchors) => ({
      hasReset: false,
      startLo: null,
      startHi: null,
      startMs: null,
      resetLo: null,
      resetHi: null,
      endMs: null,
      resetSource: '',
      resetPrecisionMs: null,
      resetConflict: false,
      anchors,
    }));
  }

  // Precompute earliest strictly-inside anchor per slot to help resolve start ambiguity bands (B3).
  const firstStrictInsideBySlot = explicitSlots.map((slot) => {
    for (const a of sorted) {
      if (slot.startHi != null && a.captured_at >= slot.startHi && a.captured_at <= slot.resetHi) {
        return a;
      }
      if (slot.members.has(a)) return a;
    }
    return null;
  });

  // Pass 2: Assign each anchor to either an explicit slot or a gap bucket [0..explicitSlots.length].
  const gapBuckets = Array.from({ length: explicitSlots.length + 1 }, () => []);

  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    const prevAnchor = i > 0 ? sorted[i - 1] : null;
    let assigned = false;

    for (let k = 0; k < explicitSlots.length; k++) {
      const slot = explicitSlots[k];
      const prevSlot = k > 0 ? explicitSlots[k - 1] : null;

      // Direct member of this slot's explicit reset cluster (unless clearly captured before its own window).
      if (slot.members.has(a) && (slot.startLo == null || a.captured_at >= slot.startLo)) {
        slot.anchors.push(a);
        assigned = true;
        break;
      }

      if (slot.startLo == null) continue;

      // Strictly before this slot -> belongs in gap bucket k (before slot k).
      if (a.captured_at < slot.startLo) {
        gapBuckets[k].push(a);
        assigned = true;
        break;
      }

      // Start ambiguity band [startLo, startHi): default to OLDER cycle (prevSlot or gap k)
      // unless slot already started earlier or anchor clearly shows post-reset rebound / near 100%.
      if (a.captured_at < slot.startHi) {
        if (slot.anchors.length > 0) {
          slot.anchors.push(a);
          assigned = true;
          break;
        }
        const nextInSlot = firstStrictInsideBySlot[k];
        const reboundThresh = prevAnchor ? getReboundThreshold(prevAnchor, a) : 2.0;
        const consistentWithNew =
          nextInSlot == null || a.remaining_pct >= nextInSlot.remaining_pct - 0.5;
        const clearlyPostReset =
          (prevAnchor != null && a.remaining_pct > prevAnchor.remaining_pct + reboundThresh) ||
          a.remaining_pct >= 98.0;

        if (consistentWithNew && clearlyPostReset) {
          slot.anchors.push(a);
        } else if (prevSlot && a.captured_at <= prevSlot.resetHi) {
          prevSlot.anchors.push(a);
        } else {
          gapBuckets[k].push(a);
        }
        assigned = true;
        break;
      }

      // Strictly inside [startHi, resetLo].
      if (a.captured_at <= slot.resetLo) {
        slot.anchors.push(a);
        assigned = true;
        break;
      }

      // End ambiguity band (resetLo, resetHi]: keep in slot unless clear rebound occurred.
      if (a.captured_at <= slot.resetHi) {
        const prevInSlot = slot.anchors.length > 0 ? slot.anchors[slot.anchors.length - 1] : null;
        const reboundInEndBand =
          prevInSlot != null &&
          a.remaining_pct > prevInSlot.remaining_pct + getReboundThreshold(prevInSlot, a);
        if (reboundInEndBand) {
          // Leave for next slot or post-slot gap.
          continue;
        }
        slot.anchors.push(a);
        assigned = true;
        break;
      }
    }

    if (!assigned) {
      gapBuckets[explicitSlots.length].push(a);
    }
  }

  // Assemble chronological cycle list from interleaved gap buckets and explicit slots.
  const descriptors = [];
  for (let k = 0; k <= explicitSlots.length; k++) {
    const gapGroups = splitGapRun(gapBuckets[k], windowMs);
    for (const grp of gapGroups) {
      descriptors.push({
        hasReset: false,
        startLo: null,
        startHi: null,
        startMs: null,
        resetLo: null,
        resetHi: null,
        endMs: null,
        resetSource: '',
        resetPrecisionMs: null,
        resetConflict: false,
        anchors: grp,
      });
    }
    if (k < explicitSlots.length && explicitSlots[k].anchors.length > 0) {
      const slot = explicitSlots[k];
      const subGroups = splitInternalRebounds(slot.anchors, slot.members);
      // Only a single subgroup (the one owning slot's reset members, defaulting to index 0)
      // inherits the slot's explicit reset bounds, preventing duplicate cycle keys/ranges (M1).
      let ownerIdx = subGroups.findIndex((grp) => grp.some((a) => slot.members.has(a)));
      if (ownerIdx === -1) ownerIdx = 0;
      for (let sgIdx = 0; sgIdx < subGroups.length; sgIdx++) {
        const grp = subGroups[sgIdx];
        const isOwner = sgIdx === ownerIdx;
        descriptors.push({
          hasReset: isOwner,
          startLo: isOwner ? slot.startLo : null,
          startHi: isOwner ? slot.startHi : null,
          startMs: isOwner ? slot.startMs : null,
          resetLo: isOwner ? slot.resetLo : null,
          resetHi: isOwner ? slot.resetHi : null,
          endMs: isOwner ? slot.endMs : null,
          resetSource: isOwner ? slot.resetSource : '',
          resetPrecisionMs: isOwner ? slot.resetPrecisionMs : null,
          resetConflict: isOwner ? slot.resetConflict : false,
          anchors: grp,
        });
      }
    }
  }

  return descriptors;
}

/**
 * Compatibility wrapper returning Array<Array<anchor>> from the two-pass cycle engine.
 */
export function segmentCycles(orderedAnchors, windowType = null) {
  return buildCycleDescriptors(orderedAnchors, windowType).map((c) => c.anchors);
}

/**
 * Partition ordered anchors into disjoint epochs separated by official global reset boundaries,
 * running `buildCycleDescriptors` independently per epoch and clamping boundary overlaps.
 */
function buildCycleDescriptorsWithResets(orderedAnchors, windowType = null, officialResetTimes = []) {
  if (!orderedAnchors || orderedAnchors.length === 0) return [];
  const cleanResets = [
    ...new Set(
      (Array.isArray(officialResetTimes) ? officialResetTimes : [])
        .map((t) => Math.round(Number(t)))
        .filter((t) => Number.isFinite(t) && t > 0)
    ),
  ].sort((a, b) => a - b);

  if (cleanResets.length === 0) {
    return buildCycleDescriptors(orderedAnchors, windowType);
  }

  const sorted = [...orderedAnchors].sort(
    (a, b) => (a.captured_at - b.captured_at) || ((a.id || 0) - (b.id || 0))
  );

  const epochs = [];
  let cursor = 0;
  for (let i = 0; i <= cleanResets.length; i++) {
    const startReset = i > 0 ? cleanResets[i - 1] : null;
    const endReset = i < cleanResets.length ? cleanResets[i] : null;
    const bucket = [];
    while (cursor < sorted.length && (endReset == null || sorted[cursor].captured_at <= endReset)) {
      bucket.push(sorted[cursor]);
      cursor++;
    }
    if (bucket.length > 0) {
      epochs.push({ startReset, endReset, anchors: bucket });
    }
  }

  const descriptors = [];
  for (const ep of epochs) {
    const descs = buildCycleDescriptors(ep.anchors, windowType);
    if (descs.length === 0) continue;
    if (ep.startReset != null) {
      const first = descs[0];
      first.officialResetStartAt = ep.startReset;
      if (first.startLo != null && first.startLo < ep.startReset) {
        first.startLo = ep.startReset;
        if (first.startHi != null && first.startHi < first.startLo) first.startHi = first.startLo;
        if (first.startMs != null && first.startMs < ep.startReset) first.startMs = ep.startReset;
      }
    }
    if (ep.endReset != null) {
      for (const d of descs) {
        const floorLo = d.startLo != null ? d.startLo : -Infinity;
        if (d.resetLo != null && d.resetLo > ep.endReset) {
          d.resetLo = Math.max(floorLo, ep.endReset);
        }
        if (d.resetHi != null && d.resetHi > ep.endReset) {
          d.resetHi = Math.max(d.resetLo ?? floorLo, ep.endReset);
        }
        if (d.endMs != null && d.endMs > ep.endReset) {
          d.endMs = Math.max(d.startMs ?? floorLo, ep.endReset);
        }
      }
      descs[descs.length - 1].officialResetEndedAt = ep.endReset;
    }
    descriptors.push(...descs);
  }
  return descriptors;
}

function getQuotaTurnSelectCols(cacheDb) {
  const availTurnCols = new Set(cacheDb.prepare('PRAGMA table_info(turns)').all().map((c) => c.name));
  const wantedCols = [
    'canonical_model_id',
    'raw_model_id',
    'pool',
    'created_at_ms',
    'completed_at_ms',
    'uncached_in',
    'cache_read',
    'cache_create',
    'thinking_out',
    'visible_out',
    'total_out',
  ].filter((c) => availTurnCols.has(c));
  return {
    hasCreatedAt: availTurnCols.has('created_at_ms'),
    plain: wantedCols.length > 0 ? wantedCols.join(', ') : '*',
    aliased: wantedCols.length > 0 ? wantedCols.map((c) => `t.${c}`).join(', ') : 't.*',
  };
}

function dbHasNullCompletedAtTurns(cacheDb) {
  try {
    return Boolean(cacheDb.prepare('SELECT 1 FROM turns WHERE completed_at_ms IS NULL LIMIT 1').get());
  } catch {
    return true;
  }
}

function getPoolTurnsInInterval(cacheDb, pool, startExclusiveMs, endInclusiveMs, accountId = 'all') {
  if (!cacheDb || endInclusiveMs <= startExclusiveMs) return [];
  const accFilter = normalizeAccountIdFilter(accountId);
  // Historical DBs (including --read-only snapshots) may still have legacy turns tagged pool='argon';
  // Argon now shares the Gemini quota pool, so match both seamlessly.
  const poolCondSql = pool === 'gemini' ? "pool IN ('gemini', 'argon')" : 'pool = ?';
  const poolCondAliasedSql = pool === 'gemini' ? "t.pool IN ('gemini', 'argon')" : 't.pool = ?';
  const poolParams = pool === 'gemini' ? [] : [pool];
  const cols = getQuotaTurnSelectCols(cacheDb);
  if (accFilter !== 'all' && hasAccountSchema(cacheDb)) {
    const { joinSql, exprSql } = buildTurnAccountSql('t');
    // Always query non-NULL completed_at_ms via idx_turns_completed; only query the tiny
    // completed_at_ms IS NULL index partition separately if any NULL rows exist (never SCAN t).
    const rows = cacheDb
      .prepare(
        `SELECT ${cols.aliased} FROM turns t
         ${joinSql}
         WHERE ${poolCondAliasedSql} AND t.completed_at_ms > ? AND t.completed_at_ms <= ? AND (${exprSql}) = ?
         ORDER BY t.completed_at_ms ASC`
      )
      .all(...poolParams, startExclusiveMs, endInclusiveMs, accFilter);
    if (cols.hasCreatedAt && dbHasNullCompletedAtTurns(cacheDb)) {
      const nullRows = cacheDb
        .prepare(
          `SELECT ${cols.aliased} FROM turns t
           ${joinSql}
           WHERE ${poolCondAliasedSql} AND t.completed_at_ms IS NULL
             AND COALESCE(t.created_at_ms, 0) > ? AND COALESCE(t.created_at_ms, 0) <= ? AND (${exprSql}) = ?
           ORDER BY COALESCE(t.created_at_ms, 0) ASC`
        )
        .all(...poolParams, startExclusiveMs, endInclusiveMs, accFilter);
      if (nullRows.length > 0) {
        rows.push(...nullRows);
        rows.sort((a, b) => Number(a.completed_at_ms ?? a.created_at_ms ?? 0) - Number(b.completed_at_ms ?? b.created_at_ms ?? 0));
      }
    }
    return rows;
  }
  const rows = cacheDb
    .prepare(
      `SELECT ${cols.plain} FROM turns
       WHERE ${poolCondSql} AND completed_at_ms > ? AND completed_at_ms <= ?
       ORDER BY completed_at_ms ASC`
    )
    .all(...poolParams, startExclusiveMs, endInclusiveMs);
  if (cols.hasCreatedAt && dbHasNullCompletedAtTurns(cacheDb)) {
    const nullRows = cacheDb
      .prepare(
        `SELECT ${cols.plain} FROM turns
         WHERE ${poolCondSql} AND completed_at_ms IS NULL
           AND COALESCE(created_at_ms, 0) > ? AND COALESCE(created_at_ms, 0) <= ?
         ORDER BY COALESCE(created_at_ms, 0) ASC`
      )
      .all(...poolParams, startExclusiveMs, endInclusiveMs);
    if (nullRows.length > 0) {
      rows.push(...nullRows);
      rows.sort((a, b) => Number(a.completed_at_ms ?? a.created_at_ms ?? 0) - Number(b.completed_at_ms ?? b.created_at_ms ?? 0));
    }
  }
  return rows;
}

function sumTurnsSpend(turns, pricingState, modelSpendMap) {
  let sum = 0;
  for (const t of turns) {
    const cost = calculateTurnCost(t, pricingState);
    if (cost.unpriced) continue;
    sum += cost.costUsd;
    if (modelSpendMap) {
      const k = t.canonical_model_id || 'unknown';
      modelSpendMap.set(k, (modelSpendMap.get(k) || 0) + cost.costUsd);
    }
  }
  return sum;
}

function sumPoolSpendInInterval(
  cacheDb,
  pricingState,
  pool,
  startExclusiveMs,
  endInclusiveMs,
  modelSpendMap,
  accountId = 'all'
) {
  if (endInclusiveMs <= startExclusiveMs) return 0;
  const rows = getPoolTurnsInInterval(cacheDb, pool, startExclusiveMs, endInclusiveMs, accountId);
  return sumTurnsSpend(rows, pricingState, modelSpendMap);
}

function formatAnchor(row, effectiveResetAt = null) {
  const explicitReset = row.reset_at != null ? Number(row.reset_at) : null;
  const resetSource =
    explicitReset != null
      ? row.reset_source === 'explicit'
        ? 'explicit'
        : 'legacy'
      : effectiveResetAt != null
        ? 'inherited'
        : '';
  return {
    id: row.id,
    accountId: row.account_id || DEFAULT_ACCOUNT_ID,
    pool: row.pool,
    windowType: row.window_type,
    remainingPct: row.remaining_pct,
    precisionStep: row.precision_step,
    capturedAt: row.captured_at,
    resetAt: explicitReset,
    effectiveResetAt: explicitReset ?? effectiveResetAt ?? null,
    resetSource,
    resetPrecisionMs: row.reset_precision_ms != null ? Number(row.reset_precision_ms) : null,
    anchorSource: normalizeAnchorSource(row.anchor_source),
    originMachineId: row.origin_machine_id || '',
    anchorUid: row.anchor_uid || '',
    poolScope: row.pool_scope || 'shared',
    note: row.note || '',
    createdAt: row.created_at,
  };
}

function setAnchorOrigin(anchor, localMachineId, peerNameById) {
  const id = anchor.originMachineId;
  anchor.isRemoteOrigin = Boolean(id && id !== localMachineId);
  if (anchor.isRemoteOrigin) anchor.originDisplayName = peerNameById.get(id) || id;
}

function matchingOfficialResetTimes(globalResets, pool, windowType, nowMs) {
  return globalResets
    .filter((r) => r.resetAt <= nowMs && r.pools.includes(pool) && r.windows.includes(windowType))
    .map((r) => r.resetAt);
}

export function listQuotaAnchorsPage(db, {
  accountId = 'all', pool, windowType, cursor, limit = 50, deviceScope, localMachineId = '',
} = {}, nowMs = Date.now()) {
  const columns = new Set(db.prepare('PRAGMA table_info(quota_anchors)').all().map((c) => c.name));
  const clauses = [];
  const params = [];
  const account = normalizeAccountIdFilter(accountId);
  if (account !== 'all') {
    clauses.push(columns.has('account_id') ? 'account_id = ?' : "'default' = ?");
    params.push(account);
  }
  if (pool) {
    clauses.push('pool = ?');
    params.push(normalizePool(pool));
  } else {
    clauses.push("pool IN ('gemini', '3p')");
  }
  if (windowType) {
    clauses.push('window_type = ?');
    params.push(normalizeWindowType(windowType));
  }
  if (columns.has('origin_machine_id')) {
    if (deviceScope === 'local_only') {
      clauses.push("COALESCE(origin_machine_id, '') IN ('', ?)");
      params.push(localMachineId);
    } else if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_peers'").get()) {
      clauses.push(`(origin_machine_id = ? OR NOT EXISTS (
        SELECT 1 FROM sync_peers p WHERE p.machine_id = quota_anchors.origin_machine_id
          AND (p.ignored = 1 OR p.fork_detected = 1)
      ))`);
      params.push(localMachineId);
    }
  }
  return withReadSnapshot(db, () => {
    const page = readHistoryPage(db, {
      table: 'quota_anchors', timeColumn: 'captured_at', format: (row) => row, clauses, params, cursor, limit,
    });
    if (!page.items.length) return page;
    const peers = deviceScope === 'local_only' ? [] : listSyncPeers(db, { nowMs, includeIgnored: false });
    const peerNames = new Map(peers.map((p) => [p.machineId, p.displayName]));
    // Seek first. Only groups with a missing reset need cycle context outside the page.
    const groups = new Map();
    for (const row of page.items) {
      if (row.reset_at != null) continue;
      const id = row.account_id || DEFAULT_ACCOUNT_ID;
      const key = `${id}|${row.pool}|${row.window_type}`;
      if (!groups.has(key)) groups.set(key, { id, pool: row.pool, win: row.window_type, rows: new Map() });
      groups.get(key).rows.set(row.id, row);
    }
    const resets = groups.size ? listQuotaGlobalResets(db) : [];
    const fields = ['id', 'captured_at', 'remaining_pct', 'precision_step', 'reset_at',
      'reset_source', 'reset_precision_ms', 'anchor_source', 'created_at'].filter((c) => columns.has(c));
    for (const { id, pool, win, rows } of groups.values()) {
      const scoped = columns.has('account_id') && account === 'all';
      const context = db.prepare(`SELECT ${fields.join(', ')} FROM quota_anchors
        WHERE ${clauses.join(' AND ')} AND pool = ? AND window_type = ?${scoped ? ' AND account_id = ?' : ''}`)
        .all(...params, pool, win, ...(scoped ? [id] : []));
      const cycles = buildCycleDescriptorsWithResets(context, win, matchingOfficialResetTimes(resets, pool, win, nowMs));
      for (const cycle of cycles) {
        const members = cycle.anchors.filter((a) => rows.has(a.id));
        if (!members.length) continue;
        let end = cycle.endMs;
        const duration = getWindowDurationMs(win);
        if (end == null && cycle === cycles.at(-1) && !cycle.officialResetEndedAt &&
            nowMs - cycle.anchors[0].captured_at <= duration + FALLBACK_SPAN_TOL_MS) {
          // Only the active cycle can inherit an inferred rollover. No spend or calibration is needed.
          const turnAccount = hasAccountSchema(db) && listAccountsState(db, nowMs).multiAccountActive ? id : 'all';
          const query = createScopedQuotaQueryFns(db, null, turnAccount, null, {
            includeRemoteRollups: peers.some((p) => !p.forkDetected),
          });
          end = resolveInferredBoundsForDescriptor(cycle, cycles.at(-2), duration, pool,
            null, null, () => 0, query.firstTurnAfter).resetHi;
        }
        for (const a of members) rows.get(a.id).effectiveResetAt = end;
      }
    }
    page.items = page.items.map((row) => {
      const anchor = formatAnchor(row, row.effectiveResetAt);
      setAnchorOrigin(anchor, localMachineId, peerNames);
      return anchor;
    });
    return page;
  });
}

function createScopedQuotaQueryFns(
  cacheDb,
  pricingState,
  accountId,
  sharedCtx = null,
  { includeRemoteRollups = false } = {}
) {
  if (!cacheDb) return null;
  const accCtx = sharedCtx?.accCtx || loadAccountQueryContext(cacheDb);
  const accFilter = normalizeAccountIdFilter(accountId);
  const includeNullCompleted = true;
  const hasNullCompleted =
    sharedCtx?.hasNullCompleted !== undefined
      ? sharedCtx.hasNullCompleted
      : tqHasNullCompletedAtTurns(cacheDb);
  const hasLegacyArgon =
    sharedCtx?.hasLegacyArgon !== undefined
      ? sharedCtx.hasLegacyArgon
      : dbHasLegacyArgonPool(cacheDb);

  return {
    sumSpendSql(pool, startExclusiveMs, endInclusiveMs, modelSpendMap = null) {
      if (endInclusiveMs <= startExclusiveMs) return 0;
      const res = queryAggregatedSpend(cacheDb, pricingState, {
        accCtx,
        pool,
        accountId: accFilter,
        startExcl: startExclusiveMs,
        endIncl: endInclusiveMs,
        includeNullCompleted,
        hasNullCompleted,
        hasLegacyArgon,
        modelSpendMap,
      });
      if (!includeRemoteRollups) return res.spendUsd;
      const remote = queryRemoteQuotaSpend(cacheDb, pricingState, {
        pool,
        accountId: accFilter,
        startExcl: startExclusiveMs,
        endIncl: endInclusiveMs,
      });
      return res.spendUsd + remote.exactSpendUsd;
    },
    firstTurnAfter(pool, startExclusiveMs, endInclusiveMs) {
      if (endInclusiveMs <= startExclusiveMs) return null;
      const localTs = findFirstTurnTimestampAfter(cacheDb, {
        accCtx,
        pool,
        accountId: accFilter,
        startExcl: startExclusiveMs,
        endIncl: endInclusiveMs,
        includeNullCompleted,
        hasNullCompleted,
        hasLegacyArgon,
      });
      if (!includeRemoteRollups) return localTs;
      const remoteTs = findFirstRemoteTurnAfter(cacheDb, {
        pool,
        accountId: accFilter,
        startExcl: startExclusiveMs,
        endIncl: endInclusiveMs,
      });
      if (localTs == null) return remoteTs;
      if (remoteTs == null) return localTs;
      return Math.min(localTs, remoteTs);
    },
    getRawTurns(pool, startExclusiveMs, endInclusiveMs) {
      if (endInclusiveMs <= startExclusiveMs) return [];
      const localTurns = queryRawTurnsInRange(cacheDb, {
        accCtx,
        pool,
        accountId: accFilter,
        startExcl: startExclusiveMs,
        endIncl: endInclusiveMs,
        includeNullCompleted,
        hasNullCompleted,
        hasLegacyArgon,
      });
      if (!includeRemoteRollups) return localTurns;
      const remoteTurns = queryRemoteQuotaTurns(cacheDb, {
        pool,
        accountId: accFilter,
        startExcl: startExclusiveMs,
        endIncl: endInclusiveMs,
      });
      if (remoteTurns.length === 0) return localTurns;
      if (localTurns.length === 0) return remoteTurns;
      const merged = localTurns.concat(remoteTurns);
      merged.sort((a, b) => {
        const ta = Number(a.completed_at_ms ?? a.created_at_ms ?? 0);
        const tb = Number(b.completed_at_ms ?? b.created_at_ms ?? 0);
        return ta - tb;
      });
      return merged;
    },
  };
}

function sliceSortedTurnsRange(turns, tsArr, startExclusiveMs, endInclusiveMs) {
  if (!turns || turns.length === 0 || endInclusiveMs <= startExclusiveMs) return [];
  const n = tsArr.length;
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tsArr[mid] <= startExclusiveMs) lo = mid + 1;
    else hi = mid;
  }
  const startIdx = lo;
  if (startIdx >= n || tsArr[startIdx] > endInclusiveMs) return [];
  hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tsArr[mid] <= endInclusiveMs) lo = mid + 1;
    else hi = mid;
  }
  const sliced = turns.slice(startIdx, lo);
  // Enforce strict `(startExclusiveMs, endInclusiveMs]` containment for synthetic remote rollup buckets
  // so buckets straddling an intermediate anchor boundary are never attributed to either side.
  let hasRemote = false;
  for (let i = 0; i < sliced.length; i++) {
    if (sliced[i]._isRemoteRollup) {
      hasRemote = true;
      break;
    }
  }
  if (!hasRemote) return sliced;
  return sliced.filter(
    (t) =>
      !t._isRemoteRollup ||
      (t._spanStartMs > startExclusiveMs && t._spanEndMs <= endInclusiveMs)
  );
}

function resolveInferredBoundsForDescriptor(
  cycleDesc,
  prevDesc,
  windowMs,
  pool,
  pricingState,
  turnsFn,
  sumSpend,
  firstTurnAfterFn
) {
  if (cycleDesc.startHi != null) {
    return { startHi: cycleDesc.startHi, resetHi: cycleDesc.resetHi };
  }
  const prevBoundaryCandidates = [
    prevDesc?.resetHi ?? null,
    prevDesc?.officialResetEndedAt ?? null,
    cycleDesc.officialResetStartAt ?? null,
  ].filter((v) => v != null && Number.isFinite(v));
  const prevBoundaryMs = prevBoundaryCandidates.length > 0 ? Math.max(...prevBoundaryCandidates) : null;
  const firstRow = cycleDesc.anchors[0];
  if (prevBoundaryMs == null || firstRow.captured_at <= prevBoundaryMs) {
    return { startHi: null, resetHi: cycleDesc.resetHi };
  }
  const inferred = inferRolloverWindow(
    prevBoundaryMs,
    windowMs,
    pool,
    pricingState,
    turnsFn,
    sumSpend,
    firstRow.captured_at,
    { firstTurnAfterFn }
  );
  const hasActivityOrDrop = inferred.inferredStart != null || firstRow.remaining_pct < 99.995;
  if (!hasActivityOrDrop) return { startHi: null, resetHi: cycleDesc.resetHi };
  const inferredStart = inferred.inferredStart ?? prevBoundaryMs;
  const inferredEnd = inferred.inferredEnd ?? (windowMs > 0 ? inferredStart + windowMs : null);
  return {
    startHi: inferredStart,
    resetHi: inferred.inferredEndLatest ?? inferredEnd,
  };
}

function computeCycleBriefAndSpend(
  cycleDesc,
  pool,
  pricingState,
  turnsFn,
  sumSpend,
  nowMs,
  nextCycleBoundaryMs = null,
  { preferSumSpend = false, prevDesc = null, windowMs = 0, firstTurnAfterFn = null } = {}
) {
  const anchors = cycleDesc.anchors;
  const firstRow = anchors[0];
  const lastRow = anchors[anchors.length - 1];

  // Bound historical tail end strictly so past gap/rebound cycles never bleed into later cycles (I1).
  let upperEndMs = nowMs;
  if (cycleDesc.resetHi != null) upperEndMs = Math.min(upperEndMs, cycleDesc.resetHi);
  if (nextCycleBoundaryMs != null) upperEndMs = Math.min(upperEndMs, nextCycleBoundaryMs);
  if (cycleDesc.resetHi == null && nextCycleBoundaryMs == null) {
    upperEndMs = lastRow.captured_at;
  }

  let segSpend = 0;
  let segCount = 0;
  if (preferSumSpend) {
    for (let i = 1; i < anchors.length; i++) {
      const a0 = anchors[i - 1];
      const a1 = anchors[i];
      if (a1.captured_at <= a0.captured_at) continue;
      if (a0.remaining_pct > a1.remaining_pct) segCount++;
    }
    if (anchors.length >= 2 && lastRow.captured_at > firstRow.captured_at) {
      segSpend = sumSpend(pool, firstRow.captured_at, lastRow.captured_at);
    }
  } else {
    for (let i = 1; i < anchors.length; i++) {
      const a0 = anchors[i - 1];
      const a1 = anchors[i];
      if (a1.captured_at <= a0.captured_at) continue;
      const spend = turnsFn
        ? sumTurnsSpend(turnsFn(pool, a0.captured_at, a1.captured_at) || [], pricingState)
        : sumSpend(pool, a0.captured_at, a1.captured_at);
      segSpend += spend;
      if (a0.remaining_pct > a1.remaining_pct) segCount++;
    }
  }

  let preSpend = 0;
  if (cycleDesc.startHi != null) {
    const preStart = Math.min(cycleDesc.startHi, firstRow.captured_at);
    if (firstRow.captured_at > preStart) {
      preSpend =
        !preferSumSpend && turnsFn
          ? sumTurnsSpend(turnsFn(pool, preStart, firstRow.captured_at) || [], pricingState)
          : sumSpend(pool, preStart, firstRow.captured_at);
    }
  }

  const tailEnd = Math.max(lastRow.captured_at, upperEndMs);
  const tailSpend =
    tailEnd > lastRow.captured_at
      ? !preferSumSpend && turnsFn
        ? sumTurnsSpend(turnsFn(pool, lastRow.captured_at, tailEnd) || [], pricingState)
        : sumSpend(pool, lastRow.captured_at, tailEnd)
      : 0;

  const totalSpend = preSpend + segSpend + tailSpend;
  const realDeltaU =
    anchors.length >= 2 ? (firstRow.remaining_pct - lastRow.remaining_pct) / 100 : 0;
  const bootDeltaU =
    cycleDesc.startHi != null && lastRow.remaining_pct < 100
      ? (100 - lastRow.remaining_pct) / 100
      : 0;

  const precisionStepPct = Math.max(...anchors.map((a) => Number(a.precision_step || 1)));
  let estimatedPoolUsd = null;
  let totalDeltaPct = 0;
  let status = 'calibrating';
  let originBootstrap = false;
  if (realDeltaU > 0 && segSpend > 0) {
    estimatedPoolUsd = segSpend / realDeltaU;
    totalDeltaPct = Number((realDeltaU * 100).toFixed(4));
    status = realDeltaU >= 0.01 ? 'ok' : 'low_confidence';
  } else if (bootDeltaU > 0 && preSpend + segSpend > 0) {
    estimatedPoolUsd = (preSpend + segSpend) / bootDeltaU;
    totalDeltaPct = Number((bootDeltaU * 100).toFixed(4));
    status = 'low_confidence';
    originBootstrap = true;
  }

  const qEff = precisionStepPct / 100;
  const minDiffThreshold = qEff <= 0.00015 ? 0.002 : qEff <= 0.0015 ? 0.005 : 0.02;
  let bootPreSpend = preSpend;
  let bootTotalSpend = totalSpend;
  let effBootDeltaU = bootDeltaU;
  if (
    cycleDesc.startHi == null &&
    !(realDeltaU >= minDiffThreshold && segSpend > 0) &&
    Number(lastRow.remaining_pct) > 0 &&
    Number(lastRow.remaining_pct) < 100
  ) {
    const infBounds = resolveInferredBoundsForDescriptor(
      cycleDesc,
      prevDesc,
      windowMs,
      pool,
      pricingState,
      turnsFn,
      sumSpend,
      firstTurnAfterFn
    );
    if (infBounds.startHi != null) {
      effBootDeltaU = (100 - lastRow.remaining_pct) / 100;
      const infPreStart = Math.min(infBounds.startHi - 1, firstRow.captured_at);
      bootPreSpend =
        firstRow.captured_at > infPreStart
          ? !preferSumSpend && turnsFn
            ? sumTurnsSpend(turnsFn(pool, infPreStart, firstRow.captured_at) || [], pricingState)
            : sumSpend(pool, infPreStart, firstRow.captured_at)
          : 0;
      let infUpperEnd = nowMs;
      if (infBounds.resetHi != null) infUpperEnd = Math.min(infUpperEnd, infBounds.resetHi);
      if (nextCycleBoundaryMs != null) infUpperEnd = Math.min(infUpperEnd, nextCycleBoundaryMs);
      const infTailEnd = Math.max(lastRow.captured_at, infUpperEnd);
      const infTailSpend =
        infTailEnd > lastRow.captured_at
          ? !preferSumSpend && turnsFn
            ? sumTurnsSpend(turnsFn(pool, lastRow.captured_at, infTailEnd) || [], pricingState)
            : sumSpend(pool, lastRow.captured_at, infTailEnd)
          : 0;
      bootTotalSpend = bootPreSpend + segSpend + infTailSpend;
    }
  }
  const activeUsedBootstrap =
    !(realDeltaU >= minDiffThreshold && segSpend > 0) &&
    effBootDeltaU > 0 &&
    bootPreSpend + segSpend > 0;
  const activeBootPoolUsd = activeUsedBootstrap ? (bootPreSpend + segSpend) / effBootDeltaU : null;
  const bootstrapFalsified =
    activeUsedBootstrap &&
    activeBootPoolUsd != null &&
    activeBootPoolUsd > 0 &&
    Number(lastRow.remaining_pct) > 0 &&
    bootTotalSpend > activeBootPoolUsd * HIERARCHY_CONSTANTS.BOOTSTRAP_FALSIFY_RATIO;

  return {
    spendUsd: totalSpend,
    estimationBrief: {
      status,
      estimatedPoolUsd,
      totalDeltaPct,
      segmentsUsed: segCount > 0 ? segCount : estimatedPoolUsd != null ? 1 : 0,
      originBootstrap,
      bootstrapFalsified,
      precisionStepPct,
      cycleWindowStart: cycleDesc.startMs,
      cycleResetAt: cycleDesc.endMs,
    },
  };
}

/**
 * Shared first-turn-triggered rollover inference after an expired cycle's resetHi.
 * Used both when no new anchor exists yet (Path A) and when a new anchor was logged
 * after expiry without an explicit resetAt (Path B / B1).
 * Also computes earliest (fixed-cadence) vs latest (first-turn) reset bounds (I5).
 */
function inferRolloverWindow(
  expiryBoundaryMs,
  windowMs,
  pool,
  pricingState,
  turnsFn,
  sumSpend,
  upperMs,
  { firstTurnAfterFn = null } = {}
) {
  const mixMap = new Map();
  let inferredStart = null;
  let inferredEnd = null;
  let inferredEndEarliest = null;
  let inferredEndLatest = null;
  let cycleSpendUsd = 0;
  let cycleState = 'awaiting_activity';
  const multiWindowInferred = windowMs > 0 && upperMs > expiryBoundaryMs + windowMs;

  if (firstTurnAfterFn) {
    let prevBoundary = expiryBoundaryMs;
    let s = firstTurnAfterFn(pool, expiryBoundaryMs, upperMs);
    if (s != null && windowMs > 0) {
      let r = s + windowMs;
      while (upperMs > r) {
        prevBoundary = r;
        const nextS = firstTurnAfterFn(pool, r, upperMs);
        if (nextS == null) {
          s = null;
          r = null;
          break;
        }
        s = nextS;
        r = s + windowMs;
      }
      if (s != null) {
        inferredStart = s;
        inferredEnd = r;
        inferredEndEarliest = r;
        inferredEndLatest = r;
        cycleState = 'expired_inferred';
        cycleSpendUsd = sumSpend(pool, Math.max(prevBoundary, s - 1), upperMs, mixMap);
      }
    } else if (s != null) {
      inferredStart = s;
      cycleState = 'expired_inferred';
      cycleSpendUsd = sumSpend(pool, Math.max(expiryBoundaryMs, s - 1), upperMs, mixMap);
    }
  } else if (turnsFn) {
    const turnTs = (tr) => Number(tr?.completed_at_ms ?? tr?.created_at_ms);
    const postTurns = (turnsFn(pool, expiryBoundaryMs, upperMs) || []).filter((tr) => Number.isFinite(turnTs(tr)));
    if (postTurns.length > 0 && windowMs > 0) {
      let s = turnTs(postTurns[0]);
      let r = s + windowMs;
      let idx = 0;
      while (upperMs > r) {
        let nextIdx = -1;
        for (let j = idx + 1; j < postTurns.length; j++) {
          if (turnTs(postTurns[j]) > r) {
            nextIdx = j;
            break;
          }
        }
        if (nextIdx === -1) {
          s = null;
          r = null;
          break;
        }
        idx = nextIdx;
        s = turnTs(postTurns[idx]);
        r = s + windowMs;
      }
      if (s != null) {
        inferredStart = s;
        inferredEnd = r;
        inferredEndEarliest = r;
        inferredEndLatest = r;
        cycleState = 'expired_inferred';
        const activeTurns = postTurns.slice(idx);
        cycleSpendUsd = sumTurnsSpend(activeTurns, pricingState, mixMap);
      }
    } else if (postTurns.length > 0) {
      inferredStart = turnTs(postTurns[0]);
      cycleState = 'expired_inferred';
      cycleSpendUsd = sumTurnsSpend(postTurns, pricingState, mixMap);
    }
  } else {
    cycleSpendUsd = sumSpend(pool, expiryBoundaryMs, upperMs, mixMap);
    if (cycleSpendUsd > 0) {
      const fixedK = windowMs > 0 ? Math.max(0, Math.floor((upperMs - expiryBoundaryMs) / windowMs)) : 0;
      inferredStart = windowMs > 0 ? expiryBoundaryMs + fixedK * windowMs : expiryBoundaryMs;
      inferredEnd = windowMs > 0 ? inferredStart + windowMs : null;
      inferredEndEarliest = inferredEnd;
      inferredEndLatest = inferredEnd;
      cycleState = 'expired_inferred';
    }
  }

  return {
    inferredStart,
    inferredEnd,
    inferredEndEarliest,
    inferredEndLatest,
    multiWindowInferred,
    cycleSpendUsd,
    cycleState,
    mixMap,
  };
}

/**
 * Infer the active rolling 5h window when no 5h anchors exist yet (`descriptors.length === 0`).
 * Fast path: check for any turn within `(max(floorMs, nowMs - 5h), nowMs]`.
 * If present, step backwards until a >= 5h idle gap (or 7d / floorMs bound) is found, then
 * roll forward with `inferPostExpiryCycle` so continuous >5h sessions and post-gap sessions
 * both land on the exact current 5h window.
 */
function inferNoAnchor5hCycle(
  windowMs,
  pool,
  pricingState,
  turnsFn,
  sumSpend,
  nowMs,
  { firstTurnAfterFn = null, floorMs = 0 } = {}
) {
  if (!(windowMs > 0)) return null;
  const cleanFloor = Number.isFinite(Number(floorMs)) && Number(floorMs) > 0 ? Math.round(Number(floorMs)) : 0;
  const recentStart = Math.max(cleanFloor, nowMs - windowMs);
  if (recentStart >= nowMs) return null;

  const rollingHorizon = nowMs - 7 * DAY_MS;
  const hasFixedFloor = cleanFloor > 0 && cleanFloor >= rollingHorizon;
  const lookbackFloor = Math.max(cleanFloor, rollingHorizon);

  if (firstTurnAfterFn) {
    const firstRecent = firstTurnAfterFn(pool, recentStart, nowMs);
    if (firstRecent == null) return null;

    let chainStart = firstRecent;
    // Every 2 steps advances backwards by at least `windowMs` (5h), so 7d needs <= 68 steps;
    // 256 guarantees reaching the true >=5h idle gap or `lookbackFloor` without truncation.
    // Subtract 1ms from `chainStart - windowMs` so an exact-5h-spaced turn (`t === chainStart - windowMs`)
    // is treated as connected, matching `inferRolloverWindow`'s strict `> r` rollover boundary.
    for (let iter = 0; iter < 256 && chainStart > lookbackFloor; iter++) {
      const gapSearchStart = Math.max(lookbackFloor, chainStart - windowMs - 1);
      if (gapSearchStart >= chainStart - 1) break;
      const earlier = firstTurnAfterFn(pool, gapSearchStart, chainStart - 1);
      if (earlier == null || earlier >= chainStart) break;
      chainStart = earlier;
    }

    // If the continuous chain hits the rolling 7-day lookback horizon without a fixed floor
    // (tierChangedAt / officialReset) AND turns continue immediately before the horizon (no >=5h
    // idle gap), the 5h window phase is genuinely unidentifiable: return `{ unbounded: true }`
    // so we never fabricate a drifting countdown or phantom upward-jumping remaining %.
    if (!hasFixedFloor && chainStart - windowMs - 1 < lookbackFloor) {
      const beforeHorizon = firstTurnAfterFn(pool, chainStart - windowMs - 1, lookbackFloor);
      if (beforeHorizon != null) {
        return { unbounded: true };
      }
    }

    const boundary = Math.max(lookbackFloor, chainStart - 1);
    const rollover = inferRolloverWindow(
      boundary,
      windowMs,
      pool,
      pricingState,
      turnsFn,
      sumSpend,
      nowMs,
      { firstTurnAfterFn }
    );
    return rollover.cycleState === 'expired_inferred' && rollover.inferredStart != null ? rollover : null;
  }

  if (turnsFn) {
    const turnTs = (tr) => Number(tr?.completed_at_ms ?? tr?.created_at_ms);
    const recentTurns = (turnsFn(pool, recentStart, nowMs) || []).filter((tr) => Number.isFinite(turnTs(tr)));
    if (recentTurns.length === 0) return null;
    const probeFloor = hasFixedFloor ? lookbackFloor : lookbackFloor - windowMs - 1;
    const allTurns = (turnsFn(pool, probeFloor, nowMs) || [])
      .filter((tr) => Number.isFinite(turnTs(tr)))
      .sort((a, b) => turnTs(a) - turnTs(b));
    if (allTurns.length === 0) return null;

    // Walk backwards from the earliest recent turn to detect whether a genuine >5h idle gap
    // exists within the 7-day lookback or if continuous activity extends beyond the horizon.
    let idx = allTurns.findIndex((tr) => turnTs(tr) > recentStart);
    if (idx < 0) return null;
    while (idx > 0 && turnTs(allTurns[idx]) - turnTs(allTurns[idx - 1]) <= windowMs) {
      idx--;
      if (!hasFixedFloor && turnTs(allTurns[idx]) <= lookbackFloor) {
        return { unbounded: true };
      }
    }
    const chainTurns = allTurns.slice(idx);
    const boundary = Math.max(lookbackFloor, turnTs(chainTurns[0]) - 1);
    const rollover = inferRolloverWindow(
      boundary,
      windowMs,
      pool,
      pricingState,
      () => chainTurns,
      sumSpend,
      nowMs
    );
    return rollover.cycleState === 'expired_inferred' && rollover.inferredStart != null ? rollover : null;
  }

  return null;
}

function getNextCycleBoundaryMs(allDescriptors, index) {
  const curDesc = allDescriptors[index];
  const nextDesc = allDescriptors[index + 1];
  const curOfficialEnd = curDesc?.officialResetEndedAt ?? null;
  let nextBound = null;
  if (nextDesc) {
    nextBound = nextDesc.startLo != null ? nextDesc.startLo : (nextDesc.anchors?.[0]?.captured_at ?? null);
  }
  if (curOfficialEnd != null && nextBound != null) return Math.min(curOfficialEnd, nextBound);
  return curOfficialEnd ?? nextBound;
}

function makeCycleKey(pool, windowType, startMs, endMs, anchors) {
  const s = startMs ?? anchors?.[0]?.captured_at ?? 0;
  const e = endMs ?? anchors?.[anchors.length - 1]?.captured_at ?? 0;
  return `${pool}:${windowType}:${s}:${e}`;
}

function emptyEstimation() {
  return {
    status: 'no_data',
    originBootstrap: false,
    cycleOriginRefPoolUsd: null,
    totalDeltaPct: 0,
    segmentsUsed: 0,
    windowSpendUsd: 0,
    cycleSpendUsd: 0,
    estimatedPoolUsd: null,
    ciLowUsd: null,
    ciHighUsd: null,
    impliedRemainingUsd: null,
    precisionStepPct: null,
    modelMix: [],
    mixedModelWarning: false,
    calibration: null,
  };
}

export function computeSummaryForPair(
  cacheDb,
  pricingState,
  pool,
  windowType,
  orderedAnchors,
  nowMs = Date.now(),
  optionsOrSpendFn = null
) {
  const opts =
    typeof optionsOrSpendFn === 'function'
      ? { spendFn: optionsOrSpendFn }
      : optionsOrSpendFn || {};
  const spendFn = opts.spendFn || null;
  const accountId = normalizeAccountIdFilter(opts.accountId || 'all');
  const hasCustomOverride = Boolean(spendFn || opts.turnsFn);
  const queryEngine =
    !hasCustomOverride && cacheDb
      ? opts.queryEngine || createScopedQuotaQueryFns(cacheDb, pricingState, accountId)
      : null;
  const turnsFn =
    opts.turnsFn ||
    (queryEngine
      ? queryEngine.getRawTurns
      : !spendFn && cacheDb
        ? (p, s, e) => getPoolTurnsInInterval(cacheDb, p, s, e, accountId)
        : null);
  const preferredAnchor = opts.preferredAnchor || null;
  const quotaCalibMode = opts.quotaCalibMode || 'auto';
  const quotaManualFactors = opts.quotaManualFactors || null;
  const forceSubset = opts.forceSubset || null;
  const forceLevel = opts.forceLevel || null;
  const activeOfficialResets = [
    ...new Set(
      (Array.isArray(opts.officialResetTimes) ? opts.officialResetTimes : [])
        .map((t) => Math.round(Number(t)))
        .filter((t) => Number.isFinite(t) && t > 0 && t <= nowMs)
    ),
  ].sort((a, b) => a - b);

  const sumSpend =
    spendFn ||
    (queryEngine
      ? queryEngine.sumSpendSql
      : (p, s, e, m) => sumPoolSpendInInterval(cacheDb, pricingState, p, s, e, m, accountId));
  const preferSqlAgg = Boolean(queryEngine);
  const firstTurnAfterFn = queryEngine ? queryEngine.firstTurnAfter : null;
  const windowMs = getWindowDurationMs(windowType);
  const descriptors = buildCycleDescriptorsWithResets(orderedAnchors, windowType, activeOfficialResets);

  if (descriptors.length === 0) {
    const trailingOfficial =
      activeOfficialResets.length > 0 ? activeOfficialResets[activeOfficialResets.length - 1] : 0;
    const inferredFloor = Math.max(
      trailingOfficial,
      Number.isFinite(Number(opts.inferredFloorMs)) && Number(opts.inferredFloorMs) > 0
        ? Math.round(Number(opts.inferredFloorMs))
        : 0
    );
    const noAnchor5h =
      windowType === '5h' &&
      opts.allowNoAnchor5hInference &&
      windowMs > 0 &&
      (firstTurnAfterFn || turnsFn)
        ? inferNoAnchor5hCycle(windowMs, pool, pricingState, turnsFn, sumSpend, nowMs, {
            firstTurnAfterFn,
            floorMs: inferredFloor,
          })
        : null;

    if (noAnchor5h?.unbounded) {
      return {
        pool,
        windowType,
        latestAnchor: null,
        inheritableResetAt: null,
        cycleWindowStart: null,
        cycleWindowStartLo: null,
        cycleWindowStartHi: null,
        cycleResetAt: null,
        cycleResetLo: null,
        cycleResetHi: null,
        prevCycleWindowStart: null,
        prevCycleWindowEnd: null,
        resetSource: '',
        resetConflict: false,
        officialResetAt: trailingOfficial > 0 ? trailingOfficial : null,
        cycleInferred: true,
        cycleExpired: false,
        cycleState: 'no_anchor_uncertain',
        cycleSpendUsd: 0,
        preFirstAnchorSpendUsd: 0,
        spendSinceLastUsd: 0,
        projectedRemainingPct: null,
        evenUsePaceRatio: null,
        cycleCount: 0,
        cycles: [],
        currentCycleAnchors: [],
        olderCycleAnchors: [],
        previousCycleEstimation: null,
        estimation: emptyEstimation(),
      };
    }

    if (noAnchor5h) {
      const totalMixUsd = [...noAnchor5h.mixMap.values()].reduce((a, b) => a + b, 0);
      const modelMix = [...noAnchor5h.mixMap.entries()]
        .map(([canonicalId, usd]) => ({
          canonicalId,
          share: totalMixUsd > 0 ? Number((usd / totalMixUsd).toFixed(4)) : 0,
        }))
        .sort((a, b) => b.share - a.share);
      return {
        pool,
        windowType,
        latestAnchor: null,
        inheritableResetAt: null,
        cycleWindowStart: noAnchor5h.inferredStart,
        cycleWindowStartLo: noAnchor5h.inferredStart,
        cycleWindowStartHi: noAnchor5h.inferredStart,
        cycleResetAt: noAnchor5h.inferredEnd,
        cycleResetLo: noAnchor5h.inferredEndEarliest,
        cycleResetHi: noAnchor5h.inferredEndLatest,
        prevCycleWindowStart: null,
        prevCycleWindowEnd: null,
        resetSource: 'inferred',
        resetConflict: false,
        officialResetAt: trailingOfficial > 0 ? trailingOfficial : null,
        cycleInferred: true,
        cycleExpired: false,
        cycleState: 'no_anchor_inferred',
        cycleSpendUsd: noAnchor5h.cycleSpendUsd,
        preFirstAnchorSpendUsd: 0,
        spendSinceLastUsd: noAnchor5h.cycleSpendUsd,
        projectedRemainingPct: null,
        evenUsePaceRatio: null,
        cycleCount: 0,
        cycles: [],
        currentCycleAnchors: [],
        olderCycleAnchors: [],
        previousCycleEstimation: null,
        estimation: {
          ...emptyEstimation(),
          windowSpendUsd: noAnchor5h.cycleSpendUsd,
          cycleSpendUsd: noAnchor5h.cycleSpendUsd,
          modelMix,
          mixedModelWarning: modelMix.length > 1 && (modelMix[0]?.share || 0) < 0.8,
        },
      };
    }

    return {
      pool,
      windowType,
      latestAnchor: null,
      inheritableResetAt: null,
      cycleWindowStart: null,
      cycleWindowStartLo: null,
      cycleWindowStartHi: null,
      cycleResetAt: null,
      cycleResetLo: null,
      cycleResetHi: null,
      prevCycleWindowStart: null,
      prevCycleWindowEnd: null,
      resetSource: '',
      resetConflict: false,
      officialResetAt: null,
      cycleInferred: false,
      cycleExpired: false,
      cycleState: 'no_data',
      cycleSpendUsd: 0,
      preFirstAnchorSpendUsd: 0,
      spendSinceLastUsd: 0,
      projectedRemainingPct: null,
      evenUsePaceRatio: null,
      cycleCount: 0,
      cycles: [],
      currentCycleAnchors: [],
      olderCycleAnchors: [],
      previousCycleEstimation: null,
      estimation: emptyEstimation(),
    };
  }

  // Determine whether the latest recorded cycle has expired at nowMs (naturally or via official reset).
  const latestDesc = descriptors[descriptors.length - 1];
  const latestRowInLatest = latestDesc.anchors[latestDesc.anchors.length - 1];
  const trailingOfficialResetAt =
    activeOfficialResets.length > 0 ? activeOfficialResets[activeOfficialResets.length - 1] : null;
  const endedByOfficialReset =
    trailingOfficialResetAt != null && trailingOfficialResetAt >= latestRowInLatest.captured_at;
  const isLatestExpired =
    endedByOfficialReset ||
    (latestDesc.resetHi != null && nowMs > latestDesc.resetHi) ||
    (latestDesc.resetHi == null &&
      windowMs > 0 &&
      nowMs - latestDesc.anchors[0].captured_at > windowMs + FALLBACK_SPAN_TOL_MS);

  // =========================================================================
  // Path A: Latest recorded cycle has expired -> archive it & infer new cycle
  // =========================================================================
  if (isLatestExpired) {
    const olderCycleAnchors = descriptors
      .flatMap((d) => d.anchors.map((a) => formatAnchor(a, d.endMs)))
      .sort((a, b) => b.capturedAt - a.capturedAt || b.id - a.id);

    const historyCycles = descriptors
      .map((d, idx) => {
        const nextBoundary = getNextCycleBoundaryMs(descriptors, idx);
        const brief = computeCycleBriefAndSpend(
          d,
          pool,
          pricingState,
          turnsFn,
          sumSpend,
          nowMs,
          nextBoundary,
          {
            preferSumSpend: preferSqlAgg,
            prevDesc: idx > 0 ? descriptors[idx - 1] : null,
            windowMs,
            firstTurnAfterFn,
          }
        );
        return {
          key: makeCycleKey(pool, windowType, d.startMs, d.endMs, d.anchors),
          pool,
          windowType,
          startMs: d.startMs ?? d.anchors[0].captured_at,
          startLo: d.startLo,
          startHi: d.startHi,
          endMs: d.endMs ?? d.anchors[d.anchors.length - 1].captured_at,
          resetLo: d.resetLo,
          resetHi: d.resetHi,
          prevCycleStartMs: d.startMs != null && windowMs > 0 ? d.startMs - windowMs : null,
          prevCycleEndMs: d.startMs,
          resetSource: d.resetSource,
          resetConflict: d.resetConflict,
          inferred: false,
          expired: true,
          isCurrent: false,
          anchorIds: [...d.anchors].reverse().map((a) => a.id),
          spendUsd: brief.spendUsd,
          estimationBrief: brief.estimationBrief,
        };
      })
      .reverse();

    const prevBrief = historyCycles[0]?.estimationBrief || null;
    const previousCycleEstimation =
      prevBrief && prevBrief.estimatedPoolUsd != null
        ? {
            estimatedPoolUsd: prevBrief.estimatedPoolUsd,
            status: prevBrief.status,
            totalDeltaPct: prevBrief.totalDeltaPct,
            segmentsUsed: prevBrief.segmentsUsed,
            originBootstrap: Boolean(prevBrief.originBootstrap),
            bootstrapFalsified: Boolean(prevBrief.bootstrapFalsified),
            cycleWindowStart: prevBrief.cycleWindowStart,
            cycleResetAt: prevBrief.cycleResetAt,
            spendUsd: historyCycles[0].spendUsd,
          }
        : null;

    // First-turn-triggered chained inference after reset boundary (natural expiry or official global reset).
    const expiryBoundaryMs = endedByOfficialReset
      ? trailingOfficialResetAt
      : latestDesc.resetHi ?? latestDesc.anchors[0].captured_at + windowMs;
    const rollover = inferRolloverWindow(
      expiryBoundaryMs,
      windowMs,
      pool,
      pricingState,
      turnsFn,
      sumSpend,
      nowMs,
      { firstTurnAfterFn }
    );
    const {
      inferredStart,
      inferredEnd,
      inferredEndEarliest,
      inferredEndLatest,
      multiWindowInferred,
      cycleSpendUsd,
      cycleState,
      mixMap: postMixMap,
    } = rollover;

    const totalMixUsd = [...postMixMap.values()].reduce((a, b) => a + b, 0);
    const modelMix = [...postMixMap.entries()]
      .map(([canonicalId, usd]) => ({
        canonicalId,
        share: totalMixUsd > 0 ? usd / totalMixUsd : 0,
      }))
      .sort((a, b) => b.share - a.share);

    const activeVirtualCycle = {
      key: makeCycleKey(pool, windowType, inferredStart ?? expiryBoundaryMs, inferredEnd ?? nowMs, []),
      pool,
      windowType,
      startMs: inferredStart,
      startLo: inferredStart,
      startHi: inferredStart,
      endMs: inferredEnd,
      resetLo: inferredEndEarliest ?? inferredEnd,
      resetHi: inferredEndLatest ?? inferredEnd,
      prevCycleStartMs: latestDesc.startMs,
      prevCycleEndMs: latestDesc.endMs,
      resetSource: '',
      resetConflict: false,
      inferred: true,
      multiWindowInferred,
      expired: false,
      isCurrent: true,
      anchorIds: [],
      spendUsd: cycleSpendUsd,
      estimationBrief: null,
    };

    const est = emptyEstimation();
    est.windowSpendUsd = cycleSpendUsd;
    est.cycleSpendUsd = cycleSpendUsd;
    est.modelMix = modelMix;

    return {
      pool,
      windowType,
      latestAnchor: formatAnchor(latestRowInLatest, latestDesc.endMs),
      inheritableResetAt: null,
      cycleWindowStart: inferredStart,
      cycleWindowStartLo: inferredStart,
      cycleWindowStartHi: inferredStart,
      cycleResetAt: inferredEnd,
      cycleResetLo: inferredEndEarliest ?? inferredEnd,
      cycleResetHi: inferredEndLatest ?? inferredEnd,
      cycleResetEarliest: inferredEndEarliest,
      cycleResetLatest: inferredEndLatest,
      multiWindowInferred,
      prevCycleWindowStart: latestDesc.startMs,
      prevCycleWindowEnd: latestDesc.endMs,
      resetSource: endedByOfficialReset ? 'official' : '',
      resetConflict: false,
      officialResetAt: endedByOfficialReset ? trailingOfficialResetAt : null,
      cycleInferred: true,
      cycleExpired: true,
      cycleState,
      cycleSpendUsd,
      preFirstAnchorSpendUsd: 0,
      spendSinceLastUsd: cycleSpendUsd,
      projectedRemainingPct: null,
      evenUsePaceRatio: null,
      cycleCount: descriptors.length,
      cycles: [activeVirtualCycle, ...historyCycles],
      currentCycleAnchors: [],
      olderCycleAnchors,
      previousCycleEstimation,
      estimation: est,
    };
  }

  // =========================================================================
  // Path B: Active current cycle
  // =========================================================================
  const currentDesc = latestDesc;
  const olderDescs = descriptors.slice(0, -1);
  const latestCycle = currentDesc.anchors;
  const latestRow = latestCycle[latestCycle.length - 1];

  let cycleResetAt = currentDesc.endMs;
  let cycleResetLo = currentDesc.resetLo;
  let cycleResetHi = currentDesc.resetHi;
  let cycleWindowStart = currentDesc.startMs;
  let cycleWindowStartLo = currentDesc.startLo;
  let cycleWindowStartHi = currentDesc.startHi;
  let cycleInferred = false;
  let cycleResetEarliest = currentDesc.resetLo;
  let cycleResetLatest = currentDesc.resetHi;
  let multiWindowInferred = false;

  // B1 fix: if user logged a new anchor after the previous cycle expired (or an official reset occurred)
  // WITHOUT entering a resetAt, synthesize an inferred cycle boundary from the reset boundary so
  // pre-anchor spend & 100% origin bootstrap are preserved rather than silently lost.
  const prevDesc = olderDescs.length > 0 ? olderDescs[olderDescs.length - 1] : null;
  const prevBoundaryCandidates = [
    prevDesc?.resetHi ?? null,
    prevDesc?.officialResetEndedAt ?? null,
    currentDesc.officialResetStartAt ?? null,
  ].filter((v) => v != null && Number.isFinite(v));
  const prevBoundaryMs = prevBoundaryCandidates.length > 0 ? Math.max(...prevBoundaryCandidates) : null;
  if (cycleWindowStartHi == null && prevBoundaryMs != null && latestCycle[0].captured_at > prevBoundaryMs) {
    const inferred = inferRolloverWindow(
      prevBoundaryMs,
      windowMs,
      pool,
      pricingState,
      turnsFn,
      sumSpend,
      latestCycle[0].captured_at,
      { firstTurnAfterFn }
    );
    const hasActivityOrDrop = inferred.inferredStart != null || latestCycle[0].remaining_pct < 99.995;
    if (hasActivityOrDrop) {
      const inferredStart = inferred.inferredStart ?? prevBoundaryMs;
      const inferredEnd = inferred.inferredEnd ?? (windowMs > 0 ? inferredStart + windowMs : null);
      cycleWindowStart = inferredStart;
      cycleWindowStartLo = prevBoundaryMs;
      cycleWindowStartHi = inferredStart;
      cycleResetAt = inferredEnd;
      cycleResetLo = inferred.inferredEndEarliest ?? inferredEnd;
      cycleResetHi = inferred.inferredEndLatest ?? inferredEnd;
      cycleResetEarliest = inferred.inferredEndEarliest ?? inferredEnd;
      cycleResetLatest = inferred.inferredEndLatest ?? inferredEnd;
      multiWindowInferred = inferred.multiWindowInferred;
      cycleInferred = true;
    }
  }

  const prevCycleWindowStart =
    cycleWindowStart != null && windowMs > 0 ? cycleWindowStart - windowMs : null;
  const prevCycleWindowEnd = cycleWindowStart;

  const latestAnchor = formatAnchor(latestRow, cycleResetAt);
  const currentCycleAnchors = [...latestCycle].reverse().map((a) => formatAnchor(a, cycleResetAt));
  const olderCycleAnchors = olderDescs
    .flatMap((d) => d.anchors.map((a) => formatAnchor(a, d.endMs)))
    .sort((a, b) => b.capturedAt - a.capturedAt || b.id - a.id);

  const modelSpendMap = new Map();
  const rawSegments = [];
  const endMs = cycleResetHi != null && nowMs > cycleResetHi ? cycleResetHi : nowMs;

  // For the single active current cycle (at most 5h or 7d), fetch raw turns in ONE span-clipped query
  // covering (latestCycle[0].captured_at, max(latestRow.captured_at, endMs)] and binary-slice in memory
  // so calibrateQuotaCycle receives bit-for-bit identical rawSegments + tailTurns without per-anchor SQL loops.
  let activeSliceFn = null;
  if (preferSqlAgg && turnsFn) {
    const activeStartExcl = latestCycle[0].captured_at;
    const activeEndIncl = Math.max(latestRow.captured_at, endMs);
    if (activeEndIncl > activeStartExcl) {
      const batchTurns = turnsFn(pool, activeStartExcl, activeEndIncl) || [];
      const tsArr = batchTurns.map((t) => Number(t.completed_at_ms ?? t.created_at_ms ?? 0));
      activeSliceFn = (s, e) => sliceSortedTurnsRange(batchTurns, tsArr, s, e);
    } else {
      activeSliceFn = () => [];
    }
  }

  for (let i = 1; i < latestCycle.length; i++) {
    const a0 = latestCycle[i - 1];
    const a1 = latestCycle[i];
    if (a1.captured_at < a0.captured_at) continue;
    const deltaU = (a0.remaining_pct - a1.remaining_pct) / 100;

    let turns = [];
    let spendUsd = 0;
    if (a1.captured_at > a0.captured_at) {
      if (activeSliceFn) {
        turns = activeSliceFn(a0.captured_at, a1.captured_at);
        spendUsd = sumTurnsSpend(turns, pricingState, modelSpendMap);
      } else if (turnsFn) {
        turns = turnsFn(pool, a0.captured_at, a1.captured_at) || [];
        spendUsd = sumTurnsSpend(turns, pricingState, modelSpendMap);
      } else {
        spendUsd = sumSpend(pool, a0.captured_at, a1.captured_at, modelSpendMap);
      }
    }
    const qK = Math.max(a0.precision_step, a1.precision_step) / 100;
    rawSegments.push({
      startAt: a0.captured_at,
      endAt: a1.captured_at,
      startPct: a0.remaining_pct,
      endPct: a1.remaining_pct,
      startPrecisionStep: a0.precision_step,
      endPrecisionStep: a1.precision_step,
      spendUsd,
      deltaU,
      qK,
      turns,
    });
  }

  // Conservative pre-first-anchor spend [preStart, a0.captured_at] when cycle start is known.
  // When cycleInferred is true, cycleWindowStart is the first turn's exact timestamp, so subtract 1ms
  // so strict-exclusive start (> preStart) still includes that triggering first turn.
  const preModelMap = new Map();
  let preFirstAnchorSpendUsd = 0;
  if (cycleWindowStartHi != null) {
    const rawPreStart = cycleInferred ? cycleWindowStartHi - 1 : cycleWindowStartHi;
    const preStart = Math.min(rawPreStart, latestCycle[0].captured_at);
    if (latestCycle[0].captured_at > preStart) {
      if (preferSqlAgg) {
        preFirstAnchorSpendUsd = sumSpend(pool, preStart, latestCycle[0].captured_at, preModelMap);
      } else if (turnsFn) {
        const preTurns = turnsFn(pool, preStart, latestCycle[0].captured_at) || [];
        preFirstAnchorSpendUsd = sumTurnsSpend(preTurns, pricingState, preModelMap);
      } else {
        preFirstAnchorSpendUsd = sumSpend(pool, preStart, latestCycle[0].captured_at, preModelMap);
      }
    }
  }

  const tailModelMap = new Map();
  let tailTurns = [];
  let spendSinceLastUsd = 0;
  if (endMs > latestRow.captured_at) {
    if (activeSliceFn) {
      tailTurns = activeSliceFn(latestRow.captured_at, endMs);
      spendSinceLastUsd = sumTurnsSpend(tailTurns, pricingState, tailModelMap);
    } else if (turnsFn) {
      tailTurns = turnsFn(pool, latestRow.captured_at, endMs) || [];
      spendSinceLastUsd = sumTurnsSpend(tailTurns, pricingState, tailModelMap);
    } else {
      spendSinceLastUsd = sumSpend(pool, latestRow.captured_at, endMs, tailModelMap);
    }
  }

  const sumC = rawSegments.reduce((acc, s) => acc + s.spendUsd, 0);
  const sumDeltaU =
    latestCycle.length >= 2
      ? (latestCycle[0].remaining_pct - latestRow.remaining_pct) / 100
      : 0;
  const windowSpendUsd = sumC + spendSinceLastUsd;
  const cycleSpendUsd = preFirstAnchorSpendUsd + sumC + spendSinceLastUsd;

  const qEff =
    rawSegments.length > 0
      ? Math.max(...rawSegments.map((s) => s.qK))
      : latestRow.precision_step / 100;
  const precisionStepPct = Number((qEff * 100).toFixed(4));

  const minThreshold = qEff <= 0.00015 ? 0.002 : qEff <= 0.0015 ? 0.005 : 0.02;
  const highThreshold = qEff <= 0.00015 ? 0.01 : qEff <= 0.0015 ? 0.02 : 0.05;

  const calRaw = calibrateQuotaCycle({
    pool,
    windowType,
    pricingState,
    rawSegments,
    tailTurns,
    preferredAnchor,
    quotaCalibMode,
    quotaManualFactors,
    forceSubset,
    forceLevel,
    qEff,
    fallbackPooled: { sumC, sumDeltaU },
  });
  const activeMeta = calRaw.activeMeta;
  const calibration = {
    mode: calRaw.mode,
    recommendedSubset: calRaw.recommendedSubset,
    activeSubset: calRaw.activeSubset,
    activeFactors: calRaw.activeFactors,
    anchorModel: calRaw.anchorModel,
    anchorSource: calRaw.anchorSource,
    availableAnchorModels: calRaw.availableAnchorModels,
    promoIdentifiable: calRaw.promoIdentifiable,
    promoAssumption: calRaw.promoAssumption,
    rawSegmentsCount: calRaw.rawSegmentsCount,
    segmentsCount: calRaw.segmentsCount,
    coalescedCount: calRaw.coalescedCount,
    reboundMergedCount: calRaw.reboundMergedCount,
    huberDownweightedCount: calRaw.huberDownweightedCount,
    factors: calRaw.factors,
    subsets: calRaw.subsets,
  };

  let estimatedPoolUsd = null;
  let ciLowUsd = null;
  let ciHighUsd = null;
  let impliedRemainingUsd = null;
  let projectedRemainingPct = null;
  let tailEffectiveUsd = null;
  let status = 'calibrating';
  let originBootstrap = false;
  let totalDeltaPct = Math.max(0, Number((sumDeltaU * 100).toFixed(4)));
  let segmentsUsed =
    calRaw.segmentsCount > 0 ? calRaw.segmentsCount : rawSegments.filter((s) => s.deltaU > 0).length;

  const hasValidDifferential =
    (calRaw.segmentsCount > 0 || (sumDeltaU > 0 && sumC > 0)) &&
    sumDeltaU >= minThreshold &&
    sumC > 0 &&
    activeMeta.equivalentMixPoolUsd != null &&
    activeMeta.anchorPoolUsd != null &&
    activeMeta.anchorPoolUsd > 0;

  const bootDeltaU =
    cycleWindowStartHi != null && latestRow.remaining_pct < 100
      ? (100 - latestRow.remaining_pct) / 100
      : 0;
  const bootSpendUsd = preFirstAnchorSpendUsd + sumC;
  const cycleOriginRefPoolUsd =
    bootDeltaU >= minThreshold && bootSpendUsd > 0 ? bootSpendUsd / bootDeltaU : null;

  if (hasValidDifferential) {
    const activeEquiv = activeMeta.equivalentMixPoolUsd;
    const activeAnchor = activeMeta.anchorPoolUsd;
    const tailWeighted = activeMeta.tailWeightedUsd ?? spendSinceLastUsd;
    estimatedPoolUsd = activeEquiv;

    // Unified log-scale 95% CI across ALL subsets (base + M/C/O):
    // combines full Delta Method covariance-aware seBetaMix with telescoping quantization floor
    // and empirical Bayes pseudo-df Student-t critical value t_{0.975, nu0 + dof}.
    const betaMix = 1 / activeEquiv;
    const clusterCount = Math.max(1, activeMeta.segmentClusterCount || 1);
    const diffRawScale = Math.max(1e-9, sumC > 0 ? sumC : activeMeta.sumCycleRaw || 1);
    const seQuantFloor = (Math.sqrt(clusterCount / 6) * qEff) / diffRawScale;
    const seStat =
      activeMeta.seBetaMix != null && activeMeta.seBetaMix > 0
        ? activeMeta.seBetaMix
        : activeMeta.seBeta != null && activeMeta.seBeta > 0
          ? activeMeta.seBeta * (activeAnchor / activeEquiv)
          : 0;
    const seEff = Math.max(seStat, seQuantFloor);
    // Fallback to prior t_{0.975, nu0=4} (2.7764) when N=0 fallbackPooled is used
    const tCrit =
      activeMeta.tCrit != null && Number.isFinite(activeMeta.tCrit) && activeMeta.tCrit > 0
        ? activeMeta.tCrit
        : 2.7764;
    const relMargin = tCrit * (seEff / betaMix);
    const rawLow = activeEquiv * Math.exp(-relMargin);
    const rawHigh = activeEquiv * Math.exp(relMargin);
    ciLowUsd = Number.isFinite(rawLow) && rawLow > 0 ? rawLow : 0;
    ciHighUsd = Number.isFinite(rawHigh) ? rawHigh : null;

    status = sumDeltaU >= highThreshold ? 'ok' : 'low_confidence';

    projectedRemainingPct = Math.max(
      0,
      Math.min(100, latestRow.remaining_pct - (tailWeighted / activeAnchor) * 100)
    );
    projectedRemainingPct = Math.round(projectedRemainingPct * 100) / 100;
    tailEffectiveUsd = Math.max(0, tailWeighted * (activeEquiv / activeAnchor));
    impliedRemainingUsd = activeEquiv * (projectedRemainingPct / 100);
  } else if (cycleOriginRefPoolUsd != null) {
    // Origin bootstrap fallback (single anchor OR multi-anchor before real Δu reaches minThreshold).
    // Cross-device spend before a0 creates one-sided downward bias, so ciHighUsd stays open (null).
    originBootstrap = true;
    estimatedPoolUsd = cycleOriginRefPoolUsd;
    const err95 = 0.776 * (latestRow.precision_step / 100);
    ciLowUsd = estimatedPoolUsd * (bootDeltaU / (bootDeltaU + err95));
    ciHighUsd = null;
    status = 'low_confidence';
    totalDeltaPct = Number((bootDeltaU * 100).toFixed(4));
    segmentsUsed = 1;
    projectedRemainingPct = Math.max(
      0,
      Math.min(100, latestRow.remaining_pct - (spendSinceLastUsd / estimatedPoolUsd) * 100)
    );
    projectedRemainingPct = Math.round(projectedRemainingPct * 100) / 100;
    tailEffectiveUsd = Math.max(0, spendSinceLastUsd);
    impliedRemainingUsd = estimatedPoolUsd * (projectedRemainingPct / 100);
  } else if (
    sumDeltaU > 0 &&
    sumC > 0 &&
    activeMeta.equivalentMixPoolUsd != null &&
    activeMeta.anchorPoolUsd != null &&
    activeMeta.anchorPoolUsd > 0
  ) {
    // Below minThreshold calibrating preview (matches pre-v1.6 behavior when no cycleStart known).
    estimatedPoolUsd = activeMeta.equivalentMixPoolUsd;
    status = 'calibrating';
    const tailWeighted = activeMeta.tailWeightedUsd ?? spendSinceLastUsd;
    projectedRemainingPct = Math.max(
      0,
      Math.min(100, latestRow.remaining_pct - (tailWeighted / activeMeta.anchorPoolUsd) * 100)
    );
    projectedRemainingPct = Math.round(projectedRemainingPct * 100) / 100;
    tailEffectiveUsd = Math.max(
      0,
      tailWeighted * (activeMeta.equivalentMixPoolUsd / activeMeta.anchorPoolUsd)
    );
    impliedRemainingUsd = estimatedPoolUsd * (projectedRemainingPct / 100);
  }

  // Merge model mix: prefer differential segments, else combine pre-first-anchor + tail turns.
  const mixSourceMap = new Map();
  if (modelSpendMap.size > 0 && !originBootstrap) {
    for (const [k, v] of modelSpendMap) mixSourceMap.set(k, v);
  } else {
    for (const [k, v] of preModelMap) mixSourceMap.set(k, (mixSourceMap.get(k) || 0) + v);
    for (const [k, v] of modelSpendMap) mixSourceMap.set(k, (mixSourceMap.get(k) || 0) + v);
    for (const [k, v] of tailModelMap) mixSourceMap.set(k, (mixSourceMap.get(k) || 0) + v);
  }
  const totalMixUsd = [...mixSourceMap.values()].reduce((a, b) => a + b, 0);
  const modelMix = [...mixSourceMap.entries()]
    .map(([canonicalId, usd]) => ({
      canonicalId,
      share: totalMixUsd > 0 ? usd / totalMixUsd : 0,
    }))
    .sort((a, b) => b.share - a.share);

  // Flag mixed-model variance only when staying at uncalibrated base and segment rates diverge >35%.
  let mixedModelWarning = false;
  const hasMultipleModels = modelMix.filter((m) => m.share >= 0.1).length >= 2;
  if (!originBootstrap && calibration.activeSubset === 'base' && hasMultipleModels && estimatedPoolUsd != null) {
    const meaningfulSegRates = (activeMeta.segmentFits || [])
      .filter((s) => s.observedPp >= Math.max(0.2, precisionStepPct * 2) && s.spendUsd > 0)
      .map((s) => s.spendUsd / (s.observedPp / 100));
    if (meaningfulSegRates.length >= 2) {
      const minR = Math.min(...meaningfulSegRates);
      const maxR = Math.max(...meaningfulSegRates);
      if ((maxR - minR) / estimatedPoolUsd > 0.35) {
        mixedModelWarning = true;
      }
    }
  }

  let evenUsePaceRatio = null;
  if (cycleResetAt != null && cycleResetAt > nowMs && windowMs > 0 && cycleWindowStart != null) {
    const remainingMs = cycleResetAt - nowMs;
    if (remainingMs <= windowMs + HOUR_MS) {
      const elapsedFrac = Math.max(0.01, Math.min(1, (nowMs - cycleWindowStart) / windowMs));
      const currentRem = projectedRemainingPct !== null ? projectedRemainingPct : latestRow.remaining_pct;
      const usedFrac = Math.max(0, Math.min(1, (100 - currentRem) / 100));
      evenUsePaceRatio = usedFrac / elapsedFrac;
    }
  }

  const inheritableResetAt =
    cycleResetAt != null && (cycleResetHi ?? cycleResetAt) > nowMs ? cycleResetAt : null;

  // Build structured cycles array (current first, then historical newest first).
  const currentCycleEntry = {
    key: makeCycleKey(pool, windowType, cycleWindowStart, cycleResetAt, latestCycle),
    pool,
    windowType,
    startMs: cycleWindowStart ?? latestCycle[0].captured_at,
    startLo: cycleWindowStartLo,
    startHi: cycleWindowStartHi,
    endMs: cycleResetAt ?? latestRow.captured_at,
    resetLo: cycleResetLo,
    resetHi: cycleResetHi,
    prevCycleStartMs: prevCycleWindowStart,
    prevCycleEndMs: prevCycleWindowEnd,
    resetSource: currentDesc.resetSource,
    resetConflict: currentDesc.resetConflict,
    inferred: cycleInferred,
    multiWindowInferred,
    expired: false,
    isCurrent: true,
    anchorIds: [...latestCycle].reverse().map((a) => a.id),
    spendUsd: cycleSpendUsd,
    estimationBrief: {
      status,
      estimatedPoolUsd,
      totalDeltaPct,
      segmentsUsed,
      originBootstrap,
      precisionStepPct,
    },
  };

  const olderCycleEntries = olderDescs
    .map((d, idx) => {
      const nextBoundary = getNextCycleBoundaryMs(descriptors, idx);
      const brief = computeCycleBriefAndSpend(
        d,
        pool,
        pricingState,
        turnsFn,
        sumSpend,
        nowMs,
        nextBoundary,
        {
          preferSumSpend: preferSqlAgg,
          prevDesc: idx > 0 ? descriptors[idx - 1] : null,
          windowMs,
          firstTurnAfterFn,
        }
      );
      return {
        key: makeCycleKey(pool, windowType, d.startMs, d.endMs, d.anchors),
        pool,
        windowType,
        startMs: d.startMs ?? d.anchors[0].captured_at,
        startLo: d.startLo,
        startHi: d.startHi,
        endMs: d.endMs ?? d.anchors[d.anchors.length - 1].captured_at,
        resetLo: d.resetLo,
        resetHi: d.resetHi,
        prevCycleStartMs: d.startMs != null && windowMs > 0 ? d.startMs - windowMs : null,
        prevCycleEndMs: d.startMs,
        resetSource: d.resetSource,
        resetConflict: d.resetConflict,
        inferred: false,
        expired: true,
        isCurrent: false,
        anchorIds: [...d.anchors].reverse().map((a) => a.id),
        spendUsd: brief.spendUsd,
        estimationBrief: brief.estimationBrief,
      };
    })
    .reverse();

  const prevEstBrief = olderCycleEntries[0]?.estimationBrief || null;
  const previousCycleEstimation =
    prevEstBrief && prevEstBrief.estimatedPoolUsd != null
      ? {
          estimatedPoolUsd: prevEstBrief.estimatedPoolUsd,
          status: prevEstBrief.status,
          totalDeltaPct: prevEstBrief.totalDeltaPct,
          segmentsUsed: prevEstBrief.segmentsUsed,
          originBootstrap: Boolean(prevEstBrief.originBootstrap),
          bootstrapFalsified: Boolean(prevEstBrief.bootstrapFalsified),
          cycleWindowStart: prevEstBrief.cycleWindowStart,
          cycleResetAt: prevEstBrief.cycleResetAt,
          spendUsd: olderCycleEntries[0].spendUsd,
        }
      : null;

  const summaryOut = {
    pool,
    windowType,
    latestAnchor,
    inheritableResetAt: cycleInferred ? null : inheritableResetAt,
    cycleWindowStart,
    cycleWindowStartLo,
    cycleWindowStartHi,
    cycleResetAt,
    cycleResetLo,
    cycleResetHi,
    cycleResetEarliest,
    cycleResetLatest,
    multiWindowInferred,
    prevCycleWindowStart,
    prevCycleWindowEnd,
    resetSource: currentDesc.resetSource,
    resetConflict: currentDesc.resetConflict,
    officialResetAt: currentDesc.officialResetStartAt ?? null,
    cycleInferred,
    cycleExpired: false,
    cycleState: 'active',
    cycleSpendUsd,
    preFirstAnchorSpendUsd,
    spendSinceLastUsd,
    projectedRemainingPct,
    evenUsePaceRatio,
    cycleCount: descriptors.length,
    cycles: [currentCycleEntry, ...olderCycleEntries],
    currentCycleAnchors,
    olderCycleAnchors,
    previousCycleEstimation,
    estimation: {
      status,
      originBootstrap,
      cycleOriginRefPoolUsd: originBootstrap ? null : cycleOriginRefPoolUsd,
      totalDeltaPct,
      segmentsUsed,
      windowSpendUsd,
      cycleSpendUsd,
      estimatedPoolUsd,
      ciLowUsd,
      ciHighUsd,
      impliedRemainingUsd,
      precisionStepPct,
      modelMix,
      mixedModelWarning,
      calibration,
    },
  };
  if (tailEffectiveUsd != null && Number.isFinite(tailEffectiveUsd)) {
    tailEffectiveUsdBySummary.set(summaryOut, tailEffectiveUsd);
  }
  return summaryOut;
}

const PAIR_TOL_MS = 2 * MIN_MS;
const APPROX_PAIR_THRESHOLD_MS = 5 * SEC_MS;
const MIN_5H_7D_RATIO = 0.01;
const MAX_5H_7D_RATIO = 0.95;

function matchOrderedAnchorsComponent(comp5, comp7) {
  const m = comp5.length;
  const n = comp7.length;
  if (m === 0 || n === 0) return [];

  // Fallback to O(m + n) monotone two-pointer if a synthetic component is huge
  if (m * n > 4096) {
    const out = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      const t5 = Number(comp5[i].captured_at);
      const t7 = Number(comp7[j].captured_at);
      const dt = Math.abs(t5 - t7);
      if (dt <= PAIR_TOL_MS) {
        out.push({ a5: comp5[i], a7: comp7[j], dt });
        i++;
        j++;
      } else if (t5 < t7) {
        i++;
      } else {
        j++;
      }
    }
    return out;
  }

  // Exact monotone DP maximizing (matchedCount, exactBatchCount, -totalDt)
  const stride = n + 1;
  const total = (m + 1) * stride;
  const cnt = new Int32Array(total);
  const ex = new Int32Array(total);
  const cost = new Float64Array(total);
  const choice = new Uint8Array(total); // 0=skip5, 1=skip7, 2=match

  const isBetter = (c1, e1, d1, c2, e2, d2) => {
    if (c1 !== c2) return c1 > c2;
    if (e1 !== e2) return e1 > e2;
    return d1 < d2;
  };

  for (let i = 1; i <= m; i++) {
    const a5 = comp5[i - 1];
    const t5 = Number(a5.captured_at);
    const src5 = normalizeAnchorSource(a5.anchor_source ?? a5.anchorSource);
    for (let j = 1; j <= n; j++) {
      const a7 = comp7[j - 1];
      const idx = i * stride + j;
      const upIdx = (i - 1) * stride + j;
      const leftIdx = i * stride + (j - 1);

      let bestC = cnt[upIdx];
      let bestE = ex[upIdx];
      let bestD = cost[upIdx];
      let bestCh = 0;

      if (isBetter(cnt[leftIdx], ex[leftIdx], cost[leftIdx], bestC, bestE, bestD)) {
        bestC = cnt[leftIdx];
        bestE = ex[leftIdx];
        bestD = cost[leftIdx];
        bestCh = 1;
      }

      const dt = Math.abs(t5 - Number(a7.captured_at));
      if (dt <= PAIR_TOL_MS) {
        const diagIdx = (i - 1) * stride + (j - 1);
        const src7 = normalizeAnchorSource(a7.anchor_source ?? a7.anchorSource);
        const exactBonus = dt === 0 && src5 === src7 ? 1 : 0;
        const mc = cnt[diagIdx] + 1;
        const me = ex[diagIdx] + exactBonus;
        const md = cost[diagIdx] + dt;
        if (isBetter(mc, me, md, bestC, bestE, bestD)) {
          bestC = mc;
          bestE = me;
          bestD = md;
          bestCh = 2;
        }
      }

      cnt[idx] = bestC;
      ex[idx] = bestE;
      cost[idx] = bestD;
      choice[idx] = bestCh;
    }
  }

  const out = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    const ch = choice[i * stride + j];
    if (ch === 2) {
      const a5 = comp5[i - 1];
      const a7 = comp7[j - 1];
      out.push({ a5, a7, dt: Math.abs(Number(a5.captured_at) - Number(a7.captured_at)) });
      i--;
      j--;
    } else if (ch === 1) {
      j--;
    } else {
      i--;
    }
  }
  out.reverse();
  return out;
}

function buildAnchorCycleKeyMap(cycles) {
  const map = new Map();
  for (const c of cycles || []) {
    if (!c?.key || !Array.isArray(c.anchorIds)) continue;
    for (const id of c.anchorIds) {
      map.set(id, c.key);
    }
  }
  return map;
}

/**
 * Compute the pricing-free 5h/7d pool size ratio r = P_5h / P_7d = Δu_7d / Δu_5h
 * by pairing co-captured 5h and 7d anchors within identical (cycle5h, cycle7d) windows.
 */
export function compute5hTo7dRatio(
  rows5h,
  rows7d,
  { cycles5h = [], cycles7d = [], manualRatio = null } = {}
) {
  const cleanManual =
    manualRatio !== null &&
    manualRatio !== undefined &&
    Number.isFinite(Number(manualRatio)) &&
    Number(manualRatio) >= MIN_5H_7D_RATIO &&
    Number(manualRatio) <= 1.0
      ? Math.round(Number(manualRatio) * 10000) / 10000
      : null;

  const list5 = Array.isArray(rows5h) ? rows5h : [];
  const list7 = Array.isArray(rows7d) ? rows7d : [];
  const cyc5Map = buildAnchorCycleKeyMap(cycles5h);
  const cyc7Map = buildAnchorCycleKeyMap(cycles7d);

  // Filter strictly to cycle-assigned anchors, then split into connected time components (> PAIR_TOL_MS)
  // and run exact order-preserving DP (max matches -> exact same-batch priority -> min total time gap).
  const valid5 = list5
    .filter((a) => cyc5Map.has(a.id))
    .sort((a, b) => (Number(a.captured_at) - Number(b.captured_at)) || ((a.id || 0) - (b.id || 0)));
  const valid7 = list7
    .filter((a) => cyc7Map.has(a.id))
    .sort((a, b) => (Number(a.captured_at) - Number(b.captured_at)) || ((a.id || 0) - (b.id || 0)));

  const matched = [];
  let i5 = 0;
  let i7 = 0;
  let comp5 = [];
  let comp7 = [];
  let prevTs = null;

  const flushComponent = () => {
    if (comp5.length > 0 && comp7.length > 0) {
      const compMatches = matchOrderedAnchorsComponent(comp5, comp7);
      for (const { a5, a7, dt } of compMatches) {
        const ck5 = cyc5Map.get(a5.id);
        const ck7 = cyc7Map.get(a7.id);
        if (!ck5 || !ck7) continue;
        matched.push({
          ts: Math.round((Number(a5.captured_at) + Number(a7.captured_at)) / 2),
          dt,
          approximate: dt > APPROX_PAIR_THRESHOLD_MS,
          ck5,
          ck7,
          rem5: Number(a5.remaining_pct),
          rem7: Number(a7.remaining_pct),
          step5: Number(a5.precision_step || 1),
          step7: Number(a7.precision_step || 1),
        });
      }
    }
    comp5 = [];
    comp7 = [];
  };

  while (i5 < valid5.length || i7 < valid7.length) {
    const take5 =
      i7 >= valid7.length ||
      (i5 < valid5.length && Number(valid5[i5].captured_at) <= Number(valid7[i7].captured_at));
    const row = take5 ? valid5[i5++] : valid7[i7++];
    const ts = Number(row.captured_at);
    if (prevTs != null && ts - prevTs > PAIR_TOL_MS) {
      flushComponent();
    }
    if (take5) comp5.push(row);
    else comp7.push(row);
    prevTs = ts;
  }
  flushComponent();
  matched.sort((a, b) => a.ts - b.ts);

  // Group by identical (ck5, ck7), split on rebounds, and telescope first -> last per monotonic run.
  const groups = new Map();
  for (const pt of matched) {
    const gKey = `${pt.ck5}||${pt.ck7}`;
    if (!groups.has(gKey)) groups.set(gKey, []);
    groups.get(gKey).push(pt);
  }

  const pairs = [];
  let sumD5 = 0;
  let sumD7 = 0;

  for (const pts of groups.values()) {
    if (pts.length < 2) continue;
    // Split into monotonic runs if either window rebounded unexpectedly
    const runs = [[pts[0]]];
    for (let k = 1; k < pts.length; k++) {
      const prev = pts[k - 1];
      const cur = pts[k];
      const reb5 = Math.max(2.0, 2 * Math.max(prev.step5, cur.step5));
      const reb7 = Math.max(2.0, 2 * Math.max(prev.step7, cur.step7));
      if (cur.rem5 > prev.rem5 + reb5 || cur.rem7 > prev.rem7 + reb7) {
        runs.push([cur]);
      } else {
        runs[runs.length - 1].push(cur);
      }
    }

    for (const run of runs) {
      if (run.length < 2) continue;
      const first = run[0];
      const last = run[run.length - 1];
      const d5 = (first.rem5 - last.rem5) / 100;
      const d7 = (first.rem7 - last.rem7) / 100;
      const q5 = Math.max(first.step5, last.step5) / 100;
      const q7 = Math.max(first.step7, last.step7) / 100;
      if (d5 < Math.max(2 * q5, 0.005) || d7 < Math.max(1.5 * q7, 0.001)) continue;
      const r = d7 / d5;
      if (!Number.isFinite(r) || r < MIN_5H_7D_RATIO || r > MAX_5H_7D_RATIO) continue;
      pairs.push({
        startAt: first.ts,
        endAt: last.ts,
        delta5hPct: Number((d5 * 100).toFixed(2)),
        delta7dPct: Number((d7 * 100).toFixed(2)),
        ratio: Math.round(r * 10000) / 10000,
        approximate: Boolean(first.approximate || last.approximate),
      });
      sumD5 += d5;
      sumD7 += d7;
    }
  }

  let observedRatio = null;
  if (pairs.length > 0 && sumD5 > 0 && sumD7 > 0) {
    const pooled = sumD7 / sumD5;
    if (Number.isFinite(pooled) && pooled >= MIN_5H_7D_RATIO && pooled <= MAX_5H_7D_RATIO) {
      observedRatio = Math.round(pooled * 10000) / 10000;
    }
  }

  let confidence = 'none';
  if (observedRatio != null) {
    if (pairs.length >= 2 && sumD5 >= 0.1) confidence = 'high';
    else if (sumD5 >= 0.03) confidence = 'medium';
    else confidence = 'low';
  }

  const ratio = cleanManual ?? observedRatio;
  const source = cleanManual != null ? 'manual' : observedRatio != null ? 'observed' : 'none';

  return {
    ratio,
    observedRatio,
    manualRatio: cleanManual,
    source,
    pairCount: pairs.length,
    sumDelta5hPct: Number((sumD5 * 100).toFixed(2)),
    sumDelta7dPct: Number((sumD7 * 100).toFixed(2)),
    confidence,
    hasApproximatePairs: pairs.some((p) => p.approximate),
    pairs,
  };
}

/**
 * Link a pool's 7d and 5h summaries using the cross-window ratio r = P_5h / P_7d,
 * reusing 7d calibrated M/C/O weights to project 5h real-time remaining budget
 * and identifying which window (5h vs 7d) is currently the binding constraint.
 */
export function linkPool5hAnd7d(
  sum7d,
  sum5h,
  {
    rows5h = [],
    rows7d = [],
    cacheDb = null,
    pricingState = null,
    turnsFn = null,
    manualRatio = null,
    accountId = 'all',
    nowMs = Date.now(),
  } = {}
) {
  if (!sum7d || !sum5h) return null;
  const pool = sum7d.pool;
  const rInfo = compute5hTo7dRatio(rows5h, rows7d, {
    cycles5h: sum5h.cycles || [],
    cycles7d: sum7d.cycles || [],
    manualRatio,
  });

  const est7dEquiv = !sum7d.cycleExpired
    ? sum7d.estimation?.estimatedPoolUsd ?? null
    : sum7d.previousCycleEstimation?.estimatedPoolUsd ?? null;
  const activeCalib7d =
    !sum7d.cycleExpired && !sum7d.estimation?.originBootstrap
      ? sum7d.estimation?.calibration || null
      : null;
  const activeSub7d = activeCalib7d?.subsets?.[activeCalib7d?.activeSubset || 'base'] || null;
  const est7dAnchor =
    activeSub7d?.anchorPoolUsd != null && activeSub7d.anchorPoolUsd > 0
      ? activeSub7d.anchorPoolUsd
      : est7dEquiv;

  let effectiveRatio = rInfo.ratio;
  let source = rInfo.source;
  let independentRatio = null;
  const est5hOwn = !sum5h.cycleExpired
    ? sum5h.estimation?.estimatedPoolUsd ?? null
    : sum5h.previousCycleEstimation?.estimatedPoolUsd ?? null;

  if (est7dEquiv != null && est7dEquiv > 0 && est5hOwn != null && est5hOwn > 0) {
    const ind = est5hOwn / est7dEquiv;
    if (Number.isFinite(ind) && ind >= MIN_5H_7D_RATIO && ind <= MAX_5H_7D_RATIO) {
      independentRatio = Math.round(ind * 10000) / 10000;
      if (effectiveRatio == null) {
        effectiveRatio = independentRatio;
        source = 'independent';
      }
    }
  }

  const derived5hPoolUsd =
    effectiveRatio != null && est7dEquiv != null && est7dEquiv > 0
      ? Math.round(effectiveRatio * est7dEquiv * 100) / 100
      : null;
  const derived5hAnchorPoolUsd =
    effectiveRatio != null && est7dAnchor != null && est7dAnchor > 0
      ? effectiveRatio * est7dAnchor
      : null;

  const getTurns =
    turnsFn ||
    (cacheDb ? (p, s, e) => getPoolTurnsInInterval(cacheDb, p, s, e, accountId) : null);

  let used7dWeights = false;

  // Enhance 5h real-time projection using derived5hPoolUsd + 7d calibrated M/C/O weights
  if (derived5hPoolUsd != null && derived5hAnchorPoolUsd != null && derived5hAnchorPoolUsd > 0) {
    const has7dDerivedBasis = source === 'manual' || source === 'observed';
    if (!sum5h.cycleExpired && sum5h.latestAnchor != null) {
      const shouldAdopt =
        source === 'manual' ||
        (has7dDerivedBasis &&
          (sum5h.estimation?.status !== 'ok' || Boolean(sum5h.estimation?.originBootstrap)));
      if (shouldAdopt) {
        const latestCap = Number(sum5h.latestAnchor.capturedAt ?? sum5h.latestAnchor.captured_at ?? 0);
        const endMs =
          sum5h.cycleResetHi != null && nowMs > sum5h.cycleResetHi ? sum5h.cycleResetHi : nowMs;
        let tailWeighted = sum5h.spendSinceLastUsd || 0;
        if (endMs > latestCap && getTurns && activeCalib7d) {
          const tailTurns = getTurns(pool, latestCap, endMs) || [];
          const evalRes = evaluateCalibrationWeightedSpend(tailTurns, pricingState, activeCalib7d);
          tailWeighted = evalRes.weightedUsd;
          used7dWeights = Boolean(evalRes.usedWeights);
        }
        const baseRem = Number(sum5h.latestAnchor.remainingPct ?? sum5h.latestAnchor.remaining_pct ?? 0);
        const projRem = Math.max(
          0,
          Math.min(100, baseRem - (tailWeighted / derived5hAnchorPoolUsd) * 100)
        );
        const roundedProj = Math.round(projRem * 100) / 100;
        sum5h.projectedRemainingPct = roundedProj;
        if (!sum5h.estimation) sum5h.estimation = emptyEstimation();
        sum5h.estimation.estimatedPoolUsd = derived5hPoolUsd;
        sum5h.estimation.impliedRemainingUsd = derived5hPoolUsd * (roundedProj / 100);
        sum5h.estimation.derivedFrom7d = true;
        sum5h.estimation.originBootstrap = false;
        const ci7Low = !sum7d.cycleExpired ? sum7d.estimation?.ciLowUsd : null;
        const ci7High = !sum7d.cycleExpired ? sum7d.estimation?.ciHighUsd : null;
        sum5h.estimation.ciLowUsd =
          ci7Low != null && Number.isFinite(ci7Low) ? Math.round(effectiveRatio * ci7Low * 100) / 100 : null;
        sum5h.estimation.ciHighUsd =
          ci7High != null && Number.isFinite(ci7High) ? Math.round(effectiveRatio * ci7High * 100) / 100 : null;
        sum5h.estimation.status =
          !sum7d.cycleExpired &&
          sum7d.estimation?.status === 'ok' &&
          (source === 'manual' || rInfo.confidence !== 'low')
            ? 'ok'
            : 'low_confidence';

        // Refresh 5h pace ratio using the newly projected remaining %
        const winMs5h = WINDOW_DURATION_MS['5h'];
        if (
          sum5h.cycleResetAt != null &&
          sum5h.cycleResetAt > nowMs &&
          sum5h.cycleWindowStart != null
        ) {
          const remMs = sum5h.cycleResetAt - nowMs;
          if (remMs <= winMs5h + HOUR_MS) {
            const elapsedFrac = Math.max(0.01, Math.min(1, (nowMs - sum5h.cycleWindowStart) / winMs5h));
            const usedFrac = Math.max(0, Math.min(1, (100 - roundedProj) / 100));
            sum5h.evenUsePaceRatio = usedFrac / elapsedFrac;
          }
        }
      }
    } else if (
      sum5h.cycleExpired &&
      has7dDerivedBasis &&
      sum5h.cycleSpendUsd > 0 &&
      sum5h.cycleWindowStart != null
    ) {
      // Expired 5h cycle with new inferred spend: project from 100% start using 7d weights + ratio
      let cycleWeighted = sum5h.cycleSpendUsd;
      if (getTurns && activeCalib7d) {
        const startBound = sum5h.cycleInferred ? sum5h.cycleWindowStart - 1 : sum5h.cycleWindowStart;
        const winTurns = getTurns(pool, startBound, nowMs) || [];
        const evalRes = evaluateCalibrationWeightedSpend(winTurns, pricingState, activeCalib7d);
        cycleWeighted = evalRes.weightedUsd;
        used7dWeights = Boolean(evalRes.usedWeights);
      }
      const projRem = Math.max(
        0,
        Math.min(100, 100 - (cycleWeighted / derived5hAnchorPoolUsd) * 100)
      );
      const roundedProj = Math.round(projRem * 100) / 100;
      sum5h.projectedRemainingPct = roundedProj;
      if (!sum5h.estimation) sum5h.estimation = emptyEstimation();
      sum5h.estimation.estimatedPoolUsd = derived5hPoolUsd;
      sum5h.estimation.impliedRemainingUsd = derived5hPoolUsd * (roundedProj / 100);
      sum5h.estimation.derivedFrom7d = true;
      sum5h.estimation.originBootstrap = false;
      sum5h.estimation.ciLowUsd = null;
      sum5h.estimation.ciHighUsd = null;
      sum5h.estimation.status =
        !sum7d.cycleExpired &&
        sum7d.estimation?.status === 'ok' &&
        (source === 'manual' || rInfo.confidence !== 'low')
          ? 'ok'
          : 'low_confidence';
      const winMs5h = WINDOW_DURATION_MS['5h'];
      if (
        sum5h.cycleResetAt != null &&
        sum5h.cycleResetAt > nowMs &&
        sum5h.cycleWindowStart != null
      ) {
        const remMs = sum5h.cycleResetAt - nowMs;
        if (remMs <= winMs5h + HOUR_MS) {
          const elapsedFrac = Math.max(0.01, Math.min(1, (nowMs - sum5h.cycleWindowStart) / winMs5h));
          const usedFrac = Math.max(0, Math.min(1, (100 - roundedProj) / 100));
          sum5h.evenUsePaceRatio = usedFrac / elapsedFrac;
        }
      }
    }
  }

  // Determine binding constraint (limitingWindow: '5h' | '7d' | 'balanced' | null)
  let limitingWindow = null;
  const has5hActive =
    (!sum5h.cycleExpired && sum5h.latestAnchor != null) ||
    (sum5h.cycleExpired && sum5h.projectedRemainingPct != null);
  const has7dActive = !sum7d.cycleExpired && sum7d.latestAnchor != null;
  if (has5hActive && has7dActive) {
    const rem5hPct =
      sum5h.projectedRemainingPct ?? sum5h.latestAnchor?.remainingPct ?? null;
    const rem7dPct =
      sum7d.projectedRemainingPct ?? sum7d.latestAnchor?.remainingPct ?? null;
    const rem5hUsd = sum5h.estimation?.impliedRemainingUsd ?? null;
    const rem7dUsd = sum7d.estimation?.impliedRemainingUsd ?? null;
    const lowConfDerived5hUsd =
      Boolean(sum5h.estimation?.derivedFrom7d) &&
      source === 'observed' &&
      rInfo.confidence === 'low';
    const canCompareUsd =
      !lowConfDerived5hUsd &&
      rem5hUsd != null &&
      rem7dUsd != null &&
      Number.isFinite(rem5hUsd) &&
      Number.isFinite(rem7dUsd);

    if (canCompareUsd) {
      if (rem5hUsd <= 0 && rem7dUsd > 0) limitingWindow = '5h';
      else if (rem7dUsd <= 0 && rem5hUsd > 0) limitingWindow = '7d';
      else if (rem5hUsd <= 0 && rem7dUsd <= 0) limitingWindow = 'balanced';
      else if (rem5hUsd < rem7dUsd * 0.85) limitingWindow = '5h';
      else if (rem7dUsd < rem5hUsd * 0.85) limitingWindow = '7d';
      else limitingWindow = 'balanced';
    } else if (
      rem5hPct != null &&
      rem7dPct != null &&
      Number.isFinite(rem5hPct) &&
      Number.isFinite(rem7dPct)
    ) {
      if (rem5hPct <= 0 && rem7dPct > 0) limitingWindow = '5h';
      else if (rem7dPct <= 0 && rem5hPct > 0) limitingWindow = '7d';
      else if (rem5hPct <= 0 && rem7dPct <= 0) limitingWindow = 'balanced';
      else if (
        effectiveRatio != null &&
        Number.isFinite(effectiveRatio) &&
        effectiveRatio > 0 &&
        (source === 'manual' || (source === 'observed' && rInfo.confidence !== 'low'))
      ) {
        // Convert both windows into identical 7d-pool units: rem5hPct * (P_5h / P_7d) vs rem7dPct
        const rem5hIn7d = rem5hPct * effectiveRatio;
        if (rem5hIn7d < rem7dPct * 0.85) limitingWindow = '5h';
        else if (rem7dPct < rem5hIn7d * 0.85) limitingWindow = '7d';
        else limitingWindow = 'balanced';
      }
      // Without reliable USD valuation or a reliable 5h/7d ratio, leave limitingWindow null
      // instead of comparing incomparable nominal percentages.
    }
  }

  const coupling = {
    ratio: effectiveRatio,
    observedRatio: rInfo.observedRatio,
    independentRatio,
    manualRatio: rInfo.manualRatio,
    source,
    pairCount: rInfo.pairCount,
    sumDelta5hPct: rInfo.sumDelta5hPct,
    sumDelta7dPct: rInfo.sumDelta7dPct,
    confidence: rInfo.confidence,
    hasApproximatePairs: Boolean(rInfo.hasApproximatePairs),
    derived5hPoolUsd,
    used7dWeights,
    limitingWindow,
  };

  sum7d.coupling = coupling;
  sum5h.coupling = coupling;
  return coupling;
}

function applyHierarchicalWindowSummary(summary, hierWin, { nowMs = Date.now() } = {}) {
  if (!summary || !hierWin) return;
  if (!summary.estimation) summary.estimation = emptyEstimation();
  summary.estimation.legacyEstimate = {
    status: summary.estimation.status,
    estimatedPoolUsd: summary.estimation.estimatedPoolUsd,
    ciLowUsd: summary.estimation.ciLowUsd,
    ciHighUsd: summary.estimation.ciHighUsd,
    impliedRemainingUsd: summary.estimation.impliedRemainingUsd,
    originBootstrap: Boolean(summary.estimation.originBootstrap),
  };
  const legacyOriginBootstrap = Boolean(summary.estimation.originBootstrap);
  summary.estimation.hierarchical = hierWin;
  summary.hierarchical = hierWin;
  if (summary.previousCycleEstimation) {
    const prevResetMs = Number(
      summary.previousCycleEstimation.cycleResetAt ?? summary.previousCycleEstimation.cycleWindowStart ?? 0
    );
    if (
      summary.previousCycleEstimation.bootstrapFalsified ||
      (hierWin.cutoffMs > 0 && prevResetMs > 0 && prevResetMs <= hierWin.cutoffMs)
    ) {
      summary.previousCycleEstimation = null;
    }
  }

  if (hierWin.poolUsd != null && hierWin.poolUsd > 0) {
    summary.estimation.estimatedPoolUsd = hierWin.poolUsd;
    summary.estimation.ciLowUsd = hierWin.ciLow;
    summary.estimation.ciHighUsd = hierWin.ciHigh;
    const hasActiveBootstrapL0 = Boolean(
      Array.isArray(hierWin.breakdown) &&
        hierWin.breakdown.some((b) => b.layer === 'L0' && b.detail?.originBootstrap)
    );
    summary.estimation.originBootstrap = hasActiveBootstrapL0;

    // Consistently project real-time remaining % using the fused hierarchical poolUsd so
    // headline remaining %, implied remaining $, pace ratio, and ETA always agree with
    // `estimatedPoolUsd` (fixing L0 originBootstrap / low-confidence capacity mismatch).
    // When the current cycle's latestAnchor predates a tier/pricing cutoff (`cutoffSuppressed`),
    // keep the new tier's capacity reference (`estimatedPoolUsd` + CI) but clear pre-cutoff
    // real-time remaining %, implied remaining $, and pace until a post-cutoff snapshot arrives.
    if (!summary.cycleExpired && hierWin.cutoffSuppressed) {
      summary.projectedRemainingPct = null;
      summary.estimation.impliedRemainingUsd = null;
      summary.evenUsePaceRatio = null;
    } else if (!summary.cycleExpired && summary.latestAnchor?.remainingPct != null) {
      const baseRem = Number(summary.latestAnchor.remainingPct);
      const tailUsd = Math.max(0, Number(summary.spendSinceLastUsd || 0));
      const hasEffTail = tailEffectiveUsdBySummary.has(summary);
      const effTailUsd = hasEffTail ? Math.max(0, Number(tailEffectiveUsdBySummary.get(summary))) : tailUsd;
      if (Number.isFinite(baseRem) && tailUsd > 0) {
        const proj = Math.max(0, Math.min(100, baseRem - (effTailUsd / hierWin.poolUsd) * 100));
        summary.projectedRemainingPct = Math.round(proj * 100) / 100;
      }
    } else if (
      summary.cycleExpired &&
      summary.cycleState === 'expired_inferred' &&
      Number(summary.cycleSpendUsd || 0) > 0
    ) {
      const cycleUsd = Math.max(0, Number(summary.cycleSpendUsd || 0));
      const proj = Math.max(0, Math.min(100, 100 - (cycleUsd / hierWin.poolUsd) * 100));
      summary.projectedRemainingPct = Math.round(proj * 100) / 100;
    } else if (
      !summary.cycleExpired &&
      summary.latestAnchor == null &&
      summary.cycleState === 'no_anchor_inferred' &&
      Number(summary.cycleSpendUsd || 0) >= 0
    ) {
      const cycleUsd = Math.max(0, Number(summary.cycleSpendUsd || 0));
      const proj = Math.max(0, Math.min(100, 100 - (cycleUsd / hierWin.poolUsd) * 100));
      summary.projectedRemainingPct = Math.round(proj * 100) / 100;
    }

    if (!summary.cycleExpired && hierWin.cutoffSuppressed) {
      summary.estimation.impliedRemainingUsd = null;
    } else if (summary.projectedRemainingPct != null) {
      summary.estimation.impliedRemainingUsd =
        Math.round(hierWin.poolUsd * (summary.projectedRemainingPct / 100) * 100) / 100;
    } else if (summary.latestAnchor?.remainingPct != null && !summary.cycleExpired) {
      summary.estimation.impliedRemainingUsd =
        Math.round(hierWin.poolUsd * (Number(summary.latestAnchor.remainingPct) / 100) * 100) / 100;
    } else if (summary.cycleExpired && summary.cycleState === 'awaiting_activity') {
      summary.estimation.impliedRemainingUsd = Math.round(hierWin.poolUsd * 100) / 100;
    }

    if (
      summary.projectedRemainingPct != null &&
      summary.cycleResetAt != null &&
      summary.cycleResetAt > nowMs &&
      summary.cycleWindowStart != null
    ) {
      const winMs = getWindowDurationMs(summary.windowType);
      if (winMs > 0) {
        const remMs = summary.cycleResetAt - nowMs;
        if (remMs <= winMs + HOUR_MS) {
          const elapsedFrac = Math.max(0.01, Math.min(1, (nowMs - summary.cycleWindowStart) / winMs));
          const usedFrac = Math.max(0, Math.min(1, (100 - summary.projectedRemainingPct) / 100));
          summary.evenUsePaceRatio = usedFrac / elapsedFrac;
        }
      }
    }

    if (
      summary.estimation.status === 'no_data' ||
      summary.estimation.status === 'calibrating' ||
      hierWin.isColdStartPriorOnly ||
      hierWin.cutoffSuppressed ||
      hierWin.l0CutoffSuppressed ||
      (legacyOriginBootstrap && !hasActiveBootstrapL0)
    ) {
      summary.estimation.status =
        hierWin.isColdStartPriorOnly || hierWin.totalWeight < 16 ? 'low_confidence' : 'ok';
    }
  } else if (hierWin.bootstrapRejected || hierWin.cutoffSuppressed || hierWin.l0CutoffSuppressed) {
    // Either sole single-anchor bootstrap was falsified by subsequent cycle spend, or
    // current-cycle evidence was excluded by a tier/pricing cutoff with no fallback layer
    // (L1/L2/L3/cross-window): clear stale top-level estimate & projection while keeping
    // the raw estimate under `legacyEstimate` and preserving `latestAnchor` as a historical snapshot.
    summary.estimation.status = 'calibrating';
    summary.estimation.originBootstrap = false;
    summary.estimation.estimatedPoolUsd = null;
    summary.estimation.ciLowUsd = null;
    summary.estimation.ciHighUsd = null;
    summary.estimation.impliedRemainingUsd = null;
    summary.projectedRemainingPct = null;
    summary.evenUsePaceRatio = null;
  }
}

function summaryFields(source, keys) {
  if (source == null) return source;
  const result = {};
  for (const key of keys) {
    if (key in source) result[key] = source[key];
  }
  return result;
}

function compactQuotaSummary(s, overview) {
  const result = summaryFields(s, [
    'pool', 'windowType', 'latestAnchor', 'inheritableResetAt', 'cycleWindowStart', 'cycleResetAt',
    'cycleResetEarliest', 'cycleResetLatest', 'prevCycleWindowEnd', 'officialResetAt', 'resetConflict',
    'cycleExpired', 'cycleInferred', 'cycleState', 'cycleSpendUsd', 'spendSinceLastUsd',
    'projectedRemainingPct', 'evenUsePaceRatio', 'pacing',
  ]);
  if (s.syncSpendSplit) {
    result.syncSpendSplit = overview ? summaryFields(s.syncSpendSplit, ['calibrationComplete']) : s.syncSpendSplit;
  }
  result.previousCycleEstimation = summaryFields(s.previousCycleEstimation,
    ['estimatedPoolUsd', 'cycleWindowStart', 'cycleResetAt']);
  result.coupling = summaryFields(s.coupling,
    ['ratio', 'source', 'pairCount', 'confidence', 'derived5hPoolUsd', 'limitingWindow']);
  const e = s.estimation;
  result.estimation = summaryFields(e, [
    'status', 'originBootstrap', 'derivedFrom7d', 'segmentsUsed', 'estimatedPoolUsd',
    'ciLowUsd', 'ciHighUsd', 'impliedRemainingUsd', 'precisionStepPct',
  ]);
  // Only the top-level view renders the expanded estimate and calibration controls.
  if (!overview) {
    Object.assign(result.estimation, summaryFields(e,
      ['cycleOriginRefPoolUsd', 'totalDeltaPct', 'windowSpendUsd', 'modelMix', 'mixedModelWarning']));
    result.estimation.calibration = summaryFields(e.calibration,
      ['mode', 'activeSubset', 'recommendedSubset', 'activeFactors', 'segmentsCount']);
    result.estimation.legacyEstimate = summaryFields(e.legacyEstimate, ['estimatedPoolUsd', 'ciLowUsd', 'ciHighUsd']);
  }
  if (s.hierarchical) {
    result.hierarchical = summaryFields(s.hierarchical, [
      'tier', 'poolUsd', 'isColdStartPriorOnly', 'bootstrapRejected', 'cutoffSuppressed',
      'pricingMismatch', 'crossWindowDirection',
    ]);
    result.hierarchical.breakdown = s.hierarchical.breakdown.map(({ layer, sharePct, poolUsd, detail }) => {
      // Account tooltips name the layers. The expanded attribution bar also shows weights and sources.
      if (overview) return layer === 'cross_window' ? { layer, detail: { direction: detail.direction } } : { layer };
      return { layer, sharePct, poolUsd, detail: summaryFields(detail,
        ['cyclesUsed', 'accountsCount', 'direction', 'sourcePoolUsd', 'ratio7dTo5h']) };
    });
  }
  return result;
}

function compactQuotaView({ anchors, summaries, globalResets, ...rest }, resetCount) {
  const counts = {
    anchors: anchors.length,
    globalResets: resetCount,
    cycles: summaries.reduce((n, s) => n + s.cycles.length, 0),
  };
  const current = summaries.map((s) => compactQuotaSummary(s, Boolean(rest.account)));
  return { ...rest, summaries: current, counts, anchorsCount: counts.anchors, globalResetsCount: counts.globalResets };
}

export function getQuotaCalibrationDetail(db, pricingState, opts = {}, nowMs = Date.now()) {
  const pool = normalizePool(opts.pool);
  const windowType = normalizeWindowType(opts.windowType);
  if (!pool || !windowType) throw new RangeError('Calibration detail requires a pool and windowType');
  const status = getQuotaStatus(db, pricingState, { ...opts, pool, windowType, compact: false }, nowMs);
  return status.summaries[0]?.estimation.calibration ?? null;
}

export function getQuotaStatus(
  cacheDb,
  pricingState,
  {
    pool = null,
    windowType = null,
    anchorModel = null,
    quotaAnchorsByPool = null,
    quota5hRatioByPool = null,
    quotaCalibMode = 'auto',
    quotaManualFactors = null,
    forceSubset = null,
    forceLevel = null,
    accountId = 'all',
    compact = false,
    dataDir = null,
    estimationSettings = null,
    deviceScope = null,
    localMachineId = '',
    localDatasetId = '',
  } = {},
  nowMs = Date.now()
) {
  return withReadSnapshot(cacheDb, () => {
    pricingState = withPricingObservations(pricingState, cacheDb);
    const filterPool = pool ? normalizePool(pool) : null;
    const filterWin = windowType ? normalizeWindowType(windowType) : null;
    const accFilter = normalizeAccountIdFilter(accountId);
    const hasSync = hasSyncSchema(cacheDb);
    const allSyncPeers = hasSync ? listSyncPeers(cacheDb, { nowMs, includeIgnored: true }) : [];
    const activePeers = allSyncPeers.filter((p) => !p.ignored && !p.forkDetected);
    const excludedOriginPeers = new Set(
      allSyncPeers.filter((p) => p.ignored || p.forkDetected).map((p) => p.machineId)
    );
    const peerNameById = new Map(allSyncPeers.map((p) => [p.machineId, p.displayName]));
    const resolvedQuotaScope =
      deviceScope === 'local_only'
        ? 'local_only'
        : activePeers.length > 0
          ? 'all_devices'
          : 'local_only';
    const includeRemoteRollups = resolvedQuotaScope === 'all_devices' && activePeers.length > 0;
    const syncMeta = hasSync
      ? buildSyncMeta(cacheDb, {
          localMachineId,
          localDatasetId,
          quotaDeviceScope: resolvedQuotaScope,
          nowMs,
        })
      : null;
    const baseEstSettings = dataDir
      ? loadQuotaEstimationSettings(dataDir)
      : { ...DEFAULT_QUOTA_ESTIMATION_SETTINGS, mode: 'legacy' };
    const resolvedEstimationSettings = estimationSettings
      ? sanitizeQuotaEstimationSettings(baseEstSettings, estimationSettings)
      : baseEstSettings;
    const qaCols = cacheDb.prepare('PRAGMA table_info(quota_anchors)').all();
    const hasAccCol = qaCols.some((c) => c.name === 'account_id');
    const withAccounts = hasAccCol && hasAccountSchema(cacheDb);
    const accState = withAccounts ? listAccountsState(cacheDb, nowMs) : null;
    const globalResets = listQuotaGlobalResets(cacheDb);
    const pools = filterPool ? [filterPool] : VALID_POOLS;
    // Always compute both 5h and 7d windows together so cross-window L1 fusion & ratio
    // coupling stay invariant whether the caller requests window=5h, window=7d, or all;
    // apply filterWin only to the returned payload.
    const computeWindows = VALID_WINDOWS;
    const sharedQueryCtx = {
      accCtx: loadAccountQueryContext(cacheDb),
      hasNullCompleted: tqHasNullCompletedAtTurns(cacheDb),
      hasLegacyArgon: dbHasLegacyArgonPool(cacheDb),
    };

  function computeSingleAccount(targetAccountId, { filterTurnsByAccount = true } = {}) {
    let sql = 'SELECT * FROM quota_anchors';
    const clauses = [];
    const params = [];
    if (hasAccCol && targetAccountId && targetAccountId !== 'all') {
      clauses.push('account_id = ?');
      params.push(targetAccountId);
    }
    if (filterPool) {
      clauses.push('pool = ?');
      params.push(filterPool);
    } else {
      clauses.push(`pool IN (${VALID_POOLS.map(() => '?').join(', ')})`);
      params.push(...VALID_POOLS);
    }
    if (clauses.length > 0) sql += ' WHERE ' + clauses.join(' AND ');
    sql += ' ORDER BY captured_at ASC, id ASC';

    const rawRows = cacheDb.prepare(sql).all(...params);
    // Filter out anchors from ignored/forked peers, and exclude remote-origin anchors when explicitly requesting local_only
    const rows = rawRows.filter((r) => {
      const orig = String(r.origin_machine_id || '');
      if (!orig || orig === localMachineId) return true;
      if (excludedOriginPeers.has(orig)) return false;
      if (deviceScope === 'local_only') return false;
      return true;
    });
    const grouped = new Map();
    for (const r of rows) {
      const key = `${r.pool}|${r.window_type}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(r);
    }

    const summaries = [];
    const byPoolWin = new Map();
    const ratiosByPool = new Map();
    const formattedAnchorById = new Map();
    const turnAccFilter = filterTurnsByAccount && withAccounts ? targetAccountId : 'all';
    const scopedQueryEngine = createScopedQuotaQueryFns(
      cacheDb,
      pricingState,
      turnAccFilter,
      sharedQueryCtx,
      { includeRemoteRollups }
    );
    const isSingleAccountScope = !accState?.multiAccountActive || (targetAccountId != null && targetAccountId !== 'all');
    const targetAccMeta = isSingleAccountScope ? findAccountMeta(targetAccountId) : null;
    const inferredFloorMs = effectiveTierChangedAt(targetAccMeta);

    for (const p of pools) {
      const preferredAnchor =
        (filterPool === p && anchorModel) ||
        quotaAnchorsByPool?.[`${targetAccountId}:${p}`] ||
        quotaAnchorsByPool?.[p] ||
        null;
      const manualRatio =
        quota5hRatioByPool?.[`${targetAccountId}:${p}`] ??
        quota5hRatioByPool?.[p] ??
        null;
      const byWin = new Map();
      for (const w of computeWindows) {
        const list = grouped.get(`${p}|${w}`) || [];
        const summary = computeSummaryForPair(cacheDb, pricingState, p, w, list, nowMs, {
          preferredAnchor,
          quotaCalibMode,
          quotaManualFactors,
          forceSubset,
          forceLevel,
          accountId: turnAccFilter,
          queryEngine: scopedQueryEngine,
          officialResetTimes: matchingOfficialResetTimes(globalResets, p, w, nowMs),
          allowNoAnchor5hInference: isSingleAccountScope && w === '5h',
          inferredFloorMs,
        });
        byWin.set(w, summary);
        byPoolWin.set(`${p}|${w}`, summary);
        summaries.push(summary);
        for (const a of summary.currentCycleAnchors || []) {
          if (a.id != null) formattedAnchorById.set(a.id, a);
        }
        for (const a of summary.olderCycleAnchors || []) {
          if (a.id != null && !formattedAnchorById.has(a.id)) formattedAnchorById.set(a.id, a);
        }
      }
      if (byWin.has('7d') && byWin.has('5h')) {
        const rows5h = grouped.get(`${p}|5h`) || [];
        const rows7d = grouped.get(`${p}|7d`) || [];
        ratiosByPool.set(
          p,
          compute5hTo7dRatio(rows5h, rows7d, {
            cycles5h: byWin.get('5h').cycles || [],
            cycles7d: byWin.get('7d').cycles || [],
            manualRatio,
          })
        );
        // Only apply Legacy 7d->5h linking in Legacy mode so Hierarchical fusion
        // receives pristine independent 5h/7d L0 estimates and honors `useCrossWindow`.
        if (resolvedEstimationSettings.mode !== 'hierarchical') {
          linkPool5hAnd7d(byWin.get('7d'), byWin.get('5h'), {
            rows5h,
            rows7d,
            cacheDb,
            pricingState,
            manualRatio,
            accountId: turnAccFilter,
            turnsFn: scopedQueryEngine ? scopedQueryEngine.getRawTurns : null,
            nowMs,
          });
        }
      }
    }

    const anchors = [...rows]
      .reverse()
      .map((r) => formattedAnchorById.get(r.id) || formatAnchor(r));

    return { anchors, summaries, byPoolWin, ratiosByPool };
  }

  function findAccountMeta(targetId) {
    if (accState && Array.isArray(accState.accounts)) {
      const found = accState.accounts.find((a) => a.id === targetId);
      if (found) return found;
    }
    if (accState && Array.isArray(accState.activeAccounts)) {
      const found = accState.activeAccounts.find((a) => a.id === targetId);
      if (found) return found;
    }
    return { id: targetId, tier: 'unknown', tierChangedAt: null };
  }

  function computeHierarchicalForAccountResult(targetAccObj, targetRes, peerList = []) {
    if (resolvedEstimationSettings.mode !== 'hierarchical') return [];
    const computed = [];
    for (const p of pools) {
      const sum7d = targetRes.byPoolWin.get(`${p}|7d`) || null;
      const sum5h = targetRes.byPoolWin.get(`${p}|5h`) || null;
      const rInfo = targetRes.ratiosByPool.get(p) || null;
      const manualRatio =
        quota5hRatioByPool?.[`${targetAccObj.id}:${p}`] ??
        quota5hRatioByPool?.[p] ??
        null;
      const peerEntries = peerList.map((peer) => ({
        account: peer.account,
        summary7d: peer.byPoolWin.get(`${p}|7d`) || null,
        summary5h: peer.byPoolWin.get(`${p}|5h`) || null,
      }));
      const hier = computeHierarchicalPoolEstimate({
        pool: p,
        summary7d: sum7d,
        summary5h: sum5h,
        rInfo,
        manualRatio,
        account: targetAccObj,
        peerEntries,
        dataDir,
        settings: resolvedEstimationSettings,
        pricingState,
        globalResets,
        nowMs,
      });
      computed.push({ sum7d, sum5h, hier, rInfo, manualRatio });
    }
    return computed;
  }

  function attachHierarchicalCoupling(sum7d, sum5h, rInfo, manualRatio) {
    if (!sum7d || !sum5h) return;
    const est7dUsd =
      sum7d.estimation?.estimatedPoolUsd != null && Number.isFinite(Number(sum7d.estimation.estimatedPoolUsd))
        ? Number(sum7d.estimation.estimatedPoolUsd)
        : null;
    const est5hUsd =
      sum5h.estimation?.estimatedPoolUsd != null && Number.isFinite(Number(sum5h.estimation.estimatedPoolUsd))
        ? Number(sum5h.estimation.estimatedPoolUsd)
        : null;
    const independentRatio =
      est7dUsd && est7dUsd > 0 && est5hUsd && est5hUsd > 0
        ? Math.min(1, Math.max(0.01, Number((est5hUsd / est7dUsd).toFixed(4))))
        : null;

    const cleanManual =
      manualRatio != null && Number.isFinite(Number(manualRatio)) && Number(manualRatio) > 0 && Number(manualRatio) <= 1
        ? Number(manualRatio)
        : null;
    const obsRatio =
      rInfo?.observedRatio != null && Number.isFinite(Number(rInfo.observedRatio)) && Number(rInfo.observedRatio) > 0
        ? Number(rInfo.observedRatio)
        : null;

    let effectiveRatio = null;
    let source = 'none';
    if (cleanManual != null) {
      effectiveRatio = cleanManual;
      source = 'manual';
    } else if (obsRatio != null) {
      effectiveRatio = obsRatio;
      source = 'observed';
    } else if (independentRatio != null) {
      effectiveRatio = independentRatio;
      source = 'independent';
    }

    const derived5hPoolUsd =
      effectiveRatio != null && est7dUsd && est7dUsd > 0
        ? Number((est7dUsd * effectiveRatio).toFixed(2))
        : est5hUsd != null
          ? Number(est5hUsd.toFixed(2))
          : null;

    let limitingWindow = null;
    const resolveEffectiveRemPct = (sum) => {
      if (!sum) return null;
      if (sum.cycleExpired) {
        if (sum.cycleState === 'awaiting_activity') return 100;
        return sum.projectedRemainingPct ?? null;
      }
      if (sum.projectedRemainingPct != null) return sum.projectedRemainingPct;
      if (sum.cycleState === 'awaiting_activity' && sum.windowType === '5h') return 100;
      if (sum.hierarchical?.bootstrapRejected || sum.hierarchical?.cutoffSuppressed) {
        return null;
      }
      return sum.latestAnchor?.remainingPct ?? null;
    };
    const rem7dPct = resolveEffectiveRemPct(sum7d);
    const rem5hPct = resolveEffectiveRemPct(sum5h);
    if (rem7dPct != null && rem5hPct != null) {
      const rem7dUsd =
        sum7d.estimation?.impliedRemainingUsd != null
          ? Number(sum7d.estimation.impliedRemainingUsd)
          : est7dUsd != null
            ? (est7dUsd * Number(rem7dPct)) / 100
            : null;
      const rem5hUsd =
        source === 'manual' && derived5hPoolUsd != null
          ? (derived5hPoolUsd * Number(rem5hPct)) / 100
          : sum5h.estimation?.impliedRemainingUsd != null
            ? Number(sum5h.estimation.impliedRemainingUsd)
            : derived5hPoolUsd != null
              ? (derived5hPoolUsd * Number(rem5hPct)) / 100
              : null;
      if (rem7dUsd != null && rem5hUsd != null && Number.isFinite(rem7dUsd) && Number.isFinite(rem5hUsd)) {
        if (rem5hUsd < rem7dUsd * 0.85) limitingWindow = '5h';
        else if (rem7dUsd < rem5hUsd * 0.85) limitingWindow = '7d';
        else limitingWindow = 'balanced';
      } else if (effectiveRatio != null && effectiveRatio > 0) {
        const rem5hIn7d = Number(rem5hPct) * effectiveRatio;
        if (rem5hIn7d < Number(rem7dPct) * 0.85) limitingWindow = '5h';
        else if (Number(rem7dPct) < rem5hIn7d * 0.85) limitingWindow = '7d';
        else limitingWindow = 'balanced';
      }
    }

    const coupling = {
      ratio: effectiveRatio,
      observedRatio: obsRatio,
      independentRatio,
      manualRatio: cleanManual,
      source,
      pairCount: Number(rInfo?.pairCount || 0),
      sumDelta5hPct: Number(rInfo?.sumDelta5hPct || 0),
      sumDelta7dPct: Number(rInfo?.sumDelta7dPct || 0),
      confidence: rInfo?.confidence || (source === 'manual' ? 'high' : source === 'independent' ? 'medium' : 'none'),
      hasApproximatePairs: Boolean(rInfo?.hasApproximatePairs),
      derived5hPoolUsd,
      used7dWeights: false,
      limitingWindow,
      limitingBasis: source === 'manual' && derived5hPoolUsd != null ? 'manual_ratio' : 'fused_usd',
    };
    sum7d.coupling = coupling;
    sum5h.coupling = coupling;
  }

  // Run after all calibration, coupling and sync enrichment. Rank both windows
  // before filtering the response so a hidden weekly veto still takes effect.
  function finish(status) {
    for (const entry of status.byAccount || [status]) {
      for (const s of entry.summaries) s.pacing = computeQuotaPacing(s, nowMs);
    }
    status.recommendation = status.byAccount == null
      ? { reason: 'single_account', bestGeminiId: null, best3pId: null }
      : rankRecommendedAccounts(status.byAccount, { nowMs });
    const project = (view) => {
      if (filterWin) {
        view.anchors = view.anchors.filter((a) => a.windowType === filterWin);
        view.summaries = view.summaries.filter((s) => s.windowType === filterWin);
      }
      return compact ? compactQuotaView(view, globalResets.length) : view;
    };
    if (status.byAccount) status.byAccount = status.byAccount.map(project);
    return project(status);
  }

  function promoteIdleNoAnchor5h(sum7d, sum5h, hier5h) {
    // When a tracked pool (7d has an active/non-suppressed anchor) has never recorded a 5h
    // anchor and has zero local 5h turns in the last 5h, mark 5h as idle awaiting_activity
    // (100% fresh) once a 5h pool estimate is available.
    if (
      sum5h &&
      sum5h.latestAnchor == null &&
      !sum5h.cycleExpired &&
      sum5h.cycleState === 'no_data' &&
      hier5h?.poolUsd > 0 &&
      !hier5h?.cutoffSuppressed &&
      sum7d?.latestAnchor != null &&
      !sum7d.hierarchical?.cutoffSuppressed
    ) {
      sum5h.cycleState = 'awaiting_activity';
      sum5h.cycleInferred = true;
      sum5h.estimation.impliedRemainingUsd = Math.round(hier5h.poolUsd * 100) / 100;
    }
  }

  function applyHierarchicalToAccountResult(targetAccObj, targetRes, peerList = []) {
    const computed = computeHierarchicalForAccountResult(targetAccObj, targetRes, peerList);
    for (const { sum7d, sum5h, hier, rInfo, manualRatio } of computed) {
      if (sum7d) applyHierarchicalWindowSummary(sum7d, hier['7d'], { nowMs });
      if (sum5h) applyHierarchicalWindowSummary(sum5h, hier['5h'], { nowMs });
      promoteIdleNoAnchor5h(sum7d, sum5h, hier['5h']);
      attachHierarchicalCoupling(sum7d, sum5h, rInfo, manualRatio);
    }
  }

  function enrichSyncProvenance(res, targetAccId) {
    if (!res) return res;
    if (Array.isArray(res.anchors)) {
      for (const a of res.anchors) {
        setAnchorOrigin(a, localMachineId, peerNameById);
      }
    }
    if (Array.isArray(res.summaries)) {
      for (const s of res.summaries) {
        if (s.latestAnchor) {
          setAnchorOrigin(s.latestAnchor, localMachineId, peerNameById);
        }
        if (includeRemoteRollups) {
          const cycleStart = s.cycleWindowStart ?? s.latestAnchor?.capturedAt ?? 0;
          const tailStart = s.latestAnchor?.capturedAt ?? cycleStart;
          const remoteCycle =
            cycleStart > 0
              ? queryRemoteQuotaSpend(cacheDb, pricingState, {
                  pool: s.pool,
                  accountId: targetAccId,
                  startExcl: cycleStart,
                  endIncl: nowMs,
                })
              : { exactSpendUsd: 0, ambiguousSpendUsd: 0, ambiguousRowCount: 0, ambiguousBuckets: [], unpricedTurns: 0 };
          const remoteTail =
            tailStart > 0
              ? queryRemoteQuotaSpend(cacheDb, pricingState, {
                  pool: s.pool,
                  accountId: targetAccId,
                  startExcl: tailStart,
                  endIncl: nowMs,
                })
              : { exactSpendUsd: 0, ambiguousSpendUsd: 0, ambiguousRowCount: 0, ambiguousBuckets: [], unpricedTurns: 0 };
          // Also account for remote buckets straddling intermediate anchors inside the active cycle
          // so `syncSpendSplit` and `calibrationComplete` align with segmented calibration math,
          // deduplicating remote buckets by their primary key so a single straddling bucket is never
          // double-counted across adjacent segments.
          const ambigByKey = new Map();
          const collectAmbig = (r) => {
            for (const b of r?.ambiguousBuckets || []) {
              if (!ambigByKey.has(b.key)) {
                ambigByKey.set(b.key, Number(b.costUsd || 0));
              }
            }
          };
          collectAmbig(remoteCycle);
          collectAmbig(remoteTail);
          const curAnchors = Array.isArray(s.currentCycleAnchors) ? s.currentCycleAnchors : [];
          if (curAnchors.length >= 1) {
            const ascCaps = curAnchors
              .map((a) => Number(a?.capturedAt || 0))
              .filter((ts) => ts > 0)
              .sort((a, b) => a - b);
            if (ascCaps.length >= 1) {
              let segExactSum = 0;
              const preStart = cycleStart > 0 && cycleStart < ascCaps[0] ? cycleStart : 0;
              if (preStart > 0) {
                const preR = queryRemoteQuotaSpend(cacheDb, pricingState, {
                  pool: s.pool,
                  accountId: targetAccId,
                  startExcl: preStart,
                  endIncl: ascCaps[0],
                });
                segExactSum += preR.exactSpendUsd;
                collectAmbig(preR);
              }
              for (let i = 1; i < ascCaps.length; i++) {
                if (ascCaps[i] <= ascCaps[i - 1]) continue;
                const segR = queryRemoteQuotaSpend(cacheDb, pricingState, {
                  pool: s.pool,
                  accountId: targetAccId,
                  startExcl: ascCaps[i - 1],
                  endIncl: ascCaps[i],
                });
                segExactSum += segR.exactSpendUsd;
                collectAmbig(segR);
              }
              segExactSum += remoteTail.exactSpendUsd;
              const droppedAcrossAnchors = Math.max(0, remoteCycle.exactSpendUsd - segExactSum);
              if (droppedAcrossAnchors > 1e-6 || ambigByKey.size > 0) {
                remoteCycle.exactSpendUsd = segExactSum;
              }
            }
          }
          const hasStaleOrFork = Boolean(
            (syncMeta?.stalePeers?.length || 0) > 0 || (syncMeta?.forkedPeers?.length || 0) > 0
          );
          let totalAmbiguousUsd = 0;
          for (const c of ambigByKey.values()) totalAmbiguousUsd += c;
          const totalAmbiguousRows = ambigByKey.size;
          const calibrationComplete =
            !hasStaleOrFork &&
            totalAmbiguousRows === 0 &&
            remoteCycle.unpricedTurns === 0;
          s.syncSpendSplit = {
            quotaDeviceScope: resolvedQuotaScope,
            localCycleSpendUsd: Math.max(0, Math.round((Number(s.cycleSpendUsd || 0) - remoteCycle.exactSpendUsd) * 10000) / 10000),
            remoteCycleSpendUsd: Math.round(remoteCycle.exactSpendUsd * 10000) / 10000,
            remoteTailSpendUsd: Math.round(remoteTail.exactSpendUsd * 10000) / 10000,
            ambiguousSpendUsd: Math.round(totalAmbiguousUsd * 10000) / 10000,
            ambiguousRowCount: totalAmbiguousRows,
            unpricedRemoteTurns: remoteCycle.unpricedTurns,
            calibrationComplete,
          };
        }
      }
    }
    return res;
  }

  // Single-account mode (or legacy DB without account schema): 100% backward compatible
  if (!withAccounts || !accState?.multiAccountActive) {
    const singleId = accFilter !== 'all' ? accFilter : DEFAULT_ACCOUNT_ID;
    const res = computeSingleAccount(singleId, { filterTurnsByAccount: false });
    applyHierarchicalToAccountResult(findAccountMeta(singleId), res, []);
    enrichSyncProvenance(res, 'all');
    return finish({
      accountId: singleId,
      primaryAccountId: singleId,
      multiAccountActive: false,
      anchors: res.anchors,
      summaries: res.summaries,
      globalResets,
      byAccount: null,
      estimationSettings: resolvedEstimationSettings,
      syncMeta,
    });
  }

  // Multi-account mode with a specific account selected
  if (accFilter !== 'all') {
    const res = computeSingleAccount(accFilter, { filterTurnsByAccount: true });
    if (resolvedEstimationSettings.mode === 'hierarchical') {
      const targetAcc = findAccountMeta(accFilter);
      const targetTier = normalizeAccountTier(targetAcc?.tier);
      const peerList = [];
      if (
        resolvedEstimationSettings.useCrossAccount &&
        targetTier !== 'unknown' &&
        targetTier !== 'custom'
      ) {
        for (const otherAcc of accState.activeAccounts || []) {
          if (otherAcc.id === accFilter) continue;
          if (normalizeAccountTier(otherAcc.tier) !== targetTier) continue;
          const peerRes = computeSingleAccount(otherAcc.id, { filterTurnsByAccount: true });
          peerList.push({ account: otherAcc, byPoolWin: peerRes.byPoolWin });
        }
      }
      applyHierarchicalToAccountResult(targetAcc, res, peerList);
    }
    enrichSyncProvenance(res, accFilter);
    return finish({
      accountId: accFilter,
      primaryAccountId: accFilter,
      multiAccountActive: true,
      anchors: res.anchors,
      summaries: res.summaries,
      globalResets,
      byAccount: null,
      estimationSettings: resolvedEstimationSettings,
      syncMeta,
    });
  }

  // Multi-account mode with 'all' selected:
  // Never mix anchors or turns across accounts. Compute isolated per-account views,
  // and populate top-level `anchors` / `summaries` from the primary active account
  // for strict backward compatibility with statusline & existing API consumers (M8).
  const rawByAccount = accState.activeAccounts.map((acc) => {
    const res = computeSingleAccount(acc.id, { filterTurnsByAccount: true });
    return {
      account: acc,
      res,
    };
  });

  if (resolvedEstimationSettings.mode === 'hierarchical') {
    // Two-pass computation prevents in-place mutation of earlier accounts from
    // contaminating later accounts' L2 peer pooling (order-independent, zero double-counting).
    const stagedHier = rawByAccount.map((entry) => {
      const peers = rawByAccount
        .filter((other) => other.account.id !== entry.account.id)
        .map((other) => ({ account: other.account, byPoolWin: other.res.byPoolWin }));
      return computeHierarchicalForAccountResult(entry.account, entry.res, peers);
    });
    for (const computedList of stagedHier) {
      for (const { sum7d, sum5h, hier, rInfo, manualRatio } of computedList) {
        if (sum7d) applyHierarchicalWindowSummary(sum7d, hier['7d'], { nowMs });
        if (sum5h) applyHierarchicalWindowSummary(sum5h, hier['5h'], { nowMs });
        promoteIdleNoAnchor5h(sum7d, sum5h, hier['5h']);
        attachHierarchicalCoupling(sum7d, sum5h, rInfo, manualRatio);
      }
    }
  }

  const byAccount = rawByAccount.map((entry) => {
    enrichSyncProvenance(entry.res, entry.account.id);
    return {
      account: entry.account,
      anchors: entry.res.anchors,
      summaries: entry.res.summaries,
    };
  });

  const primaryId =
    accState.activeBySource?.cli || accState.activeBySource?.desktop || DEFAULT_ACCOUNT_ID;
  const primaryEntry =
    byAccount.find((e) => e.account.id === primaryId) || byAccount[0] || {
      account: { id: DEFAULT_ACCOUNT_ID },
      anchors: [],
      summaries: [],
    };

  return finish({
    accountId: 'all',
    primaryAccountId: primaryEntry.account.id,
    multiAccountActive: true,
    anchors: primaryEntry.anchors,
    summaries: primaryEntry.summaries,
    globalResets,
    byAccount,
    estimationSettings: resolvedEstimationSettings,
    syncMeta,
  });
  });
}
