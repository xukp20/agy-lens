/**
 * Collapsed Hierarchical Log-Space Quota Estimator for AGY Lens (v1.15.0).
 *
 * Implements collapsed-layer shared variance in log-space (`θ = ln(P)`):
 * - L0: current-cycle measurement from `quota.mjs`
 * - L1: collapsed same-account archived `ok` history with shared `σ_drift²` added ONCE
 *       (5h daily effective sample cap <= 1.5/day; archive-time variance-aware regime-shift check;
 *        hard cutoff on `max(tierChangedAt, lastOfficialResetBoundaryIfPricingChanged)`)
 * - L2: opt-in same-tier cross-account pooling (default OFF) with shared `σ_between²` added ONCE
 * - L3: tier benchmark weak prior from `quota_priors.mjs` (strictly skipped when `null`)
 * - Marginal-only mutually-exclusive one-way cross-window linking (`5h->7d` OR `7d->5h`, never iterative)
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from './pricing.mjs';
import { normalizeAccountTier } from './accounts.mjs';
import { getTierPriorFor } from './quota_priors.mjs';

export const QUOTA_ESTIMATION_SETTINGS_FILENAME = 'quota_estimation_settings.json';
export const DEFAULT_QUOTA_ESTIMATION_SETTINGS = {
  mode: 'hierarchical',
  useHistory: true,
  useCrossWindow: true,
  useCrossAccount: false,
  useTierPriors: true,
};

const DAY_MS = 86_400_000;
export const HIERARCHY_CONSTANTS = {
  HALF_LIFE_7D_MS: 7 * DAY_MS,
  HALF_LIFE_5H_MS: 2.5 * DAY_MS,
  HALF_LIFE_RATIO_MS: 12 * DAY_MS,
  SIGMA_DRIFT_7D: 0.16,
  SIGMA_DRIFT_5H: 0.22,
  SIGMA_DRIFT_RATIO: 0.12,
  SIGMA_BETWEEN: 0.25,
  SIGMA_5H_LOAD: 0.25,
  MAX_5H_CYCLES_PER_DAY: 1.5,
  REGIME_SHIFT_MIN_LOG_DELTA: Math.log(1.25),
  BOOTSTRAP_STRUCT_BASE_SE: 0.40,
  BOOTSTRAP_MISSING_SPEND_K: 0.08,
  BOOTSTRAP_MIN_SE: 0.50,
  BOOTSTRAP_MAX_SE: 2.50,
  BOOTSTRAP_FALSIFY_RATIO: 1.10,
};

const NON_POOLABLE_TIERS = new Set(['unknown', 'custom']);

// Tier-invariant pool-level weak structural ratio fallback (7d / 5h) used only when no observed
// co-captured pairs, manual ratio, or tier-specific ratio prior exist (e.g. unknown/custom tier
// where one window already has own-account measured capacity and the other has only a single anchor).
const POOL_STRUCTURAL_RATIO_FALLBACK = {
  gemini: { value: 4.0, logSd: 0.40 },
  '3p': { value: 2.0, logSd: 0.42 },
};

export function effectiveTierChangedAt(account) {
  const tierChangedAt = Number(account?.tierChangedAt ?? account?.tier_changed_at ?? 0) || 0;
  const createdAt = Number(account?.createdAt ?? account?.created_at ?? 0) || 0;
  // Older clients stamped the initial tier at account creation.
  return tierChangedAt > 0 && createdAt > 0 && tierChangedAt === createdAt ? 0 : tierChangedAt;
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function roundNum(val, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

export function sanitizeQuotaEstimationSettings(baseSettings, patchSettings) {
  const b =
    baseSettings && typeof baseSettings === 'object'
      ? { ...DEFAULT_QUOTA_ESTIMATION_SETTINGS, ...baseSettings }
      : { ...DEFAULT_QUOTA_ESTIMATION_SETTINGS };
  const p = patchSettings && typeof patchSettings === 'object' ? patchSettings : {};
  const rawMode = typeof p.mode === 'string' ? p.mode.trim().toLowerCase() : b.mode;
  return {
    mode: rawMode === 'legacy' ? 'legacy' : 'hierarchical',
    useHistory: typeof p.useHistory === 'boolean' ? p.useHistory : Boolean(b.useHistory),
    useCrossWindow: typeof p.useCrossWindow === 'boolean' ? p.useCrossWindow : Boolean(b.useCrossWindow),
    useCrossAccount: typeof p.useCrossAccount === 'boolean' ? p.useCrossAccount : Boolean(b.useCrossAccount),
    useTierPriors: typeof p.useTierPriors === 'boolean' ? p.useTierPriors : Boolean(b.useTierPriors),
  };
}

export function loadQuotaEstimationSettings(dataDir) {
  if (!dataDir) return { ...DEFAULT_QUOTA_ESTIMATION_SETTINGS };
  const filePath = join(dataDir, QUOTA_ESTIMATION_SETTINGS_FILENAME);
  try {
    if (!existsSync(filePath)) return { ...DEFAULT_QUOTA_ESTIMATION_SETTINGS };
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return sanitizeQuotaEstimationSettings(DEFAULT_QUOTA_ESTIMATION_SETTINGS, parsed);
  } catch {
    return { ...DEFAULT_QUOTA_ESTIMATION_SETTINGS };
  }
}

export function saveQuotaEstimationSettings(dataDir, patch = {}) {
  const cur = loadQuotaEstimationSettings(dataDir);
  const next = sanitizeQuotaEstimationSettings(cur, patch);
  if (dataDir) {
    mkdirSync(dataDir, { recursive: true });
    writeJsonAtomic(join(dataDir, QUOTA_ESTIMATION_SETTINGS_FILENAME), next, true);
  }
  return next;
}

/**
 * Determine the latest official reset boundary that followed (or coincided with) a pricing
 * rate transition for the given pool & window.
 */
