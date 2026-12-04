/**
 * 3-Step Automatic Account Switch Detector, IDLE_UNCERTAIN Guard & Pending Proposal Queue.
 *
 * Step 1: Identify account via S1 (authoritative email) or S2 (reset_time fingerprint excluding idle-full buckets,
 *         with unified adaptive tolerance `tolMs = clamp(max(60s, 3 * observedJitterMs), 60s, 300s)`).
 *         Handles `IDLE_UNCERTAIN` so global official resets never emit false C-level alerts.
 * Step 2: Local-clock switch timestamp inference (5m fast-path, 5h/7d first-turn back-inference with 30m safety cap,
 *         or 2-candidate ambiguous fallback).
 * Step 3: A/B/C grading:
 *         - A-level (`email_match` + `exact` or `<=30m inferred_high`): auto-apply `source='cli'` with lossless
 *           `undo_snapshot` (never touches desktop timeline without explicit sync confirmation).
 *         - B/C-level: singleton `pending_switch_proposal.json` with stronger-evidence replacement, baseline dedup,
 *           24h TTL auto-expiry, and `pauseAnchorWrite: true` to protect current account's L0 calibration.
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEFAULT_ACCOUNT_ID,
  addAccountSwitch,
  createAccount,
  ensureAccountSchema,
  findAccountByEmail,
  listAccountsState,
  loadAccountsSettings,
  mapPlanTierString,
  normalizeExternalEmail,
  updateAccount,
} from './accounts.mjs';
import { calculateTurnCost, writeJsonAtomic } from './pricing.mjs';
import { getQuotaStatus } from './quota.mjs';

export const DETECTOR_STATE_FILENAME = 'switch_detector_state.json';
export const PENDING_PROPOSAL_FILENAME = 'pending_switch_proposal.json';
export const PENDING_PROPOSAL_TTL_MS = 24 * 3600_000;
export const FAST_PATH_THRESHOLD_MS = 5 * 60_000;
export const MAX_AUTO_BACKDATE_MS = 30 * 60_000;

const FIVE_H_MS = 5 * 3600_000;
const SEVEN_D_MS = 7 * 24 * 3600_000;

const SIGNAL_RANK = {
  anomaly_unknown: 0,
  fingerprint_medium: 1,
  fingerprint_high: 2,
  new_email: 3,
  email_match: 4,
};

function isIdleFull(bucket) {
  if (!bucket || typeof bucket !== 'object') return false;
  const pct = Number(bucket.remainingPct);
  return Number.isFinite(pct) && pct >= 99.995 && bucket.resetAt == null;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function removeFileSafe(filePath) {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore
  }
}

/**
 * Unified adaptive tolerance used for BOTH jump detection and cross-account fingerprint matching.
 * `tolMs = clamp(max(60s, 3 * observedJitterMs), 60s, 300s)`
 */
export function computeAdaptiveToleranceMs(observedJitterMs = 0) {
  const j = Number.isFinite(Number(observedJitterMs)) && Number(observedJitterMs) > 0 ? Number(observedJitterMs) : 0;
  return Math.max(60_000, Math.min(300_000, Math.round(Math.max(60_000, 3 * j))));
}

export function measureObservedJitterMs(db, accountId, nowMs = Date.now()) {
  try {
    const cols = db.prepare('PRAGMA table_info(quota_anchors)').all();
    const hasAcc = cols.some((c) => c.name === 'account_id');
    const rows = hasAcc && accountId
      ? db
          .prepare(
            `SELECT pool, window_type, reset_at, captured_at
             FROM quota_anchors
             WHERE account_id = ? AND reset_at IS NOT NULL AND captured_at >= ?
             ORDER BY pool, window_type, captured_at ASC`
          )
          .all(accountId, nowMs - 14 * 86400_000)
      : db
          .prepare(
            `SELECT pool, window_type, reset_at, captured_at
             FROM quota_anchors
             WHERE reset_at IS NOT NULL AND captured_at >= ?
             ORDER BY pool, window_type, captured_at ASC`
          )
          .all(nowMs - 14 * 86400_000);

    let maxJitter = 0;
    let prev = null;
    for (const r of rows) {
      if (prev && prev.pool === r.pool && prev.window_type === r.window_type) {
        const diff = Math.abs(Number(r.reset_at) - Number(prev.reset_at));
        // Within same cycle (<= 15m drift), treat as clock/countdown jitter
        if (diff > 0 && diff <= 15 * 60_000 && diff > maxJitter) {
          maxJitter = diff;
        }
      }
      prev = r;
    }
    return maxJitter;
  } catch {
    return 0;
  }
}

function buildObservedFingerprint(buckets = []) {
  const fp = {};
  for (const b of buckets) {
    if (!b || isIdleFull(b)) continue;
    const resetAt = b.localResetAt ?? b.resetAt;
    if (resetAt == null) continue;
    fp[`${b.pool}|${b.windowType}`] = Math.round(Number(resetAt));
  }
  return fp;
}

