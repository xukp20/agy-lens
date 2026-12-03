/**
 * Unit & integration tests for C7: Collapsed Hierarchical Log-Space Quota Estimator.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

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
import { addQuotaAnchor, addQuotaGlobalReset, getQuotaStatus } from '../sidecars/lens_panel/lib/quota.mjs';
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

test('C7: null-safety for free / pro_trial / ultra_20x.3p never fabricates USD', () => {
  const nowMs = Date.parse('2026-12-03T12:00:00Z');
  for (const [tier, pool] of [
    ['free', 'gemini'],
    ['free', '3p'],
    ['pro_trial', 'gemini'],
    ['pro_trial', '3p'],
    ['ultra_20x', '3p'],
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
    const acc2 = createAccount(db, { name: 'ProPeer', tier: 'pro', tierChangedAt: pStart - HOUR_MS }, pStart - HOUR_MS).account;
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
    // Default legacy mode (no dataDir vs with default dataDir)
    const legacyNoDir = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID }, nowMs);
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
    // 3p on pro has cold-start tier prior (no measured data) -> isColdStartPriorOnly = true
    const h3p7d = hierOut.summaries.find((s) => s.pool === '3p' && s.windowType === '7d');
    assert.equal(h3p7d.estimation.hierarchical.isColdStartPriorOnly, true);
    assert.equal(h3p7d.estimation.estimatedPoolUsd, 6);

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
