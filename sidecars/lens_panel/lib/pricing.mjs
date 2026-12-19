/**
 * Pricing engine for Antigravity telemetry (AGY Lens).
 * Precedence: user overrides > bundled date-versioned defaults > remote catalog cache > unpriced.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULTS_FILE = join(__dirname, 'pricing_defaults.json');
export const REMOTE_CACHE_VERSION = 2;

const LITELLM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
const REMOTE_TIMEOUT_MS = 8000;
const REMOTE_TTL_MS = 24 * 3600 * 1000;

const LITELLM_DIRECT_PREFIXES = new Set(['gemini', 'google', 'anthropic', 'openai']);
const LITELLM_BLOCKED_PROVIDERS = new Set([
  'bedrock',
  'bedrock_converse',
  'vertex_ai',
  'vertex_ai_beta',
  'vertex_ai-language-models',
  'vertex_ai-vision-models',
  'azure',
  'azure_ai',
  'sagemaker',
  'sagemaker_chat',
  'openrouter',
  'together_ai',
  'fireworks_ai',
  'groq',
  'replicate',
  'perplexity',
  'cloudflare',
  'databricks',
  'snowflake',
  'nebius',
  'novita',
  'deepinfra',
  'hosted_vllm',
  'sambanova',
  'cerebras',
  'baseten',
  'featherless_ai',
]);
const RELEVANT_CHAT_FAMILY_RE = /^(?:gemini-|claude-|gpt-oss)/i;
const EXCLUDED_NON_CHAT_RE =
  /(?:embedding|imagen|veo|tts|audio|whisper|realtime|moderation|dall-e|bison|gecko|aqa|lyria|chirp|transcribe|robotics|computer-use|image-generation|live-)/i;
const OPENROUTER_VARIANT_SUFFIX_RE = /:(?:free|beta|extended|nitro|floor|exacto|thinking)$/i;

let tmpWriteSeq = 0;
const jsonStatCache = new Map(); // filePath -> { sig, value }

export const MODEL_ENUM_FALLBACK = {
  1198: 'gemini-3.5-flash-lite',
  1320: 'gemini-3.8-flash',
  1322: 'gemini-3.8-flash',
  1401: 'claude-opus-5-5',
  1402: 'claude-opus-5-5',
  1403: 'claude-sonnet-5-5',
  1418: 'gemini-4-argon',
  1427: 'gemini-4-carbon',
  1437: 'gemini-4-carbon',
  1525: 'gemini-4-hydrogen',
  1526: 'gemini-4-hydrogen',
  1530: 'gemini-4-hydrogen',
  1532: 'gemini-4-neon',
  1535: 'gemini-4-neon',
  1556: 'gemini-4-helium',
  1667: 'gemini-4-carbon',
};

const ORCHESTRATOR_ALIASES = {
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-helium': 'gemini-4-helium',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'gemini-3-8-flash': 'gemini-3.8-flash',
};

let cachedDefaults = null;
let inflightSync = null;

export function loadDefaults() {
  if (!cachedDefaults) {
    cachedDefaults = JSON.parse(readFileSync(DEFAULTS_FILE, 'utf-8'));
  }
  return cachedDefaults;
}

export function normalizeModelId(rawModelId, modelEnum = null, learnedEnums = null) {
  let raw = typeof rawModelId === 'string' ? rawModelId.trim().toLowerCase() : '';
  if (!raw && modelEnum !== null && modelEnum !== undefined) {
    const learned = learnedEnums?.get?.(Number(modelEnum));
    if (learned) raw = learned.trim().toLowerCase();
  }
  if (!raw && modelEnum !== null && modelEnum !== undefined) {
    return MODEL_ENUM_FALLBACK[Number(modelEnum)] || `model-${modelEnum}`;
  }
  if (!raw) return 'unknown';

  // Strip provider prefixes from remote keys or Antigravity effort/tier suffixes.
  let clean = raw.replace(/^(?:anthropic|google|gemini|openai|vertex_ai|openrouter)\//, '');
  clean = clean.replace(/(?:-(?:xhigh|high|medium|low|tiered(?:-[a-z0-9-]+)?))+$/i, '');

  if (ORCHESTRATOR_ALIASES[clean]) {
    return ORCHESTRATOR_ALIASES[clean];
  }

  // Also check explicit aliases in defaults.
  const defaults = loadDefaults();
  for (const [canonical, entry] of Object.entries(defaults.models || {})) {
    if (canonical === clean) return canonical;
    if (Array.isArray(entry.aliases) && entry.aliases.includes(clean)) {
      return canonical;
    }
  }
  return clean;
}

export function inferPool(canonicalId, rawModelId = '') {
  const defaults = loadDefaults();
  const def = defaults.models?.[canonicalId];
  if (def?.pool) return def.pool;

  const s = `${canonicalId} ${rawModelId}`.toLowerCase();
  if (
    s.startsWith('claude') ||
    s.startsWith('gpt') ||
    s.startsWith('o1') ||
    s.startsWith('o3') ||
    s.startsWith('o4') ||
    s.includes('deepseek') ||
    s.includes('qwen') ||
    s.includes('llama') ||
    s.includes('anthropic') ||
    s.includes('openai')
  ) {
    return '3p';
  }
  return 'gemini';
}

export function writeJsonAtomic(filePath, obj, pretty = true) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${++tmpWriteSeq}`;
  const content = (pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj)) + '\n';
  try {
    writeFileSync(tmpPath, content, 'utf-8');
    renameSync(tmpPath, filePath);
    jsonStatCache.delete(filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function clearPricingJsonCache(filePath = null) {
  if (filePath) jsonStatCache.delete(filePath);
  else jsonStatCache.clear();
}

function readJsonCached(filePath, fallback) {
  try {
    let st;
    try {
      st = statSync(filePath, { bigint: true });
    } catch (err) {
      if (err?.code === 'ENOENT') jsonStatCache.delete(filePath);
      return fallback;
    }
    const sig = `${st.mtimeNs}:${st.size}:${st.ino}`;
    const hit = jsonStatCache.get(filePath);
    if (hit && hit.sig === sig) {
      return hit.value;
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    jsonStatCache.set(filePath, { sig, value: parsed });
    return parsed;
  } catch {
    return fallback;
  }
}

export function getOverridesPath(dataDir) {
  return join(dataDir, 'pricing_overrides.json');
}

export function getRemoteCachePath(dataDir) {
  return join(dataDir, 'remote_pricing_cache.json');
}

export function loadPricingState(dataDir, db = null) {
  const defaults = loadDefaults();
  const overridesRaw = readJsonCached(getOverridesPath(dataDir), null);
  const remoteRaw = readJsonCached(getRemoteCachePath(dataDir), null);
  const defaultAnchors =
    defaults?.defaultAnchors && typeof defaults.defaultAnchors === 'object'
      ? { ...defaults.defaultAnchors }
      : { gemini: 'gemini-4-neon', '3p': 'claude-opus-5-5' };
  const state = {
    defaults,
    defaultAnchors,
    overrides: overridesRaw?.models && typeof overridesRaw.models === 'object' ? overridesRaw.models : {},
    remote: {
      cacheVersion: Number(remoteRaw?.cacheVersion || 1),
      fetchedAt: remoteRaw?.fetchedAt || null,
      remoteTotalCount:
        remoteRaw?.remoteTotalCount != null && Number.isFinite(Number(remoteRaw.remoteTotalCount))
          ? Number(remoteRaw.remoteTotalCount)
          : null,
      models: remoteRaw?.models && typeof remoteRaw.models === 'object' ? remoteRaw.models : {},
    },
  };
  return db ? withPricingObservations(state, db) : state;
}

export function saveOverride(dataDir, canonicalId, override) {
  mkdirSync(dataDir, { recursive: true });
  const overridesPath = getOverridesPath(dataDir);
  const current = readJsonCached(overridesPath, null);
  const models = current?.models && typeof current.models === 'object' ? { ...current.models } : {};

  if (override === null || override === undefined) {
    delete models[canonicalId];
  } else {
    models[canonicalId] = sanitizeRateFields(override, canonicalId);
  }

  writeJsonAtomic(overridesPath, { schemaVersion: 1, models }, true);
  return loadPricingState(dataDir);
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function sanitizeRateFields(r, canonicalId) {
  const input = numOrNull(r.inputPer1m ?? r.input_per_1m) ?? 0;
  const output = numOrNull(r.outputPer1m ?? r.output_per_1m) ?? 0;
  const thinking = numOrNull(r.thinkingPer1m ?? r.thinking_per_1m) ?? output;
  const cacheRead = numOrNull(r.cacheReadPer1m ?? r.cache_read_per_1m) ?? 0;
  const cacheWrite = numOrNull(r.cacheWritePer1m ?? r.cache_write_per_1m) ?? 0;
  const threshold = numOrNull(r.longContextThreshold ?? r.long_context_threshold);
  const inputAbove = numOrNull(r.inputAbovePer1m ?? r.input_above_per_1m);
  const outputAbove = numOrNull(r.outputAbovePer1m ?? r.output_above_per_1m);
  const thinkingAbove = numOrNull(r.thinkingAbovePer1m ?? r.thinking_above_per_1m) ?? outputAbove;
  const cacheReadAbove = numOrNull(r.cacheReadAbovePer1m ?? r.cache_read_above_per_1m);
  const cacheWriteAbove = numOrNull(r.cacheWriteAbovePer1m ?? r.cache_write_above_per_1m);
  return {
    pool: r.pool || inferPool(canonicalId),
    effective_from: r.effectiveFrom || r.effective_from || new Date().toISOString().slice(0, 10),
    input_per_1m: input,
    output_per_1m: output,
    thinking_per_1m: thinking,
    cache_read_per_1m: cacheRead,
    cache_write_per_1m: cacheWrite,
    long_context_threshold: threshold && threshold > 0 ? threshold : null,
    input_above_per_1m: inputAbove,
    output_above_per_1m: outputAbove,
    thinking_above_per_1m: thinkingAbove,
    cache_read_above_per_1m: cacheReadAbove,
    cache_write_above_per_1m: cacheWriteAbove,
    notes: typeof r.notes === 'string' ? r.notes : 'User override',
  };
}

function selectEffectiveDefaultRate(entry, dateStr) {
  const rates = Array.isArray(entry?.rates) ? entry.rates : [];
  if (rates.length === 0) return null;
  const sorted = [...rates].sort((a, b) =>
    String(a.effective_from || '').localeCompare(String(b.effective_from || ''))
  );
  let chosen = sorted[0];
  for (const r of sorted) {
    if (!r.effective_from || r.effective_from <= dateStr) {
      chosen = r;
    }
  }
  return chosen;
}

function pricesMatchPromo(remoteRate, defSlice) {
  if (!remoteRate || !defSlice) return false;
  const dm = Number(defSlice.discount_multiplier);
  if (!Number.isFinite(dm) || dm <= 0 || dm >= 1) return false;
  const inMatch =
    remoteRate.input_per_1m != null &&
    defSlice.input_per_1m != null &&
    Math.abs(Number(remoteRate.input_per_1m) - Number(defSlice.input_per_1m)) < 1e-6;
  const outMatch =
    remoteRate.output_per_1m == null ||
    defSlice.output_per_1m == null ||
    Math.abs(Number(remoteRate.output_per_1m) - Number(defSlice.output_per_1m)) < 1e-6;
  return inMatch && outMatch;
}

/**
 * Merge a remote catalog entry over a bundled default entry for `syncDateStr`,
 * preserving non-null long-context fields and matching promo metadata.
 */
