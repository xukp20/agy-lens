import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ensureAccountSchema, listAccountsState, listAccountSwitchesPage,
} from '../sidecars/lens_panel/lib/accounts.mjs';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import {
  getQuotaCalibrationDetail, getQuotaStatus, listGlobalResetsPage, listQuotaAnchorsPage,
} from '../sidecars/lens_panel/lib/quota.mjs';
import { computeQuotaPacing, rankRecommendedAccounts } from '../sidecars/lens_panel/lib/quota_pacing.mjs';

const MIN = 60000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 1);
const pricing = loadPricingState('/tmp/agy-lens-test-nonexistent-dir');

function database(t) {
  const { db } = openTelemetryCacheDb('', { readOnly: true, forceEphemeralMemory: true });
  t.after(() => db.close());
  return db;
}

function replay(windowType, samples, resetAt, precisionStep = 1) {
  const anchors = [];
  return samples.map(([minute, remainingPct]) => {
    const capturedAt = NOW + minute * MIN;
    const latestAnchor = { id: anchors.length + 1, capturedAt, remainingPct, precisionStep };
    anchors.unshift(latestAnchor);
    const summary = {
      windowType, cycleState: 'active', latestAnchor, currentCycleAnchors: [...anchors],
      cycleResetLo: resetAt - MIN, cycleResetHi: resetAt + MIN,
    };
    return computeQuotaPacing(summary, capturedAt);
  });
}

test('walk forward through cold start, steady burn, reset overlap, surplus and depletion', () => {
  const samples = [[0, 90], [15, 70], [30, 50], [45, 30], [60, 10], [75, 0]];
  const trace = replay('5h', samples, NOW + 3 * HOUR);
  assert.deepEqual(trace.map((p) => p.status),
    ['uncertain', 'uncertain', 'ahead', 'ahead', 'ahead', 'exhausted']);
  assert.equal(trace[0].etaRange, null);
  assert.equal(trace.at(-1).etaRange, null);
  for (const p of trace.slice(2, -1)) {
    assert.deepEqual(Object.keys(p).sort(), ['etaRange', 'limitingWindow', 'reason', 'status']);
    assert.equal(p.limitingWindow, '5h');
    const target = NOW + 67.5 * MIN;
    assert.ok(p.etaRange[0] <= target && p.etaRange[1] >= target);
  }
  assert.equal(replay('5h', samples, NOW + 68 * MIN)[2].status, 'on-track');
  assert.equal(replay('5h', samples, NOW + 50 * MIN)[2].status, 'surplus-expiring');
  const week = replay('7d', [[0, 85], [360, 80], [719, 75], [720, 74], [1440, 74]], NOW + 36 * HOUR);
  assert.deepEqual(week.map((p) => p.status),
    ['uncertain', 'uncertain', 'uncertain', 'surplus-expiring', 'uncertain']);
  assert.equal(week.at(-1).etaRange, null, 'overnight idle');
  assert.equal(week[3].limitingWindow, '7d');
});

test('short bursts, one-off drops, sub-step noise and flat cycles withhold ETA', () => {
  for (const samples of [
    [[0, 99], [2, 70], [4, 40]],
    [[0, 99], [30, 90], [32, 60]],
    [[0, 99], [15, 99], [30, 40]],
    [[0, 80], [15, 80], [30, 80]],
    [[0, 80], [15, 79.2], [30, 78.5]],
  ]) {
    assert.equal(replay('5h', samples, NOW + 4 * HOUR).at(-1).etaRange, null);
  }
  assert.equal(replay('7d', [[0, 99], [720, 90], [839, 70]], NOW + 72 * HOUR).at(-1).etaRange, null);
  assert.ok(replay('5h', [[0, 90], [15, 89.99], [30, 89.98]], NOW + HOUR, 0.01)[2].etaRange);
});