function fingerprintsMatchWithinTol(fpA = {}, fpB = {}, tolMs = 60_000) {
  const keysA = Object.keys(fpA).sort();
  const keysB = Object.keys(fpB).sort();
  if (keysA.length === 0 || keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    if (keysA[i] !== keysB[i]) return false;
    if (Math.abs(Number(fpA[keysA[i]]) - Number(fpB[keysB[i]])) > tolMs) return false;
  }
  return true;
}

export function loadDetectorState(dataDir) {
  if (!dataDir) return { state: 'NORMAL', sinceMs: 0, prevAccountId: null, observedBaseline: null, lastAutoSwitchNotice: null };
  const raw = readJsonSafe(join(dataDir, DETECTOR_STATE_FILENAME), null);
  return {
    state: raw?.state === 'IDLE_UNCERTAIN' ? 'IDLE_UNCERTAIN' : 'NORMAL',
    sinceMs: Number(raw?.sinceMs || 0),
    prevAccountId: raw?.prevAccountId || null,
    observedBaseline: raw?.observedBaseline && typeof raw.observedBaseline === 'object' ? raw.observedBaseline : null,
    lastAutoSwitchNotice: raw?.lastAutoSwitchNotice && typeof raw.lastAutoSwitchNotice === 'object' ? raw.lastAutoSwitchNotice : null,
  };
}

function saveDetectorState(dataDir, stateObj) {
  if (!dataDir) return;
  try {
    writeJsonAtomic(join(dataDir, DETECTOR_STATE_FILENAME), stateObj, true);
  } catch {
    // ignore
  }
}

/**
 * Read active singleton pending proposal if present and not expired (`24h` TTL).
 */
export function getPendingProposal(dataDir, nowMs = Date.now(), { readOnly = false } = {}) {
  if (!dataDir) return null;
  const p = join(dataDir, PENDING_PROPOSAL_FILENAME);
  const prop = readJsonSafe(p, null);
  if (!prop) return null;
  if (Number.isFinite(Number(prop.expiresAt)) && nowMs >= Number(prop.expiresAt)) {
    if (!readOnly) removeFileSafe(p);
    return null;
  }
  return prop;
}

function savePendingProposal(dataDir, proposal) {
  if (!dataDir) return;
  writeJsonAtomic(join(dataDir, PENDING_PROPOSAL_FILENAME), proposal, true);
}

function clearPendingProposal(dataDir) {
  if (!dataDir) return;
  removeFileSafe(join(dataDir, PENDING_PROPOSAL_FILENAME));
}

function turnTimestampMs(t) {
  return Number(t?.completed_at_ms || t?.created_at_ms || 0);
}

function resolveLastConfirmedAtMs(db, activeAccountId, nowMs) {
  let latestSwitchMs = 0;
  let latestAnchorMs = 0;
  try {
    const sw = db
      .prepare(
        `SELECT MAX(effective_from_ms) AS max_sw
         FROM account_switches
         WHERE (source = 'cli' OR source = 'all') AND effective_from_ms <= ?`
      )
      .get(nowMs);
    latestSwitchMs = Number(sw?.max_sw || 0);
  } catch {
    latestSwitchMs = 0;
  }
  try {
    const cols = db.prepare('PRAGMA table_info(quota_anchors)').all();
    const hasAcc = cols.some((c) => c.name === 'account_id');
    const row = hasAcc && activeAccountId
      ? db
          .prepare('SELECT MAX(captured_at) AS max_cap FROM quota_anchors WHERE account_id = ? AND captured_at <= ?')
          .get(activeAccountId, nowMs)
      : db.prepare('SELECT MAX(captured_at) AS max_cap FROM quota_anchors WHERE captured_at <= ?').get(nowMs);
    latestAnchorMs = Number(row?.max_cap || 0);
  } catch {
    latestAnchorMs = 0;
  }
  const best = Math.max(latestSwitchMs, latestAnchorMs);
  return best > 0 ? best : Math.max(0, nowMs - 24 * 3600_000);
}

/**
 * Step 1: Identify account via S1 (authoritative email) or S2 (reset_time fingerprint).
 */
