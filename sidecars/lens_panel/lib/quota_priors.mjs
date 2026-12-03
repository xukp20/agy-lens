/**
 * Tier Priors Registry & Hardened Read-Only GitHub Sync for AGY Lens (v1.15.0).
 *
 * Precedence: user overrides > valid remote cache > bundled defaults.
 * Zero runtime dependencies; strict schema whitelist, numeric clamping,
 * prototype-pollution protection, and no-redirect <32KB HTTPS sync.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDefaults, writeJsonAtomic } from './pricing.mjs';
import { VALID_ACCOUNT_TIERS, normalizeAccountTier } from './accounts.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const BUNDLED_PRIORS_FILE = join(__dirname, '..', 'data', 'quota_tier_priors.json');
export const REMOTE_PRIORS_URL =
  'https://raw.githubusercontent.com/xukp20/agy-lens/main/sidecars/lens_panel/data/quota_tier_priors.json';
export const ALLOWED_REMOTE_HOSTS = new Set(['raw.githubusercontent.com']);
export const MAX_REMOTE_BYTES = 32768;
export const REMOTE_PRIORS_FILENAME = 'quota_tier_priors_remote.json';
export const PRIOR_OVERRIDES_FILENAME = 'quota_prior_overrides.json';

export const PRIOR_POOLS = ['gemini', '3p'];
export const PRIOR_ENTRY_KEYS = ['7d', '5h', 'ratio7dTo5h'];
export const PRIOR_BOUNDS = {
  poolUsd: [1, 100000],
  ratio: [1.0, 20.0],
  logSd: [0.1, 2.0],
};

const VALID_TIER_SET = new Set(VALID_ACCOUNT_TIERS);
const VALID_POOL_SET = new Set(PRIOR_POOLS);
const VALID_ENTRY_SET = new Set(PRIOR_ENTRY_KEYS);
const TOP_LEVEL_KEYS = new Set(['schemaVersion', 'updatedAt', 'pricingVersion', 'sourceNote', 'tiers']);
const WINDOW_ENTRY_KEYS = new Set(['usd', 'rangeUsd', 'logSd']);
const RATIO_ENTRY_KEYS = new Set(['value', 'range', 'logSd']);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let cachedBundledPriors = null;

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function hasDangerousKeysDeep(val, depth = 0) {
  if (depth > 16) return true;
  if (!val || typeof val !== 'object') return false;
  if (Array.isArray(val)) {
    for (const item of val) {
      if (hasDangerousKeysDeep(item, depth + 1)) return true;
    }
    return false;
  }
  for (const key of Object.getOwnPropertyNames(val)) {
    if (DANGEROUS_KEYS.has(key)) return true;
    if (hasDangerousKeysDeep(val[key], depth + 1)) return true;
  }
  return false;
}

function roundNum(val, decimals = 4) {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function emptyPoolPriors() {
  return { '7d': null, '5h': null, ratio7dTo5h: null };
}

function emptyTiersMap() {
  const tiers = {};
  for (const t of VALID_ACCOUNT_TIERS) {
    tiers[t] = {
      gemini: emptyPoolPriors(),
      '3p': emptyPoolPriors(),
    };
  }
  return tiers;
}

function cloneEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if ('usd' in entry) {
    return {
      usd: entry.usd,
      rangeUsd: Array.isArray(entry.rangeUsd) ? [...entry.rangeUsd] : [entry.usd, entry.usd],
      logSd: entry.logSd,
    };
  }
  if ('value' in entry) {
    return {
      value: entry.value,
      range: Array.isArray(entry.range) ? [...entry.range] : [entry.value, entry.value],
      logSd: entry.logSd,
    };
  }
  return null;
}

function validatePriorEntry(raw, kind, { allowPartial = false, fallbackLogSd = 0.45 } = {}) {
  if (raw === null) return { ok: true, value: null, clamped: false };
  if (!isPlainObject(raw)) {
    return { ok: false, error: `Expected object or null for ${kind} entry` };
  }
  const allowedKeys = kind === 'ratio' ? RATIO_ENTRY_KEYS : WINDOW_ENTRY_KEYS;
  for (const k of Object.getOwnPropertyNames(raw)) {
    if (DANGEROUS_KEYS.has(k) || !allowedKeys.has(k)) {
      return { ok: false, error: `Unknown or disallowed field "${k}" in ${kind} entry` };
    }
  }

  const mainKey = kind === 'ratio' ? 'value' : 'usd';
  const rangeKey = kind === 'ratio' ? 'range' : 'rangeUsd';
  const [minMain, maxMain] = kind === 'ratio' ? PRIOR_BOUNDS.ratio : PRIOR_BOUNDS.poolUsd;
  const [minSd, maxSd] = PRIOR_BOUNDS.logSd;

  const rawMain = raw[mainKey];
  if (typeof rawMain !== 'number' || !Number.isFinite(rawMain) || rawMain <= 0) {
    return { ok: false, error: `Invalid ${mainKey} in ${kind} entry (expected positive finite number)` };
  }

  let clamped = false;
  const clampedMain = roundNum(clamp(rawMain, minMain, maxMain), kind === 'ratio' ? 4 : 2);
  if (clampedMain !== roundNum(rawMain, kind === 'ratio' ? 4 : 2)) clamped = true;

  let rawSd = raw.logSd;
  if (rawSd === undefined) {
    if (!allowPartial) {
      return { ok: false, error: `Missing logSd in ${kind} entry` };
    }
    rawSd = fallbackLogSd;
  }
  if (typeof rawSd !== 'number' || !Number.isFinite(rawSd) || rawSd <= 0) {
    return { ok: false, error: `Invalid logSd in ${kind} entry (expected positive finite number)` };
  }
  const clampedSd = roundNum(clamp(rawSd, minSd, maxSd), 4);
  if (clampedSd !== roundNum(rawSd, 4)) clamped = true;

  let cleanRange;
  if (raw[rangeKey] === undefined || raw[rangeKey] === null) {
    cleanRange = [clampedMain, clampedMain];
  } else {
    const r = raw[rangeKey];
    if (!Array.isArray(r) || r.length !== 2) {
      return { ok: false, error: `Invalid ${rangeKey} in ${kind} entry (expected 2-element array)` };
    }
    if (
      typeof r[0] !== 'number' ||
      !Number.isFinite(r[0]) ||
      r[0] <= 0 ||
      typeof r[1] !== 'number' ||
      !Number.isFinite(r[1]) ||
      r[1] <= 0
    ) {
      return { ok: false, error: `Invalid numeric bounds in ${rangeKey}` };
    }
    const lo = roundNum(clamp(r[0], minMain, maxMain), kind === 'ratio' ? 4 : 2);
    const hi = roundNum(clamp(r[1], minMain, maxMain), kind === 'ratio' ? 4 : 2);
    if (lo !== roundNum(r[0], kind === 'ratio' ? 4 : 2) || hi !== roundNum(r[1], kind === 'ratio' ? 4 : 2)) {
      clamped = true;
    }
    cleanRange = lo <= hi ? [lo, hi] : [hi, lo];
  }

  if (kind === 'ratio') {
    return {
      ok: true,
      value: { value: clampedMain, range: cleanRange, logSd: clampedSd },
      clamped,
    };
  }
  return {
    ok: true,
    value: { usd: clampedMain, rangeUsd: cleanRange, logSd: clampedSd },
    clamped,
  };
}

/**
 * Strictly validate and normalize a tier priors registry payload.
 * Rejects unknown fields, prototype-pollution keys, non-positive values,
 * and clamps numeric fields to safe bounds.
 */