test('mixed precision cannot turn rounding noise into an ETA', () => {
  const anchors = [80, 79.9, 79.89].map((remainingPct, i) => ({
    capturedAt: NOW - (2 - i) * 15 * MIN, remainingPct, precisionStep: [1, 0.1, 0.01][i],
  }));
  const summary = {
    windowType: '5h', latestAnchor: anchors.at(-1), currentCycleAnchors: anchors,
    cycleResetAt: NOW + HOUR,
  };
  const pacing = computeQuotaPacing(summary, NOW);
  assert.equal(pacing.status, 'uncertain');
  assert.equal(pacing.etaRange, null);

  // A real decline still yields bounds accounting for the coarsest reading.
  anchors[0].remainingPct = 90;
  anchors[1].remainingPct = 85;
  const mixed = computeQuotaPacing(summary, NOW);
  assert.ok(mixed.etaRange);
  const coarse = anchors.map((a) => ({ ...a, precisionStep: 1 }));
  assert.deepEqual(mixed, computeQuotaPacing({
    ...summary, latestAnchor: coarse.at(-1), currentCycleAnchors: coarse,
  }, NOW));
});

test('superseded and pre-cutoff readings do not widen pacing precision', () => {
  const anchors = [80, 79.90, 79.80].map((remainingPct, i) => ({
    id: i + 2, capturedAt: NOW - (2 - i) * 15 * MIN, remainingPct, precisionStep: 0.01,
  }));
  const summary = {
    windowType: '5h', latestAnchor: anchors.at(-1), currentCycleAnchors: anchors,
    cycleResetAt: NOW + HOUR,
  };
  const expected = computeQuotaPacing(summary, NOW);
  assert.equal(expected.status, 'surplus-expiring');
  assert.ok(expected.etaRange);
  const coarse = { ...anchors[0], id: 1, precisionStep: 1 };
  const corrected = {
    ...summary, currentCycleAnchors: [coarse, ...anchors], estimation: { precisionStepPct: 1 },
  };
  assert.deepEqual(computeQuotaPacing(corrected, NOW), expected);
  coarse.capturedAt -= MIN;
  corrected.hierarchical = { cutoffMs: anchors[0].capturedAt };
  assert.deepEqual(computeQuotaPacing(corrected, NOW), expected);
});

test('dense cycle selection matches explicit pairwise medians including the 2h gap cutoff', () => {
  for (const n of [307, 309]) {
    const anchors = Array.from({ length: n }, (_, i) => ({
      capturedAt: NOW - (n - 1 - i) * 7 * MIN,
      remainingPct: 95 - 0.05 * i - i * i * 0.0001,
      precisionStep: 0.01,
    }));
    const rates = [];
    for (const a of anchors) {
      for (const b of anchors) {
        const span = b.capturedAt - a.capturedAt;
        if (span >= 2 * HOUR) rates.push((a.remainingPct - b.remainingPct) * HOUR / span);
      }
    }
    rates.sort((a, b) => a - b);
    const rate = (rates[Math.floor(rates.length / 2)] + rates[Math.floor((rates.length - 1) / 2)]) / 2;
    const result = computeQuotaPacing({
      windowType: '7d', latestAnchor: anchors.at(-1), currentCycleAnchors: anchors, cycleResetAt: NOW + HOUR,
    }, NOW);
    const rem = anchors.at(-1).remainingPct;
    const error = 0.01 / (anchors[0].remainingPct - rem);
    assert.deepEqual(result.etaRange, [
      Math.floor(NOW + (rem - 0.005) * HOUR / (rate * (1 + error))),
      Math.ceil(NOW + (rem + 0.005) * HOUR / (rate * (1 - error))),
    ]);
  }
});

test('pairwise median uses time order, ignores duplicate corrections and never needs calibration', () => {
  const anchors = [90, 80, 70, 60, 50].map((remainingPct, i) => ({
    id: i + 1, capturedAt: NOW - (4 - i) * 15 * MIN, remainingPct, precisionStep: 0.1,
  }));
  const summary = {
    windowType: '5h', latestAnchor: anchors[4], currentCycleAnchors: anchors,
    cycleResetAt: NOW + 2 * HOUR,
  };
  const base = computeQuotaPacing(summary, NOW);
  assert.equal(base.status, 'ahead');
  const noisy = [anchors[3], { ...anchors[2], remainingPct: 75 }, anchors[4], anchors[1],
    { ...anchors[3], id: 0, remainingPct: 5 }, anchors[0]];
  assert.deepEqual(computeQuotaPacing({
    ...summary, currentCycleAnchors: noisy, estimation: { estimatedPoolUsd: 0.01 },
  }, NOW), base);
  assert.equal(noisy[0].id, 4);
  for (const flags of [
    { cycleExpired: true }, { stale: true }, { latestAnchor: null }, { cycleResetAt: null },
    { cycleResetAt: NOW }, { cycleState: 'no_anchor_uncertain' }, { resetConflict: true },
    { hierarchical: { cutoffSuppressed: true } }, { hierarchical: { bootstrapRejected: true } },
    { hierarchical: { cutoffMs: NOW - 15 * MIN } },
  ]) {
    const p = computeQuotaPacing({ ...summary, ...flags }, NOW);
    assert.equal(p.status, 'uncertain');
    assert.equal(p.etaRange, null);
  }
});