export function evaluateStep1(
  db,
  pricingState,
  {
    activeAccountId = DEFAULT_ACCOUNT_ID,
    buckets = [],
    email = '',
    planTier = '',
    detectorState = null,
    observedJitterMs = null,
    nowMs = Date.now(),
  } = {}
) {
  ensureAccountSchema(db, nowMs);
  const cleanEmail = normalizeExternalEmail(email);
  const nonIdleBuckets = (buckets || []).filter((b) => !isIdleFull(b));
  const idleBuckets = (buckets || []).filter((b) => isIdleFull(b));
  const accState = listAccountsState(db, nowMs);
  const activeAcc = accState.accounts.find((a) => a.id === activeAccountId) || accState.accounts[0] || null;
  const jitter =
    observedJitterMs != null ? Number(observedJitterMs) : measureObservedJitterMs(db, activeAccountId, nowMs);
  const tolMs = computeAdaptiveToleranceMs(jitter);
  const wasIdleUncertain = detectorState?.state === 'IDLE_UNCERTAIN';

  // S1: Authoritative Email
  if (cleanEmail) {
    const matched = findAccountByEmail(db, cleanEmail);
    if (matched && matched.archivedAt == null) {
      if (matched.id === activeAccountId) {
        return {
          kind: 'same_account',
          origin: 'auto_email',
          confidence: 'exact',
          targetAccountId: matched.id,
          targetAccount: matched,
          email: cleanEmail,
          planTier,
          tolMs,
          nonIdleBuckets,
          shouldProbeIdentity: false,
          nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
        };
      }
      return {
        kind: 'email_match',
        origin: 'auto_email',
        confidence: 'exact',
        targetAccountId: matched.id,
        targetAccount: matched,
        email: cleanEmail,
        planTier,
        tolMs,
        nonIdleBuckets,
        shouldProbeIdentity: false,
        nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
      };
    }

    // Single-account mode with unbound default account: surface email for profile binding without blocking auto-quota
    if (!accState.multiAccountActive && !activeAcc?.externalEmail) {
      return {
        kind: 'same_account',
        origin: 'auto_email',
        confidence: 'exact',
        targetAccountId: activeAccountId,
        targetAccount: activeAcc,
        email: cleanEmail,
        planTier,
        tolMs,
        nonIdleBuckets,
        shouldProbeIdentity: false,
        unboundSingleAccountEmail: true,
        nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
      };
    }

    return {
      kind: 'new_email',
      origin: 'auto_email',
      confidence: 'exact',
      targetAccountId: null,
      targetAccount: null,
      email: cleanEmail,
      planTier,
      tolMs,
      nonIdleBuckets,
      shouldProbeIdentity: false,
      nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
    };
  }

  // S2: No authoritative email available -> inspect reset_time fingerprints (excluding idle-full buckets)
  const activeQuota = getQuotaStatus(db, pricingState, { accountId: activeAccountId }, nowMs);
  const activeSummaryMap = new Map();
  for (const s of activeQuota.summaries || []) {
    activeSummaryMap.set(`${s.pool}|${s.windowType}`, s);
  }

  // IDLE_UNCERTAIN guard: unexpired active account receives idle-full reading(s) (all-idle OR partially idle)
  const hasIdleContradiction = idleBuckets.some((ib) => {
    const s = activeSummaryMap.get(`${ib.pool}|${ib.windowType}`);
    const rem = Number(s?.latestAnchor?.remainingPct ?? 100);
    return Boolean(s && !s.cycleExpired && s.cycleResetAt != null && s.cycleResetAt > nowMs + tolMs && rem < 99.995);
  });
  if (nonIdleBuckets.length === 0 && idleBuckets.length > 0) {
    if (hasIdleContradiction) {
      return {
        kind: 'idle_uncertain',
        origin: null,
        confidence: null,
        targetAccountId: activeAccountId,
        targetAccount: activeAcc,
        email: '',
        planTier,
        tolMs,
        nonIdleBuckets,
        shouldProbeIdentity: true,
        nextDetectorState: { state: 'IDLE_UNCERTAIN', sinceMs: nowMs, prevAccountId: activeAccountId },
      };
    }
    return {
      kind: 'same_account',
      origin: null,
      confidence: null,
      targetAccountId: activeAccountId,
      targetAccount: activeAcc,
      email: '',
      planTier,
      tolMs,
      nonIdleBuckets,
      shouldProbeIdentity: false,
      nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
    };
  }

  // Check whether active account A exhibits an unexpected reset jump using unified tolMs
  let jumpDetected = false;
  for (const b of nonIdleBuckets) {
    const obsReset = b.localResetAt ?? b.resetAt;
    if (obsReset == null) continue;
    const s = activeSummaryMap.get(`${b.pool}|${b.windowType}`);
    if (s && !s.cycleExpired && s.cycleResetAt != null && s.cycleResetAt > nowMs + tolMs) {
      if (Math.abs(obsReset - s.cycleResetAt) > tolMs) {
        jumpDetected = true;
        break;
      }
    }
  }

  if (!jumpDetected && !wasIdleUncertain && hasIdleContradiction) {
    return {
      kind: 'idle_uncertain',
      origin: null,
      confidence: null,
      targetAccountId: activeAccountId,
      targetAccount: activeAcc,
      email: '',
      planTier,
      tolMs,
      nonIdleBuckets,
      shouldProbeIdentity: true,
      nextDetectorState: { state: 'IDLE_UNCERTAIN', sinceMs: nowMs, prevAccountId: activeAccountId },
    };
  }

  if (!jumpDetected && !wasIdleUncertain) {
    return {
      kind: 'same_account',
      origin: null,
      confidence: null,
      targetAccountId: activeAccountId,
      targetAccount: activeAcc,
      email: '',
      planTier,
      tolMs,
      nonIdleBuckets,
      shouldProbeIdentity: false,
      nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
    };
  }

  // Cross-account fingerprint matching on non-idle 7d buckets using identical unified tolMs
  const obs7d = nonIdleBuckets.filter((b) => b.windowType === '7d' && (b.localResetAt ?? b.resetAt) != null);
  const candidates = [];
  if (obs7d.length > 0) {
    for (const candAcc of accState.activeAccounts || []) {
      if (candAcc.id === activeAccountId) continue;
      const candQuota = getQuotaStatus(db, pricingState, { accountId: candAcc.id }, nowMs);
      let matched7d = 0;
      let conflicted = false;
      for (const ob of obs7d) {
        const obReset = ob.localResetAt ?? ob.resetAt;
        const cs = (candQuota.summaries || []).find((s) => s.pool === ob.pool && s.windowType === '7d');
        if (cs && cs.cycleResetAt != null && !cs.cycleExpired && cs.cycleResetAt > nowMs - tolMs) {
          if (Math.abs(obReset - cs.cycleResetAt) <= tolMs) {
            matched7d += 1;
          } else {
            conflicted = true;
            break;
          }
        }
      }
      if (!conflicted && matched7d > 0) {
        candidates.push({ account: candAcc, matched7d });
      }
    }
  }

  candidates.sort((a, b) => b.matched7d - a.matched7d);
  const dualMatches = candidates.filter((c) => c.matched7d >= 2);
  if (dualMatches.length === 1) {
    return {
      kind: 'fingerprint_high',
      origin: 'auto_fingerprint',
      confidence: 'high',
      targetAccountId: dualMatches[0].account.id,
      targetAccount: dualMatches[0].account,
      email: '',
      planTier,
      tolMs,
      nonIdleBuckets,
      shouldProbeIdentity: true,
      nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
    };
  }

  if (candidates.length === 1 && candidates[0].matched7d === 1) {
    return {
      kind: 'fingerprint_medium',
      origin: 'auto_fingerprint',
      confidence: 'medium',
      targetAccountId: candidates[0].account.id,
      targetAccount: candidates[0].account,
      email: '',
      planTier,
      tolMs,
      nonIdleBuckets,
      shouldProbeIdentity: true,
      nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
    };
  }

  // If we came from IDLE_UNCERTAIN and no other account's fingerprint matched -> accept next non-idle cycle as A (official global reset)!
  if (wasIdleUncertain) {
    return {
      kind: 'same_account',
      origin: null,
      confidence: null,
      targetAccountId: activeAccountId,
      targetAccount: activeAcc,
      email: '',
      planTier,
      tolMs,
      nonIdleBuckets,
      resolvedFromIdleUncertain: true,
      shouldProbeIdentity: false,
      nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
    };
  }

  if (jumpDetected) {
    return {
      kind: 'anomaly_unknown',
      origin: 'auto_fingerprint',
      confidence: 'medium',
      targetAccountId: null,
      targetAccount: null,
      email: '',
      planTier,
      tolMs,
      nonIdleBuckets,
      shouldProbeIdentity: true,
      ambiguousCandidates: candidates.map((c) => c.account.id),
      nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
    };
  }

  return {
    kind: 'same_account',
    origin: null,
    confidence: null,
    targetAccountId: activeAccountId,
    targetAccount: activeAcc,
    email: '',
    planTier,
    tolMs,
    nonIdleBuckets,
    resolvedFromIdleUncertain: wasIdleUncertain,
    shouldProbeIdentity: false,
    nextDetectorState: { state: 'NORMAL', sinceMs: nowMs, prevAccountId: null },
  };
}