export function validateTierPriorsPayload(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Tier priors payload must be a plain JSON object' };
  }
  if (hasDangerousKeysDeep(raw)) {
    return { ok: false, error: 'Disallowed prototype-pollution key detected in tier priors payload' };
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      return { ok: false, error: `Unknown top-level field "${key}"` };
    }
  }
  if (Number(raw.schemaVersion) !== 1) {
    return { ok: false, error: `Unsupported schemaVersion: ${raw.schemaVersion}` };
  }
  if (typeof raw.updatedAt !== 'string' || !raw.updatedAt.trim()) {
    return { ok: false, error: 'Missing or invalid updatedAt string' };
  }
  if (typeof raw.pricingVersion !== 'string' || !raw.pricingVersion.trim()) {
    return { ok: false, error: 'Missing or invalid pricingVersion string' };
  }
  if (raw.sourceNote !== undefined && typeof raw.sourceNote !== 'string') {
    return { ok: false, error: 'Invalid sourceNote (expected string)' };
  }
  if (!isPlainObject(raw.tiers)) {
    return { ok: false, error: 'Missing or invalid tiers object' };
  }

  let clamped = false;
  const cleanTiers = emptyTiersMap();

  for (const tierKey of Object.getOwnPropertyNames(raw.tiers)) {
    if (!VALID_TIER_SET.has(tierKey)) {
      return { ok: false, error: `Unknown tier "${tierKey}"` };
    }
    const rawTierObj = raw.tiers[tierKey];
    if (rawTierObj === null) continue;
    if (!isPlainObject(rawTierObj)) {
      return { ok: false, error: `Tier "${tierKey}" must be an object or null` };
    }
    for (const poolKey of Object.getOwnPropertyNames(rawTierObj)) {
      if (!VALID_POOL_SET.has(poolKey)) {
        return { ok: false, error: `Unknown pool "${poolKey}" in tier "${tierKey}"` };
      }
      const rawPoolObj = rawTierObj[poolKey];
      if (rawPoolObj === null) {
        cleanTiers[tierKey][poolKey] = emptyPoolPriors();
        continue;
      }
      if (!isPlainObject(rawPoolObj)) {
        return { ok: false, error: `Pool "${tierKey}.${poolKey}" must be an object or null` };
      }
      for (const entryKey of Object.getOwnPropertyNames(rawPoolObj)) {
        if (!VALID_ENTRY_SET.has(entryKey)) {
          return { ok: false, error: `Unknown entry "${entryKey}" in "${tierKey}.${poolKey}"` };
        }
        const kind = entryKey === 'ratio7dTo5h' ? 'ratio' : 'window';
        const res = validatePriorEntry(rawPoolObj[entryKey], kind);
        if (!res.ok) {
          return { ok: false, error: `${tierKey}.${poolKey}.${entryKey}: ${res.error}` };
        }
        if (res.clamped) clamped = true;
        cleanTiers[tierKey][poolKey][entryKey] = res.value;
      }
    }
  }

  return {
    ok: true,
    clamped,
    data: {
      schemaVersion: 1,
      updatedAt: raw.updatedAt.trim().slice(0, 64),
      pricingVersion: raw.pricingVersion.trim().slice(0, 64),
      sourceNote: typeof raw.sourceNote === 'string' ? raw.sourceNote.trim().slice(0, 500) : '',
      tiers: cleanTiers,
    },
  };
}

