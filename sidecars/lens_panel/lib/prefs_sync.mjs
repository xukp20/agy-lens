/**
 * Cross-device User Preferences & Pricing Overrides Sync (`lib/prefs_sync.mjs`).
 *
 * Design invariants:
 * - Strict whitelist of device-independent preferences & custom model pricing overrides.
 *   Never syncs machine-local paths, ports, OS-bound `desktopSyncMode`, local `account_id`
 *   references, or transient `ui_state` layout/view flags.
 * - Three-state field CRDT (`explicit > native baseline > unset`) prevents untouched defaults
 *   on new devices from clobbering existing policies and preserves zero-regression upgrades.
 * - Per-`syncGroupId` isolation prevents remote preferences or tombstones from leaking across
 *   independent sync groups while preserving state across same-group remote migrations.
 * - Short-lived interprocess file lock (`prefs_sync.lock`) guards all local user-intent writes
 *   and remote preference applications against cross-process lost updates (CLI vs sidecar).
 * - Echo-free application: remote updates write directly to target JSON files without stamping
 *   new local explicit timestamps.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_GAP_BREAKPOINTS_SEC,
  LEGACY_DEFAULT_GAP_BREAKPOINTS_SEC,
  sanitizeGapBreakpointsSec,
} from './cache_observatory.mjs';
import {
  DEFAULT_AUTO_QUOTA_CONFIG,
  sanitizeAutoQuotaConfig,
} from './auto_quota.mjs';
import {
  ACCOUNTS_SETTINGS_FILENAME,
  loadAccountsSettings,
  sanitizeAccountsSettings,
} from './accounts.mjs';
import {
  DEFAULT_QUOTA_ESTIMATION_SETTINGS,
  QUOTA_ESTIMATION_SETTINGS_FILENAME,
  loadQuotaEstimationSettings,
  sanitizeQuotaEstimationSettings,
} from './quota_hierarchy.mjs';
import {
  clearPricingJsonCache,
  getOverridesPath,
  inferPool,
  writeJsonAtomic,
} from './pricing.mjs';

export const PREFS_SYNC_STATE_FILE = 'prefs_sync_state.json';
export const PREFS_SYNC_LOCK_FILE = 'prefs_sync.lock.db';
export const PREFS_FUTURE_SKEW_POLICY_MS = 10 * 60_000;

const MAX_UNKNOWN_KEYS = 200;
const MAX_UNKNOWN_VALUE_BYTES = 4096;
const MAX_PRICING_NOTES_LEN = 512;
const MAX_CANONICAL_ID_LEN = 128;

export const VALID_MODULE_IDS = Object.freeze([
  'live-context',
  'cache-diagnostics',
  'io-flow',
  'model-cost',
  'calendar-trends',
  'cache-observatory',
  'request-speed',
  'quota-budget',
]);
const VALID_MODULE_SET = new Set(VALID_MODULE_IDS);

export const OBS_MATRIX_METRIC_ORDER = Object.freeze([
  'weightedHit',
  'keepRate',
  'avgCost',
  'totalCost',
  'missPenalty',
  'turns',
]);
const OBS_MATRIX_METRIC_SET = new Set(OBS_MATRIX_METRIC_ORDER);

// In-process re-entrancy refcount for `withPrefsLock` so nested calls in the same stack never deadlock.
const _heldLocks = new Map();

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Short-lived synchronous OS-kernel interprocess mutex (`BEGIN EXCLUSIVE` on a dedicated
 * SQLite lock database) guarding preference state + settings JSON RMW.
 * Automatically released by the OS kernel (`fcntl`/`LockFileEx`) even on SIGKILL — zero
 * stale lockfiles and zero reclaim TOCTOU across Linux, macOS, and Windows.
 */
export function withPrefsLock(dataDir, fn, { maxWaitMs = 1500 } = {}) {
  if (!dataDir) return fn();
  mkdirSync(dataDir, { recursive: true });
  const lockPath = resolve(join(dataDir, PREFS_SYNC_LOCK_FILE));
  const heldCount = _heldLocks.get(lockPath) || 0;
  if (heldCount > 0) {
    _heldLocks.set(lockPath, heldCount + 1);
    try {
      return fn();
    } finally {
      const next = (_heldLocks.get(lockPath) || 1) - 1;
      if (next <= 0) _heldLocks.delete(lockPath);
      else _heldLocks.set(lockPath, next);
    }
  }

  const timeoutMs = Math.max(50, Math.round(Number(maxWaitMs) || 1500));
  const db = new DatabaseSync(lockPath);
  let locked = false;
  try {
    db.exec(`PRAGMA busy_timeout = ${timeoutMs}`);
    try {
      db.exec('BEGIN EXCLUSIVE');
      locked = true;
    } catch (err) {
      if (/locked|busy/i.test(String(err?.message || ''))) {
        const lockErr = new Error('Preferences file lock timed out; please retry shortly');
        lockErr.code = 'PREFS_LOCK_TIMEOUT';
        throw lockErr;
      }
      throw err;
    }

    _heldLocks.set(lockPath, 1);
    try {
      return fn();
    } finally {
      const next = (_heldLocks.get(lockPath) || 1) - 1;
      if (next <= 0) _heldLocks.delete(lockPath);
      else _heldLocks.set(lockPath, next);
    }
  } finally {
    if (locked) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Deterministic canonical JSON value (sorted object keys recursively) for content-hash stability.
 */
export function canonicalizeJsonValue(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalizeJsonValue);
  const out = {};
  for (const k of Object.keys(val).sort()) {
    if (val[k] !== undefined) {
      out[k] = canonicalizeJsonValue(val[k]);
    }
  }
  return out;
}

export function canonicalJsonString(val) {
  return JSON.stringify(canonicalizeJsonValue(val));
}

function deepEqualCanonical(a, b) {
  return canonicalJsonString(a) === canonicalJsonString(b);
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isStrictFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isSameNumberArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Number(v) === Number(b[i]));
}

function validateStrictModuleOrder(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false };
  const seen = new Set();
  const out = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !VALID_MODULE_SET.has(id) || seen.has(id)) {
      return { ok: false };
    }
    seen.add(id);
    out.push(id);
  }
  return { ok: true, value: out };
}

function validateStrictObsMatrix(raw) {
  if (!isPlainObject(raw)) return { ok: false };
  const primary = raw.obsMatrixPrimary;
  const subs = raw.obsMatrixSubMetrics;
  if (typeof primary !== 'string' || !OBS_MATRIX_METRIC_SET.has(primary)) return { ok: false };
  if (!Array.isArray(subs)) return { ok: false };
  const subSet = new Set();
  for (const id of subs) {
    if (typeof id !== 'string' || !OBS_MATRIX_METRIC_SET.has(id) || id === primary) {
      return { ok: false };
    }
    subSet.add(id);
  }
  return {
    ok: true,
    value: {
      obsMatrixPrimary: primary,
      obsMatrixSubMetrics: OBS_MATRIX_METRIC_ORDER.filter((id) => subSet.has(id)),
    },
  };
}

function validateStrictGapBreakpoints(raw) {
  if (!isPlainObject(raw)) return { ok: false };
  const arr = raw.obsGapBreakpointsSec;
  if (!Array.isArray(arr) || arr.length === 0 || arr.length > 16) return { ok: false };
  for (const x of arr) {
    if (!isStrictFiniteNumber(x) || x <= 0) return { ok: false };
  }
  const normalized = sanitizeGapBreakpointsSec(arr);
  if (!isSameNumberArray(arr, normalized)) return { ok: false };
  return {
    ok: true,
    value: {
      obsGapBreakpointsSec: normalized,
      obsGapBreakpointsVersion: 2,
    },
  };
}

function validateStrictQuotaCalib(raw) {
  if (!isPlainObject(raw)) return { ok: false };
  const mode = raw.quotaCalibMode;
  const factors = raw.quotaManualFactors;
  if (mode !== 'auto' && mode !== 'manual') return { ok: false };
  if (!isPlainObject(factors)) return { ok: false };
  if (typeof factors.M !== 'boolean' || typeof factors.C !== 'boolean' || typeof factors.O !== 'boolean') {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      quotaCalibMode: mode,
      quotaManualFactors: { M: factors.M, C: factors.C, O: factors.O },
    },
  };
}

