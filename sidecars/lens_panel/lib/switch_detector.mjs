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
const GLOBAL_RESET_GUARD_MS = 30 * 60_000;

function hasRecentOfficialGlobalReset(db, nowMs, guardMs = GLOBAL_RESET_GUARD_MS) {
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quota_global_resets'")
      .get();
    if (!exists) return false;
    const row = db
      .prepare(
        `SELECT 1 FROM quota_global_resets
         WHERE reset_at >= ? AND reset_at <= ?
         LIMIT 1`
      )
      .get(nowMs - guardMs, nowMs + guardMs);
    return Boolean(row);
  } catch {
    return false;
  }
}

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
  if (!Number.isInteger(Number(prop.revision)) || Number(prop.revision) < 1) {
    prop.revision = 1;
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
 * Score textual similarity between an email local-part (before `@`, stripping `+tag` & domain)
 * and an unbound account's display name (e.g., `alice063@example.com` <-> `063`,
 * `dev200112@example.com` <-> `0112`, `alex.work@example.com` <-> `Alex`).
 * Returns 0..100 (0 = no meaningful match).
 */
export function scoreEmailLocalVsAccountName(email, accountName) {
  const rawLocal = String(email || '').trim().toLowerCase().split('@')[0] || '';
  const localBase = (rawLocal.split('+')[0] || rawLocal).trim();
  const rawName = String(accountName || '').trim().toLowerCase();
  if (!localBase || !rawName) return 0;
  if (rawName === localBase) return 100;

  const localCompact = localBase.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  const nameCompact = rawName.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  if (!localCompact || !nameCompact) return 0;
  if (nameCompact === localCompact) return 100;
  // Avoid noisy 1-character false matches (e.g., "a" matching every email)
  if (nameCompact.length < 2 || localCompact.length < 2) return 0;

  // Split local-part by separators AND letter<->digit boundaries (e.g. "alice063" -> ["alice", "063"])
  const sepTokens = localBase
    .split(/[._\-\s]+/)
    .map((s) => s.replace(/[^a-z0-9\u4e00-\u9fff]+/g, ''))
    .filter(Boolean);
  const splitTokens = new Set();
  for (const tok of sepTokens) {
    splitTokens.add(tok);
    const pieces = tok.match(/[a-z]+|[0-9]+|[\u4e00-\u9fff]+/g) || [];
    for (const p of pieces) {
      if (p.length >= 2) splitTokens.add(p);
    }
  }
  if (splitTokens.has(nameCompact)) {
    return 88 + Math.min(8, nameCompact.length);
  }

  // Clean prefix or suffix match (e.g. "0112" suffix of "dev200112", "al" prefix of "alicework")
  if (
    localCompact.endsWith(nameCompact) ||
    localCompact.startsWith(nameCompact) ||
    nameCompact.endsWith(localCompact) ||
    nameCompact.startsWith(localCompact)
  ) {
    const overlapLen = Math.min(nameCompact.length, localCompact.length);
    return 72 + Math.min(12, overlapLen * 2);
  }

  // Internal substring match (require >= 3 chars so short random pairs don't collide)
  if (
    (nameCompact.length >= 3 && localCompact.includes(nameCompact)) ||
    (localCompact.length >= 3 && nameCompact.includes(localCompact))
  ) {
    return 62;
  }

  // Character bigram Dice similarity for near-matches / typos (require >= 3 chars each)
  if (nameCompact.length >= 3 && localCompact.length >= 3) {
    const bigrams = (s) => {
      const m = new Map();
      for (let i = 0; i < s.length - 1; i++) {
        const bg = s.slice(i, i + 2);
        m.set(bg, (m.get(bg) || 0) + 1);
      }
      return m;
    };
    const b1 = bigrams(nameCompact);
    const b2 = bigrams(localCompact);
    let inter = 0;
    for (const [bg, c1] of b1.entries()) {
      const c2 = b2.get(bg) || 0;
      if (c2 > 0) inter += Math.min(c1, c2);
    }
    const dice = (2 * inter) / (nameCompact.length - 1 + (localCompact.length - 1));
    if (dice >= 0.45) {
      return Math.round(dice * 55);
    }
  }

  return 0;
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

    // Suggest the best matching unbound existing account (never an already-bound account):
    // 1) Unique 7d reset-time fingerprint match among unbound active accounts (including activeAcc)
    // 2) Unique email local-part <-> account name text similarity match among non-conflicting unbound accounts
    // 3) Otherwise, activeAcc itself if unbound and not conflicting with its active 7d reset fingerprint
    let suggestedAcc = null;
    let suggestedReason = null;
    const unboundActive = (accState.activeAccounts || []).filter((a) => !a.externalEmail && a.archivedAt == null);
    if (unboundActive.length > 0) {
      const obs7dForNew = nonIdleBuckets.filter((b) => b.windowType === '7d' && (b.localResetAt ?? b.resetAt) != null);
      const nonConflictingUnbound = [];
      const fpMatches = [];
      for (const candAcc of unboundActive) {
        let matched7d = 0;
        let conflicted = false;
        if (obs7dForNew.length > 0) {
          const candQuota = getQuotaStatus(db, pricingState, { accountId: candAcc.id }, nowMs);
          for (const ob of obs7dForNew) {
            const obReset = ob.localResetAt ?? ob.resetAt;
            const cs = (candQuota.summaries || []).find((s) => s.pool === ob.pool && s.windowType === '7d');
            if (cs && cs.cycleResetAt != null && !cs.cycleExpired && cs.cycleResetAt > nowMs - tolMs) {
              if (Math.abs(obReset - cs.cycleResetAt) <= tolMs) matched7d += 1;
              else {
                conflicted = true;
                break;
              }
            }
          }
        }
        if (!conflicted) {
          nonConflictingUnbound.push(candAcc);
          if (matched7d > 0) {
            fpMatches.push({ account: candAcc, matched7d, isActive: candAcc.id === activeAccountId });
          }
        }
      }
      if (fpMatches.length > 0) {
        fpMatches.sort((a, b) => b.matched7d - a.matched7d || Number(b.isActive) - Number(a.isActive));
        if (fpMatches.length === 1 || (fpMatches.length > 1 && fpMatches[0].matched7d > fpMatches[1].matched7d)) {
          suggestedAcc = fpMatches[0].account;
          suggestedReason = 'fingerprint_match';
        }
      }
      if (!suggestedAcc && nonConflictingUnbound.length > 0) {
        const nameMatches = nonConflictingUnbound
          .map((acc) => ({
            account: acc,
            score: scoreEmailLocalVsAccountName(cleanEmail, acc.name),
            isActive: acc.id === activeAccountId,
          }))
          .filter((x) => x.score >= 40)
          .sort((a, b) => b.score - a.score || Number(b.isActive) - Number(a.isActive));
        if (
          nameMatches.length === 1 ||
          (nameMatches.length > 1 &&
            (nameMatches[0].score > nameMatches[1].score ||
              (nameMatches[0].score === nameMatches[1].score && nameMatches[0].isActive && !nameMatches[1].isActive)))
        ) {
          suggestedAcc = nameMatches[0].account;
          suggestedReason = 'email_name_match';
        }
      }
      if (!suggestedAcc && activeAcc && nonConflictingUnbound.some((a) => a.id === activeAcc.id)) {
        suggestedAcc = activeAcc;
        suggestedReason = 'active_unbound';
      }
    }

    return {
      kind: 'new_email',
      origin: 'auto_email',
      confidence: 'exact',
      targetAccountId: suggestedAcc?.id || null,
      targetAccount: suggestedAcc || null,
      suggestedReason,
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

  // Cross-account fingerprint matching on deduplicated non-idle 7d buckets (one per distinct pool)
  const obs7dByPool = new Map();
  for (const b of nonIdleBuckets) {
    if (b.windowType !== '7d' || (b.localResetAt ?? b.resetAt) == null) continue;
    const prev = obs7dByPool.get(b.pool);
    const curPrec = Number(b.precisionStep || 1);
    const prevPrec = prev ? Number(prev.precisionStep || 1) : Infinity;
    if (!prev || curPrec < prevPrec) {
      obs7dByPool.set(b.pool, b);
    }
  }
  const obs7d = [...obs7dByPool.values()];
  const candidates = [];
  if (obs7d.length > 0) {
    for (const candAcc of accState.activeAccounts || []) {
      if (candAcc.id === activeAccountId) continue;
      const candQuota = getQuotaStatus(db, pricingState, { accountId: candAcc.id }, nowMs);
      let matched7d = 0;
      let nonDegenerateMatched = 0;
      let conflicted = false;
      for (const ob of obs7d) {
        const obReset = ob.localResetAt ?? ob.resetAt;
        const cs = (candQuota.summaries || []).find((s) => s.pool === ob.pool && s.windowType === '7d');
        if (cs && cs.cycleResetAt != null && !cs.cycleExpired && cs.cycleResetAt > nowMs - tolMs) {
          if (Math.abs(obReset - cs.cycleResetAt) <= tolMs) {
            matched7d += 1;
            const remPct = Number(ob.remainingPct);
            if (Number.isFinite(remPct) && remPct < 99.5) {
              nonDegenerateMatched += 1;
            }
          } else {
            conflicted = true;
            break;
          }
        }
      }
      if (!conflicted && matched7d > 0) {
        candidates.push({ account: candAcc, matched7d, nonDegenerateMatched });
      }
    }
  }

  candidates.sort((a, b) => b.matched7d - a.matched7d);
  const dualMatches = candidates.filter((c) => c.matched7d >= 2);
  if (dualMatches.length === 1) {
    // Also verify whether the currently active account itself is contradicted on at least one observed 7d pool.
    // If active account A still matches every observed 7d reset (e.g. A & B share identical 7d resets and only
    // A's 5h jumped), B is NOT strictly unique and must stay as a confirmation proposal rather than auto-switching!
    let activeMatchesAll7d = obs7d.length > 0;
    let active7dContradicted = false;
    for (const ob of obs7d) {
      const obReset = ob.localResetAt ?? ob.resetAt;
      const as = activeSummaryMap.get(`${ob.pool}|7d`);
      if (as && as.cycleResetAt != null && !as.cycleExpired && as.cycleResetAt > nowMs - tolMs) {
        if (Math.abs(obReset - as.cycleResetAt) > tolMs) {
          active7dContradicted = true;
          activeMatchesAll7d = false;
        }
      } else {
        activeMatchesAll7d = false;
      }
    }
    // Strict uniqueness for auto-apply: zero other non-conflicting candidates matching even 1 pool,
    // AND active account is genuinely excluded on 7d evidence (or has no matching 7d cycle).
    const strictUnique = candidates.length === 1 && !activeMatchesAll7d && (active7dContradicted || obs7d.every((ob) => {
      const as = activeSummaryMap.get(`${ob.pool}|7d`);
      return !as || as.cycleResetAt == null || as.cycleExpired || Math.abs((ob.localResetAt ?? ob.resetAt) - as.cycleResetAt) > tolMs;
    }));
    const nonDegenerateDualMatch = dualMatches[0].nonDegenerateMatched >= 2;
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
      strictUnique,
      nonDegenerateDualMatch,
      enteredFromIdleUncertain: wasIdleUncertain,
      matchedPools: dualMatches[0].matched7d,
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
  {
    step1,
    activeAccountId = DEFAULT_ACCOUNT_ID,
    nowMs = Date.now(),
    lastConfirmedAtMs = null,
    includeDesktopSwitches = false,
    wizardCompletedAtMs = null,
    watcherEventAtMs = null,
  } = {}
) {
  const tDetect = Math.round(nowMs);
  const rawLo =
    lastConfirmedAtMs != null && Number.isFinite(Number(lastConfirmedAtMs))
      ? Math.round(Number(lastConfirmedAtMs))
      : resolveLastConfirmedAtMs(db, activeAccountId, tDetect);
  const tLo = Math.min(tDetect, Math.max(0, rawLo));

  // Verified CLI login wizard completion timestamp (strictly bounded within [tLo, tDetect])
  const wizTs =
    wizardCompletedAtMs != null && Number.isFinite(Number(wizardCompletedAtMs))
      ? Math.round(Number(wizardCompletedAtMs))
      : null;
  if (wizTs != null && wizTs >= tLo && wizTs <= tDetect) {
    return {
      tSwitch: wizTs,
      tLo,
      tDetect,
      timeConfidence: 'exact',
      method: 'login_wizard',
      downgradedOver30m: false,
      candidates: [{ kind: 'login_wizard', ts: wizTs, label: 'login_wizard' }],
    };
  }

  // Real-time login / switch watcher event timestamp (bounded within [tLo, tDetect], not crossing a newer switch)
  const watchTs =
    watcherEventAtMs != null && Number.isFinite(Number(watcherEventAtMs))
      ? Math.round(Number(watcherEventAtMs))
      : null;
  if (watchTs != null && watchTs >= tLo && watchTs <= tDetect) {
    let latestSwForWatcher = 0;
    try {
      const srcFilter = includeDesktopSwitches
        ? "source IN ('cli', 'all', 'desktop')"
        : "(source = 'cli' OR source = 'all')";
      const swRow = db
        .prepare(
          `SELECT MAX(effective_from_ms) AS max_sw
           FROM account_switches
           WHERE ${srcFilter} AND effective_from_ms <= ?`
        )
        .get(tDetect);
      latestSwForWatcher = Number(swRow?.max_sw || 0);
    } catch {
      latestSwForWatcher = 0;
    }
    if (!(latestSwForWatcher > 0 && watchTs <= latestSwForWatcher)) {
      return {
        tSwitch: watchTs,
        tLo,
        tDetect,
        timeConfidence: 'exact',
        method: 'watcher_event',
        downgradedOver30m: false,
        candidates: [{ kind: 'watcher_event', ts: watchTs, label: 'watcher_event' }],
      };
    }
  }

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
    // Auto-inferred switch time must strictly follow the latest recorded switch on covered timelines
    // (include Desktop switches when default both-sides sync is enabled so a newer Desktop switch isn't silently bypassed).
    let latestSwitchMs = 0;
    try {
      const srcFilter = includeDesktopSwitches
        ? "source IN ('cli', 'all', 'desktop')"
        : "(source = 'cli' OR source = 'all')";
      const swRow = db
        .prepare(
          `SELECT MAX(effective_from_ms) AS max_sw
           FROM account_switches
           WHERE ${srcFilter} AND effective_from_ms <= ?`
        )
        .get(tDetect);
      latestSwitchMs = Number(swRow?.max_sw || 0);
    } catch {
      latestSwitchMs = 0;
    }
    const crossesExistingSwitch = latestSwitchMs > 0 && turnKTs <= latestSwitchMs;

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

    // Safety cap (> 30 min) or switch-timeline conflict: downgrade to ambiguous (B-level) for user confirmation.
    // When `crossesExistingSwitch` triggered the downgrade (e.g., Desktop already has a newer switch),
    // place `detect_time` FIRST so default confirm covers both timelines cleanly while keeping `first_turn` selectable.
    const candidates = crossesExistingSwitch
      ? [
          { kind: 'detect_time', ts: tDetect, label: 'detect_time' },
          { kind: 'first_turn', ts: turnKTs, hasTurns: true, label: 'first_turn_in_window' },
        ]
      : [
          { kind: 'first_turn', ts: turnKTs, hasTurns: true, label: 'first_turn_in_window' },
          { kind: 'detect_time', ts: tDetect, label: 'detect_time' },
        ];
    return {
      tSwitch: null,
      tLo,
      tDetect,
      timeConfidence: 'ambiguous',
      method: crossesExistingSwitch ? 'switch_conflict_downgrade' : 'over_30m_downgrade',
      inferredBucket: { pool: b.pool, windowType: b.windowType },
      inferredTurnTs: turnKTs,
      downgradedOver30m: !crossesExistingSwitch,
      crossesExistingSwitch,
      candidates,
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
    wizardCompletedAtMs = null,
    watcherEventAtMs = null,
    anchorSource = 'auto_agy_cli',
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

  const accSettingsForStep2 = loadAccountsSettings(dataDir);
  const desktopModeForStep2 =
    accSettingsForStep2.desktopSyncMode || (accSettingsForStep2.syncDesktopAndCliTimeline ? 'auto' : 'prompt');
  const currentDesktopId = accState.activeBySource?.desktop || DEFAULT_ACCOUNT_ID;
  const timelinesAligned = currentDesktopId === currentCliId;
  // Default both-sides sync applies only in `auto` mode when Desktop & CLI are currently aligned (or Desktop is already
  // on the target account). In `prompt` mode (default on Linux), switch CLI only and show the top Sync Desktop banner.
  // In `off` mode, switch CLI only and never show a Desktop sync banner.
  const autoSourcePlan =
    desktopModeForStep2 === 'auto' &&
    (timelinesAligned || (Boolean(step1.targetAccountId) && currentDesktopId === step1.targetAccountId))
      ? 'all'
      : 'cli';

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
  const detectNowMs = Math.min(observedAt, nowMs);

  // Step 2: timestamp inference
  const step2 = evaluateStep2(db, pricingState, {
    step1,
    activeAccountId: currentCliId,
    nowMs: detectNowMs,
    lastConfirmedAtMs,
    includeDesktopSwitches: autoSourcePlan === 'all',
    wizardCompletedAtMs,
    watcherEventAtMs,
  });

  // Guard: when auto-applying to both timelines ('all'), if Desktop already has a switch newer than step2.tSwitch
  // pointing to a different account, downgrade to a B-level confirmation proposal instead of silently leaving Desktop behind.
  const desktopLatestSw = accState.activeSwitchBySource?.desktop || null;
  const desktopNewerConflict = Boolean(
    autoSourcePlan === 'all' &&
      step2.tSwitch != null &&
      desktopLatestSw &&
      Number(desktopLatestSw.effectiveFromMs) > Number(step2.tSwitch) &&
      desktopLatestSw.accountId !== step1.targetAccountId
  );

  // Step 3: A-level vs B/C-level (split deterministic email toggle vs opt-in statistical fingerprint toggle)
  const timeOkForAuto =
    step2.timeConfidence === 'exact' ||
    (step2.timeConfidence === 'inferred_high' &&
      step2.tSwitch != null &&
      nowMs - step2.tSwitch <= MAX_AUTO_BACKDATE_MS);

  const allowEmailAuto = accSettingsForStep2.autoApplyEmailSwitch !== false;
  const allowFingerprintAuto = Boolean(accSettingsForStep2.autoApplyFingerprintSwitch);
  const existingPendingHasStrongerEmail = Boolean(existingPending?.email);

  const canAutoEmail =
    allowEmailAuto &&
    step1.kind === 'email_match' &&
    Boolean(step1.targetAccountId);

  const canAutoFingerprint =
    allowFingerprintAuto &&
    step1.kind === 'fingerprint_high' &&
    Boolean(step1.targetAccountId) &&
    Boolean(step1.strictUnique) &&
    Boolean(step1.nonDegenerateDualMatch) &&
    !step1.enteredFromIdleUncertain &&
    !existingPendingHasStrongerEmail &&
    !hasRecentOfficialGlobalReset(db, detectNowMs);

  const isALevel = !desktopNewerConflict && timeOkForAuto && (canAutoEmail || canAutoFingerprint);

  if (isALevel && !readOnly) {
    const targetAcc = step1.targetAccount;
    const mappedTier = mapPlanTierString(planTier);
    const shouldAutoUpdateTier =
      mappedTier !== 'unknown' && (!targetAcc?.tier || targetAcc.tier === 'unknown');

    const autoSource = autoSourcePlan;
    const undoSnapshot = {
      prevActiveCliAccountId: currentCliId,
      ...(autoSource === 'all'
        ? { prevActiveDesktopAccountId: currentDesktopId }
        : {}),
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

    const isFpAuto = step1.kind === 'fingerprint_high';
    const swRes = addAccountSwitch(
      db,
      {
        accountId: targetAcc.id,
        source: autoSource,
        effectiveFromMs: step2.tSwitch,
        note: isFpAuto
          ? `Auto-detected (unique ${step1.matchedPools || 2}-pool 7d fingerprint)`
          : `Auto-detected (${step1.email})`,
        origin: isFpAuto ? 'auto_fingerprint' : 'auto_email',
        confidence: isFpAuto ? 'high' : 'exact',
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

    const offerDesktopSync =
      desktopModeForStep2 !== 'off' && autoSource === 'cli' && currentDesktopId !== targetAcc.id;
    const notice = {
      switchId: swRes.switchEntry.id,
      fromAccountId: currentCliId,
      toAccountId: targetAcc.id,
      toAccountName: targetAcc.name,
      email: step1.email || targetAcc.externalEmail || '',
      basis: isFpAuto ? 'fingerprint_high' : 'email_match',
      origin: isFpAuto ? 'auto_fingerprint' : 'auto_email',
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
    // Only treat email as differing when BOTH samples carry an authoritative email and they disagree;
    // a weaker email-less fingerprint sample must NEVER replace an existing stronger authoritative email proposal.
    const emailDiffers = Boolean(
      step1.email &&
        existingPending.email &&
        normalizeExternalEmail(step1.email) !== normalizeExternalEmail(existingPending.email)
    );

    // Avoid duplicate spam AND never weaken a higher-rank pending proposal on the same fingerprint,
    // while always replacing when two different authoritative emails are observed.
    // When identity is strictly consistent and a newer same-sample quota snapshot arrives, keep the
    // existing proposal ID while atomically refreshing its observedBuckets/observedAt/fingerprint.
    if (!emailDiffers && rank <= oldRank && (sameFp || (sameIdentity && Object.keys(fpNow).length === 0))) {
      const existingEmailNorm = normalizeExternalEmail(existingPending.email);
      const step1EmailNorm = normalizeExternalEmail(step1.email);
      const prevObsAt = Number(existingPending.observedAt || 0);
      const identityMatchesForSample = existingEmailNorm
        ? step1EmailNorm === existingEmailNorm
        : !step1EmailNorm &&
          sameFp &&
          (existingPending.suggestedAccountId || null) === (step1.targetAccountId || null);

      let activeProposal = existingPending;
      if (identityMatchesForSample && observedBuckets.length > 0 && observedAt >= prevObsAt) {
        const nextPlanTier = step1EmailNorm
          ? planTier || existingPending.planTier || ''
          : existingPending.planTier || '';
        const bucketsChanged =
          observedAt > prevObsAt ||
          JSON.stringify(observedBuckets) !== JSON.stringify(existingPending.observedBuckets || []) ||
          nextPlanTier !== (existingPending.planTier || '');
        if (bucketsChanged) {
          const prevRev =
            Number.isInteger(Number(existingPending.revision)) && Number(existingPending.revision) >= 1
              ? Math.round(Number(existingPending.revision))
              : 1;
          activeProposal = {
            ...existingPending,
            revision: prevRev + 1,
            planTier: nextPlanTier,
            suggestedTier: nextPlanTier
              ? mapPlanTierString(nextPlanTier)
              : existingPending.suggestedTier || 'unknown',
            observedFingerprint: Object.keys(fpNow).length > 0 ? fpNow : existingPending.observedFingerprint,
            observedBuckets,
            anchorSource: anchorSource || existingPending.anchorSource || 'auto_agy_cli',
            observedAt,
            updatedAt: nowMs,
            expiresAt: nowMs + PENDING_PROPOSAL_TTL_MS,
          };
          savePendingProposal(dataDir, activeProposal);
        }
      }
      saveDetectorState(dataDir, {
        ...prevDetState,
        ...step1.nextDetectorState,
        observedBaseline: Object.keys(fpNow).length > 0 ? fpNow : prevDetState.observedBaseline,
      });
      return {
        ok: true,
        level: activeProposal.level || level,
        action: 'pending_deduped',
        accountId: currentCliId,
        step1,
        step2,
        shouldProbeIdentity: step1.shouldProbeIdentity,
        pauseAnchorWrite: true,
        proposal: activeProposal,
        offerDesktopSync: false,
        notice: prevDetState.lastAutoSwitchNotice,
      };
    }
  }

  const proposalCandidates = desktopNewerConflict
    ? [
        ...(step2.candidates || []).filter((c) => c.kind === 'detect_time'),
        ...(step2.candidates || []).filter((c) => c.kind !== 'detect_time'),
      ]
    : step2.candidates;

  const proposal = {
    id: `prop_${nowMs}`,
    revision: 1,
    level,
    kind: step1.kind,
    origin: step1.origin || 'auto_fingerprint',
    confidence: step1.confidence || 'medium',
    fromAccountId: currentCliId,
    suggestedAccountId: step1.targetAccountId || null,
    suggestedAccountName: step1.targetAccount?.name || null,
    suggestedReason: step1.suggestedReason || null,
    email: step1.email || '',
    planTier: planTier || '',
    suggestedTier: mapPlanTierString(planTier),
    tolMs: step1.tolMs,
    timeConfidence: step2.timeConfidence,
    downgradedOver30m: Boolean(step2.downgradedOver30m),
    candidates: proposalCandidates,
    observedFingerprint: fpNow,
    observedBuckets,
    anchorSource: anchorSource || 'auto_agy_cli',
    observedAt,
    createdAt: existingPending?.createdAt || nowMs,
    updatedAt: nowMs,
    expiresAt: nowMs + PENDING_PROPOSAL_TTL_MS,
  };

  if (!readOnly && dataDir) {
    savePendingProposal(dataDir, proposal);
    // A newer switch proposal supersedes any stale prior auto-switch notice so conflicting banners never coexist.
    saveDetectorState(dataDir, {
      ...prevDetState,
      ...step1.nextDetectorState,
      observedBaseline: Object.keys(fpNow).length > 0 ? fpNow : prevDetState.observedBaseline,
      lastAutoSwitchNotice: null,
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
    notice: null,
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
  if (decision === 'confirm' && action.expectedRevision != null && action.expectedRevision !== '') {
    const reqRev = Number(action.expectedRevision);
    const curRev =
      Number.isInteger(Number(proposal?.revision)) && Number(proposal?.revision) >= 1
        ? Math.round(Number(proposal.revision))
        : 1;
    if (!Number.isInteger(reqRev) || !proposal || reqRev !== curRev) {
      throw new Error('Pending switch proposal has been updated with a newer sample; please refresh.');
    }
  }
  if (decision === 'confirm' && action.expectedObservedAt != null && action.expectedObservedAt !== '') {
    const reqObs = Number(action.expectedObservedAt);
    const curObs = Number(proposal?.observedAt || 0);
    if (!Number.isFinite(reqObs) || !proposal || Math.round(reqObs) !== Math.round(curObs)) {
      throw new Error('Pending switch proposal has been updated with a newer sample; please refresh.');
    }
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

  // Validate effectiveFromMs UPFRONT before any DB mutation (including createAccount or no-op switch skip)
  // so invalid or future timestamps (> nowMs + 5m) always fail atomically with zero partial writes.
  const rawEff =
    action.effectiveFromMs != null && action.effectiveFromMs !== ''
      ? action.effectiveFromMs
      : proposal?.candidates?.[0]?.ts ?? nowMs;
  if (typeof rawEff === 'boolean' || Array.isArray(rawEff)) {
    throw new Error('Invalid effectiveFromMs');
  }
  const effNum = Number(rawEff);
  if (!Number.isFinite(effNum) || effNum < 0) {
    throw new Error('Invalid effectiveFromMs');
  }
  const effMs = Math.round(effNum);
  if (effMs > nowMs + 5 * 60 * 1000) {
    throw new Error('Switch timestamp cannot be more than 5 minutes in the future');
  }

  let accState = listAccountsState(db, nowMs);
  const accSettings = loadAccountsSettings(dataDir);
  const desktopMode = accSettings.desktopSyncMode || (accSettings.syncDesktopAndCliTimeline ? 'auto' : 'prompt');
  const preCliId = accState.activeBySource?.cli || DEFAULT_ACCOUNT_ID;
  const preDesktopId = accState.activeBySource?.desktop || DEFAULT_ACCOUNT_ID;
  const defaultSource = desktopMode === 'auto' && preCliId === preDesktopId ? 'all' : 'cli';
  const source =
    action.source === 'all' || action.source === 'cli' || action.source === 'desktop'
      ? action.source
      : defaultSource;

  let targetAccountId = String(action.accountId || '').trim();
  const isCreateMode = !targetAccountId && Boolean(action.createAccount && typeof action.createAccount === 'object');
  if (!targetAccountId && !isCreateMode) {
    targetAccountId = String(proposal?.suggestedAccountId || '').trim();
  }
  if (!targetAccountId && !isCreateMode) {
    throw new Error('accountId or createAccount is required to confirm switch proposal');
  }

  let targetAcc = null;
  let createdAccount = null;
  let emailToBind = '';

  if (isCreateMode) {
    const createEmailNorm = normalizeExternalEmail(action.createAccount.externalEmail ?? '');
    const propEmailNorm = normalizeExternalEmail(proposal?.email);
    // Reject BEFORE creating the account if caller edited createAccount.externalEmail to contradict the proposal email
    if (propEmailNorm && createEmailNorm && createEmailNorm !== propEmailNorm && action.bindEmail !== '') {
      throw new Error(
        `New account email "${createEmailNorm}" does not match detected proposal email "${propEmailNorm}"`
      );
    }
    // Resolve the final email to bind upfront (even when createAccount.externalEmail is "") and validate
    // uniqueness BEFORE any DB write so a conflict never leaves behind an orphaned account or switch row.
    const effectiveCreateEmail = createEmailNorm || (action.bindEmail === '' ? '' : propEmailNorm);
    if (effectiveCreateEmail) {
      const emailOwner = findAccountByEmail(db, effectiveCreateEmail);
      if (emailOwner) {
        throw new Error(
          `Email "${effectiveCreateEmail}" is already bound to account "${emailOwner.name}" (${emailOwner.id})`
        );
      }
    }
    const createIdentityMatchesProposal = Boolean(
      !propEmailNorm || (effectiveCreateEmail && effectiveCreateEmail === propEmailNorm)
    );
    const hasExplicitCreateTier = Boolean(action.createAccount.tier);
    const inheritedProposalTier =
      !hasExplicitCreateTier &&
      createIdentityMatchesProposal &&
      proposal?.suggestedTier &&
      proposal.suggestedTier !== 'unknown'
        ? proposal.suggestedTier
        : '';
    const createPayload = {
      name: action.createAccount.name || effectiveCreateEmail || 'New Account',
      color: action.createAccount.color,
      externalEmail: effectiveCreateEmail,
      tier: hasExplicitCreateTier ? action.createAccount.tier : inheritedProposalTier || 'unknown',
      tierSource: hasExplicitCreateTier ? 'manual' : inheritedProposalTier ? 'auto_plan_tier' : 'manual',
    };
    const res = createAccount(db, createPayload, nowMs);
    createdAccount = res.account;
    targetAccountId = res.account.id;
    accState = res.state;
    targetAcc = accState.accounts.find((a) => a.id === targetAccountId);
    emailToBind = '';
  } else {
    targetAcc = accState.accounts.find((a) => a.id === targetAccountId);
    if (!targetAcc) {
      throw new Error(`Account "${targetAccountId}" not found`);
    }
    if (targetAcc.archivedAt != null) {
      throw new Error('Cannot switch to an archived account');
    }
    emailToBind = normalizeExternalEmail(action.bindEmail ?? proposal?.email);
    // Pre-validate email binding BEFORE committing the switch so a conflict never leaves a half-committed switch
    // and never silently ignores a bind request onto an account already bound to a different email.
    if (emailToBind) {
      const targetEmailNorm = normalizeExternalEmail(targetAcc.externalEmail);
      if (targetEmailNorm && targetEmailNorm !== emailToBind) {
        throw new Error(
          `Account "${targetAcc.name}" is already bound to "${targetAcc.externalEmail}"`
        );
      }
      if (!targetEmailNorm) {
        const emailOwner = findAccountByEmail(db, emailToBind);
        if (emailOwner && emailOwner.id !== targetAccountId) {
          throw new Error(
            `Email "${emailToBind}" is already bound to account "${emailOwner.name}" (${emailOwner.id})`
          );
        }
      }
    }
  }

  const propEmailNorm = normalizeExternalEmail(proposal?.email);
  const finalTargetEmailNorm = normalizeExternalEmail(
    isCreateMode ? targetAcc?.externalEmail : emailToBind || targetAcc?.externalEmail
  );
  // Separate "allow switching without binding email" from "allow applying proposal's email-attributed
  // tier/quota to targetAcc": if the proposal carries an authoritative email, targetAcc's final bound
  // email MUST match it before auto-applying tier or committing observed quota buckets.
  const proposalIdentityMatchesTarget = Boolean(
    !propEmailNorm || (finalTargetEmailNorm && finalTargetEmailNorm === propEmailNorm)
  );

  const tierToApply =
    !isCreateMode &&
    proposalIdentityMatchesTarget &&
    proposal?.suggestedTier &&
    proposal.suggestedTier !== 'unknown' &&
    targetAcc.tier === 'unknown'
      ? proposal.suggestedTier
      : null;

  const undoSnapshot = {
    prevActiveCliAccountId: proposal?.fromAccountId || accState.activeBySource?.cli || DEFAULT_ACCOUNT_ID,
    ...(source === 'all' || source === 'desktop'
      ? { prevActiveDesktopAccountId: accState.activeBySource?.desktop || DEFAULT_ACCOUNT_ID }
      : {}),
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

  // Avoid inserting a redundant no-op switch when targetAccountId is already active across every covered
  // source at or before effMs (e.g. user manually switched to an unbound account and is now binding its email).
  const coveredSources = source === 'all' ? ['cli', 'desktop'] : [source];
  const alreadyActiveForAllCovered = coveredSources.every((src) => {
    if (accState.activeBySource?.[src] !== targetAccountId) return false;
    const latestSw = accState.activeSwitchBySource?.[src] || null;
    const latestEff = Number(latestSw?.effectiveFromMs ?? 0);
    return effMs >= latestEff;
  });

  const swRes = alreadyActiveForAllCovered
    ? { switchEntry: null }
    : addAccountSwitch(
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

  const offerDesktopSync = Boolean(
    desktopMode !== 'off' &&
      swRes.switchEntry &&
      swRes.switchEntry.source === 'cli' &&
      accState.activeBySource?.desktop !== targetAccountId
  );
  const confirmNotice = offerDesktopSync
    ? {
        switchId: swRes.switchEntry.id,
        fromAccountId: proposal?.fromAccountId || accState.activeBySource?.cli || DEFAULT_ACCOUNT_ID,
        toAccountId: targetAcc.id,
        toAccountName: targetAcc.name,
        email: emailToBind || targetAcc.externalEmail || proposal?.email || '',
        effectiveFromMs: effMs,
        timeConfidence: proposal?.timeConfidence || 'exact',
        method: 'proposal_confirmed',
        offerDesktopSync: true,
        createdAt: nowMs,
      }
    : null;

  clearPendingProposal(dataDir);
  const prevDet = loadDetectorState(dataDir);
  saveDetectorState(dataDir, {
    ...prevDet,
    state: 'NORMAL',
    sinceMs: nowMs,
    prevAccountId: null,
    ...(confirmNotice ? { lastAutoSwitchNotice: confirmNotice } : {}),
  });

  return {
    ok: true,
    resolved: true,
    decision: 'confirmed',
    accountId: targetAccountId,
    effectiveFromMs: effMs,
    switchEntry: swRes.switchEntry,
    createdAccount,
    offerDesktopSync,
    notice: confirmNotice,
    proposal: null,
    proposalSnapshot: proposal || null,
    proposalIdentityMatchesTarget,
    state: listAccountsState(db, nowMs),
  };
}

export function clearAutoSwitchNotice(dataDir, { switchId = null } = {}) {
  if (!dataDir) return { ok: true, cleared: false };
  const prev = loadDetectorState(dataDir);
  if (!prev.lastAutoSwitchNotice) return { ok: true, cleared: false };
  if (
    switchId !== null &&
    switchId !== undefined &&
    switchId !== '' &&
    Number(prev.lastAutoSwitchNotice.switchId) !== Number(switchId)
  ) {
    return { ok: true, cleared: false };
  }
  saveDetectorState(dataDir, { ...prev, lastAutoSwitchNotice: null });
  return { ok: true, cleared: true };
}