export function getCurrentPricingVersion(defaults = null) {
  const def = defaults || loadDefaults();
  if (typeof def?.pricingVersion === 'string' && def.pricingVersion.trim()) {
    return def.pricingVersion.trim();
  }
  if (typeof def?.version === 'string' && def.version.trim()) {
    return def.version.trim();
  }
  if (typeof def?.updatedAt === 'string' && def.updatedAt.trim()) {
    return def.updatedAt.trim();
  }
  let maxEff = '';
  for (const m of Object.values(def?.models || {})) {
    for (const r of m?.rates || []) {
      if (typeof r?.effective_from === 'string' && r.effective_from > maxEff) {
        maxEff = r.effective_from;
      }
    }
  }
  return `schema${def?.schemaVersion || 1}:${maxEff || 'unknown'}`;
}

export function loadBundledTierPriors() {
  if (!cachedBundledPriors) {
    const raw = JSON.parse(readFileSync(BUNDLED_PRIORS_FILE, 'utf-8'));
    const valid = validateTierPriorsPayload(raw);
    if (!valid.ok) {
      throw new Error(`Invalid bundled quota_tier_priors.json: ${valid.error}`);
    }
    cachedBundledPriors = valid.data;
  }
  return structuredClone(cachedBundledPriors);
}

export function getRemoteTierPriorsPath(dataDir) {
  return join(dataDir, REMOTE_PRIORS_FILENAME);
}