export function resolveLastOfficialResetIfPricingChanged({
  pool,
  windowType,
  pricingState = null,
  globalResets = [],
  nowMs = Date.now(),
  explicitBoundaryMs = 0,
} = {}) {
  let latest = Number.isFinite(Number(explicitBoundaryMs)) && Number(explicitBoundaryMs) > 0
    ? Math.round(Number(explicitBoundaryMs))
    : 0;

  if (!Array.isArray(globalResets) || globalResets.length === 0) return latest;

  // Find non-initial rate transitions (`effective_from` after each model's first rate) in this pool.
  const transitionMs = [];
  const models = pricingState?.defaults?.models || {};
  for (const m of Object.values(models)) {
    if (!m || (pool && m.pool && m.pool !== pool)) continue;
    const rates = Array.isArray(m.rates) ? m.rates : [];
    if (rates.length < 2) continue;
    const sortedDates = rates
      .map((r) => Date.parse(`${r?.effective_from || ''}T00:00:00Z`))
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => a - b);
    for (let i = 1; i < sortedDates.length; i++) {
      if (sortedDates[i] <= nowMs) transitionMs.push(sortedDates[i]);
    }
  }
  if (transitionMs.length === 0) return latest;
  const latestPriceChangeMs = Math.max(...transitionMs);

  for (const gr of globalResets) {
    if (!gr || typeof gr.resetAt !== 'number') continue;
    if (gr.resetAt > nowMs) continue;
    if (pool && Array.isArray(gr.pools) && !gr.pools.includes(pool)) continue;
    if (windowType && Array.isArray(gr.windows) && !gr.windows.includes(windowType)) continue;
    if (gr.resetAt >= latestPriceChangeMs && gr.resetAt > latest) {
      latest = gr.resetAt;
    }
  }
  return latest;
}

/**
 * Extract L0 log-space estimate `(theta, weight)` from current-cycle `quota.mjs` summary.
 */
export function extractL0FromSummary(summary) {
  if (!summary || summary.cycleExpired) return null;
  const est = summary.estimation;
  if (!est || est.estimatedPoolUsd == null || !Number.isFinite(est.estimatedPoolUsd) || est.estimatedPoolUsd <= 0) {
    return null;
  }
  if (est.derivedFrom7d) return null;
  if (est.status === 'no_data' || est.status === 'calibrating') return null;

  const poolUsd = Number(est.estimatedPoolUsd);
  const theta = Math.log(poolUsd);

  if (est.originBootstrap) {
    const rawRem = summary.latestAnchor?.remainingPct ?? summary.latestAnchor?.remaining_pct;
    const hasAnchorRem = rawRem !== null && rawRem !== undefined && rawRem !== '' && Number.isFinite(Number(rawRem));
    const anchorRem = hasAnchorRem ? Number(rawRem) : null;
    const cycleSpendUsd = Number(summary.cycleSpendUsd ?? est.cycleSpendUsd ?? 0);
    // Heuristic physical contradiction guard: if recorded cycle spend already clearly exceeds the
    // single-anchor bootstrap pool estimate while the anchor itself was non-zero, reject this noisy L0.
    if (
      anchorRem != null &&
      anchorRem > 0 &&
      Number.isFinite(cycleSpendUsd) &&
      cycleSpendUsd > poolUsd * HIERARCHY_CONSTANTS.BOOTSTRAP_FALSIFY_RATIO
    ) {
      return {
        layer: 'L0',
        rejected: true,
        reason: 'spend_exceeded_bootstrap',
        originBootstrap: true,
        poolUsd,
        status: est.status,
      };
    }

    const rawDeltaPct = Number(est.totalDeltaPct);
    const deltaU =
      Number.isFinite(rawDeltaPct) && rawDeltaPct > 0
        ? clamp(rawDeltaPct / 100, 0.001, 1.0)
        : anchorRem != null
          ? clamp((100 - anchorRem) / 100, 0.001, 1.0)
          : 0.05;
    const lowUsd = Number(est.ciLowUsd);
    const lowHalf = lowUsd > 0 && lowUsd < poolUsd ? theta - Math.log(lowUsd) : 0.35;
    const seQuant = (lowHalf / 1.96) * 2.0;
    // Fixed-magnitude unrecorded/boundary spend translates to log-error scaling as k / Δu.
    const seMissing = HIERARCHY_CONSTANTS.BOOTSTRAP_MISSING_SPEND_K / Math.max(deltaU, 0.005);
    const seLog = clamp(
      Math.hypot(seQuant, HIERARCHY_CONSTANTS.BOOTSTRAP_STRUCT_BASE_SE, seMissing),
      HIERARCHY_CONSTANTS.BOOTSTRAP_MIN_SE,
      HIERARCHY_CONSTANTS.BOOTSTRAP_MAX_SE
    );
    const varLog = seLog * seLog;
    return {
      layer: 'L0',
      theta,
      varLog,
      weight: 1 / varLog,
      poolUsd,
      originBootstrap: true,
      deltaU,
      status: est.status,
    };
  }

  let seLog = 0.25;
  if (est.ciLowUsd > 0 && est.ciHighUsd > est.ciLowUsd) {
    const halfLog = 0.5 * (Math.log(est.ciHighUsd) - Math.log(est.ciLowUsd));
    seLog = clamp(halfLog / 1.96, 0.02, 1.5);
  }
  const varLog = seLog * seLog;
  return {
    layer: 'L0',
    theta,
    varLog,
    weight: 1 / varLog,
    poolUsd,
    originBootstrap: false,
    status: est.status,
  };
}