function validateStrictNumberRange(raw, min, max, integer = false) {
  if (!isStrictFiniteNumber(raw)) return { ok: false };
  if (raw < min || raw > max) return { ok: false };
  const norm = integer ? Math.round(raw) : Math.round(raw * 100) / 100;
  if (integer && norm !== raw) return { ok: false };
  return { ok: true, value: norm };
}

function validateStrictBool(raw) {
  return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false };
}

/**
 * Complete whitelist specification for synced preference fields.
 * Each entry defines strict inbound validation (`validate`), code default (`defaultValue`),
 * and target storage domain (`domain`).
 */
export const PREF_FIELD_SPECS = (() => {
  const specs = {
    'settings.lang': {
      domain: 'settings',
      defaultValue: 'zh-CN',
      validate: (v) => (v === 'en' || v === 'zh-CN' ? { ok: true, value: v } : { ok: false }),
    },
    'settings.moduleOrder': {
      domain: 'settings',
      defaultValue: [...VALID_MODULE_IDS],
      validate: validateStrictModuleOrder,
    },
    'settings.quotaDisplayMode': {
      domain: 'settings',
      defaultValue: 'remaining',
      validate: (v) => (v === 'remaining' || v === 'used' ? { ok: true, value: v } : { ok: false }),
    },
    'settings.tpsAggMode': {
      domain: 'settings',
      defaultValue: 'weighted',
      validate: (v) => (v === 'weighted' || v === 'p50' ? { ok: true, value: v } : { ok: false }),
    },
    'settings.obsMatrix': {
      domain: 'settings',
      defaultValue: { obsMatrixPrimary: 'weightedHit', obsMatrixSubMetrics: ['keepRate', 'avgCost'] },
      validate: validateStrictObsMatrix,
    },
    'settings.obsGapBreakpoints': {
      domain: 'settings',
      defaultValue: { obsGapBreakpointsSec: [...DEFAULT_GAP_BREAKPOINTS_SEC], obsGapBreakpointsVersion: 2 },
      validate: validateStrictGapBreakpoints,
    },
    'settings.quotaCalib': {
      domain: 'settings',
      defaultValue: { quotaCalibMode: 'auto', quotaManualFactors: { M: false, C: false, O: false } },
      validate: validateStrictQuotaCalib,
    },
    'settings.autoQuota.intervalMinutes': {
      domain: 'settings',
      defaultValue: DEFAULT_AUTO_QUOTA_CONFIG.intervalMinutes,
      validate: (v) => validateStrictNumberRange(v, 5, 1440, true),
    },
    'settings.autoQuota.minTurns': {
      domain: 'settings',
      defaultValue: DEFAULT_AUTO_QUOTA_CONFIG.minTurns,
      validate: (v) => validateStrictNumberRange(v, 0, 10000, true),
    },
    'settings.autoQuota.minSpendUsd': {
      domain: 'settings',
      defaultValue: DEFAULT_AUTO_QUOTA_CONFIG.minSpendUsd,
      validate: (v) => validateStrictNumberRange(v, 0, 10000, false),
    },
    'settings.autoQuota.minSpendUsd3p': {
      domain: 'settings',
      defaultValue: DEFAULT_AUTO_QUOTA_CONFIG.minSpendUsd3p,
      validate: (v) => validateStrictNumberRange(v, 0, 10000, false),
    },
    'settings.autoQuota.include5h': {
      domain: 'settings',
      defaultValue: DEFAULT_AUTO_QUOTA_CONFIG.include5h,
      validate: validateStrictBool,
    },
    'accounts.autoApplyEmailSwitch': {
      domain: 'accounts',
      defaultValue: true,
      validate: validateStrictBool,
    },
    'accounts.autoApplyFingerprintSwitch': {
      domain: 'accounts',
      defaultValue: false,
      validate: validateStrictBool,
    },
    'quotaEst.mode': {
      domain: 'quotaEst',
      defaultValue: DEFAULT_QUOTA_ESTIMATION_SETTINGS.mode,
      validate: (v) => (v === 'hierarchical' || v === 'legacy' ? { ok: true, value: v } : { ok: false }),
    },
    'quotaEst.useHistory': {
      domain: 'quotaEst',
      defaultValue: DEFAULT_QUOTA_ESTIMATION_SETTINGS.useHistory,
      validate: validateStrictBool,
    },
    'quotaEst.useCrossWindow': {
      domain: 'quotaEst',
      defaultValue: DEFAULT_QUOTA_ESTIMATION_SETTINGS.useCrossWindow,
      validate: validateStrictBool,
    },
    'quotaEst.useCrossAccount': {
      domain: 'quotaEst',
      defaultValue: DEFAULT_QUOTA_ESTIMATION_SETTINGS.useCrossAccount,
      validate: validateStrictBool,
    },
    'quotaEst.useTierPriors': {
      domain: 'quotaEst',
      defaultValue: DEFAULT_QUOTA_ESTIMATION_SETTINGS.useTierPriors,
      validate: validateStrictBool,
    },
  };
  for (const modId of VALID_MODULE_IDS) {
    specs[`settings.modules.${modId}`] = {
      domain: 'settings',
      moduleId: modId,
      defaultValue: true,
      validate: validateStrictBool,
    };
  }
  return Object.freeze(specs);
})();

export function validatePrefValue(key, raw) {
  const spec = PREF_FIELD_SPECS[key];
  if (!spec) return { known: false, ok: false };
  const res = spec.validate(raw);
  return { known: true, ...res };
}

function validateNullableNonNegNum(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (!isStrictFiniteNumber(raw) || raw < 0 || raw > 1e9) return { ok: false };
  return { ok: true, value: raw };
}

/**
 * Strictly validate a pricing override record (or `null` deletion tombstone).
 */
export function validatePricingOverrideValue(canonicalId, raw) {
  if (typeof canonicalId !== 'string' || !canonicalId.trim() || canonicalId.length > MAX_CANONICAL_ID_LEN) {
    return { ok: false };
  }
  if (raw === null) return { ok: true, value: null };
  if (!isPlainObject(raw)) return { ok: false };

  const pool = raw.pool === 'gemini' || raw.pool === '3p' ? raw.pool : inferPool(canonicalId);
  if (raw.pool !== undefined && raw.pool !== 'gemini' && raw.pool !== '3p') return { ok: false };

  const eff = typeof raw.effective_from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.effective_from)
    ? raw.effective_from
    : null;
  if (raw.effective_from !== undefined && eff === null) return { ok: false };

  const reqNums = ['input_per_1m', 'output_per_1m', 'thinking_per_1m', 'cache_read_per_1m', 'cache_write_per_1m'];
  const parsedReq = {};
  for (const k of reqNums) {
    if (!isStrictFiniteNumber(raw[k]) || raw[k] < 0 || raw[k] > 1e6) return { ok: false };
    parsedReq[k] = raw[k];
  }

  const thr = validateNullableNonNegNum(raw.long_context_threshold);
  const inAbv = validateNullableNonNegNum(raw.input_above_per_1m);
  const outAbv = validateNullableNonNegNum(raw.output_above_per_1m);
  const thinkAbv = validateNullableNonNegNum(raw.thinking_above_per_1m);
  const crAbv = validateNullableNonNegNum(raw.cache_read_above_per_1m);
  const cwAbv = validateNullableNonNegNum(raw.cache_write_above_per_1m);
  if (!thr.ok || !inAbv.ok || !outAbv.ok || !thinkAbv.ok || !crAbv.ok || !cwAbv.ok) {
    return { ok: false };
  }
  if (raw.notes !== undefined && typeof raw.notes !== 'string') return { ok: false };

  return {
    ok: true,
    value: {
      pool,
      effective_from: eff || new Date().toISOString().slice(0, 10),
      ...parsedReq,
      long_context_threshold: thr.value && thr.value > 0 ? thr.value : null,
      input_above_per_1m: inAbv.value,
      output_above_per_1m: outAbv.value,
      thinking_above_per_1m: thinkAbv.value ?? outAbv.value,
      cache_read_above_per_1m: crAbv.value,
      cache_write_above_per_1m: cwAbv.value,
      notes: typeof raw.notes === 'string' ? raw.notes.slice(0, MAX_PRICING_NOTES_LEN) : 'User override',
    },
  };
}

