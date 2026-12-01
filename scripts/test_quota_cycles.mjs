/**
 * Unit tests for two-pass quota cycle segmentation, precision interval convergence,
 * expired-cycle chaining, origin bootstrap, validation, and three-pool 7d isolation.
 * Run: node --test scripts/test_quota_cycles.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  addQuotaAnchor,
  addQuotaGlobalReset,
  buildCycleDescriptors,
  compute5hTo7dRatio,
  computeSummaryForPair,
  deleteQuotaAnchor,
  deleteQuotaGlobalReset,
  getQuotaStatus,
  linkPool5hAnd7d,
  listQuotaGlobalResets,
  segmentCycles,
  updateQuotaAnchor,
  WINDOW_DURATION_MS,
} from '../sidecars/lens_panel/lib/quota.mjs';
import { addAccountSwitch, createAccount, ensureAccountSchema } from '../sidecars/lens_panel/lib/accounts.mjs';
import { calculateTurnCost, loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import { calibrateQuotaCycle, evaluateCalibrationWeightedSpend, studentTCrit95 } from '../sidecars/lens_panel/lib/quota_calibrator.mjs';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOUR = 3600 * 1000;
const DAY = 86400 * 1000;
const MIN = 60 * 1000;
const W7D = WINDOW_DURATION_MS['7d'];
const W5H = WINDOW_DURATION_MS['5h'];

const pricingState = loadPricingState('/tmp/agy-lens-test-nonexistent-dir');

function createTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE turns (
      conversation_id TEXT NOT NULL,
      step_idx INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'desktop',
      workspace TEXT NOT NULL DEFAULT '',
      completed_at_ms INTEGER NOT NULL,
      model_enum INTEGER,
      raw_model_id TEXT NOT NULL DEFAULT '',
      canonical_model_id TEXT NOT NULL DEFAULT 'gemini-4-neon',
      pool TEXT NOT NULL DEFAULT 'gemini',
      uncached_in INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_create INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      total_out INTEGER NOT NULL DEFAULT 0,
      context_est INTEGER,
      compact_limit INTEGER,
      provider_request_id TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (conversation_id, step_idx)
    );
    CREATE TABLE quota_anchors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pool TEXT NOT NULL,
      window_type TEXT NOT NULL,
      remaining_pct REAL NOT NULL,
      precision_step REAL NOT NULL,
      captured_at INTEGER NOT NULL,
      reset_at INTEGER,
      reset_source TEXT NOT NULL DEFAULT '',
      reset_precision_ms INTEGER,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

function makeTurn(pool, completedAtMs, canonicalModelId = 'gemini-4-neon', uncachedIn = 1_000_000) {
  return {
    pool,
    completed_at_ms: completedAtMs,
    canonical_model_id: canonicalModelId,
    uncached_in: uncachedIn,
    cache_read: 0,
    cache_create: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    total_out: 0,
  };
}

function makeTurnsFn(allTurns) {
  return (pool, startExcl, endIncl) =>
    allTurns
      .filter((t) => t.pool === pool && t.completed_at_ms > startExcl && t.completed_at_ms <= endIncl)
      .sort((a, b) => a.completed_at_ms - b.completed_at_ms);
}

test('B1: addQuotaAnchor persists only explicit reset_at; update & delete dynamically recompute cycle', () => {
  const db = createTestDb();
  const base = Date.parse('2026-11-15T10:00:00Z');
  const reset1 = base + 5 * DAY;

  const id1 = addQuotaAnchor(
    db,
    { pool: 'gemini', windowType: '7d', remainingPct: 90, capturedAt: base, resetAt: reset1, resetPrecisionMs: MIN },
    base + 1000
  );
  const id2 = addQuotaAnchor(
    db,
    { pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: base + DAY },
    base + DAY + 1000
  );

  const row1 = db.prepare('SELECT * FROM quota_anchors WHERE id = ?').get(id1);
  const row2 = db.prepare('SELECT * FROM quota_anchors WHERE id = ?').get(id2);
  assert.equal(row1.reset_at, reset1);
  assert.equal(row1.reset_source, 'explicit');
  assert.equal(row2.reset_at, null, 'inherited reset_at must NOT be persisted');
  assert.equal(row2.reset_source, '');

  const status1 = getQuotaStatus(db, pricingState, { pool: 'gemini', windowType: '7d' }, base + 2 * DAY);
  const s1 = status1.summaries[0];
  assert.equal(s1.cycleResetAt, reset1);
  assert.equal(s1.currentCycleAnchors.length, 2);
  const fmt2 = s1.currentCycleAnchors.find((a) => a.id === id2);
  assert.equal(fmt2.resetAt, null);
  assert.equal(fmt2.effectiveResetAt, reset1);
  assert.equal(fmt2.resetSource, 'inherited');

  // Updating id1 resetAt immediately updates cycle without cascade DB writes.
  const resetEdited = reset1 + 30 * MIN;
  updateQuotaAnchor(db, { id: id1, resetAt: resetEdited, resetPrecisionMs: MIN });
  const status2 = getQuotaStatus(db, pricingState, { pool: 'gemini', windowType: '7d' }, base + 2 * DAY);
  assert.equal(status2.summaries[0].cycleResetAt, resetEdited);

  // Deleting id1 leaves id2 cleanly without stale reset_at.
  deleteQuotaAnchor(db, id1);
  const status3 = getQuotaStatus(db, pricingState, { pool: 'gemini', windowType: '7d' }, base + 2 * DAY);
  assert.equal(status3.summaries[0].cycleResetAt, null);
  assert.equal(status3.summaries[0].currentCycleAnchors.length, 1);
});

test('B2 & I1: hour-level 7d countdown jitter (+45m) merges via interval intersection; >W/2 splits; conflict picks latest explicit', () => {
  const base = Date.parse('2026-11-15T10:00:00Z');
  const r1 = base + 6 * DAY + 23 * HOUR; // hour-granular
  const r2 = r1 + 45 * MIN; // 45m truncation jitter next day

  const anchorsJitter = [
    { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 95, precision_step: 0.01, captured_at: base, reset_at: r1, reset_source: 'explicit', reset_precision_ms: HOUR, created_at: base },
    { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 80, precision_step: 0.01, captured_at: base + DAY, reset_at: r2, reset_source: 'explicit', reset_precision_ms: HOUR, created_at: base + DAY },
  ];
  const descs = buildCycleDescriptors(anchorsJitter, '7d');
  assert.equal(descs.length, 1, '45m hour-level jitter must NOT split 7d cycle');
  assert.equal(descs[0].resetConflict, false);
  // Interval intersection: [r1-30m, r1+60m] ∩ [r1+15m, r1+105m] = [r1+15m, r1+60m]
  assert.equal(descs[0].resetLo, r1 + 15 * MIN);
  assert.equal(descs[0].resetHi, r1 + 60 * MIN);

  // Disjoint correction within W/2 (+3h) inside the same cycle -> 1 cycle, conflict=true, latest created_at wins.
  const midStart = Date.parse('2026-11-15T10:00:00Z');
  const rMid1 = midStart + W7D;
  const rConflict = rMid1 + 3 * HOUR;
  const anchorsConflict = [
    { id: 10, pool: 'gemini', window_type: '7d', remaining_pct: 90, precision_step: 0.01, captured_at: midStart + DAY, reset_at: rMid1, reset_source: 'explicit', reset_precision_ms: HOUR, created_at: midStart + DAY },
    { id: 11, pool: 'gemini', window_type: '7d', remaining_pct: 80, precision_step: 0.01, captured_at: midStart + 2 * DAY, reset_at: rConflict, reset_source: 'explicit', reset_precision_ms: MIN, created_at: midStart + 2 * DAY + 5000 },
  ];
  const descsC = buildCycleDescriptors(anchorsConflict, '7d');
  assert.equal(descsC.length, 1);
  assert.equal(descsC[0].resetConflict, true);
  assert.equal(descsC[0].endMs, rConflict);

  // Shift > W/2 -> new cycle.
  const anchorsNext = [
    anchorsJitter[0],
    { id: 4, pool: 'gemini', window_type: '7d', remaining_pct: 90, precision_step: 0.01, captured_at: base + 7 * DAY + 2 * HOUR, reset_at: r1 + W7D, reset_source: 'explicit', reset_precision_ms: HOUR, created_at: base + 7 * DAY + 2 * HOUR },
  ];
  assert.equal(segmentCycles(anchorsNext, '7d').length, 2);
});

test('B3: ambiguity band [startLo, startHi) defaults trailing old-cycle anchor to old cycle, preventing fake ΔU', () => {
  const cycleStart = Date.parse('2026-11-15T10:00:00Z');
  const cycleReset = cycleStart + W7D; // hour-granular -> startLo = 09:30, startHi = 11:00

  const anchors = [
    // Old cycle earlier anchor
    { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 60, precision_step: 0.01, captured_at: cycleStart - DAY, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 1 },
    // Old cycle trailing anchor inside [startLo=09:30, startHi=11:00) at 09:50 with 50%
    { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 50, precision_step: 0.01, captured_at: cycleStart - 10 * MIN, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 2 },
    // New cycle first explicit anchor at 10:30 with 40% (real ΔU from 100% is 60pp, NOT 50->40=10pp!)
    { id: 3, pool: 'gemini', window_type: '7d', remaining_pct: 40, precision_step: 0.01, captured_at: cycleStart + 30 * MIN, reset_at: cycleReset, reset_source: 'explicit', reset_precision_ms: HOUR, created_at: 3 },
    // Follow-up non-explicit anchor inside ambiguity band at 10:45 with 35% (MUST stay in new cycle!)
    { id: 4, pool: 'gemini', window_type: '7d', remaining_pct: 35, precision_step: 0.01, captured_at: cycleStart + 45 * MIN, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 4 },
  ];

  const cycles = segmentCycles(anchors, '7d');
  assert.equal(cycles.length, 2);
  assert.deepEqual(cycles[0].map((a) => a.id), [1, 2], 'trailing 50% anchor stays in old cycle');
  assert.deepEqual(cycles[1].map((a) => a.id), [3, 4], 'new cycle contains only post-reset anchors');

  // Verify genuine post-reset 99.5% anchor inside [startLo, startHi) DOES join new cycle.
  const anchorsPostReset = [
    anchors[0],
    { id: 5, pool: 'gemini', window_type: '7d', remaining_pct: 99.5, precision_step: 0.01, captured_at: cycleStart + 5 * MIN, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 5 },
    { id: 6, pool: 'gemini', window_type: '7d', remaining_pct: 80, precision_step: 0.01, captured_at: cycleStart + 2 * DAY, reset_at: cycleReset, reset_source: 'explicit', reset_precision_ms: HOUR, created_at: 6 },
  ];
  const cycles2 = segmentCycles(anchorsPostReset, '7d');
  assert.equal(cycles2.length, 2);
  assert.deepEqual(cycles2[1].map((a) => a.id), [5, 6]);
});

test('B4: two-pass splits beforeStart spanning 2+ cycles and handles out-of-order retroactive inserts', () => {
  const t0 = Date.parse('2026-11-01T10:00:00Z');
  const c3Start = t0 + 16 * DAY;
  const c3Reset = c3Start + W7D;

  // Deliberately unsorted / retroactive order spanning 3 distinct 7d cycles
  const anchors = [
    { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 70, precision_step: 0.01, captured_at: t0, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 1 },
    { id: 3, pool: 'gemini', window_type: '7d', remaining_pct: 85, precision_step: 0.01, captured_at: c3Start + DAY, reset_at: c3Reset, reset_source: 'explicit', reset_precision_ms: MIN, created_at: 3 },
    // Retroactive insert from cycle 2 (10 days after t0, 6 days before c3Start)
    { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 60, precision_step: 0.01, captured_at: t0 + 10 * DAY, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 4 },
  ];

  const cycles = segmentCycles(anchors, '7d');
  assert.equal(cycles.length, 3, 'two-pass + max-span fallback splits into 3 cycles');
  assert.deepEqual(cycles.map((c) => c.map((a) => a.id)), [[1], [2], [3]]);
});

test('B5: expired cycle archives old anchors, chains first-turn-triggered inference, and preserves prev cycle ref', () => {
  const c1Start = Date.parse('2026-11-01T10:00:00Z');
  const c1Reset = c1Start + W7D;
  const anchors = [
    { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 90, precision_step: 0.01, captured_at: c1Start + DAY, reset_at: c1Reset, reset_source: 'explicit', reset_precision_ms: MIN, created_at: 1 },
    { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 80, precision_step: 0.01, captured_at: c1Start + 2 * DAY, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 2 },
  ];

  const c1Turn = makeTurn('gemini', c1Start + 1.5 * DAY, 'gemini-4-neon', 2_000_000);

  // Case 1: expired, NO turns after reset -> awaiting_activity
  const nowIdle = c1Reset + 2 * HOUR;
  const sumIdle = computeSummaryForPair(null, pricingState, 'gemini', '7d', anchors, nowIdle, {
    turnsFn: makeTurnsFn([c1Turn]),
  });
  assert.equal(sumIdle.cycleExpired, true);
  assert.equal(sumIdle.cycleState, 'awaiting_activity');
  assert.equal(sumIdle.currentCycleAnchors.length, 0);
  assert.equal(sumIdle.olderCycleAnchors.length, 2);
  assert.equal(sumIdle.cycleSpendUsd, 0);
  assert.ok(sumIdle.previousCycleEstimation?.estimatedPoolUsd > 0, 'preserves previous cycle reference');

  // Case 2: expired across TWO windows -> chained first-turn inference lands in window #3
  const tWin2 = c1Reset + DAY; // triggers window #2: [tWin2, tWin2 + 7d]
  const tWin3 = tWin2 + W7D + 3 * HOUR; // triggers window #3: [tWin3, tWin3 + 7d]
  const nowActive = tWin3 + 2 * HOUR;
  const turns = [
    c1Turn,
    makeTurn('gemini', tWin2, 'gemini-4-neon', 1_000_000),
    makeTurn('gemini', tWin3, 'gemini-4-neon', 3_000_000),
  ];
  const sumChained = computeSummaryForPair(null, pricingState, 'gemini', '7d', anchors, nowActive, {
    turnsFn: makeTurnsFn(turns),
  });
  assert.equal(sumChained.cycleExpired, true);
  assert.equal(sumChained.cycleState, 'expired_inferred');
  assert.equal(sumChained.cycleInferred, true);
  assert.equal(sumChained.cycleWindowStart, tWin3);
  assert.equal(sumChained.cycleResetAt, tWin3 + W7D);
  assert.ok(sumChained.cycleSpendUsd > 0, 'only counts spend in the newest inferred window');
  assert.equal(sumChained.cycles.length, 2);
  assert.equal(sumChained.cycles[0].isCurrent, true);
  assert.equal(sumChained.cycles[0].inferred, true);
});

test('I3 & I4: single-anchor 100% bootstrap has open ciHigh, holds through low-ΔU 2nd anchor, switches cleanly at 3rd', () => {
  const start = Date.parse('2026-11-15T10:00:00Z');
  const reset = start + W7D;
  const a1Time = start + DAY;
  const a2Time = a1Time + 10 * MIN;
  const a3Time = start + 2 * DAY;

  const spendFn = (_pool, s, e) => {
    // $20 spent in [start+1m, a1], $0.10 in [a1, a2], $10 in [a2, a3]
    let total = 0;
    if (s < a1Time && e >= a1Time) total += 20;
    if (s < a2Time && e >= a2Time) total += 0.1;
    if (s < a3Time && e >= a3Time) total += 10;
    return total;
  };

  // Step 1: single anchor at 80% -> bootstrap $20 / 0.20 = $100, ciHighUsd = null
  const a1 = { id: 1, pool: '3p', window_type: '7d', remaining_pct: 80, precision_step: 0.01, captured_at: a1Time, reset_at: reset, reset_source: 'explicit', reset_precision_ms: MIN, created_at: 1 };
  const s1 = computeSummaryForPair(null, pricingState, '3p', '7d', [a1], a1Time + MIN, { spendFn });
  assert.equal(s1.estimation.originBootstrap, true);
  assert.equal(s1.estimation.status, 'low_confidence');
  assert.ok(Math.abs(s1.estimation.estimatedPoolUsd - 100) < 0.01);
  assert.ok(s1.estimation.ciLowUsd > 0);
  assert.equal(s1.estimation.ciHighUsd, null, 'bootstrap upper CI must remain open');

  // Step 2: 2nd anchor with tiny ΔU = 0.05% (< 0.20% minThreshold) -> stays on bootstrap (doesn't vanish!)
  const a2 = { id: 2, pool: '3p', window_type: '7d', remaining_pct: 79.95, precision_step: 0.01, captured_at: a2Time, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 2 };
  const s2 = computeSummaryForPair(null, pricingState, '3p', '7d', [a1, a2], a2Time + MIN, { spendFn });
  assert.equal(s2.estimation.originBootstrap, true, 'must keep origin bootstrap when real ΔU < minThreshold');
  assert.ok(s2.estimation.estimatedPoolUsd > 95);

  // Step 3: 3rd anchor at 70% -> real ΔU = 10% >= 1% -> switches to pure differential ($10.10 / 0.10 = $101)
  const a3 = { id: 3, pool: '3p', window_type: '7d', remaining_pct: 70, precision_step: 0.01, captured_at: a3Time, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 3 };
  const s3 = computeSummaryForPair(null, pricingState, '3p', '7d', [a1, a2, a3], a3Time + MIN, { spendFn });
  assert.equal(s3.estimation.originBootstrap, false);
  assert.equal(s3.estimation.status, 'ok');
  assert.ok(Math.abs(s3.estimation.estimatedPoolUsd - 101) < 0.01);
  assert.ok(s3.estimation.ciHighUsd != null);
  assert.ok(s3.estimation.cycleOriginRefPoolUsd != null, 'exposes full-cycle reference alongside differential');
});

test('I2: validation rejects 7d countdown entered into 5h window and future capturedAt', () => {
  const db = createTestDb();
  const now = Date.parse('2026-11-21T12:00:00Z');

  assert.throws(
    () =>
      addQuotaAnchor(
        db,
        { pool: 'gemini', windowType: '5h', remainingPct: 90, capturedAt: now, resetAt: now + 6 * DAY },
        now
      ),
    /exceeds 5h window/i
  );

  assert.throws(
    () =>
      addQuotaAnchor(
        db,
        { pool: 'gemini', windowType: '7d', remainingPct: 90, capturedAt: now + 5 * MIN },
        now
      ),
    /future/i
  );
});

test('Two pools (gemini, 3p) maintain completely independent 7d reset cycles and merge legacy argon turns into gemini', () => {
  const db = createTestDb();
  const now = Date.parse('2026-11-21T12:00:00Z');

  const gReset = now + 2 * DAY; // Gemini cycle: Nov 16 -> Nov 23
  const pReset = now + 6 * DAY; // 3P cycle:     Nov 20 -> Nov 27

  // Insert an old anchor and a current anchor for each pool
  addQuotaAnchor(db, { pool: 'gemini', windowType: '7d', remainingPct: 40, capturedAt: gReset - W7D - DAY }, now);
  addQuotaAnchor(db, { pool: 'gemini', windowType: '7d', remainingPct: 85, capturedAt: now - HOUR, resetAt: gReset, resetPrecisionMs: MIN }, now);

  addQuotaAnchor(db, { pool: '3p', windowType: '7d', remainingPct: 30, capturedAt: pReset - W7D - DAY }, now);
  addQuotaAnchor(db, { pool: '3p', windowType: '7d', remainingPct: 95, capturedAt: now - HOUR, resetAt: pReset, resetPrecisionMs: MIN }, now);

  // Legacy turn tagged pool='argon' must count toward Gemini pool spend, and no separate argon summary is emitted.
  db.prepare(
    `INSERT INTO turns (conversation_id, step_idx, completed_at_ms, canonical_model_id, pool, uncached_in)
     VALUES ('c-argon', 1, ?, 'gemini-4-argon', 'argon', 1000000)`
  ).run(now - 30 * MIN);

  const status = getQuotaStatus(db, pricingState, {}, now);
  const g7 = status.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
  const a7 = status.summaries.find((s) => s.pool === 'argon');
  const p7 = status.summaries.find((s) => s.pool === '3p' && s.windowType === '7d');

  assert.equal(a7, undefined, 'argon must no longer produce a separate quota pool summary');
  assert.throws(() => addQuotaAnchor(db, { pool: 'argon', windowType: '7d', remainingPct: 50 }, now), /Invalid pool/);
  assert.ok(g7.spendSinceLastUsd > 0, 'legacy turns tagged pool=argon must roll into gemini pool spend');

  assert.equal(g7.cycleResetAt, gReset);
  assert.equal(g7.cycleWindowStart, gReset - W7D);
  assert.equal(g7.currentCycleAnchors.length, 1);
  assert.equal(g7.olderCycleAnchors.length, 1);

  assert.equal(p7.cycleResetAt, pReset);
  assert.equal(p7.cycleWindowStart, pReset - W7D);
  assert.equal(p7.currentCycleAnchors.length, 1);
  assert.equal(p7.olderCycleAnchors.length, 1);
});

test('I5: frontend parseResetInput anchors to capturedAt, handles Chinese durations, MM-DD year rollover, and rejects 7d in 5h', () => {
  const fmtJs = readFileSync(join(__dirname, '..', 'sidecars', 'lens_panel', 'web', 'modules', 'format.js'), 'utf-8');
  const fnStart = fmtJs.indexOf('function parseResetInput(');
  assert.ok(fnStart > 0, 'parseResetInput found in web/modules/format.js');
  // Extract parseResetInput body up to module return statement
  const fnEnd = fmtJs.indexOf('\n  return {', fnStart);
  const fnSrc = fmtJs.slice(fnStart, fnEnd);

  const sandbox = {
    num: (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d),
    fmtTimeShort: (ts) => new Date(ts).toISOString().slice(5, 16),
    t: (key, vars = {}) => `${key}:${JSON.stringify(vars)}`,
    Date,
    Math,
    Number,
    String,
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc, sandbox);

  // 1. Relative duration anchored to capturedAt (not Date.now())
  const baseCap = new Date(2026, 11, 29, 10, 0, 0).getTime(); // Dec 29, 2026 10:00 local
  const rDur = sandbox.parseResetInput('5天3小时', baseCap, '7d');
  assert.equal(rDur.ok, true);
  assert.equal(rDur.ts, baseCap + 5 * DAY + 3 * HOUR);
  assert.equal(rDur.precisionMs, HOUR);

  // 2. MM-DD HH:MM across year rollover (Dec 29, 2026 -> Jan 03, 2027)
  const rRoll = sandbox.parseResetInput('01-03 10:30', baseCap, '7d');
  assert.equal(rRoll.ok, true);
  const rollDate = new Date(rRoll.ts);
  assert.equal(rollDate.getFullYear(), 2027);
  assert.equal(rollDate.getMonth(), 0);
  assert.equal(rollDate.getDate(), 3);
  assert.equal(rollDate.getHours(), 10);
  assert.equal(rollDate.getMinutes(), 30);

  // 3. 7d countdown entered into 5h window -> rejected!
  const rBad5h = sandbox.parseResetInput('6d 23h', baseCap, '5h');
  assert.equal(rBad5h.ok, false);
  assert.match(rBad5h.preview, /resetOutOfWindow/);

  // 4. HH:MM anchored to baseCap (same day AND true midnight cross-day)
  const rHm = sandbox.parseResetInput('13:30', baseCap, '5h');
  assert.equal(rHm.ok, true);
  assert.equal(rHm.ts, new Date(2026, 11, 29, 13, 30, 0).getTime());
  assert.equal(rHm.precisionMs, MIN);

  const lateCap = new Date(2026, 11, 29, 23, 30, 0).getTime();
  const rCrossDay = sandbox.parseResetInput('01:30', lateCap, '5h');
  assert.equal(rCrossDay.ok, true);
  const crossDate = new Date(rCrossDay.ts);
  assert.equal(crossDate.getDate(), 30, 'HH:MM earlier than baseCap must roll to next day');
  assert.equal(crossDate.getHours(), 1);
  assert.equal(crossDate.getMinutes(), 30);

  // 5. Day-only "5d" -> DAY precision; relative "3h20m" -> 5m jitter band; bare "12" -> resetBad (not resetOutOfWindow)
  const rDay = sandbox.parseResetInput('5d', baseCap, '7d');
  assert.equal(rDay.ok, true);
  assert.equal(rDay.precisionMs, DAY);
  assert.ok(rDay.resetLo < rDay.ts && rDay.resetHi > rDay.ts);

  const rRelMin = sandbox.parseResetInput('3h20m', baseCap, '5h');
  assert.equal(rRelMin.ok, true);
  assert.equal(rRelMin.precisionMs, 5 * MIN);

  const rBareNum = sandbox.parseResetInput('12', baseCap, '7d');
  assert.equal(rBareNum.ok, false);
  assert.match(rBareNum.preview, /resetBad/);
});

test('B1 (R2): logging new snapshot after expiry WITHOUT resetAt preserves inferred start, pre-anchor spend, and bootstrap', () => {
  const c1Start = Date.parse('2026-11-01T10:00:00Z');
  const c1Reset = c1Start + W7D;
  const firstNewTurn = c1Reset + 2 * HOUR;
  const newAnchorTime = c1Reset + 2 * DAY;
  const tailTurnTime = newAnchorTime + HOUR;
  const now = tailTurnTime + 10 * MIN;

  const anchors = [
    { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 80, precision_step: 0.01, captured_at: c1Start + DAY, reset_at: c1Reset, reset_source: 'explicit', reset_precision_ms: MIN, created_at: 1 },
    // User records new snapshot in new cycle, leaving resetAt blank
    { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 70, precision_step: 0.01, captured_at: newAnchorTime, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 2 },
  ];
  const turns = [
    makeTurn('gemini', firstNewTurn, 'gemini-4-neon', 10_000_000), // must be included in preFirstAnchorSpendUsd!
    makeTurn('gemini', tailTurnTime, 'gemini-4-neon', 2_000_000),
  ];

  const sum = computeSummaryForPair(null, pricingState, 'gemini', '7d', anchors, now, {
    turnsFn: makeTurnsFn(turns),
  });
  assert.equal(sum.cycleExpired, false);
  assert.equal(sum.cycleInferred, true);
  assert.equal(sum.cycleWindowStart, firstNewTurn);
  assert.ok(sum.preFirstAnchorSpendUsd > 0, 'triggering first turn must be included in preFirstAnchorSpendUsd');
  assert.ok(sum.cycleSpendUsd > sum.spendSinceLastUsd, 'cycleSpendUsd preserves pre-anchor spend');
  assert.equal(sum.estimation.originBootstrap, true, 'origin bootstrap works seamlessly after expiry');
  assert.equal(sum.inheritableResetAt, null, 'inferred resetAt must not masquerade as inheritable explicit reset');
});

test('I1 & M1 (R1/R3/R7): historical gap/rebound cycles never double-count spend to now and produce unique keys', () => {
  const t0 = Date.parse('2026-11-01T10:00:00Z');
  const c2Start = t0 + 10 * DAY;
  const c2Reset = c2Start + W7D;
  const now = c2Start + 3 * DAY;

  // Older gap anchor at t0, then an explicit cycle with an internal early-rebound subgroup
  const anchors = [
    { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 70, precision_step: 0.01, captured_at: t0, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 1 },
    { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 50, precision_step: 0.01, captured_at: c2Start + DAY, reset_at: c2Reset, reset_source: 'explicit', reset_precision_ms: MIN, created_at: 2 },
    { id: 3, pool: 'gemini', window_type: '7d', remaining_pct: 95, precision_step: 0.01, captured_at: c2Start + 2 * DAY, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 3 },
  ];
  const turns = [
    makeTurn('gemini', t0 + HOUR, 'gemini-4-neon', 1_000_000),
    makeTurn('gemini', c2Start + 2.5 * DAY, 'gemini-4-neon', 20_000_000), // belongs ONLY to current cycle
  ];

  const sum = computeSummaryForPair(null, pricingState, 'gemini', '7d', anchors, now, {
    turnsFn: makeTurnsFn(turns),
  });
  const keys = sum.cycles.map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length, 'every cycle must have a unique key (M1)');
  const olderCycles = sum.cycles.filter((c) => !c.isCurrent);
  for (const oc of olderCycles) {
    assert.ok(oc.spendUsd < sum.cycleSpendUsd, 'historical cycles must NOT include current-cycle spend (I1)');
  }
});

test('I2 & I3 (R4/R5): coarse DAY reading never overwrites MIN reading; relative 3m jitter does not conflict', () => {
  const start = Date.parse('2026-11-15T10:00:00Z');
  const exactReset = start + W7D; // Nov 22 10:00
  // R4: User entered exact MIN reset, then later typed coarse "5d" (14h early) -> MIN must win!
  const anchorsR4 = [
    { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 90, precision_step: 0.01, captured_at: start + DAY, reset_at: exactReset, reset_source: 'explicit', reset_precision_ms: MIN, created_at: 100 },
    { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 70, precision_step: 0.01, captured_at: start + 2 * DAY, reset_at: start + 2 * DAY + 5 * DAY - 20 * HOUR, reset_source: 'explicit', reset_precision_ms: DAY, created_at: 200 },
  ];
  const descsR4 = buildCycleDescriptors(anchorsR4, '7d');
  assert.equal(descsR4.length, 1);
  assert.equal(descsR4[0].endMs, exactReset, 'coarser DAY reading must NOT overwrite finer MIN reading');

  // R5: Two relative minute-level countdowns (5m jitter band) differing by 3m -> no conflict!
  const anchorsR5 = [
    { id: 3, pool: 'gemini', window_type: '5h', remaining_pct: 90, precision_step: 0.01, captured_at: start, reset_at: start + W5H, reset_source: 'explicit', reset_precision_ms: 5 * MIN, created_at: 100 },
    { id: 4, pool: 'gemini', window_type: '5h', remaining_pct: 80, precision_step: 0.01, captured_at: start + HOUR, reset_at: start + W5H + 3 * MIN, reset_source: 'explicit', reset_precision_ms: 5 * MIN, created_at: 200 },
  ];
  const descsR5 = buildCycleDescriptors(anchorsR5, '5h');
  assert.equal(descsR5.length, 1);
  assert.equal(descsR5[0].resetConflict, false, '3m drift in relative minute countdown must not trigger conflict');
});

test('Coverage: real SQLite turns, spendFn override with cacheDb, updateQuotaAnchor validation, explicit->legacy fallback, end-band rebound', () => {
  const db = createTestDb();
  const start = Date.parse('2026-11-15T10:00:00Z');
  const reset = start + W7D;
  const now = start + 3 * DAY;

  // Insert real turns into SQLite turns table
  db.prepare(
    `INSERT INTO turns (conversation_id, step_idx, completed_at_ms, canonical_model_id, pool, uncached_in)
     VALUES ('c1', 1, ?, 'gemini-4-neon', 'gemini', 2000000),
            ('c1', 2, ?, 'gemini-4-neon', 'gemini', 4000000)`
  ).run(start + 12 * HOUR, start + 2 * DAY);

  // Legacy anchor + explicit anchor in same cycle
  db.prepare(
    `INSERT INTO quota_anchors (pool, window_type, remaining_pct, precision_step, captured_at, reset_at, reset_source, reset_precision_ms, created_at)
     VALUES ('gemini', '7d', 90, 0.01, ?, ?, 'legacy', NULL, 100)`
  ).run(start + DAY, reset + 10 * MIN);
  const expId = addQuotaAnchor(
    db,
    { pool: 'gemini', windowType: '7d', remainingPct: 75, capturedAt: start + 2.5 * DAY, resetAt: reset, resetPrecisionMs: MIN },
    now
  );

  // Real DB turns path works end-to-end
  const st1 = getQuotaStatus(db, pricingState, { pool: 'gemini', windowType: '7d' }, now);
  const g7 = st1.summaries[0];
  assert.equal(g7.cycleResetAt, reset);
  assert.ok(g7.cycleSpendUsd > 0, 'real SQLite turns queried cleanly');
  assert.ok(g7.estimation.estimatedPoolUsd > 0);

  // updateQuotaAnchor rejects null payload and out-of-window resetAt
  assert.throws(() => updateQuotaAnchor(db, null), /Invalid update payload/);
  assert.throws(
    () => updateQuotaAnchor(db, { id: expId, resetAt: start + 2.5 * DAY + 10 * DAY }),
    /exceeds 7d window/i
  );

  // Deleting explicit anchor falls back cleanly to legacy anchor's reset_at
  deleteQuotaAnchor(db, expId);
  const st2 = getQuotaStatus(db, pricingState, { pool: 'gemini', windowType: '7d' }, now);
  assert.equal(st2.summaries[0].cycleResetAt, reset + 10 * MIN);

  // M7: spendFn is honored even when cacheDb is non-null
  const rows = db.prepare('SELECT * FROM quota_anchors').all();
  const sOverride = computeSummaryForPair(db, pricingState, 'gemini', '7d', rows, now, {
    spendFn: () => 123.45,
  });
  assert.ok(Math.abs(sOverride.spendSinceLastUsd - 123.45) < 0.001, 'injected spendFn must override cacheDb');

  // End ambiguity band (resetLo, resetHi] rebound splits into a new cycle
  const endReboundAnchors = [
    { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 20, precision_step: 0.01, captured_at: start + DAY, reset_at: reset, reset_source: 'explicit', reset_precision_ms: HOUR, created_at: 1 },
    { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 98, precision_step: 0.01, captured_at: reset + 20 * MIN, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: 2 },
  ];
  assert.equal(segmentCycles(endReboundAnchors, '7d').length, 2, 'rebound in (resetLo, resetHi] must start new cycle');
});

test('I6: legacy DB migration adds reset_source/reset_precision_ms, deduplicates inherited copies, preserves all rows', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-lens-mig-'));
  try {
    const dbPath = join(tmpDir, 'telemetry_cache.db');
    const preDb = new DatabaseSync(dbPath);
    preDb.exec(`
      CREATE TABLE indexed_files (
        conversation_id TEXT NOT NULL,
        source TEXT NOT NULL,
        db_path TEXT NOT NULL,
        db_mtime_ms REAL NOT NULL DEFAULT 0,
        db_size INTEGER NOT NULL DEFAULT 0,
        wal_mtime_ms REAL NOT NULL DEFAULT 0,
        wal_size INTEGER NOT NULL DEFAULT 0,
        max_step15_idx INTEGER NOT NULL DEFAULT -1,
        max_gen_idx INTEGER NOT NULL DEFAULT -1,
        workspace TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (conversation_id, source)
      );
      CREATE TABLE turns (
        conversation_id TEXT NOT NULL,
        step_idx INTEGER NOT NULL,
        source TEXT NOT NULL,
        workspace TEXT NOT NULL DEFAULT '',
        completed_at_ms INTEGER NOT NULL,
        model_enum INTEGER,
        raw_model_id TEXT NOT NULL DEFAULT '',
        canonical_model_id TEXT NOT NULL DEFAULT '',
        pool TEXT NOT NULL DEFAULT 'gemini',
        uncached_in INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_create INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        total_out INTEGER NOT NULL DEFAULT 0,
        context_est INTEGER,
        compact_limit INTEGER,
        PRIMARY KEY (conversation_id, step_idx)
      );
      CREATE TABLE quota_anchors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pool TEXT NOT NULL,
        window_type TEXT NOT NULL,
        remaining_pct REAL NOT NULL,
        precision_step REAL NOT NULL,
        captured_at INTEGER NOT NULL,
        reset_at INTEGER,
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
    `);
    const t0 = Date.parse('2026-11-15T10:00:00Z');
    const r0 = t0 + W7D;
    preDb
      .prepare(
        'INSERT INTO quota_anchors (pool, window_type, remaining_pct, precision_step, captured_at, reset_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('gemini', '7d', 90, 0.01, t0 + DAY, r0, 'first', t0 + DAY);
    preDb
      .prepare(
        'INSERT INTO quota_anchors (pool, window_type, remaining_pct, precision_step, captured_at, reset_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('gemini', '7d', 80, 0.01, t0 + 2 * DAY, r0, 'inherited-copy', t0 + 2 * DAY);
    preDb.close();

    const { db } = openTelemetryCacheDb(tmpDir);
    const rows = db.prepare('SELECT * FROM quota_anchors ORDER BY id ASC').all();
    assert.equal(rows.length, 2, 'migration must preserve all rows');
    assert.equal(rows[0].reset_at, r0);
    assert.equal(rows[0].reset_source, 'legacy');
    assert.equal(rows[0].reset_precision_ms, null);
    assert.equal(rows[1].reset_at, null, 'duplicate inherited reset_at cleared');
    assert.equal(rows[1].reset_source, '');
    db.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.8.0: unified Delta Method CI aligns base & C, covariance cancels collinearity, and log-scale CI stays positive', () => {
  // Synthetic pricing state: $10/1M input, $10/1M output, $1/1M cacheRead (exact easy USD math)
  const mkModel = () => ({
    pool: 'gemini',
    rates: [
      {
        effective_from: '2026-01-01',
        input_per_1m: 10,
        output_per_1m: 10,
        thinking_per_1m: 10,
        cache_read_per_1m: 1,
        cache_write_per_1m: 10,
        discount_multiplier: 1.0,
      },
    ],
  });
  const syntheticPricing = {
    defaults: {
      defaultAnchors: { gemini: 'gemini-test-a' },
      models: {
        'gemini-test-a': mkModel(),
        'gemini-test-b': mkModel(),
      },
    },
    remote: { models: {} },
    overrides: {},
  };

  // True quota pool: anchor non-cache Q = $100, true alpha_cache = 0.08 (cache reads drain 8% of API cache price)
  // 4 contiguous segments with varied cacheRead share (20%, 50%, 30%, 55%) and slight realistic noise
  const t0 = Date.parse('2026-11-10T00:00:00Z');
  const mkTurn = (ts, model, inUsd, crUsd) => ({
    completed_at_ms: ts,
    canonical_model_id: model,
    raw_model_id: model,
    pool: 'gemini',
    uncached_in: Math.round((inUsd / 10) * 1e6),
    cache_read: Math.round((crUsd / 1) * 1e6),
    cache_create: 0,
    total_out: 0,
    thinking_out: 0,
    visible_out: 0,
  });

  const segDefs = [
    { nc: 1.6, cr: 0.4, noise: 0.0005 },
    { nc: 2.0, cr: 3.5, noise: -0.0004 },
    { nc: 7.5, cr: 1.5, noise: 0.0003 },
    { nc: 10.0, cr: 14.0, noise: -0.0002 },
  ];

  let rem = 100.0;
  const anchors = [
    {
      id: 1,
      pool: 'gemini',
      window_type: '7d',
      remaining_pct: rem,
      precision_step: 0.01,
      captured_at: t0,
      reset_at: t0 + W7D,
      reset_source: 'explicit',
      reset_precision_ms: HOUR,
      created_at: t0,
    },
  ];
  const allTurns = [];
  for (let i = 0; i < segDefs.length; i++) {
    const s = segDefs[i];
    const segStart = t0 + i * 2 * HOUR;
    const segEnd = t0 + (i + 1) * 2 * HOUR;
    const trueDelta = (s.nc + 0.08 * s.cr) / 100 + s.noise;
    rem = Number((rem - trueDelta * 100).toFixed(2));
    allTurns.push(mkTurn(segStart + HOUR, 'gemini-test-a', s.nc, s.cr));
    anchors.push({
      id: i + 2,
      pool: 'gemini',
      window_type: '7d',
      remaining_pct: rem,
      precision_step: 0.01,
      captured_at: segEnd,
      reset_at: null,
      reset_source: '',
      reset_precision_ms: null,
      created_at: segEnd,
    });
  }

  const db = createTestDb();
  const insTurn = db.prepare(`
    INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms, raw_model_id, canonical_model_id, pool, uncached_in, cache_read, cache_create, total_out)
    VALUES ('conv1', ?, 'cli', ?, ?, ?, 'gemini', ?, ?, 0, 0)
  `);
  allTurns.forEach((tr, idx) =>
    insTurn.run(idx + 1, tr.completed_at_ms, tr.raw_model_id, tr.canonical_model_id, tr.uncached_in, tr.cache_read)
  );

  const sumAuto = computeSummaryForPair(db, syntheticPricing, 'gemini', '7d', anchors, t0 + 9 * HOUR, {
    quotaCalibMode: 'auto',
  });
  const sumBase = computeSummaryForPair(db, syntheticPricing, 'gemini', '7d', anchors, t0 + 9 * HOUR, {
    quotaCalibMode: 'manual',
    forceSubset: 'base',
  });

  // Auto should pick C and produce a tighter 95% CI than base (no more base ±$0.10 vs C ±$150 inversion!)
  assert.equal(sumAuto.estimation.calibration.recommendedSubset, 'C');
  assert.equal(sumAuto.estimation.calibration.activeSubset, 'C');
  const baseWidth = sumBase.estimation.ciHighUsd - sumBase.estimation.ciLowUsd;
  const cWidth = sumAuto.estimation.ciHighUsd - sumAuto.estimation.ciLowUsd;
  assert.ok(baseWidth > 5, `base CI must reflect residual dispersion, not quantization-only (width=${baseWidth})`);
  assert.ok(cWidth < baseWidth, `better-fitting C CI (${cWidth.toFixed(2)}) must be narrower than base (${baseWidth.toFixed(2)})`);
  assert.ok(sumAuto.estimation.ciLowUsd > 0 && sumAuto.estimation.ciHighUsd > sumAuto.estimation.estimatedPoolUsd);

  // Delta Method covariance cancellation: seBetaMix must be smaller than marginal seBeta rescaled
  const subC = sumAuto.estimation.calibration.subsets.C;
  const marginalRescaled = subC.seBeta * (subC.anchorPoolUsd / subC.equivalentMixPoolUsd);
  assert.ok(
    subC.seBetaMix < marginalRescaled * 0.7,
    `Delta Method seBetaMix (${subC.seBetaMix}) must cancel beta/alpha_cache collinearity vs marginal (${marginalRescaled})`
  );

  // Student-t critical value smooth check
  assert.ok(Math.abs(studentTCrit95(5) - 2.5706) < 0.01);
  assert.ok(Math.abs(studentTCrit95(6) - 2.4469) < 0.01);
  assert.ok(Math.abs(studentTCrit95(1000) - 1.96) < 0.01);

  db.close();
});

test('v1.8.0: two-tier Manual Explore vs Auto Adopt gates, clamped boundary SE, N=p+1 LOOCV skip, and full i18n reasonCode coverage', () => {
  const mkModel = () => ({
    pool: 'gemini',
    rates: [
      {
        effective_from: '2026-01-01',
        input_per_1m: 10,
        output_per_1m: 10,
        thinking_per_1m: 10,
        cache_read_per_1m: 1,
        cache_write_per_1m: 10,
        discount_multiplier: 1.0,
      },
    ],
  });
  const syntheticPricing = {
    defaults: {
      defaultAnchors: { gemini: 'gemini-main' },
      models: {
        'gemini-main': mkModel(),
        'gemini-sub': mkModel(),
      },
    },
    remote: { models: {} },
    overrides: {},
  };

  const t0 = Date.parse('2026-11-12T00:00:00Z');
  const mkTurn = (ts, model, inUsd, crUsd) => ({
    completed_at_ms: ts,
    canonical_model_id: model,
    raw_model_id: model,
    pool: 'gemini',
    uncached_in: Math.round((inUsd / 10) * 1e6),
    cache_read: Math.round((crUsd / 1) * 1e6),
    cache_create: 0,
    total_out: 0,
  });

  // Case 1: N = 3 segments with C variation std >= 0.03 -> C is eligible (exploratory), autoEligible = false, LOOCV = null
  const segs3 = [
    { startAt: t0, endAt: t0 + HOUR, deltaU: 0.05, qK: 0.0001, turns: [mkTurn(t0 + 1000, 'gemini-main', 4.5, 0.5)] },
    { startAt: t0 + HOUR, endAt: t0 + 2 * HOUR, deltaU: 0.04, qK: 0.0001, turns: [mkTurn(t0 + HOUR + 1000, 'gemini-main', 2.0, 3.0)] },
    { startAt: t0 + 2 * HOUR, endAt: t0 + 3 * HOUR, deltaU: 0.07, qK: 0.0001, turns: [mkTurn(t0 + 2 * HOUR + 1000, 'gemini-main', 6.0, 1.5)] },
  ];
  const cal3 = calibrateQuotaCycle({
    pool: 'gemini',
    windowType: '7d',
    pricingState: syntheticPricing,
    rawSegments: segs3,
    quotaCalibMode: 'manual',
    forceSubset: 'C',
    minDurationMs: 0,
  });
  assert.equal(cal3.subsets.C.eligible, true, 'N=3 should unlock C for manual exploration');
  assert.equal(cal3.subsets.C.autoEligible, false, 'N=3 must NOT pass Auto gate');
  assert.equal(cal3.subsets.C.exploratory, true);
  assert.equal(cal3.subsets.C.loocvMaePp, null, 'N=p+1 must skip degenerate dof=0 LOOCV');
  assert.equal(cal3.recommendedSubset, 'base', 'Auto must stay on base at N=3');
  assert.equal(cal3.activeSubset, 'C', 'Manual forceSubset=C should activate exploratory C');

  // Case 2: N = 4 segments with 8% secondary model (std ~0.055) -> M is exploratory (manual OK, Auto skips)
  const segs4M = [
    { startAt: t0, endAt: t0 + HOUR, deltaU: 0.02, qK: 0.0001, turns: [mkTurn(t0 + 1000, 'gemini-main', 2.0, 0)] },
    { startAt: t0 + HOUR, endAt: t0 + 2 * HOUR, deltaU: 0.04, qK: 0.0001, turns: [mkTurn(t0 + HOUR + 1000, 'gemini-main', 4.0, 0)] },
    {
      startAt: t0 + 2 * HOUR,
      endAt: t0 + 3 * HOUR,
      deltaU: 0.085,
      qK: 0.0001,
      turns: [mkTurn(t0 + 2 * HOUR + 1000, 'gemini-main', 7.4, 0), mkTurn(t0 + 2 * HOUR + 2000, 'gemini-sub', 0.6, 0)],
    },
    {
      startAt: t0 + 3 * HOUR,
      endAt: t0 + 4 * HOUR,
      deltaU: 0.27,
      qK: 0.0001,
      turns: [mkTurn(t0 + 3 * HOUR + 1000, 'gemini-main', 21.6, 0), mkTurn(t0 + 3 * HOUR + 2000, 'gemini-sub', 2.6, 0)],
    },
  ];
  const cal4M = calibrateQuotaCycle({
    pool: 'gemini',
    windowType: '7d',
    pricingState: syntheticPricing,
    rawSegments: segs4M,
    quotaCalibMode: 'auto',
    minDurationMs: 0,
  });
  assert.equal(cal4M.factors.M.eligible, true, '8% secondary model should unlock M for manual explore');
  assert.equal(cal4M.factors.M.autoEligible, false, '8% secondary model at N=4 must not pass Auto gate');
  assert.equal(cal4M.factors.M.autoReasonCode, 'm_auto_share_or_segs');
  assert.equal(cal4M.subsets.M.exploratory, true);
  assert.equal(cal4M.recommendedSubset, 'base', 'Auto must not adopt exploratory M at N=4');

  // Case 3: Clamped alpha_cache at lower bound 0.05 still retains conservative SE (column not dropped)
  const segsClamp = [
    { startAt: t0, endAt: t0 + HOUR, deltaU: 0.02, qK: 0.0001, turns: [mkTurn(t0 + 1000, 'gemini-main', 2.0, 0.2)] },
    { startAt: t0 + HOUR, endAt: t0 + 2 * HOUR, deltaU: 0.03, qK: 0.0001, turns: [mkTurn(t0 + HOUR + 1000, 'gemini-main', 3.0, 18.0)] },
    { startAt: t0 + 2 * HOUR, endAt: t0 + 3 * HOUR, deltaU: 0.05, qK: 0.0001, turns: [mkTurn(t0 + 2 * HOUR + 1000, 'gemini-main', 5.0, 1.0)] },
    { startAt: t0 + 3 * HOUR, endAt: t0 + 4 * HOUR, deltaU: 0.08, qK: 0.0001, turns: [mkTurn(t0 + 3 * HOUR + 1000, 'gemini-main', 8.0, 35.0)] },
  ];
  const calClamp = calibrateQuotaCycle({
    pool: 'gemini',
    windowType: '7d',
    pricingState: syntheticPricing,
    rawSegments: segsClamp,
    quotaCalibMode: 'auto',
    minDurationMs: 0,
  });
  assert.equal(calClamp.subsets.C.params.cache.value, 0.05, 'lower bound must clamp at ALPHA_CACHE_MIN=0.05');
  assert.equal(calClamp.subsets.C.params.cache.clamped, true);
  assert.ok(calClamp.subsets.C.params.cache.se != null && calClamp.subsets.C.params.cache.se > 0, 'clamped cache param must retain conservative SE');
  assert.ok(calClamp.subsets.C.seBetaMix > 0);

  // Case 4: Every reasonCode emitted in quota_calibrator.mjs is handled in quota_ui.js formatCalibReason
  const calSrc = readFileSync(join(__dirname, '..', 'sidecars', 'lens_panel', 'lib', 'quota_calibrator.mjs'), 'utf-8');
  const quotaUiSrc = readFileSync(join(__dirname, '..', 'sidecars', 'lens_panel', 'web', 'modules', 'quota_ui.js'), 'utf-8');
  const codes = new Set([...calSrc.matchAll(/mkReason\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]));
  assert.ok(codes.size >= 10, 'expected structured reason codes in quota_calibrator.mjs');
  for (const code of codes) {
    assert.ok(quotaUiSrc.includes(`case '${code}':`), `quota_ui.js formatCalibReason missing case '${code}'`);
  }

  // Case 5: Strong Auto model + weak exploratory model must isolate Auto (weak model never leaks into Auto M fit)
  const pricing3 = {
    defaults: {
      defaultAnchors: { gemini: 'gemini-main' },
      models: {
        'gemini-main': mkModel(),
        'gemini-strong': mkModel(),
        'gemini-weak': mkModel(),
      },
    },
    remote: { models: {} },
    overrides: {},
  };
  const segsStrongWeak = [
    { startAt: t0, endAt: t0 + HOUR, deltaU: 0.04, qK: 0.0001, turns: [mkTurn(t0 + 1000, 'gemini-main', 4.0, 0)] },
    { startAt: t0 + HOUR, endAt: t0 + 2 * HOUR, deltaU: 0.08, qK: 0.0001, turns: [mkTurn(t0 + HOUR + 1000, 'gemini-main', 2.0, 0), mkTurn(t0 + HOUR + 2000, 'gemini-strong', 3.0, 0)] },
    { startAt: t0 + 2 * HOUR, endAt: t0 + 3 * HOUR, deltaU: 0.075, qK: 0.0001, turns: [mkTurn(t0 + 2 * HOUR + 1000, 'gemini-main', 5.0, 0), mkTurn(t0 + 2 * HOUR + 2000, 'gemini-strong', 1.0, 0), mkTurn(t0 + 2 * HOUR + 3000, 'gemini-weak', 0.5, 0)] },
    { startAt: t0 + 3 * HOUR, endAt: t0 + 4 * HOUR, deltaU: 0.135, qK: 0.0001, turns: [mkTurn(t0 + 3 * HOUR + 1000, 'gemini-main', 4.5, 0), mkTurn(t0 + 3 * HOUR + 2000, 'gemini-strong', 4.0, 0), mkTurn(t0 + 3 * HOUR + 3000, 'gemini-weak', 1.0, 0)] },
  ];
  const calSW = calibrateQuotaCycle({
    pool: 'gemini',
    windowType: '7d',
    pricingState: pricing3,
    rawSegments: segsStrongWeak,
    quotaCalibMode: 'auto',
    minDurationMs: 0,
  });
  assert.deepEqual(calSW.factors.M.candidateModels, ['gemini-strong'], 'weak exploratory model must not leak into Auto M candidate set');
  assert.equal(calSW.factors.M.autoEligible, true);

  // Case 6: N=0 fallbackPooled uses prior tCrit = studentTCrit95(4) (2.7764), not 1.96
  const calN0 = calibrateQuotaCycle({
    pool: 'gemini',
    windowType: '7d',
    pricingState: syntheticPricing,
    rawSegments: [],
    fallbackPooled: { sumDeltaU: 0.03, sumC: 3.0 },
    minDurationMs: 0,
  });
  assert.ok(Math.abs(calN0.subsets.base.tCrit - 2.7764) < 0.001, 'N=0 fallbackPooled must use t_{0.975, 4}');
});

test('v1.11.2: official early reset within W/2 splits cleanly into disjoint cycles without resetConflict', () => {
  // Scenario A: Real-world early reset (+52.4h < W/2=84h) with rebound & subsequent reset=null anchors
  const c1Cap1 = Date.parse('2026-11-22T14:47:38Z');
  const c1Reset = Date.parse('2026-11-28T16:15:38Z');
  const c1Cap2 = Date.parse('2026-11-23T14:26:00Z');
  const c2Cap1 = Date.parse('2026-11-24T00:46:29Z');
  const c2Reset = Date.parse('2026-11-30T20:40:29Z');
  const c2Cap2 = Date.parse('2026-11-25T01:56:37Z');
  const c2Cap3 = Date.parse('2026-11-25T08:10:43Z');

  const anchorsEarlyReset = [
    { id: 25, pool: 'gemini', window_type: '7d', remaining_pct: 95.42, precision_step: 0.01, captured_at: c1Cap1, reset_at: c1Reset, reset_source: 'explicit', reset_precision_ms: 5 * MIN, created_at: c1Cap1 },
    { id: 44, pool: 'gemini', window_type: '7d', remaining_pct: 45.27, precision_step: 0.01, captured_at: c1Cap2, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: c1Cap2 },
    { id: 45, pool: 'gemini', window_type: '7d', remaining_pct: 98.17, precision_step: 0.01, captured_at: c2Cap1, reset_at: c2Reset, reset_source: 'explicit', reset_precision_ms: 5 * MIN, created_at: c2Cap1 },
    { id: 46, pool: 'gemini', window_type: '7d', remaining_pct: 84.81, precision_step: 0.01, captured_at: c2Cap2, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: c2Cap2 },
    { id: 47, pool: 'gemini', window_type: '7d', remaining_pct: 72.92, precision_step: 0.01, captured_at: c2Cap3, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: c2Cap3 },
  ];

  const descsA = buildCycleDescriptors(anchorsEarlyReset, '7d');
  assert.equal(descsA.length, 2, 'early reset within W/2 must split into 2 cycles');
  assert.equal(descsA[0].resetConflict, false, 'old early-ended cycle must not flag resetConflict');
  assert.equal(descsA[1].resetConflict, false, 'new cycle after early reset must not flag resetConflict');
  assert.deepEqual(descsA[0].anchors.map((a) => a.id), [25, 44], 'old anchors archived into cycle 0');
  assert.deepEqual(descsA[1].anchors.map((a) => a.id), [45, 46, 47], 'new anchors (including reset=null follow-ups) routed to cycle 1');
  assert.ok(descsA[0].endMs <= descsA[1].startMs, 'clamped old cycle end must not overlap new cycle start');
  assert.equal(descsA[1].endMs, c2Reset);

  // Scenario B: Early reset within W/2 without intermediate low anchor (no rebound vs old 95.42%,
  // but old capture predates new cycle's inferred start c2Reset - 7d).
  const anchorsNoRebound = [
    { id: 101, pool: 'gemini', window_type: '7d', remaining_pct: 95.42, precision_step: 0.01, captured_at: c1Cap1, reset_at: c1Reset, reset_source: 'explicit', reset_precision_ms: 5 * MIN, created_at: c1Cap1 },
    { id: 102, pool: 'gemini', window_type: '7d', remaining_pct: 91.50, precision_step: 0.01, captured_at: c2Cap1, reset_at: c2Reset, reset_source: 'explicit', reset_precision_ms: 5 * MIN, created_at: c2Cap1 },
    { id: 103, pool: 'gemini', window_type: '7d', remaining_pct: 82.00, precision_step: 0.01, captured_at: c2Cap2, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: c2Cap2 },
  ];

  const descsB = buildCycleDescriptors(anchorsNoRebound, '7d');
  assert.equal(descsB.length, 2, 'pre-new-start old anchor + forward reset shift must split cleanly');
  assert.equal(descsB[0].resetConflict, false);
  assert.equal(descsB[1].resetConflict, false);
  assert.deepEqual(descsB[0].anchors.map((a) => a.id), [101]);
  assert.deepEqual(descsB[1].anchors.map((a) => a.id), [102, 103]);

  // Scenario C: Intermediate untagged rebound (95% -> 45% -> 98% reset=null) followed by drained
  // explicit reset anchor (35% reset=new) still detects the rebound and splits cleanly.
  const anchorsMidRebound = [
    { id: 201, pool: 'gemini', window_type: '7d', remaining_pct: 95.0, precision_step: 0.01, captured_at: c1Cap1, reset_at: c1Reset, reset_source: 'explicit', reset_precision_ms: 5 * MIN, created_at: c1Cap1 },
    { id: 202, pool: 'gemini', window_type: '7d', remaining_pct: 45.0, precision_step: 0.01, captured_at: c1Cap2, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: c1Cap2 },
    { id: 203, pool: 'gemini', window_type: '7d', remaining_pct: 98.0, precision_step: 0.01, captured_at: c2Cap1, reset_at: null, reset_source: '', reset_precision_ms: null, created_at: c2Cap1 },
    { id: 204, pool: 'gemini', window_type: '7d', remaining_pct: 35.0, precision_step: 0.01, captured_at: c2Cap2, reset_at: c2Reset, reset_source: 'explicit', reset_precision_ms: 5 * MIN, created_at: c2Cap2 },
  ];
  const descsC = buildCycleDescriptors(anchorsMidRebound, '7d');
  assert.equal(descsC.length, 2, 'intermediate rebound before drained explicit reset must still split');
  assert.equal(descsC[0].resetConflict, false);
  assert.equal(descsC[1].resetConflict, false);
  assert.deepEqual(descsC[0].anchors.map((a) => a.id), [201, 202]);
  assert.deepEqual(descsC[1].anchors.map((a) => a.id), [203, 204]);
});

test('5h/7d cross-window coupling computes pricing-free ratio, projects 5h via 7d weights, and detects limiting window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-5h7d-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const t0 = Date.parse('2026-12-01T00:00:00Z');
    const reset7d = t0 + W7D;

    // Seed turns so 7d pool is cleanly calibrated at ~$100 ($1 per 1% of 7d)
    // True 5h pool = $20 (ratio r = 0.20, so 1% of 7d = 5% of 5h).
    const insertTurn = db.prepare(`
      INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, display_name, pool, uncached_in, cache_read, cache_create,
        thinking_out, visible_out, total_out
      ) VALUES (?, ?, 'cli', ?, ?, 'gemini-4-neon', 'Gemini 4 Neon', 'gemini', ?, 0, 0, 0, 0, 0)
    `);
    // Determine exact tokens needed for $1 on gemini-4-neon (uncached_in)
    const per1M = calculateTurnCost(
      { canonical_model_id: 'gemini-4-neon', uncached_in: 1_000_000, cache_read: 0, cache_create: 0, total_out: 0 },
      pricing
    ).costUsd;
    const tokensPerDollar = Math.round(1_000_000 / (per1M || 2.0));

    // Cycle 1 of 5h: [t0, t0 + 5h], spend $8 between t0+1h and t0+3h (7d drops 8%, 5h drops 40%)
    const c1Start = t0 + 1 * HOUR;
    const c1End = t0 + 3 * HOUR;
    const c1Reset5h = t0 + 5 * HOUR;
    insertTurn.run('conv-a', 1, c1Start + 10 * MIN, c1Start + 11 * MIN, 8 * tokensPerDollar);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '7d', remainingPct: 100.0, capturedAt: c1Start, resetAt: reset7d }, c1Start);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '5h', remainingPct: 100.0, capturedAt: c1Start + 2000, resetAt: c1Reset5h }, c1Start + 2000);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '7d', remainingPct: 92.0, capturedAt: c1End, resetAt: reset7d }, c1End);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '5h', remainingPct: 60.0, capturedAt: c1End + 1000, resetAt: c1Reset5h }, c1End + 1000);

    // Cycle 2 of 5h (active): [t0 + 10h, t0 + 15h]
    const c2Start = t0 + 10 * HOUR;
    const c2Mid = t0 + 12 * HOUR;
    const c2Reset5h = t0 + 15 * HOUR;
    // Spend $6 between c2Start and c2Mid -> 7d drops 6% (92 -> 86), 5h drops 30% (100 -> 70)
    insertTurn.run('conv-a', 2, c2Start + 10 * MIN, c2Start + 11 * MIN, 6 * tokensPerDollar);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '7d', remainingPct: 92.0, capturedAt: c2Start, resetAt: reset7d }, c2Start);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '5h', remainingPct: 100.0, capturedAt: c2Start + 1000, resetAt: c2Reset5h }, c2Start + 1000);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '7d', remainingPct: 86.0, capturedAt: c2Mid, resetAt: reset7d }, c2Mid);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '5h', remainingPct: 70.0, capturedAt: c2Mid + 500, resetAt: c2Reset5h }, c2Mid + 500);

    // Cycle 3 of 5h (single anchor + tail spend): [t0 + 20h, t0 + 25h]
    // Only 1 anchor at 90% (no own 5h differential segment yet), then $4 tail spend -> should project 5h to 70%!
    const c3AnchorAt = t0 + 21 * HOUR;
    const c3Reset5h = t0 + 25 * HOUR;
    const nowC3 = t0 + 22 * HOUR;
    addQuotaAnchor(db, { pool: 'gemini', windowType: '5h', remainingPct: 90.0, capturedAt: c3AnchorAt, resetAt: c3Reset5h }, c3AnchorAt);
    insertTurn.run('conv-a', 3, c3AnchorAt + 15 * MIN, c3AnchorAt + 16 * MIN, 4 * tokensPerDollar);

    const status = getQuotaStatus(db, pricing, {}, nowC3);
    const s7 = status.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const s5 = status.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');

    assert.ok(s7.coupling);
    assert.ok(s5.coupling);
    assert.equal(s5.coupling.source, 'observed');
    assert.equal(s5.coupling.pairCount, 2);
    assert.equal(s5.coupling.confidence, 'high');
    assert.ok(Math.abs(s5.coupling.ratio - 0.2) < 0.002, `expected ratio ~0.20, got ${s5.coupling.ratio}`);
    assert.ok(Math.abs(s5.coupling.derived5hPoolUsd - 20) < 0.5, `expected derived5hPoolUsd ~20, got ${s5.coupling.derived5hPoolUsd}`);
    assert.equal(s5.estimation.derivedFrom7d, true);
    assert.equal(s5.estimation.originBootstrap, false);
    assert.ok(Math.abs(s5.projectedRemainingPct - 70) < 1.0, `expected projected 5h ~70%, got ${s5.projectedRemainingPct}`);
    assert.equal(s5.coupling.limitingWindow, '5h', '5h ($14 left) should bind before 7d ($82 left)');

    // Manual ratio override (0.25 -> $25 5h pool -> $4 tail = 16% -> 74% projected)
    const statusManual = getQuotaStatus(db, pricing, { quota5hRatioByPool: { gemini: 0.25 } }, nowC3);
    const s5m = statusManual.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5m.coupling.source, 'manual');
    assert.equal(s5m.coupling.ratio, 0.25);
    assert.equal(s5m.estimation.originBootstrap, false);
    assert.ok(Math.abs(s5m.projectedRemainingPct - 74) < 1.0, `expected manual ratio proj ~74%, got ${s5m.projectedRemainingPct}`);

    // Expired 5h cycle with new inferred spend ($5 -> 25% of $20 -> 75% projected!)
    const nowC4 = t0 + 27 * HOUR;
    insertTurn.run('conv-a', 4, t0 + 26 * HOUR, t0 + 26 * HOUR + 2 * MIN, 5 * tokensPerDollar);
    const statusExpired5h = getQuotaStatus(db, pricing, {}, nowC4);
    const s5exp = statusExpired5h.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5exp.cycleExpired, true);
    assert.equal(s5exp.estimation.status, 'ok');
    assert.equal(s5exp.estimation.originBootstrap, false);
    assert.ok(Math.abs(s5exp.projectedRemainingPct - 75) < 1.5, `expected expired inferred 5h proj ~75%, got ${s5exp.projectedRemainingPct}`);

    // Verify evaluateCalibrationWeightedSpend honors params.models[].value (M-factor weight)
    const mockTurn = {
      canonical_model_id: 'gemini-4-hydrogen',
      uncached_in: 1_000_000,
      cache_read: 0,
      cache_create: 0,
      total_out: 0,
    };
    const baseEval = evaluateCalibrationWeightedSpend([mockTurn], pricing, {
      activeSubset: 'base',
      promoAssumption: 'effective',
      subsets: { base: { params: { models: [{ canonicalId: 'gemini-4-hydrogen', value: 1.0 }], cache: { value: 1.0 }, output: { value: 1.0 } } } },
    });
    const mEval = evaluateCalibrationWeightedSpend([mockTurn], pricing, {
      activeSubset: 'M',
      promoAssumption: 'effective',
      subsets: { M: { params: { models: [{ canonicalId: 'gemini-4-hydrogen', value: 2.5 }], cache: { value: 1.0 }, output: { value: 1.0 } } } },
    });
    assert.equal(baseEval.usedWeights, false);
    assert.equal(mEval.usedWeights, true);
    assert.ok(Math.abs(mEval.weightedUsd - baseEval.rawUsd * 2.5) < 1e-6, 'M-factor params.models[].value must scale weightedUsd');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('limitingWindow converts 5h/7d to shared units when ratio is known without USD, returns null when uncalibrated, and tie recommendations stay neutral', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-limit-unit-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const now = Date.parse('2026-06-10T12:00:00Z');
    const reset7d = now + 4 * DAY;
    const reset5h = now + 3 * HOUR;

    // Single anchor per window -> no USD calibration yet!
    // 5h = 42%, 7d = 12%, manual ratio P5h/P7d = 0.10 -> 5h effective = 4.2% of 7d < 12% => 5h binds!
    addQuotaAnchor(db, { pool: 'gemini', windowType: '7d', remainingPct: 12.0, capturedAt: now - 5 * MIN, resetAt: reset7d }, now - 5 * MIN);
    addQuotaAnchor(db, { pool: 'gemini', windowType: '5h', remainingPct: 42.0, capturedAt: now - 5 * MIN, resetAt: reset5h }, now - 5 * MIN);

    const stRatio = getQuotaStatus(db, pricing, { quota5hRatioByPool: { gemini: 0.10 } }, now);
    const s5Ratio = stRatio.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Ratio.coupling.limitingWindow, '5h', '42% * 0.10 = 4.2% < 12% must report 5h as limiting');

    // Reverse case: 5h = 90%, 7d = 5%, ratio = 0.10 -> 5h effective = 9% > 5% => 7d binds!
    addQuotaAnchor(db, { pool: '3p', windowType: '7d', remainingPct: 5.0, capturedAt: now - 5 * MIN, resetAt: reset7d }, now - 5 * MIN);
    addQuotaAnchor(db, { pool: '3p', windowType: '5h', remainingPct: 90.0, capturedAt: now - 5 * MIN, resetAt: reset5h }, now - 5 * MIN);
    const stRev = getQuotaStatus(db, pricing, { quota5hRatioByPool: { '3p': 0.10 } }, now);
    const s5Rev = stRev.summaries.find((s) => s.pool === '3p' && s.windowType === '5h');
    assert.equal(s5Rev.coupling.limitingWindow, '7d', '90% * 0.10 = 9% > 5% must report 7d as limiting');

    // Balanced case: 5h = 50%, 7d = 5%, ratio = 0.10 -> 5h effective = 5% == 5% => balanced
    addQuotaAnchor(db, { pool: '3p', windowType: '5h', remainingPct: 50.0, capturedAt: now - 2 * MIN, resetAt: reset5h }, now - 2 * MIN);
    const stBal = getQuotaStatus(db, pricing, { quota5hRatioByPool: { '3p': 0.10 } }, now);
    const s5Bal = stBal.summaries.find((s) => s.pool === '3p' && s.windowType === '5h');
    assert.equal(s5Bal.coupling.limitingWindow, 'balanced', '50% * 0.10 = 5% vs 5% 7d must report balanced');

    // Zero 7d vs >0 5h without ratio -> 7d binds
    addQuotaAnchor(db, { pool: '3p', windowType: '7d', remainingPct: 0.0, capturedAt: now - 1 * MIN, resetAt: reset7d }, now - 1 * MIN);
    const stZero7 = getQuotaStatus(db, pricing, {}, now);
    const s5Zero7 = stZero7.summaries.find((s) => s.pool === '3p' && s.windowType === '5h');
    assert.equal(s5Zero7.coupling.limitingWindow, '7d', '0% 7d vs 50% 5h must report 7d even without ratio');

    // Unknown ratio & no USD -> must NOT compare incomparable raw % (return null)
    const stUnknown = getQuotaStatus(db, pricing, {}, now);
    const s5Unk = stUnknown.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Unk.coupling.limitingWindow, null, 'unknown ratio without USD must not guess from raw %');

    // Zero-window case: 5h = 0% vs 7d = 12% without ratio -> 0 is 0 in any unit => 5h binds!
    addQuotaAnchor(db, { pool: 'gemini', windowType: '5h', remainingPct: 0.0, capturedAt: now - 1 * MIN, resetAt: reset5h }, now - 1 * MIN);
    const stZero = getQuotaStatus(db, pricing, {}, now);
    const s5Zero = stZero.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Zero.coupling.limitingWindow, '5h', '0% 5h vs 12% 7d must report 5h even without ratio');

    // Verify computeRecommendedAccounts does not arbitrarily pick first on exact tie without USD or with asymmetric USD
    const { readFileSync } = await import('node:fs');
    const vm = await import('node:vm');
    const quotaUiSrc = readFileSync(new URL('../sidecars/lens_panel/web/modules/quota_ui.js', import.meta.url), 'utf8');
    const ctxObj = { window: {} };
    vm.runInNewContext(quotaUiSrc, ctxObj);
    const ui = ctxObj.window.__AGY_LENS_MODULES__.quotaUi.createQuotaUi({
      state: { config: {}, accountsState: {} },
      t: (k) => k,
      isReadOnlyMode: () => false,
      renderCustomDropdown: () => '',
      renderQuotaAutoBar: () => '',
      fmt: { num: (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d) },
    });
    const mkEntry = (id, impliedRemainingUsd) => ({
      account: { id },
      summaries: [{
        pool: 'gemini',
        windowType: '7d',
        cycleExpired: false,
        latestAnchor: { remainingPct: 50 },
        estimation: impliedRemainingUsd != null ? { impliedRemainingUsd } : {},
      }],
    });
    assert.equal(ui.computeRecommendedAccounts([mkEntry('A'), mkEntry('B')]).bestGeminiId, '');
    assert.equal(ui.computeRecommendedAccounts([mkEntry('B'), mkEntry('A')]).bestGeminiId, '');
    assert.equal(ui.computeRecommendedAccounts([mkEntry('A', 40), mkEntry('B')]).bestGeminiId, '', 'asymmetric missing USD must not break tie');
    assert.equal(ui.computeRecommendedAccounts([mkEntry('A', 80), mkEntry('B', 40)]).bestGeminiId, 'A', 'both valid USD with >15% gap should pick higher');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('global official resets handle immediate and retroactive boundaries across accounts, preserve calibration, and undo losslessly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-global-reset-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    ensureAccountSchema(db);
    const pricing = loadPricingState(dir);
    const accB = createAccount(db, { name: 'Work B' }).account;
    const accC = createAccount(db, { name: 'Alt C' }).account;

    const base = Date.parse('2026-06-01T00:00:00Z');
    const resetOrig = base + 7 * DAY;
    const now = base + 4 * DAY;

    // Account switches so turns route cleanly:
    // [base, base+2d) -> default; [base+2d, base+3d) -> accB; [base+3d, +inf) -> accC
    addAccountSwitch(db, { source: 'cli', accountId: 'default', effectiveFromMs: base - DAY });
    addAccountSwitch(db, { source: 'cli', accountId: accB.id, effectiveFromMs: base + 2 * DAY });
    addAccountSwitch(db, { source: 'cli', accountId: accC.id, effectiveFromMs: base + 3 * DAY });

    const insTurn = db.prepare(`
      INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, display_name, pool, uncached_in, cache_read, cache_create,
        thinking_out, visible_out, total_out
      ) VALUES (?, ?, 'cli', ?, ?, 'gemini-4-neon', 'Gemini 4 Neon', 'gemini', ?, 0, 0, 0, 0, 0)
    `);

    // Pre-reset anchors + calibration turns on default (Gemini 7d + 3p 7d) and accB (Gemini 7d) and accC (Gemini 7d)
    addQuotaAnchor(db, { accountId: 'default', pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: base + 2 * HOUR, resetAt: resetOrig }, base + 2 * HOUR);
    insTurn.run('c-def-1', 1, base + 4 * HOUR, base + 4 * HOUR, 10_000_000);
    addQuotaAnchor(db, { accountId: 'default', pool: 'gemini', windowType: '7d', remainingPct: 40, capturedAt: base + 6 * HOUR, resetAt: resetOrig }, base + 6 * HOUR);
    addQuotaAnchor(db, { accountId: 'default', pool: '3p', windowType: '7d', remainingPct: 60, capturedAt: base + 6 * HOUR, resetAt: resetOrig }, base + 6 * HOUR);

    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 15, capturedAt: base + 2 * DAY + HOUR, resetAt: base + 9 * DAY }, base + 2 * DAY + HOUR);
    addQuotaAnchor(db, { accountId: accC.id, pool: 'gemini', windowType: '7d', remainingPct: 30, capturedAt: base + 3 * DAY + HOUR, resetAt: base + 10 * DAY }, base + 3 * DAY + HOUR);

    // 1. Immediate official global reset at `now` for Gemini pool only
    const grNow = addQuotaGlobalReset(db, { resetAt: now, pools: ['gemini'], windows: ['7d', '5h'], note: 'Official maintenance reset' }, now);
    assert.equal(listQuotaGlobalResets(db).length, 1);

    const stNow = getQuotaStatus(db, pricing, { accountId: 'all' }, now);
    assert.equal(stNow.globalResets.length, 1);

    const defEntry = stNow.byAccount.find((e) => e.account.id === 'default');
    const defGem7 = defEntry.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const def3p7 = defEntry.summaries.find((s) => s.pool === '3p' && s.windowType === '7d');
    assert.equal(defGem7.cycleExpired, true);
    assert.equal(defGem7.cycleState, 'awaiting_activity', 'no post-reset turns -> awaiting_activity (timer paused)');
    assert.equal(defGem7.cycleWindowStart, null);
    assert.equal(defGem7.cycleResetAt, null);
    assert.equal(defGem7.officialResetAt, now);
    assert.ok(defGem7.previousCycleEstimation?.estimatedPoolUsd > 0, 'preserves pre-reset USD cap calibration');
    assert.equal(def3p7.cycleExpired, false, '3p pool must remain untouched when reset targets gemini only');

    const bEntry = stNow.byAccount.find((e) => e.account.id === accB.id);
    const bGem7 = bEntry.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(bGem7.cycleExpired, true);
    assert.equal(bGem7.cycleState, 'awaiting_activity');
    assert.equal(bGem7.officialResetAt, now);

    // 2. Delete official reset -> all accounts losslessly revert to active cycles
    assert.equal(deleteQuotaGlobalReset(db, grNow.id), true);
    const stReverted = getQuotaStatus(db, pricing, { accountId: 'all' }, now);
    const defGemReverted = stReverted.byAccount.find((e) => e.account.id === 'default').summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(defGemReverted.cycleExpired, false);
    assert.equal(defGemReverted.latestAnchor.remainingPct, 40);

    // 3. Retroactive official reset at `tPast = base + 3d + 3h`:
    //    - accC has a turn at tPast + 2h (no post-reset anchor yet) -> starts timer at tPast + 2h!
    //    - default has NO turns after tPast -> stays awaiting_activity!
    const tPast = base + 3 * DAY + 3 * HOUR;
    const firstTurnC = tPast + 2 * HOUR;
    insTurn.run('c-after-reset', 1, firstTurnC, firstTurnC, 5_000_000);
    addQuotaGlobalReset(db, { resetAt: tPast, pools: ['gemini'], windows: ['7d', '5h'], note: 'Retroactive reset' }, now);

    const stRetro = getQuotaStatus(db, pricing, { accountId: 'all' }, now);
    const cGem7 = stRetro.byAccount.find((e) => e.account.id === accC.id).summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(cGem7.cycleExpired, true);
    assert.equal(cGem7.cycleState, 'expired_inferred');
    assert.equal(cGem7.cycleWindowStart, firstTurnC, 'timer starts strictly at first turn after official reset');
    assert.equal(cGem7.cycleResetAt, firstTurnC + 7 * DAY);
    assert.equal(cGem7.officialResetAt, tPast);
    assert.ok(cGem7.cycleSpendUsd > 0);

    // 4. Post-reset anchor logged on accC WITHOUT explicit resetAt -> Path B infers start from firstTurnC
    addQuotaAnchor(db, { accountId: accC.id, pool: 'gemini', windowType: '7d', remainingPct: 88, capturedAt: firstTurnC + HOUR }, now);
    const stPostAnchor = getQuotaStatus(db, pricing, { accountId: accC.id }, now);
    const cGemPost = stPostAnchor.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(cGemPost.cycleExpired, false);
    assert.equal(cGemPost.cycleInferred, true);
    assert.equal(cGemPost.cycleWindowStart, firstTurnC);
    assert.equal(cGemPost.cycleResetAt, firstTurnC + 7 * DAY);
    assert.ok(cGemPost.preFirstAnchorSpendUsd > 0);
    assert.equal(cGemPost.officialResetAt, tPast);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compute5hTo7dRatio uses order-preserving optimal matching for staggered manual anchors and prefers exact same-batch pairs', () => {
  const base = Date.parse('2026-06-15T12:00:00Z');
  const S = 1000;

  // GPT exact repro: 5h at [0s: 100%, 150s: 80%], 7d at [-75s: 100%, 50s: 98%]
  // Greedy nearest picks (0s <-> 50s) leaving (-75s, 150s) at 225s > 120s -> pairCount=0!
  // Monotone optimal DP pairs (-75s <-> 0s, dt=75s) and (50s <-> 150s, dt=100s) -> ratio = 2/20 = 0.10!
  const rows5h = [
    { id: 1, captured_at: base, remaining_pct: 100, precision_step: 0.1, anchor_source: 'manual' },
    { id: 2, captured_at: base + 150 * S, remaining_pct: 80, precision_step: 0.1, anchor_source: 'manual' },
  ];
  const rows7d = [
    { id: 10, captured_at: base - 75 * S, remaining_pct: 100, precision_step: 0.1, anchor_source: 'manual' },
    { id: 11, captured_at: base + 50 * S, remaining_pct: 98, precision_step: 0.1, anchor_source: 'manual' },
  ];
  const cycles5h = [{ key: 'c5', anchorIds: [1, 2] }];
  const cycles7d = [{ key: 'c7', anchorIds: [10, 11] }];

  const res = compute5hTo7dRatio(rows5h, rows7d, { cycles5h, cycles7d });
  assert.equal(res.pairCount, 1, 'staggered manual anchors within 120s must yield 1 valid ratio segment');
  assert.equal(res.ratio, 0.1, 'delta7d=2% / delta5h=20% must yield 0.10');
  assert.equal(res.hasApproximatePairs, true, 'staggered (>5s) pairs must be flagged approximate');

  // Same-batch exact capture priority + unassigned anchor must not steal matches
  const batch5h = [
    { id: 20, captured_at: base, remaining_pct: 99, precision_step: 0.1, anchor_source: 'manual' },
    { id: 21, captured_at: base + 50 * S, remaining_pct: 100, precision_step: 0.01, anchor_source: 'auto_agy_cli' },
    { id: 22, captured_at: base + 500 * S, remaining_pct: 80, precision_step: 0.01, anchor_source: 'auto_agy_cli' },
    // Unassigned anchor (not in cycles5h) at exact 500s should be ignored
    { id: 99, captured_at: base + 500 * S, remaining_pct: 10, precision_step: 0.01, anchor_source: 'auto_agy_cli' },
  ];
  const batch7d = [
    { id: 31, captured_at: base + 50 * S, remaining_pct: 100, precision_step: 0.01, anchor_source: 'auto_agy_cli' },
    { id: 32, captured_at: base + 500 * S, remaining_pct: 98, precision_step: 0.01, anchor_source: 'auto_agy_cli' },
  ];
  const resBatch = compute5hTo7dRatio(batch5h, batch7d, {
    cycles5h: [{ key: 'c5b', anchorIds: [20, 21, 22] }],
    cycles7d: [{ key: 'c7b', anchorIds: [31, 32] }],
  });
  assert.equal(resBatch.pairCount, 1);
  assert.equal(resBatch.ratio, 0.1);
  assert.equal(resBatch.hasApproximatePairs, false, 'exact same-batch pairs must win over staggered manual anchor');
});