function extractArchivedCycleVarLog(brief) {
  if (!brief || typeof brief !== 'object') return 0.04;
  if (Number.isFinite(Number(brief.varLog)) && Number(brief.varLog) > 0) {
    return clamp(Number(brief.varLog), 0.0004, 4.0);
  }
  if (Number.isFinite(Number(brief.logSd)) && Number(brief.logSd) > 0) {
    const sd = clamp(Number(brief.logSd), 0.02, 2.0);
    return sd * sd;
  }
  if (brief.ciLowUsd > 0 && brief.ciHighUsd > brief.ciLowUsd) {
    const halfLog = 0.5 * (Math.log(brief.ciHighUsd) - Math.log(brief.ciLowUsd));
    const se = clamp(halfLog / 1.96, 0.03, 1.5);
    return se * se;
  }
  const qEff = clamp((Number(brief.precisionStepPct) || 1) / 100, 0.0001, 0.05);
  const deltaU = Math.max(0.005, (Number(brief.totalDeltaPct) || 5) / 100);
  const seQuant = (0.45 * qEff) / deltaU;
  const segs = Math.max(1, Number(brief.segmentsUsed) || 1);
  const seStat = 0.08 / Math.sqrt(segs);
  const se = clamp(Math.hypot(seQuant, seStat), 0.05, 1.5);
  return se * se;
}

/**
 * Archive-time variance-aware regime-shift detector.
 * Triggers hard cutoff only when 2 consecutive archived cycles in the same direction satisfy:
 *   |θ_new - θ_old| > ln(1.25) AND |θ_new - θ_old| > 2 * sqrt(Var_new + Var_old).
 */
export function detectArchiveRegimeShiftCutoff(sortedCycles) {
  if (!Array.isArray(sortedCycles) || sortedCycles.length < 3) {
    return { kept: sortedCycles || [], regimeShiftCutoffMs: 0, shiftedCount: 0 };
  }
  let cutoffIdx = 0;
  let ref = sortedCycles[0];
  let streak = 0;
  let candidateStart = -1;
  let candidateSign = 0;

  for (let i = 1; i < sortedCycles.length; i++) {
    const cur = sortedCycles[i];
    const diff = cur.theta - ref.theta;
    const absDiff = Math.abs(diff);
    const varThresh = 2 * Math.sqrt(cur.varLog + ref.varLog);
    const isShift = absDiff > HIERARCHY_CONSTANTS.REGIME_SHIFT_MIN_LOG_DELTA && absDiff > varThresh;

    if (isShift) {
      const sign = Math.sign(diff);
      if (streak === 0 || sign !== candidateSign) {
        streak = 1;
        candidateStart = i;
        candidateSign = sign;
      } else {
        streak++;
        if (streak >= 2) {
          cutoffIdx = candidateStart;
          ref = cur;
          streak = 0;
          candidateStart = -1;
          candidateSign = 0;
        }
      }
    } else {
      streak = 0;
      candidateStart = -1;
      candidateSign = 0;
      ref = cur;
    }
  }

  const kept = sortedCycles.slice(cutoffIdx);
  return {
    kept,
    regimeShiftCutoffMs: cutoffIdx > 0 ? kept[0]?.refTs || 0 : 0,
    shiftedCount: cutoffIdx,
  };
}