function defaultGroupBucket() {
  return {
    fields: {},
    pricing: {},
    unknown: {},
    peerAppliedShas: {},
    pendingDiskApply: false,
    pendingPeerIds: [],
  };
}

function defaultPrefsSyncState() {
  return {
    schemaVersion: 1,
    seededBaselineAt: 0,
    local: {
      fields: {},
      pricing: {},
    },
    localPending: {
      syncGroupId: '',
      fields: {},
      pricing: {},
    },
    groups: {},
  };
}

function sanitizeRecordMeta(rec, { allowVia = false } = {}) {
  if (!isPlainObject(rec)) return null;
  const ts = Number(rec.ts);
  const o = typeof rec.o === 'string' ? rec.o.trim().slice(0, 64) : '';
  if (!Number.isSafeInteger(ts) || ts < 0 || !o) return null;
  const baseline = Boolean(rec.baseline);
  const via = allowVia && typeof rec.via === 'string' && rec.via.trim() ? rec.via.trim().slice(0, 64) : '';
  return {
    v: rec.v,
    ts: baseline ? 0 : ts,
    o,
    ...(baseline ? { baseline: true } : {}),
    ...(via ? { via } : {}),
  };
}

export function loadPrefsSyncState(dataDir) {
  if (!dataDir) return defaultPrefsSyncState();
  const raw = readJsonSafe(join(dataDir, PREFS_SYNC_STATE_FILE));
  if (!isPlainObject(raw)) return defaultPrefsSyncState();
  const out = defaultPrefsSyncState();
  out.seededBaselineAt = Number.isSafeInteger(Number(raw.seededBaselineAt)) && Number(raw.seededBaselineAt) > 0
    ? Number(raw.seededBaselineAt)
    : 0;

  if (isPlainObject(raw.local)) {
    if (isPlainObject(raw.local.fields)) {
      for (const [k, rec] of Object.entries(raw.local.fields)) {
        if (!PREF_FIELD_SPECS[k]) continue;
        const m = sanitizeRecordMeta(rec);
        if (!m) continue;
        const check = validatePrefValue(k, m.v);
        if (check.ok) out.local.fields[k] = { ...m, v: check.value };
      }
    }
    if (isPlainObject(raw.local.pricing)) {
      for (const [cid, rec] of Object.entries(raw.local.pricing)) {
        const m = sanitizeRecordMeta(rec);
        if (!m) continue;
        const check = validatePricingOverrideValue(cid, m.v);
        if (check.ok) out.local.pricing[cid] = { ...m, v: check.value };
      }
    }
  }

  if (isPlainObject(raw.localPending)) {
    out.localPending.syncGroupId = typeof raw.localPending.syncGroupId === 'string' ? raw.localPending.syncGroupId : '';
    if (isPlainObject(raw.localPending.fields)) {
      for (const [k, rec] of Object.entries(raw.localPending.fields)) {
        if (!PREF_FIELD_SPECS[k]) continue;
        const m = sanitizeRecordMeta(rec);
        if (!m) continue;
        const check = validatePrefValue(k, m.v);
        if (check.ok) out.localPending.fields[k] = { ...m, v: check.value };
      }
    }
    if (isPlainObject(raw.localPending.pricing)) {
      for (const [cid, rec] of Object.entries(raw.localPending.pricing)) {
        const m = sanitizeRecordMeta(rec);
        if (!m) continue;
        const check = validatePricingOverrideValue(cid, m.v);
        if (check.ok) out.localPending.pricing[cid] = { ...m, v: check.value };
      }
    }
  }

  if (isPlainObject(raw.groups)) {
    for (const [gid, gRaw] of Object.entries(raw.groups)) {
      if (!gid || !isPlainObject(gRaw)) continue;
      const g = defaultGroupBucket();
      g.pendingDiskApply = Boolean(gRaw.pendingDiskApply);
      g.pendingPeerIds = Array.isArray(gRaw.pendingPeerIds)
        ? [...new Set(gRaw.pendingPeerIds.map((p) => String(p || '').trim()).filter(Boolean))]
        : [];
      if (isPlainObject(gRaw.peerAppliedShas)) {
        for (const [pid, sha] of Object.entries(gRaw.peerAppliedShas)) {
          if (typeof pid === 'string' && pid && typeof sha === 'string' && sha) {
            g.peerAppliedShas[pid] = sha;
          }
        }
      }
      if (isPlainObject(gRaw.fields)) {
        for (const [k, rec] of Object.entries(gRaw.fields)) {
          if (!PREF_FIELD_SPECS[k] || !isPlainObject(rec)) continue;
          const m = sanitizeRecordMeta(rec, { allowVia: true });
          let entry = null;
          if (m) {
            const check = validatePrefValue(k, m.v);
            if (check.ok) entry = { ...m, v: check.value };
          }
          const unapplied = sanitizeRecordMeta(rec.unapplied, { allowVia: true });
          if (entry) {
            if (unapplied) entry.unapplied = unapplied;
            g.fields[k] = entry;
          } else if (unapplied) {
            // Only unapplied future-enum value exists so far
            g.fields[k] = { unapplied };
          }
        }
      }
      if (isPlainObject(gRaw.pricing)) {
        for (const [cid, rec] of Object.entries(gRaw.pricing)) {
          const m = sanitizeRecordMeta(rec, { allowVia: true });
          if (!m) continue;
          const check = validatePricingOverrideValue(cid, m.v);
          if (check.ok) g.pricing[cid] = { ...m, v: check.value };
        }
      }
      if (isPlainObject(gRaw.unknown)) {
        let count = 0;
        for (const [k, rec] of Object.entries(gRaw.unknown)) {
          if (count >= MAX_UNKNOWN_KEYS) break;
          if (typeof k !== 'string' || !k || k.length > 128 || PREF_FIELD_SPECS[k]) continue;
          const m = sanitizeRecordMeta(rec);
          if (!m) continue;
          if (Buffer.byteLength(canonicalJsonString(m.v), 'utf-8') > MAX_UNKNOWN_VALUE_BYTES) continue;
          g.unknown[k] = m;
          count++;
        }
      }
      out.groups[gid] = g;
    }
  }
  return out;
}

export function savePrefsSyncState(dataDir, state) {
  if (!dataDir) return;
  mkdirSync(dataDir, { recursive: true });
  writeJsonAtomic(join(dataDir, PREFS_SYNC_STATE_FILE), state, true);
}

/**
 * Compare two normalized CRDT records (`explicit > native baseline > inherited baseline`).
 * Returns >0 if `candidate` wins over `current`, <0 if `current` wins, 0 if identical.
 */
export function comparePrefRecords(candidate, current, localMachineId = '') {
  if (!candidate && !current) return 0;
  if (candidate && !current) return 1;
  if (!candidate && current) return -1;

  const candBase = Boolean(candidate.baseline);
  const curBase = Boolean(current.baseline);
  if (!candBase && curBase) return 1;
  if (candBase && !curBase) return -1;

  if (candBase && curBase) {
    const curIsNative = Boolean(localMachineId && current.o === localMachineId);
    const candIsNative = Boolean(localMachineId && candidate.o === localMachineId);
    if (curIsNative && !candIsNative) return -1;
    if (candIsNative && !curIsNative) return 1;
    // Two inherited baselines (or both native): deterministic total order by (ts, o)
    if (candidate.ts !== current.ts) return candidate.ts > current.ts ? 1 : -1;
    if (candidate.o !== current.o) return candidate.o > current.o ? 1 : -1;
    return 0;
  }

  // Both explicit: LWW by (ts, originMachineId)
  if (candidate.ts !== current.ts) return candidate.ts > current.ts ? 1 : -1;
  if (candidate.o !== current.o) return candidate.o > current.o ? 1 : -1;
  return 0;
}