export function mergeRemoteEntryWithDefault(remoteRate, defEntry, syncDateStr, { legacyCache = false } = {}) {
  if (!remoteRate) return null;
  const effDate = remoteRate.effective_from || syncDateStr || new Date().toISOString().slice(0, 10);
  const defSlice = defEntry ? selectEffectiveDefaultRate(defEntry, effDate) : null;
  const keepPromo = pricesMatchPromo(remoteRate, defSlice);
  // Pre-v1.9.1 remote caches inherited stale >200k tiers from old bundled defaults
  // for flat-1M models (gemini-4-neon, claude-opus-5-5, claude-sonnet-5-5).
  // Strip those stale inherited fields cleanly when the bundled default is flat.
  const stripLegacyLongCtx = Boolean(legacyCache && defSlice && defSlice.long_context_threshold == null);
  return {
    ...remoteRate,
    pool: remoteRate.pool || defEntry?.pool || 'gemini',
    effective_from: effDate,
    long_context_threshold: stripLegacyLongCtx
      ? null
      : (remoteRate.long_context_threshold ?? defSlice?.long_context_threshold ?? null),
    input_above_per_1m: stripLegacyLongCtx
      ? null
      : (remoteRate.input_above_per_1m ?? defSlice?.input_above_per_1m ?? null),
    output_above_per_1m: stripLegacyLongCtx
      ? null
      : (remoteRate.output_above_per_1m ?? defSlice?.output_above_per_1m ?? null),
    thinking_above_per_1m: stripLegacyLongCtx
      ? null
      : (remoteRate.thinking_above_per_1m ?? defSlice?.thinking_above_per_1m ?? null),
    cache_read_above_per_1m: stripLegacyLongCtx
      ? null
      : (remoteRate.cache_read_above_per_1m ?? defSlice?.cache_read_above_per_1m ?? null),
    cache_write_above_per_1m: stripLegacyLongCtx
      ? null
      : (remoteRate.cache_write_above_per_1m ?? defSlice?.cache_write_above_per_1m ?? null),
    discount_multiplier: keepPromo
      ? defSlice.discount_multiplier
      : (remoteRate.discount_multiplier ?? 1.0),
    promo_label: keepPromo
      ? (defSlice.promo_label ?? null)
      : (remoteRate.promo_label ?? null),
  };
}

const _rateStateCache = new WeakMap();

function getRateStateCache(state) {
  if (!state || typeof state !== 'object') return null;
  let cache = _rateStateCache.get(state);
  if (!cache) {
    cache = { slicesByModel: new Map(), byModelDay: new Map() };
    _rateStateCache.set(state, cache);
  }
  return cache;
}

function knownModel(id, state) {
  return Object.hasOwn(state.overrides || {}, id) || Object.hasOwn(state.defaults?.models || {}, id) ||
    Object.hasOwn(state.remote?.models || {}, id);
}

function pricingAliases(state) {
  const cache = getRateStateCache(state);
  if (!cache.aliases) {
    const aliases = new Map(Object.entries(ORCHESTRATOR_ALIASES));
    for (const [id, entry] of Object.entries(state.defaults?.models || {})) {
      for (const alias of entry.aliases || []) if (!aliases.has(alias)) aliases.set(alias, id);
    }
    for (const [num, id] of Object.entries(MODEL_ENUM_FALLBACK)) aliases.set('model-' + num, id);
    cache.aliases = aliases;
  }
  return cache.aliases;
}

// Check only the added suffix. A model's own tier/generation words belong to its base ID.
const SAFE_VARIANT = /^(?:-([a-z]|eap|preview|exp|experimental|beta|alpha|latest|stable|rc\d*|\d{8}|\d{4}-\d{2}-\d{2}))+$/;

function pricingMatch(id, state, opts) {
  if (!id || typeof id !== 'string') return null;
  if (Object.hasOwn(state.overrides || {}, id)) return { target: id, matchedBy: 'override' };
  if (knownModel(id, state)) return { target: id, matchedBy: 'exact' };
  const alias = pricingAliases(state).get(id);
  if (alias && knownModel(alias, state)) return { target: alias, matchedBy: 'alias' };
  const map = opts?.enumTargetMap ?? state.dynamicEnumMap;
  const target = map instanceof Map ? map.get(id) : map?.[id];
  if (typeof target === 'string' && knownModel(target, state)) return { target, matchedBy: 'enum' };
  for (let i = id.lastIndexOf('-'); i > 0; i = id.lastIndexOf('-', i - 1)) {
    const base = id.slice(0, i);
    if (knownModel(base, state) && SAFE_VARIANT.test(id.slice(i))) {
      return { target: base, matchedBy: 'variant_suffix' };
    }
  }
  return null;
}

// Cache only observations. Overrides and the remote catalog can change independently of the DB.
const observationCache = new WeakMap();
function modelObservations(db) {
  const revision = db.prepare('SELECT total_changes() AS n, data_version FROM pragma_data_version').get();
  const cached = observationCache.get(db);
  if (cached && cached.n === revision.n && cached.data_version === revision.data_version) return cached;
  const columns = db.prepare('PRAGMA table_info(turns)').all().map((r) => r.name);
  const enumColumn = columns.includes('model_enum') ? 'model_enum' : 'NULL';
  const rows = columns.includes('canonical_model_id')
    ? db.prepare(`SELECT DISTINCT canonical_model_id AS id, ${enumColumn} AS num FROM turns WHERE canonical_model_id != ''`).all()
    : [];
  const ids = new Set(rows.map((row) => row.id));
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_usage_rollups'").get()) {
    for (const row of db.prepare('SELECT DISTINCT canonical_model_id FROM remote_usage_rollups').iterate()) {
      ids.add(row.canonical_model_id);
    }
  }
  const result = { ...revision, ids, rows };
  observationCache.set(db, result);
  return result;
}

function learnEnumTargets(rows, state) {
  const targets = new Map();
  const enums = new Map();
  function record(map, key, value) {
    if (!map.has(key)) map.set(key, value);
    else if (map.get(key) !== value) map.set(key, null);
  }
  for (const { id, num } of rows) {
    if (!(num > 0) || id === 'unknown') continue;
    const fallback = MODEL_ENUM_FALLBACK[num];
    if (fallback && knownModel(fallback, state)) record(targets, num, fallback);
    const target = knownModel(id, state) ? id : pricingAliases(state).get(id);
    if (target && knownModel(target, state)) record(targets, num, target);
    else record(enums, id, num);
  }
  const map = new Map();
  for (const [id, num] of enums) {
    const target = targets.get(num);
    if (target) map.set(id, target);
  }
  return map;
}

