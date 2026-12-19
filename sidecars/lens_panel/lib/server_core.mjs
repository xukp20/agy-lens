/**
 * Shared AGY Lens backend runtime & route registry (zero sidecar_sdk dependency).
 * Powers both the Antigravity Desktop Sidecar (`main.mjs`) and the Headless
 * Standalone Web Server (`standalone.mjs`).
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  getAnalytics,
  getDayDetail,
  getDbIndexRevision,
  getIndexStatus,
  getMiniSummary,
  getRequests,
  getSessionSnapshot,
  isDiskCacheReadyForSources,
  isValidConversationId,
  isValidCustomRangeBound,
  listRecentConversations,
  mirrorUserMetadataFromDiskDb,
  normalizeAnalyticsDeviceScope,
  openTelemetryCacheDb,
  parseLocalDateRange,
  rebuildIndex,
  resolveDataDir,
  resolveTimeRange,
  runIncrementalIndex,
} from './indexer.mjs';
import { runDoctorReport } from './doctor.mjs';
import { buildUsageReport, formatReportCsv, formatReportJson, formatReportMarkdown } from './report.mjs';
import {
  DEFAULTS_FILE,
  getOverridesPath,
  listPricingModels,
  loadPricingState,
  maybeAutoSync,
  sanitizeRateFields,
  saveOverride,
  syncRemotePricing,
  writeJsonAtomic,
} from './pricing.mjs';
import {
  addQuotaAnchor,
  addQuotaGlobalReset,
  deleteQuotaAnchor,
  deleteQuotaGlobalReset,
  getQuotaCalibrationDetail,
  getQuotaStatus,
  listGlobalResetsPage,
  listQuotaAnchorsPage,
  listQuotaGlobalResets,
  updateQuotaAnchor,
} from './quota.mjs';
import {
  getEffectiveTierPriors,
  resetTierPriorOverrides,
  saveTierPriorOverrides,
  syncTierPriorsFromGitHub,
} from './quota_priors.mjs';
import {
  QUOTA_ESTIMATION_SETTINGS_FILENAME,
  loadQuotaEstimationSettings,
  sanitizeQuotaEstimationSettings,
  saveQuotaEstimationSettings,
} from './quota_hierarchy.mjs';
import {
  addAccountSwitch,
  createAccount,
  deleteAccountSwitch,
  findAccountByEmail,
  listAccountsState,
  listAccountSwitchesPage,
  loadAccountsSettings,
  mergeAccount,
  normalizeAccountIdFilter,
  normalizeExternalEmail,
  previewSwitchImpact,
  recordSwitchUndoAnchors,
  resolveActiveAccountAt,
  sanitizeAccountsSettings,
  saveAccountsSettings,
  setConversationAccountOverride,
  syncSwitchToDesktop,
  undoAccountSwitch,
  updateAccount,
  updateAccountSwitch,
} from './accounts.mjs';
import {
  DEFAULT_GAP_BREAKPOINTS_SEC,
  LEGACY_DEFAULT_GAP_BREAKPOINTS_SEC,
  sanitizeGapBreakpointsSec,
} from './cache_observatory.mjs';
import {
  ackJustUpdated,
  checkForUpdate,
  getRunningVersion,
  getUpdateStatus,
  maybeAutoCheckUpdate,
  prepareApplyNow,
  prepareRollback,
} from './updater.mjs';
import {
  DEFAULT_AUTO_QUOTA_CONFIG,
  createAutoQuotaManager,
  getLatestIdentitySnapshot,
  getStatuslineBridgeSnippet,
  listAutoQuotaProviders,
  sanitizeAutoQuotaConfig,
} from './auto_quota.mjs';
import { createAuthWatcher } from './auth_watcher.mjs';
import { createCliLoginWizard } from './cli_login_wizard.mjs';
import { createSwitcherBridge } from './switcher_bridge.mjs';
import {
  clearAutoSwitchNotice,
  getPendingProposal,
  loadDetectorState,
  resolvePendingProposal,
} from './switch_detector.mjs';
import {
  closeUiState,
  getUiState,
  getUiStateDiskSig,
  hasUiStateFile,
  patchUiState,
  patchUiStateAsync,
} from './ui_state.mjs';
import { createCompanionWebManager } from './companion_web.mjs';
import { createSyncEngine, loadSyncConfig } from './sync_engine.mjs';
import {
  buildPricingOverrideVersionsFromMap,
  commitLocalPrefMutation,
  computePricingOverrideCasToken,
  extractAccountsPrefUpdates,
  extractQuotaEstPrefUpdates,
  extractSettingsPrefUpdates,
  withPrefsLock,
} from './prefs_sync.mjs';
import { enforcePrivatePermissions } from './sync_crypto.mjs';
import {
  exportOfflineBundle,
  exportPairingProfile,
  importOfflineBundle,
  joinWithPairingProfile,
  previewPairingProfile,
  runSshBootstrap,
} from './sync_bootstrap.mjs';
import { createGitHubPrivateRepo } from './sync_store_github.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(__dirname, '..', '..', '..');
const DEFAULT_WEB_DIR = resolve(__dirname, '..', 'web');
export const WEB_MODULE_FILES = [
  'theme_boot.js',
  'i18n.js',
  'format.js',
  'api_client.js',
  'observatory.js',
  'quota_ui.js',
  'analytics_ui.js',
  'mini_ui.js',
  'sync_ui.js',
  'settings_ui.js',
  'doctor_ui.js',
];

/**
 * Compute a lightweight fingerprint over web UI assets (mtime + size).
 * Enables live stale-UI detection & cache-busting even across same-version dev syncs.
 */
const assetSigCacheByDir = new Map();
const ASSET_SIG_CACHE_TTL_MS = 2500;

export function computeWebAssetSignature(webDir = DEFAULT_WEB_DIR, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache) {
    const cached = assetSigCacheByDir.get(webDir);
    if (cached && now - cached.at < ASSET_SIG_CACHE_TTL_MS) {
      return cached.sig;
    }
  }
  const hash = createHash('sha256');
  const files = ['index.html', 'styles.css', 'app.js', ...WEB_MODULE_FILES.map((f) => join('modules', f))];
  for (const rel of files) {
    const full = join(webDir, rel);
    try {
      const st = statSync(full);
      hash.update(`${rel}:${Math.trunc(st.mtimeMs)}:${st.size};`);
    } catch {
      hash.update(`${rel}:missing;`);
    }
  }
  const sig = hash.digest('hex').slice(0, 12);
  assetSigCacheByDir.set(webDir, { at: now, sig });
  return sig;
}

export function injectAssetCacheBust(html, assetSig) {
  if (!assetSig || typeof html !== 'string') return html;
  const v = encodeURIComponent(assetSig);
  return html.replace(
    /((?:href|src)=")(\.\/(?:styles\.css|app\.js|modules\/[a-z0-9_]+\.js))(")/g,
    `$1$2?v=${v}$3`
  );
}

const UPDATE_MODES = new Set(['auto', 'notify', 'off']);
const VALID_DEFAULT_RANGES = new Set(['today', '5h', '7d', '30d', 'all']);

function normalizeDefaultRange(raw, fallback = '7d') {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (s === '90d') return '30d';
  if (VALID_DEFAULT_RANGES.has(s)) return s;
  return VALID_DEFAULT_RANGES.has(fallback) ? fallback : '7d';
}

function isSameNumberArray(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((v, i) => Number(v) === b[i]);
}

function migrateRawDiskConfig(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = { ...raw };
  if (out.defaultRange === '90d') out.defaultRange = '30d';
  if (
    Number(out.obsGapBreakpointsVersion || 0) < 2 &&
    isSameNumberArray(out.obsGapBreakpointsSec, LEGACY_DEFAULT_GAP_BREAKPOINTS_SEC)
  ) {
    out.obsGapBreakpointsSec = [...DEFAULT_GAP_BREAKPOINTS_SEC];
  }
  out.obsGapBreakpointsVersion = 2;
  return out;
}

const OBS_MATRIX_METRIC_ORDER = [
  'weightedHit',
  'keepRate',
  'avgCost',
  'totalCost',
  'missPenalty',
  'turns',
];
const OBS_MATRIX_METRICS = new Set(OBS_MATRIX_METRIC_ORDER);

export const DEFAULT_CONFIG = {
  lang: 'zh-CN',
  modules: {
    'live-context': true,
    'cache-diagnostics': true,
    'io-flow': true,
    'model-cost': true,
    'calendar-trends': true,
    'cache-observatory': true,
    'request-speed': true,
    'quota-budget': true,
  },
  moduleOrder: [
    'live-context',
    'cache-diagnostics',
    'io-flow',
    'model-cost',
    'calendar-trends',
    'cache-observatory',
    'request-speed',
    'quota-budget',
  ],
  expanded: {
    'live-context': true,
    'cache-diagnostics': false,
    'io-flow': false,
    'model-cost': false,
    'calendar-trends': false,
    'cache-observatory': false,
    'request-speed': false,
    'quota-budget': false,
  },
  sources: { desktop: true, cli: true },
  refreshSec: 30,
  pricingAutoSync: false,
  quotaDisplayMode: 'remaining',
  tpsAggMode: 'weighted',
  quotaAnchorsByPool: {},
  quota5hRatioByPool: {},
  quotaCalibMode: 'auto',
  quotaManualFactors: { M: false, C: false, O: false },
  obsMatrixPrimary: 'weightedHit',
  obsMatrixSubMetrics: ['keepRate', 'avgCost'],
  obsGapBreakpointsSec: [...DEFAULT_GAP_BREAKPOINTS_SEC],
  obsGapBreakpointsVersion: 2,
  updateMode: 'auto',
  dismissedUpdateVersion: '',
  defaultRange: '7d',
  defaultAccountId: 'all',
  seenOnboardingFeatures: [],
  switcherAutoCapture: true,
  autoQuota: { ...DEFAULT_AUTO_QUOTA_CONFIG },
};

export const VALID_ONBOARDING_FEATURE_IDS = [
  'auto_quota_alignment',
  'login_switch_watcher',
  'auto_apply_fingerprint_switch',
  'local_account_switcher',
  'cloud_sync',
  'sync_preferences',
];
const VALID_ONBOARDING_FEATURE_SET = new Set(VALID_ONBOARDING_FEATURE_IDS);

function sanitizeSeenOnboardingFeatures(baseList, patchList) {
  const out = new Set();
  if (Array.isArray(baseList)) {
    for (const id of baseList) {
      const s = String(id || '').trim();
      if (VALID_ONBOARDING_FEATURE_SET.has(s)) out.add(s);
    }
  }
  if (Array.isArray(patchList)) {
    for (const id of patchList) {
      const s = String(id || '').trim();
      if (VALID_ONBOARDING_FEATURE_SET.has(s)) out.add(s);
    }
  }
  return [...out];
}

const POOL_ANCHOR_KEY_RE = /^(?:(?:default|acc_[0-9a-f]{4,16}):)?(?:gemini|3p)$/;

function sanitizeQuotaAnchorsByPool(baseMap, patchMap) {
  const out = {};
  if (baseMap && typeof baseMap === 'object') {
    for (const [k, v] of Object.entries(baseMap)) {
      if (POOL_ANCHOR_KEY_RE.test(k) && typeof v === 'string' && v.trim()) {
        out[k] = v.trim();
      }
    }
  }
  if (patchMap && typeof patchMap === 'object') {
    for (const [k, v] of Object.entries(patchMap)) {
      if (!POOL_ANCHOR_KEY_RE.test(k)) continue;
      if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) {
        delete out[k];
      } else if (typeof v === 'string' && v.trim()) {
        out[k] = v.trim();
      }
    }
  }
  return out;
}

function sanitizeQuota5hRatioByPool(baseMap, patchMap) {
  const out = {};
  const addValid = (k, v) => {
    if (typeof v === 'boolean' || v === null || v === undefined || v === '') return;
    const n = Number(v);
    if (POOL_ANCHOR_KEY_RE.test(k) && Number.isFinite(n) && n >= 0.01 && n <= 1.0) {
      out[k] = Math.round(n * 10000) / 10000;
    }
  };
  if (baseMap && typeof baseMap === 'object') {
    for (const [k, v] of Object.entries(baseMap)) addValid(k, v);
  }
  if (patchMap && typeof patchMap === 'object') {
    for (const [k, v] of Object.entries(patchMap)) {
      if (!POOL_ANCHOR_KEY_RE.test(k)) continue;
      if (v === null || v === undefined || v === '') {
        delete out[k];
      } else {
        addValid(k, v);
      }
    }
  }
  return out;
}

function sanitizeQuotaManualFactors(baseFactors, patchFactors) {
  const b = baseFactors && typeof baseFactors === 'object' ? baseFactors : {};
  const p = patchFactors && typeof patchFactors === 'object' ? patchFactors : {};
  return {
    M: typeof p.M === 'boolean' ? p.M : Boolean(b.M),
    C: typeof p.C === 'boolean' ? p.C : Boolean(b.C),
    O: typeof p.O === 'boolean' ? p.O : Boolean(b.O),
  };
}

function resolveQuotaCalibPatch(baseMode, baseFactors, patchMode, patchFactors) {
  const factors = sanitizeQuotaManualFactors(baseFactors, patchFactors);
  if (typeof patchMode !== 'string') {
    return {
      quotaCalibMode: baseMode === 'manual' ? 'manual' : 'auto',
      quotaManualFactors: factors,
    };
  }
  const s = patchMode.trim().toLowerCase();
  if (s === 'auto') return { quotaCalibMode: 'auto', quotaManualFactors: factors };
  if (s === 'manual') return { quotaCalibMode: 'manual', quotaManualFactors: factors };
  const hasExplicitFactors = patchFactors && typeof patchFactors === 'object';
  if (s === 'l0') {
    return {
      quotaCalibMode: 'manual',
      quotaManualFactors: hasExplicitFactors ? factors : { M: false, C: false, O: false },
    };
  }
  if (s === 'l1') {
    return {
      quotaCalibMode: 'manual',
      quotaManualFactors: hasExplicitFactors ? factors : { M: true, C: false, O: false },
    };
  }
  if (s === 'l2') {
    return {
      quotaCalibMode: 'manual',
      quotaManualFactors: hasExplicitFactors ? factors : { M: true, C: true, O: false },
    };
  }
  if (s === 'l3') {
    return {
      quotaCalibMode: 'manual',
      quotaManualFactors: hasExplicitFactors ? factors : { M: true, C: true, O: true },
    };
  }
  return {
    quotaCalibMode: baseMode === 'manual' ? 'manual' : 'auto',
    quotaManualFactors: factors,
  };
}

function sanitizeObsMatrixConfig(basePrimary, baseSubs, patchPrimary, patchSubs) {
  const primary =
    typeof patchPrimary === 'string' && OBS_MATRIX_METRICS.has(patchPrimary)
      ? patchPrimary
      : OBS_MATRIX_METRICS.has(basePrimary)
        ? basePrimary
        : 'weightedHit';
  const rawSubs = Array.isArray(patchSubs)
    ? patchSubs
    : Array.isArray(baseSubs)
      ? baseSubs
      : ['keepRate', 'avgCost'];
  const subSet = new Set();
  for (const id of rawSubs) {
    if (typeof id === 'string' && OBS_MATRIX_METRICS.has(id) && id !== primary) {
      subSet.add(id);
    }
  }
  const subs = OBS_MATRIX_METRIC_ORDER.filter((id) => subSet.has(id));
  return { obsMatrixPrimary: primary, obsMatrixSubMetrics: subs };
}