function entry(id, r5, r7, tier = 'pro', pool = 'gemini') {
  return {
    account: { id, tier },
    summaries: ['5h', '7d'].map((windowType, i) => ({
      pool, windowType, cycleState: 'active', projectedRemainingPct: i ? r7 : r5,
    })),
  };
}

const rank = (...entries) => rankRecommendedAccounts(entries, { nowMs: NOW });

test('either zero vetoes a recommendation, including against 30/30 and across independent pools', () => {
  const usable = entry('usable', 30, 30);
  const weeklyZero = entry('weeklyZero', 99, 0);
  weeklyZero.summaries.push(...entry('weeklyZero', 80, 50, 'pro', '3p').summaries);
  const archived = entry('old', 100, 100);
  archived.account.archivedAt = NOW;
  const result = rank(weeklyZero, archived, entry('shortZero', 0, 99), usable);
  assert.equal(result.bestGeminiId, 'usable');
  assert.equal(result.best3pId, 'weeklyZero');
  assert.equal(result.byPool.gemini.accountId, result.bestGeminiId);
  assert.equal(result.byPool['3p'].accountId, result.best3pId);
  assert.equal(rank(entry('reserve', 10, 100)).bestGeminiId, '');
  assert.equal(rank(entry('unknown', null, 100)).bestGeminiId, '');
  for (const patch of [
    { latestAnchor: { remainingPct: 0 } }, { cycleExpired: true }, { stale: true },
    { cycleResetAt: NOW - MIN }, { latestAnchor: { capturedAt: NOW - 6 * HOUR } },
    { hierarchical: { cutoffSuppressed: true } }, { cycleState: 'no_data' },
  ]) {
    const invalid = entry('unsafe', 95, 95);
    Object.assign(invalid.summaries[0], patch);
    assert.equal(rank(invalid, usable).bestGeminiId, 'usable');
  }
});

test('rank on a common basis, with a 15% band for credible expiring surplus', () => {
  const a = entry('a', 40, 60);
  const b = entry('b', 80, 35, 'ultra_5x');
  assert.equal(rank(a, b).bestGeminiId, '');
  b.account.tier = 'pro';
  assert.equal(rank(b, a).bestGeminiId, 'a');
  assert.equal(rank(a, entry('tie', 40, 40)).bestGeminiId, '');
  for (const e of [a, b]) {
    e.summaries[0].estimation = { estimatedPoolUsd: 50 };
    e.summaries[1].estimation = { estimatedPoolUsd: 100 };
  }
  b.account.tier = 'ultra_5x';
  assert.equal(rank(a, b).bestGeminiId, 'b'); // min(20, 60) vs min(40, 35)
  const surplus = (minutes) => ({
    cycleResetAt: NOW + minutes * MIN,
    pacing: { status: 'surplus-expiring', etaRange: [NOW + 2 * HOUR, NOW + 3 * HOUR] },
  });
  Object.assign(a.summaries[0], surplus(20));
  Object.assign(b.summaries[0], surplus(40));
  assert.equal(rank(a, b).bestGeminiId, 'b');
  a.summaries[0].projectedRemainingPct = 59.5;
  assert.equal(rank(b, a).bestGeminiId, 'a');
  a.summaries[0].pacing.etaRange = null;
  assert.equal(rank(a, b).bestGeminiId, 'b');
});

function anchorWriter(db) {
  const stmt = db.prepare(`INSERT INTO quota_anchors
    (pool, window_type, account_id, captured_at, remaining_pct, precision_step,
     reset_at, reset_source, origin_machine_id, created_at)
    VALUES (?, ?, ?, ?, ?, 0.1, ?, 'explicit', ?, ?)`);
  return (time, pct, reset, { pool = 'gemini', win = '5h', account = 'default', origin = '' } = {}) =>
    stmt.run(pool, win, account, time, pct, reset, origin, time).lastInsertRowid;
}