function readLocalSettingsNormalized(dataDir) {
  const raw = readJsonSafe(join(dataDir, 'settings.json'));
  if (!isPlainObject(raw)) return {};
  const out = { ...raw };
  if (
    Number(out.obsGapBreakpointsVersion || 0) < 2 &&
    isSameNumberArray(out.obsGapBreakpointsSec, LEGACY_DEFAULT_GAP_BREAKPOINTS_SEC)
  ) {
    out.obsGapBreakpointsSec = [...DEFAULT_GAP_BREAKPOINTS_SEC];
  }
  out.obsGapBreakpointsVersion = 2;
  return out;
}

/**
 * Extract current effective values of all whitelisted fields from local disk JSON files.
 */
export function readCurrentLocalPrefValues(dataDir) {
  const settingsRaw = readLocalSettingsNormalized(dataDir);
  const accSettings = loadAccountsSettings(dataDir);
  const estSettings = loadQuotaEstimationSettings(dataDir);
  const aq = sanitizeAutoQuotaConfig(DEFAULT_AUTO_QUOTA_CONFIG, settingsRaw.autoQuota);

  const rawPrimary = OBS_MATRIX_METRIC_SET.has(settingsRaw.obsMatrixPrimary)
    ? settingsRaw.obsMatrixPrimary
    : 'weightedHit';
  const rawSubsArr = Array.isArray(settingsRaw.obsMatrixSubMetrics)
    ? settingsRaw.obsMatrixSubMetrics
    : ['keepRate', 'avgCost'];
  const subSet = new Set(rawSubsArr.filter((id) => typeof id === 'string' && OBS_MATRIX_METRIC_SET.has(id) && id !== rawPrimary));
  const obsMatrix = {
    obsMatrixPrimary: rawPrimary,
    obsMatrixSubMetrics: OBS_MATRIX_METRIC_ORDER.filter((id) => subSet.has(id)),
  };

  const gapSec = sanitizeGapBreakpointsSec(settingsRaw.obsGapBreakpointsSec);
  const calibMode = settingsRaw.quotaCalibMode === 'manual' ? 'manual' : 'auto';
  const mf = isPlainObject(settingsRaw.quotaManualFactors) ? settingsRaw.quotaManualFactors : {};
  const quotaCalib = {
    quotaCalibMode: calibMode,
    quotaManualFactors: { M: Boolean(mf.M), C: Boolean(mf.C), O: Boolean(mf.O) },
  };

  const rawOrder = Array.isArray(settingsRaw.moduleOrder)
    ? settingsRaw.moduleOrder.filter((k) => typeof k === 'string' && VALID_MODULE_SET.has(k))
    : [];
  const orderDedup = [...new Set(rawOrder)];
  const moduleOrder = orderDedup.length > 0 ? orderDedup : [...VALID_MODULE_IDS];

  const fields = {
    'settings.lang': settingsRaw.lang === 'en' || settingsRaw.lang === 'zh-CN' ? settingsRaw.lang : 'zh-CN',
    'settings.moduleOrder': moduleOrder,
    'settings.quotaDisplayMode':
      settingsRaw.quotaDisplayMode === 'used' || settingsRaw.quotaDisplayMode === 'remaining'
        ? settingsRaw.quotaDisplayMode
        : 'remaining',
    'settings.tpsAggMode':
      settingsRaw.tpsAggMode === 'p50' || settingsRaw.tpsAggMode === 'weighted'
        ? settingsRaw.tpsAggMode
        : 'weighted',
    'settings.obsMatrix': obsMatrix,
    'settings.obsGapBreakpoints': { obsGapBreakpointsSec: gapSec, obsGapBreakpointsVersion: 2 },
    'settings.quotaCalib': quotaCalib,
    'settings.autoQuota.intervalMinutes': aq.intervalMinutes,
    'settings.autoQuota.minTurns': aq.minTurns,
    'settings.autoQuota.minSpendUsd': aq.minSpendUsd,
    'settings.autoQuota.minSpendUsd3p': aq.minSpendUsd3p,
    'settings.autoQuota.include5h': Boolean(aq.include5h),
    'accounts.autoApplyEmailSwitch': Boolean(accSettings.autoApplyEmailSwitch),
    'accounts.autoApplyFingerprintSwitch': Boolean(accSettings.autoApplyFingerprintSwitch),
    'quotaEst.mode': estSettings.mode,
    'quotaEst.useHistory': Boolean(estSettings.useHistory),
    'quotaEst.useCrossWindow': Boolean(estSettings.useCrossWindow),
    'quotaEst.useCrossAccount': Boolean(estSettings.useCrossAccount),
    'quotaEst.useTierPriors': Boolean(estSettings.useTierPriors),
  };

  const modsRaw = isPlainObject(settingsRaw.modules) ? settingsRaw.modules : {};
  for (const modId of VALID_MODULE_IDS) {
    fields[`settings.modules.${modId}`] = typeof modsRaw[modId] === 'boolean' ? modsRaw[modId] : true;
  }

  const pricingRaw = readJsonSafe(getOverridesPath(dataDir));
  const pricing = {};
  if (isPlainObject(pricingRaw?.models)) {
    for (const [cid, ov] of Object.entries(pricingRaw.models)) {
      const check = validatePricingOverrideValue(cid, ov);
      if (check.ok && check.value !== null) {
        pricing[cid] = check.value;
      }
    }
  }

  return { fields, pricing };
}

function ensureGroupBucket(state, syncGroupId, localMachineId) {
  if (!syncGroupId) return null;
  let g = state.groups[syncGroupId];
  if (!g) {
    g = defaultGroupBucket();
    // Seed a brand-new group ONLY from this machine's own `local` records (zero leakage from other groups!)
    for (const [k, rec] of Object.entries(state.local.fields)) {
      g.fields[k] = structuredClone(rec);
    }
    for (const [cid, rec] of Object.entries(state.local.pricing)) {
      g.pricing[cid] = structuredClone(rec);
    }
    state.groups[syncGroupId] = g;
  } else {
    // Ensure any local explicit/baseline entries that beat the group bucket are reflected
    for (const [k, rec] of Object.entries(state.local.fields)) {
      const cur = g.fields[k]?.o ? g.fields[k] : null;
      if (comparePrefRecords(rec, cur, localMachineId) > 0) {
        const unapplied = g.fields[k]?.unapplied;
        g.fields[k] = { ...structuredClone(rec), ...(unapplied ? { unapplied } : {}) };
      }
    }
    for (const [cid, rec] of Object.entries(state.local.pricing)) {
      if (comparePrefRecords(rec, g.pricing[cid] || null, localMachineId) > 0) {
        g.pricing[cid] = structuredClone(rec);
      }
    }
  }
  return g;
}

function reconcileLocalPendingLocked(dataDir, state, localMachineId, activeSyncGroupId = '') {
  const lp = state.localPending;
  if (!lp) return false;
  const fKeys = Object.keys(lp.fields || {});
  const pKeys = Object.keys(lp.pricing || {});
  if (fKeys.length === 0 && pKeys.length === 0) return false;

  const cur = readCurrentLocalPrefValues(dataDir);
  const gid = lp.syncGroupId || activeSyncGroupId || '';
  const g = gid && state.groups[gid] ? state.groups[gid] : null;

  for (const k of fKeys) {
    const rec = lp.fields[k];
    if (rec && deepEqualCanonical(cur.fields[k], rec.v)) {
      state.local.fields[k] = rec;
      if (g) g.fields[k] = structuredClone(rec);
    }
  }
  for (const cid of pKeys) {
    const rec = lp.pricing[cid];
    if (!rec) continue;
    const diskMatch =
      rec.v === null ? !Object.prototype.hasOwnProperty.call(cur.pricing, cid) : Boolean(cur.pricing[cid] && deepEqualCanonical(cur.pricing[cid], rec.v));
    if (diskMatch) {
      state.local.pricing[cid] = rec;
      if (g) g.pricing[cid] = structuredClone(rec);
    }
  }
  state.localPending = { syncGroupId: '', fields: {}, pricing: {} };
  return true;
}

