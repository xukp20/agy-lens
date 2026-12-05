/**
 * Server-side UI preference persistence (`dataDir/ui_state.json`).
 *
 * Design invariants:
 * - Hot in-memory cache + 300ms debounced atomic write (< 1 KB).
 * - Synchronous `flushUiState()` for clean shutdown / tests.
 * - Whitelisted UI preference fields ONLY.
 * - NEVER persists `selectedConversationId` or `conversationId` so host
 *   conversation switching always auto-follows cleanly.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { writeJsonAtomic } from './pricing.mjs';

export const UI_STATE_FILENAME = 'ui_state.json';
export const UI_STATE_DEBOUNCE_MS = 300;
export const MINI_AUTO_BELOW_PX_MIN = 200;
export const MINI_AUTO_BELOW_PX_MAX = 480;
export const DEFAULT_AUTO_MINI_BELOW_PX = 310;
export const EXPAND_AUTO_ABOVE_PX_MIN = 240;
export const EXPAND_AUTO_ABOVE_PX_MAX = 800;
export const DEFAULT_AUTO_EXPAND_ABOVE_PX = 320;
export const TWO_COL_AUTO_ABOVE_PX_MIN = 640;
export const TWO_COL_AUTO_ABOVE_PX_MAX = 1600;
export const DEFAULT_AUTO_TWO_COL_ABOVE_PX = 680;
export const RAIL_AUTO_BELOW_PX_MIN = 140;
export const RAIL_AUTO_BELOW_PX_MAX = 260;
export const DEFAULT_AUTO_RAIL_BELOW_PX = 210;

export const VALID_VIEW_MODES = ['standard', 'mini', 'rail'];
export const VALID_THEME_MODES = ['auto', 'light', 'dark'];
export const VALID_MINI_STATS_SCOPES = ['session', '5h', 'today'];
export const VALID_MINI_MODULES = [
  'accountHeader',
  'liveContextRing',
  'cacheChart',
  'quotaDualBars',
  'recent5hHealth',
  'recent5hUsage',
  'recent5hSpeed',
  'todaySpend',
];
export const DEFAULT_MINI_MODULES = [
  'accountHeader',
  'liveContextRing',
  'cacheChart',
  'quotaDualBars',
  'recent5hHealth',
];
export const VALID_ACTIVE_TABS = [
  'overview',
  'live-context',
  'cache-diagnostics',
  'io-flow',
  'model-cost',
  'calendar-trends',
  'cache-observatory',
  'request-speed',
  'quota-budget',
  'requests',
  'speed',
  'matrix',
  'timeline',
  'compare',
];
export const VALID_ANALYTICS_RANGES = ['today', '5h', '7d', '30d', 'all', 'custom'];
export const FORBIDDEN_CONVERSATION_KEYS = ['selectedConversationId', 'conversationId'];

const VIEW_MODE_SET = new Set(VALID_VIEW_MODES);
const THEME_MODE_SET = new Set(VALID_THEME_MODES);
const MINI_STATS_SCOPE_SET = new Set(VALID_MINI_STATS_SCOPES);
const MINI_MODULE_SET = new Set(VALID_MINI_MODULES);
const ACTIVE_TAB_SET = new Set(VALID_ACTIVE_TABS);
const ANALYTICS_RANGE_SET = new Set(VALID_ANALYTICS_RANGES);
const SECTION_KEY_RE = /^[a-zA-Z0-9_.:-]{1,48}$/;
const ACCOUNT_FILTER_RE = /^[a-zA-Z0-9_-]{1,48}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', ...FORBIDDEN_CONVERSATION_KEYS]);

export const DEFAULT_UI_STATE = Object.freeze({
  viewMode: 'standard',
  themeMode: 'auto',
  miniStatsScope: '5h',
  autoMiniEnabled: true,
  autoMiniBelowPx: DEFAULT_AUTO_MINI_BELOW_PX,
  autoExpandEnabled: true,
  autoExpandAbovePx: DEFAULT_AUTO_EXPAND_ABOVE_PX,
  autoTwoColEnabled: true,
  autoTwoColAbovePx: DEFAULT_AUTO_TWO_COL_ABOVE_PX,
  autoRailBelowPx: DEFAULT_AUTO_RAIL_BELOW_PX,
  miniModules: Object.freeze([...DEFAULT_MINI_MODULES]),
  activeTab: 'overview',
  analyticsRange: '7d',
  selectedAccountFilter: 'all',
  collapsedSections: Object.freeze({}),
});

function cloneState(st) {
  return {
    viewMode: st.viewMode,
    themeMode: st.themeMode,
    miniStatsScope: st.miniStatsScope,
    autoMiniEnabled: st.autoMiniEnabled,
    autoMiniBelowPx: st.autoMiniBelowPx,
    autoExpandEnabled: st.autoExpandEnabled,
    autoExpandAbovePx: st.autoExpandAbovePx,
    autoTwoColEnabled: st.autoTwoColEnabled,
    autoTwoColAbovePx: st.autoTwoColAbovePx,
    autoRailBelowPx: st.autoRailBelowPx,
    miniModules: [...st.miniModules],
    activeTab: st.activeTab,
    analyticsRange: st.analyticsRange,
    selectedAccountFilter: st.selectedAccountFilter,
    collapsedSections: { ...st.collapsedSections },
  };
}

function clampAutoMiniBelowPx(raw, fallback = DEFAULT_AUTO_MINI_BELOW_PX) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MINI_AUTO_BELOW_PX_MIN, Math.min(MINI_AUTO_BELOW_PX_MAX, Math.round(n)));
}

function clampAutoExpandAbovePx(raw, fallback = DEFAULT_AUTO_EXPAND_ABOVE_PX) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(EXPAND_AUTO_ABOVE_PX_MIN, Math.min(EXPAND_AUTO_ABOVE_PX_MAX, Math.round(n)));
}

function clampAutoTwoColAbovePx(raw, fallback = DEFAULT_AUTO_TWO_COL_ABOVE_PX) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return fallback;
    return Math.max(TWO_COL_AUTO_ABOVE_PX_MIN, Math.min(TWO_COL_AUTO_ABOVE_PX_MAX, Math.round(raw)));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(TWO_COL_AUTO_ABOVE_PX_MIN, Math.min(TWO_COL_AUTO_ABOVE_PX_MAX, Math.round(n)));
  }
  return fallback;
}

function clampAutoRailBelowPx(raw, fallback = DEFAULT_AUTO_RAIL_BELOW_PX) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(RAIL_AUTO_BELOW_PX_MIN, Math.min(RAIL_AUTO_BELOW_PX_MAX, Math.round(n)));
}

function sanitizeMiniModules(raw, fallback = DEFAULT_MINI_MODULES) {
  if (!Array.isArray(raw)) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (!MINI_MODULE_SET.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function sanitizeActiveTab(raw, fallback = 'overview') {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  return ACTIVE_TAB_SET.has(s) ? s : fallback;
}

function sanitizeAnalyticsRange(raw, fallback = '7d') {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  if (s === '90d') return '30d';
  return ANALYTICS_RANGE_SET.has(s) ? s : fallback;
}

function sanitizeAccountFilter(raw, fallback = 'all') {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  if (!s || s.toLowerCase() === 'all') return 'all';
  if (!ACCOUNT_FILTER_RE.test(s)) return fallback;
  return s;
}

function sanitizeCollapsedSections(baseMap, patchMap) {
  const out = {};
  const applyEntry = (k, v) => {
    if (typeof k !== 'string' || UNSAFE_KEYS.has(k) || !SECTION_KEY_RE.test(k)) return;
    if (v === null) {
      delete out[k];
      return;
    }
    if (typeof v === 'boolean') {
      if (Object.keys(out).length < 32 || Object.prototype.hasOwnProperty.call(out, k)) {
        out[k] = v;
      }
    }
  };
  if (baseMap && typeof baseMap === 'object' && !Array.isArray(baseMap)) {
    for (const [k, v] of Object.entries(baseMap)) applyEntry(k, v);
  }
  if (patchMap && typeof patchMap === 'object' && !Array.isArray(patchMap)) {
    for (const [k, v] of Object.entries(patchMap)) applyEntry(k, v);
  }
  return out;
}

/**
 * Strip all non-whitelisted fields (including selectedConversationId/conversationId)
 * and clamp/validate every persisted UI preference field.
 */
