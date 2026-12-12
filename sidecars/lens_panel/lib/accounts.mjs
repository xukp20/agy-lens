/**
 * Manual Multi-Account Profile, Switch Timeline & Interval Attribution Engine.
 *
 * Strictly local & zero host-credential access:
 * - Never reads OAuth tokens or host logs.
 * - All user-defined accounts, manual switches, and per-conversation overrides live
 *   inside AGY Lens's own telemetry_cache.db and survive `rebuildIndex()`.
 * - Materializes disjoint half-open intervals per source (`cli`, `desktop`) into
 *   `account_intervals` so every telemetry & quota query shares one single SQL truth.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from './pricing.mjs';
import { mergeLcCustomJson } from './sync_schema.mjs';
import { withReadSnapshot } from './turn_query.mjs';

export const DEFAULT_ACCOUNT_ID = 'default';
export const UNATTRIBUTED_ACCOUNT_ID = 'unattributed';

export function isDefaultPlaceholderName(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return !s || s === 'default' || s === '默认账号' || s === '默认';
}

export function suggestAccountNameFromEmail(email, existingNames = []) {
  const localRaw = String(email || '').split('@')[0] || '';
  const withoutPlus = localRaw.split('+')[0] || localRaw;
  const cleaned = withoutPlus.replace(/[^a-zA-Z0-9._-]+/g, ' ').trim();
  if (!cleaned) return '';
  const base = (cleaned.charAt(0).toUpperCase() + cleaned.slice(1)).slice(0, 32);
  const taken = new Set(Array.from(existingNames || [], (n) => String(n || '').trim().toLowerCase()).filter(Boolean));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base.slice(0, 29)} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}
export const VALID_SWITCH_SOURCES = ['all', 'cli', 'desktop'];
export const VALID_ACCOUNT_TIERS = ['unknown', 'free', 'pro_trial', 'pro', 'ultra_5x', 'ultra_20x', 'custom'];
export const VALID_TIER_SOURCES = ['manual', 'auto_plan_tier'];
export const VALID_SWITCH_ORIGINS = ['manual', 'auto_email', 'auto_fingerprint'];
export const VALID_SWITCH_CONFIDENCES = ['exact', 'high', 'medium'];
export const VALID_DESKTOP_SYNC_MODES = ['auto', 'prompt', 'off'];
export const ACCOUNTS_SETTINGS_FILENAME = 'accounts_settings.json';
export function getDefaultDesktopSyncMode(platform = process.platform) {
  return platform === 'linux' ? 'prompt' : 'auto';
}
export const DEFAULT_ACCOUNTS_SETTINGS = {
  desktopSyncMode: getDefaultDesktopSyncMode(),
  syncDesktopAndCliTimeline: getDefaultDesktopSyncMode() === 'auto',
  autoApplyEmailSwitch: true,
  autoApplyFingerprintSwitch: false,
};
export const ACCOUNT_COLORS = [
  '#5b9cf6',
  '#4eb88e',
  '#e8a84a',
  '#a78bfa',
  '#ec4899',
  '#14b8a6',
  '#f97316',
  '#e06363',
];
export const MAX_INTERVAL_TS = Number.MAX_SAFE_INTEGER;
export const NEAR_SWITCH_THRESHOLD_MS = 5 * 60 * 1000;

const CONVERSATION_ID_RE = /^[0-9a-f-]{8,64}$/i;
const VALID_TIER_SET = new Set(VALID_ACCOUNT_TIERS);
const VALID_TIER_SOURCE_SET = new Set(VALID_TIER_SOURCES);
const VALID_ORIGIN_SET = new Set(VALID_SWITCH_ORIGINS);
const VALID_CONFIDENCE_SET = new Set(VALID_SWITCH_CONFIDENCES);

export function normalizeExternalEmail(raw) {
  return String(raw || '').trim().toLowerCase().slice(0, 160);
}

export function normalizeAccountTier(raw) {
  const s = String(raw || 'unknown').trim().toLowerCase();
  return VALID_TIER_SET.has(s) ? s : 'unknown';
}

export function normalizeTierSource(raw) {
  const s = String(raw || 'manual').trim().toLowerCase();
  return VALID_TIER_SOURCE_SET.has(s) ? s : 'manual';
}

export function normalizeSwitchOrigin(raw) {
  const s = String(raw || 'manual').trim().toLowerCase();
  return VALID_ORIGIN_SET.has(s) ? s : 'manual';
}

export function normalizeSwitchConfidence(raw) {
  const s = String(raw || 'exact').trim().toLowerCase();
  return VALID_CONFIDENCE_SET.has(s) ? s : 'exact';
}

/**
 * Map human-readable plan_tier strings from CLI statusLine or UI into canonical account tier enums.
 */
export function mapPlanTierString(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'unknown';
  const low = s.toLowerCase();
  if (VALID_TIER_SET.has(low)) return low;
  if (/ultra.*20\s*[x×]|\b20\s*[x×]\b/i.test(low)) return 'ultra_20x';
  if (/ultra.*5\s*[x×]|\b5\s*[x×]\b/i.test(low)) return 'ultra_5x';
  if (/trial/i.test(low)) return 'pro_trial';
  if (/\bpro\b/i.test(low)) return 'pro';
  if (/\b(free|plus)\b/i.test(low)) return 'free';
  return 'unknown';
}

export function sanitizeAccountsSettings(baseSettings, patchSettings, { platform = process.platform } = {}) {
  const defaultMode = getDefaultDesktopSyncMode(platform);
  const platformDefaults = {
    desktopSyncMode: defaultMode,
    syncDesktopAndCliTimeline: defaultMode === 'auto',
    autoApplyEmailSwitch: true,
    autoApplyFingerprintSwitch: false,
  };
  const b =
    baseSettings && typeof baseSettings === 'object'
      ? { ...platformDefaults, ...baseSettings }
      : { ...platformDefaults };
  const p = patchSettings && typeof patchSettings === 'object' ? patchSettings : {};

  let desktopSyncMode;
  if (typeof p.desktopSyncMode === 'string' && VALID_DESKTOP_SYNC_MODES.includes(p.desktopSyncMode)) {
    desktopSyncMode = p.desktopSyncMode;
  } else if (typeof p.syncDesktopAndCliTimeline === 'boolean') {
    desktopSyncMode = p.syncDesktopAndCliTimeline ? 'auto' : 'prompt';
  } else if (typeof b.desktopSyncMode === 'string' && VALID_DESKTOP_SYNC_MODES.includes(b.desktopSyncMode)) {
    desktopSyncMode = b.desktopSyncMode;
  } else if (typeof b.syncDesktopAndCliTimeline === 'boolean') {
    desktopSyncMode = b.syncDesktopAndCliTimeline ? 'auto' : 'prompt';
  } else {
    desktopSyncMode = defaultMode;
  }

  return {
    desktopSyncMode,
    syncDesktopAndCliTimeline: desktopSyncMode === 'auto',
    autoApplyEmailSwitch:
      typeof p.autoApplyEmailSwitch === 'boolean'
        ? p.autoApplyEmailSwitch
        : Boolean(b.autoApplyEmailSwitch),
    autoApplyFingerprintSwitch:
      typeof p.autoApplyFingerprintSwitch === 'boolean'
        ? p.autoApplyFingerprintSwitch
        : Boolean(b.autoApplyFingerprintSwitch),
  };
}

export function loadAccountsSettings(dataDir, { platform = process.platform } = {}) {
  const fallback = sanitizeAccountsSettings(null, null, { platform });
  if (!dataDir) return fallback;
  const filePath = join(dataDir, ACCOUNTS_SETTINGS_FILENAME);
  try {
    if (!existsSync(filePath)) return fallback;
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return sanitizeAccountsSettings(fallback, parsed, { platform });
  } catch {
    return fallback;
  }
}

export function saveAccountsSettings(dataDir, patch = {}, { platform = process.platform } = {}) {
  const cur = loadAccountsSettings(dataDir, { platform });
  const next = sanitizeAccountsSettings(cur, patch, { platform });
  if (dataDir) {
    writeJsonAtomic(join(dataDir, ACCOUNTS_SETTINGS_FILENAME), next, true);
  }
  return next;
}

export function normalizeSwitchSource(raw) {
  const s = String(raw || 'all').trim().toLowerCase();
  if (s === 'cli' || s === 'desktop' || s === 'all') return s;
  return 'all';
}