/**
 * Lazily seed native baseline records ONCE from existing non-default disk values.
 * Equal-to-default values remain Unset so fresh/untouched machines never clobber peers.
 */
export function ensurePrefsBaselineSeeded(
  dataDir,
  localMachineId,
  { syncGroupId = '', nowMs = Date.now(), dryRun = false } = {}
) {
  return withPrefsLock(dataDir, () => {
    const state = loadPrefsSyncState(dataDir);
    let dirty = reconcileLocalPendingLocked(dataDir, state, localMachineId, syncGroupId);
    if (!state.seededBaselineAt && localMachineId) {
      const cur = readCurrentLocalPrefValues(dataDir);
      for (const [key, spec] of Object.entries(PREF_FIELD_SPECS)) {
        if (state.local.fields[key]) continue; // explicit edit already recorded
        const val = cur.fields[key];
        if (!deepEqualCanonical(val, spec.defaultValue)) {
          state.local.fields[key] = { v: val, ts: 0, o: localMachineId, baseline: true };
        }
      }
      for (const [cid, ov] of Object.entries(cur.pricing)) {
        if (state.local.pricing[cid]) continue;
        state.local.pricing[cid] = { v: ov, ts: 0, o: localMachineId, baseline: true };
      }
      state.seededBaselineAt = nowMs;
      dirty = true;
    }
    if (syncGroupId) {
      const existed = Boolean(state.groups[syncGroupId]);
      ensureGroupBucket(state, syncGroupId, localMachineId);
      if (!existed) dirty = true;
    }
    if (dirty && !dryRun) savePrefsSyncState(dataDir, state);
    return state;
  });
}

/**
 * Two-phase crash-consistent local preference mutation:
 * 1. Persist staged explicit records to `localPending` BEFORE touching target JSON.
 * 2. Execute `applyTarget()` to atomically write target JSON.
 *    - If step 2 throws (e.g. ENOSPC), `localPending` is NOT promoted into `local`, so failed edits
 *      are never published to peers and are discarded on next reconciliation.
 * 3. Promote `localPending` into `local` + `groups[syncGroupId]` and clear `localPending`.
 *    - If step 3 throws after step 2 succeeded, next read/sync reconciles disk === localPending and
 *      auto-promotes so user intent is never lost!
 */
export function commitLocalPrefMutation(
  dataDir,
  localMachineId,
  {
    syncGroupId = '',
    fieldUpdates = null,
    pricingUpdate = null, // { canonicalId, value: sanitizedOverrideOrNull }
    applyTarget,
    nowMs = Date.now(),
  } = {}
) {
  return withPrefsLock(dataDir, () => {
    const hasFields = Boolean(fieldUpdates && isPlainObject(fieldUpdates) && Object.keys(fieldUpdates).length > 0);
    const hasPricing = Boolean(pricingUpdate && typeof pricingUpdate.canonicalId === 'string' && pricingUpdate.canonicalId);
    if (!dataDir || !localMachineId || (!hasFields && !hasPricing)) {
      return applyTarget();
    }

    const state = ensurePrefsBaselineSeeded(dataDir, localMachineId, { syncGroupId, nowMs });
    const g = syncGroupId ? ensureGroupBucket(state, syncGroupId, localMachineId) : null;
    const stagedFields = {};
    const stagedPricing = {};

    if (hasFields) {
      for (const [key, rawVal] of Object.entries(fieldUpdates)) {
        const check = validatePrefValue(key, rawVal);
        if (!check.known || !check.ok) continue;
        const ts = computeNextTs(nowMs, state.local.fields[key], g?.fields?.[key]);
        stagedFields[key] = { v: check.value, ts, o: localMachineId };
      }
    }
    if (hasPricing) {
      const cid = pricingUpdate.canonicalId;
      const check = validatePricingOverrideValue(cid, pricingUpdate.value ?? null);
      if (check.ok) {
        const ts = computeNextTs(nowMs, state.local.pricing[cid], g?.pricing?.[cid]);
        stagedPricing[cid] = { v: check.value, ts, o: localMachineId };
      }
    }

    const anyStaged = Object.keys(stagedFields).length > 0 || Object.keys(stagedPricing).length > 0;
    if (!anyStaged) {
      return applyTarget();
    }

    // Phase 1: Durably stage pending intent before touching target JSON
    state.localPending = {
      syncGroupId: syncGroupId || '',
      fields: stagedFields,
      pricing: stagedPricing,
    };
    savePrefsSyncState(dataDir, state);

    // Phase 2: Write target JSON (if this fails, staged intent is NEVER promoted or published!)
    const targetRes = applyTarget();

    // Phase 3: Promote staged intent into committed local + active group state
    for (const [k, rec] of Object.entries(stagedFields)) {
      state.local.fields[k] = rec;
      if (g) g.fields[k] = structuredClone(rec);
    }
    for (const [cid, rec] of Object.entries(stagedPricing)) {
      state.local.pricing[cid] = rec;
      if (g) g.pricing[cid] = structuredClone(rec);
    }
    state.localPending = { syncGroupId: '', fields: {}, pricing: {} };
    savePrefsSyncState(dataDir, state);

    return targetRes;
  });
}

function computeNextTs(nowMs, ...existingRecs) {
  let maxSeen = 0;
  for (const r of existingRecs) {
    if (!r) continue;
    const t = Number(r.ts || 0);
    if (Number.isSafeInteger(t) && t > maxSeen) maxSeen = t;
    if (r.unapplied && Number.isSafeInteger(Number(r.unapplied.ts)) && Number(r.unapplied.ts) > maxSeen) {
      maxSeen = Number(r.unapplied.ts);
    }
  }
  return Math.max(Math.round(nowMs), maxSeen + 1);
}

/**
 * Record explicit user-intent mutations for whitelisted preference fields.
 * Must be called inside `withPrefsLock` ONLY from user-intent API endpoints (never from remote sync apply!).
 */
export function stampLocalPrefFields(
  dataDir,
  localMachineId,
  fieldUpdates,
  { syncGroupId = '', nowMs = Date.now() } = {}
) {
  if (!dataDir || !localMachineId || !isPlainObject(fieldUpdates)) return;
  const keys = Object.keys(fieldUpdates);
  if (keys.length === 0) return;

  withPrefsLock(dataDir, () => {
    const state = ensurePrefsBaselineSeeded(dataDir, localMachineId, { syncGroupId, nowMs });
    const g = syncGroupId ? ensureGroupBucket(state, syncGroupId, localMachineId) : null;
    let mutated = false;

    for (const [key, rawVal] of Object.entries(fieldUpdates)) {
      const check = validatePrefValue(key, rawVal);
      if (!check.known || !check.ok) continue;
      const ts = computeNextTs(nowMs, state.local.fields[key], g?.fields?.[key]);
      const rec = { v: check.value, ts, o: localMachineId };
      state.local.fields[key] = rec;
      if (g) {
        // Explicit local edit supersedes any previously unapplied remote value on this key
        g.fields[key] = structuredClone(rec);
      }
      mutated = true;
    }
    if (mutated) savePrefsSyncState(dataDir, state);
  });
}

/**
 * Record explicit user-intent create/update/delete for a single pricing override model.
 * Deleting an override writes a durable `{ v: null, ts, o }` tombstone.
 */
export function stampLocalPricingOverride(
  dataDir,
  localMachineId,
  canonicalId,
  sanitizedOverrideOrNull,
  { syncGroupId = '', nowMs = Date.now() } = {}
) {
  if (!dataDir || !localMachineId || !canonicalId) return;
  const check = validatePricingOverrideValue(canonicalId, sanitizedOverrideOrNull ?? null);
  if (!check.ok) return;

  withPrefsLock(dataDir, () => {
    const state = ensurePrefsBaselineSeeded(dataDir, localMachineId, { syncGroupId, nowMs });
    const g = syncGroupId ? ensureGroupBucket(state, syncGroupId, localMachineId) : null;
    const ts = computeNextTs(nowMs, state.local.pricing[canonicalId], g?.pricing?.[canonicalId]);
    const rec = { v: check.value, ts, o: localMachineId };
    state.local.pricing[canonicalId] = rec;
    if (g) g.pricing[canonicalId] = structuredClone(rec);
    savePrefsSyncState(dataDir, state);
  });
}