export function sanitizeUiState(raw, base = DEFAULT_UI_STATE) {
  const safeBase =
    base && typeof base === 'object'
      ? {
          viewMode: VIEW_MODE_SET.has(base.viewMode) ? base.viewMode : DEFAULT_UI_STATE.viewMode,
          themeMode: THEME_MODE_SET.has(base.themeMode) ? base.themeMode : DEFAULT_UI_STATE.themeMode,
          miniStatsScope: MINI_STATS_SCOPE_SET.has(base.miniStatsScope) ? base.miniStatsScope : DEFAULT_UI_STATE.miniStatsScope,
          autoMiniEnabled:
            typeof base.autoMiniEnabled === 'boolean'
              ? base.autoMiniEnabled
              : DEFAULT_UI_STATE.autoMiniEnabled,
          autoMiniBelowPx: clampAutoMiniBelowPx(base.autoMiniBelowPx, DEFAULT_AUTO_MINI_BELOW_PX),
          autoExpandEnabled:
            typeof base.autoExpandEnabled === 'boolean'
              ? base.autoExpandEnabled
              : DEFAULT_UI_STATE.autoExpandEnabled,
          autoExpandAbovePx: clampAutoExpandAbovePx(base.autoExpandAbovePx, DEFAULT_AUTO_EXPAND_ABOVE_PX),
          autoTwoColEnabled:
            typeof base.autoTwoColEnabled === 'boolean'
              ? base.autoTwoColEnabled
              : DEFAULT_UI_STATE.autoTwoColEnabled,
          autoTwoColAbovePx: clampAutoTwoColAbovePx(base.autoTwoColAbovePx, DEFAULT_AUTO_TWO_COL_ABOVE_PX),
          autoRailBelowPx: clampAutoRailBelowPx(base.autoRailBelowPx, DEFAULT_AUTO_RAIL_BELOW_PX),
          miniModules: sanitizeMiniModules(base.miniModules, DEFAULT_MINI_MODULES),
          activeTab: sanitizeActiveTab(base.activeTab, DEFAULT_UI_STATE.activeTab),
          analyticsRange: sanitizeAnalyticsRange(base.analyticsRange, DEFAULT_UI_STATE.analyticsRange),
          selectedAccountFilter: sanitizeAccountFilter(
            base.selectedAccountFilter,
            DEFAULT_UI_STATE.selectedAccountFilter
          ),
          collapsedSections: sanitizeCollapsedSections(base.collapsedSections, null),
        }
      : cloneState(DEFAULT_UI_STATE);

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return safeBase;
  }

  return {
    viewMode:
      typeof raw.viewMode === 'string' && VIEW_MODE_SET.has(raw.viewMode.trim())
        ? raw.viewMode.trim()
        : safeBase.viewMode,
    themeMode:
      typeof raw.themeMode === 'string' && THEME_MODE_SET.has(raw.themeMode.trim())
        ? raw.themeMode.trim()
        : safeBase.themeMode,
    miniStatsScope:
      typeof raw.miniStatsScope === 'string' && MINI_STATS_SCOPE_SET.has(raw.miniStatsScope.trim())
        ? raw.miniStatsScope.trim()
        : safeBase.miniStatsScope,
    autoMiniEnabled:
      typeof raw.autoMiniEnabled === 'boolean' ? raw.autoMiniEnabled : safeBase.autoMiniEnabled,
    autoMiniBelowPx: clampAutoMiniBelowPx(raw.autoMiniBelowPx, safeBase.autoMiniBelowPx),
    autoExpandEnabled:
      typeof raw.autoExpandEnabled === 'boolean' ? raw.autoExpandEnabled : safeBase.autoExpandEnabled,
    autoExpandAbovePx: clampAutoExpandAbovePx(raw.autoExpandAbovePx, safeBase.autoExpandAbovePx),
    autoTwoColEnabled:
      typeof raw.autoTwoColEnabled === 'boolean' ? raw.autoTwoColEnabled : safeBase.autoTwoColEnabled,
    autoTwoColAbovePx: clampAutoTwoColAbovePx(raw.autoTwoColAbovePx, safeBase.autoTwoColAbovePx),
    autoRailBelowPx: clampAutoRailBelowPx(raw.autoRailBelowPx, safeBase.autoRailBelowPx),
    miniModules: Array.isArray(raw.miniModules)
      ? sanitizeMiniModules(raw.miniModules, safeBase.miniModules)
      : [...safeBase.miniModules],
    activeTab: sanitizeActiveTab(raw.activeTab, safeBase.activeTab),
    analyticsRange: sanitizeAnalyticsRange(raw.analyticsRange, safeBase.analyticsRange),
    selectedAccountFilter: sanitizeAccountFilter(
      raw.selectedAccountFilter,
      safeBase.selectedAccountFilter
    ),
    collapsedSections: sanitizeCollapsedSections(safeBase.collapsedSections, raw.collapsedSections),
  };
}