export function normalizeAccountColor(raw, fallbackIdx = 0) {
  const s = String(raw || '').trim();
  if (/^#[0-9a-f]{3,8}$/i.test(s)) return s;
  return ACCOUNT_COLORS[Math.abs(Number(fallbackIdx) || 0) % ACCOUNT_COLORS.length];
}

export function pickUnusedAccountColor(accounts = []) {
  const list = Array.isArray(accounts) ? accounts : [];
  const allUsed = new Set();
  const activeCounts = new Map();
  for (const hex of ACCOUNT_COLORS) activeCounts.set(hex.toLowerCase(), 0);
  for (const a of list) {
    const c = String(a?.color || '').trim().toLowerCase();
    if (!c) continue;
    allUsed.add(c);
    if (a?.archivedAt == null && a?.archived_at == null) {
      if (activeCounts.has(c)) activeCounts.set(c, activeCounts.get(c) + 1);
    }
  }
  for (const hex of ACCOUNT_COLORS) {
    if (!allUsed.has(hex.toLowerCase())) return hex;
  }
  for (const hex of ACCOUNT_COLORS) {
    if ((activeCounts.get(hex.toLowerCase()) || 0) === 0) return hex;
  }
  let best = ACCOUNT_COLORS[0];
  let bestCnt = Infinity;
  for (const hex of ACCOUNT_COLORS) {
    const cnt = activeCounts.get(hex.toLowerCase()) || 0;
    if (cnt < bestCnt) {
      bestCnt = cnt;
      best = hex;
    }
  }
  return best;
}

export function normalizeAccountIdFilter(raw) {
  const s = String(raw || 'all').trim();
  if (!s || s.toLowerCase() === 'all') return 'all';
  return s;
}

const _hasAccountSchemaCache = new WeakMap();

export function hasAccountSchema(db) {
  if (!db) return false;
  const cached = _hasAccountSchemaCache.get(db);
  if (cached === true) return true;
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'account_intervals'")
      .get();
    const ok = Boolean(row);
    if (ok) _hasAccountSchemaCache.set(db, true);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Idempotently create account tables, seed `'default'`, migrate `quota_anchors.account_id`,
 * and ensure `account_intervals` is materialized.
 */
export function ensureAccountSchema(db, nowMs = Date.now()) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#5b9cf6',
      note TEXT NOT NULL DEFAULT '',
      external_email TEXT NOT NULL DEFAULT '',
      tier TEXT NOT NULL DEFAULT 'unknown',
      tier_source TEXT NOT NULL DEFAULT 'manual',
      tier_changed_at INTEGER,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS account_switches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      account_id TEXT NOT NULL,
      effective_from_ms INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      origin TEXT NOT NULL DEFAULT 'manual',
      confidence TEXT NOT NULL DEFAULT 'exact',
      undo_snapshot TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_acc_switches_time
      ON account_switches(effective_from_ms ASC, id ASC);

    CREATE TABLE IF NOT EXISTS account_intervals (
      source TEXT NOT NULL,
      from_ms INTEGER NOT NULL,
      to_ms INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      PRIMARY KEY (source, from_ms)
    );
    CREATE INDEX IF NOT EXISTS idx_acc_intervals_range
      ON account_intervals(source, from_ms, to_ms);

    CREATE TABLE IF NOT EXISTS conversation_account_overrides (
      conversation_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  // Safe migration for pre-v1.15.0 accounts missing external_email / tier metadata
  const accCols = db.prepare('PRAGMA table_info(accounts)').all();
  if (accCols.length > 0) {
    if (!accCols.some((c) => c.name === 'external_email')) {
      db.exec("ALTER TABLE accounts ADD COLUMN external_email TEXT NOT NULL DEFAULT ''");
    }
    if (!accCols.some((c) => c.name === 'tier')) {
      db.exec("ALTER TABLE accounts ADD COLUMN tier TEXT NOT NULL DEFAULT 'unknown'");
    }
    if (!accCols.some((c) => c.name === 'tier_source')) {
      db.exec("ALTER TABLE accounts ADD COLUMN tier_source TEXT NOT NULL DEFAULT 'manual'");
    }
    if (!accCols.some((c) => c.name === 'tier_changed_at')) {
      db.exec('ALTER TABLE accounts ADD COLUMN tier_changed_at INTEGER');
    }
  }

  // Safe migration for pre-v1.15.0 account_switches missing origin / confidence / undo_snapshot
  const swCols = db.prepare('PRAGMA table_info(account_switches)').all();
  if (swCols.length > 0) {
    if (!swCols.some((c) => c.name === 'origin')) {
      db.exec("ALTER TABLE account_switches ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual'");
    }
    if (!swCols.some((c) => c.name === 'confidence')) {
      db.exec("ALTER TABLE account_switches ADD COLUMN confidence TEXT NOT NULL DEFAULT 'exact'");
    }
    if (!swCols.some((c) => c.name === 'undo_snapshot')) {
      db.exec('ALTER TABLE account_switches ADD COLUMN undo_snapshot TEXT');
    }
  }

  // Safe migration for pre-v1.10.0 quota_anchors missing account_id
  const qaCols = db.prepare('PRAGMA table_info(quota_anchors)').all();
  if (qaCols.length > 0 && !qaCols.some((c) => c.name === 'account_id')) {
    db.exec("ALTER TABLE quota_anchors ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default'");
  }
  if (qaCols.length > 0) {
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_quota_acc_pool_win ON quota_anchors(account_id, pool, window_type, captured_at)'
    );
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_quota_anchors_acc_cap_id ON quota_anchors(account_id, captured_at DESC, id DESC)'
    );
  }

  // Seed built-in default account
  db.prepare(
    `INSERT OR IGNORE INTO accounts (id, name, color, note, sort_order, created_at, archived_at)
     VALUES (?, ?, ?, '', 0, ?, NULL)`
  ).run(DEFAULT_ACCOUNT_ID, 'Default', ACCOUNT_COLORS[0], nowMs);

  const cntRow = db.prepare('SELECT COUNT(*) as cnt FROM account_intervals').get();
  if (!cntRow || cntRow.cnt === 0) {
    rebuildAccountIntervals(db);
  }
}

/**
 * Pure interval materializer for a single source (`cli` or `desktop`).
 * Resolves `all` vs exact-source precedence and collapses adjacent equal-account spans.
 */
export function computeIntervalsForSource(switches, source, validIds = null) {
  const relevant = [];
  for (const sw of switches || []) {
    if (!sw) continue;
    if (sw.source !== 'all' && sw.source !== source) continue;
    if (validIds && !validIds.has(sw.account_id)) continue;
    const eff = Math.round(Number(sw.effective_from_ms));
    if (!Number.isFinite(eff) || eff < 0) continue;
    relevant.push({
      id: Number(sw.id) || 0,
      source: sw.source,
      account_id: sw.account_id,
      effective_from_ms: eff,
    });
  }

  // Sort ascending by time; for identical timestamps, exact source beats 'all', then higher id wins.
  relevant.sort((a, b) => {
    if (a.effective_from_ms !== b.effective_from_ms) return a.effective_from_ms - b.effective_from_ms;
    const aSpec = a.source === source ? 1 : 0;
    const bSpec = b.source === source ? 1 : 0;
    if (aSpec !== bSpec) return aSpec - bSpec;
    return a.id - b.id;
  });

  // Deduplicate identical timestamps (last item wins)
  const dedup = [];
  for (const sw of relevant) {
    if (dedup.length > 0 && dedup[dedup.length - 1].effective_from_ms === sw.effective_from_ms) {
      dedup[dedup.length - 1] = sw;
    } else {
      dedup.push(sw);
    }
  }

  const raw = [];
  if (dedup.length === 0) {
    raw.push({ source, from_ms: 0, to_ms: MAX_INTERVAL_TS, account_id: DEFAULT_ACCOUNT_ID });
  } else {
    if (dedup[0].effective_from_ms > 0) {
      raw.push({
        source,
        from_ms: 0,
        to_ms: dedup[0].effective_from_ms,
        account_id: DEFAULT_ACCOUNT_ID,
      });
    }
    for (let i = 0; i < dedup.length; i++) {
      const fromMs = dedup[i].effective_from_ms;
      const toMs = i + 1 < dedup.length ? dedup[i + 1].effective_from_ms : MAX_INTERVAL_TS;
      if (toMs <= fromMs) continue;
      raw.push({
        source,
        from_ms: fromMs,
        to_ms: toMs,
        account_id: dedup[i].account_id,
      });
    }
  }

  // Collapse adjacent intervals with the same account_id
  const collapsed = [];
  for (const iv of raw) {
    if (collapsed.length > 0 && collapsed[collapsed.length - 1].account_id === iv.account_id) {
      collapsed[collapsed.length - 1].to_ms = iv.to_ms;
    } else {
      collapsed.push({ ...iv });
    }
  }
  return collapsed;
}

/**
 * Recompute and persist `account_intervals` from `account_switches`.
 * Caller may already be inside a transaction (`inTx = true`).
 */