function collectValidCyclesForCollapse(
  cycles,
  { windowType, cutoffMs = 0, nowMs = Date.now(), includeCurrentOk = false } = {}
) {
  const list = Array.isArray(cycles) ? cycles : [];
  const rawItems = [];

  for (const c of list) {
    if (!c) continue;
    const isArchived = c.expired === true || c.isCurrent === false;
    if (!isArchived && !includeCurrentOk) continue;
    const brief = c.estimationBrief;
    if (!brief || brief.status !== 'ok' || brief.originBootstrap || brief.bootstrapFalsified) continue;
    if (brief.totalDeltaPct != null && Number.isFinite(Number(brief.totalDeltaPct))) {
      const briefQ = Number(brief.precisionStepPct || 1) / 100;
      const minDiffPct = briefQ <= 0.00015 ? 0.2 : briefQ <= 0.0015 ? 0.5 : 2.0;
      if (Number(brief.totalDeltaPct) < minDiffPct) continue;
    }
    const estUsd = Number(brief.estimatedPoolUsd);
    if (!Number.isFinite(estUsd) || estUsd <= 0) continue;
    const cycleStart = Number.isFinite(Number(c.startMs)) ? Number(c.startMs) : Number(c.endMs || 0);
    const cycleEnd = Number.isFinite(Number(c.endMs)) ? Number(c.endMs) : cycleStart;
    if (cycleStart < cutoffMs) continue;
    const refTs = cycleEnd > 0 ? Math.min(cycleEnd, nowMs) : cycleStart;

    rawItems.push({
      key: c.key || null,
      startMs: cycleStart,
      endMs: cycleEnd,
      refTs,
      theta: Math.log(estUsd),
      varLog: extractArchivedCycleVarLog(brief),
    });
  }

  rawItems.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const { kept, regimeShiftCutoffMs } = detectArchiveRegimeShiftCutoff(rawItems);

  // For 5h cycles, group by UTC calendar day and cap effective cycle weight per day <= 1.5
  let dayCapApplied = false;
  const dayCounts = new Map();
  if (windowType === '5h') {
    for (const item of kept) {
      const dayKey = new Date(item.refTs).toISOString().slice(0, 10);
      dayCounts.set(dayKey, (dayCounts.get(dayKey) || 0) + 1);
    }
  }

  const halfLife =
    windowType === '5h' ? HIERARCHY_CONSTANTS.HALF_LIFE_5H_MS : HIERARCHY_CONSTANTS.HALF_LIFE_7D_MS;

  const weighted = [];
  for (const item of kept) {
    const ageMs = Math.max(0, nowMs - item.refTs);
    const decay = Math.pow(2, -ageMs / halfLife);
    let dayScale = 1.0;
    if (windowType === '5h') {
      const dayKey = new Date(item.refTs).toISOString().slice(0, 10);
      const cnt = dayCounts.get(dayKey) || 1;
      if (cnt > HIERARCHY_CONSTANTS.MAX_5H_CYCLES_PER_DAY) {
        dayScale = HIERARCHY_CONSTANTS.MAX_5H_CYCLES_PER_DAY / cnt;
        dayCapApplied = true;
      }
    }
    const w = (1 / item.varLog) * decay * dayScale;
    weighted.push({ ...item, decay, dayScale, weight: w });
  }

  return { items: weighted, dayCapApplied, regimeShiftCutoffMs };
}

function collapseWeightedItems(items, sharedSigma) {
  if (!Array.isArray(items) || items.length === 0) return null;
  let wRaw = 0;
  let wTheta = 0;
  for (const it of items) {
    wRaw += it.weight;
    wTheta += it.weight * it.theta;
  }
  if (!(wRaw > 0)) return null;
  const mu = wTheta / wRaw;
  const sharedVar = sharedSigma * sharedSigma;
  const wCollapsed = 1 / (1 / wRaw + sharedVar);
  return {
    theta: mu,
    poolUsd: Math.exp(mu),
    rawWeight: wRaw,
    weight: wCollapsed,
    varLog: 1 / wCollapsed,
    cyclesUsed: items.length,
  };
}

/**
 * L1: Collapse same-account archived `ok` cycles after cutoff, then add `σ_drift²` ONCE.
 */
export function collapseHistoryLayer(cycles, { windowType = '7d', cutoffMs = 0, nowMs = Date.now() } = {}) {
  const sigmaDrift =
    windowType === '5h' ? HIERARCHY_CONSTANTS.SIGMA_DRIFT_5H : HIERARCHY_CONSTANTS.SIGMA_DRIFT_7D;
  const { items, dayCapApplied, regimeShiftCutoffMs } = collectValidCyclesForCollapse(cycles, {
    windowType,
    cutoffMs,
    nowMs,
    includeCurrentOk: false,
  });
  const collapsed = collapseWeightedItems(items, sigmaDrift);
  if (!collapsed) return null;
  return {
    layer: 'L1',
    ...collapsed,
    sigmaDrift,
    dayCapApplied,
    regimeShiftCutoffMs,
  };
}

/**
 * L2: Collapse other unarchived same-tier accounts' recent cycles, then add `σ_between²` ONCE.
 */
export function collapseCrossAccountLayer(
  peerSummaries,
  { targetAccountId = null, targetTier = 'unknown', windowType = '7d', nowMs = Date.now() } = {}
) {
  const normTier = normalizeAccountTier(targetTier);
  if (NON_POOLABLE_TIERS.has(normTier)) return null;
  if (!Array.isArray(peerSummaries) || peerSummaries.length === 0) return null;

  const allItems = [];
  const usedAccountIds = new Set();

  for (const peer of peerSummaries) {
    const acc = peer?.account;
    if (!acc || acc.id === targetAccountId) continue;
    if (acc.archivedAt != null || acc.archived_at != null) continue;
    if (normalizeAccountTier(acc.tier) !== normTier) continue;

    // Enrich current non-bootstrap 'ok' cycle variance from summary.estimation if present
    const cycles = Array.isArray(peer.cycles)
      ? peer.cycles.map((c) => {
          if (c?.isCurrent && c?.estimationBrief?.status === 'ok' && !c.estimationBrief.originBootstrap && peer.estimation) {
            return {
              ...c,
              estimationBrief: {
                ...c.estimationBrief,
                ciLowUsd: peer.estimation.ciLowUsd,
                ciHighUsd: peer.estimation.ciHighUsd,
              },
            };
          }
          return c;
        })
      : [];

    const cutoffMs = Number(peer.cutoffMs ?? effectiveTierChangedAt(acc)) || 0;
    const { items } = collectValidCyclesForCollapse(cycles, {
      windowType,
      cutoffMs,
      nowMs,
      includeCurrentOk: true,
    });
    if (items.length > 0) {
      usedAccountIds.add(acc.id);
      allItems.push(...items);
    }
  }

  const collapsed = collapseWeightedItems(allItems, HIERARCHY_CONSTANTS.SIGMA_BETWEEN);
  if (!collapsed) return null;
  return {
    layer: 'L2',
    ...collapsed,
    sigmaBetween: HIERARCHY_CONSTANTS.SIGMA_BETWEEN,
    accountsCount: usedAccountIds.size,
  };
}