/**
 * Extract only whitelisted preference field updates explicitly touched by a `/api/config` patch.
 */
export function extractSettingsPrefUpdates(patch, resultingConfig) {
  if (!isPlainObject(patch) || !isPlainObject(resultingConfig)) return {};
  const updates = {};

  if ('lang' in patch) updates['settings.lang'] = resultingConfig.lang;
  if ('moduleOrder' in patch) updates['settings.moduleOrder'] = resultingConfig.moduleOrder;
  if ('quotaDisplayMode' in patch) updates['settings.quotaDisplayMode'] = resultingConfig.quotaDisplayMode;
  if ('tpsAggMode' in patch) updates['settings.tpsAggMode'] = resultingConfig.tpsAggMode;

  if (isPlainObject(patch.modules)) {
    for (const modId of Object.keys(patch.modules)) {
      if (VALID_MODULE_SET.has(modId) && typeof patch.modules[modId] === 'boolean') {
        updates[`settings.modules.${modId}`] = Boolean(resultingConfig.modules?.[modId]);
      }
    }
  }

  if ('obsMatrixPrimary' in patch || 'obsMatrixSubMetrics' in patch) {
    updates['settings.obsMatrix'] = {
      obsMatrixPrimary: resultingConfig.obsMatrixPrimary,
      obsMatrixSubMetrics: resultingConfig.obsMatrixSubMetrics,
    };
  }
  if ('obsGapBreakpointsSec' in patch) {
    updates['settings.obsGapBreakpoints'] = {
      obsGapBreakpointsSec: resultingConfig.obsGapBreakpointsSec,
      obsGapBreakpointsVersion: 2,
    };
  }
  if ('quotaCalibMode' in patch || 'quotaManualFactors' in patch) {
    updates['settings.quotaCalib'] = {
      quotaCalibMode: resultingConfig.quotaCalibMode,
      quotaManualFactors: resultingConfig.quotaManualFactors,
    };
  }

  if (isPlainObject(patch.autoQuota) && isPlainObject(resultingConfig.autoQuota)) {
    const aqKeys = ['intervalMinutes', 'minTurns', 'minSpendUsd', 'minSpendUsd3p', 'include5h'];
    for (const k of aqKeys) {
      if (k in patch.autoQuota) {
        updates[`settings.autoQuota.${k}`] = resultingConfig.autoQuota[k];
      }
    }
  }

  return updates;
}

export function extractAccountsPrefUpdates(patch, resultingSettings) {
  if (!isPlainObject(patch) || !isPlainObject(resultingSettings)) return {};
  const updates = {};
  if ('autoApplyEmailSwitch' in patch) {
    updates['accounts.autoApplyEmailSwitch'] = Boolean(resultingSettings.autoApplyEmailSwitch);
  }
  if ('autoApplyFingerprintSwitch' in patch) {
    updates['accounts.autoApplyFingerprintSwitch'] = Boolean(resultingSettings.autoApplyFingerprintSwitch);
  }
  return updates;
}

export function extractQuotaEstPrefUpdates(patch, resultingSettings) {
  if (!isPlainObject(patch) || !isPlainObject(resultingSettings)) return {};
  const updates = {};
  for (const k of ['mode', 'useHistory', 'useCrossWindow', 'useCrossAccount', 'useTierPriors']) {
    if (k in patch) {
      updates[`quotaEst.${k}`] = resultingSettings[k];
    }
  }
  return updates;
}

/**
 * Compute an atomic, content-bound CAS version token for a single pricing override entry.
 * Derived directly from the override object itself (single-file atomic source of truth),
 * making stale-price / fresh-version tearing mathematically impossible.
 */
export function computePricingOverrideCasToken(overrideOrNull) {
  if (!overrideOrNull || typeof overrideOrNull !== 'object') return '';
  return 'v1:' + createHash('sha256').update(canonicalJsonString(overrideOrNull), 'utf-8').digest('hex').slice(0, 16);
}

export function buildPricingOverrideVersionsFromMap(overridesMap) {
  const out = {};
  if (!isPlainObject(overridesMap)) return out;
  for (const [cid, ov] of Object.entries(overridesMap)) {
    const tok = computePricingOverrideCasToken(ov);
    if (tok) out[cid] = tok;
  }
  return out;
}

/**
 * Return opaque content-bound CAS version tokens per pricing override model.
 */
export function getPricingOverrideVersions(dataDir) {
  const raw = readJsonSafe(getOverridesPath(dataDir));
  return buildPricingOverrideVersionsFromMap(raw?.models);
}

/**
 * Build a canonically sorted array of export items for `addChunkedSection('user_prefs', items)`.
 * Deterministic & free of volatile timestamps so `uploadedBlobs` deduplicates unchanged prefs cleanly.
 */
export function buildUserPrefsExportItems(
  dataDir,
  localMachineId,
  syncGroupId,
  { nowMs = Date.now(), dryRun = false } = {}
) {
  if (!dataDir || !localMachineId || !syncGroupId) return [];
  const state = ensurePrefsBaselineSeeded(dataDir, localMachineId, { syncGroupId, nowMs, dryRun });
  const g = ensureGroupBucket(state, syncGroupId, localMachineId);
  const items = [];

  for (const key of Object.keys(g.fields).sort()) {
    const rec = g.fields[key];
    // Publish whichever version is newer (including unapplied future-enum record for forward-compat)
    const publishRec =
      rec?.unapplied && comparePrefRecords(rec.unapplied, rec?.o ? rec : null, localMachineId) > 0
        ? rec.unapplied
        : rec?.o
          ? rec
          : null;
    if (!publishRec) continue;
    items.push(
      canonicalizeJsonValue({
        section: 'field',
        key,
        v: publishRec.v,
        ts: publishRec.ts,
        o: publishRec.o,
        ...(publishRec.baseline ? { baseline: true } : {}),
      })
    );
  }

  const pricingKeys = Object.keys(g.pricing).sort();
  for (const cid of pricingKeys) {
    const rec = g.pricing[cid];
    if (!rec || !rec.o) continue;
    items.push(
      canonicalizeJsonValue({
        section: 'pricing',
        key: cid,
        v: rec.v,
        ts: rec.ts,
        o: rec.o,
        ...(rec.baseline ? { baseline: true } : {}),
      })
    );
  }

  const unknownKeys = Object.keys(g.unknown).sort().slice(0, MAX_UNKNOWN_KEYS);
  for (const key of unknownKeys) {
    const rec = g.unknown[key];
    if (!rec || !rec.o) continue;
    items.push(
      canonicalizeJsonValue({
        section: 'unknown',
        key,
        v: rec.v,
        ts: rec.ts,
        o: rec.o,
        ...(rec.baseline ? { baseline: true } : {}),
      })
    );
  }

  return items;
}

/**
 * Read the last applied `user_prefs` blob digest for a given peer within `syncGroupId`.
 */
export function getPeerAppliedPrefsSha(dataDir, syncGroupId, peerId) {
  if (!dataDir || !syncGroupId || !peerId) return '';
  const state = loadPrefsSyncState(dataDir);
  return String(state.groups?.[syncGroupId]?.peerAppliedShas?.[peerId] || '');
}

/**
 * Reset per-group remote prefs checkpoint (e.g. on `reset_from_remote` or group wipe).
 * Preserves `local` user edits so local intent is never lost.
 */
export function clearGroupPrefsCheckpoint(dataDir, syncGroupId, peerId = null) {
  if (!dataDir || !syncGroupId) return;
  withPrefsLock(dataDir, () => {
    const state = loadPrefsSyncState(dataDir);
    const g = state.groups[syncGroupId];
    if (!g) return;
    if (peerId) {
      delete g.peerAppliedShas[peerId];
    } else {
      delete state.groups[syncGroupId];
    }
    savePrefsSyncState(dataDir, state);
  });
}

/**
 * Apply merged winning group preferences onto local JSON files WITHOUT stamping local timestamps.
 * Only writes files whose whitelisted values actually differ from current disk state.
 */