export function buildDynamicEnumMap(db, state = { defaults: loadDefaults() }) {
  return learnEnumTargets(modelObservations(db).rows, state);
}

export function withPricingObservations(state, db) {
  if (!state || !db) return state;
  const { ids, rows } = modelObservations(db);
  if (state.observedModelIds === ids) return state;
  return { ...state, observedModelIds: ids, dynamicEnumMap: learnEnumTargets(rows, state) };
}

export function resolveRateWithMeta(canonicalId, timestampMs, state, opts) {
  const match = pricingMatch(canonicalId, state, opts);
  if (!match) return null;
  const { target, matchedBy } = match;
  const rate = exactRate(target, timestampMs, state);
  return rate && {
    ...rate,
    resolvedCanonicalId: target,
    matchedBy,
    autoMerged: matchedBy === 'enum' || matchedBy === 'variant_suffix',
  };
}

export function resolveRate(canonicalId, timestampMs, state, opts) {
  const match = pricingMatch(canonicalId, state, opts);
  return match ? exactRate(match.target, timestampMs, state) : null;
}

function exactRate(canonicalId, timestampMs, state) {
  const ts = timestampMs ? Number(timestampMs) : Date.now();
  const dayBucket = Number.isFinite(ts) ? Math.floor(ts / 86_400_000) : Math.floor(Date.now() / 86_400_000);

  // Check overrides directly before memo lookup so even in-place override updates take effect immediately.
  if (Object.hasOwn(state.overrides || {}, canonicalId)) {
    const ov = state.overrides[canonicalId];
    return {
      ...ov,
      discount_multiplier: ov.discount_multiplier ?? 1.0,
      promo_label: ov.promo_label ?? null,
      pool: ov.pool || inferPool(canonicalId),
      source: 'override',
    };
  }

  const cache = getRateStateCache(state);
  const memoKey = cache ? `${canonicalId}|${dayBucket}` : null;
  if (cache && cache.byModelDay.has(memoKey)) {
    return cache.byModelDay.get(memoKey);
  }

  const dateStr = new Date(dayBucket * 86_400_000).toISOString().slice(0, 10);
  const remoteRateRaw = state.remote?.models?.[canonicalId];
  const remoteDependsOnQueryDay = Boolean(
    remoteRateRaw && !remoteRateRaw.effective_from && !state.remote?.fetchedAt
  );
  const sliceKey = remoteDependsOnQueryDay ? `${canonicalId}|${dateStr}` : canonicalId;

  let slices = cache ? cache.slicesByModel.get(sliceKey) : undefined;
  if (slices === undefined) {
    const defEntry = state.defaults?.models?.[canonicalId];
    slices = [];
    if (defEntry && Array.isArray(defEntry.rates)) {
      for (const r of defEntry.rates) {
        slices.push({
          ...r,
          discount_multiplier: r.discount_multiplier ?? 1.0,
          promo_label: r.promo_label ?? null,
          pool: defEntry.pool || inferPool(canonicalId),
          source: 'default',
        });
      }
    }

    if (remoteRateRaw) {
      const fallbackSyncDate = state.remote?.fetchedAt
        ? new Date(state.remote.fetchedAt).toISOString().slice(0, 10)
        : dateStr;
      const legacyCache = Number(state.remote?.cacheVersion || 1) < REMOTE_CACHE_VERSION;
      const mergedRemote = mergeRemoteEntryWithDefault(remoteRateRaw, defEntry, fallbackSyncDate, {
        legacyCache,
      });
      slices.push({
        ...mergedRemote,
        pool: mergedRemote.pool || defEntry?.pool || inferPool(canonicalId),
        source: 'remote',
      });
    }

    if (slices.length > 1) {
      // Sort ascending by effective_from; for identical dates, default precedes remote so remote takes >= syncDateStr.
      slices.sort((a, b) => {
        const cmp = String(a.effective_from || '').localeCompare(String(b.effective_from || ''));
        if (cmp !== 0) return cmp;
        if (a.source === b.source) return 0;
        return a.source === 'default' ? -1 : 1;
      });
    }
    if (cache) cache.slicesByModel.set(sliceKey, slices);
  }

  if (slices.length === 0) {
    if (cache) cache.byModelDay.set(memoKey, null);
    return null;
  }

  let chosen = null;
  for (const s of slices) {
    if (!s.effective_from || s.effective_from <= dateStr) {
      chosen = s;
    }
  }
  const result = chosen || slices[0];
  if (cache) {
    if (cache.byModelDay.size > 4096) cache.byModelDay.clear();
    cache.byModelDay.set(memoKey, result);
  }
  return result;
}

/**
 * Resolve effective per-1M rates (including long-context tiering) for a turn.
 */
function parseRemoteTurnLcCustom(raw, threshold) {
  if (!raw || !(threshold > 0)) return null;
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const key = String(threshold);
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return null;
    const sub = obj[key];
    if (!sub || typeof sub !== 'object') return null;
    return {
      ui: Math.max(0, Number(sub.ui || 0)),
      cr: Math.max(0, Number(sub.cr || 0)),
      cc: Math.max(0, Number(sub.cc || 0)),
      tho: Math.max(0, Number(sub.tho || 0)),
      vis: Math.max(0, Number(sub.vis || 0)),
      tot: Math.max(0, Number(sub.tot || 0)),
    };
  } catch {
    return null;
  }
}

function evalPartCost(rate, longContext, ui, cr, cc, tho, vis, tot) {
  const inRate = longContext && rate.input_above_per_1m != null ? rate.input_above_per_1m : rate.input_per_1m;
  const outRate = longContext && rate.output_above_per_1m != null ? rate.output_above_per_1m : rate.output_per_1m;
  const thinkRate =
    longContext && rate.thinking_above_per_1m != null
      ? rate.thinking_above_per_1m
      : rate.thinking_per_1m ?? outRate;
  const cacheReadRate =
    longContext && rate.cache_read_above_per_1m != null
      ? rate.cache_read_above_per_1m
      : rate.cache_read_per_1m ?? inRate;
  const cacheWriteRate =
    longContext && rate.cache_write_above_per_1m != null
      ? rate.cache_write_above_per_1m
      : rate.cache_write_per_1m ?? inRate;
  const extraOut = Math.max(0, tot - (vis + tho));
  const outCost = ((vis + extraOut) * outRate + tho * thinkRate) / 1e6;
  const costUsd = (ui * inRate + cr * cacheReadRate + cc * cacheWriteRate) / 1e6 + outCost;
  const noCacheBaselineUsd = ((ui + cr + cc) * inRate) / 1e6 + outCost;
  return { costUsd, noCacheBaselineUsd, cacheSavedUsd: Math.max(0, noCacheBaselineUsd - costUsd) };
}

function resolveRemoteOverrideLongContext(turn, threshold) {
  if (!(threshold && threshold > 0)) return false;
  if (Number(threshold) === 200_000) return Boolean(turn.long_ctx_override);
  if (Number(threshold) > 200_000 && !turn.long_ctx_override) return false;
  if (Number(threshold) < 200_000 && turn.long_ctx_override) return true;
  return false;
}

function resolveTurnEffectiveRates(turn, state) {
  const canonicalId = turn.canonical_model_id || turn.canonicalModelId || 'unknown';
  const tsMs = turn.completed_at_ms ?? turn.completedAtMs ?? turn.created_at_ms ?? turn.createdAtMs ?? Date.now();
  const rate = resolveRate(canonicalId, tsMs, state);
  if (!rate) {
    return { canonicalId, rate: null, longContext: false };
  }

  const uncachedIn = Math.max(0, Number(turn.uncached_in ?? turn.uncachedIn ?? 0));
  const cacheRead = Math.max(0, Number(turn.cache_read ?? turn.cacheRead ?? 0));
  const cacheCreate = Math.max(0, Number(turn.cache_create ?? turn.cacheCreate ?? 0));
  const promptTotal = uncachedIn + cacheRead + cacheCreate;
  const threshold = rate.long_context_threshold;
  const longContext =
    turn.long_ctx_override !== undefined && turn.long_ctx_override !== null
      ? turn._isRemoteRollup
        ? resolveRemoteOverrideLongContext(turn, threshold)
        : Boolean(threshold && threshold > 0 && turn.long_ctx_override)
      : Boolean(threshold && threshold > 0 && promptTotal > threshold);

  const inRate = longContext && rate.input_above_per_1m != null ? rate.input_above_per_1m : rate.input_per_1m;
  const outRate = longContext && rate.output_above_per_1m != null ? rate.output_above_per_1m : rate.output_per_1m;
  const thinkRate =
    longContext && rate.thinking_above_per_1m != null
      ? rate.thinking_above_per_1m
      : rate.thinking_per_1m ?? outRate;
  const cacheReadRate =
    longContext && rate.cache_read_above_per_1m != null
      ? rate.cache_read_above_per_1m
      : rate.cache_read_per_1m ?? inRate;
  const cacheWriteRate =
    longContext && rate.cache_write_above_per_1m != null
      ? rate.cache_write_above_per_1m
      : rate.cache_write_per_1m ?? inRate;

  return {
    canonicalId,
    rate,
    longContext,
    uncachedIn,
    cacheRead,
    cacheCreate,
    promptTotal,
    inRate,
    outRate,
    thinkRate,
    cacheReadRate,
    cacheWriteRate,
  };
}