function assertCompactView(view, full) {
  assert.equal(view.anchorsCount, full.anchors.length);
  assert.equal(view.globalResetsCount, view.counts.globalResets);
  assert.equal(view.summaries.length, full.summaries.length);
  for (const [i, s] of view.summaries.entries()) {
    const expected = full.summaries[i];
    const check = (actual, source, keys) => {
      for (const key of keys) assert.deepEqual(actual?.[key], source?.[key], key);
    };
    for (const key of ['cycles', 'currentCycleAnchors', 'olderCycleAnchors']) assert.ok(!(key in s));
    check(s, expected, [
      'pool', 'windowType', 'latestAnchor', 'pacing', 'projectedRemainingPct', 'cycleState',
      'cycleExpired', 'cycleInferred', 'cycleWindowStart', 'cycleResetAt', 'officialResetAt',
      'cycleResetEarliest', 'cycleResetLatest', 'resetConflict', 'inheritableResetAt',
      'cycleSpendUsd', 'spendSinceLastUsd', 'evenUsePaceRatio',
    ]);
    check(s.previousCycleEstimation, expected.previousCycleEstimation,
      ['estimatedPoolUsd', 'cycleWindowStart', 'cycleResetAt']);
    check(s.coupling, expected.coupling, ['ratio', 'source', 'pairCount', 'derived5hPoolUsd', 'limitingWindow']);
    check(s.estimation, expected.estimation, ['status', 'originBootstrap', 'derivedFrom7d',
      'segmentsUsed', 'estimatedPoolUsd', 'ciLowUsd', 'ciHighUsd', 'impliedRemainingUsd']);
    check(s.hierarchical, expected.hierarchical, ['tier', 'poolUsd', 'isColdStartPriorOnly',
      'bootstrapRejected', 'cutoffSuppressed', 'pricingMismatch', 'crossWindowDirection']);
    assert.equal(s.hierarchical.breakdown.length, expected.hierarchical.breakdown.length);
    for (const [j, layer] of s.hierarchical.breakdown.entries()) {
      const original = expected.hierarchical.breakdown[j];
      assert.equal(layer.layer, original.layer);
      assert.equal(layer.detail?.direction, original.detail?.direction);
      if (!view.account) {
        check(layer, original, ['sharePct', 'poolUsd']);
        check(layer.detail, original.detail, ['cyclesUsed', 'accountsCount', 'sourcePoolUsd', 'ratio7dTo5h']);
      }
    }
    assert.equal(s.estimation.hierarchical, undefined);
    assert.equal(s.estimation.calibration?.subsets, undefined);
    if (!view.account) {
      check(s.estimation, expected.estimation,
        ['cycleOriginRefPoolUsd', 'totalDeltaPct', 'windowSpendUsd', 'modelMix', 'mixedModelWarning']);
      check(s.estimation.calibration, expected.estimation.calibration,
        ['activeSubset', 'recommendedSubset', 'mode', 'segmentsCount', 'activeFactors']);
      check(s.estimation.legacyEstimate, expected.estimation.legacyEstimate,
        ['estimatedPoolUsd', 'ciLowUsd', 'ciHighUsd']);
    }
  }
}