/**
 * Fuse log-ratio `φ = ln(P_5h / P_7d)` from independent co-captured ratio pairs + manual ratio + L3 ratio prior.
 */
export function fuseRatioEstimate({
  rInfo = null,
  manualRatio = null,
  tierPriorRatio = null,
  pool = null,
  useTierPriors = true,
  cutoffMs = 0,
  nowMs = Date.now(),
} = {}) {
  const terms = [];

  // 1. Historical co-captured pricing-free ratio pairs (collapsed with H_r = 12d + shared ratio drift)
  const pairs = Array.isArray(rInfo?.pairs) ? rInfo.pairs : [];
  const validPairItems = [];
  for (const p of pairs) {
    if (!p || !(p.ratio > 0)) continue;
    const startTs = Number(p.startAt ?? p.endAt ?? nowMs);
    const ts = Number(p.endAt ?? p.startAt ?? nowMs);
    if (startTs < cutoffMs || ts < cutoffMs) continue;
    const ageMs = Math.max(0, nowMs - ts);
    const decay = Math.pow(2, -ageMs / HIERARCHY_CONSTANTS.HALF_LIFE_RATIO_MS);
    const se = clamp(
      0.5 / Math.sqrt(Math.max(1, Number(p.delta5hPct) || 5)) +
        0.5 / Math.sqrt(Math.max(1, Number(p.delta7dPct) || 1)) +
        (p.approximate ? 0.05 : 0),
      0.06,
      1.2
    );
    const varLog = se * se;
    validPairItems.push({
      theta: Math.log(p.ratio),
      varLog,
      weight: (1 / varLog) * decay,
    });
  }
  const histCollapsed = collapseWeightedItems(validPairItems, HIERARCHY_CONSTANTS.SIGMA_DRIFT_RATIO);
  if (histCollapsed) {
    terms.push({ source: 'observed_pairs', phi: histCollapsed.theta, weight: histCollapsed.weight });
  }

  // 2. Manual ratio override (if configured)
  if (manualRatio != null && Number.isFinite(Number(manualRatio)) && Number(manualRatio) > 0) {
    const wManual = 1 / (0.05 * 0.05);
    terms.push({ source: 'manual', phi: Math.log(Number(manualRatio)), weight: wManual });
  }

  // 3. L3 ratio prior (`ratio7dTo5h` -> `φ = -ln(ratio7dTo5h)`)
  if (useTierPriors && tierPriorRatio && tierPriorRatio.value > 0 && tierPriorRatio.logSd > 0) {
    const wPrior = 1 / (tierPriorRatio.logSd * tierPriorRatio.logSd);
    terms.push({ source: 'tier_prior', phi: -Math.log(tierPriorRatio.value), weight: wPrior });
  }

  // 4. Pool-level weak structural ratio fallback when no observed pairs, manual override,
  //    or tier-specific ratio prior exist (e.g. unknown/custom accounts with measured 7d but no 5h).
  //    Step C still requires own-account L0/L1 evidence on the source window, so unmeasured
  //    accounts never fabricate absolute USD capacity.
  if (terms.length === 0 && useTierPriors && pool) {
    const fb = POOL_STRUCTURAL_RATIO_FALLBACK[pool];
    if (fb && fb.value > 0 && fb.logSd > 0) {
      const wFb = 1 / (fb.logSd * fb.logSd);
      terms.push({ source: 'pool_fallback', phi: -Math.log(fb.value), weight: wFb });
    }
  }

  if (terms.length === 0) return null;
  let wSum = 0;
  let wPhi = 0;
  for (const t of terms) {
    wSum += t.weight;
    wPhi += t.weight * t.phi;
  }
  const phiHat = wPhi / wSum;
  return {
    phiHat,
    varPhi: 1 / wSum,
    ratio5hTo7d: Math.exp(phiHat),
    ratio7dTo5h: Math.exp(-phiHat),
    sources: terms.map((t) => t.source),
  };
}