/**
 * Calculate API-equivalent cost and cache savings for one turn.
 */
export function calculateTurnCost(turn, state) {
  const eff = resolveTurnEffectiveRates(turn, state);
  if (!eff.rate) {
    return {
      unpriced: true,
      longContext: false,
      costUsd: 0,
      noCacheBaselineUsd: 0,
      cacheSavedUsd: 0,
      pricingSource: 'unpriced',
      pool: turn.pool || inferPool(eff.canonicalId),
    };
  }

  const thinkingOut = Math.max(0, Number(turn.thinking_out ?? turn.thinkingOut ?? 0));
  const totalOut = Math.max(0, Number(turn.total_out ?? turn.totalOut ?? 0));
  const visibleOutRaw = turn.visible_out ?? turn.visibleOut;
  const visibleOut = Math.max(
    0,
    visibleOutRaw !== undefined && visibleOutRaw !== null
      ? Number(visibleOutRaw)
      : totalOut - thinkingOut
  );

  // Remote rollup with custom non-200k threshold split (`lc_custom_json`) on ambiguous band only
  const thr = eff.rate.long_context_threshold;
  const isAmbiguousBand =
    thr && Number(thr) > 0 && Number(thr) !== 200_000 &&
    ((Number(thr) < 200_000 && !turn.long_ctx_override) || (Number(thr) > 200_000 && Boolean(turn.long_ctx_override)));
  if (turn._isRemoteRollup && isAmbiguousBand && turn.lc_custom_json) {
    const sub = parseRemoteTurnLcCustom(turn.lc_custom_json, Number(thr));
    if (sub) {
      const lUi = Math.min(eff.uncachedIn, sub.ui);
      const lCr = Math.min(eff.cacheRead, sub.cr);
      const lCc = Math.min(eff.cacheCreate, sub.cc);
      const lTho = Math.min(thinkingOut, sub.tho);
      const lVis = Math.min(visibleOut, sub.vis);
      const lTot = Math.min(totalOut, sub.tot);
      const longEval = evalPartCost(eff.rate, true, lUi, lCr, lCc, lTho, lVis, lTot);
      const shortEval = evalPartCost(
        eff.rate,
        false,
        Math.max(0, eff.uncachedIn - lUi),
        Math.max(0, eff.cacheRead - lCr),
        Math.max(0, eff.cacheCreate - lCc),
        Math.max(0, thinkingOut - lTho),
        Math.max(0, visibleOut - lVis),
        Math.max(0, totalOut - lTot)
      );
      return {
        unpriced: false,
        longContext: lUi + lCr + lCc + lTot > 0,
        costUsd: shortEval.costUsd + longEval.costUsd,
        noCacheBaselineUsd: shortEval.noCacheBaselineUsd + longEval.noCacheBaselineUsd,
        cacheSavedUsd: shortEval.cacheSavedUsd + longEval.cacheSavedUsd,
        pricingSource: eff.rate.source,
        pool: eff.rate.pool || turn.pool || inferPool(eff.canonicalId),
      };
    }
  }

  const extraOut = Math.max(0, totalOut - (visibleOut + thinkingOut));

  const outCost = ((visibleOut + extraOut) * eff.outRate + thinkingOut * eff.thinkRate) / 1e6;
  const costUsd =
    (eff.uncachedIn * eff.inRate + eff.cacheRead * eff.cacheReadRate + eff.cacheCreate * eff.cacheWriteRate) / 1e6 +
    outCost;
  const noCacheBaselineUsd = (eff.promptTotal * eff.inRate) / 1e6 + outCost;
  const cacheSavedUsd = Math.max(0, noCacheBaselineUsd - costUsd);

  return {
    unpriced: false,
    longContext: eff.longContext,
    costUsd,
    noCacheBaselineUsd,
    cacheSavedUsd,
    pricingSource: eff.rate.source,
    pool: eff.rate.pool || turn.pool || inferPool(eff.canonicalId),
  };
}

/**
 * Allocation-free fast path returning only `costUsd` with bit-for-bit parity to `calculateTurnCost().costUsd`.
 * Used by high-cardinality sorting/ranking loops (e.g. `queryRequestsPage(..., { sort: 'cost' })`).
 */
export function computeTurnCostUsd(turn, state) {
  const canonicalId = turn.canonical_model_id || turn.canonicalModelId || 'unknown';
  const tsMs = turn.completed_at_ms ?? turn.completedAtMs ?? turn.created_at_ms ?? turn.createdAtMs ?? Date.now();
  const rate = resolveRate(canonicalId, tsMs, state);
  if (!rate) return 0;

  const uncachedIn = Math.max(0, Number(turn.uncached_in ?? turn.uncachedIn ?? 0));
  const cacheRead = Math.max(0, Number(turn.cache_read ?? turn.cacheRead ?? 0));
  const cacheCreate = Math.max(0, Number(turn.cache_create ?? turn.cacheCreate ?? 0));
  const promptTotal = uncachedIn + cacheRead + cacheCreate;
  const threshold = rate.long_context_threshold;
  const isAmbiguousBand0 =
    threshold && Number(threshold) > 0 && Number(threshold) !== 200_000 &&
    ((Number(threshold) < 200_000 && !turn.long_ctx_override) || (Number(threshold) > 200_000 && Boolean(turn.long_ctx_override)));
  if (turn._isRemoteRollup && isAmbiguousBand0 && turn.lc_custom_json) {
    const sub = parseRemoteTurnLcCustom(turn.lc_custom_json, Number(threshold));
    if (sub) {
      const thinkingOut0 = Math.max(0, Number(turn.thinking_out ?? turn.thinkingOut ?? 0));
      const totalOut0 = Math.max(0, Number(turn.total_out ?? turn.totalOut ?? 0));
      const visRaw0 = turn.visible_out ?? turn.visibleOut;
      const visibleOut0 = Math.max(0, visRaw0 !== undefined && visRaw0 !== null ? Number(visRaw0) : totalOut0 - thinkingOut0);
      const lUi = Math.min(uncachedIn, sub.ui);
      const lCr = Math.min(cacheRead, sub.cr);
      const lCc = Math.min(cacheCreate, sub.cc);
      const lTho = Math.min(thinkingOut0, sub.tho);
      const lVis = Math.min(visibleOut0, sub.vis);
      const lTot = Math.min(totalOut0, sub.tot);
      return (
        evalPartCost(rate, true, lUi, lCr, lCc, lTho, lVis, lTot).costUsd +
        evalPartCost(
          rate,
          false,
          Math.max(0, uncachedIn - lUi),
          Math.max(0, cacheRead - lCr),
          Math.max(0, cacheCreate - lCc),
          Math.max(0, thinkingOut0 - lTho),
          Math.max(0, visibleOut0 - lVis),
          Math.max(0, totalOut0 - lTot)
        ).costUsd
      );
    }
  }
  const longContext =
    turn.long_ctx_override !== undefined && turn.long_ctx_override !== null
      ? turn._isRemoteRollup
        ? resolveRemoteOverrideLongContext(turn, threshold)
        : Boolean(threshold && threshold > 0 && turn.long_ctx_override)
      : Boolean(threshold && threshold > 0 && promptTotal > threshold);

  const inRate = longContext && rate.input_above_per_1m != null ? rate.input_above_per_1m : rate.input_per_1m;
  const outRate = longContext && rate.output_above_per_1m != null ? rate.output_above_per_1m : rate.output_per_1m;
  const thinkRate =
    longContext && rate.thinking_above_per_1m != null
      ? rate.thinking_above_per_1m
      : rate.thinking_per_1m ?? outRate;
  const cacheReadRate =
    longContext && rate.cache_read_above_per_1m != null
      ? rate.cache_read_above_per_1m
      : rate.cache_read_per_1m ?? inRate;
  const cacheWriteRate =
    longContext && rate.cache_write_above_per_1m != null
      ? rate.cache_write_above_per_1m
      : rate.cache_write_per_1m ?? inRate;

  const thinkingOut = Math.max(0, Number(turn.thinking_out ?? turn.thinkingOut ?? 0));
  const totalOut = Math.max(0, Number(turn.total_out ?? turn.totalOut ?? 0));
  const visibleOutRaw = turn.visible_out ?? turn.visibleOut;
  const visibleOut = Math.max(
    0,
    visibleOutRaw !== undefined && visibleOutRaw !== null
      ? Number(visibleOutRaw)
      : totalOut - thinkingOut
  );

  const extraOut = Math.max(0, totalOut - (visibleOut + thinkingOut));
  const outCost = ((visibleOut + extraOut) * outRate + thinkingOut * thinkRate) / 1e6;
  return (
    (uncachedIn * inRate + cacheRead * cacheReadRate + cacheCreate * cacheWriteRate) / 1e6 +
    outCost
  );
}