function applyGroupPrefsToDiskLocked(dataDir, g, { settingsMutator = null } = {}) {
  const changedDomains = new Set();
  const changedKeys = [];
  const curValues = readCurrentLocalPrefValues(dataDir);

  // 1. Settings JSON (`settings.json`)
  const settingsChanged = {};
  const modulesChanged = {};
  const autoQuotaChanged = {};
  let hasSettingsDiff = false;

  for (const [key, spec] of Object.entries(PREF_FIELD_SPECS)) {
    if (spec.domain !== 'settings') continue;
    const rec = g.fields[key];
    if (!rec || !rec.o) continue; // unset or only unapplied future value
    if (deepEqualCanonical(rec.v, curValues.fields[key])) continue;

    hasSettingsDiff = true;
    changedKeys.push(key);
    if (spec.moduleId) {
      modulesChanged[spec.moduleId] = rec.v;
    } else if (key.startsWith('settings.autoQuota.')) {
      const subKey = key.slice('settings.autoQuota.'.length);
      autoQuotaChanged[subKey] = rec.v;
    } else if (key === 'settings.obsMatrix') {
      settingsChanged.obsMatrixPrimary = rec.v.obsMatrixPrimary;
      settingsChanged.obsMatrixSubMetrics = [...rec.v.obsMatrixSubMetrics];
    } else if (key === 'settings.obsGapBreakpoints') {
      settingsChanged.obsGapBreakpointsSec = [...rec.v.obsGapBreakpointsSec];
      settingsChanged.obsGapBreakpointsVersion = 2;
    } else if (key === 'settings.quotaCalib') {
      settingsChanged.quotaCalibMode = rec.v.quotaCalibMode;
      settingsChanged.quotaManualFactors = { ...rec.v.quotaManualFactors };
    } else {
      const bareKey = key.slice('settings.'.length);
      settingsChanged[bareKey] = structuredClone(rec.v);
    }
  }

  if (hasSettingsDiff) {
    if (Object.keys(modulesChanged).length > 0) settingsChanged.modules = modulesChanged;
    if (Object.keys(autoQuotaChanged).length > 0) settingsChanged.autoQuota = autoQuotaChanged;

    if (typeof settingsMutator === 'function') {
      settingsMutator(settingsChanged);
    } else {
      const settingsPath = join(dataDir, 'settings.json');
      const diskRaw = readLocalSettingsNormalized(dataDir);
      const next = {
        ...diskRaw,
        ...settingsChanged,
        ...(settingsChanged.modules
          ? { modules: { ...(isPlainObject(diskRaw.modules) ? diskRaw.modules : {}), ...settingsChanged.modules } }
          : {}),
        ...(settingsChanged.autoQuota
          ? {
              autoQuota: {
                ...DEFAULT_AUTO_QUOTA_CONFIG,
                ...(isPlainObject(diskRaw.autoQuota) ? diskRaw.autoQuota : {}),
                ...settingsChanged.autoQuota,
              },
            }
          : {}),
      };
      writeJsonAtomic(settingsPath, next, true);
    }
    changedDomains.add('config');
  }

  // 2. Accounts settings (`accounts_settings.json`) — strictly NEVER touches `desktopSyncMode`!
  const accPatch = {};
  for (const key of ['accounts.autoApplyEmailSwitch', 'accounts.autoApplyFingerprintSwitch']) {
    const rec = g.fields[key];
    if (!rec || !rec.o) continue;
    if (deepEqualCanonical(rec.v, curValues.fields[key])) continue;
    accPatch[key.slice('accounts.'.length)] = rec.v;
    changedKeys.push(key);
  }
  if (Object.keys(accPatch).length > 0) {
    const curAcc = loadAccountsSettings(dataDir);
    const nextAcc = sanitizeAccountsSettings(curAcc, accPatch);
    writeJsonAtomic(join(dataDir, ACCOUNTS_SETTINGS_FILENAME), nextAcc, true);
    changedDomains.add('accounts');
  }

  // 3. Quota estimation settings (`quota_estimation_settings.json`)
  const estPatch = {};
  for (const k of ['mode', 'useHistory', 'useCrossWindow', 'useCrossAccount', 'useTierPriors']) {
    const fullKey = `quotaEst.${k}`;
    const rec = g.fields[fullKey];
    if (!rec || !rec.o) continue;
    if (deepEqualCanonical(rec.v, curValues.fields[fullKey])) continue;
    estPatch[k] = rec.v;
    changedKeys.push(fullKey);
  }
  if (Object.keys(estPatch).length > 0) {
    const curEst = loadQuotaEstimationSettings(dataDir);
    const nextEst = sanitizeQuotaEstimationSettings(curEst, estPatch);
    writeJsonAtomic(join(dataDir, QUOTA_ESTIMATION_SETTINGS_FILENAME), nextEst, true);
    changedDomains.add('data');
  }

  // 4. Pricing overrides (`pricing_overrides.json`)
  const overridesPath = getOverridesPath(dataDir);
  const diskPricingRaw = readJsonSafe(overridesPath);
  const nextModels = isPlainObject(diskPricingRaw?.models) ? { ...diskPricingRaw.models } : {};
  let pricingDirty = false;
  for (const [cid, rec] of Object.entries(g.pricing)) {
    if (!rec || !rec.o) continue;
    const diskHas = Object.prototype.hasOwnProperty.call(nextModels, cid);
    if (rec.v === null) {
      if (diskHas) {
        delete nextModels[cid];
        pricingDirty = true;
        changedKeys.push(`pricing.${cid}`);
      }
    } else {
      if (!diskHas || !deepEqualCanonical(rec.v, nextModels[cid])) {
        nextModels[cid] = structuredClone(rec.v);
        pricingDirty = true;
        changedKeys.push(`pricing.${cid}`);
      }
    }
  }
  if (pricingDirty) {
    writeJsonAtomic(overridesPath, { schemaVersion: 1, models: nextModels }, true);
    clearPricingJsonCache(overridesPath);
    changedDomains.add('data');
  }

  return {
    changedDomains: [...changedDomains],
    changedKeys,
  };
}

/**
 * Merge incoming `user_prefs` items from a verified remote peer into `syncGroupId`,
 * apply winning changes to local config files atomically under `withPrefsLock`,
 * and record `peerAppliedShas[peerId]` ONLY after all disk files succeed.
 */