export function deepMergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object') return structuredClone(base);
  const calib = resolveQuotaCalibPatch(
    base.quotaCalibMode,
    base.quotaManualFactors,
    patch.quotaCalibMode,
    patch.quotaManualFactors
  );
  const obsMatrix = sanitizeObsMatrixConfig(
    base.obsMatrixPrimary,
    base.obsMatrixSubMetrics,
    patch.obsMatrixPrimary,
    patch.obsMatrixSubMetrics
  );
  const out = {
    lang: patch.lang === 'en' || patch.lang === 'zh-CN' ? patch.lang : base.lang,
    modules: { ...base.modules, ...(patch.modules && typeof patch.modules === 'object' ? patch.modules : {}) },
    moduleOrder: Array.isArray(patch.moduleOrder)
      ? patch.moduleOrder.filter((k) => k in base.modules)
      : [...base.moduleOrder],
    expanded: { ...base.expanded, ...(patch.expanded && typeof patch.expanded === 'object' ? patch.expanded : {}) },
    sources: { ...base.sources, ...(patch.sources && typeof patch.sources === 'object' ? patch.sources : {}) },
    refreshSec:
      patch.refreshSec !== undefined && Number.isFinite(Number(patch.refreshSec))
        ? Math.max(0, Number(patch.refreshSec))
        : base.refreshSec,
    pricingAutoSync:
      typeof patch.pricingAutoSync === 'boolean' ? patch.pricingAutoSync : base.pricingAutoSync,
    quotaDisplayMode:
      patch.quotaDisplayMode === 'used' || patch.quotaDisplayMode === 'remaining'
        ? patch.quotaDisplayMode
        : base.quotaDisplayMode,
    tpsAggMode:
      patch.tpsAggMode === 'p50' || patch.tpsAggMode === 'weighted'
        ? patch.tpsAggMode
        : base.tpsAggMode || 'weighted',
    quotaAnchorsByPool: sanitizeQuotaAnchorsByPool(base.quotaAnchorsByPool, patch.quotaAnchorsByPool),
    quota5hRatioByPool: sanitizeQuota5hRatioByPool(base.quota5hRatioByPool, patch.quota5hRatioByPool),
    quotaCalibMode: calib.quotaCalibMode,
    quotaManualFactors: calib.quotaManualFactors,
    obsMatrixPrimary: obsMatrix.obsMatrixPrimary,
    obsMatrixSubMetrics: obsMatrix.obsMatrixSubMetrics,
    obsGapBreakpointsSec: Array.isArray(patch.obsGapBreakpointsSec)
      ? sanitizeGapBreakpointsSec(patch.obsGapBreakpointsSec)
      : sanitizeGapBreakpointsSec(base.obsGapBreakpointsSec),
    obsGapBreakpointsVersion: 2,
    updateMode:
      typeof patch.updateMode === 'string' && UPDATE_MODES.has(patch.updateMode)
        ? patch.updateMode
        : UPDATE_MODES.has(base.updateMode)
          ? base.updateMode
          : 'auto',
    dismissedUpdateVersion:
      typeof patch.dismissedUpdateVersion === 'string'
        ? patch.dismissedUpdateVersion.trim().slice(0, 32)
        : typeof base.dismissedUpdateVersion === 'string'
          ? base.dismissedUpdateVersion
          : '',
    defaultRange:
      typeof patch.defaultRange === 'string' && patch.defaultRange
        ? normalizeDefaultRange(patch.defaultRange, base.defaultRange)
        : normalizeDefaultRange(base.defaultRange, '7d'),
    defaultAccountId:
      typeof patch.defaultAccountId === 'string' && patch.defaultAccountId.trim()
        ? patch.defaultAccountId.trim().slice(0, 48)
        : base.defaultAccountId || 'all',
    seenOnboardingFeatures: sanitizeSeenOnboardingFeatures(
      base.seenOnboardingFeatures,
      patch.seenOnboardingFeatures
    ),
    switcherAutoCapture:
      typeof patch.switcherAutoCapture === 'boolean'
        ? patch.switcherAutoCapture
        : base.switcherAutoCapture !== false,
    autoQuota: sanitizeAutoQuotaConfig(base.autoQuota, patch.autoQuota),
  };
  for (const key of base.moduleOrder) {
    if (!out.moduleOrder.includes(key)) out.moduleOrder.push(key);
  }
  return out;
}

export function httpResponse(body, { status = 200, contentType = 'text/plain; charset=utf-8', headers = {} } = {}) {
  return {
    status,
    contentType,
    headers,
    body: body === undefined || body === null ? '' : body,
  };
}