/**
 * Build a pure-SQL per-turn `costUsd` expression for a bounded `[fromMs, toMs]` range
 * when every candidate model has a single constant effective rate across the range.
 * Returns `{ sql, params }` on success or `null` when any model crosses a date-slice
 * boundary (caller falls back to streaming JS `computeTurnCostUsd` Top-K selection).
 */
export function buildRangeTurnCostSql(
  pricingState,
  modelIds,
  fromMs,
  toMs,
  { tableAlias = 't', hasVisibleOut = true, hasNullTimestamp = false } = {}
) {
  if (!pricingState || !Array.isArray(modelIds) || modelIds.length === 0 || modelIds.length > 32) {
    return null;
  }
  const loMs = Number(fromMs);
  const hiMs = Number(toMs);
  const MAX_DATE_MS = 8.64e15;
  if (
    !Number.isFinite(loMs) ||
    !Number.isFinite(hiMs) ||
    hiMs < loMs ||
    Math.abs(loMs) > MAX_DATE_MS ||
    Math.abs(hiMs) > MAX_DATE_MS
  ) {
    return null;
  }

  const startDay = Math.floor(loMs / 86_400_000);
  const endDay = Math.floor(hiMs / 86_400_000);
  const startDateStr = new Date(startDay * 86_400_000).toISOString().slice(0, 10);
  const endDateStr = new Date(endDay * 86_400_000).toISOString().slice(0, 10);
  const nowMs = Date.now();
  const cache = getRateStateCache(pricingState);

  const uniqueCids = [...new Set(modelIds.filter((c) => typeof c === 'string' && c.length > 0))];
  if (pricingState.overrides?.unknown && !uniqueCids.includes('unknown')) {
    uniqueCids.push('unknown');
  }
  if (uniqueCids.length === 0 || uniqueCids.length > 32) return null;

  const a = tableAlias;
  const uIn = `MAX(0, COALESCE(${a}.uncached_in, 0))`;
  const cr = `MAX(0, COALESCE(${a}.cache_read, 0))`;
  const cc = `MAX(0, COALESCE(${a}.cache_create, 0))`;
  const th = `MAX(0, COALESCE(${a}.thinking_out, 0))`;
  const tot = `MAX(0, COALESCE(${a}.total_out, 0))`;
  const vis = hasVisibleOut
    ? `MAX(0, COALESCE(${a}.visible_out, ${tot} - ${th}))`
    : `MAX(0, ${tot} - ${th})`;
  const outNonThink = `(${vis} + MAX(0, ${tot} - (${vis} + ${th})))`;
  const tierCostSql = (inR, crR, cwR, outR, thR) =>
    `((CAST(${uIn} AS REAL) * ${inR} + CAST(${cr} AS REAL) * ${crR} + CAST(${cc} AS REAL) * ${cwR}) / 1000000.0 + (CAST(${outNonThink} AS REAL) * ${outR} + CAST(${th} AS REAL) * ${thR}) / 1000000.0)`;

  const whenClauses = [];
  const params = [];

  for (const cid of uniqueCids) {
    const target = pricingMatch(cid, pricingState)?.target;
    if (!target) continue;
    const hasOverride = Boolean(pricingState.overrides?.[target]);
    let rate;
    if (hasOverride) {
      rate = resolveRate(cid, hiMs, pricingState);
    } else {
      const remoteRateRaw = pricingState.remote?.models?.[target];
      if (remoteRateRaw && !remoteRateRaw.effective_from && !pricingState.remote?.fetchedAt) {
        return null;
      }
      const startRate = resolveRate(cid, loMs, pricingState);
      const endRate = resolveRate(cid, hiMs, pricingState);
      if (startRate !== endRate) return null;
      if (hasNullTimestamp && resolveRate(cid, nowMs, pricingState) !== startRate) return null;
      const slices = cache?.slicesByModel?.get(target) || [];
      for (const s of slices) {
        if (s.effective_from && s.effective_from > startDateStr && s.effective_from <= endDateStr) {
          return null;
        }
      }
      rate = startRate;
    }

    if (!rate) continue; // unpriced -> falls into ELSE 0.0

    const inBase = Number(rate.input_per_1m);
    const outBase = Number(rate.output_per_1m);
    const thBase = Number(rate.thinking_per_1m ?? outBase);
    const crBase = Number(rate.cache_read_per_1m ?? inBase);
    const cwBase = Number(rate.cache_write_per_1m ?? inBase);
    if (![inBase, outBase, thBase, crBase, cwBase].every(Number.isFinite)) return null;

    const threshold = rate.long_context_threshold;
    let expr;
    if (threshold != null && Number(threshold) > 0) {
      const thNum = Number(threshold);
      const inAbove = Number(rate.input_above_per_1m ?? inBase);
      const outAbove = Number(rate.output_above_per_1m ?? outBase);
      const thAbove = Number(rate.thinking_above_per_1m ?? (rate.thinking_per_1m ?? outAbove));
      const crAbove = Number(rate.cache_read_above_per_1m ?? (rate.cache_read_per_1m ?? inAbove));
      const cwAbove = Number(rate.cache_write_above_per_1m ?? (rate.cache_write_per_1m ?? inAbove));
      if (![thNum, inAbove, outAbove, thAbove, crAbove, cwAbove].every(Number.isFinite)) return null;
      expr = `(CASE WHEN (${uIn} + ${cr} + ${cc}) > ${thNum} THEN ${tierCostSql(inAbove, crAbove, cwAbove, outAbove, thAbove)} ELSE ${tierCostSql(inBase, crBase, cwBase, outBase, thBase)} END)`;
    } else {
      expr = tierCostSql(inBase, crBase, cwBase, outBase, thBase);
    }

    whenClauses.push(`WHEN ? THEN ${expr}`);
    params.push(cid);
  }

  if (whenClauses.length === 0) {
    return { sql: '0.0', params: [] };
  }

  return {
    sql: `(CASE COALESCE(NULLIF(${a}.canonical_model_id, ''), 'unknown') ${whenClauses.join(' ')} ELSE 0.0 END)`,
    params,
  };
}

/**
 * Calculate detailed per-bucket API-equivalent and list-price cost breakdown for one turn.
 */
