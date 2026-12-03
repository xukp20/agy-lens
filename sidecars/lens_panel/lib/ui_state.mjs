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
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { writeJsonAtomic } from './pricing.mjs';

export const UI_STATE_FILENAME = 'ui_state.json';
export const UI_STATE_DEBOUNCE_MS = 300;
export const MINI_AUTO_BELOW_PX_MIN = 200;
export const MINI_AUTO_BELOW_PX_MAX = 480;
export const DEFAULT_AUTO_MINI_BELOW_PX = 320;

export const VALID_VIEW_MODES = ['standard', 'mini'];
export const VALID_MINI_MODULES = [
  'accountHeader',
  'liveContextRing',
  'quotaDualBars',
  'recent5hHealth',
  'recent5hUsage',
  'recent5hSpeed',
  'todaySpend',
];
export const DEFAULT_MINI_MODULES = [
  'accountHeader',
  'liveContextRing',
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
const MINI_MODULE_SET = new Set(VALID_MINI_MODULES);
const ACTIVE_TAB_SET = new Set(VALID_ACTIVE_TABS);
const ANALYTICS_RANGE_SET = new Set(VALID_ANALYTICS_RANGES);
const SECTION_KEY_RE = /^[a-zA-Z0-9_.:-]{1,48}$/;
const ACCOUNT_FILTER_RE = /^[a-zA-Z0-9_-]{1,48}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', ...FORBIDDEN_CONVERSATION_KEYS]);

export const DEFAULT_UI_STATE = Object.freeze({
  viewMode: 'standard',
  autoMiniEnabled: true,
  autoMiniBelowPx: DEFAULT_AUTO_MINI_BELOW_PX,
  miniModules: Object.freeze([...DEFAULT_MINI_MODULES]),
  activeTab: 'overview',
  analyticsRange: '7d',
  selectedAccountFilter: 'all',
  collapsedSections: Object.freeze({}),
});

function cloneState(st) {
  return {
    viewMode: st.viewMode,
    autoMiniEnabled: st.autoMiniEnabled,
    autoMiniBelowPx: st.autoMiniBelowPx,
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
          autoMiniEnabled:
            typeof base.autoMiniEnabled === 'boolean'
              ? base.autoMiniEnabled
              : DEFAULT_UI_STATE.autoMiniEnabled,
          autoMiniBelowPx: clampAutoMiniBelowPx(base.autoMiniBelowPx, DEFAULT_AUTO_MINI_BELOW_PX),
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
    autoMiniEnabled:
      typeof raw.autoMiniEnabled === 'boolean' ? raw.autoMiniEnabled : safeBase.autoMiniEnabled,
    autoMiniBelowPx: clampAutoMiniBelowPx(raw.autoMiniBelowPx, safeBase.autoMiniBelowPx),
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

function getOrLoadEntry(dataDir) {
  const key = resolve(dataDir);
  let entry = storeByDir.get(key);
  if (entry) return entry;

  const filePath = getUiStatePath(key);
  let initial = cloneState(DEFAULT_UI_STATE);
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
      initial = sanitizeUiState(parsed, DEFAULT_UI_STATE);
    }
  } catch {
    initial = cloneState(DEFAULT_UI_STATE);
  }

  entry = {
    dataDir: key,
    filePath,
    state: initial,
    dirty: false,
    timer: null,
  };
  storeByDir.set(key, entry);
  return entry;
}

export function getUiState(dataDir) {
  const entry = getOrLoadEntry(dataDir);
  return cloneState(entry.state);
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
  mkdirSync(dirname(entry.filePath), { recursive: true });
  // Compact JSON keeps ui_state.json well below 1 KB.
  writeJsonAtomic(entry.filePath, entry.state, false);
  entry.dirty = false;
  return true;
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