/**
 * Step 2: Local-clock switch timestamp inference (`exact` <=5m, 5h/7d first-turn back-inference <=30m,
 * or `ambiguous` with exactly 2 crisp candidates).
 */
export function evaluateStep2(
  db,
  pricingState,
  { step1, activeAccountId = DEFAULT_ACCOUNT_ID, nowMs = Date.now(), lastConfirmedAtMs = null } = {}
) {
  const tDetect = Math.round(nowMs);
  const rawLo =
    lastConfirmedAtMs != null && Number.isFinite(Number(lastConfirmedAtMs))
      ? Math.round(Number(lastConfirmedAtMs))
      : resolveLastConfirmedAtMs(db, activeAccountId, tDetect);
  const tLo = Math.min(tDetect, Math.max(0, rawLo));

  // Fast-path: detection gap <= 5m -> exact at tDetect
  if (tDetect - tLo <= FAST_PATH_THRESHOLD_MS) {
    return {
      tSwitch: tDetect,
      tLo,
      tDetect,
      timeConfidence: 'exact',
      method: 'fast_path',
      downgradedOver30m: false,
      candidates: [{ kind: 'detect_time', ts: tDetect, label: 'detect_time' }],
    };
  }

  let allTurns = [];
  try {
    allTurns = db
      .prepare(
        `SELECT completed_at_ms, created_at_ms, pool, canonical_model_id, raw_model_id,
                uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
         FROM turns
         WHERE source = 'cli'
           AND COALESCE(completed_at_ms, created_at_ms, 0) >= ?
           AND COALESCE(completed_at_ms, created_at_ms, 0) <= ?
         ORDER BY COALESCE(completed_at_ms, created_at_ms, 0) ASC`
      )
      .all(Math.max(0, tLo - 2 * 60_000), tDetect);
  } catch {
    allTurns = [];
  }

  const turnsInWindow = allTurns.filter((t) => {
    const ts = turnTimestampMs(t);
    return ts >= tLo && ts <= tDetect;
  });
  const firstTurnInWindowTs = turnsInWindow.length > 0 ? turnTimestampMs(turnsInWindow[0]) : null;

  // Prefer 5h windows first (tighter), then 7d
  const nonIdle = Array.isArray(step1?.nonIdleBuckets) ? step1.nonIdleBuckets : [];
  const orderedBuckets = [
    ...nonIdle.filter((b) => b.windowType === '5h'),
    ...nonIdle.filter((b) => b.windowType === '7d'),
  ];

  for (const b of orderedBuckets) {
    const localResetAt = b.localResetAt ?? b.resetAt;
    if (localResetAt == null || b.remainingPct >= 99.995) continue;
    const windowMs = b.windowType === '5h' ? FIVE_H_MS : SEVEN_D_MS;
    const tStart = Math.round(localResetAt - windowMs);

    // Target account B's previous cycle for this (pool, windowType) must have expired before tStart
    if (step1?.targetAccountId) {
      const bStatus = getQuotaStatus(
        db,
        pricingState,
        { accountId: step1.targetAccountId, pool: b.pool, windowType: b.windowType },
        tStart
      );
      const bSum = bStatus?.summaries?.[0] || null;
      if (bSum && bSum.cycleResetAt != null && !bSum.cycleExpired && bSum.cycleResetAt > tStart + (step1.tolMs || 60_000)) {
        continue;
      }
    }

    // tStart must fall inside [tLo - 2m, tDetect]
    if (tStart < tLo - 2 * 60_000 || tStart > tDetect) {
      continue;
    }

    // First matching CLI turn in [tStart - 90s, tStart + 90s]
    const matchingTurns = allTurns.filter((t) => {
      const ts = turnTimestampMs(t);
      return ts >= tStart - 90_000 && ts <= tStart + 90_000 && (!t.pool || t.pool === b.pool);
    });
    if (matchingTurns.length === 0) continue;

    const turnKTs = turnTimestampMs(matchingTurns[0]);

    // Positive spend check in [turnKTs, tDetect]
    let spendUsd = 0;
    let totalTokens = 0;
    for (const t of allTurns) {
      const ts = turnTimestampMs(t);
      if (ts < turnKTs || ts > tDetect) continue;
      if (t.pool && t.pool !== b.pool) continue;
      const c = calculateTurnCost(t, pricingState);
      if (!c.unpriced && Number.isFinite(c.costUsd)) spendUsd += c.costUsd;
      totalTokens += Number(t.uncached_in || 0) + Number(t.cache_read || 0) + Number(t.total_out || 0);
    }
    if (spendUsd <= 0 && totalTokens <= 0) continue;

    const backdateMs = tDetect - turnKTs;
    // P1 #3 guard: auto-inferred switch time must strictly follow the latest recorded CLI/all switch
    let latestCliSwitchMs = 0;
    try {
      const swRow = db
        .prepare(
          `SELECT MAX(effective_from_ms) AS max_sw
           FROM account_switches
           WHERE (source = 'cli' OR source = 'all') AND effective_from_ms <= ?`
        )
        .get(tDetect);
      latestCliSwitchMs = Number(swRow?.max_sw || 0);
    } catch {
      latestCliSwitchMs = 0;
    }
    const crossesExistingSwitch = latestCliSwitchMs > 0 && turnKTs <= latestCliSwitchMs;

    if (backdateMs <= MAX_AUTO_BACKDATE_MS && !crossesExistingSwitch) {
      return {
        tSwitch: turnKTs,
        tLo,
        tDetect,
        timeConfidence: 'inferred_high',
        method: 'first_turn_inference',
        inferredBucket: { pool: b.pool, windowType: b.windowType },
        downgradedOver30m: false,
        candidates: [
          { kind: 'inferred_turn', ts: turnKTs, label: 'first_turn_in_window' },
          { kind: 'detect_time', ts: tDetect, label: 'detect_time' },
        ],
      };
    }

    // Safety cap (> 30 min): downgrade to ambiguous (B-level) for user confirmation
    return {
      tSwitch: null,
      tLo,
      tDetect,
      timeConfidence: 'ambiguous',
      method: 'over_30m_downgrade',
      inferredBucket: { pool: b.pool, windowType: b.windowType },
      inferredTurnTs: turnKTs,
      downgradedOver30m: true,
      candidates: [
        { kind: 'first_turn', ts: turnKTs, hasTurns: true, label: 'first_turn_in_window' },
        { kind: 'detect_time', ts: tDetect, label: 'detect_time' },
      ],
    };
  }

  return {
    tSwitch: null,
    tLo,
    tDetect,
    timeConfidence: 'ambiguous',
    method: 'ambiguous',
    downgradedOver30m: false,
    candidates: [
      {
        kind: 'first_turn',
        ts: firstTurnInWindowTs ?? tLo,
        hasTurns: firstTurnInWindowTs != null,
        label: firstTurnInWindowTs != null ? 'first_turn_in_window' : 'window_start',
      },
      { kind: 'detect_time', ts: tDetect, label: 'detect_time' },
    ],
  };
}