function buildLocalWindowEstimate(
  windowType,
  summary,
  {
    settings,
    tierPriorEntry,
    peerSummaries,
    accountId,
    tier,
    cutoffMs,
    nowMs,
  }
) {
  const layers = [];

  const rawL0 = extractL0FromSummary(summary);
  const bootstrapRejected = Boolean(rawL0?.rejected);
  // Separate anchor freshness from mixed-cycle L0 contamination:
  // - `cutoffSuppressed`: even latestAnchor predates cutoffMs -> hide pre-cutoff anchor as current %
  // - `l0CutoffSuppressed`: current cycle mixes pre-cutoff anchors (or pre-cutoff bootstrap spend)
  //   -> suppress mixed L0 from capacity fusion while allowing post-cutoff latestAnchor % to display.
  const latestCapMs = Number(summary?.latestAnchor?.capturedAt ?? summary?.latestAnchor?.captured_at ?? 0);
  const cutoffSuppressed = Boolean(cutoffMs > 0 && latestCapMs > 0 && latestCapMs < cutoffMs);
  let earliestAnchorMs = latestCapMs;
  if (Array.isArray(summary?.currentCycleAnchors) && summary.currentCycleAnchors.length > 0) {
    let minCap = Infinity;
    for (const a of summary.currentCycleAnchors) {
      const ts = Number(a?.capturedAt ?? a?.captured_at ?? 0);
      if (ts > 0 && ts < minCap) minCap = ts;
    }
    if (Number.isFinite(minCap)) earliestAnchorMs = minCap;
  }
  const curCycleStartMs = Number(
    summary?.cycleWindowStart ??
      (Array.isArray(summary?.cycles) ? summary.cycles.find((c) => c?.isCurrent)?.startMs : 0) ??
      0
  );
  const l0CutoffSuppressed = Boolean(
    cutoffSuppressed ||
      (cutoffMs > 0 &&
        ((earliestAnchorMs > 0 && earliestAnchorMs < cutoffMs) ||
          (Boolean(rawL0?.originBootstrap) && curCycleStartMs > 0 && curCycleStartMs < cutoffMs)))
  );
  const l0 = rawL0 && !rawL0.rejected && !l0CutoffSuppressed ? rawL0 : null;
  if (l0) {
    layers.push({
      layer: 'L0',
      theta: l0.theta,
      weight: l0.weight,
      poolUsd: l0.poolUsd,
      detail: { originBootstrap: l0.originBootstrap, status: l0.status },
    });
  }

  if (settings.useHistory && summary) {
    const l1 = collapseHistoryLayer(summary.cycles || [], { windowType, cutoffMs, nowMs });
    if (l1) {
      layers.push({
        layer: 'L1',
        theta: l1.theta,
        weight: l1.weight,
        poolUsd: l1.poolUsd,
        detail: {
          cyclesUsed: l1.cyclesUsed,
          dayCapApplied: l1.dayCapApplied,
          regimeShiftCutoffMs: l1.regimeShiftCutoffMs,
          sigmaDrift: l1.sigmaDrift,
        },
      });
    }
  }

  if (settings.useCrossAccount && Array.isArray(peerSummaries) && peerSummaries.length > 0) {
    const l2 = collapseCrossAccountLayer(peerSummaries, {
      targetAccountId: accountId,
      targetTier: tier,
      windowType,
      nowMs,
    });
    if (l2) {
      layers.push({
        layer: 'L2',
        theta: l2.theta,
        weight: l2.weight,
        poolUsd: l2.poolUsd,
        detail: {
          accountsCount: l2.accountsCount,
          cyclesUsed: l2.cyclesUsed,
          sigmaBetween: l2.sigmaBetween,
        },
      });
    }
  }

  if (settings.useTierPriors && tierPriorEntry && tierPriorEntry.usd > 0 && tierPriorEntry.logSd > 0) {
    const wL3 = 1 / (tierPriorEntry.logSd * tierPriorEntry.logSd);
    layers.push({
      layer: 'L3',
      theta: Math.log(tierPriorEntry.usd),
      weight: wL3,
      poolUsd: tierPriorEntry.usd,
      detail: {
        logSd: tierPriorEntry.logSd,
        rangeUsd: tierPriorEntry.rangeUsd || null,
      },
    });
  }

  if (layers.length === 0) {
    return bootstrapRejected || cutoffSuppressed || l0CutoffSuppressed
      ? {
          theta: null,
          W: 0,
          layers: [],
          measuredOnly: null,
          hasMeasuredEvidence: false,
          hasL2: false,
          bootstrapRejected,
          cutoffSuppressed,
          l0CutoffSuppressed,
        }
      : null;
  }

  let wTotal = 0;
  let wTheta = 0;
  let wMeas = 0;
  let wMeasTheta = 0;
  for (const l of layers) {
    wTotal += l.weight;
    wTheta += l.weight * l.theta;
    if (l.layer === 'L0' || l.layer === 'L1') {
      wMeas += l.weight;
      wMeasTheta += l.weight * l.theta;
    }
  }

  return {
    theta: wTheta / wTotal,
    W: wTotal,
    layers,
    measuredOnly: wMeas > 0 ? { theta: wMeasTheta / wMeas, W: wMeas } : null,
    hasMeasuredEvidence: Boolean(l0 || layers.some((l) => l.layer === 'L1')),
    hasL2: layers.some((l) => l.layer === 'L2'),
    bootstrapRejected,
    cutoffSuppressed,
    l0CutoffSuppressed,
  };
}