export function mergeAndApplyRemoteUserPrefs(
  dataDir,
  localMachineId,
  syncGroupId,
  peerId,
  incomingItems,
  {
    prefsBlobSha = '',
    dryRun = false,
    nowMs = Date.now(),
    shouldApply = null, // optional re-check callback under lock (e.g. verify syncPreferences is still true!)
    settingsMutator = null,
  } = {}
) {
  if (!dataDir || !localMachineId || !syncGroupId || !peerId) {
    return { applied: false, skipped: true, changedDomains: [], changedKeys: [], quarantinedCount: 0 };
  }
  const items = Array.isArray(incomingItems) ? incomingItems : [];

  return withPrefsLock(dataDir, () => {
    if (typeof shouldApply === 'function' && !shouldApply()) {
      return { applied: false, skipped: true, reason: 'disabled', changedDomains: [], changedKeys: [], quarantinedCount: 0 };
    }
    const state = ensurePrefsBaselineSeeded(dataDir, localMachineId, { syncGroupId, nowMs, dryRun });
    const g = ensureGroupBucket(state, syncGroupId, localMachineId);

    let quarantinedCount = 0;
    let stateMutated = false;

    for (const item of items) {
      if (!isPlainObject(item)) continue;
      const section = String(item.section || '');
      const key = typeof item.key === 'string' ? item.key.trim() : '';
      if (!key || key.length > 128) continue;

      const meta = sanitizeRecordMeta(item);
      if (!meta) continue;
      if (!meta.baseline && meta.ts > nowMs + PREFS_FUTURE_SKEW_POLICY_MS) {
        quarantinedCount++;
        continue;
      }

      if (section === 'field') {
        const check = validatePrefValue(key, meta.v);
        if (!check.known) {
          // Treat unrecognized field key as forward-compatible unknown
          if (
            Object.keys(g.unknown).length < MAX_UNKNOWN_KEYS ||
            Object.prototype.hasOwnProperty.call(g.unknown, key)
          ) {
            if (Buffer.byteLength(canonicalJsonString(meta.v), 'utf-8') <= MAX_UNKNOWN_VALUE_BYTES) {
              if (comparePrefRecords(meta, g.unknown[key] || null, localMachineId) > 0) {
                g.unknown[key] = meta;
                stateMutated = true;
              }
            }
          }
          continue;
        }
        const curSlot = g.fields[key] || null;
        const curApplicable = curSlot?.o ? curSlot : null;
        if (check.ok) {
          const validRec = { ...meta, v: check.value, via: peerId };
          if (comparePrefRecords(validRec, curApplicable, localMachineId) > 0) {
            const prevUnapplied = curSlot?.unapplied;
            const keepUnapplied =
              prevUnapplied && comparePrefRecords(prevUnapplied, validRec, localMachineId) > 0
                ? prevUnapplied
                : null;
            g.fields[key] = { ...validRec, ...(keepUnapplied ? { unapplied: keepUnapplied } : {}) };
            stateMutated = true;
          }
        } else {
          // Known field with future/unrecognized enum value: preserve for forwarding without clobbering valid local value
          const prevBest = curSlot?.unapplied || curApplicable;
          if (comparePrefRecords(meta, prevBest, localMachineId) > 0) {
            if (Buffer.byteLength(canonicalJsonString(meta.v), 'utf-8') <= MAX_UNKNOWN_VALUE_BYTES) {
              g.fields[key] = {
                ...(curApplicable
                  ? {
                      v: curApplicable.v,
                      ts: curApplicable.ts,
                      o: curApplicable.o,
                      ...(curApplicable.baseline ? { baseline: true } : {}),
                      ...(curApplicable.via ? { via: curApplicable.via } : {}),
                    }
                  : {}),
                unapplied: { ...meta, via: peerId },
              };
              stateMutated = true;
            }
          }
        }
      } else if (section === 'pricing') {
        const check = validatePricingOverrideValue(key, meta.v);
        if (!check.ok) continue;
        const validRec = { ...meta, v: check.value, via: peerId };
        if (comparePrefRecords(validRec, g.pricing[key] || null, localMachineId) > 0) {
          g.pricing[key] = validRec;
          stateMutated = true;
        }
      } else if (section === 'unknown') {
        if (PREF_FIELD_SPECS[key]) continue;
        if (
          Object.keys(g.unknown).length >= MAX_UNKNOWN_KEYS &&
          !Object.prototype.hasOwnProperty.call(g.unknown, key)
        ) {
          continue;
        }
        if (Buffer.byteLength(canonicalJsonString(meta.v), 'utf-8') > MAX_UNKNOWN_VALUE_BYTES) continue;
        if (comparePrefRecords(meta, g.unknown[key] || null, localMachineId) > 0) {
          g.unknown[key] = meta;
          stateMutated = true;
        }
      }
    }

    if (dryRun) {
      return {
        applied: false,
        dryRun: true,
        wouldMutateState: stateMutated,
        quarantinedCount,
        changedDomains: [],
        changedKeys: [],
      };
    }

    // Mark pendingDiskApply BEFORE saving merged state so a crash before target JSON writes finishes on next pull/boot
    if (stateMutated || g.pendingDiskApply) {
      g.pendingDiskApply = true;
      if (!Array.isArray(g.pendingPeerIds)) g.pendingPeerIds = [];
      if (!g.pendingPeerIds.includes(peerId)) g.pendingPeerIds.push(peerId);
      savePrefsSyncState(dataDir, state);
    }

    const diskRes = applyGroupPrefsToDiskLocked(dataDir, g, { settingsMutator });

    // Only clear pendingDiskApply and advance peerAppliedShas AFTER all target JSON files succeeded.
    // If any fields were quarantined due to clock skew, withhold peerAppliedShas so clock recovery retries cleanly!
    let finalDirty = false;
    if (g.pendingDiskApply) {
      g.pendingDiskApply = false;
      g.pendingPeerIds = [];
      finalDirty = true;
    }
    if (prefsBlobSha && quarantinedCount === 0 && g.peerAppliedShas[peerId] !== prefsBlobSha) {
      g.peerAppliedShas[peerId] = prefsBlobSha;
      finalDirty = true;
    }
    if (finalDirty) {
      savePrefsSyncState(dataDir, state);
    }

    return {
      applied: stateMutated || diskRes.changedKeys.length > 0,
      changedDomains: diskRes.changedDomains,
      changedKeys: diskRes.changedKeys,
      quarantinedCount,
    };
  });
}

/**
 * Idempotently replay an interrupted disk apply (crash recovery on boot/sync).
 * Re-verifies group eligibility & peer ignore status under lock before touching disk.
 */
export function replayPendingPrefsApply(
  dataDir,
  syncGroupId,
  { settingsMutator = null, shouldApply = null, isPeerAllowed = null } = {}
) {
  if (!dataDir || !syncGroupId) return { changedDomains: [], changedKeys: [] };
  return withPrefsLock(dataDir, () => {
    if (typeof shouldApply === 'function' && !shouldApply()) {
      return { changedDomains: [], changedKeys: [] };
    }
    const state = loadPrefsSyncState(dataDir);
    // Reconcile any committed-on-disk `localPending` BEFORE replaying remote `pendingDiskApply`
    // so an older remote replay can never clobber a newer local edit whose phase-3 commit failed.
    const reconciled = reconcileLocalPendingLocked(dataDir, state, '', syncGroupId);
    const g = state.groups?.[syncGroupId];
    if (!g || !g.pendingDiskApply) {
      if (reconciled) savePrefsSyncState(dataDir, state);
      return { changedDomains: [], changedKeys: [] };
    }
    if (reconciled) {
      for (const [k, rec] of Object.entries(state.local.fields || {})) {
        const cur = g.fields[k]?.o ? g.fields[k] : null;
        if (comparePrefRecords(rec, cur, rec.o) > 0) {
          g.fields[k] = structuredClone(rec);
        }
      }
      for (const [cid, rec] of Object.entries(state.local.pricing || {})) {
        if (comparePrefRecords(rec, g.pricing[cid] || null, rec.o) > 0) {
          g.pricing[cid] = structuredClone(rec);
        }
      }
    }
    const pendingPeers = Array.isArray(g.pendingPeerIds) ? g.pendingPeerIds : [];
    if (typeof isPeerAllowed === 'function' && pendingPeers.length > 0) {
      const blocked = pendingPeers.some((pid) => !isPeerAllowed(pid));
      if (blocked) {
        // Filter out records received via newly ignored peers (checking both transport `via` AND author `o`)
        const filtered = {
          fields: {},
          pricing: {},
        };
        for (const [k, rec] of Object.entries(g.fields || {})) {
          const ingressBlocked = (rec?.via && !isPeerAllowed(rec.via)) || (rec?.o && !isPeerAllowed(rec.o));
          if (ingressBlocked) {
            if (state.local.fields[k]) filtered.fields[k] = state.local.fields[k];
          } else if (rec) {
            filtered.fields[k] = rec;
          }
        }
        for (const [cid, rec] of Object.entries(g.pricing || {})) {
          const ingressBlocked = (rec?.via && !isPeerAllowed(rec.via)) || (rec?.o && !isPeerAllowed(rec.o));
          if (ingressBlocked) {
            if (state.local.pricing[cid]) filtered.pricing[cid] = state.local.pricing[cid];
          } else if (rec) {
            filtered.pricing[cid] = rec;
          }
        }
        g.fields = filtered.fields;
        g.pricing = filtered.pricing;
        g.pendingDiskApply = false;
        g.pendingPeerIds = [];
        savePrefsSyncState(dataDir, state);
        return applyGroupPrefsToDiskLocked(dataDir, g, { settingsMutator });
      }
    }
    const res = applyGroupPrefsToDiskLocked(dataDir, g, { settingsMutator });
    g.pendingDiskApply = false;
    g.pendingPeerIds = [];
    savePrefsSyncState(dataDir, state);
    return res;
  });
}