/**
 * Full 3-step detector entry point.
 * Evaluates Step 1 -> Step 2 -> Step 3 (A-level auto-apply vs B/C singleton pending proposal).
 */
export function evaluateAccountSwitchDetection(
  db,
  pricingState,
  {
    dataDir = '',
    activeAccountId = '',
    buckets = [],
    email = '',
    planTier = '',
    lastConfirmedAtMs = null,
    observedJitterMs = null,
    observedAtMs = null,
    readOnly = false,
    nowMs = Date.now(),
  } = {}
) {
  ensureAccountSchema(db, nowMs);
  const accState = listAccountsState(db, nowMs);
  const currentCliId = activeAccountId || accState.activeBySource?.cli || DEFAULT_ACCOUNT_ID;
  const prevDetState = loadDetectorState(dataDir);
  const existingPending = getPendingProposal(dataDir, nowMs);

  const step1 = evaluateStep1(db, pricingState, {
    activeAccountId: currentCliId,
    buckets,
    email,
    planTier,
    detectorState: prevDetState,
    observedJitterMs,
    nowMs,
  });

  const fpNow = buildObservedFingerprint(buckets);

  // Non-switch outcomes: same_account or idle_uncertain
  if (step1.kind === 'same_account') {
    if (!readOnly && dataDir) {
      // Clear pending proposal if authoritative email confirmed we are still on active account A
      if (step1.origin === 'auto_email' && existingPending) {
        clearPendingProposal(dataDir);
      }
      saveDetectorState(dataDir, {
        ...prevDetState,
        ...step1.nextDetectorState,
        observedBaseline: Object.keys(fpNow).length > 0 ? fpNow : prevDetState.observedBaseline,
      });
    }
    const stillPending = step1.origin === 'auto_email' ? null : existingPending;
    return {
      ok: true,
      level: 'none',
      action: step1.resolvedFromIdleUncertain ? 'accepted_idle_reset_as_current' : 'same_account',
      accountId: currentCliId,
      step1,
      step2: null,
      shouldProbeIdentity: false,
      pauseAnchorWrite: Boolean(stillPending),
      proposal: stillPending,
      offerDesktopSync: false,
      notice: prevDetState.lastAutoSwitchNotice,
    };
  }

  if (step1.kind === 'idle_uncertain') {
    if (!readOnly && dataDir) {
      saveDetectorState(dataDir, {
        ...prevDetState,
        ...step1.nextDetectorState,
      });
    }
    return {
      ok: true,
      level: 'none',
      action: 'idle_uncertain',
      accountId: currentCliId,
      step1,
      step2: null,
      shouldProbeIdentity: true,
      // Pause writing unconfirmed idle-full anchor over unexpired active cycle
      pauseAnchorWrite: true,
      proposal: existingPending,
      offerDesktopSync: false,
      notice: prevDetState.lastAutoSwitchNotice,
    };
  }

  // Step 2: timestamp inference
  const step2 = evaluateStep2(db, pricingState, {
    step1,
    activeAccountId: currentCliId,
    nowMs,
    lastConfirmedAtMs,
  });

  // Step 3: A-level vs B/C-level
  const isALevel =
    step1.kind === 'email_match' &&
    Boolean(step1.targetAccountId) &&
    (step2.timeConfidence === 'exact' ||
      (step2.timeConfidence === 'inferred_high' &&
        step2.tSwitch != null &&
        nowMs - step2.tSwitch <= MAX_AUTO_BACKDATE_MS));

  if (isALevel && !readOnly) {
    const targetAcc = step1.targetAccount;
    const mappedTier = mapPlanTierString(planTier);
    const shouldAutoUpdateTier =
      mappedTier !== 'unknown' && (!targetAcc?.tier || targetAcc.tier === 'unknown');

    const undoSnapshot = {
      prevActiveCliAccountId: currentCliId,
      ...(shouldAutoUpdateTier
        ? {
            prevAccountTier: {
              accountId: targetAcc.id,
              tier: targetAcc.tier || 'unknown',
              tierSource: targetAcc.tierSource || 'manual',
              tierChangedAt: targetAcc.tierChangedAt ?? null,
            },
          }
        : {}),
    };

    const swRes = addAccountSwitch(
      db,
      {
        accountId: targetAcc.id,
        source: 'cli',
        effectiveFromMs: step2.tSwitch,
        note: `Auto-detected (${step1.email})`,
        origin: 'auto_email',
        confidence: 'exact',
        undoSnapshot,
      },
      nowMs
    );

    if (shouldAutoUpdateTier) {
      updateAccount(
        db,
        { id: targetAcc.id, tier: mappedTier, tierSource: 'auto_plan_tier' },
        nowMs
      );
    }

    const accSettings = loadAccountsSettings(dataDir);
    const offerDesktopSync = Boolean(accSettings.syncDesktopAndCliTimeline);
    const notice = {
      switchId: swRes.switchEntry.id,
      fromAccountId: currentCliId,
      toAccountId: targetAcc.id,
      toAccountName: targetAcc.name,
      email: step1.email,
      effectiveFromMs: step2.tSwitch,
      timeConfidence: step2.timeConfidence,
      method: step2.method,
      offerDesktopSync,
      createdAt: nowMs,
    };

    if (dataDir) {
      clearPendingProposal(dataDir);
      saveDetectorState(dataDir, {
        state: 'NORMAL',
        sinceMs: nowMs,
        prevAccountId: null,
        observedBaseline: Object.keys(fpNow).length > 0 ? fpNow : null,
        lastAutoSwitchNotice: notice,
      });
    }

    return {
      ok: true,
      level: 'A',
      action: 'auto_applied',
      accountId: targetAcc.id,
      switchEntry: swRes.switchEntry,
      step1,
      step2,
      shouldProbeIdentity: false,
      pauseAnchorWrite: false,
      proposal: null,
      offerDesktopSync,
      notice,
    };
  }

  // B-level (account clear: email_match / fingerprint_high, timestamp ambiguous)
  // vs C-level (new_email / fingerprint_medium / anomaly_unknown)
  const level =
    step1.kind === 'email_match' || step1.kind === 'fingerprint_high' ? 'B' : 'C';
  const rank = SIGNAL_RANK[step1.kind] ?? 0;

  if (existingPending && !readOnly) {
    const oldRank = SIGNAL_RANK[existingPending.kind] ?? 0;
    const sameFp =
      Object.keys(fpNow).length > 0 &&
      existingPending.observedFingerprint &&
      fingerprintsMatchWithinTol(fpNow, existingPending.observedFingerprint, step1.tolMs);
    const sameIdentity =
      (existingPending.email || '') === (step1.email || '') &&
      (existingPending.suggestedAccountId || null) === (step1.targetAccountId || null);

    // Avoid duplicate spam AND never weaken a higher-rank pending proposal on the same fingerprint
    if (rank <= oldRank && (sameFp || (sameIdentity && Object.keys(fpNow).length === 0))) {
      saveDetectorState(dataDir, {
        ...prevDetState,
        ...step1.nextDetectorState,
        observedBaseline: Object.keys(fpNow).length > 0 ? fpNow : prevDetState.observedBaseline,
      });
      return {
        ok: true,
        level: existingPending.level || level,
        action: 'pending_deduped',
        accountId: currentCliId,
        step1,
        step2,
        shouldProbeIdentity: step1.shouldProbeIdentity,
        pauseAnchorWrite: true,
        proposal: existingPending,
        offerDesktopSync: false,
        notice: prevDetState.lastAutoSwitchNotice,
      };
    }
  }

  const observedBuckets = (buckets || [])
    .filter((b) => b && b.pool && b.windowType && Number.isFinite(Number(b.remainingPct)))
    .map((b) => {
      const resetAt = b.localResetAt ?? b.resetAt ?? null;
      const stepNum = Number(b.precisionStep);
      const resetPrecNum = Number(b.resetPrecisionMs);
      return {
        pool: b.pool,
        windowType: b.windowType,
        remainingPct: Number(b.remainingPct),
        precisionStep: Number.isFinite(stepNum) && stepNum > 0 ? stepNum : 0.01,
        resetAt,
        resetPrecisionMs:
          Number.isFinite(resetPrecNum) && resetPrecNum > 0
            ? resetPrecNum
            : resetAt != null
              ? 1000
              : null,
      };
    });

  const observedAt =
    Number.isFinite(Number(observedAtMs)) && Number(observedAtMs) > 0
      ? Math.round(Number(observedAtMs))
      : nowMs;

  const proposal = {
    id: `prop_${nowMs}`,
    level,
    kind: step1.kind,
    origin: step1.origin || 'auto_fingerprint',
    confidence: step1.confidence || 'medium',
    fromAccountId: currentCliId,
    suggestedAccountId: step1.targetAccountId || null,
    suggestedAccountName: step1.targetAccount?.name || null,
    email: step1.email || '',
    planTier: planTier || '',
    suggestedTier: mapPlanTierString(planTier),
    tolMs: step1.tolMs,
    timeConfidence: step2.timeConfidence,
    downgradedOver30m: Boolean(step2.downgradedOver30m),
    candidates: step2.candidates,
    observedFingerprint: fpNow,
    observedBuckets,
    observedAt,
    createdAt: existingPending?.createdAt || nowMs,
    updatedAt: nowMs,
    expiresAt: nowMs + PENDING_PROPOSAL_TTL_MS,
  };

  if (!readOnly && dataDir) {
    savePendingProposal(dataDir, proposal);
    saveDetectorState(dataDir, {
      ...prevDetState,
      ...step1.nextDetectorState,
      observedBaseline: Object.keys(fpNow).length > 0 ? fpNow : prevDetState.observedBaseline,
    });
  }

  return {
    ok: true,
    level,
    action: existingPending ? 'pending_replaced' : 'pending_created',
    accountId: currentCliId,
    step1,
    step2,
    shouldProbeIdentity: step1.shouldProbeIdentity,
    pauseAnchorWrite: true,
    proposal,
    offerDesktopSync: false,
    notice: prevDetState.lastAutoSwitchNotice,
  };
}