function finalizeWindowOutput({
  local,
  injectedLayer = null,
  crossWindowDirection = null,
  ratioInfo = null,
  cutoffMs = 0,
  tier = 'unknown',
  pricingMismatch = false,
}) {
  const allLayers = [];
  if (local) allLayers.push(...local.layers);
  if (injectedLayer) allLayers.push(injectedLayer);

  if (allLayers.length === 0) {
    return {
      poolUsd: null,
      ciLow: null,
      ciHigh: null,
      logMean: null,
      logSd: null,
      totalWeight: 0,
      mode: 'hierarchical',
      isColdStartPriorOnly: false,
      bootstrapRejected: Boolean(local?.bootstrapRejected),
      cutoffSuppressed: Boolean(local?.cutoffSuppressed),
      l0CutoffSuppressed: Boolean(local?.l0CutoffSuppressed),
      approximateAttribution: true,
      crossWindowDirection: null,
      ratioInfo: null,
      cutoffMs,
      tier,
      pricingMismatch,
      breakdown: [],
    };
  }

  let wTotal = 0;
  let wTheta = 0;
  for (const l of allLayers) {
    wTotal += l.weight;
    wTheta += l.weight * l.theta;
  }
  const thetaFinal = wTheta / wTotal;
  const seFinal = Math.sqrt(1 / wTotal);
  const poolUsd = roundNum(Math.exp(thetaFinal), 2);
  if (!(poolUsd > 0)) {
    return {
      poolUsd: null,
      ciLow: null,
      ciHigh: null,
      logMean: null,
      logSd: null,
      totalWeight: 0,
      mode: 'hierarchical',
      isColdStartPriorOnly: false,
      bootstrapRejected: Boolean(local?.bootstrapRejected),
      cutoffSuppressed: Boolean(local?.cutoffSuppressed),
      l0CutoffSuppressed: Boolean(local?.l0CutoffSuppressed),
      approximateAttribution: true,
      crossWindowDirection: null,
      ratioInfo: null,
      cutoffMs,
      tier,
      pricingMismatch,
      breakdown: [],
    };
  }
  const ciLow = roundNum(Math.exp(thetaFinal - 1.96 * seFinal), 2);
  const ciHigh = roundNum(Math.exp(thetaFinal + 1.96 * seFinal), 2);

  const isColdStartPriorOnly =
    !injectedLayer &&
    !local?.hasMeasuredEvidence &&
    !local?.hasL2 &&
    allLayers.every((l) => l.layer === 'L3');

  const breakdown = allLayers.map((l) => ({
    layer: l.layer,
    weight: roundNum(l.weight, 4),
    sharePct: roundNum((l.weight / wTotal) * 100, 1),
    poolUsd: roundNum(l.poolUsd, 2),
    detail: l.detail,
  }));

  return {
    poolUsd,
    ciLow,
    ciHigh,
    logMean: roundNum(thetaFinal, 6),
    logSd: roundNum(seFinal, 4),
    totalWeight: roundNum(wTotal, 4),
    mode: 'hierarchical',
    isColdStartPriorOnly,
    cutoffSuppressed: Boolean(local?.cutoffSuppressed),
    l0CutoffSuppressed: Boolean(local?.l0CutoffSuppressed),
    approximateAttribution: true,
    crossWindowDirection,
    ratioInfo: ratioInfo
      ? {
          phiHat: roundNum(ratioInfo.phiHat, 6),
          ratio7dTo5h: roundNum(ratioInfo.ratio7dTo5h, 4),
          ratio5hTo7d: roundNum(ratioInfo.ratio5hTo7d, 4),
          varPhi: roundNum(ratioInfo.varPhi, 6),
          sources: ratioInfo.sources,
        }
      : null,
    cutoffMs,
    tier,
    pricingMismatch,
    breakdown,
  };
}

/**
 * Compute hierarchical log-space estimates for both `7d` and `5h` windows of one pool,
 * enforcing mutually-exclusive marginal one-way cross-window linking (zero feedback loops).
 */