export function rebuildAccountIntervals(db, { inTx = false } = {}) {
  const validIds = new Set(db.prepare('SELECT id FROM accounts').all().map((r) => r.id));
  const switches = db
    .prepare(
      'SELECT id, source, account_id, effective_from_ms FROM account_switches ORDER BY effective_from_ms ASC, id ASC'
    )
    .all();

  const cliIntervals = computeIntervalsForSource(switches, 'cli', validIds);
  const desktopIntervals = computeIntervalsForSource(switches, 'desktop', validIds);
  const all = [...cliIntervals, ...desktopIntervals];

  const write = () => {
    db.exec('DELETE FROM account_intervals');
    const stmt = db.prepare(
      'INSERT INTO account_intervals (source, from_ms, to_ms, account_id) VALUES (?, ?, ?, ?)'
    );
    for (const iv of all) {
      stmt.run(iv.source, iv.from_ms, iv.to_ms, iv.account_id);
    }
  };

  if (inTx) {
    write();
  } else {
    db.exec('BEGIN IMMEDIATE');
    try {
      write();
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }
  return all;
}

/**
 * Single SQL attribution clause shared by indexer, cache_observatory, and quota queries.
 * Uses unified turn timestamp `COALESCE(completed_at_ms, created_at_ms, 0)` and marks
 * invalid/missing timestamps (<= 0) as `'unattributed'` so corrupt data never leaks into `'default'`.
 */
export function buildTurnAccountSql(turnAlias = 't') {
  const tsExprSql = `COALESCE(${turnAlias}.completed_at_ms, ${turnAlias}.created_at_ms, 0)`;
  const joinSql = `
    LEFT JOIN conversation_account_overrides _cao
      ON _cao.conversation_id = ${turnAlias}.conversation_id
    LEFT JOIN account_intervals _ai
      ON _ai.source = ${turnAlias}.source
     AND ${tsExprSql} > 0
     AND ${tsExprSql} >= _ai.from_ms
     AND ${tsExprSql} < _ai.to_ms
  `;
  const exprSql = `
    CASE
      WHEN _cao.account_id IS NOT NULL THEN _cao.account_id
      WHEN ${tsExprSql} <= 0 THEN '${UNATTRIBUTED_ACCOUNT_ID}'
      ELSE COALESCE(_ai.account_id, '${DEFAULT_ACCOUNT_ID}')
    END
  `;
  return { tsExprSql, joinSql, exprSql };
}

export function resolveActiveAccountAt(db, { source = 'cli', atMs = Date.now() } = {}) {
  if (!hasAccountSchema(db)) {
    return { accountId: DEFAULT_ACCOUNT_ID, nearSwitch: null };
  }
  const src = source === 'desktop' ? 'desktop' : 'cli';
  const ts = Number.isFinite(Number(atMs)) ? Math.round(Number(atMs)) : Date.now();
  const row = db
    .prepare(
      `SELECT account_id FROM account_intervals
       WHERE source = ? AND from_ms <= ? AND to_ms > ?
       LIMIT 1`
    )
    .get(src, ts, ts);
  const accountId = row?.account_id || DEFAULT_ACCOUNT_ID;

  const nearRow = db
    .prepare(
      `SELECT id, source, account_id, effective_from_ms, note
       FROM account_switches
       WHERE (source = 'all' OR source = ?)
         AND ABS(effective_from_ms - ?) <= ?
       ORDER BY ABS(effective_from_ms - ?) ASC
       LIMIT 1`
    )
    .get(src, ts, NEAR_SWITCH_THRESHOLD_MS, ts);

  const nearSwitch = nearRow
    ? {
        id: nearRow.id,
        source: nearRow.source,
        accountId: nearRow.account_id,
        effectiveFromMs: nearRow.effective_from_ms,
        deltaMs: ts - nearRow.effective_from_ms,
        note: nearRow.note || '',
      }
    : null;

  return { accountId, nearSwitch };
}

export function resolveConversationAccount(db, conversationId, { source = 'cli', atMs = 0 } = {}) {
  if (!hasAccountSchema(db)) {
    return { accountId: DEFAULT_ACCOUNT_ID, hasOverride: false };
  }
  const ov = db
    .prepare('SELECT account_id FROM conversation_account_overrides WHERE conversation_id = ?')
    .get(conversationId);
  if (ov?.account_id) {
    return { accountId: ov.account_id, hasOverride: true };
  }
  if (!atMs || atMs <= 0) {
    return { accountId: UNATTRIBUTED_ACCOUNT_ID, hasOverride: false };
  }
  const { accountId } = resolveActiveAccountAt(db, { source, atMs });
  return { accountId, hasOverride: false };
}

function safeParseJsonObj(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function formatAccountRow(r) {
  return {
    id: r.id,
    name: r.name,
    color: r.color || ACCOUNT_COLORS[0],
    note: r.note || '',
    externalEmail: normalizeExternalEmail(r.external_email),
    tier: normalizeAccountTier(r.tier),
    tierSource: normalizeTierSource(r.tier_source),
    tierChangedAt: r.tier_changed_at != null ? Number(r.tier_changed_at) : null,
    sortOrder: Number(r.sort_order || 0),
    createdAt: Number(r.created_at || 0),
    archivedAt: r.archived_at != null ? Number(r.archived_at) : null,
    isDefault: r.id === DEFAULT_ACCOUNT_ID,
  };
}

function formatSwitchRow(r) {
  const undoSnapshot = safeParseJsonObj(r.undo_snapshot);
  return {
    id: r.id,
    source: r.source,
    accountId: r.account_id,
    effectiveFromMs: Number(r.effective_from_ms),
    note: r.note || '',
    origin: normalizeSwitchOrigin(r.origin),
    confidence: normalizeSwitchConfidence(r.confidence),
    hasUndoSnapshot: Boolean(undoSnapshot),
    undoSnapshot,
    createdAt: Number(r.created_at || 0),
  };
}

// Shared by the three timelines. Only callers' constant SQL fragments belong here.
// Count the entire filtered set, then seek strictly past the last (time, id) pair.
export function readHistoryPage(db, {
  table, timeColumn, format, clauses = [], params = [], cursor, limit = 50,
}) {
  const size = Number(limit);
  if (!Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(size + 1)) {
    throw new RangeError('Invalid page limit');
  }
  const seek = [];
  if (cursor != null && cursor !== '') {
    const parts = /^(\d+):(\d+)$/.exec(cursor);
    if (!parts || !Number.isSafeInteger(+parts[1]) || !Number.isSafeInteger(+parts[2])) {
      throw new RangeError('Invalid history cursor');
    }
    seek.push(+parts[1], +parts[2]);
  }
  return withReadSnapshot(db, () => {
    if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
      return { items: [], totalCount: 0, nextCursor: null, hasMore: false };
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const { totalCount } = db.prepare(`SELECT COUNT(*) AS totalCount FROM ${table}${where}`).get(...params);
    const after = seek.length ? `${where ? ' AND' : ' WHERE'} (${timeColumn}, id) < (?, ?)` : '';
    const rows = db.prepare(
      `SELECT * FROM ${table}${where}${after} ORDER BY ${timeColumn} DESC, id DESC LIMIT ?`
    ).all(...params, ...seek, size + 1);
    const hasMore = rows.length > size;
    if (hasMore) rows.pop();
    const last = rows.at(-1);
    const nextCursor = hasMore ? `${last[timeColumn]}:${last.id}` : null;
    return { items: rows.map((row) => format(row)), totalCount, nextCursor, hasMore };
  });
}

export function listAccountSwitchesPage(db, { cursor, limit = 50 } = {}) {
  return readHistoryPage(db, {
    table: 'account_switches', timeColumn: 'effective_from_ms', format: formatSwitchRow, cursor, limit,
  });
}

export function listAccountsState(db, nowMs = Date.now(), { noticeSwitchId = null } = {}) {
  if (!hasAccountSchema(db)) {
    const def = {
      id: DEFAULT_ACCOUNT_ID,
      name: 'Default',
      color: ACCOUNT_COLORS[0],
      note: '',
      externalEmail: '',
      tier: 'unknown',
      tierSource: 'manual',
      tierChangedAt: null,
      sortOrder: 0,
      createdAt: 0,
      archivedAt: null,
      isDefault: true,
    };
    return {
      accounts: [def],
      activeAccounts: [def],
      switches: [],
      totalSwitchesCount: 0,
      activeBySource: { cli: DEFAULT_ACCOUNT_ID, desktop: DEFAULT_ACCOUNT_ID },
      activeSwitchBySource: { cli: null, desktop: null },
      multiAccountActive: false,
      unattributedTurns: 0,
    };
  }

  const accounts = db
    .prepare(
      'SELECT * FROM accounts ORDER BY (archived_at IS NOT NULL) ASC, sort_order ASC, created_at ASC, id ASC'
    )
    .all()
    .map(formatAccountRow);
  const activeAccounts = accounts.filter((a) => a.archivedAt === null);

  const { items: switches, totalCount: totalSwitchesCount } = listAccountSwitchesPage(db, { limit: 200 });
  // Older notices still need the switch row for membership checks, edit and undo.
  if (noticeSwitchId != null && !switches.some((s) => s.id === Number(noticeSwitchId))) {
    const row = db.prepare('SELECT * FROM account_switches WHERE id = ?').get(Number(noticeSwitchId));
    if (row) switches.push(formatSwitchRow(row));
  }

  const cliAct = resolveActiveAccountAt(db, { source: 'cli', atMs: nowMs });
  const deskAct = resolveActiveAccountAt(db, { source: 'desktop', atMs: nowMs });

  const findLatestSwitch = (src) => {
    const r = db
      .prepare(
        `SELECT * FROM account_switches
         WHERE (source = 'all' OR source = ?) AND effective_from_ms <= ?
         ORDER BY effective_from_ms DESC, (CASE WHEN source = ? THEN 1 ELSE 0 END) DESC, id DESC
         LIMIT 1`
      )
      .get(src, nowMs, src);
    return r ? formatSwitchRow(r) : null;
  };

  let unattributedTurns = 0;
  try {
    const uRow = db
      .prepare('SELECT COUNT(*) as cnt FROM turns WHERE COALESCE(completed_at_ms, created_at_ms, 0) <= 0')
      .get();
    unattributedTurns = Number(uRow?.cnt || 0);
  } catch {
    unattributedTurns = 0;
  }

  return {
    accounts,
    activeAccounts,
    switches,
    totalSwitchesCount,
    activeBySource: {
      cli: cliAct.accountId,
      desktop: deskAct.accountId,
    },
    activeSwitchBySource: {
      cli: findLatestSwitch('cli'),
      desktop: findLatestSwitch('desktop'),
    },
    multiAccountActive: accounts.length >= 2,
    unattributedTurns,
  };
}

export function findAccountByEmail(db, rawEmail) {
  if (!hasAccountSchema(db)) return null;
  const email = normalizeExternalEmail(rawEmail);
  if (!email) return null;
  const accCols = db.prepare('PRAGMA table_info(accounts)').all();
  if (!accCols.some((c) => c.name === 'external_email')) return null;
  const row = db
    .prepare(
      `SELECT * FROM accounts
       WHERE LOWER(TRIM(external_email)) = ?
       ORDER BY (archived_at IS NOT NULL) ASC, sort_order ASC, created_at ASC
       LIMIT 1`
    )
    .get(email);
  return row ? formatAccountRow(row) : null;
}

export function getSwitchGeneration(db) {
  if (!db || !hasAccountSchema(db)) return { count: 0, maxId: 0 };
  try {
    const row = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM account_switches').get();
    return { count: Number(row?.cnt || 0), maxId: Number(row?.max_id || 0) };
  } catch {
    return { count: 0, maxId: 0 };
  }
}

function stampAccountFieldVersions(existingJson, patchFields, { nowMs, authorMachineId = '' }) {
  let prev = {};
  try {
    prev = JSON.parse(existingJson || '{}') || {};
  } catch {
    prev = {};
  }
  const next = { ...prev };
  for (const [k, val] of Object.entries(patchFields)) {
    const prevSeq = Number(prev[k]?.versionSeq || 0);
    if (k === 'tier') {
      next.tier = {
        value: val.value,
        source: val.source,
        changedAt:
          val.changedAt !== undefined
            ? val.changedAt != null
              ? Math.round(Number(val.changedAt))
              : null
            : prev.tier && 'changedAt' in prev.tier
              ? prev.tier.changedAt
              : null,
        versionTs: nowMs,
        versionSeq: prevSeq + 1,
        authorMachineId,
      };
    } else {
      next[k] = {
        value: val,
        versionTs: nowMs,
        versionSeq: prevSeq + 1,
        authorMachineId,
      };
    }
  }
  return JSON.stringify(next);
}

export function findAccountByIdOrName(db, rawQuery) {
  if (!hasAccountSchema(db)) return null;
  const q = String(rawQuery || '').trim();
  if (!q) return null;
  const exact = db.prepare('SELECT * FROM accounts WHERE id = ?').get(q);
  if (exact) return formatAccountRow(exact);
  const byName = db
    .prepare('SELECT * FROM accounts WHERE LOWER(name) = LOWER(?) ORDER BY (archived_at IS NOT NULL) ASC LIMIT 1')
    .get(q);
  return byName ? formatAccountRow(byName) : null;
}

export function createAccount(db, payload = {}, nowMs = Date.now()) {
  ensureAccountSchema(db, nowMs);
  const name = String(payload.name || '').trim().slice(0, 48);
  if (!name) throw new Error('Account name is required');

  const id = `acc_${randomBytes(4).toString('hex')}`;
  const rawColor = String(payload.color || '').trim();
  const note = String(payload.note || '').trim().slice(0, 160);
  const renameDefaultTo = String(payload.renameDefaultTo || '').trim().slice(0, 48);
  const externalEmail = normalizeExternalEmail(payload.externalEmail ?? payload.external_email);
  const tier = normalizeAccountTier(payload.tier);
  const tierSource = normalizeTierSource(payload.tierSource ?? payload.tier_source);
  const tierChangedAt =
    payload.tierChangedAt !== undefined && payload.tierChangedAt !== null
      ? Math.round(Number(payload.tierChangedAt))
      : null;
  const reassignEmail = Boolean(payload.reassignEmail);

  db.exec('BEGIN IMMEDIATE');
  try {
    if (externalEmail) {
      const conflict = db
        .prepare(
          `SELECT id, name FROM accounts
           WHERE LOWER(TRIM(external_email)) = ?
           LIMIT 1`
        )
        .get(externalEmail);
      if (conflict) {
        if (!reassignEmail) {
          throw new Error(`Email "${externalEmail}" is already bound to account "${conflict.name}" (${conflict.id})`);
        }
        db.prepare("UPDATE accounts SET external_email = '' WHERE id = ?").run(conflict.id);
      }
    }

    const existingRows = db.prepare('SELECT color, archived_at FROM accounts').all();
    const existingCount = existingRows.length;
    const color = /^#[0-9a-f]{3,8}$/i.test(rawColor)
      ? rawColor
      : pickUnusedAccountColor(existingRows);
    if (renameDefaultTo) {
      db.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(renameDefaultTo, DEFAULT_ACCOUNT_ID);
    }
    const accCols = db.prepare('PRAGMA table_info(accounts)').all();
    const hasSyncCols = accCols.some((c) => c.name === 'field_versions_json');
    const originMachineId = String(payload.originMachineId || '');
    if (hasSyncCols) {
      const fvJson = stampAccountFieldVersions(
        '{}',
        {
          name,
          color,
          note,
          external_email: externalEmail,
          sort_order: existingCount,
          archived_at: null,
          tier: { value: tier, source: tierSource, changedAt: tierChangedAt },
        },
        { nowMs, authorMachineId: originMachineId }
      );
      db.prepare(
        `INSERT INTO accounts (id, name, color, note, external_email, tier, tier_source, tier_changed_at, sort_order, created_at, archived_at, updated_at, field_versions_json, origin_machine_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      ).run(
        id,
        name,
        color,
        note,
        externalEmail,
        tier,
        tierSource,
        tierChangedAt,
        existingCount,
        nowMs,
        nowMs,
        fvJson,
        originMachineId
      );
    } else {
      db.prepare(
        `INSERT INTO accounts (id, name, color, note, external_email, tier, tier_source, tier_changed_at, sort_order, created_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      ).run(id, name, color, note, externalEmail, tier, tierSource, tierChangedAt, existingCount, nowMs);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  const created = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  return {
    account: formatAccountRow(created),
    state: listAccountsState(db, nowMs),
  };
}

export function updateAccount(db, payload = {}, nowMs = Date.now()) {
  ensureAccountSchema(db, nowMs);
  const id = String(payload.id || '').trim();
  if (!id) throw new Error('Account id is required');

  const hasEmailPatch = payload.externalEmail !== undefined || payload.external_email !== undefined;
  const reassignEmail = Boolean(payload.reassignEmail);

  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    if (!existing) throw new Error(`Account "${id}" not found`);

    const nextEmail = hasEmailPatch
      ? normalizeExternalEmail(payload.externalEmail ?? payload.external_email)
      : normalizeExternalEmail(existing.external_email);

    let nextName =
      payload.name !== undefined ? String(payload.name || '').trim().slice(0, 48) : existing.name;
    // Plan A: when the built-in default account still holds its initial placeholder name ("Default"/"默认账号")
    // and an external email is bound without an explicit custom rename, auto-upgrade to the email prefix.
    if (
      id === DEFAULT_ACCOUNT_ID &&
      nextEmail &&
      isDefaultPlaceholderName(existing.name) &&
      (payload.name === undefined || isDefaultPlaceholderName(payload.name))
    ) {
      const otherNames = db
        .prepare('SELECT name FROM accounts WHERE id != ?')
        .all(id)
        .map((r) => r.name);
      const suggested = suggestAccountNameFromEmail(nextEmail, otherNames);
      if (suggested) nextName = suggested;
    }
    if (!nextName) throw new Error('Account name cannot be empty');

    const nextColor =
      payload.color !== undefined ? normalizeAccountColor(payload.color, 0) : existing.color;
    const nextNote =
      payload.note !== undefined ? String(payload.note || '').trim().slice(0, 160) : existing.note;

    const existingTier = normalizeAccountTier(existing.tier);
    const nextTier = payload.tier !== undefined ? normalizeAccountTier(payload.tier) : existingTier;
    const nextTierSource =
      payload.tierSource !== undefined || payload.tier_source !== undefined
        ? normalizeTierSource(payload.tierSource ?? payload.tier_source)
        : payload.tier !== undefined && nextTier !== existingTier
          ? 'manual'
          : normalizeTierSource(existing.tier_source);
    let nextTierChangedAt = existing.tier_changed_at != null ? Number(existing.tier_changed_at) : null;
    if (payload.tierChangedAt !== undefined) {
      nextTierChangedAt = payload.tierChangedAt != null ? Math.round(Number(payload.tierChangedAt)) : null;
    } else if (payload.tier !== undefined && nextTier !== existingTier && existingTier !== 'unknown') {
      // Only stamp a hard regime-shift cutoff when changing away from a previously known tier
      // (e.g. pro -> ultra_20x, free -> pro). Initial classification from 'unknown' backfills
      // metadata without suppressing existing snapshots or historical cycles.
      nextTierChangedAt = nowMs;
    }

    let nextArchivedAt = existing.archived_at;
    if (payload.archived === true) {
      if (id === DEFAULT_ACCOUNT_ID) {
        throw new Error('Default account cannot be archived');
      }
      nextArchivedAt = existing.archived_at ?? nowMs;
    } else if (payload.archived === false) {
      nextArchivedAt = null;
    }

    if (hasEmailPatch && nextEmail) {
      const conflict = db
        .prepare(
          `SELECT id, name FROM accounts
           WHERE LOWER(TRIM(external_email)) = ? AND id != ?
           LIMIT 1`
        )
        .get(nextEmail, id);
      if (conflict) {
        if (!reassignEmail) {
          throw new Error(`Email "${nextEmail}" is already bound to account "${conflict.name}" (${conflict.id})`);
        }
        db.prepare("UPDATE accounts SET external_email = '' WHERE id = ?").run(conflict.id);
      }
    }

    const accCols = db.prepare('PRAGMA table_info(accounts)').all();
    const hasSyncCols = accCols.some((c) => c.name === 'field_versions_json');
    if (hasSyncCols) {
      const patchFv = {};
      if (nextName !== existing.name) patchFv.name = nextName;
      if (payload.color !== undefined && nextColor !== existing.color) patchFv.color = nextColor;
      if (payload.note !== undefined && nextNote !== existing.note) patchFv.note = nextNote;
      if (hasEmailPatch && nextEmail !== normalizeExternalEmail(existing.external_email)) {
        patchFv.external_email = nextEmail;
      }
      if (payload.archived !== undefined && nextArchivedAt !== existing.archived_at) {
        patchFv.archived_at = nextArchivedAt;
      }
      const existingTierSource = normalizeTierSource(existing.tier_source);
      const existingTierChangedAt = existing.tier_changed_at != null ? Number(existing.tier_changed_at) : null;
      if (
        (payload.tier !== undefined ||
          payload.tierSource !== undefined ||
          payload.tier_source !== undefined ||
          payload.tierChangedAt !== undefined) &&
        (nextTier !== existingTier ||
          nextTierSource !== existingTierSource ||
          nextTierChangedAt !== existingTierChangedAt)
      ) {
        patchFv.tier = { value: nextTier, source: nextTierSource, changedAt: nextTierChangedAt };
      }
      const nextFvJson =
        Object.keys(patchFv).length > 0
          ? stampAccountFieldVersions(existing.field_versions_json, patchFv, {
              nowMs,
              authorMachineId: String(payload.originMachineId || existing.origin_machine_id || ''),
            })
          : existing.field_versions_json || '{}';
      db.prepare(
        `UPDATE accounts
         SET name = ?, color = ?, note = ?, external_email = ?, tier = ?, tier_source = ?, tier_changed_at = ?, archived_at = ?, updated_at = ?, field_versions_json = ?
         WHERE id = ?`
      ).run(
        nextName,
        nextColor,
        nextNote,
        nextEmail,
        nextTier,
        nextTierSource,
        nextTierChangedAt,
        nextArchivedAt,
        nowMs,
        nextFvJson,
        id
      );
    } else {
      db.prepare(
        `UPDATE accounts
         SET name = ?, color = ?, note = ?, external_email = ?, tier = ?, tier_source = ?, tier_changed_at = ?, archived_at = ?
         WHERE id = ?`
      ).run(nextName, nextColor, nextNote, nextEmail, nextTier, nextTierSource, nextTierChangedAt, nextArchivedAt, id);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  const updated = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  return {
    account: formatAccountRow(updated),
    state: listAccountsState(db, nowMs),
  };
}

/**
 * Explicitly merge non-default account `fromId` into `toId` without losing any
 * timeline intervals or allowing turns to silently slide back to an earlier account.
 */
export function mergeAccount(db, { fromId, toId, anchorAction = 'reassign' } = {}, nowMs = Date.now()) {
  ensureAccountSchema(db, nowMs);
  const srcId = String(fromId || '').trim();
  const dstId = String(toId || '').trim();
  if (!srcId || !dstId) throw new Error('fromId and toId are required');
  if (srcId === DEFAULT_ACCOUNT_ID) throw new Error('Default account cannot be merged away');
  if (srcId === dstId) throw new Error('Source and target accounts must differ');

  const action = anchorAction === 'delete' ? 'delete' : 'reassign';

  db.exec('BEGIN IMMEDIATE');
  try {
    const src = db.prepare('SELECT * FROM accounts WHERE id = ?').get(srcId);
    const dst = db.prepare('SELECT * FROM accounts WHERE id = ?').get(dstId);
    if (!src) throw new Error(`Account "${srcId}" not found`);
    if (!dst) throw new Error(`Target account "${dstId}" not found`);

    const srcEmail = normalizeExternalEmail(src.external_email);
    const dstEmail = normalizeExternalEmail(dst.external_email);
    const dstIsUnboundPlaceholderDefault =
      dstId === DEFAULT_ACCOUNT_ID && !dstEmail && isDefaultPlaceholderName(dst.name);

    const hasTombTable = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_tombstones'").get()
    );
    const hasAliasTable = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_account_aliases'").get()
    );
    const hasRemoteRollups = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_usage_rollups'").get()
    );
    let adoptionAliasPersisted = false;

    if (action === 'delete') {
      if (hasTombTable) {
        const delAnchors = db
          .prepare("SELECT anchor_uid, origin_machine_id FROM quota_anchors WHERE account_id = ? AND anchor_uid != ''")
          .all(srcId);
        const insTomb = db.prepare(
          `INSERT OR REPLACE INTO sync_tombstones (kind, entity_id, merged_into, deleted_at, origin_machine_id)
           VALUES ('quota_anchor', ?, '', ?, ?)`
        );
        for (const row of delAnchors) {
          insTomb.run(row.anchor_uid, nowMs, row.origin_machine_id || '');
        }
      }
      db.prepare('DELETE FROM quota_anchors WHERE account_id = ?').run(srcId);
    } else {
      db.prepare('UPDATE quota_anchors SET account_id = ? WHERE account_id = ?').run(dstId, srcId);
    }

    // Rewrite switches, overrides, aliases, and remote rollups to target account
    db.prepare('UPDATE account_switches SET account_id = ? WHERE account_id = ?').run(dstId, srcId);
    db.prepare('UPDATE conversation_account_overrides SET account_id = ?, updated_at = ? WHERE account_id = ?').run(
      dstId,
      nowMs,
      srcId
    );
    if (hasAliasTable) {
      db.prepare(
        "UPDATE sync_account_aliases SET local_account_id = ?, reason = 'merge_adopt', updated_at = ? WHERE local_account_id = ?"
      ).run(dstId, nowMs, srcId);
      if (dstIsUnboundPlaceholderDefault && srcEmail) {
        db.prepare(
          `INSERT OR REPLACE INTO sync_account_aliases (source_machine_id, remote_account_id, local_account_id, reason, updated_at)
           VALUES (?, ?, ?, 'merge_adopt', ?)`
        ).run(String(src.origin_machine_id || '*'), srcId, dstId, nowMs);
        adoptionAliasPersisted = true;
      }
    }
    if (hasRemoteRollups) {
      const hasLcCustomCol = db
        .prepare('PRAGMA table_info(remote_usage_rollups)')
        .all()
        .some((c) => c.name === 'lc_custom_json');
      const srcRollups = db.prepare('SELECT * FROM remote_usage_rollups WHERE account_id = ?').all(srcId);
      for (const rr of srcRollups) {
        let mergedLcCustom = hasLcCustomCol ? String(rr.lc_custom_json || '') : '';
        if (hasLcCustomCol) {
          const existingDst = db
            .prepare(
              `SELECT lc_custom_json FROM remote_usage_rollups
               WHERE machine_id = ? AND account_id = ? AND bucket_ms = ? AND bucket_size_ms = ?
                 AND source = ? AND canonical_model_id = ? AND pool = ? AND long_ctx = ?`
            )
            .get(
              rr.machine_id,
              dstId,
              rr.bucket_ms,
              rr.bucket_size_ms,
              rr.source,
              rr.canonical_model_id,
              rr.pool,
              rr.long_ctx
            );
          if (existingDst) {
            mergedLcCustom = mergeLcCustomJson(existingDst.lc_custom_json, rr.lc_custom_json);
          }
        }
        if (hasLcCustomCol) {
          db.prepare(
            `INSERT INTO remote_usage_rollups
             (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx, lc_custom_json,
              turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx) DO UPDATE SET
               lc_custom_json = excluded.lc_custom_json,
               turns_count = turns_count + excluded.turns_count,
               uncached_in = uncached_in + excluded.uncached_in,
               cache_read = cache_read + excluded.cache_read,
               cache_create = cache_create + excluded.cache_create,
               thinking_out = thinking_out + excluded.thinking_out,
               visible_out = visible_out + excluded.visible_out,
               total_out = total_out + excluded.total_out,
               first_turn_ms = MIN(first_turn_ms, excluded.first_turn_ms),
               last_turn_ms = MAX(last_turn_ms, excluded.last_turn_ms)`
          ).run(
            rr.machine_id,
            dstId,
            rr.bucket_ms,
            rr.bucket_size_ms,
            rr.source,
            rr.canonical_model_id,
            rr.pool,
            rr.long_ctx,
            mergedLcCustom,
            rr.turns_count,
            rr.uncached_in,
            rr.cache_read,
            rr.cache_create,
            rr.thinking_out,
            rr.visible_out,
            rr.total_out,
            rr.first_turn_ms,
            rr.last_turn_ms
          );
        } else {
          db.prepare(
            `INSERT INTO remote_usage_rollups
             (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx,
              turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx) DO UPDATE SET
               turns_count = turns_count + excluded.turns_count,
               uncached_in = uncached_in + excluded.uncached_in,
               cache_read = cache_read + excluded.cache_read,
               cache_create = cache_create + excluded.cache_create,
               thinking_out = thinking_out + excluded.thinking_out,
               visible_out = visible_out + excluded.visible_out,
               total_out = total_out + excluded.total_out,
               first_turn_ms = MIN(first_turn_ms, excluded.first_turn_ms),
               last_turn_ms = MAX(last_turn_ms, excluded.last_turn_ms)`
          ).run(
            rr.machine_id,
            dstId,
            rr.bucket_ms,
            rr.bucket_size_ms,
            rr.source,
            rr.canonical_model_id,
            rr.pool,
            rr.long_ctx,
            rr.turns_count,
            rr.uncached_in,
            rr.cache_read,
            rr.cache_create,
            rr.thinking_out,
            rr.visible_out,
            rr.total_out,
            rr.first_turn_ms,
            rr.last_turn_ms
          );
        }
      }
      db.prepare('DELETE FROM remote_usage_rollups WHERE account_id = ?').run(srcId);
    }

    // Delete source row BEFORE updating destination email so UNIQUE email constraint never trips
    db.prepare('DELETE FROM accounts WHERE id = ?').run(srcId);

    // Auto-inherit name, email, tier, note, and color when merging into a placeholder/incomplete target
    // (e.g., adopting a synced account into a local unbound `Default` slot in 1 click).
    const patchFv = {};
    const nextName =
      isDefaultPlaceholderName(dst.name) && src.name && !isDefaultPlaceholderName(src.name) ? src.name : dst.name;
    if (nextName !== dst.name) patchFv.name = nextName;
    const nextEmail = !dstEmail && srcEmail ? srcEmail : dst.external_email || '';
    if (nextEmail !== (dst.external_email || '')) patchFv.external_email = nextEmail;
    const dstTier = normalizeAccountTier(dst.tier);
    const srcTier = normalizeAccountTier(src.tier);
    const inheritTier = dstTier === 'unknown' && srcTier !== 'unknown';
    const nextTier = inheritTier ? srcTier : dstTier;
    const nextTierSource = inheritTier ? normalizeTierSource(src.tier_source) : normalizeTierSource(dst.tier_source);
    const nextTierChangedAt = inheritTier ? src.tier_changed_at ?? null : dst.tier_changed_at ?? null;
    if (inheritTier) patchFv.tier = { value: nextTier, source: nextTierSource, changedAt: nextTierChangedAt };
    const nextNote = !String(dst.note || '').trim() && String(src.note || '').trim() ? src.note : dst.note || '';
    if (nextNote !== (dst.note || '')) patchFv.note = nextNote;
    const nextColor = dstIsUnboundPlaceholderDefault && src.color ? src.color : dst.color;
    if (nextColor !== dst.color) patchFv.color = nextColor;

    if (Object.keys(patchFv).length > 0) {
      const accCols = db.prepare('PRAGMA table_info(accounts)').all();
      const hasSyncCols = accCols.some((c) => c.name === 'field_versions_json');
      if (hasSyncCols) {
        const nextFvJson = stampAccountFieldVersions(dst.field_versions_json, patchFv, {
          nowMs,
          authorMachineId: String(dst.origin_machine_id || src.origin_machine_id || ''),
        });
        db.prepare(
          `UPDATE accounts
           SET name = ?, color = ?, note = ?, external_email = ?, tier = ?, tier_source = ?, tier_changed_at = ?, updated_at = ?, field_versions_json = ?
           WHERE id = ?`
        ).run(
          nextName,
          nextColor,
          nextNote,
          nextEmail,
          nextTier,
          nextTierSource,
          nextTierChangedAt,
          nowMs,
          nextFvJson,
          dstId
        );
      } else {
        db.prepare(
          `UPDATE accounts
           SET name = ?, color = ?, note = ?, external_email = ?, tier = ?, tier_source = ?, tier_changed_at = ?
           WHERE id = ?`
        ).run(nextName, nextColor, nextNote, nextEmail, nextTier, nextTierSource, nextTierChangedAt, dstId);
      }
    }

    // Only emit a cross-device retirement tombstone when merging two distinct accounts
    // (NOT when adopting a synced account into this machine's local unbound `Default` slot with persisted alias).
    if (hasTombTable && !adoptionAliasPersisted) {
      db.prepare(
        `INSERT OR REPLACE INTO sync_tombstones (kind, entity_id, merged_into, deleted_at, origin_machine_id)
         VALUES ('account_merge', ?, ?, ?, '')`
      ).run(srcId, dstId, nowMs);
    }

    rebuildAccountIntervals(db, { inTx: true });
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  return {
    merged: { fromId: srcId, toId: dstId, anchorAction: action },
    state: listAccountsState(db, nowMs),
  };
}

function parseOptionalEffectiveMs(raw, nowMs) {
  if (raw === null || raw === undefined || raw === '') return nowMs;
  if (typeof raw === 'boolean' || Array.isArray(raw)) {
    throw new Error('Invalid effectiveFromMs');
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error('Invalid effectiveFromMs');
  }
  const effMs = Math.round(n);
  if (effMs > nowMs + 5 * 60 * 1000) {
    throw new Error('Switch timestamp cannot be more than 5 minutes in the future');
  }
  return effMs;
}

/**
 * Preview how many existing turns & conversations would change attribution
 * if a switch `(accountId, source, effectiveFromMs)` were added.
 */
export function previewSwitchImpact(
  db,
  { accountId, source = 'all', effectiveFromMs = null } = {},
  nowMs = Date.now()
) {
  if (!hasAccountSchema(db)) {
    ensureAccountSchema(db, nowMs);
  }
  const accId = String(accountId || '').trim();
  if (!accId) throw new Error('accountId is required');
  const acc = db.prepare('SELECT id, archived_at FROM accounts WHERE id = ?').get(accId);
  if (!acc) throw new Error(`Account "${accId}" not found`);
  if (acc.archived_at != null) throw new Error('Cannot switch to an archived account');

  const src = normalizeSwitchSource(source);
  const effMs = parseOptionalEffectiveMs(effectiveFromMs, nowMs);

  const validIds = new Set(db.prepare('SELECT id FROM accounts').all().map((r) => r.id));
  const curSwitches = db
    .prepare(
      'SELECT id, source, account_id, effective_from_ms FROM account_switches ORDER BY effective_from_ms ASC, id ASC'
    )
    .all();
  const simSwitches = [
    ...curSwitches,
    { id: Number.MAX_SAFE_INTEGER, source: src, account_id: accId, effective_from_ms: effMs },
  ];

  const simBySource = {
    cli: computeIntervalsForSource(simSwitches, 'cli', validIds),
    desktop: computeIntervalsForSource(simSwitches, 'desktop', validIds),
  };

  const resolveFromIntervals = (ivs, ts) => {
    for (const iv of ivs) {
      if (ts >= iv.from_ms && ts < iv.to_ms) return iv.account_id;
    }
    return DEFAULT_ACCOUNT_ID;
  };

  const { tsExprSql, joinSql, exprSql } = buildTurnAccountSql('t');
  const srcFilter = src === 'all' ? "('cli', 'desktop')" : `('${src}')`;
  const rows = db
    .prepare(
      `SELECT t.conversation_id, t.source, ${tsExprSql} AS turn_ts, ${exprSql} AS cur_acc,
              _cao.account_id AS ov_acc
       FROM turns t
       ${joinSql}
       WHERE t.source IN ${srcFilter}
         AND ${tsExprSql} > 0
         AND ${tsExprSql} >= ?`
    )
    .all(effMs);

  let affectedTurns = 0;
  const affectedConvs = new Set();
  const fromAccounts = {};

  for (const r of rows) {
    if (r.ov_acc) continue; // explicit per-conversation override stays pinned
    const nextAcc = resolveFromIntervals(simBySource[r.source] || [], r.turn_ts);
    if (nextAcc !== r.cur_acc) {
      affectedTurns++;
      affectedConvs.add(r.conversation_id);
      fromAccounts[r.cur_acc] = (fromAccounts[r.cur_acc] || 0) + 1;
    }
  }

  return {
    accountId: accId,
    source: src,
    effectiveFromMs: effMs,
    affectedTurns,
    affectedConversations: affectedConvs.size,
    fromAccounts,
  };
}

export function addAccountSwitch(
  db,
  {
    accountId,
    source = 'all',
    effectiveFromMs = null,
    note = '',
    origin = 'manual',
    confidence = 'exact',
    undoSnapshot = null,
  } = {},
  nowMs = Date.now()
) {
  ensureAccountSchema(db, nowMs);
  const accId = String(accountId || '').trim();
  if (!accId) throw new Error('accountId is required');
  const acc = db.prepare('SELECT id, archived_at FROM accounts WHERE id = ?').get(accId);
  if (!acc) throw new Error(`Account "${accId}" not found`);
  if (acc.archived_at != null) throw new Error('Cannot switch to an archived account');

  const src = normalizeSwitchSource(source);
  // Server-side Date.now() when effectiveFromMs is omitted (avoids browser clock skew).
  const effMs = parseOptionalEffectiveMs(effectiveFromMs, nowMs);
  const cleanNote = String(note || '').trim().slice(0, 160);
  const cleanOrigin = normalizeSwitchOrigin(origin);
  const cleanConfidence = normalizeSwitchConfidence(confidence);
  let snapshotJson = null;
  if (undoSnapshot && typeof undoSnapshot === 'object') {
    snapshotJson = JSON.stringify(undoSnapshot);
  } else if (typeof undoSnapshot === 'string' && undoSnapshot.trim()) {
    const parsed = safeParseJsonObj(undoSnapshot);
    if (parsed) snapshotJson = JSON.stringify(parsed);
  }

  let insertedId = null;
  db.exec('BEGIN IMMEDIATE');
  try {
    const info = db
      .prepare(
        `INSERT INTO account_switches (source, account_id, effective_from_ms, note, origin, confidence, undo_snapshot, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(src, accId, effMs, cleanNote, cleanOrigin, cleanConfidence, snapshotJson, nowMs);
    insertedId = Number(info.lastInsertRowid);
    rebuildAccountIntervals(db, { inTx: true });
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  const row = db.prepare('SELECT * FROM account_switches WHERE id = ?').get(insertedId);
  return {
    switchEntry: formatSwitchRow(row),
    state: listAccountsState(db, nowMs),
  };
}

/**
 * Atomically validate and update an existing switch record + rebuild intervals
 * inside a single SQLite transaction so validation errors never delete the original switch.
 */
export function updateAccountSwitch(
  db,
  { id, accountId, source = 'all', effectiveFromMs = null, note = '' } = {},
  nowMs = Date.now()
) {
  ensureAccountSchema(db, nowMs);
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('Invalid switch id');
  }
  const existing = db.prepare('SELECT * FROM account_switches WHERE id = ?').get(numId);
  if (!existing) {
    throw new Error(`Switch "${numId}" not found`);
  }

  const accId = String(accountId || '').trim();
  if (!accId) throw new Error('accountId is required');
  const acc = db.prepare('SELECT id, archived_at FROM accounts WHERE id = ?').get(accId);
  if (!acc) throw new Error(`Account "${accId}" not found`);
  if (acc.archived_at != null) throw new Error('Cannot switch to an archived account');

  const src = normalizeSwitchSource(source);
  const effMs = parseOptionalEffectiveMs(effectiveFromMs, nowMs);
  const cleanNote = String(note || '').trim().slice(0, 160);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE account_switches
       SET source = ?, account_id = ?, effective_from_ms = ?, note = ?, origin = 'manual', confidence = 'exact', undo_snapshot = NULL
       WHERE id = ?`
    ).run(src, accId, effMs, cleanNote, numId);
    rebuildAccountIntervals(db, { inTx: true });
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  const row = db.prepare('SELECT * FROM account_switches WHERE id = ?').get(numId);
  return {
    switchEntry: formatSwitchRow(row),
    state: listAccountsState(db, nowMs),
  };
}

/**
 * Append auto-created quota anchor IDs into an existing switch's `undo_snapshot`
 * so `undoAccountSwitch()` can losslessly remove those anchors too.
 */
export function recordSwitchUndoAnchors(db, switchId, anchorIds = []) {
  const numId = Number(switchId);
  if (!Number.isInteger(numId) || numId <= 0) return false;
  const cleanIds = Array.from(
    new Set(
      (Array.isArray(anchorIds) ? anchorIds : [])
        .map((x) => Number(x))
        .filter((x) => Number.isInteger(x) && x > 0)
    )
  );
  if (cleanIds.length === 0) return false;
  const existing = db.prepare('SELECT undo_snapshot FROM account_switches WHERE id = ?').get(numId);
  if (!existing) return false;
  const snap = safeParseJsonObj(existing.undo_snapshot) || {};
  const prev = Array.isArray(snap.createdAnchorIds)
    ? snap.createdAnchorIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
    : [];
  const merged = Array.from(new Set([...prev, ...cleanIds]));
  const prevUids =
    snap.createdAnchorUids && typeof snap.createdAnchorUids === 'object' && !Array.isArray(snap.createdAnchorUids)
      ? { ...snap.createdAnchorUids }
      : {};
  try {
    const qaCols = db.prepare('PRAGMA table_info(quota_anchors)').all();
    if (qaCols.some((c) => c.name === 'anchor_uid')) {
      const uidStmt = db.prepare('SELECT anchor_uid FROM quota_anchors WHERE id = ?');
      for (const aid of cleanIds) {
        const row = uidStmt.get(aid);
        if (row?.anchor_uid) {
          prevUids[String(aid)] = String(row.anchor_uid);
        }
      }
    }
  } catch {
    // ignore if quota_anchors does not exist yet
  }
  db.prepare('UPDATE account_switches SET undo_snapshot = ? WHERE id = ?').run(
    JSON.stringify({ ...snap, createdAnchorIds: merged, createdAnchorUids: prevUids }),
    numId
  );
  return true;
}

/**
 * Losslessly undo a switch (especially auto-applied switches with `undo_snapshot`),
 * removing the switch entry, any auto-created quota anchors recorded in `undo_snapshot`,
 * restoring any auto-updated tier metadata, and rebuilding intervals.
 */
export function undoAccountSwitch(db, switchId, nowMs = Date.now()) {
  ensureAccountSchema(db, nowMs);
  const numId = Number(switchId);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('Invalid switch id');
  }
  const existing = db.prepare('SELECT * FROM account_switches WHERE id = ?').get(numId);
  if (!existing) {
    throw new Error(`Switch "${numId}" not found`);
  }

  const snap = safeParseJsonObj(existing.undo_snapshot);
  let restoredAccountTier = false;
  const removedAnchorIds = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM account_switches WHERE id = ?').run(numId);
    if (Array.isArray(snap?.createdAnchorIds) && snap.createdAnchorIds.length > 0) {
      const hasQuotaAnchors = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quota_anchors'").get()
      );
      if (hasQuotaAnchors) {
        const hasTombstones = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_tombstones'").get()
        );
        const qaCols = db.prepare('PRAGMA table_info(quota_anchors)').all();
        const hasAnchorUidCol = qaCols.some((c) => c.name === 'anchor_uid');
        const hasOriginCol = qaCols.some((c) => c.name === 'origin_machine_id');
        const hasAnchorUid = hasTombstones && hasAnchorUidCol;
        const expectedUidMap =
          snap.createdAnchorUids && typeof snap.createdAnchorUids === 'object' ? snap.createdAnchorUids : {};
        for (const rawAid of snap.createdAnchorIds) {
          const aid = Number(rawAid);
          if (!Number.isInteger(aid) || aid <= 0) continue;
          const row = db
            .prepare(
              `SELECT account_id${hasAnchorUidCol ? ', anchor_uid' : ''}${hasOriginCol ? ', origin_machine_id' : ''} FROM quota_anchors WHERE id = ?`
            )
            .get(aid);
          if (!row) continue;
          // Protect user-edited/rebound anchors: only undo if the anchor still belongs to this switch's
          // account and (when UID was recorded) still carries the exact original anchor_uid.
          if (row.account_id && existing.account_id && row.account_id !== existing.account_id) {
            continue;
          }
          const expectedUid = expectedUidMap[String(aid)];
          if (hasAnchorUidCol && row.anchor_uid) {
            // On sync-enabled rows carrying an anchor_uid, require an exact recorded original UID
            // so legacy ID-only undo snapshots never delete or tombstone subsequently edited anchors.
            if (!expectedUid || String(row.anchor_uid) !== String(expectedUid)) {
              continue;
            }
          }
          if (hasAnchorUid && row.anchor_uid) {
            db.prepare(
              `INSERT OR REPLACE INTO sync_tombstones (kind, entity_id, merged_into, deleted_at, origin_machine_id)
               VALUES ('quota_anchor', ?, '', ?, ?)`
            ).run(row.anchor_uid, nowMs, row.origin_machine_id || '');
          }
          const info = db.prepare('DELETE FROM quota_anchors WHERE id = ?').run(aid);
          if (info.changes > 0) removedAnchorIds.push(aid);
        }
      }
    }
    if (snap?.prevAccountTier && typeof snap.prevAccountTier === 'object' && snap.prevAccountTier.accountId) {
      const accCols = db.prepare('PRAGMA table_info(accounts)').all();
      const hasSyncCols = accCols.some((c) => c.name === 'field_versions_json');
      const targetAcc = db
        .prepare(
          `SELECT id, tier, tier_source${hasSyncCols ? ', field_versions_json, origin_machine_id' : ''} FROM accounts WHERE id = ?`
        )
        .get(snap.prevAccountTier.accountId);
      // Only roll back auto-written tier if user has not subsequently edited the tier manually
      if (targetAcc && normalizeTierSource(targetAcc.tier_source) === 'auto_plan_tier') {
        const prevTier = normalizeAccountTier(snap.prevAccountTier.tier);
        const prevTierSource = normalizeTierSource(snap.prevAccountTier.tierSource);
        const prevTierChangedAt =
          snap.prevAccountTier.tierChangedAt != null ? Math.round(Number(snap.prevAccountTier.tierChangedAt)) : null;
        if (hasSyncCols) {
          const nextFvJson = stampAccountFieldVersions(
            targetAcc.field_versions_json,
            { tier: { value: prevTier, source: prevTierSource, changedAt: prevTierChangedAt } },
            { nowMs, authorMachineId: String(targetAcc.origin_machine_id || '') }
          );
          db.prepare(
            `UPDATE accounts
             SET tier = ?, tier_source = ?, tier_changed_at = ?, updated_at = ?, field_versions_json = ?
             WHERE id = ?`
          ).run(prevTier, prevTierSource, prevTierChangedAt, nowMs, nextFvJson, snap.prevAccountTier.accountId);
        } else {
          db.prepare(
            `UPDATE accounts
             SET tier = ?, tier_source = ?, tier_changed_at = ?
             WHERE id = ?`
          ).run(prevTier, prevTierSource, prevTierChangedAt, snap.prevAccountTier.accountId);
        }
        restoredAccountTier = true;
      }
    }
    rebuildAccountIntervals(db, { inTx: true });
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  return {
    undone: true,
    switchId: numId,
    restoredAccountTier,
    removedAnchorIds,
    state: listAccountsState(db, nowMs),
  };
}

/**
 * Promote a CLI-only switch (`source = 'cli'`) to apply to both CLI and Desktop (`source = 'all'`)
 * upon explicit user confirmation.
 */
export function syncSwitchToDesktop(db, switchId, nowMs = Date.now()) {
  ensureAccountSchema(db, nowMs);
  const numId = Number(switchId);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('Invalid switch id');
  }
  const existing = db.prepare('SELECT * FROM account_switches WHERE id = ?').get(numId);
  if (!existing) {
    throw new Error(`Switch "${numId}" not found`);
  }
  if (existing.source === 'all') {
    return {
      synced: false,
      alreadyAll: true,
      switchEntry: formatSwitchRow(existing),
      state: listAccountsState(db, nowMs),
    };
  }
  if (existing.source !== 'cli') {
    throw new Error(`Only 'cli' switches can be synced to desktop (got '${existing.source}')`);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE account_switches SET source = 'all' WHERE id = ?").run(numId);
    rebuildAccountIntervals(db, { inTx: true });
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  const updated = db.prepare('SELECT * FROM account_switches WHERE id = ?').get(numId);
  return {
    synced: true,
    alreadyAll: false,
    switchEntry: formatSwitchRow(updated),
    state: listAccountsState(db, nowMs),
  };
}

export function deleteAccountSwitch(db, switchId, nowMs = Date.now()) {
  ensureAccountSchema(db, nowMs);
  const numId = Number(switchId);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('Invalid switch id');
  }
  let deleted = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const info = db.prepare('DELETE FROM account_switches WHERE id = ?').run(numId);
    deleted = info.changes > 0;
    if (deleted) {
      rebuildAccountIntervals(db, { inTx: true });
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
  return {
    deleted,
    state: listAccountsState(db, nowMs),
  };
}

export function setConversationAccountOverride(
  db,
  { conversationId, accountId } = {},
  nowMs = Date.now()
) {
  ensureAccountSchema(db, nowMs);
  const cid = String(conversationId || '').trim();
  if (!CONVERSATION_ID_RE.test(cid)) {
    throw new Error('Invalid conversationId format');
  }
  if (accountId === null || accountId === undefined || String(accountId).trim() === '') {
    db.prepare('DELETE FROM conversation_account_overrides WHERE conversation_id = ?').run(cid);
    return { conversationId: cid, accountId: null, cleared: true };
  }
  const accId = String(accountId).trim();
  const acc = db.prepare('SELECT id FROM accounts WHERE id = ?').get(accId);
  if (!acc) throw new Error(`Account "${accId}" not found`);

  db.prepare(
    `INSERT INTO conversation_account_overrides (conversation_id, account_id, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       account_id = excluded.account_id,
       updated_at = excluded.updated_at`
  ).run(cid, accId, nowMs);
  return { conversationId: cid, accountId: accId, cleared: false };
}

/**
 * Helper for CLI `--at` parsing: supports relative offsets (`-30m`, `-2h`, `-1d`, `now`)
 * as well as ISO timestamps / `YYYY-MM-DD HH:mm`.
 */
export function parseSwitchAtArg(raw, nowMs = Date.now()) {
  if (raw === null || raw === undefined || raw === '' || String(raw).trim().toLowerCase() === 'now') {
    return nowMs;
  }
  const s = String(raw).trim();
  const rel = s.match(/^-(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i);
  if (rel) {
    const val = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === 's' ? 1000 : unit === 'm' ? 60000 : unit === 'h' ? 3600000 : 86400000;
    return Math.round(nowMs - val * mult);
  }
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s) ? s.replace(/\s+/, 'T') : s;
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --at timestamp: "${s}" (use e.g. -30m, -2h, or YYYY-MM-DD HH:mm)`);
  }
  return parsed;
}