/**
 * Resolve (confirm or dismiss) the singleton pending switch proposal.
 */
export function resolvePendingProposal(db, dataDir, action = {}, nowMs = Date.now()) {
  ensureAccountSchema(db, nowMs);
  const proposal = getPendingProposal(dataDir, nowMs);
  const decision = String(action.decision || '').trim().toLowerCase();
  const reqProposalId = action.proposalId ? String(action.proposalId).trim() : '';

  if (reqProposalId && (!proposal || proposal.id !== reqProposalId)) {
    throw new Error('Pending switch proposal has expired or been superseded; please refresh.');
  }

  if (decision === 'dismiss') {
    clearPendingProposal(dataDir);
    const prevDet = loadDetectorState(dataDir);
    saveDetectorState(dataDir, {
      ...prevDet,
      state: 'NORMAL',
      sinceMs: nowMs,
      prevAccountId: null,
    });
    return {
      ok: true,
      resolved: true,
      decision: 'dismissed',
      proposal: null,
      state: listAccountsState(db, nowMs),
    };
  }

  if (decision !== 'confirm') {
    throw new Error('Proposal action decision must be "confirm" or "dismiss"');
  }

  let targetAccountId = String(action.accountId || proposal?.suggestedAccountId || '').trim();
  let createdAccount = null;

  if (!targetAccountId && action.createAccount && typeof action.createAccount === 'object') {
    const createPayload = {
      name: action.createAccount.name || action.createAccount.externalEmail || proposal?.email || 'New Account',
      color: action.createAccount.color,
      externalEmail: action.createAccount.externalEmail ?? proposal?.email ?? '',
      tier: action.createAccount.tier || proposal?.suggestedTier || 'unknown',
      tierSource: action.createAccount.tier ? 'manual' : proposal?.suggestedTier && proposal.suggestedTier !== 'unknown' ? 'auto_plan_tier' : 'manual',
    };
    const res = createAccount(db, createPayload, nowMs);
    createdAccount = res.account;
    targetAccountId = res.account.id;
  }

  if (!targetAccountId) {
    throw new Error('accountId or createAccount is required to confirm switch proposal');
  }

  const accState = listAccountsState(db, nowMs);
  const targetAcc = accState.accounts.find((a) => a.id === targetAccountId);
  if (!targetAcc) {
    throw new Error(`Account "${targetAccountId}" not found`);
  }

  const effMs =
    action.effectiveFromMs != null && action.effectiveFromMs !== ''
      ? Math.round(Number(action.effectiveFromMs))
      : proposal?.candidates?.[0]?.ts ?? nowMs;
  const source = action.source === 'all' || action.source === 'desktop' ? action.source : 'cli';

  const emailToBind = normalizeExternalEmail(action.bindEmail ?? proposal?.email);
  // Pre-validate email binding BEFORE committing the switch so a conflict never leaves a half-committed switch!
  if (emailToBind && !targetAcc.externalEmail) {
    const emailOwner = findAccountByEmail(db, emailToBind);
    if (emailOwner && emailOwner.id !== targetAccountId) {
      throw new Error(
        `Email "${emailToBind}" is already bound to account "${emailOwner.name}" (${emailOwner.id})`
      );
    }
  }
  const tierToApply =
    proposal?.suggestedTier && proposal.suggestedTier !== 'unknown' && targetAcc.tier === 'unknown'
      ? proposal.suggestedTier
      : null;

  const undoSnapshot = {
    prevActiveCliAccountId: proposal?.fromAccountId || accState.activeBySource?.cli || DEFAULT_ACCOUNT_ID,
    ...(tierToApply
      ? {
          prevAccountTier: {
            accountId: targetAcc.id,
            tier: targetAcc.tier || 'unknown',
            tierSource: targetAcc.tierSource || 'manual',
            tierChangedAt: targetAcc.tierChangedAt ?? null,
          },
        }
      : {}),
  };

  const swRes = addAccountSwitch(
    db,
    {
      accountId: targetAccountId,
      source,
      effectiveFromMs: effMs,
      note: action.note || (proposal?.email ? `Confirmed (${proposal.email})` : 'Confirmed switch proposal'),
      origin: proposal?.origin || 'auto_fingerprint',
      confidence: proposal?.confidence || 'medium',
      undoSnapshot,
    },
    nowMs
  );

  if ((emailToBind && !targetAcc.externalEmail) || tierToApply) {
    updateAccount(
      db,
      {
        id: targetAccountId,
        ...(emailToBind && !targetAcc.externalEmail ? { externalEmail: emailToBind } : {}),
        ...(tierToApply ? { tier: tierToApply, tierSource: 'auto_plan_tier' } : {}),
      },
      nowMs
    );
  }

  clearPendingProposal(dataDir);
  const prevDet = loadDetectorState(dataDir);
  saveDetectorState(dataDir, {
    ...prevDet,
    state: 'NORMAL',
    sinceMs: nowMs,
    prevAccountId: null,
  });

  return {
    ok: true,
    resolved: true,
    decision: 'confirmed',
    accountId: targetAccountId,
    effectiveFromMs: effMs,
    switchEntry: swRes.switchEntry,
    createdAccount,
    proposal: null,
    proposalSnapshot: proposal || null,
    state: listAccountsState(db, nowMs),
  };
}

export function clearAutoSwitchNotice(dataDir) {
  if (!dataDir) return;
  const prev = loadDetectorState(dataDir);
  if (prev.lastAutoSwitchNotice) {
    saveDetectorState(dataDir, { ...prev, lastAutoSwitchNotice: null });
  }
}