export function computeHierarchicalPoolEstimate({
  pool = 'gemini',
  summary7d = null,
  summary5h = null,
  rInfo = null,
  manualRatio = null,
  account = null,
  peerEntries = [], // [{ account, summary7d, summary5h, cutoff7dMs, cutoff5hMs }]
  dataDir = null,
  settings = null,
  tierPriorsOverride = null, // optional direct prior object { '7d', '5h', ratio7dTo5h, pricingMismatch }
  pricingState = null,
  globalResets = [],
  explicitCutoff7dMs = 0,
  explicitCutoff5hMs = 0,
  nowMs = Date.now(),
} = {}) {
  const effSettings = sanitizeQuotaEstimationSettings(
    DEFAULT_QUOTA_ESTIMATION_SETTINGS,
    settings || (dataDir ? loadQuotaEstimationSettings(dataDir) : DEFAULT_QUOTA_ESTIMATION_SETTINGS)
  );
  const normPool = pool === '3p' ? '3p' : 'gemini';
  const accountId = account?.id || 'default';
  const tier = normalizeAccountTier(account?.tier || 'unknown');
  const tierChangedAt = effectiveTierChangedAt(account);

  const officialReset7d = resolveLastOfficialResetIfPricingChanged({
    pool: normPool,
    windowType: '7d',
    pricingState,
    globalResets,
    nowMs,
    explicitBoundaryMs: explicitCutoff7dMs,
  });
  const officialReset5h = resolveLastOfficialResetIfPricingChanged({
    pool: normPool,
    windowType: '5h',
    pricingState,
    globalResets,
    nowMs,
    explicitBoundaryMs: explicitCutoff5hMs,
  });

  const cutoff7dMs = Math.max(tierChangedAt, officialReset7d);
  const cutoff5hMs = Math.max(tierChangedAt, officialReset5h);

  const priorObj = tierPriorsOverride || getTierPriorFor(dataDir, tier, normPool);
  const pricingMismatch = Boolean(priorObj?.pricingMismatch);

  const peer7d = [];
  const peer5h = [];
  for (const p of peerEntries || []) {
    if (!p?.account) continue;
    const pTierChanged = effectiveTierChangedAt(p.account);
    if (p.summary7d) {
      peer7d.push({
        account: p.account,
        cycles: p.summary7d.cycles || [],
        estimation: p.summary7d.estimation || null,
        cutoffMs: Math.max(pTierChanged, Number(p.cutoff7dMs || 0) || officialReset7d),
      });
    }
    if (p.summary5h) {
      peer5h.push({
        account: p.account,
        cycles: p.summary5h.cycles || [],
        estimation: p.summary5h.estimation || null,
        cutoffMs: Math.max(pTierChanged, Number(p.cutoff5hMs || 0) || officialReset5h),
      });
    }
  }

  // Step A: independent local-only estimates for both windows (no cross-window information yet!)
  const local7d = buildLocalWindowEstimate('7d', summary7d, {
    settings: effSettings,
    tierPriorEntry: priorObj?.['7d'] || null,
    peerSummaries: peer7d,
    accountId,
    tier,
    cutoffMs: cutoff7dMs,
    nowMs,
  });
  const local5h = buildLocalWindowEstimate('5h', summary5h, {
    settings: effSettings,
    tierPriorEntry: priorObj?.['5h'] || null,
    peerSummaries: peer5h,
    accountId,
    tier,
    cutoffMs: cutoff5hMs,
    nowMs,
  });

  // Step B: fuse independent ratio φ_hat = ln(P_5h / P_7d)
  const ratioInfo = fuseRatioEstimate({
    rInfo,
    manualRatio,
    tierPriorRatio: priorObj?.ratio7dTo5h || null,
    pool: normPool,
    useTierPriors: effSettings.useTierPriors,
    cutoffMs: tierChangedAt,
    nowMs,
  });

  // Step C: strictly one-way mutually-exclusive marginal cross-window linking (zero feedback loops!)
  let inject7d = null;
  let inject5h = null;
  let dir7d = null;
  let dir5h = null;

  if (effSettings.useCrossWindow && ratioInfo) {
    // Use own-account measured evidence only (L0 + L1, excluding L2/L3 priors) for cross-window
    // linking so tier priors and peer pools are never double-counted across 7d and 5h.
    const src7 = local7d?.measuredOnly || null;
    const src5 = local5h?.measuredOnly || null;
    const w7 = src7?.W || 0;
    const w5 = src5?.W || 0;
    const has5hMeasured = Boolean(local5h?.hasMeasuredEvidence && src5 && w5 > 0);
    const has7dMeasured = Boolean(local7d?.hasMeasuredEvidence && src7 && w7 > 0);

    if (w7 < w5 && has5hMeasured) {
      const thetaFrom5h = src5.theta - ratioInfo.phiHat;
      const varFrom5h =
        1 / w5 + ratioInfo.varPhi + HIERARCHY_CONSTANTS.SIGMA_5H_LOAD * HIERARCHY_CONSTANTS.SIGMA_5H_LOAD;
      inject7d = {
        layer: 'cross_window',
        theta: thetaFrom5h,
        weight: 1 / varFrom5h,
        poolUsd: Math.exp(thetaFrom5h),
        detail: {
          direction: '5h->7d',
          sourcePoolUsd: roundNum(Math.exp(src5.theta), 2),
          ratio7dTo5h: roundNum(ratioInfo.ratio7dTo5h, 4),
          sigma5hLoad: HIERARCHY_CONSTANTS.SIGMA_5H_LOAD,
        },
      };
      dir7d = '5h->7d';
    } else if (w5 < w7 && has7dMeasured) {
      const thetaFrom7d = src7.theta + ratioInfo.phiHat;
      const varFrom7d =
        1 / w7 + ratioInfo.varPhi + HIERARCHY_CONSTANTS.SIGMA_5H_LOAD * HIERARCHY_CONSTANTS.SIGMA_5H_LOAD;
      inject5h = {
        layer: 'cross_window',
        theta: thetaFrom7d,
        weight: 1 / varFrom7d,
        poolUsd: Math.exp(thetaFrom7d),
        detail: {
          direction: '7d->5h',
          sourcePoolUsd: roundNum(Math.exp(src7.theta), 2),
          ratio7dTo5h: roundNum(ratioInfo.ratio7dTo5h, 4),
          sigma5hLoad: HIERARCHY_CONSTANTS.SIGMA_5H_LOAD,
        },
      };
      dir5h = '7d->5h';
    }
  }

  return {
    pool: normPool,
    settings: effSettings,
    '7d': finalizeWindowOutput({
      local: local7d,
      injectedLayer: inject7d,
      crossWindowDirection: dir7d,
      ratioInfo,
      cutoffMs: cutoff7dMs,
      tier,
      pricingMismatch,
    }),
    '5h': finalizeWindowOutput({
      local: local5h,
      injectedLayer: inject5h,
      crossWindowDirection: dir5h,
      ratioInfo,
      cutoffMs: cutoff5hMs,
      tier,
      pricingMismatch,
    }),
  };
}