test('6,000 anchors stay compact while current metrics and on-demand subsets match full results', (t) => {
  const db = database(t);
  const insert = anchorWriter(db);
  for (let i = 0; i < 6000; i++) {
    const end = NOW + HOUR - Math.floor((5999 - i) / 100) * 5 * HOUR;
    insert(end - HOUR - (99 - i % 100) * 2 * MIN, 100 - (i % 100) / 2, end);
  }
  const turn = db.prepare(`INSERT INTO turns
    (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, pool, uncached_in)
    VALUES ('active', ?, 'cli', ?, 'gemini-4-neon', 'gemini', 100000)`);
  for (let i = 0; i < 99; i++) turn.run(i, NOW - i * 2 * MIN);
  db.prepare('INSERT INTO quota_global_resets (reset_at, created_at) VALUES (?, ?)').run(NOW - 400 * HOUR, NOW);
  const opts = { estimationSettings: { mode: 'hierarchical' } };
  const full = getQuotaStatus(db, pricing, opts, NOW);
  const small = getQuotaStatus(db, pricing, { ...opts, compact: true }, NOW);
  const bytes = Buffer.byteLength(JSON.stringify(small));
  t.diagnostic(`6,000 anchors: ${bytes} bytes compact`);
  assert.ok(bytes < 40000);
  assert.equal(full.anchors.length, 6000);
  assert.equal(full.summaries[0].currentCycleAnchors.length, 100);
  assert.equal(full.summaries[0].olderCycleAnchors.length, 5900);
  assert.deepEqual(small.counts, { anchors: 6000, globalResets: 1, cycles: 60 });
  assert.equal('anchors' in small || 'globalResets' in small, false);
  assert.deepEqual(small.recommendation, full.recommendation);
  assertCompactView(small, full);
  const detail = getQuotaCalibrationDetail(db, pricing,
    { ...opts, compact: true, pool: 'gemini', windowType: '5h' }, NOW);
  assert.ok(detail.subsets.base.segmentFits.length > 0);
  assert.deepEqual(detail, full.summaries[0].estimation.calibration);
});

test('four hierarchical accounts with 6,000 anchors and an active sync peer fit in 40 KB', (t) => {
  const db = database(t);
  db.prepare("INSERT INTO sync_peers(machine_id, ignored, last_heartbeat_at) VALUES ('peer', 0, ?)").run(NOW);
  const insert = anchorWriter(db);
  const turn = db.prepare(`INSERT INTO turns
    (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, pool, uncached_in)
    VALUES (?, ?, 'cli', ?, 'gemini-4-neon', ?, 100000)`);
  for (const account of ['default', 'second', 'third', 'fourth']) {
    if (account !== 'default') {
      db.prepare('INSERT INTO accounts (id, name, created_at) VALUES (?, ?, 1)').run(account, account);
    }
    db.prepare('INSERT INTO conversation_account_overrides VALUES (?, ?, 1)').run(account, account);
    let step = 0;
    for (const pool of ['gemini', '3p']) {
      for (const win of ['5h', '7d']) {
        const duration = (win === '5h' ? 5 : 168) * HOUR;
        const gap = win === '5h' ? 3 * MIN : 2 * HOUR;
        for (let cycle = 0; cycle < 5; cycle++) {
          const last = NOW - cycle * duration;
          for (let i = 0; i < 75; i++) {
            const time = last - i * gap;
            insert(time, 50 + i / 2, last + HOUR, { account, pool, win });
            if (i < 74) turn.run(account, step++, time, pool);
          }
        }
      }
    }
  }
  db.exec("UPDATE accounts SET tier = 'pro'");
  const opts = { estimationSettings: { mode: 'hierarchical' } };
  const full = getQuotaStatus(db, pricing, opts, NOW);
  const small = getQuotaStatus(db, pricing, { ...opts, compact: true }, NOW);
  const bytes = Buffer.byteLength(JSON.stringify(small));
  t.diagnostic(`4 accounts, 6,000 anchors, 1 active peer: ${bytes} bytes compact`);
  assert.equal(small.syncMeta.activePeerCount, 1);
  assert.equal(small.syncMeta.quotaDeviceScope, 'all_devices');
  assert.equal(small.byAccount[0].summaries[0].syncSpendSplit.calibrationComplete, true);
  assert.ok(bytes < 40000, `${bytes} bytes`);
  assert.equal(small.byAccount.length, 4);
  assert.equal(small.byAccount.reduce((n, view) => n + view.counts.anchors, 0), 6000);
  assert.deepEqual(small.recommendation, full.recommendation);
  assertCompactView(small, full);
  for (const [i, view] of small.byAccount.entries()) {
    assert.equal(view.summaries.length, 4);
    assert.equal(view.account.id, full.byAccount[i].account.id);
    assert.ok(view.summaries.every((s) => s.latestAnchor && s.hierarchical.breakdown.length));
    assertCompactView(view, full.byAccount[i]);
  }
});

test('healthy single account reports single_account with no recommended IDs', (t) => {
  const db = database(t);
  const insert = anchorWriter(db);
  insert(NOW, 50, NOW + HOUR);
  insert(NOW, 50, NOW + 24 * HOUR, { win: '7d' });
  const status = getQuotaStatus(db, pricing, { compact: true }, NOW);
  assert.equal(status.byAccount, null);
  assert.deepEqual(status.recommendation, { reason: 'single_account', bestGeminiId: null, best3pId: null });
});