export function getTierPriorOverridesPath(dataDir) {
  return join(dataDir, PRIOR_OVERRIDES_FILENAME);
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (hasDangerousKeysDeep(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function loadValidRemoteCache(dataDir) {
  if (!dataDir) return null;
  const raw = readJsonSafe(getRemoteTierPriorsPath(dataDir));
  if (!isPlainObject(raw)) return null;
  const candidate = isPlainObject(raw.priors) ? raw.priors : raw;
  const valid = validateTierPriorsPayload(candidate);
  if (!valid.ok) return null;
  return {
    priors: valid.data,
    syncedAt: Number.isFinite(Number(raw.syncedAt)) ? Number(raw.syncedAt) : null,
  };
}

function validateOverridesMap(raw) {
  if (!isPlainObject(raw) || hasDangerousKeysDeep(raw)) {
    return { ok: false, error: 'Overrides payload must be a plain object' };
  }
  const hasTiersWrapper = 'tiers' in raw;
  if (hasTiersWrapper) {
    for (const k of Object.getOwnPropertyNames(raw)) {
      if (k !== 'schemaVersion' && k !== 'updatedAt' && k !== 'tiers') {
        return { ok: false, error: `Unknown field "${k}" in overrides` };
      }
    }
  }
  const sourceTiers = hasTiersWrapper ? raw.tiers : raw;
  if (!isPlainObject(sourceTiers)) {
    return { ok: false, error: 'Overrides tiers must be a plain object' };
  }

  const cleanTiers = {};
  for (const tierKey of Object.getOwnPropertyNames(sourceTiers)) {
    if (!VALID_TIER_SET.has(tierKey)) {
      return { ok: false, error: `Unknown tier "${tierKey}" in overrides` };
    }
    const rawTier = sourceTiers[tierKey];
    if (rawTier === null) {
      cleanTiers[tierKey] = null;
      continue;
    }
    if (!isPlainObject(rawTier)) {
      return { ok: false, error: `Override tier "${tierKey}" must be an object or null` };
    }
    cleanTiers[tierKey] = {};
    for (const poolKey of Object.getOwnPropertyNames(rawTier)) {
      if (!VALID_POOL_SET.has(poolKey)) {
        return { ok: false, error: `Unknown pool "${poolKey}" in override tier "${tierKey}"` };
      }
      const rawPool = rawTier[poolKey];
      if (rawPool === null) {
        cleanTiers[tierKey][poolKey] = null;
        continue;
      }
      if (!isPlainObject(rawPool)) {
        return { ok: false, error: `Override pool "${tierKey}.${poolKey}" must be an object or null` };
      }
      cleanTiers[tierKey][poolKey] = {};
      for (const entryKey of Object.getOwnPropertyNames(rawPool)) {
        if (!VALID_ENTRY_SET.has(entryKey)) {
          return { ok: false, error: `Unknown entry "${entryKey}" in "${tierKey}.${poolKey}"` };
        }
        const kind = entryKey === 'ratio7dTo5h' ? 'ratio' : 'window';
        const fallbackSd = kind === 'ratio' ? 0.3 : 0.5;
        const res = validatePriorEntry(rawPool[entryKey], kind, {
          allowPartial: true,
          fallbackLogSd: fallbackSd,
        });
        if (!res.ok) {
          return { ok: false, error: `${tierKey}.${poolKey}.${entryKey}: ${res.error}` };
        }
        cleanTiers[tierKey][poolKey][entryKey] = res.value;
      }
    }
  }
  return {
    ok: true,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    tiers: cleanTiers,
  };
}

function loadOverrides(dataDir) {
  if (!dataDir) return { tiers: {}, updatedAt: null };
  const raw = readJsonSafe(getTierPriorOverridesPath(dataDir));
  if (!raw) return { tiers: {}, updatedAt: null };
  const valid = validateOverridesMap(raw);
  if (!valid.ok) return { tiers: {}, updatedAt: null };
  return { tiers: valid.tiers, updatedAt: valid.updatedAt };
}

/**
 * Resolve effective tier priors with strict precedence:
 *   user overrides > valid remote cache > bundled defaults.
 */
export function getEffectiveTierPriors(dataDir = null) {
  const bundled = loadBundledTierPriors();
  const remote = loadValidRemoteCache(dataDir);
  const overrides = loadOverrides(dataDir);

  const base = remote ? remote.priors : bundled;
  const baseSource = remote ? 'remote' : 'bundled';
  const mergedTiers = emptyTiersMap();
  const entrySources = {};
  let overrideCount = 0;

  for (const tier of VALID_ACCOUNT_TIERS) {
    entrySources[tier] = { gemini: {}, '3p': {} };
    const ovTier = overrides.tiers[tier];
    for (const pool of PRIOR_POOLS) {
      const ovPool = ovTier && typeof ovTier === 'object' ? ovTier[pool] : undefined;
      for (const entryKey of PRIOR_ENTRY_KEYS) {
        const bundledVal = bundled.tiers?.[tier]?.[pool]?.[entryKey] ?? null;
        const remoteVal = remote?.priors?.tiers?.[tier]?.[pool]?.[entryKey] ?? null;
        const baseVal = remote ? remoteVal : bundledVal;
        const ovVal =
          ovPool && typeof ovPool === 'object' && Object.prototype.hasOwnProperty.call(ovPool, entryKey)
            ? ovPool[entryKey]
            : undefined;

        if (ovVal !== undefined && ovVal !== null) {
          mergedTiers[tier][pool][entryKey] = cloneEntry(ovVal);
          entrySources[tier][pool][entryKey] = 'override';
          overrideCount++;
        } else {
          mergedTiers[tier][pool][entryKey] = cloneEntry(baseVal);
          entrySources[tier][pool][entryKey] = remote ? 'remote' : 'bundled';
        }
      }
    }
  }

  const currentPricingVersion = getCurrentPricingVersion();
  const pricingVersion = base.pricingVersion || bundled.pricingVersion;
  const pricingMismatch = Boolean(
    pricingVersion && currentPricingVersion && pricingVersion !== currentPricingVersion
  );

  return {
    schemaVersion: 1,
    updatedAt: base.updatedAt,
    pricingVersion,
    currentPricingVersion,
    pricingMismatch,
    sourceNote: base.sourceNote,
    source: overrideCount > 0 ? 'override' : baseSource,
    baseSource,
    hasRemoteCache: Boolean(remote),
    remoteSyncedAt: remote?.syncedAt ?? null,
    hasOverrides: overrideCount > 0,
    overrideCount,
    overrideUpdatedAt: overrides.updatedAt ?? null,
    tiers: mergedTiers,
    entrySources,
  };
}

export function getTierPriorFor(dataDir, tier, pool) {
  const normTier = normalizeAccountTier(tier);
  const normPool = pool === '3p' ? '3p' : 'gemini';
  const eff = getEffectiveTierPriors(dataDir);
  const poolObj = eff.tiers?.[normTier]?.[normPool] || emptyPoolPriors();
  return {
    tier: normTier,
    pool: normPool,
    '7d': cloneEntry(poolObj['7d']),
    '5h': cloneEntry(poolObj['5h']),
    ratio7dTo5h: cloneEntry(poolObj.ratio7dTo5h),
    pricingVersion: eff.pricingVersion,
    currentPricingVersion: eff.currentPricingVersion,
    pricingMismatch: eff.pricingMismatch,
    source: eff.source,
    entrySources: eff.entrySources?.[normTier]?.[normPool] || {},
  };
}

/**
 * Save partial or full tier prior overrides atomically.
 * Setting an entry to `null` deletes that entry's override so it falls back to remote/bundled.
 */
export function saveTierPriorOverrides(dataDir, overridesPayload) {
  if (!dataDir) throw new Error('dataDir is required');
  const valid = validateOverridesMap(overridesPayload);
  if (!valid.ok) {
    throw new Error(valid.error);
  }
  const existing = loadOverrides(dataDir).tiers;
  const nextTiers = structuredClone(existing);

  for (const [tierKey, tierPatch] of Object.entries(valid.tiers)) {
    if (tierPatch === null) {
      delete nextTiers[tierKey];
      continue;
    }
    if (!nextTiers[tierKey] || typeof nextTiers[tierKey] !== 'object') {
      nextTiers[tierKey] = {};
    }
    for (const [poolKey, poolPatch] of Object.entries(tierPatch)) {
      if (poolPatch === null) {
        delete nextTiers[tierKey][poolKey];
        continue;
      }
      if (!nextTiers[tierKey][poolKey] || typeof nextTiers[tierKey][poolKey] !== 'object') {
        nextTiers[tierKey][poolKey] = {};
      }
      for (const [entryKey, entryVal] of Object.entries(poolPatch)) {
        if (entryVal === null) {
          delete nextTiers[tierKey][poolKey][entryKey];
        } else {
          nextTiers[tierKey][poolKey][entryKey] = cloneEntry(entryVal);
        }
      }
      if (Object.keys(nextTiers[tierKey][poolKey]).length === 0) {
        delete nextTiers[tierKey][poolKey];
      }
    }
    if (Object.keys(nextTiers[tierKey]).length === 0) {
      delete nextTiers[tierKey];
    }
  }

  mkdirSync(dataDir, { recursive: true });
  const filePath = getTierPriorOverridesPath(dataDir);
  if (Object.keys(nextTiers).length === 0) {
    try {
      unlinkSync(filePath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  } else {
    writeJsonAtomic(
      filePath,
      {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        tiers: nextTiers,
      },
      true
    );
  }
  return getEffectiveTierPriors(dataDir);
}

export function resetTierPriorOverrides(dataDir) {
  if (!dataDir) return getEffectiveTierPriors(null);
  const filePath = getTierPriorOverridesPath(dataDir);
  try {
    unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  return getEffectiveTierPriors(dataDir);
}

function assertAllowedRemoteUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error('Invalid remote URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Disallowed URL protocol: ${parsed.protocol}`);
  }
  if (!ALLOWED_REMOTE_HOSTS.has(parsed.hostname)) {
    throw new Error(`Disallowed remote host: ${parsed.hostname}`);
  }
  return parsed;
}

async function readResponseTextBounded(res, maxBytes = MAX_REMOTE_BYTES) {
  const cl = res.headers?.get?.('content-length');
  if (cl !== null && cl !== undefined && cl !== '') {
    const n = Number(cl);
    if (Number.isFinite(n) && n >= maxBytes) {
      const err = new Error(`Remote payload Content-Length ${n} exceeds strict <${maxBytes} byte limit`);
      err.code = 'payload_too_large';
      throw err;
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total >= maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          const err = new Error(`Remote payload exceeds strict <${maxBytes} byte limit`);
          err.code = 'payload_too_large';
          throw err;
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    return Buffer.concat(chunks).toString('utf-8');
  }
  let text;
  if (typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength >= maxBytes) {
      const err = new Error(`Remote payload ${buf.byteLength} bytes exceeds strict <${maxBytes} byte limit`);
      err.code = 'payload_too_large';
      throw err;
    }
    text = buf.toString('utf-8');
  } else if (typeof res.text === 'function') {
    text = await res.text();
    const byteLen = Buffer.byteLength(String(text || ''), 'utf-8');
    if (byteLen >= maxBytes) {
      const err = new Error(`Remote payload ${byteLen} bytes exceeds strict <${maxBytes} byte limit`);
      err.code = 'payload_too_large';
      throw err;
    }
  } else if (typeof res.json === 'function') {
    const obj = await res.json();
    text = JSON.stringify(obj);
    const byteLen = Buffer.byteLength(text, 'utf-8');
    if (byteLen >= maxBytes) {
      const err = new Error(`Remote payload ${byteLen} bytes exceeds strict <${maxBytes} byte limit`);
      err.code = 'payload_too_large';
      throw err;
    }
  } else {
    throw new Error('Response object has no readable body method');
  }
  return text;
}

/**
 * Hardened read-only sync from fixed GitHub raw URL:
 * - Hardcoded HTTPS URL on allowlisted host (`raw.githubusercontent.com`)
 * - `redirect: 'error'` + explicit redirect response rejection
 * - Strict payload size < 32768 bytes
 * - Strict schema whitelist, prototype-pollution guard, and numeric clamping
 * - Any failure preserves previous valid remote cache / bundled fallback
 */
export async function syncTierPriorsFromGitHub(dataDir, { fetchFn = null, fetchImpl = null, timeoutMs = 8000 } = {}) {
  const fetcher = fetchFn || fetchImpl || globalThis.fetch;
  if (typeof fetcher !== 'function') {
    return {
      ok: false,
      code: 'no_fetch',
      error: 'Fetch API is unavailable',
      priors: getEffectiveTierPriors(dataDir),
    };
  }

  try {
    assertAllowedRemoteUrl(REMOTE_PRIORS_URL);
    const res = await fetcher(REMOTE_PRIORS_URL, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.max(100, Number(timeoutMs) || 8000)),
    });

    if (!res) {
      throw Object.assign(new Error('Empty response from remote priors sync'), { code: 'empty_response' });
    }
    if (res.redirected === true || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw Object.assign(new Error('Redirects are strictly rejected during tier priors sync'), {
        code: 'redirect_rejected',
      });
    }
    if (typeof res.url === 'string' && res.url) {
      assertAllowedRemoteUrl(res.url);
    }
    if (!res.ok) {
      throw Object.assign(new Error(`HTTP ${res.status} fetching tier priors`), {
        code: 'http_error',
      });
    }

    const rawText = await readResponseTextBounded(res, MAX_REMOTE_BYTES);
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw Object.assign(new Error('Invalid JSON in remote tier priors payload'), {
        code: 'invalid_json',
      });
    }

    const valid = validateTierPriorsPayload(parsed);
    if (!valid.ok) {
      throw Object.assign(new Error(valid.error), { code: 'schema_rejected' });
    }

    const syncedAt = Date.now();
    if (dataDir) {
      mkdirSync(dataDir, { recursive: true });
      writeJsonAtomic(
        getRemoteTierPriorsPath(dataDir),
        {
          cacheSchemaVersion: 1,
          syncedAt,
          sourceUrl: REMOTE_PRIORS_URL,
          priors: valid.data,
        },
        true
      );
    }

    return {
      ok: true,
      syncedAt,
      clamped: valid.clamped,
      priors: getEffectiveTierPriors(dataDir),
    };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || 'sync_failed',
      error: err?.message || 'Failed to sync tier priors',
      priors: getEffectiveTierPriors(dataDir),
    };
  }
}