export function calculateTurnCostBreakdown(turn, pricingState, { useListPrice = false } = {}) {
  const eff = resolveTurnEffectiveRates(turn, pricingState);
  if (!eff.rate) {
    return {
      canonicalId: eff.canonicalId,
      unpriced: true,
      longContext: false,
      isPromo: false,
      discountMultiplier: 1.0,
      inUsd: 0,
      cacheReadUsd: 0,
      cacheWriteUsd: 0,
      outUsd: 0,
      totalUsd: 0,
      listInUsd: 0,
      listCacheReadUsd: 0,
      listCacheWriteUsd: 0,
      listOutUsd: 0,
      listTotalUsd: 0,
    };
  }

  const thinkingOut = Math.max(0, Number(turn.thinking_out ?? turn.thinkingOut ?? 0));
  const totalOut = Math.max(0, Number(turn.total_out ?? turn.totalOut ?? 0));
  const visibleOutRaw = turn.visible_out ?? turn.visibleOut;
  const visibleOut = Math.max(
    0,
    visibleOutRaw !== undefined && visibleOutRaw !== null
      ? Number(visibleOutRaw)
      : totalOut - thinkingOut
  );

  const extraOut = Math.max(0, totalOut - (visibleOut + thinkingOut));

  let effInUsd;
  let effCacheReadUsd;
  let effCacheWriteUsd;
  let effOutUsd;
  let effLongContext = eff.longContext;

  const thr = eff.rate.long_context_threshold;
  const isAmbiguousBand =
    thr && Number(thr) > 0 && Number(thr) !== 200_000 &&
    ((Number(thr) < 200_000 && !turn.long_ctx_override) || (Number(thr) > 200_000 && Boolean(turn.long_ctx_override)));
  const sub = turn._isRemoteRollup && isAmbiguousBand && turn.lc_custom_json
    ? parseRemoteTurnLcCustom(turn.lc_custom_json, Number(thr))
    : null;

  if (sub) {
    const lUi = Math.min(eff.uncachedIn, sub.ui);
    const lCr = Math.min(eff.cacheRead, sub.cr);
    const lCc = Math.min(eff.cacheCreate, sub.cc);
    const lTho = Math.min(thinkingOut, sub.tho);
    const lVis = Math.min(visibleOut, sub.vis);
    const lTot = Math.min(totalOut, sub.tot);
    const lExtra = Math.max(0, lTot - (lVis + lTho));

    const sUi = Math.max(0, eff.uncachedIn - lUi);
    const sCr = Math.max(0, eff.cacheRead - lCr);
    const sCc = Math.max(0, eff.cacheCreate - lCc);
    const sTho = Math.max(0, thinkingOut - lTho);
    const sVis = Math.max(0, visibleOut - lVis);
    const sTot = Math.max(0, totalOut - lTot);
    const sExtra = Math.max(0, sTot - (sVis + sTho));

    const r = eff.rate;
    const lInR = r.input_above_per_1m != null ? r.input_above_per_1m : r.input_per_1m;
    const lOutR = r.output_above_per_1m != null ? r.output_above_per_1m : r.output_per_1m;
    const lThR = r.thinking_above_per_1m != null ? r.thinking_above_per_1m : r.thinking_per_1m ?? lOutR;
    const lCrR = r.cache_read_above_per_1m != null ? r.cache_read_above_per_1m : r.cache_read_per_1m ?? lInR;
    const lCwR = r.cache_write_above_per_1m != null ? r.cache_write_above_per_1m : r.cache_write_per_1m ?? lInR;

    const sInR = r.input_per_1m;
    const sOutR = r.output_per_1m;
    const sThR = r.thinking_per_1m ?? sOutR;
    const sCrR = r.cache_read_per_1m ?? sInR;
    const sCwR = r.cache_write_per_1m ?? sInR;

    effInUsd = (sUi * sInR + lUi * lInR) / 1e6;
    effCacheReadUsd = (sCr * sCrR + lCr * lCrR) / 1e6;
    effCacheWriteUsd = (sCc * sCwR + lCc * lCwR) / 1e6;
    effOutUsd = ((sVis + sExtra) * sOutR + sTho * sThR + (lVis + lExtra) * lOutR + lTho * lThR) / 1e6;
    effLongContext = lUi + lCr + lCc + lTot > 0;
  } else {
    effInUsd = (eff.uncachedIn * (eff.inRate ?? 0)) / 1e6;
    effCacheReadUsd = (eff.cacheRead * (eff.cacheReadRate ?? 0)) / 1e6;
    effCacheWriteUsd = (eff.cacheCreate * (eff.cacheWriteRate ?? 0)) / 1e6;
    effOutUsd = ((visibleOut + extraOut) * (eff.outRate ?? 0) + thinkingOut * (eff.thinkRate ?? 0)) / 1e6;
  }
  const effTotalUsd = effInUsd + effCacheReadUsd + effCacheWriteUsd + effOutUsd;

  const rawDm = Number(eff.rate.discount_multiplier);
  const discountMultiplier = Number.isFinite(rawDm) && rawDm > 0 && rawDm <= 1 ? rawDm : 1.0;
  const isPromo = discountMultiplier > 0 && discountMultiplier < 1;
  const listScale = isPromo ? 1 / discountMultiplier : 1.0;

  const listInUsd = effInUsd * listScale;
  const listCacheReadUsd = effCacheReadUsd * listScale;
  const listCacheWriteUsd = effCacheWriteUsd * listScale;
  const listOutUsd = effOutUsd * listScale;
  const listTotalUsd = effTotalUsd * listScale;

  return {
    canonicalId: eff.canonicalId,
    unpriced: false,
    longContext: effLongContext,
    isPromo,
    discountMultiplier,
    inUsd: useListPrice ? listInUsd : effInUsd,
    cacheReadUsd: useListPrice ? listCacheReadUsd : effCacheReadUsd,
    cacheWriteUsd: useListPrice ? listCacheWriteUsd : effCacheWriteUsd,
    outUsd: useListPrice ? listOutUsd : effOutUsd,
    totalUsd: useListPrice ? listTotalUsd : effTotalUsd,
    listInUsd,
    listCacheReadUsd,
    listCacheWriteUsd,
    listOutUsd,
    listTotalUsd,
  };
}

/**
 * Calculate excess API-equivalent cost caused by `wastedTokens` missing prompt cache,
 * respecting the turn's effective long-context tier.
 */
export function calcMissPenaltyUsd(turn, wastedTokens, state) {
  const wasted = Math.max(0, Number(wastedTokens || 0));
  if (wasted <= 0 || !state) return 0;
  const eff = resolveTurnEffectiveRates(turn, state);
  if (!eff.rate) return 0;
  const deltaPer1m = Math.max(0, (eff.inRate ?? 0) - (eff.cacheReadRate ?? 0));
  return (wasted * deltaPer1m) / 1e6;
}

/**
 * Collect every distinct positive `long_context_threshold` per canonical model across
 * overrides, bundled defaults (all date slices), and remote catalog entries.
 * Returned thresholds per model are strictly ascending.
 */
export function listLongContextThresholds(state) {
  const out = new Map();
  if (!state || typeof state !== 'object') return out;

  const pushThresh = (set, raw) => {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) set.add(n);
  };

  const allModelIds = new Set();
  for (const id of Object.keys(state.overrides || {})) allModelIds.add(id);
  for (const id of Object.keys(state.defaults?.models || {})) allModelIds.add(id);
  for (const id of Object.keys(state.remote?.models || {})) allModelIds.add(id);

  for (const id of pricingAliases(state).keys()) allModelIds.add(id);
  for (const id of state.observedModelIds || []) allModelIds.add(id);
  for (const id of state.dynamicEnumMap?.keys?.() || []) allModelIds.add(id);
  for (const rawId of allModelIds) {
    const id = pricingMatch(rawId, state)?.target;
    if (!id) continue;
    const vals = new Set();
    const ov = state.overrides?.[id];
    if (ov) {
      // Overrides short-circuit defaults/remote in resolveRate().
      pushThresh(vals, ov.long_context_threshold);
    } else {
      const defEntry = state.defaults?.models?.[id];
      if (defEntry && Array.isArray(defEntry.rates)) {
        for (const r of defEntry.rates) pushThresh(vals, r?.long_context_threshold);
      }
      const remEntry = state.remote?.models?.[id];
      if (remEntry) pushThresh(vals, remEntry.long_context_threshold);
    }
    if (vals.size > 0) {
      out.set(rawId, [...vals].sort((a, b) => a - b));
    }
  }
  return out;
}

/**
 * Build SQLite aggregation column expressions co-located with `calculateTurnCost` so
 * SQL pre-aggregation and per-turn JS pricing share one exact algebraic definition:
 * - Normalized model key: `COALESCE(NULLIF(canonical_model_id, ''), 'unknown')`
 * - Dynamic per-model long-context bands (0 when no model has positive thresholds)
 * - Exact row-level non-thinking output:
 *   `MAX(0, COALESCE(visible_out, 0), MAX(0, COALESCE(total_out, 0)) - MAX(0, COALESCE(thinking_out, 0)))`
 */