test('a window filter does not hide a weekly veto, and both account projections retain pacing', (t) => {
  const db = database(t);
  db.exec("INSERT INTO accounts (id, name, created_at) VALUES ('other', 'Other', 1)");
  const insert = anchorWriter(db);
  for (const account of ['default', 'other']) {
    const pct = account === 'default' ? 90 : 30;
    insert(NOW, account === 'default' ? 0 : 30, NOW + 24 * HOUR, { win: '7d', account });
    for (let i = 0; i < 3; i++) insert(NOW - i * 15 * MIN, pct + i * 5, NOW + HOUR, { account });
  }
  for (const compact of [false, true]) {
    const result = getQuotaStatus(db, pricing, { compact, windowType: '5h', pool: 'gemini' }, NOW);
    assert.equal(result.recommendation.bestGeminiId, 'other');
    const primary = result.byAccount.find((e) => e.account.id === result.primaryAccountId);
    if (compact) assert.partialDeepStrictEqual(result.summaries, primary.summaries);
    else assert.deepEqual(result.summaries, primary.summaries);
    for (const view of result.byAccount) {
      assert.equal(view.summaries.length, 1);
      assert.ok(view.summaries[0].pacing.etaRange);
      assert.equal('anchors' in view, !compact);
      if (compact) assert.equal(view.counts.anchors, 3);
    }
    const single = getQuotaStatus(db, pricing, { compact, accountId: 'other' }, NOW);
    assert.equal(single.byAccount, null);
    assert.deepEqual(single.summaries[0].pacing, result.byAccount.find((e) => e.account.id === 'other').summaries[0].pacing);
  }
});

test('remote anchor inherits a reset across page boundaries with the same provenance as full status', (t) => {
  const db = database(t);
  db.exec("INSERT INTO sync_peers(machine_id, display_name) VALUES ('peer', 'Laptop')");
  const insert = anchorWriter(db);
  insert(NOW - 30 * MIN, 90, NOW + HOUR);
  insert(NOW, 75, null, { origin: 'peer' });
  const opts = { accountId: 'default', localMachineId: 'local', limit: 1 };
  const full = getQuotaStatus(db, pricing, opts, NOW);
  const first = listQuotaAnchorsPage(db, opts, NOW);
  assert.equal(full.anchors[0].effectiveResetAt, NOW + HOUR);
  assert.equal(full.anchors[0].resetSource, 'inherited');
  assert.equal(full.anchors[0].isRemoteOrigin, true);
  assert.equal(full.anchors[0].originDisplayName, 'Laptop');
  assert.deepEqual(first.items, full.anchors.slice(0, 1));
  const second = listQuotaAnchorsPage(db, { ...opts, cursor: first.nextCursor }, NOW);
  assert.deepEqual(second.items, full.anchors.slice(1));

  // An intervening official reset invalidates the older explicit reset. Infer from the next turn.
  db.prepare('INSERT INTO quota_global_resets(reset_at, created_at) VALUES (?, ?)').run(NOW - 20 * MIN, NOW);
  db.prepare(`INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, pool)
    VALUES ('rollover', 1, 'cli', ?, 'gemini-4-neon', 'gemini')`).run(NOW - 10 * MIN);
  const afterReset = getQuotaStatus(db, pricing, opts, NOW);
  assert.equal(afterReset.anchors[0].effectiveResetAt, NOW - 10 * MIN + 5 * HOUR);
  assert.deepEqual(listQuotaAnchorsPage(db, opts, NOW).items, afterReset.anchors.slice(0, 1));
});