const storeByDir = new Map();

function getUiStatePath(dataDir) {
  return join(resolve(dataDir), UI_STATE_FILENAME);
}

export function getUiStateDiskSig(dataDir) {
  const filePath = getUiStatePath(dataDir);
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.mtimeNs}:${st.size}:${st.ino}`;
  } catch {
    return '';
  }
}

export function hasUiStateFile(dataDir) {
  return existsSync(getUiStatePath(dataDir));
}

function readDiskUiState(filePath, fallback = DEFAULT_UI_STATE) {
  try {
    if (!existsSync(filePath)) return cloneState(fallback);
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return sanitizeUiState(parsed, fallback);
  } catch {
    return cloneState(fallback);
  }
}

function mergePendingPatch(prevPending, nextPatch) {
  if (!nextPatch || typeof nextPatch !== 'object') return prevPending;
  const out = { ...(prevPending || {}), ...nextPatch };
  if (
    (prevPending && typeof prevPending.collapsedSections === 'object') ||
    (nextPatch && typeof nextPatch.collapsedSections === 'object')
  ) {
    out.collapsedSections = {
      ...(prevPending?.collapsedSections || {}),
      ...(nextPatch?.collapsedSections || {}),
    };
  }
  return out;
}

function refreshEntryFromDiskIfChanged(entry) {
  const curSig = getUiStateDiskSig(entry.dataDir);
  if (curSig === entry.diskSig) return false;
  const diskState = readDiskUiState(entry.filePath, DEFAULT_UI_STATE);
  entry.state =
    entry.dirty && entry.pendingPatch
      ? sanitizeUiState(entry.pendingPatch, diskState)
      : diskState;
  entry.diskSig = curSig;
  return true;
}

function getOrLoadEntry(dataDir) {
  const key = resolve(dataDir);
  let entry = storeByDir.get(key);
  if (entry) {
    refreshEntryFromDiskIfChanged(entry);
    return entry;
  }

  const filePath = getUiStatePath(key);
  const diskSig = getUiStateDiskSig(key);
  const initial = readDiskUiState(filePath, DEFAULT_UI_STATE);

  entry = {
    dataDir: key,
    filePath,
    state: initial,
    diskSig,
    dirty: false,
    pendingPatch: null,
    timer: null,
  };
  storeByDir.set(key, entry);
  return entry;
}

export function getUiState(dataDir) {
  const entry = getOrLoadEntry(dataDir);
  return cloneState(entry.state);
}

const UI_STATE_LOCK_STALE_MS = 15_000;

function isLockOwnerAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isLockDirStale(lockDir, ownerFile) {
  const st = statSync(lockDir);
  if (Date.now() - st.mtimeMs <= UI_STATE_LOCK_STALE_MS) return false;
  if (existsSync(ownerFile)) {
    try {
      const meta = JSON.parse(readFileSync(ownerFile, 'utf-8'));
      if (isLockOwnerAlive(meta?.pid)) return false;
    } catch {
      // treat corrupt owner metadata older than stale window as dead
    }
  }
  return true;
}

function tryReclaimStaleLockDir(lockDir, ownerFile) {
  const reclaimDir = `${lockDir}.reclaim`;
  const reclaimOwnerFile = join(reclaimDir, 'owner.json');
  const reclaimToken = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    mkdirSync(reclaimDir);
    try {
      writeFileSync(reclaimOwnerFile, JSON.stringify({ pid: process.pid, token: reclaimToken, at: Date.now() }), 'utf-8');
    } catch {
      // ignore metadata write errors
    }
  } catch (err) {
    if (err?.code === 'EEXIST') {
      try {
        // Only clear an orphaned reclaim guard if its recorded owner PID is dead and >15s old.
        if (isLockDirStale(reclaimDir, reclaimOwnerFile)) {
          rmSync(reclaimDir, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
    return false;
  }
  const stillOwnsReclaim = () => {
    try {
      const meta = JSON.parse(readFileSync(reclaimOwnerFile, 'utf-8'));
      return meta?.token === reclaimToken;
    } catch {
      return false;
    }
  };
  try {
    // Re-check staleness & live PID inside the exclusive reclaim guard so two
    // contenders cannot race and delete a freshly acquired lock belonging to a peer.
    if (stillOwnsReclaim() && isLockDirStale(lockDir, ownerFile)) {
      rmSync(lockDir, { recursive: true, force: true });
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (stillOwnsReclaim()) {
      try {
        rmSync(reclaimDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

function withUiStateFileLock(filePath, fn) {
  const lockDir = `${filePath}.lock`;
  const ownerFile = join(lockDir, 'owner.json');
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  mkdirSync(dirname(filePath), { recursive: true });
  let acquired = false;
  // Non-blocking acquire: try once, and only retry immediately if a dead >15s stale lock was
  // just reclaimed. Active lock contention yields immediately to the Node event loop (no Atomics.wait).
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockDir);
      try {
        writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf-8');
      } catch {
        // ignore metadata write errors
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      try {
        if (attempt === 0 && isLockDirStale(lockDir, ownerFile) && tryReclaimStaleLockDir(lockDir, ownerFile)) {
          continue;
        }
      } catch {
        // fall through to non-blocking retry
      }
      break;
    }
  }
  if (!acquired) {
    return { locked: false, value: false };
  }
  const stillOwnsLock = () => {
    try {
      const meta = JSON.parse(readFileSync(ownerFile, 'utf-8'));
      return meta?.token === token;
    } catch {
      return false;
    }
  };
  try {
    return { locked: true, value: fn(stillOwnsLock) };
  } finally {
    if (stillOwnsLock()) {
      try {
        rmSync(lockDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function flushUiState(dataDir = null) {
  if (!dataDir) {
    let flushed = 0;
    for (const key of storeByDir.keys()) {
      if (flushUiState(key)) flushed++;
    }
    return flushed > 0;
  }
  const key = resolve(dataDir);
  const entry = storeByDir.get(key);
  if (!entry) return false;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  if (!entry.dirty) return false;
  const res = withUiStateFileLock(entry.filePath, (stillOwnsLock) => {
    // Re-check disk inside the cross-process lock so concurrent Sidecar/Standalone writes merge cleanly.
    refreshEntryFromDiskIfChanged(entry);
    if (!stillOwnsLock()) return false;
    mkdirSync(dirname(entry.filePath), { recursive: true });
    // Compact JSON keeps ui_state.json well below 1 KB.
    writeJsonAtomic(entry.filePath, entry.state, false);
    entry.diskSig = getUiStateDiskSig(entry.dataDir);
    entry.pendingPatch = null;
    entry.dirty = false;
    entry.lockRetryCount = 0;
    return true;
  });
  if (!res.locked) {
    // Never perform an unlocked overwrite and never block the event loop;
    // preserve pendingPatch and schedule a gentle async retry with bounded backoff.
    if (!entry.timer) {
      const retries = Number(entry.lockRetryCount || 0);
      entry.lockRetryCount = Math.min(retries + 1, 8);
      const delayMs = Math.min(250, 40 * Math.pow(2, Math.min(retries, 3)));
      entry.timer = setTimeout(() => {
        entry.timer = null;
        try {
          flushUiState(entry.dataDir);
        } catch {
          // ignore transient retry errors
        }
      }, delayMs);
      entry.timer.unref?.();
    }
    return false;
  }
  return Boolean(res.value);
}

/**
 * Non-blocking async flush: retries lock acquisition using event-loop timers (never Atomics.wait)
 * so immediate HTTP PATCH calls wait cleanly for brief peer locks (e.g. ~200ms) without freezing
 * the Node.js event loop or dropping writes on immediate shutdown.
 */
/**
 * Non-blocking atomic async patch: acquires the cross-process lock using event-loop timers
 * (never Atomics.wait) and only mutates memory/disk once the lock is held. On timeout,
 * leaves no phantom pendingPatch or background retry behind so callers returning 503 never
 * experience delayed partial writes.
 */
export async function patchUiStateAsync(dataDir, patchOrFn, { maxWaitMs = 600, retryMs = 15 } = {}) {
  if (!dataDir) return { ok: false, state: null };
  const sanitizePatchInput = (rawPatch) => {
    const cleanPatch = {};
    if (rawPatch && typeof rawPatch === 'object' && !Array.isArray(rawPatch)) {
      for (const [k, v] of Object.entries(rawPatch)) {
        if (UNSAFE_KEYS.has(k)) continue;
        cleanPatch[k] = v;
      }
    }
    return cleanPatch;
  };
  const key = resolve(dataDir);
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  const stepMs = Math.max(5, Math.min(100, Number(retryMs) || 15));

  const tryCommitOnce = () => {
    const entry = getOrLoadEntry(key);
    return withUiStateFileLock(entry.filePath, (stillOwnsLock) => {
      refreshEntryFromDiskIfChanged(entry);
      if (!stillOwnsLock()) return false;
      const rawPatch = typeof patchOrFn === 'function' ? patchOrFn() : patchOrFn;
      const cleanPatch = sanitizePatchInput(rawPatch);
      const mergedPatch = mergePendingPatch(entry.pendingPatch, cleanPatch);
      entry.state = sanitizeUiState(mergedPatch, entry.state);
      mkdirSync(dirname(entry.filePath), { recursive: true });
      writeJsonAtomic(entry.filePath, entry.state, false);
      entry.diskSig = getUiStateDiskSig(entry.dataDir);
      entry.pendingPatch = null;
      entry.dirty = false;
      entry.lockRetryCount = 0;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      return cloneState(entry.state);
    });
  };

  let res = tryCommitOnce();
  if (res.locked && res.value) {
    return { ok: true, state: res.value };
  }
  while (Date.now() < deadline) {
    await new Promise((r) => {
      const t = setTimeout(r, stepMs);
      t.unref?.();
    });
    if (!storeByDir.has(key)) return { ok: false, state: null };
    res = tryCommitOnce();
    if (res.locked && res.value) {
      return { ok: true, state: res.value };
    }
  }
  return { ok: false, state: null };
}

export async function flushUiStateAsync(dataDir, { maxWaitMs = 1000, retryMs = 20 } = {}) {
  if (!dataDir) return false;
  const key = resolve(dataDir);
  const entry = storeByDir.get(key);
  if (!entry) return false;
  if (!entry.dirty) return true;
  if (flushUiState(key)) return true;
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  const stepMs = Math.max(5, Math.min(100, Number(retryMs) || 20));
  while (Date.now() < deadline) {
    const cur = storeByDir.get(key);
    if (!cur) return false;
    if (!cur.dirty) return true;
    await new Promise((r) => {
      const t = setTimeout(r, stepMs);
      t.unref?.();
    });
    const afterWait = storeByDir.get(key);
    if (!afterWait) return false;
    if (!afterWait.dirty) return true;
    if (flushUiState(key)) return true;
  }
  const finalEntry = storeByDir.get(key);
  return Boolean(finalEntry && !finalEntry.dirty);
}

export function patchUiState(
  dataDir,
  patch,
  { debounceMs = UI_STATE_DEBOUNCE_MS, immediate = false } = {}
) {
  const entry = getOrLoadEntry(dataDir);
  const cleanPatch = {};
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const [k, v] of Object.entries(patch)) {
      if (UNSAFE_KEYS.has(k)) continue;
      cleanPatch[k] = v;
    }
  }

  entry.pendingPatch = mergePendingPatch(entry.pendingPatch, cleanPatch);
  entry.state = sanitizeUiState(cleanPatch, entry.state);
  entry.dirty = true;

  if (immediate || debounceMs <= 0) {
    flushUiState(entry.dataDir);
  } else {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      try {
        flushUiState(entry.dataDir);
      } catch {
        // ignore background flush errors on transient dirs
      }
    }, debounceMs);
    entry.timer.unref?.();
  }

  return cloneState(entry.state);
}

export function closeUiState(dataDir) {
  const key = resolve(dataDir);
  const entry = storeByDir.get(key);
  if (!entry) return;
  try {
    flushUiState(key);
  } finally {
    if (entry.timer) clearTimeout(entry.timer);
    storeByDir.delete(key);
  }
}