export function buildPricingBucketSql(
  state,
  { alias = '', hasVisibleOut = true, hasThinkingOut = true, includeRawTokens = false } = {}
) {
  const p = alias ? `${alias}.` : '';
  const modelKeySql = `COALESCE(NULLIF(${p}canonical_model_id, ''), 'unknown')`;
  const uiExpr = `MAX(0, COALESCE(${p}uncached_in, 0))`;
  const crExpr = `MAX(0, COALESCE(${p}cache_read, 0))`;
  const ccExpr = `MAX(0, COALESCE(${p}cache_create, 0))`;
  const promptTotalSql = `(${uiExpr} + ${crExpr} + ${ccExpr})`;

  const thresholdsByModel = listLongContextThresholds(state);
  let lcExprSql = '0';
  const lcParams = [];
  if (thresholdsByModel.size > 0) {
    const sortedEntries = [...thresholdsByModel.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const whenClauses = [];
    for (const [cid, arr] of sortedEntries) {
      lcParams.push(cid);
      const innerClauses = [];
      for (let i = arr.length - 1; i >= 0; i--) {
        lcParams.push(arr[i]);
        innerClauses.push(`WHEN ${promptTotalSql} > ? THEN ${i + 1}`);
      }
      whenClauses.push(`WHEN ? THEN (CASE ${innerClauses.join(' ')} ELSE 0 END)`);
    }
    lcExprSql = `(CASE ${modelKeySql} ${whenClauses.join(' ')} ELSE 0 END)`;
  }

  const thoExpr = hasThinkingOut ? `MAX(0, COALESCE(${p}thinking_out, 0))` : '0';
  const totExpr = `MAX(0, COALESCE(${p}total_out, 0))`;
  const nthoExpr = hasVisibleOut
    ? `MAX(0, COALESCE(${p}visible_out, 0), ${totExpr} - ${thoExpr})`
    : `MAX(0, ${totExpr} - ${thoExpr})`;

  const sumCols = [
    `SUM(${uiExpr}) AS ui`,
    `SUM(${crExpr}) AS cr`,
    `SUM(${ccExpr}) AS cc`,
    `SUM(${thoExpr}) AS tho`,
    `SUM(${nthoExpr}) AS ntho`,
    'COUNT(*) AS cnt',
  ];
  if (includeRawTokens) {
    sumCols.push(
      `SUM(COALESCE(${p}uncached_in, 0)) AS raw_ui`,
      `SUM(COALESCE(${p}cache_read, 0)) AS raw_cr`,
      `SUM(COALESCE(${p}cache_create, 0)) AS raw_cc`,
      `SUM(COALESCE(${p}total_out, 0)) AS raw_tot_out`
    );
  }

  return {
    modelKeySql,
    lcExprSql,
    lcParams,
    sumColsSql: sumCols.join(', '),
    thresholdsByModel,
  };
}

/**
 * Evaluate API-equivalent USD for a SQL-aggregated pricing bucket produced by `buildPricingBucketSql`.
 * Preserves exact `resolveRate()` day slicing (including 1970-01-01 `day_bucket === 0` via ts=1),
 * arbitrary integer/fractional `long_context_threshold` comparison, and unpriced handling.
 */
export function evaluatePricingBucketRow(row, state, thresholdsByModel = null) {
  const canonicalId = row?.cid || 'unknown';
  let tsMs;
  if (row?.day_bucket === null || row?.day_bucket === undefined) {
    tsMs = Date.now();
  } else {
    const dbkt = Number(row.day_bucket);
    if (!Number.isFinite(dbkt)) {
      tsMs = Date.now();
    } else if (dbkt === 0) {
      // Passing 0 to resolveRate() would fall back to Date.now(); ts=1 stays in UTC day 0 (1970-01-01).
      tsMs = 1;
    } else {
      tsMs = dbkt * 86_400_000;
    }
  }

  const rate = resolveRate(canonicalId, tsMs, state);
  if (!rate) {
    return {
      canonicalId,
      unpriced: true,
      longContext: false,
      costUsd: 0,
      pool: inferPool(canonicalId),
    };
  }

  const threshold = rate.long_context_threshold;
  const band = Number(row.lc_band || 0);
  const modelThresholds = thresholdsByModel?.get?.(canonicalId) ??
    thresholdsByModel?.get?.(pricingMatch(canonicalId, state)?.target);
  // Band `k > 0` means promptTotal strictly exceeded `modelThresholds[k - 1]`.
  // Since `threshold` is in `modelThresholds`, `modelThresholds[k - 1] >= threshold` iff `promptTotal > threshold`.
  const longContext = Boolean(
    threshold && threshold > 0 && band > 0 && modelThresholds && modelThresholds[band - 1] >= threshold
  );

  const inRate = longContext && rate.input_above_per_1m != null ? rate.input_above_per_1m : rate.input_per_1m;
  const outRate = longContext && rate.output_above_per_1m != null ? rate.output_above_per_1m : rate.output_per_1m;
  const thinkRate =
    longContext && rate.thinking_above_per_1m != null
      ? rate.thinking_above_per_1m
      : rate.thinking_per_1m ?? outRate;
  const cacheReadRate =
    longContext && rate.cache_read_above_per_1m != null
      ? rate.cache_read_above_per_1m
      : rate.cache_read_per_1m ?? inRate;
  const cacheWriteRate =
    longContext && rate.cache_write_above_per_1m != null
      ? rate.cache_write_above_per_1m
      : rate.cache_write_per_1m ?? inRate;

  const ui = Math.max(0, Number(row.ui || 0));
  const cr = Math.max(0, Number(row.cr || 0));
  const cc = Math.max(0, Number(row.cc || 0));
  const tho = Math.max(0, Number(row.tho || 0));
  const ntho = Math.max(0, Number(row.ntho || 0));

  const costUsd =
    (ui * (inRate ?? 0) +
      cr * (cacheReadRate ?? 0) +
      cc * (cacheWriteRate ?? 0) +
      ntho * (outRate ?? 0) +
      tho * (thinkRate ?? 0)) /
    1e6;

  return {
    canonicalId,
    unpriced: false,
    longContext,
    costUsd,
    pool: rate.pool || inferPool(canonicalId),
  };
}

function normalizeObservedSet(observedModelIds) {
  const out = new Set();
  if (!observedModelIds) return out;
  for (const id of observedModelIds) {
    const raw = String(id || '').trim();
    if (!raw) continue;
    const norm = normalizeModelId(raw);
    if (norm && norm !== 'unknown' && !norm.startsWith('model-')) {
      out.add(norm);
    }
    const slashIdx = raw.indexOf('/');
    if (slashIdx !== -1) {
      const stripped = normalizeModelId(raw.slice(slashIdx + 1));
      if (stripped && stripped !== 'unknown' && !stripped.startsWith('model-')) {
        out.add(stripped);
      }
    }
  }
  return out;
}

function buildCanonicalAliasLookup(defaults, overrides, observedSet) {
  const map = new Map();
  const register = (canonical) => {
    if (!canonical) return;
    const low = String(canonical).trim().toLowerCase();
    if (!low) return;
    map.set(low, low);
    const dashed = low.replace(/\./g, '-');
    if (dashed !== low && !map.has(dashed)) map.set(dashed, low);
  };
  for (const [canonical, entry] of Object.entries(defaults?.models || {})) {
    register(canonical);
    for (const a of entry?.aliases || []) {
      const al = String(a || '').trim().toLowerCase();
      if (al) map.set(al, canonical);
    }
  }
  for (const canonical of Object.keys(overrides || {})) register(canonical);
  for (const canonical of observedSet || []) register(canonical);
  for (const [alias, canonical] of Object.entries(ORCHESTRATOR_ALIASES)) {
    map.set(alias, canonical);
  }
  return map;
}

export function isRelevantPricingModel(canonicalId, defaults, overrides, observedSet = null) {
  if (!canonicalId || canonicalId === 'sample_spec' || canonicalId === 'unknown') return false;
  if (defaults?.models?.[canonicalId]) return true;
  if (overrides?.[canonicalId]) return true;
  if (observedSet?.has?.(canonicalId)) return true;
  if (EXCLUDED_NON_CHAT_RE.test(canonicalId)) return false;
  return RELEVANT_CHAT_FAMILY_RE.test(canonicalId);
}

export function listPricingModels(state, nowMs = Date.now(), { observedModelIds = null } = {}) {
  const dateStr = new Date(nowMs).toISOString().slice(0, 10);
  const observedSet = normalizeObservedSet(observedModelIds);
  const allIds = new Set([
    ...Object.keys(state.defaults?.models || {}),
    ...Object.keys(state.overrides || {}),
  ]);
  const aliasMap = pricingAliases(state);
  for (const remoteId of Object.keys(state.remote?.models || {})) {
    if (aliasMap.has(remoteId)) continue;
    if (isRelevantPricingModel(remoteId, state.defaults, state.overrides, observedSet)) {
      allIds.add(remoteId);
    }
  }

  for (const id of state.observedModelIds || observedModelIds || []) {
    if (!id || id === 'unknown') continue;
    const match = pricingMatch(id, state);
    if (match?.matchedBy !== 'alias') allIds.add(id);
  }

  const models = [];
  for (const canonicalId of [...allIds].sort()) {
    const rate = resolveRateWithMeta(canonicalId, nowMs, state) || {};
    models.push({
      canonicalId,
      pool: rate.pool || inferPool(canonicalId),
      source: rate.source || 'unpriced',
      autoMerged: Boolean(rate.autoMerged),
      matchedCanonicalId: rate.resolvedCanonicalId || null,
      matchedBy: rate.matchedBy || null,
      unpriced: !rate.source,
      effectiveFrom: rate.effective_from || dateStr,
      inputPer1m: rate.input_per_1m ?? 0,
      outputPer1m: rate.output_per_1m ?? 0,
      thinkingPer1m: rate.thinking_per_1m ?? rate.output_per_1m ?? 0,
      cacheReadPer1m: rate.cache_read_per_1m ?? 0,
      cacheWritePer1m: rate.cache_write_per_1m ?? 0,
      longContextThreshold: rate.long_context_threshold ?? null,
      inputAbovePer1m: rate.input_above_per_1m ?? null,
      outputAbovePer1m: rate.output_above_per_1m ?? null,
      cacheReadAbovePer1m: rate.cache_read_above_per_1m ?? null,
      discountMultiplier: rate.discount_multiplier ?? 1.0,
      promoLabel: rate.promo_label ?? null,
      notes: rate.notes || '',
    });
  }

  return {
    defaultsFile: DEFAULTS_FILE,
    overridesFile: '', // filled by caller with dataDir
    lastSyncedAt: state.remote?.fetchedAt || null,
    remoteTotalCount: state.remote?.remoteTotalCount ?? null,
    defaultAnchors:
      state.defaultAnchors ||
      state.defaults?.defaultAnchors || {
        gemini: 'gemini-4-neon',
        '3p': 'claude-opus-5-5',
      },
    models,
  };
}

function parsePositivePerToken(val) {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Number((n * 1e6).toFixed(6));
}

function resolveCanonicalRemoteKey(rawModelPart, aliasLookup) {
  const clean = String(rawModelPart || '').trim().toLowerCase();
  if (!clean || clean === 'sample_spec') return '';
  if (aliasLookup?.has(clean)) return aliasLookup.get(clean);
  const dashed = clean.replace(/\./g, '-');
  if (aliasLookup?.has(dashed)) return aliasLookup.get(dashed);
  // Preserve dots for Gemini & other models (e.g. gemini-2.5-pro); convert dots to hyphens for Claude.
  if (clean.startsWith('claude-')) return dashed;
  return clean;
}

function parseLiteLlmKey(rawKey, info, aliasLookup) {
  const key = String(rawKey || '').trim().toLowerCase();
  if (!key || key === 'sample_spec') return null;

  const provider = String(info?.litellm_provider || '').trim().toLowerCase();
  if (provider && LITELLM_BLOCKED_PROVIDERS.has(provider)) return null;
  if (provider.startsWith('vertex_ai') || provider.startsWith('bedrock') || provider.startsWith('azure')) {
    return null;
  }

  const slashIdx = key.indexOf('/');
  let rank = 3; // Bare direct key has highest priority
  let modelPart = key;
  if (slashIdx !== -1) {
    const prefix = key.slice(0, slashIdx);
    const rest = key.slice(slashIdx + 1);
    if (!LITELLM_DIRECT_PREFIXES.has(prefix) || rest.includes('/')) {
      return null;
    }
    rank = 2;
    modelPart = rest;
  }

  if (OPENROUTER_VARIANT_SUFFIX_RE.test(modelPart)) return null;
  const canonical = resolveCanonicalRemoteKey(modelPart, aliasLookup);
  if (!canonical) return null;
  return { canonical, rank };
}

function parseOpenRouterKey(rawId, aliasLookup) {
  const key = String(rawId || '').trim().toLowerCase();
  if (!key) return null;
  if (OPENROUTER_VARIANT_SUFFIX_RE.test(key)) return null;
  const slashIdx = key.indexOf('/');
  const modelPart = slashIdx !== -1 ? key.slice(slashIdx + 1) : key;
  if (!modelPart || modelPart.includes('/')) return null;
  const canonical = resolveCanonicalRemoteKey(modelPart, aliasLookup);
  if (!canonical) return null;
  return { canonical, rank: 1 };
}

export async function syncRemotePricing(dataDir, { observedModelIds = null, fetchImpl = fetch } = {}) {
  if (inflightSync) return inflightSync;
  inflightSync = (async () => {
    mkdirSync(dataDir, { recursive: true });
    const defaults = loadDefaults();
    const overridesRaw = readJsonCached(getOverridesPath(dataDir), null);
    const overrides = overridesRaw?.models && typeof overridesRaw.models === 'object' ? overridesRaw.models : {};
    const observedSet = normalizeObservedSet(observedModelIds);
    const aliasLookup = buildCanonicalAliasLookup(defaults, overrides, observedSet);

    const syncDateStr = new Date().toISOString().slice(0, 10);
    const merged = {};
    const mergedRanks = {};
    const errors = [];
    let litellmScanned = 0;
    let openrouterScanned = 0;
    let litellmKept = 0;
    let openrouterKept = 0;

    try {
      const resp = await fetchImpl(LITELLM_URL, { signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS) });
      if (!resp.ok) throw new Error(`LiteLLM HTTP ${resp.status}`);
      const json = await resp.json();
      for (const [key, info] of Object.entries(json || {})) {
        if (!info || typeof info !== 'object') continue;
        const in1m = parsePositivePerToken(info.input_cost_per_token);
        const out1m = parsePositivePerToken(info.output_cost_per_token);
        if (in1m === null && out1m === null) continue;
        litellmScanned++;

        const parsed = parseLiteLlmKey(key, info, aliasLookup);
        if (!parsed) continue;
        const { canonical, rank } = parsed;
        if (!isRelevantPricingModel(canonical, defaults, overrides, observedSet)) continue;
        if ((mergedRanks[canonical] || 0) > rank) continue;

        const cacheRead = parsePositivePerToken(info.cache_read_input_token_cost);
        const cacheWrite = parsePositivePerToken(info.cache_creation_input_token_cost);
        const inAbove = parsePositivePerToken(info.input_cost_per_token_above_200k_tokens);
        const outAbove = parsePositivePerToken(info.output_cost_per_token_above_200k_tokens);
        const crAbove = parsePositivePerToken(info.cache_read_input_token_cost_above_200k_tokens);

        const isNew = !merged[canonical];
        merged[canonical] = mergeRemoteEntryWithDefault(
          {
            pool: inferPool(canonical, key),
            effective_from: syncDateStr,
            input_per_1m: in1m ?? 0,
            output_per_1m: out1m ?? 0,
            thinking_per_1m: out1m ?? 0,
            cache_read_per_1m: cacheRead ?? 0,
            cache_write_per_1m: cacheWrite ?? 0,
            long_context_threshold: inAbove || outAbove ? 200000 : null,
            input_above_per_1m: inAbove,
            output_above_per_1m: outAbove,
            thinking_above_per_1m: outAbove,
            cache_read_above_per_1m: crAbove,
            cache_write_above_per_1m: null,
            notes: 'Synced from LiteLLM',
          },
          defaults?.models?.[canonical],
          syncDateStr
        );
        mergedRanks[canonical] = rank;
        if (isNew) litellmKept++;
      }
    } catch (err) {
      errors.push(`LiteLLM: ${err.message}`);
    }

    try {
      const resp = await fetchImpl(OPENROUTER_URL, { signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS) });
      if (!resp.ok) throw new Error(`OpenRouter HTTP ${resp.status}`);
      const json = await resp.json();
      for (const item of json?.data || []) {
        if (!item?.id || !item?.pricing) continue;
        const p = item.pricing;
        const in1m = parsePositivePerToken(p.prompt);
        const out1m = parsePositivePerToken(p.completion);
        if (in1m === null && out1m === null) continue;
        openrouterScanned++;

        const parsed = parseOpenRouterKey(item.id, aliasLookup);
        if (!parsed) continue;
        const { canonical, rank } = parsed;
        if (!isRelevantPricingModel(canonical, defaults, overrides, observedSet)) continue;

        // Prefer LiteLLM direct entry when already present; OpenRouter fills remaining models.
        if (!merged[canonical]) {
          const cacheRead = parsePositivePerToken(p.input_cache_read);
          const cacheWrite = parsePositivePerToken(p.input_cache_write);
          const reasoning = parsePositivePerToken(p.internal_reasoning);
          merged[canonical] = mergeRemoteEntryWithDefault(
            {
              pool: inferPool(canonical, item.id),
              effective_from: syncDateStr,
              input_per_1m: in1m ?? 0,
              output_per_1m: out1m ?? 0,
              thinking_per_1m: reasoning ?? out1m ?? 0,
              cache_read_per_1m: cacheRead ?? 0,
              cache_write_per_1m: cacheWrite ?? 0,
              long_context_threshold: null,
              input_above_per_1m: null,
              output_above_per_1m: null,
              thinking_above_per_1m: null,
              cache_read_above_per_1m: null,
              cache_write_above_per_1m: null,
              notes: 'Synced from OpenRouter',
            },
            defaults?.models?.[canonical],
            syncDateStr
          );
          mergedRanks[canonical] = rank;
          openrouterKept++;
        }
      }
    } catch (err) {
      errors.push(`OpenRouter: ${err.message}`);
    }

    const fetchedAt = Date.now();
    const matchedCount = Object.keys(merged).length;
    const remoteTotalCount = litellmScanned + openrouterScanned;

    if (matchedCount > 0) {
      writeJsonAtomic(
        getRemoteCachePath(dataDir),
        {
          cacheVersion: REMOTE_CACHE_VERSION,
          fetchedAt,
          remoteTotalCount,
          matchedCount,
          sources: {
            litellmScanned,
            openrouterScanned,
            litellmCount: litellmKept,
            openrouterCount: openrouterKept,
          },
          models: merged,
        },
        false
      );
      return {
        ok: true,
        syncedAt: fetchedAt,
        matchedCount,
        remoteTotalCount,
        error: errors.length > 0 ? errors.join('; ') : undefined,
      };
    }

    return {
      ok: false,
      syncedAt: null,
      matchedCount: 0,
      remoteTotalCount,
      error: errors.join('; ') || 'No remote pricing models fetched',
    };
  })().finally(() => {
    inflightSync = null;
  });

  return inflightSync;
}

export function maybeAutoSync(dataDir, autoSyncEnabled, getObservedModelIds = null) {
  if (!autoSyncEnabled || inflightSync) return;
  const cache = readJsonCached(getRemoteCachePath(dataDir), null);
  const age = cache?.fetchedAt ? Date.now() - cache.fetchedAt : Infinity;
  if (age > REMOTE_TTL_MS) {
    // Lazily query observed models only when a 24h sync is actually due.
    let observedModelIds = null;
    try {
      observedModelIds = typeof getObservedModelIds === 'function' ? getObservedModelIds() : getObservedModelIds;
    } catch {
      observedModelIds = null;
    }
    syncRemotePricing(dataDir, { observedModelIds }).catch(() => {});
  }
}