test('anchor page filters peers before counting and uses the account/time/id index to seek', (t) => {
  const db = database(t);
  ensureAccountSchema(db);
  db.exec(`INSERT INTO sync_peers(machine_id, ignored, fork_detected) VALUES
    ('ignored', 1, 0), ('fork', 0, 1), ('peer', 0, 0)`);
  const insert = anchorWriter(db);
  for (const opts of [
    {}, { origin: 'peer' }, { origin: 'ignored' }, {}, { origin: 'fork' }, { origin: 'local' },
    { account: 'other' }, { win: '7d' }, { pool: '3p' },
  ]) insert(NOW, 80, NOW + HOUR, opts);
  const opts = { accountId: 'default', pool: 'gemini', windowType: '5h', limit: 2 };
  const first = listQuotaAnchorsPage(db, opts);
  assert.equal(first.totalCount, 4);
  assert.deepEqual(first.items.map((a) => a.id), [6, 4]);
  assert.ok(first.hasMore);
  db.exec('DELETE FROM quota_anchors WHERE id = 4');
  insert(NOW + MIN, 70, NOW + HOUR);
  const second = listQuotaAnchorsPage(db, { ...opts, cursor: first.nextCursor });
  assert.deepEqual(second.items.map((a) => a.id), [2, 1]);
  assert.equal(second.totalCount, 4);
  assert.equal(second.nextCursor, null);
  assert.equal(second.hasMore, false);
  const local = listQuotaAnchorsPage(db, { ...opts, deviceScope: 'local_only', localMachineId: 'local' });
  assert.equal(local.totalCount, 3);
  assert.deepEqual(local.items.map((a) => a.id), [10, 6]);
  assert.throws(() => listQuotaAnchorsPage(db, { cursor: 'bad' }), /cursor/);

  // Explain the actual seek SQL, including the peer exclusion predicate.
  const prepare = db.prepare.bind(db);
  let plan;
  t.mock.method(db, 'prepare', (sql) => {
    if (sql.startsWith('SELECT * FROM quota_anchors')) {
      plan = prepare('EXPLAIN QUERY PLAN ' + sql).all('default', '', NOW, 6, 3).map((r) => r.detail).join('\n');
    }
    return prepare(sql);
  });
  listQuotaAnchorsPage(db, { accountId: 'default', cursor: first.nextCursor, limit: 2 });
  assert.match(plan, /SEARCH quota_anchors USING INDEX idx_quota_anchors_acc_cap_id/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
});

test('global reset and switch cursors remain stable across ties, insertions and deleted boundaries', (t) => {
  const db = database(t);
  const reset = db.prepare('INSERT INTO quota_global_resets(reset_at, created_at) VALUES (?, 1)');
  const sw = db.prepare(`INSERT INTO account_switches(source, account_id, effective_from_ms, created_at)
    VALUES ('cli', 'default', ?, 1)`);
  for (const [table, writer, page] of [
    ['quota_global_resets', reset, listGlobalResetsPage],
    ['account_switches', sw, listAccountSwitchesPage],
  ]) {
    assert.deepEqual(page(db), { items: [], totalCount: 0, nextCursor: null, hasMore: false });
    for (const offset of [-2, -1, -1, -1, 0]) writer.run(NOW + offset);
    const first = page(db, { limit: 2 });
    assert.equal(first.totalCount, 5);
    assert.deepEqual(first.items.map((r) => r.id), [5, 4]);
    writer.run(NOW + 1);
    db.exec(`DELETE FROM ${table} WHERE id = 4`);
    const second = page(db, { limit: 2, cursor: first.nextCursor });
    assert.deepEqual(second.items.map((r) => r.id), [3, 2]);
    assert.equal(second.totalCount, 5);
    const last = page(db, { limit: 2, cursor: second.nextCursor });
    assert.deepEqual(last.items.map((r) => r.id), [1]);
    assert.equal(last.hasMore, false);
    assert.equal(last.nextCursor, null);
    assert.throws(() => page(db, { limit: 0 }), /limit/);
  }
});

test('account state preserves 200 recent switches, full count and older notice membership', (t) => {
  const db = database(t);
  const sw = db.prepare(`INSERT INTO account_switches(source, account_id, effective_from_ms, created_at)
    VALUES ('all', 'default', ?, 1)`);
  for (let i = 0; i < 205; i++) sw.run(NOW - i);
  const state = listAccountsState(db, NOW);
  assert.equal(state.totalSwitchesCount, 205);
  assert.equal(state.switches.length, 200);
  const first = listAccountSwitchesPage(db);
  assert.deepEqual(first.items, state.switches.slice(0, 50));
  const withNotice = (noticeSwitchId) => listAccountsState(db, NOW, { noticeSwitchId }).switches;
  assert.equal(withNotice(205).at(-1).id, 205);
  assert.deepEqual(withNotice(1), state.switches);
  assert.deepEqual(withNotice(206), state.switches);
});