export function jsonError(status, message) {
  return httpResponse(JSON.stringify({ error: message }), {
    status,
    contentType: 'application/json; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  });
}

function historyPageOptions({ cursor, limit }) {
  const n = Number(limit || 50);
  return { cursor, limit: Number.isFinite(n) ? Math.max(1, Math.min(200, Math.trunc(n))) : 50 };
}

const REPORT_FORMATS = {
  json: ['application/json', formatReportJson],
  md: ['text/markdown', formatReportMarkdown],
  csv: ['text/csv', formatReportCsv],
};

const EXPORT_EXT = /\.(agylens|agylens-profile|json|txt|md|csv)$/i;
const TEXT_EXPORT_EXT = /\.(txt|md|csv)$/i;

function exportName(raw) {
  const name = String(raw || '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(name) || !EXPORT_EXT.test(name)) throw new Error('Invalid export filename');
  return name;
}

function exportDirectory(dataDir, create = false) {
  const dir = resolve(dataDir, 'exports');
  if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== join(realpathSync(dataDir), 'exports')) {
    throw new Error('Invalid export directory');
  }
  return dir;
}

function checkExportFile(path, required = false) {
  if (!EXPORT_EXT.test(path)) throw new Error('Invalid export extension');
  const st = lstatSync(path, { throwIfNoEntry: required });
  if (st && !st.isFile()) throw new Error('Expected a regular export file');
}

function exportContent(name, content) {
  if (TEXT_EXPORT_EXT.test(name)) {
    if (typeof content !== 'string' || !content.trim()) throw new Error('Missing text export content');
    return content;
  }
  if (/\.json$/i.test(name) && typeof content === 'string') {
    JSON.parse(content);
    return content;
  }
  if (!content || typeof content !== 'object') throw new Error('Export content must be a JSON object');
  return JSON.stringify(content, null, 2);
}

function saveExport(dataDir, name, body) {
  const dirPath = exportDirectory(dataDir, true);
  for (let n = 1; n <= 99; n++) {
    const fileName = n === 1 ? name : name.replace(EXPORT_EXT, `-${n}$&`);
    const filePath = join(dirPath, fileName);
    checkExportFile(filePath);
    try {
      writeFileSync(filePath, body, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    enforcePrivatePermissions(filePath);
    return { ok: true, fileName, filePath, dirPath };
  }
  throw new Error('Too many export files with the same name');
}

const runDialog = promisify(execFile);

async function chooseExportPath(program, args, env = {}) {
  try {
    const { stdout } = await runDialog(program, args, { windowsHide: true, env: { ...process.env, ...env } });
    return stdout.trim();
  } catch (err) {
    if (program === 'zenity') {
      if (err.code === 'ENOENT' || /cannot open display/i.test(err.stderr)) return null;
      if (err.code === 1) return '';
    }
    if (program === 'osascript' && /\(-128\)/.test(err.stderr)) return '';
    throw err;
  }
}

function exportError(err) {
  return jsonError(err.code === 'ENOENT' ? 404 : 400, err.message);
}

function reportBound(raw, edge) {
  if (raw == null) return undefined;
  const local = parseLocalDateRange(raw);
  if (local) return local[edge];
  if (/^\d+$/.test(raw) && Number.isFinite(new Date(Number(raw)).getTime())) return Number(raw);
  throw new RangeError('Invalid report time range');
}

// HTTP and CLI use the same bounds, dimensions, redaction policy and serializers.
export function renderUsageReport(cacheDb, pricingState, data) {
  const format = data.format ?? 'json';
  if (!Object.hasOwn(REPORT_FORMATS, format)) throw new RangeError('Invalid report format');
  const [mime, serialize] = REPORT_FORMATS[format];
  if (data.range != null && resolveTimeRange(data.range).key !== data.range) {
    throw new RangeError('Invalid report range');
  }
  const sources = typeof data.sources === 'string'
    ? data.sources.split(',').map((s) => s.trim().toLowerCase())
    : data.sources;
  if (sources?.some((s) => s !== 'desktop' && s !== 'cli')) throw new RangeError('Invalid report sources');
  const report = buildUsageReport(cacheDb, pricingState, {
    range: data.range,
    fromMs: reportBound(data.from, 'start'),
    toMs: reportBound(data.to, 'end'),
    sources,
    accountId: data.account?.trim() || data.accountId,
    workspace: data.workspace,
    deviceScope: data.deviceScope,
    groupBy: data.groupBy?.split(',').map((s) => s.trim()),
    includeLabels: data.redact === '0' || data.redact === 'false' || data.redact === false || data.redact === 0,
  });
  return { format, contentType: mime + '; charset=utf-8', body: serialize(report) };
}

function parseModulesSet(queryModules) {
  if (typeof queryModules !== 'string' || !queryModules.trim()) return null;
  const set = new Set(
    queryModules
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  return set.size > 0 ? set : null;
}

export function collectObservedModelIds(db) {
  if (!db) return [];
  const ids = new Set();
  try {
    for (const r of db.prepare("SELECT DISTINCT canonical_model_id FROM turns WHERE canonical_model_id != ''").all()) {
      ids.add(r.canonical_model_id);
    }
    for (const r of db.prepare("SELECT DISTINCT raw_model_id FROM turns WHERE raw_model_id != ''").all()) {
      ids.add(r.raw_model_id);
    }
    for (const r of db.prepare("SELECT DISTINCT raw_model_id FROM model_enums WHERE raw_model_id != ''").all()) {
      ids.add(r.raw_model_id);
    }
  } catch {
    // ignore partial DB errors
  }
  return [...ids];
}

export function createLensRuntime({
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  webDir = DEFAULT_WEB_DIR,
  dataDir = null,
  mode = 'sidecar',
  readOnly = false,
  basePath = '/',
  sourcesOverride = null,
  getDefaultConversationId = () => '',
  onActivity = null,
  onRestartRequested = null,
  autoQuotaOptions = null,
  priorsSyncFetch = null,
  companionOptions = null,
} = {}) {
  const isStandalone = mode === 'standalone';
  const resolvedDataDir = dataDir ? resolve(dataDir) : resolveDataDir({ create: !readOnly });
  if (!readOnly) {
    mkdirSync(resolvedDataDir, { recursive: true });
  }
  const settingsFile = join(resolvedDataDir, 'settings.json');
  const logoPath = join(pluginRoot, 'assets', 'logo.svg');
  const runningVersion = getRunningVersion(pluginRoot);
  const normalizedSourcesOverride =
    Array.isArray(sourcesOverride) && sourcesOverride.length > 0
      ? sourcesOverride.filter((s) => s === 'desktop' || s === 'cli')
      : null;

  let openedCacheDb = openTelemetryCacheDb(resolvedDataDir, {
    readOnly: Boolean(readOnly),
  });
  let lastMirroredDiskMetaSig = '';
  // Share the exact same per-source readiness check between --read-only startup and hot-attach
  // so a pre-existing unindexed/anchor-only/single-source disk cache never causes false zeros.
  // When falling back to ephemeral memory while a disk DB already exists, mirror user metadata
  // (accounts, switches, overrides, quota anchors/resets) read-only so custom accounts & anchors stay visible.
  if (readOnly && !openedCacheDb.ephemeralMemory) {
    const startupSources = enabledSourcesList(loadConfig(), null);
    if (!isDiskCacheReadyForSources(openedCacheDb.db, startupSources)) {
      const diskCandidate = openedCacheDb.db;
      const diskPath = openedCacheDb.dbPath;
      openedCacheDb = openTelemetryCacheDb(resolvedDataDir, {
        readOnly: true,
        forceEphemeralMemory: true,
      });
      mirrorUserMetadataFromDiskDb(diskCandidate, openedCacheDb.db);
      lastMirroredDiskMetaSig = `${statFileSig(diskPath)}|${statFileSig(diskPath + '-wal')}`;
      try {
        diskCandidate.close();
      } catch {
        // ignore
      }
    }
  }
  let cacheDb = openedCacheDb.db;
  const cacheDbPath = openedCacheDb.dbPath;
  let cacheDbIsEphemeralMemory = Boolean(openedCacheDb.ephemeralMemory);
  const autoQuotaMgr = createAutoQuotaManager({
    dataDir: resolvedDataDir,
    readOnly,
    ...(autoQuotaOptions && typeof autoQuotaOptions === 'object' ? autoQuotaOptions : {}),
  });
  const watcherPlatform = autoQuotaOptions?.platform || process.platform;
  const watcherHomeDir = autoQuotaOptions?.homeDir || homedir();
  const watcherEnv = autoQuotaOptions?.env || process.env;
  const switcherBridge = createSwitcherBridge({
    dataDir: resolvedDataDir,
    platform: watcherPlatform,
    homeDir: watcherHomeDir,
    env: watcherEnv,
    acquireAuthOpLockFn: () => autoQuotaMgr.acquireAuthOpLock(),
    onReceiptCommitted: async (receipt, { lockAlreadyHeld = false } = {}) => {
      if (readOnly) return null;
      const release = lockAlreadyHeld ? null : await autoQuotaMgr.acquireAuthOpLock();
      try {
        const cfg = loadConfig();
        const sources = enabledSourcesList(cfg, null);
        runIncrementalIndex(cacheDb, { sources });
        const pricingState = loadPricingState(resolvedDataDir);
        const normEmail = normalizeExternalEmail(receipt?.email || '');
        let targetAcc = normEmail ? findAccountByEmail(cacheDb, normEmail) : null;
        if (targetAcc?.archivedAt) targetAcc = null;
        if (!targetAcc && normEmail) {
          const prefix = normEmail.split('@')[0] || 'Account';
          const created = createAccount(cacheDb, {
            name: prefix.slice(0, 32),
            externalEmail: normEmail,
          });
          targetAcc = created?.account || null;
        }
        const switchSource = receipt?.scope === 'cli' ? 'cli' : 'all';
        const effectiveFromMs =
          Number.isFinite(Number(receipt?.switchedAtMs)) && Number(receipt.switchedAtMs) > 0
            ? Number(receipt.switchedAtMs)
            : Date.now();
        if (targetAcc) {
          const accSnap = listAccountsState(cacheDb, effectiveFromMs);
          const curCli = accSnap?.activeBySource?.cli || '';
          const curDesk = accSnap?.activeBySource?.desktop || '';
          const alreadyActive =
            switchSource === 'cli'
              ? curCli === targetAcc.id
              : curCli === targetAcc.id && curDesk === targetAcc.id;
          if (!alreadyActive) {
            addAccountSwitch(cacheDb, {
              accountId: targetAcc.id,
              source: switchSource,
              effectiveFromMs,
              origin: 'manual',
              confidence: 'exact',
              note: `Switched via agy-account-switcher (${receipt.scope || 'cli'})`,
            });
          }
        }
        const syncRes = await autoQuotaMgr.syncNow(cacheDb, pricingState, cfg.autoQuota, {
          trigger: 'account_switcher',
          verifiedEmail: normEmail || '',
          forceIdentityProbe: false,
        });
        bumpStateRev('accounts');
        return {
          accountId: targetAcc?.id || syncRes?.accountId || '',
          emailVerified: Boolean(normEmail && (!syncRes?.email || normalizeExternalEmail(syncRes.email) === normEmail)),
          syncOk: Boolean(syncRes?.ok),
        };
      } finally {
        release?.({ discardPending: true });
      }
    },
  });
  function isSwitcherAutoCaptureActive(cfg) {
    if (readOnly || cfg?.switcherAutoCapture === false) return false;
    const inst = switcherBridge.discoverInstallation();
    return Boolean(inst.installed && inst.enabled && inst.compatible);
  }

  function configureAuthWatcherForConfig(cfg) {
    if (readOnly) return;
    authWatcher.configure({
      loginWatcher: Boolean(cfg?.autoQuota?.loginWatcherEnabled) || isSwitcherAutoCaptureActive(cfg),
      externalSnapshot: Boolean(cfg?.autoQuota?.externalSnapshotEnabled),
    });
  }

  function resolveSwitcherLabelForEmail(emailStr) {
    const clean = String(emailStr || '').trim().toLowerCase();
    if (!clean || !hasAccountSchema(cacheDb)) return '';
    const acc = findAccountByEmail(cacheDb, clean);
    const name = String(acc?.name || '').trim();
    return /^[\p{L}\p{N} _.-]{1,48}$/u.test(name) ? name : '';
  }

  async function maybeAutoCaptureSwitcher({ scopes = null, emailHint = '', lockAlreadyHeld = false } = {}) {
    try {
      const cfg = loadConfig();
      if (!isSwitcherAutoCaptureActive(cfg)) return null;
      const targetScopes =
        Array.isArray(scopes) && scopes.length > 0
          ? scopes
          : watcherPlatform === 'linux'
            ? ['cli', 'hub']
            : ['keychain'];
      let capturedAny = false;
      for (const sc of targetScopes) {
        const label = emailHint ? resolveSwitcherLabelForEmail(emailHint) : '';
        const res = await switcherBridge.capture({ scope: sc, label, lockAlreadyHeld });
        if (res?.ok && res.slot) {
          capturedAny = true;
          const slotEmail = String(res.slot.email || '').trim();
          const matchedLabel = !res.slot.label && slotEmail ? resolveSwitcherLabelForEmail(slotEmail) : '';
          if (matchedLabel) {
            await switcherBridge.capture({ scope: sc, label: matchedLabel, lockAlreadyHeld });
          }
        }
      }
      if (capturedAny) bumpStateRev('accounts');
      return { ok: capturedAny };
    } catch {
      return null;
    }
  }

  const authWatcher = createAuthWatcher({
    dataDir: resolvedDataDir,
    platform: watcherPlatform,
    homeDir: watcherHomeDir,
    env: watcherEnv,
    shouldSuppressExternal: () =>
      Boolean(autoQuotaOptions?.shouldSuppressExternal?.() || switcherBridge.shouldSuppressExternal()),
    onAuthEvent: async (ev) => {
      if (readOnly) return { changed: false };
      const cfg = loadConfig();
      let res = { changed: false };
      if (cfg.autoQuota?.enabled) {
        const sources = enabledSourcesList(cfg, null);
        runIncrementalIndex(cacheDb, { sources });
        const pricingState = loadPricingState(resolvedDataDir);
        res = await autoQuotaMgr.syncNow(cacheDb, pricingState, cfg.autoQuota, {
          trigger: 'watcher_event',
          watcherEventAtMs: ev?.observedAtMs ?? null,
          forceIdentityProbe: true,
        });
        if (
          res?.inserted?.length > 0 ||
          res?.detection?.level === 'A' ||
          res?.detection?.proposal ||
          res?.autoBoundIdentity
        ) {
          bumpStateRev('accounts');
        }
      }
      if (isSwitcherAutoCaptureActive(cfg)) {
        const emailHint = String(res?.email || res?.detection?.email || res?.autoBoundIdentity?.email || '').trim();
        await maybeAutoCaptureSwitcher({
          scopes: watcherPlatform === 'linux' ? ['cli', 'hub'] : ['keychain'],
          emailHint,
          lockAlreadyHeld: false,
        });
      }
      return res;
    },
    onExternalSnapshot: () => {
      if (readOnly) return;
      const cfg = loadConfig();
      if (!cfg.autoQuota?.externalSnapshotEnabled) return;
      const pricingState = loadPricingState(resolvedDataDir);
      const res = autoQuotaMgr.ingestExternalQuotaSnapshot(cacheDb, pricingState, cfg.autoQuota);
      if (res?.inserted?.length > 0) {
        bumpStateRev('data');
      }
    },
  });
  autoQuotaMgr.setOnSyncActivity((phase, info) => {
    if (phase === 'sync_start' || phase === 'auth_op_start') {
      authWatcher.beginSuppression();
    } else if (phase === 'sync_end' || phase === 'auth_op_end') {
      authWatcher.endSuppression({ discardPending: info.discardPending });
    }
  });
  const cliLoginWizard = createCliLoginWizard({
    platform: watcherPlatform,
    env: autoQuotaOptions?.env || process.env,
    homeDir: watcherHomeDir,
    acquireAuthOpLockFn: () => autoQuotaMgr.acquireAuthOpLock(),
    onPostLoginSync: async ({ wizardCompletedAtMs, email }) => {
      if (readOnly) return null;
      const cfg = loadConfig();
      const sources = enabledSourcesList(cfg, null);
      runIncrementalIndex(cacheDb, { sources });
      const pricingState = loadPricingState(resolvedDataDir);
      const res = await autoQuotaMgr.syncNow(cacheDb, pricingState, cfg.autoQuota, {
        trigger: 'login_wizard',
        wizardCompletedAtMs,
        verifiedEmail: email,
      });
      await maybeAutoCaptureSwitcher({
        scopes: watcherPlatform === 'linux' ? ['cli'] : ['keychain'],
        emailHint: email,
        lockAlreadyHeld: true,
      });
      bumpStateRev('accounts');
      return res;
    },
  });
  if (!readOnly) {
    const startAuthWatcher = () => {
      try {
        const bootCfg = loadConfig();
        configureAuthWatcherForConfig(bootCfg);
      } catch {
        // ignore initial watcher boot errors
      }
    };
    const inst = switcherBridge.discoverInstallation();
    if (inst.installed && inst.enabled && inst.compatible && switcherBridge.shouldSuppressExternal()) {
      // Strict boot ordering: recover + consume pending switcher receipts before starting auth_watcher.
      switcherBridge
        .reconcilePending({ waitForLockMs: 2000 })
        .then((res) => {
          if (res?.skipped === 'locked') {
            const retryTimer = setTimeout(() => {
              switcherBridge.reconcilePending({ waitForLockMs: 5000 }).catch(() => {});
            }, 5000);
            retryTimer.unref?.();
          }
        })
        .catch(() => {})
        .finally(startAuthWatcher);
    } else {
      startAuthWatcher();
    }
  }
  const companionMgr = createCompanionWebManager({
    dataDir: resolvedDataDir,
    registerRoutes,
    runtimeReadOnly: Boolean(readOnly),
    canServe: !isStandalone || Boolean(companionOptions?.canServe),
    ...(companionOptions && typeof companionOptions === 'object' ? companionOptions : {}),
  });

  const serverBootId = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const stateRevs = {
    config: 0,
    uiState: 0,
    accounts: 0,
    data: 0,
  };
  let mutationRev = 0;
  const readCache = new Map();
  const READ_CACHE_TTL_MS = 5000;
  const READ_CACHE_MAX_ENTRIES = 16;

  function bumpStateRev(domain = 'data') {
    if (domain === 'config') {
      stateRevs.config += 1;
    } else if (domain === 'uiState') {
      stateRevs.uiState += 1;
    } else if (domain === 'accounts') {
      stateRevs.accounts += 1;
      stateRevs.data += 1;
    } else if (domain === 'data') {
      stateRevs.data += 1;
    }
  }

  function statFileSig(filePath) {
    try {
      const st = statSync(filePath, { bigint: true });
      return `${st.mtimeNs}:${st.size}:${st.ino}`;
    } catch {
      return '';
    }
  }

  function getDbDataVersion() {
    try {
      return Number(cacheDb.prepare('PRAGMA data_version').get()?.data_version || 0);
    } catch {
      return 0;
    }
  }

  function getAccountsTableSig() {
    try {
      const a = cacheDb
        .prepare(
          `SELECT COUNT(*) AS c,
                  COALESCE(GROUP_CONCAT(id || ':' || name || ':' || color || ':' || tier || ':' || COALESCE(external_email, '') || ':' || COALESCE(archived_at, 0), '|'), '') AS fp
           FROM accounts`
        )
        .get();
      const sw = cacheDb
        .prepare('SELECT COUNT(*) AS c, COALESCE(MAX(id), 0) AS m, COALESCE(MAX(effective_from_ms), 0) AS mt FROM account_switches')
        .get();
      return `${a?.c || 0}:${a?.fp || ''}|${sw?.c || 0}:${sw?.m || 0}:${sw?.mt || 0}`;
    } catch {
      return '';
    }
  }

  const pricingOverridesFile = join(resolvedDataDir, 'pricing_overrides.json');
  const quotaEstSettingsFile = join(resolvedDataDir, QUOTA_ESTIMATION_SETTINGS_FILENAME);
  let lastSeenSettingsSig = statFileSig(settingsFile);
  let lastSeenUiStateSig = getUiStateDiskSig(resolvedDataDir);
  let lastSeenPricingOverridesSig = statFileSig(pricingOverridesFile);
  let lastSeenQuotaEstSig = statFileSig(quotaEstSettingsFile);
  const accountsAuxRevFiles = [
    join(resolvedDataDir, 'switch_detector_state.json'),
    join(resolvedDataDir, 'pending_switch_proposal.json'),
    join(resolvedDataDir, 'accounts_settings.json'),
  ];
  const getAccountsAuxFilesSig = () => accountsAuxRevFiles.map((p) => statFileSig(p)).join('|');
  let lastSeenAccountsAuxSig = getAccountsAuxFilesSig();
  let lastSeenDbDataVersion = getDbDataVersion();
  let lastSeenAccountsSig = getAccountsTableSig();

  function maybeAttachDiskCacheDb() {
    if (!readOnly || !cacheDbIsEphemeralMemory) return false;
    if (!existsSync(cacheDbPath)) return false;
    let reopened = null;
    try {
      reopened = openTelemetryCacheDb(resolvedDataDir, { readOnly: true });
      if (reopened.ephemeralMemory) {
        try {
          reopened.db.close();
        } catch {
          // ignore
        }
        return false;
      }
      // Share the exact same per-source readiness check as startup so we never hot-attach to
      // half-initialized tables, anchor-only DBs, or a single-source writer missing another active source.
      const requiredSources = enabledSourcesList(loadConfig(), null);
      if (!isDiskCacheReadyForSources(reopened.db, requiredSources)) {
        // While staying on ephemeral memory, keep user metadata (custom accounts, switches, quota anchors)
        // mirrored from the disk DB whenever the disk DB changes.
        const curDiskSig = `${statFileSig(cacheDbPath)}|${statFileSig(cacheDbPath + '-wal')}`;
        if (curDiskSig !== lastMirroredDiskMetaSig) {
          if (mirrorUserMetadataFromDiskDb(reopened.db, cacheDb)) {
            lastMirroredDiskMetaSig = curDiskSig;
            stateRevs.accounts += 1;
            stateRevs.data += 1;
            invalidateReadCache();
          }
        }
        try {
          reopened.db.close();
        } catch {
          // ignore
        }
        return false;
      }
    } catch {
      if (reopened?.db) {
        try {
          reopened.db.close();
        } catch {
          // ignore
        }
      }
      return false;
    }
    const prevDb = cacheDb;
    cacheDb = reopened.db;
    cacheDbIsEphemeralMemory = false;
    try {
      prevDb.close();
    } catch {
      // ignore
    }
    lastSeenDbDataVersion = getDbDataVersion();
    lastSeenAccountsSig = getAccountsTableSig();
    stateRevs.data += 1;
    stateRevs.accounts += 1;
    invalidateReadCache();
    return true;
  }

  function syncExternalDiskRevs() {
    maybeAttachDiskCacheDb();
    const curSettingsSig = statFileSig(settingsFile);
    if (curSettingsSig !== lastSeenSettingsSig) {
      lastSeenSettingsSig = curSettingsSig;
      stateRevs.config += 1;
      invalidateReadCache();
    }
    const curUiSig = getUiStateDiskSig(resolvedDataDir);
    if (curUiSig !== lastSeenUiStateSig) {
      lastSeenUiStateSig = curUiSig;
      stateRevs.uiState += 1;
    }
    const curOverridesSig = statFileSig(pricingOverridesFile);
    if (curOverridesSig !== lastSeenPricingOverridesSig) {
      lastSeenPricingOverridesSig = curOverridesSig;
      stateRevs.config += 1;
      stateRevs.data += 1;
      invalidateReadCache();
    }
    const curQuotaEstSig = statFileSig(quotaEstSettingsFile);
    if (curQuotaEstSig !== lastSeenQuotaEstSig) {
      lastSeenQuotaEstSig = curQuotaEstSig;
      stateRevs.data += 1;
      invalidateReadCache();
    }
    const curAccAuxSig = getAccountsAuxFilesSig();
    if (curAccAuxSig !== lastSeenAccountsAuxSig) {
      lastSeenAccountsAuxSig = curAccAuxSig;
      stateRevs.accounts += 1;
    }
    const curDbVer = getDbDataVersion();
    if (curDbVer !== lastSeenDbDataVersion) {
      lastSeenDbDataVersion = curDbVer;
      stateRevs.data += 1;
      invalidateReadCache();
      const curAccSig = getAccountsTableSig();
      if (curAccSig !== lastSeenAccountsSig) {
        lastSeenAccountsSig = curAccSig;
        stateRevs.accounts += 1;
      }
    }
  }

  function getStateRevs() {
    syncExternalDiskRevs();
    return {
      config: stateRevs.config,
      uiState: stateRevs.uiState,
      accounts: stateRevs.accounts,
      data: stateRevs.data,
    };
  }

  function readEffectiveUiState() {
    const ui = getUiState(resolvedDataDir);
    // Preserve legacy settings.json defaults on first upgrade when ui_state.json does not yet exist.
    if (!hasUiStateFile(resolvedDataDir) && existsSync(settingsFile)) {
      const cfg = loadConfig();
      const collapsedSections = { ...(ui.collapsedSections || {}) };
      if (cfg.expanded && typeof cfg.expanded === 'object') {
        for (const [k, exp] of Object.entries(cfg.expanded)) {
          if (k in DEFAULT_CONFIG.modules && typeof exp === 'boolean' && !(k in collapsedSections)) {
            collapsedSections[k] = !exp;
          }
        }
      }
      return {
        ...ui,
        analyticsRange: VALID_DEFAULT_RANGES.has(cfg.defaultRange) ? cfg.defaultRange : ui.analyticsRange,
        selectedAccountFilter:
          typeof cfg.defaultAccountId === 'string' && cfg.defaultAccountId.trim()
            ? cfg.defaultAccountId.trim()
            : ui.selectedAccountFilter,
        collapsedSections,
      };
    }
    return ui;
  }

  function buildUiStatePatchWithLegacySeed(patch, { baseSnapshot = null } = {}) {
    const hadFile = hasUiStateFile(resolvedDataDir);
    let patchPayload = patch && typeof patch === 'object' ? { ...patch } : {};
    if (!hadFile && (baseSnapshot || existsSync(settingsFile))) {
      const seeded = baseSnapshot || readEffectiveUiState();
      const mergedCollapsed = {
        ...(seeded.collapsedSections || {}),
        ...(patchPayload.collapsedSections && typeof patchPayload.collapsedSections === 'object'
          ? patchPayload.collapsedSections
          : {}),
      };
      patchPayload = {
        analyticsRange: seeded.analyticsRange,
        selectedAccountFilter: seeded.selectedAccountFilter,
        ...patchPayload,
        collapsedSections: mergedCollapsed,
      };
    }
    return patchPayload;
  }

  function persistUiStateWithLegacySeed(patch, { baseSnapshot = null } = {}) {
    const patchPayload = buildUiStatePatchWithLegacySeed(patch, { baseSnapshot });
    const nextUi = patchUiState(resolvedDataDir, patchPayload, { immediate: true });
    lastSeenUiStateSig = getUiStateDiskSig(resolvedDataDir);
    return nextUi;
  }

  async function persistUiStateAsyncWithLegacySeed(patch, { baseSnapshot = null, maxWaitMs = 600, retryMs = 15 } = {}) {
    // Evaluate legacy-seed necessity INSIDE the cross-process lock so two concurrent first-time
    // PATCH requests never both re-seed stale settings.json defaults and overwrite each other.
    const res = await patchUiStateAsync(
      resolvedDataDir,
      () => buildUiStatePatchWithLegacySeed(patch, { baseSnapshot }),
      { maxWaitMs, retryMs }
    );
    if (res.ok) {
      lastSeenUiStateSig = getUiStateDiskSig(resolvedDataDir);
    }
    return res;
  }

  const syncEngine = createSyncEngine({
    dataDir: resolvedDataDir,
    cacheDb,
    readOnly,
    appVersion: runningVersion,
    onDataChanged: (evt = null) => {
      const domains = Array.isArray(evt?.domains) ? evt.domains : [];
      if (domains.includes('config')) {
        lastSeenSettingsSig = statFileSig(settingsFile);
        bumpStateRev('config');
      }
      if (domains.includes('accounts') || !evt || evt.reason !== 'prefs_sync') {
        bumpStateRev('accounts');
      }
      if (domains.includes('data')) {
        bumpStateRev('data');
      }
      invalidateReadCache();
    },
  });
  if (!readOnly) {
    syncEngine.startScheduler();
  }

  function invalidateReadCache() {
    mutationRev += 1;
    readCache.clear();
  }

  function touchActivity() {
    maybeAttachDiskCacheDb();
    if (typeof onActivity === 'function') onActivity();
  }

  function loadConfig() {
    let baseCfg;
    try {
      if (!existsSync(settingsFile)) {
        baseCfg = structuredClone(DEFAULT_CONFIG);
      } else {
        const raw = migrateRawDiskConfig(JSON.parse(readFileSync(settingsFile, 'utf-8')));
        baseCfg = deepMergeConfig(DEFAULT_CONFIG, raw);
      }
    } catch {
      baseCfg = structuredClone(DEFAULT_CONFIG);
    }
    if (normalizedSourcesOverride && normalizedSourcesOverride.length > 0) {
      // Process-local CLI override: never written back to shared settings.json.
      baseCfg.sources = {
        desktop: normalizedSourcesOverride.includes('desktop'),
        cli: normalizedSourcesOverride.includes('cli'),
      };
    }
    return baseCfg;
  }

  function saveConfig(patch, { mirrorToUiState = true, invalidateCache = true, stampPrefs = false } = {}) {
    let prevUiBeforeWrite = null;
    const next = withPrefsLock(resolvedDataDir, () => {
      prevUiBeforeWrite = mirrorToUiState ? readEffectiveUiState() : null;
      let diskBase;
      try {
        diskBase = existsSync(settingsFile)
          ? deepMergeConfig(DEFAULT_CONFIG, migrateRawDiskConfig(JSON.parse(readFileSync(settingsFile, 'utf-8'))))
          : structuredClone(DEFAULT_CONFIG);
      } catch {
        diskBase = structuredClone(DEFAULT_CONFIG);
      }
      const merged = deepMergeConfig(diskBase, patch);
      const prefUpdates = stampPrefs && !readOnly ? extractSettingsPrefUpdates(patch, merged) : null;
      const syncGroupId = prefUpdates && Object.keys(prefUpdates).length > 0 ? loadSyncConfig(resolvedDataDir).syncGroupId || '' : '';
      return commitLocalPrefMutation(resolvedDataDir, syncEngine.identity.machineId, {
        syncGroupId,
        fieldUpdates: prefUpdates,
        applyTarget: () => {
          writeJsonAtomic(settingsFile, merged, true);
          return merged;
        },
      });
    });
    lastSeenSettingsSig = statFileSig(settingsFile);
    bumpStateRev('config');
    if (invalidateCache) invalidateReadCache();

    // Keep overlapping fields in ui_state.json aligned to prevent cross-session split-brain.
    if (mirrorToUiState && patch && typeof patch === 'object') {
      const uiMirror = {};
      if (typeof patch.defaultAccountId === 'string' && patch.defaultAccountId.trim()) {
        uiMirror.selectedAccountFilter = next.defaultAccountId;
      }
      if (typeof patch.defaultRange === 'string' && patch.defaultRange.trim()) {
        uiMirror.analyticsRange = next.defaultRange;
      }
      if (patch.expanded && typeof patch.expanded === 'object') {
        const collapsed = {};
        for (const [k, v] of Object.entries(patch.expanded)) {
          if (typeof v === 'boolean' && k in DEFAULT_CONFIG.modules) {
            collapsed[k] = !v;
          }
        }
        if (Object.keys(collapsed).length > 0) {
          uiMirror.collapsedSections = collapsed;
        }
      }
      if (Object.keys(uiMirror).length > 0) {
        const prevUi = prevUiBeforeWrite || readEffectiveUiState();
        const nextUi = persistUiStateWithLegacySeed(uiMirror, { baseSnapshot: prevUi });
        if (JSON.stringify(prevUi) !== JSON.stringify(nextUi)) {
          bumpStateRev('uiState');
        }
      }
    }
    return loadConfig();
  }

  function enabledSourcesList(config, querySources) {
    if (typeof querySources === 'string' && querySources.trim()) {
      return querySources
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s === 'desktop' || s === 'cli');
    }
    const out = [];
    if (config.sources?.desktop) out.push('desktop');
    if (config.sources?.cli) out.push('cli');
    return out;
  }

  function buildConfigPayload(config) {
    const pricingState = loadPricingState(resolvedDataDir);
    return {
      version: runningVersion,
      assetSig: computeWebAssetSignature(webDir),
      serverPid: process.pid,
      bootId: serverBootId,
      revs: getStateRevs(),
      runtime: {
        mode: isStandalone ? 'standalone' : 'sidecar',
        readOnly: Boolean(readOnly),
        cacheSource: cacheDbIsEphemeralMemory ? 'memory' : 'disk',
        basePath,
      },
      config,
      paths: {
        dataDir: resolvedDataDir,
        defaultsFile: DEFAULTS_FILE,
        overridesFile: getOverridesPath(resolvedDataDir),
        cacheDb: cacheDbPath,
      },
      pricingStatus: {
        lastSyncedAt: pricingState.remote.fetchedAt || null,
        remoteCount: Object.keys(pricingState.remote.models || {}).length,
        overrideCount: Object.keys(pricingState.overrides || {}).length,
      },
      indexStatus: getIndexStatus(cacheDb),
    };
  }

  function buildPricingPayload(config) {
    maybeAttachDiskCacheDb();
    // Single-file atomic read: `overrideVersions` is computed directly from the exact
    // `state.overrides` object returned here (lock-free, zero EACCES on read-only dirs, zero tearing).
    const state = loadPricingState(resolvedDataDir, cacheDb);
    const overrideVersions = buildPricingOverrideVersionsFromMap(state.overrides);
    const observedModelIds = collectObservedModelIds(cacheDb);
    const listed = listPricingModels(state, Date.now(), { observedModelIds });
    return {
      ...listed,
      overrideVersions,
      overridesFile: getOverridesPath(resolvedDataDir),
      autoSync: Boolean(config.pricingAutoSync),
    };
  }

  function serveStaticFile(filename, contentType, fallbackBody = '') {
    const fullPath = join(webDir, filename);
    if (!existsSync(fullPath)) {
      return httpResponse(fallbackBody, {
        status: fallbackBody ? 200 : 404,
        contentType,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    return httpResponse(readFileSync(fullPath, 'utf-8'), {
      status: 200,
      contentType,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  function isReqReadOnly(ctx) {
    return Boolean(readOnly || ctx?.readOnly);
  }

  function maybeBackgroundSideEffects(config, ctx = null) {
    if (isReqReadOnly(ctx)) return;
    maybeAutoSync(resolvedDataDir, config.pricingAutoSync, () => collectObservedModelIds(cacheDb));
    if (!isStandalone) {
      maybeAutoCheckUpdate(resolvedDataDir, pluginRoot, config);
    }
  }

  function adaptUpdateStatusForRuntime(st) {
    if (!isStandalone || !st || typeof st !== 'object') return st;
    return {
      ...st,
      canAutoApply: false,
      blockedReason: 'standalone_cli',
      stagedVersion: null,
      canRollback: false,
    };
  }

  function registerRoutes(register) {
    const getCachedRead = (cacheKey, computeFn) => {
      if (readOnly) {
        syncExternalDiskRevs();
      }
      const now = Date.now();
      const hit = readCache.get(cacheKey);
      if (hit && hit.mutationRev === mutationRev && now - hit.at < READ_CACHE_TTL_MS) {
        return hit.value;
      }
      const value = computeFn();
      if (readCache.size >= READ_CACHE_MAX_ENTRIES) {
        const oldestKey = readCache.keys().next().value;
        if (oldestKey !== undefined) readCache.delete(oldestKey);
      }
      readCache.set(cacheKey, { at: Date.now(), mutationRev, value });
      return value;
    };

    const guardWrite = (handler, { domain = 'data', invalidateCache = true } = {}) => (data, ctx) => {
      if (isReqReadOnly(ctx)) {
        return jsonError(403, 'Read-only mode: write operations are disabled');
      }
      const finishMutation = (result) => {
        if (result && typeof result === 'object' && Number(result.status) >= 400) {
          return;
        }
        if (invalidateCache) invalidateReadCache();
        if (domain) bumpStateRev(domain);
      };
      if (invalidateCache) invalidateReadCache();
      const res = handler(data, ctx);
      if (res && typeof res.then === 'function') {
        return res.then((val) => {
          finishMutation(val);
          return val;
        });
      }
      finishMutation(res);
      return res;
    };

    const registerRead = (path, handler) => register('GET', path, (data = {}) => {
      touchActivity();
      try {
        return handler(data);
      } catch (err) {
        if (err instanceof RangeError) return jsonError(400, err.message);
        throw err;
      }
    });

    register('GET', '/', () => {
      const fullPath = join(webDir, 'index.html');
      if (!existsSync(fullPath)) {
        return httpResponse('', {
          status: 404,
          contentType: 'text/html; charset=utf-8',
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      const html = injectAssetCacheBust(readFileSync(fullPath, 'utf-8'), computeWebAssetSignature(webDir));
      return httpResponse(html, {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'Cache-Control': 'no-store' },
      });
    });
    register('GET', '/styles.css', () => serveStaticFile('styles.css', 'text/css; charset=utf-8'));
    register('GET', '/app.js', () => {
      const filePath = join(webDir, 'app.js');
      if (!existsSync(filePath)) {
        return httpResponse('Not found: app.js', { status: 404, contentType: 'text/plain; charset=utf-8' });
      }
      const diskVer = getRunningVersion(pluginRoot);
      const assetSig = computeWebAssetSignature(webDir);
      const body = `window.__AGY_LENS_DISK_VERSION__=${JSON.stringify(diskVer)};window.__AGY_LENS_ASSET_SIG__=${JSON.stringify(assetSig)};window.__AGY_LENS_SERVER_PID__=${JSON.stringify(process.pid)};\n${readFileSync(filePath, 'utf-8')}`;
      return httpResponse(body, {
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        headers: { 'Cache-Control': 'no-store' },
      });
    });
    for (const modFile of WEB_MODULE_FILES) {
      register('GET', `/modules/${modFile}`, () =>
        serveStaticFile(join('modules', modFile), 'application/javascript; charset=utf-8')
      );
    }
    register('GET', '/logo.svg', () => {
      if (!existsSync(logoPath)) {
        return httpResponse('', { status: 404, contentType: 'image/svg+xml' });
      }
      return httpResponse(readFileSync(logoPath, 'utf-8'), {
        status: 200,
        contentType: 'image/svg+xml',
        headers: { 'Cache-Control': 'no-store' },
      });
    });

    register('GET', '/api/health', () => ({
      ok: true,
      version: runningVersion,
      diskVersion: getRunningVersion(pluginRoot),
      assetSig: computeWebAssetSignature(webDir),
      bootId: serverBootId,
      revs: getStateRevs(),
      mode: isStandalone ? 'standalone' : 'sidecar',
      readOnly: Boolean(readOnly),
      cacheSource: cacheDbIsEphemeralMemory ? 'memory' : 'disk',
      pid: process.pid,
    }));

    register('GET', '/api/config', (_data, ctx) => {
      touchActivity();
      const config = loadConfig();
      maybeBackgroundSideEffects(config, ctx);
      return buildConfigPayload(config);
    });

    register(
      'POST',
      '/api/config',
      guardWrite((data, ctx) => {
        touchActivity();
        const next = saveConfig(data, { stampPrefs: true });
        if (!readOnly) {
          configureAuthWatcherForConfig(next);
        }
        maybeBackgroundSideEffects(next, ctx);
        return buildConfigPayload(next);
      }, { domain: null, invalidateCache: true })
    );

    register('GET', '/api/session', (data, ctx) => {
      touchActivity();
      const config = loadConfig();
      maybeBackgroundSideEffects(config, ctx);
      const pricingState = loadPricingState(resolvedDataDir);
      const rawConvId = typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
      if (rawConvId && !isValidConversationId(rawConvId)) {
        return jsonError(400, 'Invalid conversationId format');
      }
      const fallbackConvId = String(getDefaultConversationId() || '').trim();
      const convId = rawConvId || (isValidConversationId(fallbackConvId) ? fallbackConvId : '');
      const modules = parseModulesSet(data?.modules);
      const sources = enabledSourcesList(config, data?.sources);
      const dataRev = stateRevs.data;
      const snap = getSessionSnapshot(cacheDb, pricingState, {
        conversationId: convId,
        modules,
        sources,
        gapBreakpointsSec: config.obsGapBreakpointsSec,
      });
      return snap && typeof snap === 'object' ? { ...snap, dataRev } : snap;
    });

    register('GET', '/api/accounts', () => {
      touchActivity();
      const noticeSwitchId = loadDetectorState(resolvedDataDir).lastAutoSwitchNotice?.switchId;
      return {
        ...listAccountsState(cacheDb, Date.now(), { noticeSwitchId }),
        settings: loadAccountsSettings(resolvedDataDir),
      };
    });

    registerRead('/api/accounts/switches', (data) => listAccountSwitchesPage(cacheDb, historyPageOptions(data)));

    register('GET', '/api/accounts/settings', () => {
      touchActivity();
      return loadAccountsSettings(resolvedDataDir);
    });

    register(
      'POST',
      '/api/accounts/settings',
      guardWrite((data) => {
        touchActivity();
        try {
          return withPrefsLock(resolvedDataDir, () => {
            const cur = loadAccountsSettings(resolvedDataDir);
            const next = sanitizeAccountsSettings(cur, data || {});
            const prefUpdates = !readOnly ? extractAccountsPrefUpdates(data || {}, next) : null;
            const syncGroupId =
              prefUpdates && Object.keys(prefUpdates).length > 0 ? loadSyncConfig(resolvedDataDir).syncGroupId || '' : '';
            return commitLocalPrefMutation(resolvedDataDir, syncEngine.identity.machineId, {
              syncGroupId,
              fieldUpdates: prefUpdates,
              applyTarget: () => saveAccountsSettings(resolvedDataDir, data || {}),
            });
          });
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/accounts',
      guardWrite((data) => {
        try {
          return createAccount(cacheDb, data || {});
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/accounts/update',
      guardWrite((data) => {
        try {
          return updateAccount(cacheDb, data || {});
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/accounts/merge',
      guardWrite((data) => {
        try {
          const result = mergeAccount(cacheDb, data || {});
          const { fromId: mergedFrom, toId: mergedTo } = result.merged || {};
          let nextConfig = null;
          if (mergedFrom && mergedTo) {
            autoQuotaMgr.migrateAccountId(mergedFrom, mergedTo);
            const curCfg = loadConfig();
            if (curCfg.autoQuota?.accountId === mergedFrom) {
              const isFixed = curCfg.autoQuota?.accountMode === 'fixed';
              const stillMulti = Boolean(result.state?.multiAccountActive);
              const saved = saveConfig({
                autoQuota:
                  isFixed && stillMulti
                    ? { accountMode: 'fixed', accountId: mergedTo }
                    : { accountMode: 'timeline', accountId: '' },
              });
              nextConfig = buildConfigPayload(saved);
            }
          }
          return nextConfig ? { ...result, config: nextConfig } : result;
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register('POST', '/api/accounts/switch/preview', (data) => {
      touchActivity();
      try {
        return previewSwitchImpact(cacheDb, data || {});
      } catch (err) {
        return jsonError(400, err.message);
      }
    });

    register(
      'POST',
      '/api/accounts/switch',
      guardWrite((data) => {
        try {
          return addAccountSwitch(cacheDb, data || {});
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    const handleUpdateSwitch = guardWrite((data) => {
      try {
        const swId = data?.id ?? data?.switchId;
        const res = updateAccountSwitch(cacheDb, {
          ...(data && typeof data === 'object' ? data : {}),
          id: swId,
        });
        clearAutoSwitchNotice(resolvedDataDir, { switchId: swId });
        return res;
      } catch (err) {
        return jsonError(400, err.message);
      }
    }, { domain: 'accounts' });
    register('POST', '/api/accounts/switch/update', handleUpdateSwitch);
    register('POST', '/api/accounts/switches/:id/update', handleUpdateSwitch);

    register(
      'POST',
      '/api/accounts/switch/delete',
      guardWrite((data) => {
        try {
          const res = deleteAccountSwitch(cacheDb, data?.id);
          clearAutoSwitchNotice(resolvedDataDir, { switchId: data?.id });
          return res;
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    const handleUndoSwitch = guardWrite((data) => {
      try {
        const swId = data?.id ?? data?.switchId;
        const res = undoAccountSwitch(cacheDb, swId);
        clearAutoSwitchNotice(resolvedDataDir, { switchId: swId });
        return res;
      } catch (err) {
        return jsonError(400, err.message);
      }
    }, { domain: 'accounts' });
    register('POST', '/api/accounts/switch/undo', handleUndoSwitch);
    register('POST', '/api/accounts/switches/:id/undo', handleUndoSwitch);

    const handleSyncSwitchDesktop = guardWrite((data) => {
      try {
        const swId = data?.id ?? data?.switchId;
        const res = syncSwitchToDesktop(cacheDb, swId);
        clearAutoSwitchNotice(resolvedDataDir, { switchId: swId });
        return res;
      } catch (err) {
        return jsonError(400, err.message);
      }
    }, { domain: 'accounts' });
    register('POST', '/api/accounts/switch/sync-desktop', handleSyncSwitchDesktop);
    register('POST', '/api/accounts/switches/:id/sync-desktop', handleSyncSwitchDesktop);

    register(
      'POST',
      '/api/accounts/switch-notice/dismiss',
      guardWrite((data) => {
        touchActivity();
        return clearAutoSwitchNotice(resolvedDataDir, {
          switchId: data?.switchId ?? data?.id ?? null,
        });
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/accounts/conversation-override',
      guardWrite((data) => {
        try {
          const res = setConversationAccountOverride(cacheDb, data || {});
          return { ...res, state: listAccountsState(cacheDb) };
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register('GET', '/api/accounts/switch-proposals', (_data, ctx) => {
      touchActivity();
      const detState = loadDetectorState(resolvedDataDir);
      const accSettings = loadAccountsSettings(resolvedDataDir);
      let notice = detState.lastAutoSwitchNotice ? { ...detState.lastAutoSwitchNotice } : null;
      if (notice && accSettings.desktopSyncMode === 'off') {
        // Hide stale desktop sync CTA when user switched desktopSyncMode to 'off', while preserving
        // valid CLI-only prompts generated under both 'prompt' and 'auto' (separated desktop timeline).
        notice.offerDesktopSync = false;
      }
      return {
        proposal: getPendingProposal(resolvedDataDir, Date.now(), { readOnly: isReqReadOnly(ctx) }),
        notice,
        latestIdentity: getLatestIdentitySnapshot(resolvedDataDir),
        detectorState: detState.state,
      };
    });

    register(
      'POST',
      '/api/accounts/switch-proposals/confirm',
      guardWrite((data) => {
        touchActivity();
        try {
          const res = resolvePendingProposal(cacheDb, resolvedDataDir, {
            ...(data && typeof data === 'object' ? data : {}),
            decision: 'confirm',
          });
          if (res?.ok && res.decision === 'confirmed' && res.accountId) {
            autoQuotaMgr.clearPauseCooldown({
              accountIds: [res.accountId],
              reason: 'pending_switch',
              clearAllMatchingReason: true,
            });
            const propSnap = res.proposalSnapshot;
            const obsBuckets = Array.isArray(propSnap?.observedBuckets) ? propSnap.observedBuckets : [];
            const sampleAt = Number(propSnap?.observedAt || propSnap?.updatedAt || propSnap?.createdAt || 0);
            const effMs = Number(res.effectiveFromMs || 0);
            const confirmNowMs = Date.now();
            if (obsBuckets.length > 0 && sampleAt > 0) {
              const propEmailNorm = normalizeExternalEmail(propSnap?.email);
              const targetAccAfter = (res.state?.accounts || []).find((a) => a.id === res.accountId) || null;
              const targetEmailAfter = normalizeExternalEmail(targetAccAfter?.externalEmail);
              const identityMatches =
                res.proposalIdentityMatchesTarget !== false &&
                (!propEmailNorm || (Boolean(targetEmailAfter) && targetEmailAfter === propEmailNorm));

              if (!identityMatches) {
                res.quotaSync = { ok: false, skipped: true, reason: 'email_mismatch', inserted: [] };
              } else if (effMs > confirmNowMs || (effMs > 0 && sampleAt < effMs)) {
                res.quotaSync = { ok: false, skipped: true, reason: 'sample_before_effective', inserted: [] };
              } else {
                const cliActiveAtSample = resolveActiveAccountAt(cacheDb, { source: 'cli', atMs: sampleAt });
                if (cliActiveAtSample?.accountId !== res.accountId) {
                  res.quotaSync = { ok: false, skipped: true, reason: 'account_not_active_at_sample', inserted: [] };
                } else {
                  const config = loadConfig();
                  const pricingState = loadPricingState(resolvedDataDir);
                  const quotaSync = autoQuotaMgr.commitProposalBuckets(cacheDb, pricingState, config.autoQuota, {
                    accountId: res.accountId,
                    buckets: obsBuckets,
                    observedAtMs: sampleAt,
                    email: propSnap?.email || '',
                    anchorSource: propSnap?.anchorSource || 'auto_agy_cli',
                  });
                  res.quotaSync = quotaSync;
                  if (quotaSync?.inserted?.length > 0) {
                    const confirmedSwitchId = Number(res.switchEntry?.id || res.switchId || 0);
                    if (Number.isInteger(confirmedSwitchId) && confirmedSwitchId > 0) {
                      const createdIds = quotaSync.inserted
                        .map((a) => Number(a?.id))
                        .filter((n) => Number.isInteger(n) && n > 0);
                      if (createdIds.length > 0) {
                        recordSwitchUndoAnchors(cacheDb, confirmedSwitchId, createdIds);
                      }
                    }
                    bumpStateRev('data');
                  }
                }
              }
            }
          }
          if (res && typeof res === 'object') {
            if ('proposalSnapshot' in res) delete res.proposalSnapshot;
            if ('proposalIdentityMatchesTarget' in res) delete res.proposalIdentityMatchesTarget;
          }
          if (res?.state && typeof res.state === 'object' && !res.state.settings) {
            res.state.settings = loadAccountsSettings(resolvedDataDir);
          }
          return res;
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/accounts/switch-proposals/dismiss',
      guardWrite((data) => {
        touchActivity();
        try {
          const res = resolvePendingProposal(cacheDb, resolvedDataDir, {
            ...(data && typeof data === 'object' ? data : {}),
            decision: 'dismiss',
          });
          if (res?.ok && res.decision === 'dismissed') {
            autoQuotaMgr.clearPauseCooldown({
              reason: 'pending_switch',
              clearAllMatchingReason: true,
            });
          }
          if (res?.state && typeof res.state === 'object' && !res.state.settings) {
            res.state.settings = loadAccountsSettings(resolvedDataDir);
          }
          return res;
        } catch (err) {
          return jsonError(400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/accounts/probe-identity',
      async (data, ctx) => {
        if (isReqReadOnly(ctx)) {
          return jsonError(403, 'Read-only mode: identity probe is disabled');
        }
        touchActivity();
        const config = loadConfig();
        const force = data?.force !== false;
        return autoQuotaMgr.probeAccountIdentityOnly(cacheDb, config.autoQuota, { force });
      }
    );

    register(
      'POST',
      '/api/accounts/detect',
      guardWrite(async (data) => {
        touchActivity();
        const config = loadConfig();
        const sources = enabledSourcesList(config, null);
        runIncrementalIndex(cacheDb, { sources });
        const pricingState = loadPricingState(resolvedDataDir);
        const forceProbe = data?.force !== false;
        const res = await autoQuotaMgr.detectAccountSwitch(cacheDb, pricingState, config.autoQuota, { forceProbe });
        if (res?.state && typeof res.state === 'object' && !res.state.settings) {
          res.state.settings = loadAccountsSettings(resolvedDataDir);
        }
        return res;
      }, { domain: 'accounts' })
    );

    register('GET', '/api/sessions/recent', (data) => {
      touchActivity();
      const config = loadConfig();
      const sources = enabledSourcesList(config, data?.sources);
      const limit = data?.limit != null ? Number(data.limit) : 15;
      const accountId = normalizeAccountIdFilter(data?.account);
      return {
        sessions: listRecentConversations(cacheDb, { limit, sources, accountId }),
      };
    });

    function renderReport(data) {
      const config = loadConfig();
      return renderUsageReport(cacheDb, loadPricingState(resolvedDataDir), {
        ...data,
        range: data.range ?? config.defaultRange,
        sources: data.sources ?? enabledSourcesList(config),
      });
    }

    register('POST', '/api/report/export', guardWrite((data) => {
      try {
        touchActivity();
        const { format, body } = renderReport(data);
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
        const saved = saveExport(resolvedDataDir, `agy-lens-report-${stamp}.${format}`, body);
        return { ...saved, format, bytes: Buffer.byteLength(body) };
      } catch (err) {
        return exportError(err);
      }
    }, { domain: null, invalidateCache: false }));

    registerRead('/api/report', (data) => {
      const { format, contentType, body } = renderReport(data);
      const headers = { 'Cache-Control': 'no-store' };
      if (data.download === '1') {
        headers['Content-Disposition'] = `attachment; filename="agy-lens-report.${format}"`;
      }
      return httpResponse(body, { contentType, headers });
    });

    register('GET', '/api/doctor', (data = {}) => {
      // touchActivity can hot-attach the disk DB and create WAL sidecars before diagnosis.
      if (typeof onActivity === 'function') onActivity();
      return runDoctorReport({
        cacheDb: cacheDbIsEphemeralMemory ? null : cacheDb,
        dataDir: resolvedDataDir,
        pricingState: loadPricingState(resolvedDataDir),
        deepCheck: data.deep === '1',
      });
    });

    register('GET', '/api/analytics', (data, ctx) => {
      touchActivity();
      const config = loadConfig();
      const range = data?.range || config.defaultRange || '7d';
      const fromParam = data?.from || null;
      const toParam = data?.to || null;
      if (
        range === 'custom' &&
        (!isValidCustomRangeBound(fromParam) || !isValidCustomRangeBound(toParam))
      ) {
        return jsonError(400, 'Invalid custom time range parameter');
      }
      if (!isReqReadOnly(ctx)) {
        maybeAutoSync(resolvedDataDir, config.pricingAutoSync, () => collectObservedModelIds(cacheDb));
      }
      const pricingState = loadPricingState(resolvedDataDir);
      const sources = enabledSourcesList(config, data?.sources);
      const modules = parseModulesSet(data?.modules);
      const accountId = normalizeAccountIdFilter(data?.account);
      const workspace = typeof data?.workspace === 'string' ? data.workspace : '';
      const deviceScope = normalizeAnalyticsDeviceScope(data?.deviceScope);
      runIncrementalIndex(cacheDb, { sources });
      const idxRev = getDbIndexRevision(cacheDb);
      const modulesKey = modules ? `set:${[...modules].sort().join(',')}` : 'all';
      const cacheKey = `analytics|${idxRev}|${range}|${fromParam || ''}|${toParam || ''}|${sources.join(',')}|${modulesKey}|${accountId}|${workspace}|${deviceScope}|${JSON.stringify(config.obsGapBreakpointsSec || [])}|${pricingState?.remote?.fetchedAt || 0}|${JSON.stringify(pricingState?.overrides || {})}`;
      const res = getCachedRead(cacheKey, () =>
        getAnalytics(cacheDb, pricingState, {
          range,
          from: fromParam,
          to: toParam,
          sources,
          modules,
          workspace,
          gapBreakpointsSec: config.obsGapBreakpointsSec,
          accountId,
          deviceScope,
          localMachineId: syncEngine.identity.machineId,
          localDatasetId: syncEngine.identity.datasetId,
        })
      );
      return res && typeof res === 'object' ? { ...res, dataRev: stateRevs.data } : res;
    });

    register('GET', '/api/day', (data) => {
      touchActivity();
      const config = loadConfig();
      const pricingState = loadPricingState(resolvedDataDir);
      const sources = enabledSourcesList(config, data?.sources);
      const accountId = normalizeAccountIdFilter(data?.account);
      return getDayDetail(cacheDb, pricingState, {
        date: data?.date || '',
        sources,
        accountId,
      });
    });

    register('GET', '/api/requests', (data) => {
      touchActivity();
      const config = loadConfig();
      const range = data?.range || config.defaultRange || '7d';
      const fromParam = data?.from || null;
      const toParam = data?.to || null;
      if (
        range === 'custom' &&
        (!isValidCustomRangeBound(fromParam) || !isValidCustomRangeBound(toParam))
      ) {
        return jsonError(400, 'Invalid custom time range parameter');
      }
      const sources = enabledSourcesList(config, data?.sources);
      runIncrementalIndex(cacheDb, { sources });
      const pricingState = loadPricingState(resolvedDataDir);
      const rangeObj = resolveTimeRange(range, fromParam, toParam);
      const accountId = normalizeAccountIdFilter(data?.account);
      return {
        range: rangeObj,
        accountId,
        ...getRequests(cacheDb, pricingState, {
          fromMs: rangeObj.fromMs,
          toMs: rangeObj.toMs,
          sources,
          accountId,
          workspace: typeof data?.workspace === 'string' ? data.workspace : '',
          deviceScope: normalizeAnalyticsDeviceScope(data?.deviceScope),
          model: typeof data?.model === 'string' ? data.model : 'all',
          sourceFilter: typeof data?.sourceFilter === 'string' ? data.sourceFilter : 'all',
          flag: typeof data?.flag === 'string' ? data.flag : 'all',
          sort: typeof data?.sort === 'string' ? data.sort : 'time',
          dir: data?.dir === 'asc' ? 'asc' : 'desc',
          page: data?.page != null ? Number(data.page) : 1,
          pageSize: data?.pageSize != null ? Number(data.pageSize) : 20,
        }),
      };
    });

    register('GET', '/api/pricing', () => {
      const config = loadConfig();
      return buildPricingPayload(config);
    });

    register(
      'POST',
      '/api/pricing/overrides',
      guardWrite((data) => {
        const canonicalId = typeof data?.canonicalId === 'string' ? data.canonicalId.trim() : '';
        if (!canonicalId) {
          return jsonError(400, 'canonicalId is required');
        }
        const ov = data.override;
        if (ov !== null && ov !== undefined && (typeof ov !== 'object' || Array.isArray(ov))) {
          return jsonError(400, 'override must be an object or null');
        }
        const expectedVersion =
          typeof data?.expectedVersion === 'string' ? data.expectedVersion.trim() : null;
        return withPrefsLock(resolvedDataDir, () => {
          const syncCfg = loadSyncConfig(resolvedDataDir);
          const syncGroupId = syncCfg.syncGroupId || '';
          if (expectedVersion !== null) {
            const curState = loadPricingState(resolvedDataDir);
            const curVer = computePricingOverrideCasToken(curState?.overrides?.[canonicalId] ?? null);
            if (curVer !== expectedVersion) {
              const config = loadConfig();
              return httpResponse(
                JSON.stringify({
                  error: 'Pricing override changed in another session or sync; please review latest values and save again',
                  code: 'PRICING_VERSION_CONFLICT',
                  pricing: buildPricingPayload(config),
                }),
                {
                  status: 409,
                  contentType: 'application/json; charset=utf-8',
                  headers: { 'Cache-Control': 'no-store' },
                }
              );
            }
          }
          const sanitizedOverride = ov === null || ov === undefined ? null : sanitizeRateFields(ov, canonicalId);
          commitLocalPrefMutation(resolvedDataDir, syncEngine.identity.machineId, {
            syncGroupId,
            pricingUpdate: !readOnly ? { canonicalId, value: sanitizedOverride } : null,
            applyTarget: () => saveOverride(resolvedDataDir, canonicalId, ov ?? null),
          });
          const config = loadConfig();
          return buildPricingPayload(config);
        });
      })
    );

    register(
      'POST',
      '/api/pricing/sync',
      guardWrite(async () => {
        const config = loadConfig();
        const res = await syncRemotePricing(resolvedDataDir, {
          observedModelIds: collectObservedModelIds(cacheDb),
        });
        return {
          ...res,
          pricing: buildPricingPayload(config),
        };
      })
    );

    function quotaFilters(data) {
      return {
        accountId: normalizeAccountIdFilter(data.accountId ?? data.account),
        pool: data.pool || null,
        windowType: data.window || data.windowType || null,
        deviceScope: data.deviceScope === 'local_only' || data.deviceScope === 'all_devices' ? data.deviceScope : null,
        localMachineId: syncEngine.identity.machineId,
      };
    }

    function quotaOptions(data, config) {
      return {
        ...quotaFilters(data),
        anchorModel: typeof data.anchorModel === 'string' && data.anchorModel.trim() || null,
        quotaAnchorsByPool: config.quotaAnchorsByPool || {},
        quota5hRatioByPool: config.quota5hRatioByPool || {},
        quotaCalibMode: data.quotaCalibMode || config.quotaCalibMode || 'auto',
        quotaManualFactors: config.quotaManualFactors || { M: false, C: false, O: false },
        forceSubset: data.forceSubset || null,
        forceLevel: data.forceLevel || null,
        dataDir: resolvedDataDir,
        localDatasetId: syncEngine.identity.datasetId,
      };
    }

    registerRead('/api/quota/history', (data) => {
      const page = historyPageOptions(data);
      if (data.kind === 'resets') return listGlobalResetsPage(cacheDb, page);
      if (data.kind && data.kind !== 'anchors') return jsonError(400, 'Invalid quota history kind');
      return listQuotaAnchorsPage(cacheDb, { ...quotaFilters(data), ...page });
    });

    registerRead('/api/quota/calibration', (data) => {
      const detail = getQuotaCalibrationDetail(cacheDb, loadPricingState(resolvedDataDir), quotaOptions(data, loadConfig()));
      // The HTTP adapters otherwise coerce null (no calibration yet) to {}.
      return detail ?? httpResponse('null', { contentType: 'application/json; charset=utf-8' });
    });

    register('GET', '/api/quota/anchors', (data = {}, ctx) => {
      touchActivity();
      const config = loadConfig();
      const sources = enabledSourcesList(config, null);
      runIncrementalIndex(cacheDb, { sources });
      const pricingState = loadPricingState(resolvedDataDir);
      if (!isReqReadOnly(ctx)) {
        autoQuotaMgr.maybeTriggerBackgroundSync(cacheDb, pricingState, config.autoQuota);
      }
      const opts = { ...quotaOptions(data, config), compact: data.compact === '1' };
      const idxRev = getDbIndexRevision(cacheDb);
      const cacheKey = `quota|${idxRev}|${JSON.stringify(opts)}|${pricingState?.remote?.fetchedAt || 0}|${JSON.stringify(pricingState?.overrides || {})}`;
      const res = getCachedRead(cacheKey, () => getQuotaStatus(cacheDb, pricingState, opts));
      return res && typeof res === 'object' ? { ...res, dataRev: stateRevs.data } : res;
    });

    register('GET', '/api/auto-quota/status', async (data, ctx) => {
      touchActivity();
      const config = loadConfig();
      const sources = enabledSourcesList(config, null);
      runIncrementalIndex(cacheDb, { sources });
      const pricingState = loadPricingState(resolvedDataDir);
      const reqRo = isReqReadOnly(ctx);
      const forceProbe = !reqRo && (data?.forceProbe === '1' || data?.forceProbe === 'true');
      const statusPayload = await autoQuotaMgr.getStatus(cacheDb, pricingState, config.autoQuota, {
        forceProbe,
        readOnly: reqRo,
      });
      return {
        ...statusPayload,
        watcher: authWatcher.getStatus(),
      };
    });

    register(
      'POST',
      '/api/auto-quota/ingest-external',
      guardWrite(() => {
        touchActivity();
        const config = loadConfig();
        const pricingState = loadPricingState(resolvedDataDir);
        const res = autoQuotaMgr.ingestExternalQuotaSnapshot(cacheDb, pricingState, config.autoQuota);
        if (res?.inserted?.length > 0) bumpStateRev('data');
        return res;
      }, { domain: 'accounts' })
    );

    register('GET', '/api/cli-login/status', (_data, ctx) => {
      touchActivity();
      return cliLoginWizard.getStatus({ readOnly: isReqReadOnly(ctx) });
    });

    register(
      'POST',
      '/api/cli-login/start',
      guardWrite(async (data) => {
        touchActivity();
        const config = loadConfig();
        const mode = data?.mode === 'switch' ? 'switch' : data?.mode === 'login' ? 'login' : 'auto';
        return cliLoginWizard.start({ mode, cliPath: config.autoQuota?.cliPath || '' });
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/cli-login/confirm-switch',
      guardWrite((data) => {
        touchActivity();
        return cliLoginWizard.confirmSwitch({
          sessionId: typeof data?.sessionId === 'string' ? data.sessionId : '',
        });
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/cli-login/submit-code',
      guardWrite((data) => {
        touchActivity();
        return cliLoginWizard.submitCode({
          sessionId: typeof data?.sessionId === 'string' ? data.sessionId : '',
          code: typeof data?.code === 'string' ? data.code : '',
        });
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/cli-login/cancel',
      guardWrite((data) => {
        touchActivity();
        return cliLoginWizard.cancel({
          sessionId: typeof data?.sessionId === 'string' ? data.sessionId : '',
        });
      }, { domain: 'accounts' })
    );

    register('GET', '/api/account-switcher/status', async (_data, ctx) => {
      touchActivity();
      const ro = isReqReadOnly(ctx);
      if (!ro && switcherBridge.shouldSuppressExternal()) {
        await switcherBridge.reconcilePending({ waitForLockMs: 300 });
      }
      return switcherBridge.getStatus({ readOnly: ro });
    });

    register(
      'POST',
      '/api/account-switcher/install',
      guardWrite(async (data) => {
        touchActivity();
        const res = await switcherBridge.installLocal({ confirmed: data?.confirmed === true });
        if (res?.ok) {
          configureAuthWatcherForConfig(loadConfig());
          await maybeAutoCaptureSwitcher();
        }
        const status = await switcherBridge.getStatus({ readOnly: false });
        return { ...res, status };
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/account-switcher/uninstall',
      guardWrite(async () => {
        touchActivity();
        const res = await switcherBridge.uninstallLocal();
        configureAuthWatcherForConfig(loadConfig());
        const status = await switcherBridge.getStatus({ readOnly: false });
        return { ...res, status };
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/account-switcher/capture',
      guardWrite(async (data) => {
        touchActivity();
        const reqScope = typeof data?.scope === 'string' ? data.scope : '';
        const reqLabel = typeof data?.label === 'string' ? data.label : '';
        const res = await switcherBridge.capture({ scope: reqScope, label: reqLabel });
        if (!reqScope && watcherPlatform === 'linux') {
          try {
            const hubRes = await switcherBridge.capture({ scope: 'hub' });
            if (hubRes?.ok && hubRes.slot && !hubRes.slot.label && hubRes.slot.email) {
              const hubLbl = resolveSwitcherLabelForEmail(hubRes.slot.email);
              if (hubLbl) await switcherBridge.capture({ scope: 'hub', label: hubLbl });
            }
          } catch {
            // hub token optional on CLI-only Linux hosts
          }
        }
        const status = await switcherBridge.getStatus({ readOnly: false });
        return { ...res, status };
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/account-switcher/switch',
      guardWrite(async (data) => {
        touchActivity();
        const res = await switcherBridge.switchSlot({
          slotId: typeof data?.slotId === 'string' ? data.slotId : '',
          scope: typeof data?.scope === 'string' ? data.scope : '',
          noRestart: Boolean(data?.noRestart),
          hot: Boolean(data?.hot),
        });
        if (res?.ok && res.mode === 'sync') {
          bumpStateRev('accounts');
        }
        const status = await switcherBridge.getStatus({ readOnly: false });
        return { ...res, status };
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/account-switcher/remove',
      guardWrite(async (data) => {
        touchActivity();
        const res = await switcherBridge.removeSlot({
          slotId: typeof data?.slotId === 'string' ? data.slotId : '',
        });
        const status = await switcherBridge.getStatus({ readOnly: false });
        return { ...res, status };
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/account-switcher/recover',
      guardWrite(async () => {
        touchActivity();
        const res = await switcherBridge.triggerRecover();
        bumpStateRev('accounts');
        const status = await switcherBridge.getStatus({ readOnly: false });
        return { ...res, status };
      }, { domain: 'accounts' })
    );

    register('GET', '/api/quota/auto/providers', () => {
      touchActivity();
      const plat = autoQuotaOptions?.platform || process.platform;
      return {
        providers: listAutoQuotaProviders({ platform: plat }),
        bridgeSnippet: getStatuslineBridgeSnippet(resolvedDataDir, { platform: plat }),
      };
    });

    register(
      'POST',
      '/api/auto-quota/probe',
      guardWrite(async () => {
        touchActivity();
        const config = loadConfig();
        const sources = enabledSourcesList(config, null);
        runIncrementalIndex(cacheDb, { sources });
        const pricingState = loadPricingState(resolvedDataDir);
        return autoQuotaMgr.getStatus(cacheDb, pricingState, config.autoQuota, { forceProbe: true });
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/auto-quota/install-cli',
      guardWrite(async () => {
        touchActivity();
        const config = loadConfig();
        const sources = enabledSourcesList(config, null);
        runIncrementalIndex(cacheDb, { sources });
        const pricingState = loadPricingState(resolvedDataDir);
        const installResult = await autoQuotaMgr.installCli(config.autoQuota);
        const autoQuota = await autoQuotaMgr.getStatus(cacheDb, pricingState, config.autoQuota, {
          forceProbe: Boolean(installResult?.ok),
        });
        return { installResult, autoQuota };
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/auto-quota/update-cli',
      guardWrite(async () => {
        touchActivity();
        const config = loadConfig();
        const sources = enabledSourcesList(config, null);
        runIncrementalIndex(cacheDb, { sources });
        const pricingState = loadPricingState(resolvedDataDir);
        const updateResult = await autoQuotaMgr.updateCli(config.autoQuota);
        const autoQuota = await autoQuotaMgr.getStatus(cacheDb, pricingState, config.autoQuota, {
          forceProbe: Boolean(updateResult?.ok),
        });
        return { updateResult, autoQuota };
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/auto-quota/sync',
      guardWrite(async (data) => {
        touchActivity();
        const config = loadConfig();
        const sources = enabledSourcesList(config, null);
        runIncrementalIndex(cacheDb, { sources });
        const pricingState = loadPricingState(resolvedDataDir);
        const rawAcc = typeof data?.accountId === 'string' ? data.accountId.trim() : '';
        const forceAcc = rawAcc && rawAcc !== 'all' ? rawAcc : '';
        const syncResult = await autoQuotaMgr.syncNow(cacheDb, pricingState, config.autoQuota, {
          trigger: 'manual',
          accountId: forceAcc,
        });
        const autoQuota = await autoQuotaMgr.getStatus(cacheDb, pricingState, config.autoQuota);
        const viewAcc = normalizeAccountIdFilter(data?.viewAccountId ?? forceAcc);
        const quota = getQuotaStatus(cacheDb, pricingState, {
          pool: null,
          windowType: null,
          quotaAnchorsByPool: config.quotaAnchorsByPool || {},
          quota5hRatioByPool: config.quota5hRatioByPool || {},
          quotaCalibMode: config.quotaCalibMode || 'auto',
          quotaManualFactors: config.quotaManualFactors || { M: false, C: false, O: false },
          accountId: viewAcc,
          dataDir: resolvedDataDir,
        });
        return { syncResult, autoQuota, quota };
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/quota/anchors',
      guardWrite((data) => {
        try {
          const capturedAt =
            data?.capturedAt != null && data.capturedAt !== '' ? Number(data.capturedAt) : Date.now();
          addQuotaAnchor(cacheDb, data);
          const config = loadConfig();
          const pricingState = loadPricingState(resolvedDataDir);
          const viewAcc = normalizeAccountIdFilter(data?.viewAccountId ?? data?.accountId);
          const nearCli = resolveActiveAccountAt(cacheDb, { source: 'cli', atMs: capturedAt }).nearSwitch;
          const nearDesk = resolveActiveAccountAt(cacheDb, { source: 'desktop', atMs: capturedAt }).nearSwitch;
          let nearSwitch = nearCli || nearDesk || null;
          if (nearCli && nearDesk) {
            nearSwitch = Math.abs(nearDesk.deltaMs) < Math.abs(nearCli.deltaMs) ? nearDesk : nearCli;
          }
          return {
            ...getQuotaStatus(cacheDb, pricingState, {
              pool: null,
              windowType: null,
              quotaAnchorsByPool: config.quotaAnchorsByPool || {},
              quota5hRatioByPool: config.quota5hRatioByPool || {},
              quotaCalibMode: config.quotaCalibMode || 'auto',
              quotaManualFactors: config.quotaManualFactors || { M: false, C: false, O: false },
              accountId: viewAcc,
              dataDir: resolvedDataDir,
            }),
            nearSwitch,
          };
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    register(
      'POST',
      '/api/quota/anchors/update',
      guardWrite((data) => {
        try {
          updateQuotaAnchor(cacheDb, data);
          const config = loadConfig();
          const pricingState = loadPricingState(resolvedDataDir);
          const viewAcc = normalizeAccountIdFilter(data?.viewAccountId);
          return getQuotaStatus(cacheDb, pricingState, {
            pool: null,
            windowType: null,
            quotaAnchorsByPool: config.quotaAnchorsByPool || {},
            quota5hRatioByPool: config.quota5hRatioByPool || {},
            quotaCalibMode: config.quotaCalibMode || 'auto',
            quotaManualFactors: config.quotaManualFactors || { M: false, C: false, O: false },
            accountId: viewAcc,
            dataDir: resolvedDataDir,
          });
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    register(
      'POST',
      '/api/quota/anchors/delete',
      guardWrite((data) => {
        try {
          deleteQuotaAnchor(cacheDb, data?.id);
          const config = loadConfig();
          const pricingState = loadPricingState(resolvedDataDir);
          const viewAcc = normalizeAccountIdFilter(data?.viewAccountId);
          return getQuotaStatus(cacheDb, pricingState, {
            pool: null,
            windowType: null,
            quotaAnchorsByPool: config.quotaAnchorsByPool || {},
            quota5hRatioByPool: config.quota5hRatioByPool || {},
            quotaCalibMode: config.quotaCalibMode || 'auto',
            quotaManualFactors: config.quotaManualFactors || { M: false, C: false, O: false },
            accountId: viewAcc,
            dataDir: resolvedDataDir,
          });
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    register('GET', '/api/quota/global-resets', () => {
      touchActivity();
      return { globalResets: listQuotaGlobalResets(cacheDb) };
    });

    const buildGlobalResetResponse = (extra, viewAccountId) => {
      const config = loadConfig();
      const pricingState = loadPricingState(resolvedDataDir);
      const viewAcc = normalizeAccountIdFilter(viewAccountId);
      const quotaOpts = {
        pool: null,
        windowType: null,
        quotaAnchorsByPool: config.quotaAnchorsByPool || {},
        quota5hRatioByPool: config.quota5hRatioByPool || {},
        quotaCalibMode: config.quotaCalibMode || 'auto',
        quotaManualFactors: config.quotaManualFactors || { M: false, C: false, O: false },
        dataDir: resolvedDataDir,
      };
      const quota = getQuotaStatus(cacheDb, pricingState, { ...quotaOpts, accountId: viewAcc });
      let quotaOverview = Array.isArray(quota.byAccount) ? quota.byAccount : null;
      if (!quotaOverview && quota.multiAccountActive) {
        const allQ = getQuotaStatus(cacheDb, pricingState, { ...quotaOpts, accountId: 'all' });
        if (Array.isArray(allQ.byAccount)) quotaOverview = allQ.byAccount;
      }
      return {
        ...extra,
        globalResets: quota.globalResets || listQuotaGlobalResets(cacheDb),
        quota,
        quotaOverview,
      };
    };

    register(
      'POST',
      '/api/quota/global-resets',
      guardWrite((data) => {
        try {
          const reset = addQuotaGlobalReset(cacheDb, data || {});
          return buildGlobalResetResponse({ ok: true, reset }, data?.viewAccountId);
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    register(
      'POST',
      '/api/quota/global-resets/delete',
      guardWrite((data) => {
        try {
          const deleted = deleteQuotaGlobalReset(cacheDb, data?.id);
          return buildGlobalResetResponse({ ok: true, deleted }, data?.viewAccountId);
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    register('GET', '/api/quota/priors', () => {
      touchActivity();
      return getEffectiveTierPriors(resolvedDataDir);
    });

    register(
      'POST',
      '/api/quota/priors/overrides',
      guardWrite((data) => {
        touchActivity();
        try {
          const payload =
            data && typeof data === 'object' && 'overrides' in data ? data.overrides : data;
          return saveTierPriorOverrides(resolvedDataDir, payload || {});
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    const handleResetPriorsOverrides = guardWrite(() => {
      touchActivity();
      try {
        return resetTierPriorOverrides(resolvedDataDir);
      } catch (err) {
        return jsonError(400, err.message);
      }
    });
    register('DELETE', '/api/quota/priors/overrides', handleResetPriorsOverrides);
    register('POST', '/api/quota/priors/reset', handleResetPriorsOverrides);

    register(
      'POST',
      '/api/quota/priors/sync',
      guardWrite(async () => {
        touchActivity();
        return syncTierPriorsFromGitHub(resolvedDataDir, { fetchFn: priorsSyncFetch });
      })
    );

    register('GET', '/api/quota/estimation-settings', () => {
      touchActivity();
      return loadQuotaEstimationSettings(resolvedDataDir);
    });

    register(
      'POST',
      '/api/quota/estimation-settings',
      guardWrite((data) => {
        touchActivity();
        try {
          return withPrefsLock(resolvedDataDir, () => {
            const cur = loadQuotaEstimationSettings(resolvedDataDir);
            const next = sanitizeQuotaEstimationSettings(cur, data || {});
            const prefUpdates = !readOnly ? extractQuotaEstPrefUpdates(data || {}, next) : null;
            const syncGroupId =
              prefUpdates && Object.keys(prefUpdates).length > 0 ? loadSyncConfig(resolvedDataDir).syncGroupId || '' : '';
            const saved = commitLocalPrefMutation(resolvedDataDir, syncEngine.identity.machineId, {
              syncGroupId,
              fieldUpdates: prefUpdates,
              applyTarget: () => saveQuotaEstimationSettings(resolvedDataDir, data || {}),
            });
            lastSeenQuotaEstSig = statFileSig(quotaEstSettingsFile);
            return saved;
          });
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    register(
      'POST',
      '/api/index/rebuild',
      guardWrite(() => {
        touchActivity();
        const config = loadConfig();
        const sources = enabledSourcesList(config, null);
        const stats = rebuildIndex(cacheDb, { sources, dataDir: resolvedDataDir });
        return {
          ok: true,
          ...stats,
          indexStatus: getIndexStatus(cacheDb),
        };
      })
    );

    register('GET', '/api/update/status', async () => {
      touchActivity();
      const config = loadConfig();
      const st = await getUpdateStatus(resolvedDataDir, pluginRoot, config);
      return adaptUpdateStatusForRuntime(st);
    });

    register(
      'POST',
      '/api/update/check',
      guardWrite(async () => {
        touchActivity();
        const config = loadConfig();
        // In standalone mode, check metadata only — never trigger auto-staging into shared Sidecar dataDir.
        const checkCfg = isStandalone ? { ...config, updateMode: 'notify' } : config;
        const st = await checkForUpdate(resolvedDataDir, pluginRoot, checkCfg, { force: true });
        return adaptUpdateStatusForRuntime(st);
      })
    );

    register(
      'POST',
      '/api/update/apply',
      guardWrite(async () => {
        if (isStandalone) {
          return jsonError(403, 'In-panel restart & apply is only supported in Antigravity Sidecar mode');
        }
        touchActivity();
        const config = loadConfig();
        try {
          const res = await prepareApplyNow(resolvedDataDir, pluginRoot, config);
          if (typeof onRestartRequested === 'function') onRestartRequested(1);
          return res;
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    register(
      'POST',
      '/api/update/rollback',
      guardWrite(() => {
        if (isStandalone) {
          return jsonError(403, 'In-panel rollback is only supported in Antigravity Sidecar mode');
        }
        touchActivity();
        try {
          const res = prepareRollback(resolvedDataDir, pluginRoot);
          if (typeof onRestartRequested === 'function') onRestartRequested(1);
          return res;
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    register(
      'POST',
      '/api/update/ack-updated',
      guardWrite(() => {
        touchActivity();
        ackJustUpdated(resolvedDataDir);
        return { ok: true };
      })
    );

    register('GET', '/api/ui-state', () => {
      touchActivity();
      return readEffectiveUiState();
    });

    const handlePatchUiState = guardWrite(async (data) => {
      touchActivity();
      // Atomically acquire the cross-process lock asynchronously (never blocking the event loop)
      // before mutating state or disk; on timeout return 503 with zero phantom pending write.
      const res = await persistUiStateAsyncWithLegacySeed(data || {}, { maxWaitMs: 600, retryMs: 15 });
      if (!res.ok || !res.state) {
        return jsonError(503, 'UI state is temporarily locked by another process; please retry');
      }
      const nextUi = res.state;
      // Mirror overlapping fields back to settings.json (without thrashing readCache)
      // so newly booted sessions and older clients never observe split-brain defaults.
      if (data && typeof data === 'object') {
        const curCfg = loadConfig();
        const cfgMirror = {};
        if (
          typeof data.selectedAccountFilter === 'string' &&
          nextUi.selectedAccountFilter !== curCfg.defaultAccountId
        ) {
          cfgMirror.defaultAccountId = nextUi.selectedAccountFilter;
        }
        if (
          typeof data.analyticsRange === 'string' &&
          VALID_DEFAULT_RANGES.has(nextUi.analyticsRange) &&
          nextUi.analyticsRange !== curCfg.defaultRange
        ) {
          cfgMirror.defaultRange = nextUi.analyticsRange;
        }
        if (data.collapsedSections && typeof data.collapsedSections === 'object') {
          const expPatch = {};
          for (const [k, collapsed] of Object.entries(data.collapsedSections)) {
            if (k in DEFAULT_CONFIG.modules && typeof collapsed === 'boolean') {
              const wantExp = !collapsed;
              if (Boolean(curCfg.expanded?.[k]) !== wantExp) {
                expPatch[k] = wantExp;
              }
            }
          }
          if (Object.keys(expPatch).length > 0) {
            cfgMirror.expanded = expPatch;
          }
        }
        if (Object.keys(cfgMirror).length > 0) {
          saveConfig(cfgMirror, { mirrorToUiState: false, invalidateCache: false });
        }
      }
      return nextUi;
    }, { domain: 'uiState', invalidateCache: false });
    register('PATCH', '/api/ui-state', handlePatchUiState);
    register('POST', '/api/ui-state', handlePatchUiState);

    register('GET', '/api/mini-summary', (data) => {
      touchActivity();
      const config = loadConfig();
      const pricingState = loadPricingState(resolvedDataDir);
      const sources = enabledSourcesList(config, data?.sources);
      const accountId = normalizeAccountIdFilter(data?.account);
      const rawCid = typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
      const fallbackCid = String(getDefaultConversationId() || '').trim();
      const conversationId = isValidConversationId(rawCid)
        ? rawCid
        : isValidConversationId(fallbackCid)
          ? fallbackCid
          : '';
      const dataRev = stateRevs.data;
      const summary = getMiniSummary(cacheDb, pricingState, { sources, accountId, conversationId });
      return summary && typeof summary === 'object' ? { ...summary, dataRev } : summary;
    });

    register('GET', '/api/companion-web', () => {
      touchActivity();
      return companionMgr.getStatus();
    });

    register(
      'POST',
      '/api/companion-web',
      guardWrite(async (data, ctx) => {
        touchActivity();
        try {
          return await companionMgr.applySettings(data || {}, ctx);
        } catch (err) {
          return jsonError(400, err.message);
        }
      })
    );

    // =========================================================================
    // Multi-Device Sync Routes (/api/sync/*)
    // =========================================================================
    register('GET', '/api/sync/status', () => {
      touchActivity();
      return syncEngine.getStatus();
    });

    register('GET', '/api/sync/devices', (data) => {
      touchActivity();
      const config = loadConfig();
      const range = data?.range || '7d';
      const rangeObj = resolveTimeRange(range, data?.from || null, data?.to || null, Date.now());
      const sources = enabledSourcesList(config, data?.sources);
      const accountId = normalizeAccountIdFilter(data?.account);
      runIncrementalIndex(cacheDb, { sources });
      return {
        range: rangeObj,
        accountId,
        ...syncEngine.getDevicesOverview({
          fromMs: rangeObj.fromMs,
          toMs: rangeObj.toMs,
          sources,
          accountId,
        }),
      };
    });

    register(
      'POST',
      '/api/sync/machine',
      guardWrite((data) => {
        try {
          if (data?.action === 'reset_id') {
            return { ok: true, identity: syncEngine.resetMachineId() };
          }
          return { ok: true, identity: syncEngine.renameMachine(data?.displayName) };
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config' })
    );

    register(
      'POST',
      '/api/sync/unlock',
      guardWrite(async (data) => {
        try {
          return await syncEngine.unlock(String(data?.passphrase || ''));
        } catch (err) {
          return jsonError(err?.status || 401, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/github/create-repo',
      guardWrite((data) => {
        try {
          return createGitHubPrivateRepo({
            owner: String(data?.owner || ''),
            repo: String(data?.repo || ''),
          });
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/test',
      guardWrite(async (data) => {
        try {
          const res = await syncEngine.testStoreConfig(data?.store, data?.storeAuth || null, {
            useSavedAuth: data?.useSavedAuth !== false,
            profileId: String(data?.profileId || ''),
          });
          return res;
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/config',
      guardWrite(async (data) => {
        try {
          return await syncEngine.configure(data || {});
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config' })
    );

    register(
      'POST',
      '/api/sync/profiles/save',
      guardWrite(async (data) => {
        try {
          return await syncEngine.saveProfile(data || {});
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/profiles/delete',
      guardWrite(async (data) => {
        try {
          return await syncEngine.deleteProfile(data?.id);
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/profiles/activate',
      guardWrite(async (data) => {
        try {
          return await syncEngine.activateProfile(data?.id, {
            passphrase: String(data?.passphrase || ''),
            rememberMasterKey: data?.rememberMasterKey,
            migrateFromCurrent: Boolean(data?.migrateFromCurrent),
          });
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/sync/rotate-key',
      guardWrite(async (data) => {
        try {
          return await syncEngine.rotateKey(String(data?.newPassphrase || ''));
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config' })
    );

    register(
      'POST',
      '/api/sync/recovery-key',
      guardWrite(() => {
        try {
          return syncEngine.exportRecoveryKey();
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/reset-group',
      guardWrite(async (data) => {
        try {
          return await syncEngine.resetRemoteGroup({
            ...(data && typeof data === 'object' ? data : {}),
            confirm: data?.confirm === true,
          });
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/sync/migration/follow',
      guardWrite(async (data) => {
        try {
          return await syncEngine.followMigration(data || {});
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/sync/migration/dismiss',
      guardWrite(() => {
        try {
          return syncEngine.dismissMigrationNotice();
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/now',
      guardWrite(async (data) => {
        try {
          const mode = String(data?.mode || 'both');
          const opts = {
            passphrase: String(data?.passphrase || ''),
            dryRun: Boolean(data?.dryRun),
          };
          if (mode === 'push') return await syncEngine.push(opts);
          if (mode === 'pull') return await syncEngine.pull(opts);
          return await syncEngine.syncNow(opts);
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/sync/peer',
      guardWrite(async (data) => {
        try {
          return await syncEngine.managePeer(data?.machineId, data?.action);
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/sync/export',
      guardWrite(async (data) => {
        try {
          const bundle = await exportOfflineBundle(syncEngine, {
            plaintext: Boolean(data?.plaintext),
            passphrase: String(data?.passphrase || ''),
          });
          return { ok: true, bundle };
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/import',
      guardWrite(async (data) => {
        try {
          return await importOfflineBundle(syncEngine, data?.bundle, {
            passphrase: String(data?.passphrase || ''),
            dryRun: Boolean(data?.dryRun),
            forceReset: Boolean(data?.forceReset),
          });
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/sync/pairing/export',
      guardWrite(async (data) => {
        try {
          return await exportPairingProfile(syncEngine, resolvedDataDir, {
            ttlMinutes: Number(data?.ttlMinutes || 15),
            includeMasterKey: data?.includeMasterKey !== false,
          });
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/pairing/preview',
      guardWrite(async (data) => {
        try {
          return await previewPairingProfile(data?.profile, String(data?.pairingCode || ''));
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/pairing/join',
      guardWrite(async (data) => {
        try {
          return await joinWithPairingProfile(
            syncEngine,
            resolvedDataDir,
            data?.profile,
            String(data?.pairingCode || ''),
            {
              passphrase: String(data?.passphrase || ''),
              rememberMasterKey: Boolean(data?.rememberMasterKey),
              autoSyncMinutes: data?.autoSyncMinutes != null ? Number(data.autoSyncMinutes) : null,
              approvedDestination: String(data?.approvedDestination || ''),
            }
          );
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'accounts' })
    );

    register(
      'POST',
      '/api/sync/exports/save',
      guardWrite((data) => {
        try {
          const name = exportName(data?.filename);
          return saveExport(resolvedDataDir, name, exportContent(name, data?.content));
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/files/read-local',
      guardWrite((data) => {
        try {
          const kind = data?.kind === 'import' ? 'import' : 'pairing';
          let rawPath = String(data?.filePath || '').trim();
          if (
            (rawPath.startsWith('"') && rawPath.endsWith('"') && rawPath.length >= 2) ||
            (rawPath.startsWith("'") && rawPath.endsWith("'") && rawPath.length >= 2)
          ) {
            rawPath = rawPath.slice(1, -1).trim();
          }
          if (!rawPath) {
            return jsonError(400, 'File path is required');
          }
          if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
            rawPath = join(homedir(), rawPath.slice(2));
          }
          const resolvedPath = resolve(rawPath);
          const allowedRe = kind === 'pairing' ? /\.(agylens-profile|json)$/i : /\.(agylens|json)$/i;
          if (!allowedRe.test(resolvedPath)) {
            return jsonError(
              400,
              kind === 'pairing'
                ? 'Pairing file must end with .agylens-profile or .json'
                : 'Backup file must end with .agylens or .json'
            );
          }
          if (!existsSync(resolvedPath)) {
            return jsonError(404, `File not found: ${resolvedPath}`);
          }
          const lst = lstatSync(resolvedPath);
          if (lst.isSymbolicLink()) {
            return jsonError(400, 'Refusing to follow symlink/junction');
          }
          if (!lst.isFile()) {
            return jsonError(400, 'Path is not a regular file');
          }
          const MAX_LOCAL_SYNC_FILE_BYTES = 16 * 1024 * 1024;
          if (lst.size > MAX_LOCAL_SYNC_FILE_BYTES) {
            return jsonError(400, 'File exceeds 16 MiB safety cap');
          }
          const text = readFileSync(resolvedPath, 'utf-8').replace(/^\uFEFF/, '');
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            return jsonError(400, 'Selected file is not valid JSON');
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return jsonError(400, 'Selected file is not a valid AGY Lens sync file');
          }
          if (kind === 'pairing') {
            if (parsed.format !== 'agy-lens-pairing') {
              return jsonError(400, 'Invalid pairing profile format');
            }
          } else {
            const isBundle = parsed.format === 'agy-lens-bundle';
            const isRawGen =
              parsed.machine &&
              typeof parsed.machine.machineId === 'string' &&
              parsed.machine.machineId.startsWith('m_');
            if (!isBundle && !isRawGen) {
              return jsonError(400, 'Invalid offline bundle format');
            }
          }
          return {
            ok: true,
            fileName: basename(resolvedPath),
            filePath: resolvedPath,
            data: parsed,
          };
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/exports/open',
      async (data, ctx) => {
        try {
          const exportsDir = exportDirectory(resolvedDataDir, !isReqReadOnly(ctx));
          const targetFile = data?.fileName ? join(exportsDir, exportName(data.fileName)) : '';
          if (targetFile) checkExportFile(targetFile, true);
          let child;
          if (process.platform === 'win32') {
            // Spawn explorer.exe directly with windowsHide: false and windowsVerbatimArguments: true.
            // explorer.exe is a native GUI subsystem executable (never flashes a console window),
            // runs in <300ms (unlike slow PowerShell Add-Type C# compilation), passes SW_SHOWNORMAL
            // instead of inheriting SW_HIDE, and preserves exact `/select,"<path>"` quoting.
            const arg = targetFile
              ? `/select,"${targetFile.replace(/"/g, '')}"`
              : `"${exportsDir.replace(/"/g, '')}"`;
            child = spawn('explorer.exe', [arg], {
              detached: true,
              stdio: 'ignore',
              windowsHide: false,
              windowsVerbatimArguments: true,
            });
          } else if (process.platform === 'darwin') {
            const args = targetFile ? ['-R', targetFile] : [exportsDir];
            child = spawn('open', args, { detached: true, stdio: 'ignore' });
          } else {
            if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
              return { ok: false, headless: true, dirPath: exportsDir, filePath: targetFile || exportsDir };
            }
            child = spawn('xdg-open', [exportsDir], { detached: true, stdio: 'ignore' });
          }
          await new Promise((resolveSpawn, reject) => {
            child.once('error', reject);
            child.once('spawn', resolveSpawn);
          });
          child.unref();
          return { ok: true, dirPath: exportsDir, filePath: targetFile || exportsDir };
        } catch (err) {
          return exportError(err);
        }
      }
    );

    register(
      'GET',
      '/api/sync/exports/download',
      (query) => {
        try {
          const safeName = exportName(query?.fileName);
          const targetPath = join(exportDirectory(resolvedDataDir), safeName);
          checkExportFile(targetPath, true);
          const body = readFileSync(targetPath, 'utf-8');
          const mime = { '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv' };
          const contentType = (mime[extname(safeName).toLowerCase()] || 'application/json') + '; charset=utf-8';
          return httpResponse(body, {
            status: 200,
            contentType,
            headers: {
              'Content-Disposition': `attachment; filename="${safeName}"`,
              'Cache-Control': 'no-store',
            },
          });
        } catch (err) {
          return exportError(err);
        }
      }
    );

    register(
      'POST',
      '/api/sync/exports/save-as',
      guardWrite(async (data) => {
        try {
          const safeName = exportName(data?.suggestedName || data?.fileName || data?.sourceFileName || 'agy-lens-export.json');
          const ext = extname(safeName).toLowerCase();
          let currentPath = resolve(resolvedDataDir, 'exports');
          let payloadBuf;
          if (data?.sourceFileName) {
            const srcName = exportName(data.sourceFileName);
            currentPath = join(exportDirectory(resolvedDataDir), srcName);
            checkExportFile(currentPath, true);
            payloadBuf = readFileSync(currentPath);
          } else {
            payloadBuf = exportContent(safeName, data?.content);
          }

          let chosenPath = '';
          const explicitTarget = String(data?.targetPath || '').trim().replace(/^["']+|["']+$/g, '').trim();
          if (explicitTarget) {
            const expanded = explicitTarget.startsWith('~/') || explicitTarget.startsWith('~\\')
              ? join(homedir(), explicitTarget.slice(2))
              : explicitTarget === '~'
                ? homedir()
                : explicitTarget;
            chosenPath = resolve(expanded);
            const dest = lstatSync(chosenPath, { throwIfNoEntry: false });
            if (dest?.isDirectory()) chosenPath = join(chosenPath, safeName);
            else if (!dest && !extname(chosenPath)) chosenPath += ext;
          } else if (process.platform === 'win32') {
            const filter = `AGY Lens (*${ext})|*${ext}|All Files (*.*)|*.*`;
            // Enable Per-Monitor V2 DPI awareness before opening WinForms SaveFileDialog so it renders
            // razor-sharp on 150%/200% HiDPI displays instead of blurry 96-DPI bitmap scaling!
            const psScript = [
              'Add-Type -TypeDefinition @"',
              'using System;',
              'using System.Runtime.InteropServices;',
              'public static class AgyDpi {',
              '  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiFlag);',
              '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
              '  public static void Enable() {',
              '    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }',
              '    catch { try { SetProcessDPIAware(); } catch {} }',
              '  }',
              '}',
              '"@',
              '[AgyDpi]::Enable()',
              'Add-Type -AssemblyName System.Windows.Forms',
              '[System.Windows.Forms.Application]::EnableVisualStyles()',
              '$owner = New-Object System.Windows.Forms.Form',
              '$owner.TopMost = $true',
              '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
              '$owner.Location = New-Object System.Drawing.Point(-32000, -32000)',
              '$owner.Size = New-Object System.Drawing.Size(1, 1)',
              '$owner.ShowInTaskbar = $false',
              '$dlg = New-Object System.Windows.Forms.SaveFileDialog',
              '$dlg.FileName = $env:AGY_SAVE_NAME',
              '$dlg.Filter = $env:AGY_SAVE_FILTER',
              '$dlg.InitialDirectory = [Environment]::GetFolderPath("Desktop")',
              '$dlg.OverwritePrompt = $true',
              '$owner.Show()',
              '$res = $dlg.ShowDialog($owner)',
              '$owner.Close()',
              'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $dlg.FileName }',
            ].join('\r\n');
            const enc = Buffer.from(psScript, 'utf16le').toString('base64');
            chosenPath = await chooseExportPath('powershell.exe',
              ['-NoProfile', '-STA', '-NonInteractive', '-EncodedCommand', enc],
              { AGY_SAVE_NAME: safeName, AGY_SAVE_FILTER: filter });
          } else if (process.platform === 'darwin') {
            const script = 'POSIX path of (choose file name with prompt "Save AGY Lens Export" default name (system attribute "AGY_SAVE_NAME"))';
            chosenPath = await chooseExportPath('osascript', ['-e', script], { AGY_SAVE_NAME: safeName });
          } else {
            const suggestedPath = join(homedir(), safeName);
            chosenPath = process.env.DISPLAY || process.env.WAYLAND_DISPLAY
              ? await chooseExportPath('zenity', ['--file-selection', '--save', '--confirm-overwrite', `--filename=${suggestedPath}`])
              : null;
            if (chosenPath === null) {
              return { ok: false, headless: true, suggestedPath, currentPath, fileName: safeName };
            }
          }

          if (!chosenPath) {
            return { ok: false, cancelled: true };
          }
          const resolvedDest = resolve(chosenPath);
          checkExportFile(resolvedDest);
          mkdirSync(dirname(resolvedDest), { recursive: true });
          writeFileSync(resolvedDest, payloadBuf, { mode: 0o600 });
          enforcePrivatePermissions(resolvedDest);
          return {
            ok: true,
            cancelled: false,
            filePath: resolvedDest,
            fileName: basename(resolvedDest),
            dirPath: dirname(resolvedDest),
          };
        } catch (err) {
          return exportError(err);
        }
      }, { domain: 'config', invalidateCache: false })
    );

    register(
      'POST',
      '/api/sync/bootstrap/ssh',
      guardWrite(async (data) => {
        try {
          return await runSshBootstrap(syncEngine, String(data?.target || ''), {
            dryRun: Boolean(data?.dryRun),
            acceptNewHostKey: Boolean(data?.acceptNewHostKey),
            remoteDataDir: String(data?.remoteDataDir || ''),
          });
        } catch (err) {
          return jsonError(err?.status || 400, err.message);
        }
      }, { domain: 'accounts' })
    );
  }

  function close() {
    try {
      cliLoginWizard.close();
    } catch {
      // ignore
    }
    try {
      authWatcher.stop();
    } catch {
      // ignore
    }
    try {
      syncEngine.stopScheduler();
    } catch {
      // ignore
    }
    try {
      companionMgr.stopSync();
    } catch {
      // ignore
    }
    try {
      closeUiState(resolvedDataDir);
    } catch {
      // ignore
    }
    try {
      cacheDb.close();
    } catch {
      // ignore
    }
  }

  return {
    dataDir: resolvedDataDir,
    pluginRoot,
    runningVersion,
    get cacheDb() {
      return cacheDb;
    },
    get cacheSource() {
      return cacheDbIsEphemeralMemory ? 'memory' : 'disk';
    },
    cacheDbPath,
    loadConfig,
    saveConfig,
    enabledSourcesList,
    buildConfigPayload,
    buildPricingPayload,
    registerRoutes,
    startCompanionIfEnabled: () => companionMgr.start(),
    stopCompanion: () => companionMgr.stop(),
    getCompanionStatus: () => companionMgr.getStatus(),
    syncEngine,
    close,
  };
}
