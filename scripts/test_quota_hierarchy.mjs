/**
 * Unit & integration tests for C7: Collapsed Hierarchical Log-Space Quota Estimator.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';

import {
  DEFAULT_QUOTA_ESTIMATION_SETTINGS,
  HIERARCHY_CONSTANTS,
  collapseCrossAccountLayer,
  collapseHistoryLayer,
  computeHierarchicalPoolEstimate,
  detectArchiveRegimeShiftCutoff,
  loadQuotaEstimationSettings,
  saveQuotaEstimationSettings,
} from '../sidecars/lens_panel/lib/quota_hierarchy.mjs';
import { addQuotaAnchor, addQuotaGlobalReset, computeSummaryForPair, getQuotaStatus } from '../sidecars/lens_panel/lib/quota.mjs';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import {
  DEFAULT_ACCOUNT_ID,
  addAccountSwitch,
  createAccount,
  updateAccount,
} from '../sidecars/lens_panel/lib/accounts.mjs';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';

const HOUR_MS = 3600_000;
const DAY_MS = 86_400_000;

function rawHttp({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // ignore
        }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

let turnSeq = 0;
function insertGeminiTurn(db, ts, uncachedIn = 1_000_000, visibleOut = 200_000, convId = 'conv-test-1') {
  // For gemini-4-neon: $3/1M in + $15/1M out => default $3 + $3 = $6.00
  db.prepare(`
    INSERT INTO turns (source, conversation_id, step_idx, raw_model_id, canonical_model_id, pool,
      created_at_ms, completed_at_ms, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
    VALUES ('cli', ?, ?, 'gemini-4-neon', 'gemini-4-neon', 'gemini', ?, ?, ?, 0, 0, 0, ?, ?)
  `).run(convId, ++turnSeq, ts - 1000, ts, uncachedIn, visibleOut, visibleOut);
}

test('C7: collapsed-layer L1 precision cap (<= 1/σ_drift²) with 50 cycles and strong L0 dominance', () => {
  const nowMs = Date.parse('2026-12-03T12:00:00Z');
  const cycles50 = [];
  for (let i = 0; i < 50; i++) {
    const endMs = nowMs - (i + 1) * HOUR_MS;
    cycles50.push({
      key: `c-${i}`,
      expired: true,
      isCurrent: false,
      startMs: endMs - 4 * HOUR_MS,
      endMs,
      estimationBrief: {
        status: 'ok',
        estimatedPoolUsd: 80,
        varLog: 0.0001, // extremely tight individual variance (10,000 weight each -> 500,000 raw)
      },
    });
  }

  const l1_7d = collapseHistoryLayer(cycles50, { windowType: '7d', cutoffMs: 0, nowMs });
  const cap7d = 1 / (HIERARCHY_CONSTANTS.SIGMA_DRIFT_7D ** 2);
  assert.ok(l1_7d.rawWeight > 1000);
  assert.ok(l1_7d.weight < cap7d, `7d L1 weight ${l1_7d.weight} must never exceed cap ${cap7d}`);
  assert.ok(l1_7d.weight > cap7d * 0.99);

  const l1_5h = collapseHistoryLayer(cycles50, { windowType: '5h', cutoffMs: 0, nowMs });
  const cap5h = 1 / (HIERARCHY_CONSTANTS.SIGMA_DRIFT_5H ** 2);
  assert.ok(l1_5h.weight < cap5h, `5h L1 weight ${l1_5h.weight} must never exceed cap ${cap5h}`);

  // Strong L0 (tight CI ±5% around $110 -> seLog ~ 0.025 -> W_0 ~ 1600) must dominate 50 L1 cycles at $80
  const sum7dStrongL0 = {
    cycleExpired: false,
    cycles: cycles50,
    estimation: {
      status: 'ok',
      originBootstrap: false,
      estimatedPoolUsd: 110,
      ciLowUsd: 104.5,
      ciHighUsd: 115.5,
    },
  };
  const hier = computeHierarchicalPoolEstimate({
    pool: 'gemini',
    summary7d: sum7dStrongL0,
    summary5h: null,
    account: { id: 'default', tier: 'pro' },
    settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: false, useCrossAccount: false, useTierPriors: true },
    nowMs,
  });

  const b0 = hier['7d'].breakdown.find((b) => b.layer === 'L0');
  const b1 = hier['7d'].breakdown.find((b) => b.layer === 'L1');
  assert.ok(b0 && b1);
  assert.ok(b0.weight > b1.weight * 10, `Strong L0 (${b0.weight}) must dominate L1 (${b1.weight})`);
  assert.ok(b0.sharePct > 90);
  assert.ok(hier['7d'].poolUsd > 107, `Result $${hier['7d'].poolUsd} must stay close to strong L0 ($110)`);
});

test('C7: 5h daily sample cap (<= 1.5 effective cycles/day) limits intraday concentration', () => {
  const nowMs = Date.parse('2026-12-03T18:00:00Z');
  const makeSameDayCycles = (count) => {
    const out = [];
    for (let i = 0; i < count; i++) {
      const endMs = nowMs - i * 60_000; // all on same UTC day
      out.push({
        key: `same-${i}`,
        expired: true,
        isCurrent: false,
        startMs: endMs - 30_000,
        endMs,
        estimationBrief: {
          status: 'ok',
          estimatedPoolUsd: 25,
          varLog: 0.25, // weight = 4 per cycle
        },
      });
    }
    return out;
  };

  const tenSameDay = collapseHistoryLayer(makeSameDayCycles(10), { windowType: '5h', cutoffMs: 0, nowMs });
  assert.equal(tenSameDay.dayCapApplied, true);
  // 10 cycles * varLog 0.25 (unit weight 4) capped to 1.5 cycles => rawWeight <= 1.5 * 4 = 6.0
  assert.ok(tenSameDay.rawWeight <= 6.0001, `5h same-day rawWeight ${tenSameDay.rawWeight} must be <= 6.0`);

  const twoSameDay = collapseHistoryLayer(makeSameDayCycles(2), { windowType: '5h', cutoffMs: 0, nowMs });
  assert.equal(twoSameDay.dayCapApplied, true);
  assert.ok(twoSameDay.rawWeight <= 6.0 && twoSameDay.rawWeight > 5.99);
});

test('C7: L2 cross-account pooling is OFF by default; when ON respects σ_between² cap and L0/L1 outranks L2', () => {
  const nowMs = Date.parse('2026-12-03T12:00:00Z');
  assert.equal(DEFAULT_QUOTA_ESTIMATION_SETTINGS.useCrossAccount, false);

  const peerCycles = Array.from({ length: 20 }, (_, i) => ({
    key: `p-${i}`,
    expired: true,
    isCurrent: false,
    startMs: nowMs - (i + 2) * DAY_MS,
    endMs: nowMs - (i + 1) * DAY_MS,
    estimationBrief: { status: 'ok', estimatedPoolUsd: 100, varLog: 0.001 },
  }));

  const peerEntries = [
    {
      account: { id: 'acc_peer_1', tier: 'pro', archivedAt: null },
      summary7d: { cycles: peerCycles },
      summary5h: null,
    },
    {
      account: { id: 'acc_archived', tier: 'pro', archivedAt: nowMs - 1000 },
      summary7d: { cycles: [{ key: 'arch', expired: true, startMs: nowMs - DAY_MS, endMs: nowMs - 1000, estimationBrief: { status: 'ok', estimatedPoolUsd: 999, varLog: 0.001 } }] },
      summary5h: null,
    },
    {
      account: { id: 'acc_diff_tier', tier: 'ultra_20x', archivedAt: null },
      summary7d: { cycles: [{ key: 'u20', expired: true, startMs: nowMs - DAY_MS, endMs: nowMs - 1000, estimationBrief: { status: 'ok', estimatedPoolUsd: 1300, varLog: 0.001 } }] },
      summary5h: null,
    },
  ];

  // Default OFF -> no L2 layer
  const offRes = computeHierarchicalPoolEstimate({
    pool: 'gemini',
    summary7d: null,
    summary5h: null,
    account: { id: 'acc_main', tier: 'pro' },
    peerEntries,
    settings: { ...DEFAULT_QUOTA_ESTIMATION_SETTINGS, mode: 'hierarchical' },
    nowMs,
  });
  assert.equal(offRes['7d'].breakdown.some((b) => b.layer === 'L2'), false);

  // Opt-in ON -> L2 active, strictly <= 1 / 0.25^2 = 16, excludes archived & ultra_20x peers
  const onRes = computeHierarchicalPoolEstimate({
    pool: 'gemini',
    summary7d: {
      cycleExpired: false,
      cycles: [{ key: 'own-hist', expired: true, startMs: nowMs - 2 * DAY_MS, endMs: nowMs - DAY_MS, estimationBrief: { status: 'ok', estimatedPoolUsd: 88, varLog: 0.005 } }],
      estimation: { status: 'ok', originBootstrap: false, estimatedPoolUsd: 90, ciLowUsd: 82, ciHighUsd: 98 },
    },
    summary5h: null,
    account: { id: 'acc_main', tier: 'pro' },
    peerEntries,
    settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: false, useCrossAccount: true, useTierPriors: false },
    nowMs,
  });

  const l0 = onRes['7d'].breakdown.find((b) => b.layer === 'L0');
  const l1 = onRes['7d'].breakdown.find((b) => b.layer === 'L1');
  const l2 = onRes['7d'].breakdown.find((b) => b.layer === 'L2');
  assert.ok(l0 && l1 && l2);
  const capBetween = 1 / (HIERARCHY_CONSTANTS.SIGMA_BETWEEN ** 2);
  assert.ok(l2.weight <= capBetween, `L2 weight ${l2.weight} must be <= ${capBetween}`);
  assert.equal(l2.detail.accountsCount, 1);
  assert.ok(l0.weight > l2.weight && l1.weight > l2.weight, 'Own L0 and L1 must outrank L2');

  // Unknown/custom tiers NEVER pool via L2
  const unknownL2 = collapseCrossAccountLayer(
    peerEntries.map((p) => ({ account: { ...p.account, tier: 'unknown' }, cycles: p.summary7d.cycles })),
    { targetAccountId: 'acc_main', targetTier: 'unknown', windowType: '7d', nowMs }
  );
  assert.equal(unknownL2, null);
});

test('C7: cross-window linking is strictly one-way (zero double counting / zero feedback loop)', () => {
  const nowMs = Date.parse('2026-12-03T12:00:00Z');
  // Case 1: Strong 5h L0 ($25 ± $2), weak 7d (only L3 prior) -> MUST flow 5h->7d ONLY; 5h stays untouched!
  const strong5hSummary = {
    cycleExpired: false,
    cycles: [],
    estimation: { status: 'ok', originBootstrap: false, estimatedPoolUsd: 25, ciLowUsd: 23, ciHighUsd: 27 },
  };
  const withoutCross = computeHierarchicalPoolEstimate({
    pool: 'gemini',
    summary7d: null,
    summary5h: strong5hSummary,
    account: { id: 'default', tier: 'pro' },
    settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: false, useCrossAccount: false, useTierPriors: true },
    nowMs,
  });
  const withCross = computeHierarchicalPoolEstimate({
    pool: 'gemini',
    summary7d: null,
    summary5h: strong5hSummary,
    account: { id: 'default', tier: 'pro' },
    settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true },
    nowMs,
  });

  assert.equal(withCross['7d'].crossWindowDirection, '5h->7d');
  assert.equal(withCross['5h'].crossWindowDirection, null);
  assert.equal(withCross['5h'].breakdown.some((b) => b.layer === 'cross_window'), false);
  // 5h source window precision and CI must be IDENTICAL with or without cross-window linking!
  assert.equal(withCross['5h'].totalWeight, withoutCross['5h'].totalWeight);
  assert.equal(withCross['5h'].ciLow, withoutCross['5h'].ciLow);
  assert.equal(withCross['5h'].ciHigh, withoutCross['5h'].ciHigh);

  // Case 2: Strong 7d L0 ($100 ± $5), empty 5h -> MUST flow 7d->5h ONLY; 7d stays untouched!
  const strong7dSummary = {
    cycleExpired: false,
    cycles: [],
    estimation: { status: 'ok', originBootstrap: false, estimatedPoolUsd: 100, ciLowUsd: 95, ciHighUsd: 105 },
  };
  const revWithout = computeHierarchicalPoolEstimate({
    pool: 'gemini',
    summary7d: strong7dSummary,
    summary5h: null,
    account: { id: 'default', tier: 'pro' },
    settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: false, useCrossAccount: false, useTierPriors: true },
    nowMs,
  });
  const revWith = computeHierarchicalPoolEstimate({
    pool: 'gemini',
    summary7d: strong7dSummary,
    summary5h: null,
    account: { id: 'default', tier: 'pro' },
    settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true },
    nowMs,
  });
  assert.equal(revWith['5h'].crossWindowDirection, '7d->5h');
  assert.equal(revWith['7d'].crossWindowDirection, null);
  assert.equal(revWith['7d'].totalWeight, revWithout['7d'].totalWeight);
  assert.equal(revWith['7d'].ciLow, revWithout['7d'].ciLow);
  assert.equal(revWith['7d'].ciHigh, revWithout['7d'].ciHigh);
});

test('C7: hard cutoff on tierChangedAt + pricing-reset boundary + 2-cycle archive variance-aware regime-shift check', () => {
  const t0 = Date.parse('2026-11-10T00:00:00Z');
  const tierChangeAt = Date.parse('2026-11-25T00:00:00Z');
  const nowMs = Date.parse('2026-12-03T12:00:00Z');

  // Cycles before tierChangedAt must be excluded
  const mixedTierCycles = [
    { key: 'old-pro', expired: true, startMs: t0, endMs: t0 + DAY_MS, estimationBrief: { status: 'ok', estimatedPoolUsd: 92, varLog: 0.01 } },
    { key: 'new-ultra', expired: true, startMs: tierChangeAt + DAY_MS, endMs: tierChangeAt + 2 * DAY_MS, estimationBrief: { status: 'ok', estimatedPoolUsd: 1300, varLog: 0.01 } },
  ];
  const afterTierCutoff = collapseHistoryLayer(mixedTierCycles, { windowType: '7d', cutoffMs: tierChangeAt, nowMs });
  assert.equal(afterTierCutoff.cyclesUsed, 1);
  assert.ok(Math.abs(afterTierCutoff.poolUsd - 1300) < 1e-6);

  // Archive-time variance-aware regime-shift check:
  // 1) Single outlier does NOT trigger cutoff
  const singleOutlier = [
    { theta: Math.log(2000), varLog: 0.005, refTs: 1000 },
    { theta: Math.log(1200), varLog: 0.005, refTs: 2000 },
    { theta: Math.log(1980), varLog: 0.005, refTs: 3000 },
  ];
  assert.equal(detectArchiveRegimeShiftCutoff(singleOutlier).shiftedCount, 0);

  // 2) 2 consecutive shifted low-variance cycles DO trigger cutoff
  const twoConsecutive = [
    { theta: Math.log(2000), varLog: 0.005, refTs: 1000 },
    { theta: Math.log(1200), varLog: 0.005, refTs: 2000 },
    { theta: Math.log(1220), varLog: 0.005, refTs: 3000 },
  ];
  const shiftRes = detectArchiveRegimeShiftCutoff(twoConsecutive);
  assert.equal(shiftRes.shiftedCount, 1);
  assert.equal(shiftRes.kept.length, 2);
  assert.equal(shiftRes.regimeShiftCutoffMs, 2000);

  // 3) 2 consecutive cycles with HIGH variance (exceeding 2*sqrt(Var_new+Var_old)) do NOT trigger cutoff
  const noisyConsecutive = [
    { theta: Math.log(2000), varLog: 0.25, refTs: 1000 },
    { theta: Math.log(1200), varLog: 0.25, refTs: 2000 },
    { theta: Math.log(1220), varLog: 0.25, refTs: 3000 },
  ];
  assert.equal(detectArchiveRegimeShiftCutoff(noisyConsecutive).shiftedCount, 0);
});

test('C7: null-safety for free / pro_trial / unknown / custom never fabricates USD', () => {
  const nowMs = Date.parse('2026-12-03T12:00:00Z');
  for (const [tier, pool] of [
    ['free', 'gemini'],
    ['free', '3p'],
    ['pro_trial', 'gemini'],
    ['pro_trial', '3p'],
    ['unknown', '3p'],
    ['custom', 'gemini'],
  ]) {
    const res = computeHierarchicalPoolEstimate({
      pool,
      summary7d: null,
      summary5h: null,
      account: { id: 'acc_x', tier },
      settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true },
      nowMs,
    });
    assert.equal(res['7d'].poolUsd, null, `${tier}.${pool}.7d must remain null`);
    assert.equal(res['5h'].poolUsd, null, `${tier}.${pool}.5h must remain null`);
    assert.deepEqual(res['7d'].breakdown, []);
    assert.deepEqual(res['5h'].breakdown, []);
  }
});

test('C7: legacy default mode preserves exact quota output; hierarchical mode integrates cleanly into getQuotaStatus', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-hier-int-'));
  const { db } = openTelemetryCacheDb(dir);
  const pricing = loadPricingState(dir);
  const t0 = Date.parse('2026-12-02T10:00:00Z');

  try {
    const pStart = t0 - 10 * DAY_MS;
    const pReset = t0 - 3 * DAY_MS;
    updateAccount(db, { id: DEFAULT_ACCOUNT_ID, tier: 'pro', tierChangedAt: pStart - HOUR_MS }, pStart - HOUR_MS);
    const acc2 = createAccount(db, { name: 'ProPeer', tier: 'pro', tierChangedAt: pStart - HOUR_MS }, pStart - DAY_MS).account;
    assert.ok(acc2.id);

    // Give acc2 an archived 'ok' cycle ($105) before t0 so opt-in L2 can also be verified via getQuotaStatus
    addAccountSwitch(db, { source: 'cli', accountId: acc2.id, effectiveFromMs: pStart }, t0);
    addQuotaAnchor(db, { accountId: acc2.id, pool: 'gemini', windowType: '7d', capturedAt: pStart, remainingPct: 100, resetAt: pReset }, pStart);
    insertGeminiTurn(db, pStart + 60_000, 3_500_000, 700_000, 'conv-peer-1'); // 3.5*3 + 0.7*15 = $21 for 20% -> $105
    addQuotaAnchor(db, { accountId: acc2.id, pool: 'gemini', windowType: '7d', capturedAt: pStart + 120_000, remainingPct: 80, resetAt: pReset }, pStart + 120_000);
    addAccountSwitch(db, { source: 'cli', accountId: DEFAULT_ACCOUNT_ID, effectiveFromMs: t0 - HOUR_MS }, t0);

    // Build an active 7d cycle on default account: 100% -> 90% -> 80% with $9 each ($90 pool)
    const reset7d = t0 + 7 * DAY_MS;
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: t0, remainingPct: 100, resetAt: reset7d }, t0);
    insertGeminiTurn(db, t0 + 10 * 60_000, 1_500_000, 300_000); // 1.5*3 + 0.3*15 = $9
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: t0 + 20 * 60_000, remainingPct: 90, resetAt: reset7d }, t0 + 20 * 60_000);
    insertGeminiTurn(db, t0 + 30 * 60_000, 1_500_000, 300_000); // $9
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: t0 + 40 * 60_000, remainingPct: 80, resetAt: reset7d }, t0 + 40 * 60_000);

    // Also add 5h anchors (100% -> 25% over $18 => $24 5h pool) to verify hierarchical 5h integration
    const reset5h = t0 + 5 * HOUR_MS;
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', capturedAt: t0, remainingPct: 100, resetAt: reset5h }, t0);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', capturedAt: t0 + 40 * 60_000, remainingPct: 25, resetAt: reset5h }, t0 + 40 * 60_000);

    const nowMs = t0 + 45 * 60_000;
    // Bare getQuotaStatus without dataDir defaults to legacy; with dataDir defaults to smart hierarchical fusion
    const legacyNoDir = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID }, nowMs);
    assert.equal(legacyNoDir.estimationSettings.mode, 'legacy');
    saveQuotaEstimationSettings(dir, { mode: 'legacy' });
    const legacyWithDir = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, nowMs);
    assert.equal(legacyWithDir.estimationSettings.mode, 'legacy');

    const leg7d = legacyNoDir.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const legDir7d = legacyWithDir.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(legDir7d.estimation.estimatedPoolUsd, leg7d.estimation.estimatedPoolUsd);
    assert.equal(legDir7d.estimation.ciLowUsd, leg7d.estimation.ciLowUsd);
    assert.equal(legDir7d.estimation.ciHighUsd, leg7d.estimation.ciHighUsd);
    assert.equal(legDir7d.estimation.hierarchical, undefined);

    // Enable hierarchical mode (L2 still OFF by default)
    saveQuotaEstimationSettings(dir, { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true });
    const hierOut = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, nowMs);
    assert.equal(hierOut.estimationSettings.mode, 'hierarchical');

    const h7d = hierOut.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const h5h = hierOut.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(h7d.estimation.legacyEstimate);
    assert.equal(h7d.estimation.legacyEstimate.estimatedPoolUsd, leg7d.estimation.estimatedPoolUsd);
    assert.ok(h7d.estimation.hierarchical);
    assert.equal(h7d.estimation.hierarchical.breakdown.some((b) => b.layer === 'L2'), false);
    assert.ok(h7d.estimation.estimatedPoolUsd > 80 && h7d.estimation.estimatedPoolUsd < 105);
    assert.equal(h7d.estimation.hierarchical.approximateAttribution, true);
    assert.ok(h5h.estimation.hierarchical.poolUsd > 15 && h5h.estimation.hierarchical.poolUsd < 40);
    // 3p on pro has cold-start tier prior (no measured data) -> isColdStartPriorOnly = true ($5)
    const h3p7d = hierOut.summaries.find((s) => s.pool === '3p' && s.windowType === '7d');
    assert.equal(h3p7d.estimation.hierarchical.isColdStartPriorOnly, true);
    assert.equal(h3p7d.estimation.estimatedPoolUsd, 5);

    // Enable opt-in L2 cross-account pooling -> ProPeer contributes L2 with weight <= 1/0.25^2
    saveQuotaEstimationSettings(dir, { useCrossAccount: true });
    const hierL2 = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, nowMs);
    const l2Entry = hierL2.summaries
      .find((s) => s.pool === 'gemini' && s.windowType === '7d')
      .estimation.hierarchical.breakdown.find((b) => b.layer === 'L2');
    assert.ok(l2Entry, 'L2 layer must appear when useCrossAccount=true and same-tier peer has ok cycle');
    assert.ok(l2Entry.weight <= 1 / (HIERARCHY_CONSTANTS.SIGMA_BETWEEN ** 2));

    // Adding an official reset AFTER the 2026-12-01 pricing change cuts off pre-reset cycles
    addQuotaGlobalReset(db, { resetAt: t0 - 2 * HOUR_MS, pools: ['gemini'], windows: ['7d'] }, nowMs);
    const hierPostReset = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, nowMs);
    const l2AfterReset = hierPostReset.summaries
      .find((s) => s.pool === 'gemini' && s.windowType === '7d')
      .estimation.hierarchical.breakdown.find((b) => b.layer === 'L2');
    assert.equal(l2AfterReset, undefined, 'Pre-pricing-reset peer cycle must be cut off after official reset');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C7: HTTP routes /api/quota/estimation-settings support GET/POST and --read-only 403 guard', async () => {
  const dirRw = mkdtempSync(join(tmpdir(), 'agy-lens-est-http-rw-'));
  const dirRo = mkdtempSync(join(tmpdir(), 'agy-lens-est-http-ro-'));
  const srvRw = await startStandaloneServer({ host: '127.0.0.1', port: 0, dataDir: dirRw });
  const srvRo = await startStandaloneServer({ host: '127.0.0.1', port: 0, dataDir: dirRo, readOnly: true });

  try {
    const get1 = await rawHttp({ port: srvRw.port, path: '/api/quota/estimation-settings' });
    assert.equal(get1.status, 200);
    assert.deepEqual(get1.json, DEFAULT_QUOTA_ESTIMATION_SETTINGS);

    const post1 = await rawHttp({
      port: srvRw.port,
      method: 'POST',
      path: '/api/quota/estimation-settings',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'hierarchical', useCrossAccount: true }),
    });
    assert.equal(post1.status, 200);
    assert.equal(post1.json.mode, 'hierarchical');
    assert.equal(post1.json.useCrossAccount, true);
    assert.equal(loadQuotaEstimationSettings(dirRw).mode, 'hierarchical');

    const anchorsRes = await rawHttp({ port: srvRw.port, path: '/api/quota/anchors' });
    assert.equal(anchorsRes.status, 200);
    assert.equal(anchorsRes.json.estimationSettings.mode, 'hierarchical');

    const roGet = await rawHttp({ port: srvRo.port, path: '/api/quota/estimation-settings' });
    assert.equal(roGet.status, 200);
    const roPost = await rawHttp({
      port: srvRo.port,
      method: 'POST',
      path: '/api/quota/estimation-settings',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'hierarchical' }),
    });
    assert.equal(roPost.status, 403);
  } finally {
    await srvRw.close();
    await srvRo.close();
    rmSync(dirRw, { recursive: true, force: true });
    rmSync(dirRo, { recursive: true, force: true });
  }
});

test('C8 UI: i18n ZH/EN parity, CSP compliance, API wiring, attribution bar & tier priors render smoke test', () => {
  const webRoot = resolve(import.meta.dirname, '../sidecars/lens_panel/web');
  const i18nSrc = readFileSync(join(webRoot, 'modules', 'i18n.js'), 'utf8');
  const fmtSrc = readFileSync(join(webRoot, 'modules', 'format.js'), 'utf8');
  const quotaUiSrc = readFileSync(join(webRoot, 'modules', 'quota_ui.js'), 'utf8');
  const setUiSrc = readFileSync(join(webRoot, 'modules', 'settings_ui.js'), 'utf8');
  const appSrc = readFileSync(join(webRoot, 'app.js'), 'utf8');
  const cssSrc = readFileSync(join(webRoot, 'styles.css'), 'utf8');

  // 1. Bilingual i18n key parity + static t('...') key existence
  const sandbox = { window: {} };
  vm.runInNewContext(i18nSrc, sandbox);
  vm.runInNewContext(fmtSrc, sandbox);
  vm.runInNewContext(quotaUiSrc, sandbox);
  vm.runInNewContext(setUiSrc, sandbox);

  const { I18N, createI18n } = sandbox.window.__AGY_LENS_MODULES__.i18n;
  const { createFormatHelpers } = sandbox.window.__AGY_LENS_MODULES__.format;
  const { createQuotaUi } = sandbox.window.__AGY_LENS_MODULES__.quotaUi;
  const { createSettingsUi } = sandbox.window.__AGY_LENS_MODULES__.settingsUi;

  function collectLeafKeys(obj, prefix = '') {
    const keys = [];
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        keys.push(...collectLeafKeys(v, next));
      } else {
        keys.push(next);
      }
    }
    return keys.sort();
  }

  const zhKeys = collectLeafKeys(I18N['zh-CN']);
  const enKeys = collectLeafKeys(I18N.en);
  assert.deepEqual(
    zhKeys.filter((k) => !enKeys.includes(k)),
    [],
    'Every zh-CN i18n key must exist in en'
  );
  assert.deepEqual(
    enKeys.filter((k) => !zhKeys.includes(k)),
    [],
    'Every en i18n key must exist in zh-CN'
  );

  const zhKeySet = new Set(zhKeys);
  const enKeySet = new Set(enKeys);
  for (const [name, src] of [
    ['app.js', appSrc],
    ['quota_ui.js', quotaUiSrc],
    ['settings_ui.js', setUiSrc],
  ]) {
    for (const m of src.matchAll(/\bt\(\s*'([A-Za-z0-9_.-]+)'/g)) {
      const key = m[1];
      assert.ok(zhKeySet.has(key), `${name} missing zh-CN i18n key: ${key}`);
      assert.ok(enKeySet.has(key), `${name} missing en i18n key: ${key}`);
    }
  }

  // 2. CSP compliance: no inline onclick= and no eval()
  for (const [name, src] of [
    ['i18n.js', i18nSrc],
    ['quota_ui.js', quotaUiSrc],
    ['settings_ui.js', setUiSrc],
    ['app.js', appSrc],
  ]) {
    assert.equal(/\bonclick\s*=/i.test(src), false, `${name} must not contain inline onclick=`);
    assert.equal(/\beval\s*\(/.test(src), false, `${name} must not contain eval()`);
  }

  // 3. API endpoints & CSS classes check
  for (const endpoint of [
    '/api/quota/estimation-settings',
    '/api/quota/priors',
    '/api/quota/priors/overrides',
    '/api/quota/priors/reset',
    '/api/quota/priors/sync',
  ]) {
    assert.ok(appSrc.includes(endpoint), `app.js must wire ${endpoint}`);
  }
  for (const cls of ['.hier-attrib', '.hier-bar', '.hier-seg', '.quota-cold-start-pill', '.priors-table']) {
    assert.ok(cssSrc.includes(cls), `styles.css must define ${cls}`);
  }

  // 4. Functional render smoke test in both zh-CN and en (rw + readOnly)
  const makeTestState = (lang, readOnly = false) => ({
    query: { lang },
    openDropdown: '',
    settingsOpen: true,
    runtime: { readOnly },
    paths: {},
    pricingStatus: {},
    indexStatus: {},
    config: {
      lang,
      modules: { 'quota-budget': true },
      moduleOrder: ['quota-budget'],
      sources: { desktop: true, cli: true },
      refreshSec: 30,
      quotaDisplayMode: 'remaining',
      quotaCalibMode: 'auto',
      quotaManualFactors: { M: false, C: false, O: false },
      autoQuota: { enabled: false },
    },
    accountsState: {
      accounts: [{ id: 'default', name: 'Default', color: '#4eb88e', tier: 'pro', archivedAt: null, isDefault: true }],
      activeAccounts: [{ id: 'default', name: 'Default', color: '#4eb88e', tier: 'pro', archivedAt: null, isDefault: true }],
      switches: [],
      multiAccountActive: false,
    },
    accountId: 'all',
    accSettings: { addTier: 'unknown', editTier: 'unknown', addColor: '#4eb88e', editColor: '#5b9cf6' },
    globalResetUi: { listOpen: false, formOpen: false, timeMode: 'now', pool: 'gemini' },
    autoQuota: { data: null, providersData: null },
    pricing: { expanded: false, data: null },
    update: { data: null },
    quotaForm: { accountId: 'default', pool: 'gemini', windowType: '7d', remainingPct: '', resetInput: '', captureOffsetMin: 0, note: '' },
    quotaFormOpen: false,
    quotaLabOpenByKey: new Map(),
    quotaEstimation: {
      loaded: true,
      saving: false,
      error: '',
      data: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true },
    },
    quotaPriors: {
      expanded: true,
      loading: false,
      saving: false,
      syncing: false,
      msg: '',
      error: '',
      drafts: {
        'pro.gemini.7d': '92',
        'pro.gemini.5h': '24',
        'pro.gemini.ratio7dTo5h': '3.6',
        'ultra_20x.3p.7d': '',
      },
      data: {
        schemaVersion: 1,
        updatedAt: '2026-12-03',
        pricingVersion: '2026-11-01',
        currentPricingVersion: '2026-12-03',
        pricingMismatch: true,
        source: 'bundled',
        hasOverrides: false,
        tiers: {
          pro: {
            gemini: { '7d': { usd: 92, logSd: 0.45 }, '5h': { usd: 24, logSd: 0.48 }, ratio7dTo5h: { value: 3.6, logSd: 0.28 } },
            '3p': { '7d': { usd: 6, logSd: 0.55 }, '5h': { usd: 3, logSd: 0.55 }, ratio7dTo5h: { value: 2.0, logSd: 0.3 } },
          },
          ultra_5x: { gemini: { '7d': { usd: 280 }, '5h': { usd: 70 }, ratio7dTo5h: { value: 3.8 } }, '3p': { '7d': { usd: 25 }, '5h': { usd: 12 }, ratio7dTo5h: { value: 2.2 } } },
          ultra_20x: { gemini: { '7d': { usd: 1300 }, '5h': { usd: 350 }, ratio7dTo5h: { value: 3.7 } }, '3p': { '7d': null, '5h': null, ratio7dTo5h: null } },
        },
        entrySources: {},
      },
    },
    quotaData: {
      estimationSettings: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true },
      anchors: [{ id: 1, pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: Date.now() }],
      summaries: [
        {
          pool: 'gemini',
          windowType: '7d',
          latestAnchor: { id: 1, remainingPct: 80, precisionStep: 1, capturedAt: Date.now() },
          projectedRemainingPct: 80,
          cycleSpendUsd: 18,
          spendSinceLastUsd: 0,
          cycleExpired: false,
          estimation: {
            status: 'ok',
            estimatedPoolUsd: 91.5,
            ciLowUsd: 84,
            ciHighUsd: 99,
            impliedRemainingUsd: 73.2,
            totalDeltaPct: 20,
            segmentsUsed: 2,
            windowSpendUsd: 18,
            legacyEstimate: { status: 'ok', estimatedPoolUsd: 90, ciLowUsd: 82, ciHighUsd: 98 },
            hierarchical: {
              poolUsd: 91.5,
              tier: 'pro',
              isColdStartPriorOnly: false,
              approximateAttribution: true,
              crossWindowDirection: '5h->7d',
              breakdown: [
                { layer: 'L0', sharePct: 64, poolUsd: 90, detail: {} },
                { layer: 'L1', sharePct: 21, poolUsd: 94, detail: { cyclesUsed: 2 } },
                { layer: 'cross_window', sharePct: 10, poolUsd: 88, detail: { direction: '5h->7d', sourcePoolUsd: 24, ratio7dTo5h: 3.6 } },
                { layer: 'L3', sharePct: 5, poolUsd: 92, detail: {} },
              ],
            },
          },
          hierarchical: {
            poolUsd: 91.5,
            tier: 'pro',
            isColdStartPriorOnly: false,
            approximateAttribution: true,
            crossWindowDirection: '5h->7d',
            breakdown: [
              { layer: 'L0', sharePct: 64, poolUsd: 90, detail: {} },
              { layer: 'L1', sharePct: 21, poolUsd: 94, detail: { cyclesUsed: 2 } },
              { layer: 'cross_window', sharePct: 10, poolUsd: 88, detail: { direction: '5h->7d', sourcePoolUsd: 24, ratio7dTo5h: 3.6 } },
              { layer: 'L3', sharePct: 5, poolUsd: 92, detail: {} },
            ],
          },
        },
        {
          pool: '3p',
          windowType: '7d',
          latestAnchor: null,
          cycleExpired: false,
          cycleSpendUsd: 0,
          spendSinceLastUsd: 0,
          estimation: {
            status: 'low_confidence',
            estimatedPoolUsd: 6,
            ciLowUsd: 2,
            ciHighUsd: 18,
            legacyEstimate: { status: 'no_data', estimatedPoolUsd: null },
            hierarchical: {
              poolUsd: 6,
              tier: 'pro',
              isColdStartPriorOnly: true,
              approximateAttribution: true,
              crossWindowDirection: null,
              breakdown: [{ layer: 'L3', sharePct: 100, poolUsd: 6, detail: {} }],
            },
          },
          hierarchical: {
            poolUsd: 6,
            tier: 'pro',
            isColdStartPriorOnly: true,
            approximateAttribution: true,
            crossWindowDirection: null,
            breakdown: [{ layer: 'L3', sharePct: 100, poolUsd: 6, detail: {} }],
          },
        },
      ],
    },
  });

  for (const lang of ['zh-CN', 'en']) {
    const st = makeTestState(lang, lang === 'en');
    const { getLang, t } = createI18n({ state: st, normalizeLang: (x) => x });
    const fmt = createFormatHelpers({ state: st, DEFAULT_CONFIG: st.config, t });
    const qUi = createQuotaUi({
      state: st,
      t,
      isReadOnlyMode: () => Boolean(st.runtime.readOnly),
      renderCustomDropdown: () => '<div></div>',
      renderQuotaAutoBar: () => '<div></div>',
      fmt,
    });
    const renderedQuota = qUi.renderQuotaBudget(true);
    // Main Quota card & drawer stay clean (estimation mode controls live in Settings; attribution lives in `i` popover)
    assert.equal(renderedQuota.badges.includes('set-quota-est-mode'), false);
    assert.equal(renderedQuota.body.includes('hier-attrib'), false);
    assert.ok(renderedQuota.body.includes('quota-cold-start-pill'));
    assert.ok(renderedQuota.body.includes(lang === 'zh-CN' ? '冷启动参考' : 'Cold-start ref'));
    const popHtml = qUi.buildQuotaDetailPopoverHtml('gemini', true);
    assert.ok(popHtml.includes('hier-attrib'));
    assert.ok(popHtml.includes('≈'));
    assert.ok(popHtml.includes('5h→7d') || popHtml.includes('5h → 7d'));

    const settingsBody = { innerHTML: '', scrollTop: 0, querySelector: () => null };
    const sUi = createSettingsUi({
      state: st,
      dom: { settingsBody },
      ALL_MODULE_IDS: ['quota-budget'],
      DEFAULT_CONFIG: st.config,
      getLang,
      t,
      getJson: async () => ({}),
      postJson: async () => ({}),
      isReadOnlyMode: () => Boolean(st.runtime.readOnly),
      isModuleActiveForView: () => true,
      getRefreshOptions: () => [{ value: '30', label: '30s' }],
      getUpdateBlockedMessage: () => '',
      getUpdateInstallLabel: () => '',
      dropdownScopeOf: () => '',
      renderCustomDropdown: () => '<div></div>',
      renderHeader: () => {},
      renderGrid: () => {},
      renderAccountSwitchPopover: () => {},
      renderSwitchBanners: () => {},
      fetchSwitchProposals: () => {},
      getRecentUnboundIdentity: () => null,
      getReqSpeedAggMode: () => 'weighted',
      formatPromoLabel: (x) => x,
      fmt,
    });
    sUi.renderSettings();
    if (st.runtime.readOnly) {
      assert.ok(!settingsBody.innerHTML.includes('set-section-login-switch'));
    } else {
      assert.match(settingsBody.innerHTML, /id="set-section-accounts"[\s\S]*?<\/section>\s*<section class="set-section" id="set-section-login-switch"/);
      assert.match(settingsBody.innerHTML, /data-section="login-switch" aria-expanded="true"/);
      assert.ok(settingsBody.innerHTML.includes('登录与切号'));
      assert.ok(settingsBody.innerHTML.includes('account-switcher-mount'));
      assert.ok(settingsBody.innerHTML.includes('data-action="switcher-open-install"'));
      assert.ok(settingsBody.innerHTML.includes('data-action="switcher-copy-cmd"'));
      st.uiState = { collapsedSections: { 'settings:login-switch': true } };
      sUi.renderSettings();
      assert.match(settingsBody.innerHTML, /data-section="login-switch" aria-expanded="false"/);
      assert.ok(!settingsBody.innerHTML.includes('cli-wizard-start'));
      st.uiState.collapsedSections = { 'settings:accounts': true };
      st.cliWizard = { data: { state: 'confirm_switch', currentEmail: 'test@example.com' } };
      sUi.renderSettings();
      assert.ok(settingsBody.innerHTML.includes('cli-wizard-confirm-switch'));
      assert.ok(settingsBody.innerHTML.includes('test@example.com'));
    }
    assert.ok(settingsBody.innerHTML.includes('set-section-quota-estimation'));
    assert.ok(settingsBody.innerHTML.includes('priors-table'));
    assert.ok(settingsBody.innerHTML.includes('save-quota-priors'));
    assert.ok(settingsBody.innerHTML.includes('reset-quota-priors'));
    assert.ok(settingsBody.innerHTML.includes('sync-quota-priors'));
    assert.ok(settingsBody.innerHTML.includes('placeholder="—"'));
    assert.ok(settingsBody.innerHTML.includes(lang === 'zh-CN' ? '定价基线不一致' : 'Pricing mismatch'));
    if (st.runtime.readOnly) {
      assert.match(settingsBody.innerHTML, /data-action="save-quota-priors"[^>]*disabled/);
      assert.match(settingsBody.innerHTML, /data-action="sync-quota-priors"[^>]*disabled/);
    }
  }
});

test('C7 polish: two-pass multi-account L2 pooling is symmetric and order-independent when accountId=all', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-hier-twopass-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const now = Date.parse('2026-12-03T12:00:00Z');
    const reset7d = now + 4 * DAY_MS;

    const { account: accB } = createAccount(db, { name: 'Pro B', tier: 'pro' }, now - 10 * DAY_MS);
    updateAccount(db, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 10 * DAY_MS);

    // Give Default and Pro B identical single-cycle measured evidence (different pool sizes: ~$80 vs ~$140)
    // Default turns & anchors
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 2000000, 0, 0, 0, 500000, 500000, ?, ?)`
    ).run('conv-a', now - 2 * 3600_000, now - 2 * 3600_000);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 100, capturedAt: now - 3 * 3600_000, resetAt: reset7d }, now);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: now - 1 * 3600_000, resetAt: reset7d }, now);

    // Switch to B and add turns & anchors for B
    addAccountSwitch(db, { accountId: accB.id, source: 'cli', effectiveFromMs: now - 45 * 60_000 }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 2000000, 0, 0, 0, 500000, 500000, ?, ?)`
    ).run('conv-b', now - 20 * 60_000, now - 20 * 60_000);
    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 100, capturedAt: now - 30 * 60_000, resetAt: reset7d + 3600_000 }, now);
    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 90, capturedAt: now - 10 * 60_000, resetAt: reset7d + 3600_000 }, now);

    const estCfg = { mode: 'hierarchical', useHistory: false, useCrossWindow: false, useCrossAccount: true, useTierPriors: false };
    const statusAll = getQuotaStatus(db, pricing, { accountId: 'all', dataDir: dir, estimationSettings: estCfg }, now);
    const statusSingleB = getQuotaStatus(db, pricing, { accountId: accB.id, dataDir: dir, estimationSettings: estCfg }, now);

    const bInAll = statusAll.byAccount.find((e) => e.account.id === accB.id)?.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const bSingle = statusSingleB.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');

    assert.ok(bInAll?.hierarchical && bSingle?.hierarchical);
    assert.equal(
      bInAll.hierarchical.poolUsd,
      bSingle.hierarchical.poolUsd,
      'account B L2 estimate in accountId=all must match isolated accountId=B (no pass-1 mutation contamination!)'
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.15.3: hierarchical projectedRemainingPct sync, 1/Δu bootstrap downweighting, falsification guard, and L3-free cross-window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-hier-v1153-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const now = Date.parse('2026-12-05T03:00:00Z');
    const reset7d = now + 5 * DAY_MS;
    const reset5h = now + 4 * 3600_000;

    // 1. Repro Acc#2 scenario: Pro account with solid 7d (~$100), noisy single-anchor 5h originBootstrap (~$5.65)
    //    and subsequent spend of $3.13 (not yet falsified) vs $9.10 (falsified > 1.10x $5.65).
    updateAccount(db, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 10 * DAY_MS);

    // 7d measured evidence: 2 anchors ($10 spend -> 10% drop => $100 pool)
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 2000000, 0, 0, 0, 400000, 400000, ?, ?)`
    ).run('conv-7d', now - 24 * 3600_000, now - 24 * 3600_000);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 100, capturedAt: now - 30 * 3600_000, resetAt: reset7d }, now);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 90, capturedAt: now - 20 * 3600_000, resetAt: reset7d }, now);

    // 5h single anchor: 10:00 cycle start (reset5h - 5h), tiny ~$0.315 pre-anchor spend (+5m, safely past cycleWindowStartHi) -> 94.46% => legacy ~$5.69
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 70000, 0, 0, 0, 7000, 7000, ?, ?)`
    ).run('conv-5h-pre', reset5h - 5 * 3600_000 + 5 * 60_000, reset5h - 5 * 3600_000 + 5 * 60_000);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', remainingPct: 94.46, precisionStep: 0.01, capturedAt: reset5h - 5 * 3600_000 + 12 * 60_000, resetAt: reset5h }, now);

    // Add tail spend of ~$2.50 after 5h anchor (still < 1.10 * legacy -> downweighted by 1/Δu, NOT falsified yet)
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 2, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 400000, 0, 0, 0, 50000, 50000, ?, ?)`
    ).run('conv-5h-tail1', now - 10 * 60_000, now - 10 * 60_000);

    const stMid = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, now);
    const s5Mid = stMid.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(s5Mid?.hierarchical?.poolUsd > 20, `1/Δu downweighting should keep 5h near $25, got $${s5Mid?.hierarchical?.poolUsd}`);
    const l0Bd = s5Mid.hierarchical.breakdown.find((b) => b.layer === 'L0');
    assert.ok(l0Bd && l0Bd.sharePct < 10, `small Δu=5.54% bootstrap should get <10% weight, got ${l0Bd?.sharePct}%`);
    // P0 invariant: projectedRemainingPct must match fused hierarchical poolUsd, NOT legacy ~$5.65!
    const expectedProjMid = Math.round(
      Math.max(0, Math.min(100, 94.46 - (s5Mid.spendSinceLastUsd / s5Mid.hierarchical.poolUsd) * 100)) * 100
    ) / 100;
    assert.equal(s5Mid.projectedRemainingPct, expectedProjMid, 'projectedRemainingPct must use fused hierarchical poolUsd');
    assert.ok(s5Mid.projectedRemainingPct > 75, `projectedRemainingPct should stay realistic (>75%), got ${s5Mid.projectedRemainingPct}%`);

    // Add additional ~$7 spend -> total cycle spend now exceeds 1.10 * legacy ~$5.65 (Legacy saturates to 0%!)
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 3, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 2500000, 0, 0, 0, 250000, 250000, ?, ?)`
    ).run('conv-5h-tail2', now - 2 * 60_000, now - 2 * 60_000);

    const stHigh = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, now);
    const s5High = stHigh.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(
      s5High.hierarchical.breakdown.some((b) => b.layer === 'L0'),
      false,
      'falsified single-anchor bootstrap (cycleSpend > 1.10x legacy pool) must be dropped from hierarchical breakdown'
    );
    assert.equal(s5High.estimation.originBootstrap, false, 'top-level originBootstrap badge must clear once other layers take over');
    assert.ok(s5High.projectedRemainingPct > 40, `must recover positive projection from saturated 0% legacy, got ${s5High.projectedRemainingPct}%`);

    // 1b. accountId='all' vs single-account projectedRemainingPct parity with non-zero tail spend
    createAccount(db, { name: 'PeerPro', tier: 'pro' }, now - 5 * DAY_MS);
    const stAll = getQuotaStatus(db, pricing, { accountId: 'all', dataDir: dir }, now);
    const defaultInAll = stAll.byAccount.find((a) => a.account?.id === DEFAULT_ACCOUNT_ID);
    const s5InAll = defaultInAll?.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(s5InAll && s5High.spendSinceLastUsd > 0);
    assert.equal(s5InAll.hierarchical.poolUsd, s5High.hierarchical.poolUsd, 'accountId=all poolUsd must match single-account');
    assert.equal(s5InAll.projectedRemainingPct, s5High.projectedRemainingPct, 'accountId=all projectedRemainingPct must match single-account');

    // 2. Sole falsified bootstrap with NO L1/L2/L3/cross-window (unknown tier, no 7d) must clear stale top-level 0%
    const accUnk = createAccount(db, { name: 'UnkSolo', tier: 'unknown' }, now - 2 * DAY_MS).account;
    addAccountSwitch(db, { accountId: accUnk.id, source: 'cli', effectiveFromMs: reset5h - 5 * 3600_000 }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 70000, 0, 0, 0, 7000, 7000, ?, ?)`
    ).run('conv-unk-pre', reset5h - 5 * 3600_000 + 5 * 60_000, reset5h - 5 * 3600_000 + 5 * 60_000);
    addQuotaAnchor(db, { accountId: accUnk.id, pool: 'gemini', windowType: '5h', remainingPct: 94.46, precisionStep: 0.01, capturedAt: reset5h - 5 * 3600_000 + 12 * 60_000, resetAt: reset5h }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 2, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 3000000, 0, 0, 0, 300000, 300000, ?, ?)`
    ).run('conv-unk-tail', now - 60_000, now - 60_000);

    const stUnk = getQuotaStatus(db, pricing, { accountId: accUnk.id, dataDir: dir }, now);
    const s5Unk = stUnk.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Unk.hierarchical.poolUsd, null);
    assert.equal(s5Unk.hierarchical.bootstrapRejected, true);
    assert.equal(s5Unk.estimation.estimatedPoolUsd, null, 'sole rejected bootstrap must not leave stale legacy poolUsd at top level');
    assert.equal(s5Unk.projectedRemainingPct, null, 'sole rejected bootstrap must not leave stale 0% projection');
    assert.ok(s5Unk.estimation.legacyEstimate?.estimatedPoolUsd > 0, 'legacyEstimate must still retain raw pre-rejection value');

    // 3. Cross-window L3 dedup: changing 7d L3 tier prior USD must NOT alter 7d->5h injected cross_window poolUsd
    const mk7dSum = {
      cycleExpired: false,
      latestAnchor: { remainingPct: 60, capturedAt: now - 1000 },
      estimation: { status: 'ok', originBootstrap: false, estimatedPoolUsd: 80, ciLowUsd: 65, ciHighUsd: 98 },
      cycles: [],
    };
    const mk5hSum = { cycleExpired: false, latestAnchor: null, estimation: { status: 'no_data' }, cycles: [] };
    const estPriorA = computeHierarchicalPoolEstimate({
      pool: 'gemini',
      summary7d: mk7dSum,
      summary5h: mk5hSum,
      account: { id: 'a1', tier: 'pro' },
      tierPriorsOverride: {
        '7d': { usd: 100, logSd: 0.35 },
        '5h': { usd: 25, logSd: 0.48 },
        ratio7dTo5h: { value: 4.0, logSd: 0.28 },
      },
      nowMs: now,
    });
    const estPriorB = computeHierarchicalPoolEstimate({
      pool: 'gemini',
      summary7d: mk7dSum,
      summary5h: mk5hSum,
      account: { id: 'a1', tier: 'pro' },
      tierPriorsOverride: {
        '7d': { usd: 400, logSd: 0.35 },
        '5h': { usd: 25, logSd: 0.48 },
        ratio7dTo5h: { value: 4.0, logSd: 0.28 },
      },
      nowMs: now,
    });
    const cwA = estPriorA['5h'].breakdown.find((b) => b.layer === 'cross_window');
    const cwB = estPriorB['5h'].breakdown.find((b) => b.layer === 'cross_window');
    assert.ok(cwA && cwB);
    assert.equal(cwA.poolUsd, cwB.poolUsd, '7d->5h cross_window injection must strip 7d L3 prior (zero double counting)');
    assert.equal(cwA.detail.sourcePoolUsd, 80, 'cross_window detail.sourcePoolUsd must reflect measured-only 7d pool ($80)');

    // 4. awaiting_activity expired 5h must NOT use stale 0% previous-cycle anchor to falsely declare 5h bottleneck
    const accWait = createAccount(db, { name: 'WaitPro', tier: 'pro' }, now - 5 * DAY_MS).account;
    addAccountSwitch(db, { accountId: accWait.id, source: 'cli', effectiveFromMs: now - 3 * DAY_MS }, now);
    addQuotaAnchor(db, { accountId: accWait.id, pool: 'gemini', windowType: '7d', remainingPct: 10, capturedAt: now - 2 * 3600_000, resetAt: now + 3 * DAY_MS }, now);
    addQuotaAnchor(db, { accountId: accWait.id, pool: 'gemini', windowType: '5h', remainingPct: 0, capturedAt: now - 8 * 3600_000, resetAt: now - 3 * 3600_000 }, now);
    const stWait = getQuotaStatus(db, pricing, { accountId: accWait.id, dataDir: dir }, now);
    const s5Wait = stWait.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Wait.cycleState, 'awaiting_activity');
    assert.equal(s5Wait.coupling?.limitingWindow, '7d', 'awaiting_activity 5h (100% fresh pool) must not falsely bind over 10% remaining 7d');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.15.3 regressions: weighted tail spend, L2-free cross-window, tier-cutoff/rollover/coupling/UI/CLI bootstrapRejected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-v1153-sol-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const now = Date.now();
    saveQuotaEstimationSettings(dir, {
      mode: 'hierarchical',
      useHistory: true,
      useCrossWindow: true,
      useCrossAccount: true,
      useTierPriors: true,
    });

    // 1. Weighted tail spend under hierarchical fusion (effTailUsd !== raw spendSinceLastUsd)
    updateAccount(db, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 5 * DAY_MS);
    const reset7d = now + 5 * DAY_MS;
    const t0 = now - 40 * HOUR_MS;
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 100, precisionStep: 0.01, capturedAt: t0, resetAt: reset7d }, now);
    // Seg 1: pure uncached (~$10) -> drop 12% (100 -> 88)
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 4000000, 0, 0, 0, 0, 0, ?, ?)`
    ).run('c-seg1', t0 + HOUR_MS, t0 + HOUR_MS);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 88, precisionStep: 0.01, capturedAt: t0 + 2 * HOUR_MS, resetAt: reset7d }, now);
    // Seg 2: pure cache_read (~$10 raw) -> drop 2.5% (88 -> 85.5) => cache weight ~0.25x
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 0, 40000000, 0, 0, 0, 0, ?, ?)`
    ).run('c-seg2', t0 + 3 * HOUR_MS, t0 + 3 * HOUR_MS);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 85.5, precisionStep: 0.01, capturedAt: t0 + 4 * HOUR_MS, resetAt: reset7d }, now);
    // Seg 3: pure uncached (~$10) -> drop 8% (85.5 -> 77.5)
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 4000000, 0, 0, 0, 0, 0, ?, ?)`
    ).run('c-seg3', t0 + 5 * HOUR_MS, t0 + 5 * HOUR_MS);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 77.5, precisionStep: 0.01, capturedAt: t0 + 6 * HOUR_MS, resetAt: reset7d }, now);
    // Seg 4: pure cache_read (~$10 raw) -> drop 2.5% (77.5 -> 75.0)
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 0, 40000000, 0, 0, 0, 0, ?, ?)`
    ).run('c-seg4', t0 + 7 * HOUR_MS, t0 + 7 * HOUR_MS);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 75.0, precisionStep: 0.01, capturedAt: t0 + 8 * HOUR_MS, resetAt: reset7d }, now);
    // Tail: pure cache_read (~$10 raw, but calibrated effTailUsd ~$2.50!)
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 0, 40000000, 0, 0, 0, 0, ?, ?)`
    ).run('c-tail', now - 10 * 60_000, now - 10 * 60_000);

    const stWeighted = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir, forceSubset: 'C' }, now);
    const s7Weighted = stWeighted.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.ok(s7Weighted?.hierarchical?.poolUsd > 0 && s7Weighted.spendSinceLastUsd > 5);
    // Ultra L3 prior ($250) shifts fused poolUsd away from legacy ~$100
    assert.notEqual(
      Math.round(s7Weighted.hierarchical.poolUsd),
      Math.round(s7Weighted.estimation.legacyEstimate.estimatedPoolUsd),
      'fused hierarchical poolUsd should differ from legacy so projection recomputation is exercised'
    );
    assert.equal(s7Weighted.estimation?.calibration?.activeSubset, 'C', 'C calibration must be active');
    const rawTailProj =
      Math.round(Math.max(0, Math.min(100, 75.0 - (s7Weighted.spendSinceLastUsd / s7Weighted.hierarchical.poolUsd) * 100)) * 100) / 100;
    assert.ok(
      s7Weighted.projectedRemainingPct > rawTailProj + 1.0,
      `hierarchical projection (${s7Weighted.projectedRemainingPct}%) must use calibrated weighted tail spend, not raw tail (${rawTailProj}%)`
    );

    // 2. L2-excluded measuredOnly cross-window invariance (using real peerEntries + useCrossAccount=true)
    const target7d = {
      cycleExpired: false,
      latestAnchor: { remainingPct: 60, capturedAt: now - 1000 },
      estimation: { status: 'ok', originBootstrap: false, estimatedPoolUsd: 80, ciLowUsd: 65, ciHighUsd: 98 },
      cycles: [],
    };
    const emptyWin = { cycleExpired: false, latestAnchor: null, estimation: { status: 'no_data' }, cycles: [] };
    const l2Settings = {
      mode: 'hierarchical',
      useHistory: true,
      useCrossWindow: true,
      useCrossAccount: true,
      useTierPriors: true,
    };
    const mkPeerEntry = (id, poolUsd) => ({
      account: { id, tier: 'pro', archivedAt: null },
      summary7d: {
        cycles: [
          {
            isCurrent: false,
            expired: true,
            startMs: now - 9 * DAY_MS,
            endMs: now - 2 * DAY_MS,
            estimationBrief: {
              status: 'ok',
              originBootstrap: false,
              estimatedPoolUsd: poolUsd,
              totalDeltaPct: 30,
              precisionStepPct: 0.01,
            },
          },
        ],
      },
      summary5h: null,
      cutoff7dMs: 0,
      cutoff5hMs: 0,
    });
    const estL2Low = computeHierarchicalPoolEstimate({
      pool: 'gemini',
      summary7d: target7d,
      summary5h: emptyWin,
      account: { id: 'target', tier: 'pro' },
      peerEntries: [mkPeerEntry('peer-a', 40)],
      settings: l2Settings,
      nowMs: now,
    });
    const estL2High = computeHierarchicalPoolEstimate({
      pool: 'gemini',
      summary7d: target7d,
      summary5h: emptyWin,
      account: { id: 'target', tier: 'pro' },
      peerEntries: [mkPeerEntry('peer-a', 240)],
      settings: l2Settings,
      nowMs: now,
    });
    assert.ok(estL2Low['7d'].breakdown.some((b) => b.layer === 'L2'), '7d source window must genuinely include L2');
    assert.ok(estL2High['7d'].breakdown.some((b) => b.layer === 'L2'), '7d source window must genuinely include L2');
    assert.notEqual(estL2Low['7d'].poolUsd, estL2High['7d'].poolUsd, 'different peer L2 values must shift 7d fused poolUsd');
    const cwLow = estL2Low['5h'].breakdown.find((b) => b.layer === 'cross_window');
    const cwHigh = estL2High['5h'].breakdown.find((b) => b.layer === 'cross_window');
    assert.ok(cwLow && cwHigh);
    assert.equal(estL2Low['5h'].crossWindowDirection, estL2High['5h'].crossWindowDirection);
    assert.equal(cwLow.weight, cwHigh.weight, 'peer L2 change must NOT affect cross_window weight');
    assert.equal(cwLow.poolUsd, cwHigh.poolUsd, 'peer L2 change must NOT affect cross_window injected poolUsd');
    assert.equal(cwLow.detail.sourcePoolUsd, 80, 'cross_window sourcePoolUsd must stay own measured-only $80');
    assert.equal(cwHigh.detail.sourcePoolUsd, 80);

    // Peer L2 alone (zero own L0/L1 on both windows) must NOT trigger cross-window injection
    const estL2Only = computeHierarchicalPoolEstimate({
      pool: 'gemini',
      summary7d: emptyWin,
      summary5h: emptyWin,
      account: { id: 'target', tier: 'pro' },
      peerEntries: [mkPeerEntry('peer-a', 120)],
      settings: l2Settings,
      nowMs: now,
    });
    assert.ok(estL2Only['7d'].breakdown.some((b) => b.layer === 'L2'), '7d must have L2 from peer');
    assert.equal(estL2Only['5h'].crossWindowDirection, null, 'peer L2 alone must not trigger 7d->5h cross-window injection');
    assert.equal(estL2Only['5h'].breakdown.some((b) => b.layer === 'cross_window'), false);

    // 3. Falsified sole bootstrap: coupling skips stale anchor, tier switch to custom preserves rejection, rollover skips falsified prevRef
    const accSolo = createAccount(db, { name: 'SoloFalsified', tier: 'unknown' }, now - 3 * DAY_MS).account;
    const reset5h = now + 4 * HOUR_MS;
    const cycle5hStart = reset5h - 5 * HOUR_MS;
    const anchor5hAt = cycle5hStart + 12 * 60_000;
    addAccountSwitch(db, { accountId: accSolo.id, source: 'cli', effectiveFromMs: cycle5hStart - HOUR_MS }, now);
    // Valid 7d anchor at 80% remaining (with known manual ratio 0.25 so coupling WOULD fire if stale 94.46% were used)
    addQuotaAnchor(db, { accountId: accSolo.id, pool: 'gemini', windowType: '7d', remainingPct: 80, precisionStep: 0.01, capturedAt: anchor5hAt, resetAt: now + 5 * DAY_MS }, now);
    // Single 5h anchor at 94.46% with tiny ~$0.315 pre-anchor spend -> legacy ~$5.69, then +$13.50 tail spend (falsified!)
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 70000, 0, 0, 0, 7000, 7000, ?, ?)`
    ).run('solo-5h-pre', cycle5hStart + 5 * 60_000, cycle5hStart + 5 * 60_000);
    addQuotaAnchor(db, { accountId: accSolo.id, pool: 'gemini', windowType: '5h', remainingPct: 94.46, precisionStep: 0.01, capturedAt: anchor5hAt, resetAt: reset5h }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 2, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 3000000, 0, 0, 0, 300000, 300000, ?, ?)`
    ).run('solo-5h-tail', now - 5 * 60_000, now - 5 * 60_000);

    const stSolo = getQuotaStatus(
      db,
      pricing,
      { accountId: accSolo.id, dataDir: dir, quota5hRatioByPool: { gemini: 0.25 } },
      now
    );
    const s5Solo = stSolo.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Solo.hierarchical.bootstrapRejected, true);
    assert.equal(s5Solo.projectedRemainingPct, null);
    assert.equal(s5Solo.estimation.estimatedPoolUsd, null);
    assert.equal(s5Solo.coupling?.limitingWindow, null, 'coupling must skip stale 94.46% anchor when bootstrapRejected is true');

    // 3b. Switch tier to 'custom' AFTER anchor5hAt -> cutoff must NOT swallow bootstrapRejected
    updateAccount(db, { id: accSolo.id, tier: 'custom' }, anchor5hAt + 60_000);
    const stCustomCut = getQuotaStatus(db, pricing, { accountId: accSolo.id, dataDir: dir }, now);
    const s5CustomCut = stCustomCut.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5CustomCut.hierarchical.bootstrapRejected, true, 'tier switch cutoff must preserve bootstrapRejected');
    assert.equal(s5CustomCut.estimation.estimatedPoolUsd, null, 'tier switch cutoff must not leak stale $5.69 back to top level');
    assert.equal(s5CustomCut.projectedRemainingPct, null, 'tier switch cutoff must not leak stale 0% back to top level');

    // 3c. Rollover past reset5h + spend $4.50 in new cycle -> hierarchical must NOT reuse falsified $5.69 previousCycleEstimation
    const afterReset = reset5h + 30 * 60_000;
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 3, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 1000000, 0, 0, 0, 100000, 100000, ?, ?)`
    ).run('solo-5h-new', reset5h + 10 * 60_000, reset5h + 10 * 60_000);
    const stRollHier = getQuotaStatus(db, pricing, { accountId: accSolo.id, dataDir: dir }, afterReset);
    const s5RollHier = stRollHier.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5RollHier.cycleExpired, true);
    assert.equal(s5RollHier.previousCycleEstimation, null, 'hierarchical rollover must skip falsified previousCycleEstimation');
    assert.equal(s5RollHier.projectedRemainingPct, null);
    const stRollLegacy = getQuotaStatus(
      db,
      pricing,
      { accountId: accSolo.id, dataDir: dir, estimationSettings: { mode: 'legacy' } },
      afterReset
    );
    const s5RollLegacy = stRollLegacy.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(s5RollLegacy.previousCycleEstimation?.estimatedPoolUsd > 0, 'legacy mode keeps raw previousCycleEstimation');

    // 3d. Sub-threshold multi-anchor cycle (1% step: 95% -> 94%, <2% minDiffThreshold -> active used bootstrap & falsified)
    //     must be skipped by BOTH L1 and rollover in hierarchical mode, while preserving legacy output.
    const accSub = createAccount(db, { name: 'SubThreshFalsified', tier: 'unknown' }, now - 3 * DAY_MS).account;
    const subReset = now + 4 * HOUR_MS;
    const subStart = subReset - 5 * HOUR_MS;
    addAccountSwitch(db, { accountId: accSub.id, source: 'cli', effectiveFromMs: subStart - HOUR_MS }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 70000, 0, 0, 0, 7000, 7000, ?, ?)`
    ).run('sub-pre', subStart + 5 * 60_000, subStart + 5 * 60_000);
    addQuotaAnchor(db, { accountId: accSub.id, pool: 'gemini', windowType: '5h', remainingPct: 95, precisionStep: 1, capturedAt: subStart + 10 * 60_000, resetAt: subReset }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 2, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 30000, 0, 0, 0, 3000, 3000, ?, ?)`
    ).run('sub-mid', subStart + 15 * 60_000, subStart + 15 * 60_000);
    addQuotaAnchor(db, { accountId: accSub.id, pool: 'gemini', windowType: '5h', remainingPct: 94, precisionStep: 1, capturedAt: subStart + 20 * 60_000, resetAt: subReset }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 3, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 3000000, 0, 0, 0, 300000, 300000, ?, ?)`
    ).run('sub-tail', now - 5 * 60_000, now - 5 * 60_000);
    // Active phase: falsified bootstrap cleared
    const stSubAct = getQuotaStatus(db, pricing, { accountId: accSub.id, dataDir: dir }, now);
    const s5SubAct = stSubAct.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5SubAct.hierarchical.bootstrapRejected, true);
    assert.equal(s5SubAct.estimation.estimatedPoolUsd, null);
    // Rollover phase: spend $4.50 in new cycle -> archived sub-threshold falsified cycle must NOT enter L1 or rollover prevRef
    const subAfter = subReset + 30 * 60_000;
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 4, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 1000000, 0, 0, 0, 100000, 100000, ?, ?)`
    ).run('sub-new', subReset + 10 * 60_000, subReset + 10 * 60_000);
    const stSubRoll = getQuotaStatus(db, pricing, { accountId: accSub.id, dataDir: dir }, subAfter);
    const s5SubRoll = stSubRoll.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5SubRoll.hierarchical.poolUsd, null, 'falsified sub-threshold archived cycle must NOT enter L1');
    assert.equal(s5SubRoll.previousCycleEstimation, null, 'hierarchical rollover must skip falsified sub-threshold previousCycleEstimation');
    assert.equal(s5SubRoll.projectedRemainingPct, null);
    const stSubRollLegacy = getQuotaStatus(
      db,
      pricing,
      { accountId: accSub.id, dataDir: dir, estimationSettings: { mode: 'legacy' } },
      subAfter
    );
    const s5SubRollLegacy = stSubRollLegacy.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(s5SubRollLegacy.previousCycleEstimation?.estimatedPoolUsd > 0, 'legacy rollover output must stay unchanged');

    // 3e. Cross-window injection rounding to $0.00 must be treated as null poolUsd & preserve bootstrapRejected
    const tiny7dSum = {
      cycleExpired: false,
      latestAnchor: { remainingPct: 60, capturedAt: now - 1000 },
      estimation: { status: 'ok', originBootstrap: false, estimatedPoolUsd: 0.01, ciLowUsd: 0.008, ciHighUsd: 0.012 },
      cycles: [],
    };
    const rej5hSum = {
      cycleExpired: false,
      cycleSpendUsd: 13.8,
      latestAnchor: { remainingPct: 94.46, capturedAt: now - 1000 },
      estimation: { status: 'low_confidence', originBootstrap: true, estimatedPoolUsd: 5.69, totalDeltaPct: 5.54 },
      cycles: [],
    };
    const estTinyCw = computeHierarchicalPoolEstimate({
      pool: 'gemini',
      summary7d: tiny7dSum,
      summary5h: rej5hSum,
      manualRatio: 0.25,
      account: { id: 'tiny-acc', tier: 'unknown' },
      settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: false },
      nowMs: now,
    });
    assert.equal(estTinyCw['5h'].poolUsd, null, 'rounded-to-zero cross-window pool must collapse to null');
    assert.equal(estTinyCw['5h'].bootstrapRejected, true, 'rounded-to-zero fallback must preserve bootstrapRejected');

    // 3f. No-resetAt cycle with 1% step 95% -> 94% (inferred start from previous cycle resetAt, falsified by $13.95 spend)
    //     must NOT enter L1 or leak previousCycleEstimation after rollover (both with and without a new cycle snapshot).
    const accNoReset = createAccount(db, { name: 'NoResetFalsified', tier: 'unknown' }, now - 3 * DAY_MS).account;
    const prevReset = now - 6 * HOUR_MS;
    const infStart = prevReset + 30 * 60_000;
    addAccountSwitch(db, { accountId: accNoReset.id, source: 'cli', effectiveFromMs: prevReset - 6 * HOUR_MS }, now);
    // Cycle 0: explicit resetAt = prevReset
    addQuotaAnchor(db, { accountId: accNoReset.id, pool: 'gemini', windowType: '5h', remainingPct: 100, precisionStep: 1, capturedAt: prevReset - 4 * HOUR_MS, resetAt: prevReset }, now);
    // Cycle 1 (no resetAt): first turn at infStart -> inferred start = infStart, preSpend ~$0.315, segSpend ~$0.135 -> boot pool ~$7.50, then +$13.50 tail -> falsified!
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 70000, 0, 0, 0, 7000, 7000, ?, ?)`
    ).run('nr-pre', infStart, infStart);
    addQuotaAnchor(db, { accountId: accNoReset.id, pool: 'gemini', windowType: '5h', remainingPct: 95, precisionStep: 1, capturedAt: infStart + 10 * 60_000 }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 2, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 30000, 0, 0, 0, 3000, 3000, ?, ?)`
    ).run('nr-mid', infStart + 15 * 60_000, infStart + 15 * 60_000);
    addQuotaAnchor(db, { accountId: accNoReset.id, pool: 'gemini', windowType: '5h', remainingPct: 94, precisionStep: 1, capturedAt: infStart + 20 * 60_000 }, now);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 3, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 3000000, 0, 0, 0, 300000, 300000, ?, ?)`
    ).run('nr-tail', infStart + 60 * 60_000, infStart + 60 * 60_000);
    // Active phase check at infStart + 2h
    const stNrAct = getQuotaStatus(db, pricing, { accountId: accNoReset.id, dataDir: dir }, infStart + 2 * HOUR_MS);
    const s5NrAct = stNrAct.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5NrAct.hierarchical.bootstrapRejected, true, 'no-resetAt cycle must falsify bootstrap during active phase');
    assert.equal(s5NrAct.estimation.estimatedPoolUsd, null);
    // Cycle 2: log a new snapshot at infStart + 6h (forces Cycle 1 to archive) + $4.50 spend
    const c2At = infStart + 6 * HOUR_MS;
    addQuotaAnchor(db, { accountId: accNoReset.id, pool: 'gemini', windowType: '5h', remainingPct: 100, precisionStep: 1, capturedAt: c2At, resetAt: c2At + 5 * HOUR_MS }, c2At);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 4, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 1000000, 0, 0, 0, 100000, 100000, ?, ?)`
    ).run('nr-c2-turn', c2At + 10 * 60_000, c2At + 10 * 60_000);
    const stNrRoll = getQuotaStatus(db, pricing, { accountId: accNoReset.id, dataDir: dir }, c2At + 20 * 60_000);
    const s5NrRoll = stNrRoll.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5NrRoll.hierarchical.poolUsd, null, 'archived no-resetAt falsified cycle must NOT enter L1');
    assert.equal(s5NrRoll.previousCycleEstimation, null, 'hierarchical mode must clear falsified no-resetAt previousCycleEstimation');
    const stNrLegacy = getQuotaStatus(
      db,
      pricing,
      { accountId: accNoReset.id, dataDir: dir, estimationSettings: { mode: 'legacy' } },
      c2At + 20 * 60_000
    );
    const s5NrLegacy = stNrLegacy.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(s5NrLegacy.previousCycleEstimation?.estimatedPoolUsd > 0, 'legacy mode keeps raw previousCycleEstimation for no-resetAt cycle');

    // 3g. Same no-resetAt 1% step 95% -> 94% cycle with smaller $4.50 tail (NOT falsified when triggering first turn is included: $4.95 < $7.50*1.10)
    //     keeps previousCycleEstimation in hierarchical rollover while STILL staying excluded from L1 due to sub-threshold 1% < 2%.
    const accNoResetOk = createAccount(db, { name: 'NoResetNotFalsified', tier: 'unknown' }, now - 3 * DAY_MS).account;
    const okPrevReset = c2At + 6 * HOUR_MS;
    const okInfStart = okPrevReset + 30 * 60_000;
    const okC2At = okInfStart + 6 * HOUR_MS;
    addAccountSwitch(db, { accountId: accNoResetOk.id, source: 'cli', effectiveFromMs: okPrevReset - 4 * HOUR_MS }, okPrevReset);
    addQuotaAnchor(db, { accountId: accNoResetOk.id, pool: 'gemini', windowType: '5h', remainingPct: 100, precisionStep: 1, capturedAt: okPrevReset - 3 * HOUR_MS, resetAt: okPrevReset }, okPrevReset);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 70000, 0, 0, 0, 7000, 7000, ?, ?)`
    ).run('nrok-pre', okInfStart, okInfStart);
    addQuotaAnchor(db, { accountId: accNoResetOk.id, pool: 'gemini', windowType: '5h', remainingPct: 95, precisionStep: 1, capturedAt: okInfStart + 10 * 60_000 }, okInfStart + 10 * 60_000);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 2, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 30000, 0, 0, 0, 3000, 3000, ?, ?)`
    ).run('nrok-mid', okInfStart + 15 * 60_000, okInfStart + 15 * 60_000);
    addQuotaAnchor(db, { accountId: accNoResetOk.id, pool: 'gemini', windowType: '5h', remainingPct: 94, precisionStep: 1, capturedAt: okInfStart + 20 * 60_000 }, okInfStart + 20 * 60_000);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 3, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 1000000, 0, 0, 0, 100000, 100000, ?, ?)`
    ).run('nrok-tail', okInfStart + 60 * 60_000, okInfStart + 60 * 60_000);
    addQuotaAnchor(db, { accountId: accNoResetOk.id, pool: 'gemini', windowType: '5h', remainingPct: 100, precisionStep: 1, capturedAt: okC2At, resetAt: okC2At + 5 * HOUR_MS }, okC2At);
    const stNrOkRoll = getQuotaStatus(db, pricing, { accountId: accNoResetOk.id, dataDir: dir }, okC2At + 20 * 60_000);
    const s5NrOkRoll = stNrOkRoll.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(s5NrOkRoll.previousCycleEstimation?.estimatedPoolUsd > 0, 'non-falsified no-resetAt cycle (including -1ms triggering turn) must keep previousCycleEstimation');
    assert.equal(s5NrOkRoll.hierarchical.poolUsd, null, 'sub-threshold 1% drop must still stay excluded from L1 even when not falsified');

    // 4. Standard UI + Mini UI rendering for bootstrapRejected & Mini coupling.limitingWindow
    const webDir = resolve('sidecars/lens_panel/web/modules');
    const i18nSrc = readFileSync(join(webDir, 'i18n.js'), 'utf8');
    const fmtSrc = readFileSync(join(webDir, 'format.js'), 'utf8');
    const miniSrc = readFileSync(join(webDir, 'mini_ui.js'), 'utf8');
    const quotaUiSrc = readFileSync(join(webDir, 'quota_ui.js'), 'utf8');
    const settingsUiSrc = readFileSync(join(webDir, 'settings_ui.js'), 'utf8');
    const uiCtx = { console, window: {}, Date, Math, Number, String, Array, Object, Set, Map };
    uiCtx.window = uiCtx;
    vm.createContext(uiCtx);
    vm.runInContext(i18nSrc, uiCtx, { filename: 'i18n.js' });
    vm.runInContext(fmtSrc, uiCtx, { filename: 'format.js' });
    vm.runInContext(miniSrc, uiCtx, { filename: 'mini_ui.js' });
    vm.runInContext(quotaUiSrc, uiCtx, { filename: 'quota_ui.js' });
    vm.runInContext(settingsUiSrc, uiCtx, { filename: 'settings_ui.js' });

    const rejectedSummary = {
      ...s5Solo,
      cycleExpired: false,
      projectedRemainingPct: null,
      latestAnchor: { remainingPct: 94.46, precisionStep: 0.01, capturedAt: anchor5hAt },
      hierarchical: { ...(s5Solo.hierarchical || {}), poolUsd: null, bootstrapRejected: true },
    };
    const uiState = {
      viewportWidth: 320,
      accountId: accSolo.id,
      query: {},
      config: { quotaDisplayMode: 'remaining', lang: 'en' },
      uiState: { viewMode: 'mini', miniModules: ['quotaDualBars'] },
      accountsState: {
        multiAccountActive: true,
        accounts: [
          { id: accSolo.id, name: 'SoloFalsified', color: '#4eb88e', archivedAt: null },
          { id: 'acc_other', name: 'Other', color: '#8888ff', archivedAt: null },
        ],
        activeAccounts: [
          { id: accSolo.id, name: 'SoloFalsified', color: '#4eb88e', archivedAt: null },
          { id: 'acc_other', name: 'Other', color: '#8888ff', archivedAt: null },
        ],
        activeBySource: { cli: accSolo.id },
      },
      quotaData: {
        summaries: [
          rejectedSummary,
          {
            pool: '3p',
            windowType: '7d',
            cycleExpired: false,
            projectedRemainingPct: 80,
            latestAnchor: { remainingPct: 80, precisionStep: 1, capturedAt: anchor5hAt },
            coupling: { limitingWindow: '5h' },
          },
          {
            pool: '3p',
            windowType: '5h',
            cycleExpired: false,
            projectedRemainingPct: 20,
            latestAnchor: { remainingPct: 20, precisionStep: 1, capturedAt: anchor5hAt },
            coupling: { limitingWindow: '5h' },
          },
        ],
      },
    };
    const { t } = uiCtx.__AGY_LENS_MODULES__.i18n.createI18n({ state: uiState, normalizeLang: (x) => x });
    const fmt = uiCtx.__AGY_LENS_MODULES__.format.createFormatHelpers({ state: uiState, DEFAULT_CONFIG: uiState.config, t });
    const miniUi = uiCtx.__AGY_LENS_MODULES__.miniUi.createMiniUi({ state: uiState, t, isReadOnlyMode: () => false, fmt });
    const miniHtml = miniUi.renderMiniShell();
    assert.ok(!miniHtml.includes('>94%<') && !miniHtml.includes('94.46%'), 'Mini must NOT show stale 94% anchor when bootstrapRejected is true');
    assert.ok(
      miniHtml.includes('5h') && miniHtml.includes(`${t('mini.bottleneckLabel')}: 5h`),
      'Mini must read coupling.limitingWindow=5h for bottleneck highlight/tooltip'
    );

    const quotaUi = uiCtx.__AGY_LENS_MODULES__.quotaUi.createQuotaUi({
      state: uiState,
      t,
      fmt,
      isReadOnlyMode: () => false,
      getActiveAccountId: () => accSolo.id,
      getAccountById: () => uiState.accountsState.accounts[0],
      onRefresh: () => {},
    });
    const popHtml = quotaUi.buildQuotaDetailPopoverHtml('gemini', true);
    assert.ok(
      !popHtml.includes(`${t('quota.remaining')} 94.46%`),
      'Standard popover Current row must NOT render stale 94.46% when bootstrapRejected is true'
    );
    assert.ok(popHtml.includes(t('quota.statusCal')), 'Standard popover Current row must show calibrating/unknown state');
    assert.ok(popHtml.includes('94.46%'), 'Standard popover Last Anchor row must still preserve 94.46% snapshot');
    const recs = quotaUi.computeRecommendedAccounts([
      { account: { id: accSolo.id }, summaries: [rejectedSummary] },
      {
        account: { id: 'acc_other' },
        summaries: [
          {
            pool: 'gemini',
            windowType: '5h',
            cycleExpired: false,
            projectedRemainingPct: 60,
            latestAnchor: { remainingPct: 60, precisionStep: 1, capturedAt: anchor5hAt },
          },
        ],
      },
    ]);
    assert.notEqual(
      recs.bestGeminiId,
      accSolo.id,
      'account recommendation scoring must skip stale 94.46% anchor when bootstrapRejected is true'
    );

    // 4b. Settings drawer account mini-7d bar must NOT display stale 94% / 94.46% when bootstrapRejected is true
    const settingsDom = { settingsBody: { innerHTML: '', scrollTop: 0, querySelector: () => null } };
    const rejected7dSummary = { ...rejectedSummary, windowType: '7d' };
    const settingsState = {
      ...uiState,
      settingsOpen: true,
      pendingSettingsRerender: false,
      runningVersion: '1.15.2',
      config: {
        ...uiState.config,
        moduleOrder: ['quota-budget'],
        modules: { 'quota-budget': true },
        refreshIntervalMs: 30000,
        pricing: { models: {} },
        updateMode: 'notify',
      },
      accSettings: {
        editingId: null,
        mergingId: null,
        adding: false,
        switchesOpen: false,
        busy: false,
        error: '',
      },
      quotaData: { accountId: accSolo.id, summaries: [rejected7dSummary] },
      quotaOverviewByAccount: [{ account: { id: accSolo.id }, summaries: [rejected7dSummary] }],
      quotaEstimation: { data: { mode: 'hierarchical' }, loading: false, saving: false, error: '' },
      pricing: { data: null, loading: false, saving: false, msg: '', msgTone: '' },
      paths: {},
      globalResetUi: { formOpen: false, saving: false, msg: '', msgTone: '' },
      autoQuota: { data: null, loading: false, syncing: false, probing: false, msg: '', msgTone: '' },
      update: { data: null, checking: false, applying: false, msg: '', msgTone: '' },
      popout: { data: null, loading: false, busy: false, error: '', copySshStatus: '' },
    };
    const settingsUi = uiCtx.__AGY_LENS_MODULES__.settingsUi.createSettingsUi({
      state: settingsState,
      dom: settingsDom,
      ALL_MODULE_IDS: ['quota-budget'],
      DEFAULT_CONFIG: settingsState.config,
      getLang: () => 'en',
      t,
      getJson: async () => ({}),
      postJson: async () => ({}),
      isReadOnlyMode: () => false,
      isModuleActiveForView: () => true,
      getRefreshOptions: () => [{ value: '30', label: '30s' }],
      getUpdateBlockedMessage: () => '',
      getUpdateInstallLabel: () => '',
      dropdownScopeOf: () => '',
      renderCustomDropdown: () => '',
      renderHeader: () => {},
      renderGrid: () => {},
      renderMiniView: () => {},
      isMiniModeActive: () => false,
      getEffectiveTwoColPrefs: () => ({ thresholdPx: 980, forceSingleCol: false, usingCustomThreshold: false }),
      renderAccountSwitchPopover: () => {},
      renderSwitchBanners: () => {},
      fetchSwitchProposals: async () => {},
      getRecentUnboundIdentity: () => null,
      getReqSpeedAggMode: () => 'weighted',
      formatPromoLabel: () => '',
      fmt,
    });
    settingsUi.renderSettings();
    assert.ok(
      !settingsDom.settingsBody.innerHTML.includes('>94%<') && !settingsDom.settingsBody.innerHTML.includes('94.46%'),
      'Settings account mini quota bar must NOT render stale 94% / 94.46% when bootstrapRejected is true'
    );
    assert.ok(
      settingsDom.settingsBody.innerHTML.includes(t('quota.statusCal')),
      'Settings account mini quota tooltip must show calibrating status when bootstrapRejected is true'
    );

    // 5. CLI status JSON + text: bootstrapRejected & dual-window expired_inferred pairing
    const cliDir = mkdtempSync(join(tmpdir(), 'agy-lens-cli-v1153-'));
    try {
      const { db: cliDb } = openTelemetryCacheDb(cliDir);
      saveQuotaEstimationSettings(cliDir, {
        mode: 'hierarchical',
        useHistory: true,
        useCrossWindow: true,
        useCrossAccount: false,
        useTierPriors: true,
      });
      // Account 1 (default): Pro dual-window expired_inferred (7d spent $4.50 -> 95.5% / $100; 5h spent $4.50 -> 82.0% / $25)
      updateAccount(cliDb, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 10 * DAY_MS);
      addQuotaAnchor(cliDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 50, capturedAt: now - 3 * DAY_MS, resetAt: now - 2 * HOUR_MS }, now);
      addQuotaAnchor(cliDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', remainingPct: 50, capturedAt: now - 4 * HOUR_MS, resetAt: now - 2 * HOUR_MS }, now);
      cliDb.prepare(
        `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
         VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 1000000, 0, 0, 0, 100000, 100000, ?, ?)`
      ).run('cli-roll-turn', now - 30 * 60_000, now - 30 * 60_000);
      cliDb.close();

      const cliBin = resolve('bin/agy-lens.mjs');
      const cliEnv = { ...process.env, HOME: '/tmp/agy-test-empty-home' };
      const cliText = execFileSync(process.execPath, [cliBin, 'status', '--data-dir', cliDir], {
        env: cliEnv,
        encoding: 'utf8',
      });
      assert.ok(!cliText.includes('new cycle (no snapshot)'), `CLI text should display projected % on expired_inferred 7d, got:\n${cliText}`);
      assert.match(cliText, /7d gemini:\s+\d+\.\d+% left .* est ~\$100\.00/, `CLI text must pair 7d % and $100 pool, got:\n${cliText}`);
      assert.match(cliText, /\| 5h:\s+\d+\.\d+% left · est ~\$25\.00/, `CLI text must pair 5h % and $25 pool, got:\n${cliText}`);

      // CLI on falsified sole bootstrap (reset accSolo db without rollover turn)
      const cliRejDir = mkdtempSync(join(tmpdir(), 'agy-lens-cli-rej-'));
      try {
        const { db: rDb } = openTelemetryCacheDb(cliRejDir);
        saveQuotaEstimationSettings(cliRejDir, {
          mode: 'hierarchical',
          useHistory: true,
          useCrossWindow: true,
          useCrossAccount: false,
          useTierPriors: true,
        });
        updateAccount(rDb, { id: DEFAULT_ACCOUNT_ID, tier: 'unknown' }, now - 2 * DAY_MS);
        const rReset = now + 4 * HOUR_MS;
        const rStart = rReset - 5 * HOUR_MS;
        rDb.prepare(
          `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
           VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 70000, 0, 0, 0, 7000, 7000, ?, ?)`
        ).run('rej-pre', rStart + 5 * 60_000, rStart + 5 * 60_000);
        addQuotaAnchor(rDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', remainingPct: 94.46, precisionStep: 0.01, capturedAt: rStart + 12 * 60_000, resetAt: rReset }, now);
        rDb.prepare(
          `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
           VALUES (?, 2, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 3000000, 0, 0, 0, 300000, 300000, ?, ?)`
        ).run('rej-tail', now - 5 * 60_000, now - 5 * 60_000);
        rDb.close();

        const rejJson = JSON.parse(
          execFileSync(process.execPath, [cliBin, 'status', '--data-dir', cliRejDir, '--json'], {
            env: cliEnv,
            encoding: 'utf8',
          })
        );
        const q5Rej = rejJson.quota5h.find((x) => x.pool === 'gemini');
        assert.equal(q5Rej.remainingPct, null, 'CLI JSON must NOT return stale 94.46% when bootstrapRejected is true');
        assert.equal(q5Rej.estimatedPoolUsd, null);
        const rejText = execFileSync(process.execPath, [cliBin, 'status', '--data-dir', cliRejDir], {
          env: cliEnv,
          encoding: 'utf8',
        });
        assert.ok(!rejText.includes('94.5% left'), `CLI text must NOT print stale 94.5% left when bootstrapRejected is true, got:\n${rejText}`);
      } finally {
        rmSync(cliRejDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(cliDir, { recursive: true, force: true });
    }

    // 6. dot P1: switching tier to 'custom' AFTER multi-anchor calibration (5h ~$24, 7d ~$90) with no new anchors
    //    must clear stale top-level poolUsd/projection/pace/status/limitingWindow while preserving timestamped latestAnchor.
    const swDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot-p1-'));
    try {
      const { db: swDb } = openTelemetryCacheDb(swDir);
      saveQuotaEstimationSettings(swDir, {
        mode: 'hierarchical',
        useHistory: true,
        useCrossWindow: true,
        useCrossAccount: false,
        useTierPriors: true,
      });
      updateAccount(swDb, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 10 * DAY_MS);
      const swReset7d = now + 5 * DAY_MS;
      const swReset5h = now + 3 * HOUR_MS;
      const swBase = now - 30 * HOUR_MS;
      // 7d: 2 anchors ($9 spend -> 10% drop => ~$90 pool), then +$18 tail -> ~70% projected
      addQuotaAnchor(swDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 100, precisionStep: 0.01, capturedAt: swBase, resetAt: swReset7d }, now);
      swDb.prepare(
        `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
         VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 2000000, 0, 0, 0, 200000, 200000, ?, ?)`
      ).run('sw-7d-seg', swBase + HOUR_MS, swBase + HOUR_MS);
      addQuotaAnchor(swDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 90, precisionStep: 0.01, capturedAt: swBase + 2 * HOUR_MS, resetAt: swReset7d }, now);
      // 5h: 2 anchors ($2.40 spend -> 10% drop => ~$24 pool), then +$18 tail -> ~15% projected
      const sw5hStart = swReset5h - 5 * HOUR_MS;
      addQuotaAnchor(swDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', remainingPct: 100, precisionStep: 0.01, capturedAt: sw5hStart + 5 * 60_000, resetAt: swReset5h }, now);
      swDb.prepare(
        `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
         VALUES (?, 2, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 533333, 0, 0, 0, 53333, 53333, ?, ?)`
      ).run('sw-5h-seg', sw5hStart + 15 * 60_000, sw5hStart + 15 * 60_000);
      const lastSwAnchorAt = sw5hStart + 25 * 60_000;
      addQuotaAnchor(swDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', remainingPct: 90, precisionStep: 0.01, capturedAt: lastSwAnchorAt, resetAt: swReset5h }, now);
      swDb.prepare(
        `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
         VALUES (?, 3, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 4000000, 0, 0, 0, 400000, 400000, ?, ?)`
      ).run('sw-tail', now - 5 * 60_000, now - 5 * 60_000);

      // Before tier switch: both 5h and 7d are ok with projections and a limitingWindow
      const stBeforeSw = getQuotaStatus(swDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: swDir }, now);
      const s5BeforeSw = stBeforeSw.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
      const s7BeforeSw = stBeforeSw.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
      assert.ok(s5BeforeSw.estimation.estimatedPoolUsd > 15 && s7BeforeSw.estimation.estimatedPoolUsd > 70);
      assert.ok(s5BeforeSw.projectedRemainingPct != null && s7BeforeSw.projectedRemainingPct != null);
      assert.ok(s5BeforeSw.coupling?.limitingWindow != null);

      // Switch same account to 'custom' AFTER the last anchor without adding any new anchor
      updateAccount(swDb, { id: DEFAULT_ACCOUNT_ID, tier: 'custom' }, lastSwAnchorAt + 60_000);
      const stAfterSw = getQuotaStatus(swDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: swDir }, now);
      const s5AfterSw = stAfterSw.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
      const s7AfterSw = stAfterSw.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
      for (const [label, s] of [['5h', s5AfterSw], ['7d', s7AfterSw]]) {
        assert.equal(s.hierarchical.poolUsd, null, `${label} hierarchical poolUsd must be null after custom tier cutoff`);
        assert.equal(s.hierarchical.cutoffSuppressed, true, `${label} hierarchical must mark cutoffSuppressed=true`);
        assert.equal(s.estimation.estimatedPoolUsd, null, `${label} top-level estimatedPoolUsd must be cleared after custom tier cutoff`);
        assert.equal(s.estimation.status, 'calibrating', `${label} top-level status must be calibrating, not stale ok`);
        assert.equal(s.projectedRemainingPct, null, `${label} stale projectedRemainingPct must be cleared`);
        assert.equal(s.evenUsePaceRatio, null, `${label} stale evenUsePaceRatio must be cleared`);
        assert.equal(s.coupling?.limitingWindow, null, `${label} coupling.limitingWindow must be null after tier cutoff`);
        assert.ok(s.latestAnchor?.capturedAt > 0, `${label} historical latestAnchor timestamp must remain preserved`);
      }
      // UI checks for cutoffSuppressed: Standard popover Current=calibrating while preserving snapshot row; Mini hides stale %
      const cutState = {
        ...uiState,
        accountId: DEFAULT_ACCOUNT_ID,
        quotaData: { accountId: DEFAULT_ACCOUNT_ID, summaries: [s7AfterSw, s5AfterSw] },
      };
      const cutMiniUi = uiCtx.__AGY_LENS_MODULES__.miniUi.createMiniUi({ state: cutState, t, isReadOnlyMode: () => false, fmt });
      const cutMiniHtml = cutMiniUi.renderMiniShell();
      assert.ok(!cutMiniHtml.includes('>90%<'), 'Mini must NOT show stale pre-cutoff 90% anchor after custom tier switch');
      const cutQuotaUi = uiCtx.__AGY_LENS_MODULES__.quotaUi.createQuotaUi({
        state: cutState,
        t,
        fmt,
        isReadOnlyMode: () => false,
        getActiveAccountId: () => DEFAULT_ACCOUNT_ID,
        getAccountById: () => ({ id: DEFAULT_ACCOUNT_ID, name: 'Default', color: '#4eb88e' }),
        onRefresh: () => {},
      });
      const cutPopHtml = cutQuotaUi.buildQuotaDetailPopoverHtml('gemini', true);
      assert.ok(!cutPopHtml.includes(`${t('quota.remaining')} 90.00%`), 'Standard popover Current must NOT display stale pre-cutoff 90.00%');
      assert.ok(cutPopHtml.includes(t('quota.statusCal')), 'Standard popover Current must show calibrating state after custom tier cutoff');
      assert.ok(cutPopHtml.includes('90.00%'), 'Standard popover Last Anchor row must keep timestamped 90.00% snapshot');

      // 6b. Switch same account to 'ultra_20x' (a tier WITH default capacity priors: 7d=$2400, 5h=$600) still without any new anchor:
      //     keep new Ultra 20x capacity reference (estimatedPoolUsd + CI, status='low_confidence'),
      //     but clear pre-cutoff projectedRemainingPct, impliedRemainingUsd, evenUsePaceRatio, and limitingWindow.
      updateAccount(swDb, { id: DEFAULT_ACCOUNT_ID, tier: 'ultra_20x' }, lastSwAnchorAt + 120_000);
      const stUltraSw = getQuotaStatus(swDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: swDir }, now);
      const s5UltraSw = stUltraSw.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
      const s7UltraSw = stUltraSw.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
      assert.equal(s5UltraSw.hierarchical.poolUsd, 600, '5h must retain new Ultra 20x prior ($600)');
      assert.equal(s7UltraSw.hierarchical.poolUsd, 2400, '7d must retain new Ultra 20x prior ($2400)');
      for (const [label, s] of [['5h', s5UltraSw], ['7d', s7UltraSw]]) {
        assert.equal(s.hierarchical.isColdStartPriorOnly, true, `${label} must be cold-start prior only`);
        assert.equal(s.hierarchical.cutoffSuppressed, true, `${label} must mark cutoffSuppressed=true`);
        assert.equal(s.estimation.estimatedPoolUsd, s.hierarchical.poolUsd, `${label} keeps Ultra capacity reference`);
        assert.equal(s.estimation.status, 'low_confidence', `${label} status must downgrade to low_confidence`);
        assert.equal(s.projectedRemainingPct, null, `${label} must NOT project from pre-upgrade anchor on Ultra prior`);
        assert.equal(s.estimation.impliedRemainingUsd, null, `${label} must NOT compute impliedRemainingUsd from pre-upgrade anchor`);
        assert.equal(s.evenUsePaceRatio, null, `${label} must clear stale pace ratio`);
        assert.equal(s.coupling?.limitingWindow, null, `${label} must NOT infer bottleneck from pre-upgrade anchors`);
        assert.ok(s.latestAnchor?.capturedAt > 0, `${label} historical latestAnchor timestamp must remain preserved`);
      }
      const ultraState = {
        ...uiState,
        accountId: DEFAULT_ACCOUNT_ID,
        quotaData: { accountId: DEFAULT_ACCOUNT_ID, summaries: [s7UltraSw, s5UltraSw] },
      };
      const ultraMiniHtml = uiCtx.__AGY_LENS_MODULES__.miniUi.createMiniUi({
        state: ultraState,
        t,
        isReadOnlyMode: () => false,
        fmt,
      }).renderMiniShell();
      assert.ok(!ultraMiniHtml.includes('>90%<'), 'Mini must NOT show stale 90% anchor after Pro->Ultra upgrade');
      const ultraPopHtml = uiCtx.__AGY_LENS_MODULES__.quotaUi.createQuotaUi({
        state: ultraState,
        t,
        fmt,
        isReadOnlyMode: () => false,
        getActiveAccountId: () => DEFAULT_ACCOUNT_ID,
        getAccountById: () => ({ id: DEFAULT_ACCOUNT_ID, name: 'Default', color: '#4eb88e' }),
        onRefresh: () => {},
      }).buildQuotaDetailPopoverHtml('gemini', true);
      assert.ok(!ultraPopHtml.includes(`${t('quota.remaining')} 90.00%`), 'Standard popover Current must NOT display stale 90.00% after Pro->Ultra upgrade');
      assert.ok(ultraPopHtml.includes(t('quota.statusCal')), 'Standard popover Current must show calibrating state after Pro->Ultra upgrade');
      assert.ok(ultraPopHtml.includes('90.00%'), 'Standard popover Last Anchor row must keep timestamped 90.00% snapshot');

      // 6c. Log 1st post-upgrade snapshot (5h=25%, 7d=80%) with NO new spend:
      //     new measured 25%/80% must display, while mixed-cycle L0 (contaminated by pre-upgrade Pro anchors)
      //     must stay excluded so capacity remains Ultra 20x prior ($600 / $2400, low_confidence) instead of dropping to Pro ~$28/$121.
      const postUpAt = now - 60_000;
      addQuotaAnchor(swDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', remainingPct: 25, precisionStep: 0.01, capturedAt: postUpAt, resetAt: swReset5h }, now);
      addQuotaAnchor(swDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 80, precisionStep: 0.01, capturedAt: postUpAt, resetAt: swReset7d }, now);
      const stUltraFirst = getQuotaStatus(swDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: swDir }, now);
      const s5UltraFirst = stUltraFirst.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
      const s7UltraFirst = stUltraFirst.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
      assert.equal(s5UltraFirst.hierarchical.poolUsd, 600, '1st post-upgrade 5h snapshot must keep Ultra 20x prior ($600), not mix pre-upgrade Pro L0');
      assert.equal(s7UltraFirst.hierarchical.poolUsd, 2400, '1st post-upgrade 7d snapshot must keep Ultra 20x prior ($2400), not mix pre-upgrade Pro L0');
      assert.equal(s5UltraFirst.hierarchical.cutoffSuppressed, false);
      assert.equal(s5UltraFirst.hierarchical.l0CutoffSuppressed, true);
      assert.equal(s5UltraFirst.estimation.status, 'low_confidence');
      assert.equal(s7UltraFirst.estimation.status, 'low_confidence');
      assert.equal(s5UltraFirst.estimation.impliedRemainingUsd, 150, '25% * $600 = $150');
      assert.equal(s7UltraFirst.estimation.impliedRemainingUsd, 1920, '80% * $2400 = $1920');
      const ultraFirstMiniHtml = uiCtx.__AGY_LENS_MODULES__.miniUi.createMiniUi({
        state: { ...uiState, accountId: DEFAULT_ACCOUNT_ID, quotaData: { accountId: DEFAULT_ACCOUNT_ID, summaries: [s7UltraFirst, s5UltraFirst] } },
        t,
        isReadOnlyMode: () => false,
        fmt,
      }).renderMiniShell();
      assert.ok(ultraFirstMiniHtml.includes('>25%<') && ultraFirstMiniHtml.includes('>80%<'), 'Mini must immediately display new post-upgrade 25% / 80% snapshots');

      // Same 1st post-upgrade snapshot on 'custom' (no prior): keeps capacity null/calibrating instead of reviving old Pro capacity
      updateAccount(swDb, { id: DEFAULT_ACCOUNT_ID, tier: 'custom' }, lastSwAnchorAt + 120_000);
      const stCustomFirst = getQuotaStatus(swDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: swDir }, now);
      const s5CustomFirst = stCustomFirst.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
      const s7CustomFirst = stCustomFirst.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
      assert.equal(s5CustomFirst.hierarchical.cutoffSuppressed, false);
      assert.equal(s5CustomFirst.hierarchical.l0CutoffSuppressed, true);
      assert.equal(s5CustomFirst.estimation.estimatedPoolUsd, null, 'custom tier must not revive old Pro 5h capacity on 1st new snapshot');
      assert.equal(s7CustomFirst.estimation.estimatedPoolUsd, null, 'custom tier must not revive old Pro 7d capacity on 1st new snapshot');
      assert.equal(s5CustomFirst.estimation.status, 'calibrating');
      swDb.close();
    } finally {
      rmSync(swDir, { recursive: true, force: true });
    }

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C10: unknown/custom account with measured 7d derives 5h via pool-level weak structural ratio fallback without freezing at 100%', () => {
  const now = Date.parse('2026-12-05T08:00:00Z');
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-pool-ratio-fb-'));
  const { db } = openTelemetryCacheDb(dir);
  const pricing = loadPricingState(dir);
  try {
    saveQuotaEstimationSettings(dir, {
      mode: 'hierarchical',
      useHistory: true,
      useCrossWindow: true,
      useCrossAccount: false,
      useTierPriors: true,
    });

    // Archived 7d cycle on default ('unknown' tier) giving ~$100 measured 7d capacity (L1)
    const prevStart = now - 5 * DAY_MS;
    const prevReset = now - 1 * DAY_MS;
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: prevStart, remainingPct: 100, resetAt: prevReset }, prevStart);
    insertGeminiTurn(db, prevStart + 10 * 60_000, 3_333_333, 666_667, 'conv-l1-7d'); // 3.333*3 + 0.667*15 = ~$20 for 20% -> ~$100
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: prevStart + 20 * 60_000, remainingPct: 80, resetAt: prevReset }, prevStart + 20 * 60_000);

    // Current cycle: single 100% 5h anchor + single 99.96% 7d anchor, followed by ~$4.50 spend
    const curStart = now - 2 * HOUR_MS;
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '5h', capturedAt: curStart, remainingPct: 100, precisionStep: 0.01, resetAt: curStart + 5 * HOUR_MS }, curStart);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: curStart, remainingPct: 99.96, precisionStep: 0.01, resetAt: curStart + 7 * DAY_MS }, curStart);
    insertGeminiTurn(db, curStart + 30 * 60_000, 750_000, 150_000, 'conv-cur-5h'); // 0.75*3 + 0.15*15 = $4.50

    const st = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, now);
    const s5 = st.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    const s7 = st.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');

    assert.ok(s7.hierarchical.poolUsd > 85 && s7.hierarchical.poolUsd < 115, `expected 7d L1 ~$100, got ${s7.hierarchical.poolUsd}`);
    assert.equal(s5.hierarchical.crossWindowDirection, '7d->5h');
    assert.deepEqual(s5.hierarchical.ratioInfo.sources, ['pool_fallback']);
    assert.equal(s5.hierarchical.ratioInfo.ratio7dTo5h, 4);
    assert.ok(s5.hierarchical.poolUsd > 20 && s5.hierarchical.poolUsd < 30, `expected derived 5h ~$25, got ${s5.hierarchical.poolUsd}`);
    assert.ok(
      s5.projectedRemainingPct != null && s5.projectedRemainingPct < 90 && s5.projectedRemainingPct > 70,
      `expected live projectedRemainingPct around ~82%, got ${s5.projectedRemainingPct}`
    );

    // Respects useTierPriors: false -> disables pool_fallback
    const offRes = computeHierarchicalPoolEstimate({
      pool: 'gemini',
      summary7d: s7,
      summary5h: { ...s5, estimation: s5.estimation.legacyEstimate, hierarchical: undefined },
      account: { id: DEFAULT_ACCOUNT_ID, tier: 'unknown' },
      settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: false },
      nowMs: now,
    });
    assert.equal(offRes['5h'].poolUsd, null, 'useTierPriors=false must disable pool_fallback');

    // 3p pool uses 2:1 structural fallback on custom tier when 7d is measured
    const est3p = computeHierarchicalPoolEstimate({
      pool: '3p',
      summary7d: {
        cycleExpired: false,
        latestAnchor: { remainingPct: 80, capturedAt: now - 1000 },
        estimation: { status: 'ok', originBootstrap: false, estimatedPoolUsd: 10, ciLowUsd: 8, ciHighUsd: 12 },
        cycles: [],
      },
      summary5h: {
        cycleExpired: false,
        latestAnchor: { remainingPct: 100, capturedAt: now - 1000 },
        estimation: { status: 'calibrating', estimatedPoolUsd: null },
        cycles: [],
      },
      account: { id: 'custom-3p', tier: 'custom' },
      settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true },
      nowMs: now,
    });
    assert.equal(est3p['5h'].crossWindowDirection, '7d->5h');
    assert.deepEqual(est3p['5h'].ratioInfo.sources, ['pool_fallback']);
    assert.equal(est3p['5h'].ratioInfo.ratio7dTo5h, 2);
    assert.equal(est3p['5h'].poolUsd, 5);

    // Known tier ('pro') uses tier_prior, never pool_fallback
    const estPro = computeHierarchicalPoolEstimate({
      pool: 'gemini',
      summary7d: {
        cycleExpired: false,
        latestAnchor: { remainingPct: 80, capturedAt: now - 1000 },
        estimation: { status: 'ok', originBootstrap: false, estimatedPoolUsd: 100, ciLowUsd: 90, ciHighUsd: 110 },
        cycles: [],
      },
      summary5h: {
        cycleExpired: false,
        latestAnchor: { remainingPct: 100, capturedAt: now - 1000 },
        estimation: { status: 'calibrating', estimatedPoolUsd: null },
        cycles: [],
      },
      account: { id: 'pro-acc', tier: 'pro' },
      settings: { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true },
      nowMs: now,
    });
    assert.deepEqual(estPro['5h'].ratioInfo.sources, ['tier_prior']);

    // Initial unknown -> pro classification via updateAccount preserves existing anchors & L1 history (no cutoffSuppressed dash)
    updateAccount(db, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now);
    const stAfterBackfill = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, now);
    const s7Backfill = stAfterBackfill.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const s5Backfill = stAfterBackfill.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s7Backfill.hierarchical.cutoffSuppressed, false, 'unknown->pro backfill must not suppress existing 7d anchor');
    assert.equal(s5Backfill.hierarchical.cutoffSuppressed, false, 'unknown->pro backfill must not suppress existing 5h anchor');
    assert.equal(s7Backfill.hierarchical.l0CutoffSuppressed, false);
    assert.ok(s7Backfill.projectedRemainingPct != null && s7Backfill.projectedRemainingPct > 90, '7d remaining % must remain visible after unknown->pro backfill');
    assert.ok(s5Backfill.projectedRemainingPct != null && s5Backfill.projectedRemainingPct < 90, '5h remaining % must continue live projection after unknown->pro backfill');
    assert.deepEqual(s5Backfill.hierarchical.ratioInfo.sources, ['tier_prior']);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C11: zero-anchor 5h infers rolling 5h window from first post-gap turn, respects tierChangedAt floor, and renders in Standard & Mini UI', () => {
  const now = Date.parse('2026-12-05T08:30:00Z');
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-no-anchor-5h-'));
  const { db } = openTelemetryCacheDb(dir);
  const pricing = loadPricingState(dir);
  try {
    saveQuotaEstimationSettings(dir, {
      mode: 'hierarchical',
      useHistory: true,
      useCrossWindow: true,
      useCrossAccount: false,
      useTierPriors: true,
    });
    updateAccount(db, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 5 * DAY_MS);

    // 1. Tracked 3p 7d anchor with NO 3p 5h anchors and NO recent 3p turns -> 3p 5h is idle awaiting_activity (100%)
    const a7At = now - 2 * HOUR_MS;
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: '3p', windowType: '7d', capturedAt: a7At, remainingPct: 88.73, precisionStep: 0.01, resetAt: a7At + 2 * DAY_MS }, a7At);
    const stIdle = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, now);
    const s5Idle = stIdle.summaries.find((s) => s.pool === '3p' && s.windowType === '5h');
    assert.equal(s5Idle.latestAnchor, null);
    assert.equal(s5Idle.cycleState, 'awaiting_activity');
    assert.equal(s5Idle.cycleInferred, true);
    assert.equal(s5Idle.estimation.estimatedPoolUsd, 2.5);
    assert.equal(s5Idle.estimation.impliedRemainingUsd, 2.5);

    // 2. Old 3p turn 2 days ago (>5h gap) + fresh 3p turn 30m ago (~$0.25) -> infers [now-30m, now+4.5h] and ~90% remaining
    const oldTurnAt = now - 2 * DAY_MS;
    const freshTurnAt = now - 30 * 60_000;
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'claude-opus-5-5', 'claude-opus-5-5', '3p', 20000, 0, 0, 0, 6000, 6000, ?, ?)`
    ).run('conv-3p-old', oldTurnAt, oldTurnAt);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
       VALUES (?, 1, 'cli', 'claude-opus-5-5', 'claude-opus-5-5', '3p', 20000, 0, 0, 0, 6000, 6000, ?, ?)`
    ).run('conv-3p-fresh', freshTurnAt, freshTurnAt);

    const stActive = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, now);
    const s5Act = stActive.summaries.find((s) => s.pool === '3p' && s.windowType === '5h');
    assert.equal(s5Act.latestAnchor, null);
    assert.equal(s5Act.cycleState, 'no_anchor_inferred');
    assert.equal(s5Act.cycleInferred, true);
    assert.equal(s5Act.cycleWindowStart, freshTurnAt);
    assert.equal(s5Act.cycleResetAt, freshTurnAt + 5 * HOUR_MS);
    assert.ok(s5Act.cycleSpendUsd >= 0.15 && s5Act.cycleSpendUsd < 0.35, `expected ~$0.20 spend, got ${s5Act.cycleSpendUsd}`);
    assert.ok(
      s5Act.projectedRemainingPct != null && s5Act.projectedRemainingPct > 80 && s5Act.projectedRemainingPct < 95,
      `expected inferred 5h ~90%, got ${s5Act.projectedRemainingPct}`
    );
    assert.equal(s5Act.cycles.length, 0, 'inferred zero-anchor 5h must not pollute archived L1 cycles');

    // 3. Verify Standard quota_ui & Mini UI both render the inferred 5h % (not coldStartNoAnchor)
    const webDir = resolve('sidecars/lens_panel/web/modules');
    const uiCtx = { console, window: {}, Date, Math, Number, String, Array, Object, Set, Map };
    uiCtx.window = uiCtx;
    vm.createContext(uiCtx);
    for (const f of ['i18n.js', 'format.js', 'mini_ui.js', 'quota_ui.js']) {
      vm.runInContext(readFileSync(join(webDir, f), 'utf8'), uiCtx, { filename: f });
    }
    const baseState = {
      viewportWidth: 320,
      accountId: DEFAULT_ACCOUNT_ID,
      query: {},
      config: { quotaDisplayMode: 'remaining', lang: 'zh' },
      uiState: { viewMode: 'mini', miniModules: ['quotaDualBars'] },
      quotaData: stActive,
      accountsState: {
        multiAccountActive: false,
        accounts: [{ id: DEFAULT_ACCOUNT_ID, name: 'Default', tier: 'pro', color: '#4eb88e', archivedAt: null }],
        activeAccounts: [{ id: DEFAULT_ACCOUNT_ID, name: 'Default', tier: 'pro', color: '#4eb88e', archivedAt: null }],
        activeBySource: { cli: DEFAULT_ACCOUNT_ID },
      },
      miniSummary: null,
      analytics: null,
    };
    const { t } = uiCtx.__AGY_LENS_MODULES__.i18n.createI18n({ state: baseState, normalizeLang: (x) => x });
    const fmt = uiCtx.__AGY_LENS_MODULES__.format.createFormatHelpers({ state: baseState, DEFAULT_CONFIG: baseState.config, t });
    const qUi = uiCtx.__AGY_LENS_MODULES__.quotaUi.createQuotaUi({
      state: baseState,
      t,
      fmt,
      isReadOnlyMode: () => false,
      getActiveAccountId: () => DEFAULT_ACCOUNT_ID,
      getAccountById: () => ({ id: DEFAULT_ACCOUNT_ID, name: 'Default', color: '#4eb88e' }),
      onRefresh: () => {},
    });
    const popHtml = qUi.buildQuotaDetailPopoverHtml('3p', true);
    assert.ok(popHtml.includes(t('quota.popInferredNoAnchorTag')), 'Standard popover must tag zero-anchor 5h as inferred (no snapshot)');
    assert.ok(!popHtml.includes(t('quotaEst.coldStartNoAnchor')), 'Standard popover must show inferred % instead of coldStartNoAnchor');
    const miniHtml = uiCtx.__AGY_LENS_MODULES__.miniUi.createMiniUi({
      state: baseState,
      t,
      fmt,
      isReadOnlyMode: () => false,
    }).renderMiniShell();
    assert.ok(miniHtml.includes(`~${Math.round(s5Act.projectedRemainingPct)}%`), 'Mini UI must render ~ prefix for zero-anchor inferred 5h %');
    assert.ok(miniHtml.includes(t('quota.popInferredNoAnchorTag')), 'Mini tooltip must qualify zero-anchor inferred 5h');
    const cardsEl = { innerHTML: '' };
    const qUiWithCards = uiCtx.__AGY_LENS_MODULES__.quotaUi.createQuotaUi({
      state: baseState,
      t,
      fmt,
      isReadOnlyMode: () => false,
      getActiveAccountId: () => DEFAULT_ACCOUNT_ID,
      getAccountById: () => ({ id: DEFAULT_ACCOUNT_ID, name: 'Default', color: '#4eb88e' }),
      onRefresh: () => {},
      els: { quotaCards: cardsEl },
    });
    if (typeof qUiWithCards.renderQuotaCards === 'function') {
      qUiWithCards.renderQuotaCards();
      assert.ok(cardsEl.innerHTML.includes(`~${s5Act.projectedRemainingPct.toFixed(1)}%`), 'Standard quota bar must show ~ prefix for zero-anchor inferred 5h');
    }

    // 4. Continuous >5h activity rolls forward cleanly: turns at now-6h and now-20m -> window starts at now-20m
    const contDir = mkdtempSync(join(tmpdir(), 'agy-lens-no-anchor-cont-'));
    try {
      const { db: cDb } = openTelemetryCacheDb(contDir);
      saveQuotaEstimationSettings(contDir, { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true });
      updateAccount(cDb, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 2 * DAY_MS);
      const tFirst = now - 6 * HOUR_MS;
      const tMid = now - 3 * HOUR_MS;
      const tSecondWin = now - 20 * 60_000;
      for (const [cid, ts] of [['c1', tFirst], ['c2', tMid], ['c3', tSecondWin]]) {
        insertGeminiTurn(cDb, ts, 500_000, 100_000, cid); // $3 each
      }
      const stCont = getQuotaStatus(cDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: contDir }, now);
      const s5Cont = stCont.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
      assert.equal(s5Cont.cycleState, 'no_anchor_inferred');
      assert.equal(s5Cont.cycleWindowStart, tSecondWin, 'continuous >5h chain must roll past [tFirst, tFirst+5h] to tSecondWin');
      assert.equal(s5Cont.cycleResetAt, tSecondWin + 5 * HOUR_MS);
      assert.ok(s5Cont.cycleSpendUsd > 2.5 && s5Cont.cycleSpendUsd < 3.5, `only second-window spend (~$3) should count, got ${s5Cont.cycleSpendUsd}`);
      cDb.close();
    } finally {
      rmSync(contDir, { recursive: true, force: true });
    }

    // 5. Real tier upgrade (pro -> ultra_20x at now-10m) enforces inferredFloorMs so pre-upgrade turns do NOT count
    updateAccount(db, { id: DEFAULT_ACCOUNT_ID, tier: 'ultra_20x' }, now - 10 * 60_000);
    const stUpgraded = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: dir }, now);
    const s5Up = stUpgraded.summaries.find((s) => s.pool === '3p' && s.windowType === '5h');
    assert.equal(s5Up.cycleState, 'no_data', 'pre-upgrade turns before tierChangedAt must not trigger post-upgrade inferred 5h');
    assert.equal(s5Up.projectedRemainingPct, null);

    // 6. Sol audit regressions:
    //    6a. Exact-5h boundary (now-6h and now-1h) & 45 turns spaced 3h apart agree between indexed and raw-turn paths
    const solDir = mkdtempSync(join(tmpdir(), 'agy-lens-sol-c11-'));
    try {
      const { db: sDb } = openTelemetryCacheDb(solDir);
      saveQuotaEstimationSettings(solDir, { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true });
      updateAccount(sDb, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 10 * DAY_MS);
      insertGeminiTurn(sDb, now - 6 * HOUR_MS, 500_000, 100_000, 'exact-5h-a');
      insertGeminiTurn(sDb, now - 1 * HOUR_MS, 500_000, 100_000, 'exact-5h-b');
      const stExact = getQuotaStatus(sDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: solDir }, now);
      const s5Exact = stExact.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
      assert.equal(s5Exact.cycleState, 'no_data', 'turns at now-6h and now-1h belong to expired [now-6h, now-1h] window in both indexed and raw paths');

      // 45 turns spaced 3h apart (133h < 7d): backward walk must not truncate at 40 steps
      const chainDir = mkdtempSync(join(tmpdir(), 'agy-lens-sol-45-'));
      try {
        const { db: chDb } = openTelemetryCacheDb(chainDir);
        saveQuotaEstimationSettings(chainDir, { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true });
        updateAccount(chDb, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 10 * DAY_MS);
        for (let k = 0; k < 45; k++) {
          insertGeminiTurn(chDb, now - HOUR_MS - k * 3 * HOUR_MS, 500_000, 100_000, `ch-${k}`);
        }
        const st45 = getQuotaStatus(chDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: chainDir }, now);
        const s545 = st45.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
        assert.equal(s545.cycleState, 'no_anchor_inferred');
        assert.equal(s545.cycleWindowStart, now - HOUR_MS, '45 turns spaced 3h apart must land on now-1h window start (not truncated at step 40)');
        assert.ok(s545.cycleSpendUsd > 2.5 && s545.cycleSpendUsd < 3.5, `only latest single $3 turn should count, got ${s545.cycleSpendUsd}`);
        chDb.close();
      } finally {
        rmSync(chainDir, { recursive: true, force: true });
      }

      // 6b. Multi-account: NULL completed_at_ms turn with valid created_at_ms is detected by firstTurnAfter,
      //     AND account=all byAccount matches named-account awaiting_activity + CLI status --json maps remainingPct=100
      const maDir = mkdtempSync(join(tmpdir(), 'agy-lens-sol-ma-'));
      try {
        const { db: maDb } = openTelemetryCacheDb(maDir);
        saveQuotaEstimationSettings(maDir, { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true });
        updateAccount(maDb, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 5 * DAY_MS);
        const acc2 = createAccount(maDb, { name: 'PeerPro', tier: 'pro' }, now - 5 * DAY_MS).account;
        addAccountSwitch(maDb, { accountId: DEFAULT_ACCOUNT_ID, source: 'cli', effectiveFromMs: now - 4 * DAY_MS }, now - 4 * DAY_MS);
        addQuotaAnchor(maDb, { accountId: DEFAULT_ACCOUNT_ID, pool: '3p', windowType: '7d', capturedAt: now - 2 * HOUR_MS, remainingPct: 90, resetAt: now + 2 * DAY_MS }, now - 2 * HOUR_MS);
        addQuotaAnchor(maDb, { accountId: acc2.id, pool: '3p', windowType: '7d', capturedAt: now - 2 * HOUR_MS, remainingPct: 80, resetAt: now + 2 * DAY_MS }, now - 2 * HOUR_MS);
        // Insert a recent Gemini turn with completed_at_ms = NULL and created_at_ms = now - 30m on DEFAULT_ACCOUNT_ID
        maDb.prepare(
          `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
           VALUES ('null-comp', 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 500000, 0, 0, 0, 100000, 100000, ?, NULL)`
        ).run(now - 30 * 60_000);
        addQuotaAnchor(maDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: now - 2 * HOUR_MS, remainingPct: 95, resetAt: now + 2 * DAY_MS }, now - 2 * HOUR_MS);

        const stNamed = getQuotaStatus(maDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: maDir }, now);
        const stAll = getQuotaStatus(maDb, pricing, { accountId: 'all', dataDir: maDir }, now);
        const g5Named = stNamed.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
        assert.equal(g5Named.cycleState, 'no_anchor_inferred', 'NULL completed_at_ms turn with valid created_at_ms must trigger no_anchor_inferred, not awaiting_activity');
        assert.ok(g5Named.cycleSpendUsd > 2.5 && g5Named.cycleSpendUsd < 3.5);

        const p5Named = stNamed.summaries.find((s) => s.pool === '3p' && s.windowType === '5h');
        const p5InAll = stAll.byAccount.find((e) => e.account.id === DEFAULT_ACCOUNT_ID).summaries.find((s) => s.pool === '3p' && s.windowType === '5h');
        assert.equal(p5Named.cycleState, 'awaiting_activity');
        assert.equal(p5InAll.cycleState, 'awaiting_activity', 'account=all byAccount must match named-account awaiting_activity');
        assert.equal(p5InAll.coupling?.limitingWindow, p5Named.coupling?.limitingWindow);

        // CLI status --json maps non-expired awaiting_activity 5h to remainingPct=100 while keeping projectedRemainingPct=null
        maDb.close();
        const cliBin = resolve('bin/agy-lens.mjs');
        const cliEnv = { ...process.env, HOME: maDir };
        const cliJson = JSON.parse(
          execFileSync(process.execPath, [cliBin, 'status', '--data-dir', maDir, '--account', DEFAULT_ACCOUNT_ID, '--json'], {
            env: cliEnv,
            encoding: 'utf8',
          })
        );
        const q53p = cliJson.quota5h.find((x) => x.pool === '3p');
        assert.equal(q53p.cycleState, 'awaiting_activity');
        assert.equal(q53p.remainingPct, 100);
        assert.equal(q53p.projectedRemainingPct, null);

        // Raw turnsFn path also honors completed_at_ms = NULL with valid created_at_ms
        const rawNullTurn = {
          canonical_model_id: 'gemini-4-neon',
          raw_model_id: 'gemini-4-neon',
          pool: 'gemini',
          uncached_in: 500_000,
          cache_read: 0,
          cache_create: 0,
          thinking_out: 0,
          visible_out: 100_000,
          total_out: 100_000,
          created_at_ms: now - 30 * 60_000,
          completed_at_ms: null,
        };
        const rawSum = computeSummaryForPair(null, pricing, 'gemini', '5h', [], now, {
          allowNoAnchor5hInference: true,
          turnsFn: (_p, s, e) => (rawNullTurn.created_at_ms > s && rawNullTurn.created_at_ms <= e ? [rawNullTurn] : []),
        });
        assert.equal(rawSum.cycleState, 'no_anchor_inferred', 'raw turnsFn path must fall back to created_at_ms when completed_at_ms is NULL');
        assert.ok(rawSum.cycleSpendUsd > 2.5 && rawSum.cycleSpendUsd < 3.5);
      } finally {
        rmSync(maDir, { recursive: true, force: true });
      }

      // 7. dot audit regressions on 6793a90:
      //    7a. Single-account mode (multiAccountActive=false) counts recent completed_at_ms=NULL turn via created_at_ms
      const saNullDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot-sa-null-'));
      try {
        const { db: saDb } = openTelemetryCacheDb(saNullDir);
        saveQuotaEstimationSettings(saNullDir, { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true });
        updateAccount(saDb, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 5 * DAY_MS);
        addQuotaAnchor(saDb, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: now - 2 * HOUR_MS, remainingPct: 95, resetAt: now + 2 * DAY_MS }, now - 2 * HOUR_MS);
        saDb.prepare(
          `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
           VALUES ('sa-null-comp', 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 500000, 0, 0, 0, 100000, 100000, ?, NULL)`
        ).run(now - 30 * 60_000);
        const stSaNull = getQuotaStatus(saDb, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: saNullDir }, now);
        assert.equal(stSaNull.multiAccountActive, false);
        const g5Sa = stSaNull.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
        assert.equal(g5Sa.cycleState, 'no_anchor_inferred', 'single-account mode must detect NULL completed_at_ms turn via created_at_ms');
        assert.ok(g5Sa.cycleSpendUsd > 2.5 && g5Sa.cycleSpendUsd < 3.5);
        assert.ok(g5Sa.projectedRemainingPct != null && g5Sa.projectedRemainingPct > 84 && g5Sa.projectedRemainingPct < 92, `expected ~88% remaining, got ${g5Sa.projectedRemainingPct}`);
        saDb.close();
      } finally {
        rmSync(saNullDir, { recursive: true, force: true });
      }

      //    7b. Continuous activity >7 days (every 30m for 8d, no >=5h idle gap, no 5h anchors):
      //        must mark cycleState='no_anchor_uncertain' with null resetAt and null projectedRemainingPct
      //        (no drifting countdown, no upward-jumping % on +1m refresh, and never falsely awaiting_activity 100%).
      const cont8dDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot-8d-'));
      try {
        const { db: c8Db } = openTelemetryCacheDb(cont8dDir);
        saveQuotaEstimationSettings(cont8dDir, { mode: 'hierarchical', useHistory: true, useCrossWindow: true, useCrossAccount: false, useTierPriors: true });
        updateAccount(c8Db, { id: DEFAULT_ACCOUNT_ID, tier: 'pro' }, now - 10 * DAY_MS);
        addQuotaAnchor(c8Db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', capturedAt: now - 2 * HOUR_MS, remainingPct: 70, resetAt: now + 2 * DAY_MS }, now - 2 * HOUR_MS);
        const insTurn = c8Db.prepare(
          `INSERT INTO turns (conversation_id, step_idx, source, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, created_at_ms, completed_at_ms)
           VALUES (?, 1, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'gemini', 200000, 0, 0, 0, 40000, 40000, ?, ?)`
        );
        const rawTurns8d = [];
        c8Db.exec('BEGIN');
        for (let step = 1; step <= 8 * 48; step++) {
          const ts = now - step * 30 * 60_000;
          insTurn.run(`c8-${step}`, ts, ts);
          rawTurns8d.push({
            canonical_model_id: 'gemini-4-neon',
            raw_model_id: 'gemini-4-neon',
            pool: 'gemini',
            uncached_in: 200_000,
            cache_read: 0,
            cache_create: 0,
            thinking_out: 0,
            visible_out: 40_000,
            total_out: 40_000,
            created_at_ms: ts,
            completed_at_ms: ts,
          });
        }
        c8Db.exec('COMMIT');
        rawTurns8d.reverse();

        for (const tCheck of [now, now + 60_000]) {
          const st8d = getQuotaStatus(c8Db, pricing, { accountId: DEFAULT_ACCOUNT_ID, dataDir: cont8dDir }, tCheck);
          const s58d = st8d.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
          assert.equal(s58d.cycleState, 'no_anchor_uncertain', 'unbounded >7d continuous usage must be no_anchor_uncertain');
          assert.equal(s58d.cycleResetAt, null, 'unbounded >7d continuous usage must not fabricate a drifting countdown');
          assert.equal(s58d.projectedRemainingPct, null, 'unbounded >7d continuous usage must not emit drifting remaining %');
        }
        const raw8d = computeSummaryForPair(null, pricing, 'gemini', '5h', [], now, {
          allowNoAnchor5hInference: true,
          turnsFn: (_p, s, e) => rawTurns8d.filter((tr) => tr.completed_at_ms > s && tr.completed_at_ms <= e),
        });
        assert.equal(raw8d.cycleState, 'no_anchor_uncertain', 'raw turnsFn path must also mark unbounded >7d continuous chain as no_anchor_uncertain');
        assert.equal(raw8d.cycleResetAt, null);
        c8Db.close();
      } finally {
        rmSync(cont8dDir, { recursive: true, force: true });
      }
      sDb.close();
    } finally {
      rmSync(solDir, { recursive: true, force: true });
    }

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const legacy of [false, true]) {
  test(`Pro first snapshots 85s before creation survive until a real upgrade (legacy=${legacy})`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-lens-first-snap-'));
    const { db } = openTelemetryCacheDb(dir);
    try {
      const now = Date.parse('2026-12-05T08:00:00Z');
      const { account } = createAccount(db, {
        name: 'Pro', tier: 'pro', tierChangedAt: legacy ? now : undefined,
      }, now);
      assert.equal(account.tierChangedAt, legacy ? now : null);
      const accountId = account.id;
      addAccountSwitch(db, { accountId, source: 'cli', effectiveFromMs: now }, now);
      for (const windowType of ['5h', '7d']) {
        addQuotaAnchor(db, {
          accountId, pool: 'gemini', windowType, capturedAt: now - 85_000, remainingPct: 90,
          resetAt: now + (windowType === '5h' ? 4 * HOUR_MS : 6 * DAY_MS),
        }, now);
      }
      insertGeminiTurn(db, now + 30_000, 250_000, 50_000);
      const summaries = () => getQuotaStatus(db, loadPricingState(dir), { accountId, dataDir: dir }, now + 60_000)
        .summaries.filter((s) => s.pool === 'gemini');
      const initial = summaries();
      assert.equal(initial.length, 2);
      for (const s of initial) {
        assert.equal(s.hierarchical.cutoffSuppressed, false);
        assert.ok(s.projectedRemainingPct > 0 && s.projectedRemainingPct < 90);
      }
      updateAccount(db, { id: accountId, tier: 'ultra_20x' }, now + 45_000);
      for (const s of summaries()) {
        assert.equal(s.hierarchical.cutoffSuppressed, true);
        assert.equal(s.projectedRemainingPct, null);
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
