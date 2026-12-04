import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import {
  buildTurnAccountSql,
  createAccount,
  addAccountSwitch,
  setConversationAccountOverride,
  rebuildAccountIntervals,
} from '../sidecars/lens_panel/lib/accounts.mjs';
import {
  getAnalytics,
  localDateKey,
  openTelemetryCacheDb,
  rebuildIndex,
} from '../sidecars/lens_panel/lib/indexer.mjs';
import { calculateTurnCost, loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import {
  addQuotaAnchor,
  computeSummaryForPair,
  getQuotaStatus,
} from '../sidecars/lens_panel/lib/quota.mjs';
import { queryRequestsPage } from '../sidecars/lens_panel/lib/request_speed.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';
import {
  findFirstTurnTimestampAfter,
  loadAccountQueryContext,
  queryAggregatedSpend,
  queryRawTurnsInRange,
  resolveTurnAccountInMemory,
} from '../sidecars/lens_panel/lib/turn_query.mjs';

function makeSeededRng(seed = 123456789) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function assertClose(actual, expected, msg = '') {
  const diff = Math.abs(actual - expected);
  const tol = Math.max(1e-7, Math.abs(expected) * 1e-9);
  assert.ok(diff <= tol, `${msg}: actual=${actual}, expected=${expected}, diff=${diff}, tol=${tol}`);
}

test('property fuzz: turn_query span clipping + overrides + NULL partition match buildTurnAccountSql across 300 randomized scenarios', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-fuzz-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricingState = loadPricingState(dir);
    const rng = makeSeededRng(20261204);
    const baseTs = Date.UTC(2026, 10, 1, 0, 0, 0);

    // Create 3 accounts
    createAccount(db, { name: 'Acc B', tier: 'ultra_5x' }, baseTs);
    createAccount(db, { name: 'Acc C', tier: 'pro' }, baseTs);
    const accIds = db.prepare('SELECT id FROM accounts ORDER BY sort_order ASC').all().map((r) => r.id);
    assert.equal(accIds.length, 3);

    // Add 12 switches across all / cli / desktop (some overlapping!)
    const swSources = ['all', 'cli', 'desktop'];
    const switchNowMs = baseTs + 15 * 86_400_000;
    for (let i = 0; i < 12; i++) {
      const src = swSources[Math.floor(rng() * swSources.length)];
      const acc = accIds[Math.floor(rng() * accIds.length)];
      const eff = baseTs + Math.floor(rng() * 10 * 86_400_000);
      addAccountSwitch(db, { accountId: acc, source: src, effectiveFromMs: eff }, switchNowMs + i);
    }

    // Populate 600 turns across 30 conversations (including NULL completed_at_ms, ts=0, cli/desktop/unknown source)
    const convIds = Array.from({ length: 30 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    // Override 8 conversations
    for (let i = 0; i < 8; i++) {
      setConversationAccountOverride(db, { conversationId: convIds[i], accountId: accIds[i % accIds.length] }, baseTs + 100);
    }

    const insTurn = db.prepare(
      `INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, raw_model_id, pool,
        uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const stepByConv = new Map();
    const models = [
      { cid: 'gemini-4-neon', pool: 'gemini' },
      { cid: 'gemini-4-carbon', pool: 'gemini' },
      { cid: 'claude-opus-5-5', pool: '3p' },
      { cid: 'unpriced-mystery-model', pool: 'gemini' },
    ];
    for (let i = 0; i < 600; i++) {
      const cid = convIds[Math.floor(rng() * convIds.length)];
      const step = (stepByConv.get(cid) || 0) + 1;
      stepByConv.set(cid, step);
      const srcRoll = rng();
      const src = srcRoll < 0.48 ? 'cli' : srcRoll < 0.96 ? 'desktop' : 'other_src';
      const ts = baseTs + Math.floor(rng() * 12 * 86_400_000);
      const isNullComp = rng() < 0.08;
      const isZeroTs = !isNullComp && rng() < 0.03;
      const createdMs = isZeroTs ? 0 : ts - 1000;
      const completedMs = isNullComp ? null : isZeroTs ? 0 : ts;
      const m = models[Math.floor(rng() * models.length)];
      insTurn.run(
        cid,
        step,
        src,
        createdMs,
        completedMs,
        m.cid,
        m.cid,
        m.pool,
        Math.floor(rng() * 5000),
        Math.floor(rng() * 50000),
        Math.floor(rng() * 2000),
        Math.floor(rng() * 800),
        Math.floor(rng() * 600),
        Math.floor(rng() * 1400)
      );
    }

    const accCtx = loadAccountQueryContext(db);
    const { joinSql, exprSql } = buildTurnAccountSql('t');

    // Verify resolveTurnAccountInMemory matches SQL buildTurnAccountSql on ALL 600 rows
    const allSqlAcc = db
      .prepare(`SELECT t.*, (${exprSql}) AS sql_acc FROM turns t ${joinSql}`)
      .all();
    for (const r of allSqlAcc) {
      assert.equal(
        resolveTurnAccountInMemory(r, accCtx),
        r.sql_acc,
        `in-memory account mismatch for ${r.conversation_id}#${r.step_idx} src=${r.source} comp=${r.completed_at_ms}`
      );
    }

    // 300 randomized range/account/pool/null-mode queries
    const queryAccs = ['all', ...accIds, 'unattributed'];
    const queryPools = [null, 'gemini', '3p'];
    for (let trial = 0; trial < 300; trial++) {
      const a = baseTs + Math.floor(rng() * 11 * 86_400_000);
      const b = a + 1 + Math.floor(rng() * 4 * 86_400_000);
      const targetAcc = queryAccs[Math.floor(rng() * queryAccs.length)];
      const pool = queryPools[Math.floor(rng() * queryPools.length)];
      const includeNullCompleted = rng() < 0.5;
      const allowedSources = rng() < 0.4 ? ['cli', 'desktop'] : null;

      // Ground truth via buildTurnAccountSql
      const conds = [];
      const params = [];
      if (pool === 'gemini') conds.push("t.pool IN ('gemini', 'argon')");
      else if (pool === '3p') conds.push("t.pool = '3p'");
      if (allowedSources) {
        conds.push(`t.source IN (${allowedSources.map(() => '?').join(',')})`);
        params.push(...allowedSources);
      }
      if (includeNullCompleted) {
        conds.push('COALESCE(t.completed_at_ms, t.created_at_ms, 0) > ? AND COALESCE(t.completed_at_ms, t.created_at_ms, 0) <= ?');
        params.push(a, b);
      } else {
        conds.push('t.completed_at_ms > ? AND t.completed_at_ms <= ?');
        params.push(a, b);
      }
      if (targetAcc !== 'all') {
        conds.push(`(${exprSql}) = ?`);
        params.push(targetAcc);
      }
      const gtRows = db
        .prepare(`SELECT t.*, (${exprSql}) AS sql_acc FROM turns t ${joinSql} WHERE ${conds.join(' AND ')}`)
        .all(...params);
      const gtKeys = gtRows.map((r) => `${r.conversation_id}:${r.step_idx}`).sort();
      let gtSpend = 0;
      for (const r of gtRows) {
        const c = calculateTurnCost(r, pricingState);
        if (!c.unpriced) gtSpend += c.costUsd;
      }

      const fastRaw = queryRawTurnsInRange(db, {
        accCtx,
        pool,
        accountId: targetAcc,
        startExcl: a,
        endIncl: b,
        allowedSources,
        includeNullCompleted,
        selectColsAliased: 't.*',
        enrichAccount: true,
      });
      const fastKeys = fastRaw.map((r) => `${r.conversation_id}:${r.step_idx}`).sort();
      assert.deepEqual(
        fastKeys,
        gtKeys,
        `trial ${trial} raw turn set mismatch (acc=${targetAcc}, pool=${pool}, null=${includeNullCompleted})`
      );
      for (const r of fastRaw) {
        const gtRow = gtRows.find((g) => g.conversation_id === r.conversation_id && g.step_idx === r.step_idx);
        assert.equal(r.resolved_acc, gtRow.sql_acc);
      }

      const fastAgg = queryAggregatedSpend(db, pricingState, {
        accCtx,
        pool,
        accountId: targetAcc,
        startExcl: a,
        endIncl: b,
        allowedSources,
        includeNullCompleted,
      });
      assert.equal(fastAgg.turnsCount, gtRows.length, `trial ${trial} turnsCount mismatch`);
      assertClose(fastAgg.spendUsd, gtSpend, `trial ${trial} spendUsd mismatch`);
    }

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pricing SQL aggregation exactness: visible_out NULL/overflow/negative, fractional thresholds, day_bucket=0, empty canonical_model_id, argon, and minimal legacy schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-price-eq-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const basePricing = loadPricingState(dir);
    // Inject custom multi-slice fractional thresholds, override on 'unknown', and 1970 vs 2020 slice
    const pricingState = {
      ...basePricing,
      defaults: {
        ...basePricing.defaults,
        models: {
          ...basePricing.defaults.models,
          'frac-model': {
            pool: 'gemini',
            rates: [
              {
                effective_from: '1970-01-01',
                input_per_1m: 1.0,
                output_per_1m: 2.0,
                thinking_per_1m: 3.0,
                cache_read_per_1m: 0.1,
                cache_write_per_1m: 1.0,
                long_context_threshold: 10.5,
                input_above_per_1m: 5.0,
                output_above_per_1m: 10.0,
                thinking_above_per_1m: 12.0,
                cache_read_above_per_1m: 0.5,
                cache_write_above_per_1m: 5.0,
              },
              {
                effective_from: '2020-01-01',
                input_per_1m: 3.0,
                output_per_1m: 6.0,
                thinking_per_1m: 9.0,
                cache_read_per_1m: 0.3,
                cache_write_per_1m: 3.0,
                long_context_threshold: 11.25,
                input_above_per_1m: 15.0,
                output_above_per_1m: 30.0,
                thinking_above_per_1m: 45.0,
                cache_read_above_per_1m: 1.5,
                cache_write_above_per_1m: 15.0,
              },
            ],
          },
        },
      },
      overrides: {
        unknown: {
          pool: 'gemini',
          input_per_1m: 2.0,
          output_per_1m: 4.0,
          thinking_per_1m: 4.0,
          cache_read_per_1m: 0.2,
          cache_write_per_1m: 2.0,
          long_context_threshold: 100,
          input_above_per_1m: 8.0,
          output_above_per_1m: 16.0,
        },
      },
    };

    const ts1970 = 1000; // day_bucket === 0!
    const ts2026 = Date.UTC(2026, 11, 2, 12, 0, 0);
    const tsPromo = Date.UTC(2026, 10, 15, 12, 0, 0); // gemini-4-carbon 50% promo

    const cases = [
      // day_bucket === 0 (1970-01-01), prompt=11 > 10.5 -> longContext=true in 1970 slice
      { cid: 'frac-model', pool: 'gemini', ts: ts1970, ui: 11, cr: 0, cc: 0, th: 50, vo: 40, tot: 100 },
      // 2026 slice: prompt=11 <= 11.25 -> longContext=false! (must NOT be misclassified by T+1=11.5)
      { cid: 'frac-model', pool: 'gemini', ts: ts2026, ui: 11, cr: 0, cc: 0, th: 50, vo: 40, tot: 100 },
      // 2026 slice: prompt=12 > 11.25 -> longContext=true
      { cid: 'frac-model', pool: 'gemini', ts: ts2026, ui: 12, cr: 0, cc: 0, th: 50, vo: 40, tot: 100 },
      // visible_out + thinking_out > total_out (overflow)
      { cid: 'gemini-4-neon', pool: 'gemini', ts: ts2026, ui: 1000, cr: 5000, cc: 200, th: 600, vo: 500, tot: 900 },
      // visible_out + thinking_out < total_out (extraOut > 0)
      { cid: 'gemini-4-neon', pool: 'gemini', ts: ts2026, ui: 1000, cr: 5000, cc: 200, th: 600, vo: 300, tot: 1200 },
      // visible_out = 0, total_out < thinking_out
      { cid: 'gemini-4-neon', pool: 'gemini', ts: ts2026, ui: 1000, cr: 5000, cc: 200, th: 600, vo: 0, tot: 400 },
      // negative values
      { cid: 'gemini-4-neon', pool: 'gemini', ts: ts2026, ui: -50, cr: -10, cc: 100, th: -20, vo: -30, tot: 50 },
      // empty canonical_model_id -> hits 'unknown' override (>100 long context)
      { cid: '', pool: 'gemini', ts: ts2026, ui: 150, cr: 0, cc: 0, th: 10, vo: 20, tot: 30 },
      // legacy pool='argon' + promo date slice
      { cid: 'gemini-4-carbon', pool: 'argon', ts: tsPromo, ui: 5000, cr: 20000, cc: 1000, th: 500, vo: 500, tot: 1000 },
      // unpriced model (must stay counted in turnsCount, contribute $0 to spendUsd)
      { cid: 'totally-unpriced-xyz', pool: 'gemini', ts: ts2026, ui: 5000, cr: 0, cc: 0, th: 0, vo: 100, tot: 100 },
    ];

    const ins = db.prepare(
      `INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, raw_model_id, pool,
        uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
      ) VALUES ('conv-edge', ?, 'cli', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let step = 1;
    for (const c of cases) {
      ins.run(step++, c.ts - 10, c.ts, c.cid, c.cid || 'raw-fallback', c.pool, c.ui, c.cr, c.cc, c.th, c.vo, c.tot);
    }

    const allRows = db.prepare('SELECT * FROM turns').all();
    let expectedSpend = 0;
    const expectedByModel = new Map();
    for (const r of allRows) {
      const c = calculateTurnCost(r, pricingState);
      if (!c.unpriced) {
        expectedSpend += c.costUsd;
        const k = r.canonical_model_id || 'unknown';
        expectedByModel.set(k, (expectedByModel.get(k) || 0) + c.costUsd);
      }
    }

    const gotByModel = new Map();
    const res = queryAggregatedSpend(db, pricingState, {
      pool: 'gemini',
      accountId: 'all',
      startExcl: 0,
      endIncl: ts2026 + 1000,
      modelSpendMap: gotByModel,
    });
    assert.equal(res.turnsCount, cases.length, 'unpriced turn must still be counted in turnsCount');
    assertClose(res.spendUsd, expectedSpend, 'total spendUsd across all edge cases');
    for (const [m, v] of expectedByModel.entries()) {
      assertClose(gotByModel.get(m) || 0, v, `modelSpendMap[${m}]`);
    }

    db.close();

    // Minimal legacy DB missing created_at_ms, visible_out, thinking_out, and account_intervals
    const minDb = new DatabaseSync(':memory:');
    minDb.exec(`
      CREATE TABLE turns (
        completed_at_ms INTEGER,
        canonical_model_id TEXT,
        pool TEXT,
        uncached_in INTEGER,
        cache_read INTEGER,
        cache_create INTEGER,
        total_out INTEGER
      );
      INSERT INTO turns VALUES (${ts2026}, 'gemini-4-neon', 'gemini', 2000, 10000, 500, 800);
    `);
    const minRow = minDb.prepare('SELECT * FROM turns').get();
    const minExpected = calculateTurnCost(minRow, basePricing).costUsd;
    const minRes = queryAggregatedSpend(minDb, basePricing, {
      pool: 'gemini',
      accountId: 'all',
      startExcl: 0,
      endIncl: ts2026 + 1000,
    });
    assert.equal(minRes.turnsCount, 1);
    assertClose(minRes.spendUsd, minExpected, 'minimal legacy schema spendUsd');
    minDb.close();

    // Nullable visible_out schema fixture (visible_out IS NULL both with total_out > thinking_out and total_out < thinking_out)
    const nullVoDb = new DatabaseSync(':memory:');
    nullVoDb.exec(`
      CREATE TABLE turns (
        completed_at_ms INTEGER,
        canonical_model_id TEXT,
        pool TEXT,
        uncached_in INTEGER,
        cache_read INTEGER,
        cache_create INTEGER,
        thinking_out INTEGER,
        visible_out INTEGER,
        total_out INTEGER
      );
      INSERT INTO turns VALUES (${ts2026}, 'gemini-4-neon', 'gemini', 1000, 5000, 200, 600, NULL, 1000);
      INSERT INTO turns VALUES (${ts2026}, 'gemini-4-neon', 'gemini', 1000, 5000, 200, 600, NULL, 400);
    `);
    const nullVoRows = nullVoDb.prepare('SELECT * FROM turns').all();
    const nullVoExpected = nullVoRows.reduce((s, r) => s + calculateTurnCost(r, basePricing).costUsd, 0);
    const nullVoRes = queryAggregatedSpend(nullVoDb, basePricing, {
      pool: 'gemini',
      accountId: 'all',
      startExcl: 0,
      endIncl: ts2026 + 1000,
    });
    assert.equal(nullVoRes.turnsCount, 2);
    assertClose(nullVoRes.spendUsd, nullVoExpected, 'nullable visible_out spendUsd');
    nullVoDb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota rollover multi-source + override earliest selection, same-ms turns, and calibration bit-for-bit parity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-rollover-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricingState = loadPricingState(dir);
    const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
    const expiryMs = nowMs - 2 * 3600_000; // 2h ago (within 5h window)

    const accB = createAccount(db, { name: 'Acc B', tier: 'ultra_5x' }, nowMs - 10 * 86_400_000).account;
    // Both cli and desktop belong to accB
    addAccountSwitch(db, { accountId: accB.id, source: 'all', effectiveFromMs: nowMs - 8 * 86_400_000 }, nowMs - 8 * 86_400_000);
    // An extra conversation belonging to accB via override even though created on a different time/source
    const ovConvId = 'aaaa0000-0000-4000-8000-000000000001';
    const defConvId = 'bbbb0000-0000-4000-8000-000000000002';
    setConversationAccountOverride(db, { conversationId: ovConvId, accountId: accB.id }, nowMs - 5 * 3600_000);

    const ins = db.prepare(
      `INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, raw_model_id, pool,
        uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
      ) VALUES (?, ?, ?, ?, ?, 'gemini-4-neon', 'gemini-4-neon', 'gemini', 10000, 0, 0, 0, 1000, 1000)`
    );
    // cli first turn at expiry + 90m
    ins.run('cccc0000-0000-4000-8000-000000000001', 1, 'cli', expiryMs + 90 * 60_000 - 100, expiryMs + 90 * 60_000);
    // desktop first turn at expiry + 10m (earlier than cli!)
    ins.run('dddd0000-0000-4000-8000-000000000002', 1, 'desktop', expiryMs + 10 * 60_000 - 100, expiryMs + 10 * 60_000);
    // override conversation has TWO turns at the EXACT SAME timestamp expiry + 5m (earliest of all!)
    const earliestTs = expiryMs + 5 * 60_000;
    ins.run(ovConvId, 1, 'cli', earliestTs - 100, earliestTs);
    ins.run(ovConvId, 2, 'cli', earliestTs - 100, earliestTs);

    const firstTs = findFirstTurnTimestampAfter(db, {
      pool: 'gemini',
      accountId: accB.id,
      startExcl: expiryMs,
      endIncl: nowMs,
    });
    assert.equal(firstTs, earliestTs, 'must find earliest turn across cli, desktop, and overrides (never early-stop)');

    // Expired 5h anchor ending at expiryMs
    addQuotaAnchor(db, {
      accountId: accB.id,
      pool: 'gemini',
      windowType: '5h',
      remainingPct: 50,
      capturedAt: expiryMs - 3600_000,
      resetAt: expiryMs,
      resetPrecisionMs: 1000,
    }, nowMs);

    const status = getQuotaStatus(db, pricingState, { accountId: accB.id, pool: 'gemini', windowType: '5h' }, nowMs);
    const s5 = status.summaries[0];
    assert.equal(s5.cycleState, 'expired_inferred');
    assert.equal(s5.cycleWindowStart, earliestTs);
    // All 4 post-expiry turns (including both same-ms turns at earliestTs) must be counted!
    const singleTurnCost = calculateTurnCost(
      { canonical_model_id: 'gemini-4-neon', completed_at_ms: earliestTs, uncached_in: 10000, cache_read: 0, cache_create: 0, thinking_out: 0, visible_out: 1000, total_out: 1000 },
      pricingState
    ).costUsd;
    assertClose(s5.cycleSpendUsd, singleTurnCost * 4, 'all 4 turns including duplicate-ms turns at rollover start');

    // Compare active cycle with calibration against legacy turnsFn injection (bit-for-bit check)
    const activeStart = nowMs - 4 * 3600_000;
    addQuotaAnchor(db, {
      accountId: 'default',
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 90,
      capturedAt: nowMs - 10 * 86_400_000,
      resetAt: nowMs - 9 * 86_400_000,
    }, nowMs);
    addQuotaAnchor(db, {
      accountId: 'default',
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 100,
      capturedAt: activeStart,
      resetAt: nowMs + 6 * 86_400_000,
    }, nowMs);
    addQuotaAnchor(db, {
      accountId: 'default',
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 80,
      capturedAt: activeStart + 2 * 3600_000,
      resetAt: nowMs + 6 * 86_400_000,
    }, nowMs);
    // Insert active cycle turns for default
    const insDef = db.prepare(
      `INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, raw_model_id, pool,
        uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
      ) VALUES ('${defConvId}', ?, 'cli', ?, ?, 'gemini-4-neon', 'gemini-4-neon', 'gemini', 50000, 100000, 0, 1000, 2000, 3000)`
    );
    setConversationAccountOverride(db, { conversationId: defConvId, accountId: 'default' }, nowMs - 11 * 86_400_000);
    insDef.run(1, activeStart + 1000, activeStart + 2000);
    insDef.run(2, activeStart + 3600_000, activeStart + 3601_000);
    insDef.run(3, activeStart + 3 * 3600_000, activeStart + 3 * 3601_000); // tail turn

    const anchorsDef = db
      .prepare("SELECT * FROM quota_anchors WHERE account_id = 'default' AND pool = 'gemini' AND window_type = '7d' ORDER BY captured_at ASC, id ASC")
      .all();
    const { joinSql, exprSql } = buildTurnAccountSql('t');
    const legacyTurnsFn = (p, s, e) =>
      db
        .prepare(
          `SELECT t.* FROM turns t ${joinSql}
           WHERE t.pool IN ('gemini','argon') AND t.completed_at_ms > ? AND t.completed_at_ms <= ? AND (${exprSql}) = 'default'
           ORDER BY t.completed_at_ms ASC`
        )
        .all(s, e);
    const legacySummary = computeSummaryForPair(db, pricingState, 'gemini', '7d', anchorsDef, nowMs, {
      accountId: 'default',
      turnsFn: legacyTurnsFn,
    });
    const fastSummary = computeSummaryForPair(db, pricingState, 'gemini', '7d', anchorsDef, nowMs, {
      accountId: 'default',
    });
    assert.deepEqual(fastSummary.estimation.calibration, legacySummary.estimation.calibration, 'calibration must be bit-for-bit identical');
    assert.equal(fastSummary.projectedRemainingPct, legacySummary.projectedRemainingPct);
    assert.equal(fastSummary.spendSinceLastUsd, legacySummary.spendSinceLastUsd);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('calendarTrends canonical workspace dedup + unpriced raw tokens & queryRequestsPage accountId=all enrichment + multi-span pagination', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-cal-req-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricingState = loadPricingState(dir);
    const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);

    const accB = createAccount(db, { name: 'Acc B', tier: 'pro' }, nowMs - 5 * 86_400_000).account;
    // Interleaved switches for multi-span pagination test
    addAccountSwitch(db, { accountId: accB.id, source: 'cli', effectiveFromMs: nowMs - 4 * 3600_000 }, nowMs - 4 * 3600_000);
    addAccountSwitch(db, { accountId: 'default', source: 'cli', effectiveFromMs: nowMs - 3 * 3600_000 }, nowMs - 3 * 3600_000);
    addAccountSwitch(db, { accountId: accB.id, source: 'cli', effectiveFromMs: nowMs - 2 * 3600_000 }, nowMs - 2 * 3600_000);

    // Duplicate indexed_files for same (cli, dupConvId): older='ws-old', newer='ws-new'
    const dupConvId = 'eeee0000-0000-4000-8000-000000000001';
    const insFile = db.prepare(
      `INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, title, workspace, last_activity_ms, indexed_at)
       VALUES (?, ?, 'cli', ?, 100, 0, 0, ?, ?, ?, ?)`
    );
    insFile.run('/old/conv-dup.db', dupConvId, 1000, 'Old Title', 'ws-old', 1000, 1000);
    insFile.run('/new/conv-dup.db', dupConvId, 2000, 'New Title', 'ws-new', 2000, 2000);

    // Override dupConvId to accB so accountId='all' must still show accountId === accB.id
    setConversationAccountOverride(db, { conversationId: dupConvId, accountId: accB.id }, nowMs - 5 * 3600_000);

    const insTurn = db.prepare(
      `INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, raw_model_id, display_name, pool,
        uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'gemini', ?, ?, ?, 0, ?, ?)`
    );
    // Unpriced turn with raw negative cache_read inside dupConvId
    insTurn.run(dupConvId, 1, 'cli', nowMs - 3600_000, nowMs - 3500_000, 'unpriced-x', 'unpriced-x', 'Unpriced X', 5, -2, 0, 1, 1);

    // Calendar workspace='ws-old' must be EMPTY (canonical workspace is 'ws-new'!)
    const calOld = getAnalytics(db, pricingState, {
      range: '7d',
      sources: ['cli'],
      modules: new Set(['calendar-trends']),
      workspace: 'ws-old',
      accountId: 'all',
    });
    assert.equal(calOld.calendarTrends.days.length, 0, 'superseded workspace must not match canonical conv');

    const calNew = getAnalytics(db, pricingState, {
      range: '7d',
      sources: ['cli'],
      modules: new Set(['calendar-trends']),
      workspace: 'ws-new',
      accountId: 'all',
    });
    assert.equal(calNew.calendarTrends.days.length, 1);
    assert.equal(calNew.calendarTrends.days[0].turns, 1);
    assert.equal(calNew.calendarTrends.days[0].totalTokens, 4); // 5 + (-2) + 0 + 1
    assert.equal(calNew.calendarTrends.days[0].costUsd, 0);
    assertClose(calNew.calendarTrends.days[0].cacheHitRatio, -2 / 3, 'raw cacheHitRatio on unpriced turn');

    // queryRequestsPage(accountId='all') must preserve resolved accountId === accB.id & canonical title/workspace
    const reqAll = queryRequestsPage(db, pricingState, {
      fromMs: nowMs - 5 * 3600_000,
      toMs: nowMs,
      sources: ['cli', 'desktop'],
      accountId: 'all',
      sort: 'time',
      dir: 'desc',
      page: 1,
      pageSize: 10,
    });
    assert.equal(reqAll.total, 1);
    assert.equal(reqAll.items[0].accountId, accB.id, 'accountId=all must enrich real resolved_acc');
    assert.equal(reqAll.items[0].title, 'New Title');
    assert.equal(reqAll.items[0].workspace, 'ws-new');

    // Multi-span pagination across 25 turns belonging to accB (interleaved across 2 spans + desktop override + 1 NULL completed_at_ms)
    const accBTurnsTs = [];
    for (let i = 0; i < 12; i++) {
      const t1 = nowMs - 4 * 3600_000 + (i + 1) * 60_000; // span 1 (cli)
      insTurn.run('conv-s1', i + 1, 'cli', t1 - 100, t1, 'gemini-4-neon', 'gemini-4-neon', 'Neon', 1000, 0, 0, 100, 100);
      accBTurnsTs.push(t1);
    }
    for (let i = 0; i < 12; i++) {
      const t2 = nowMs - 2 * 3600_000 + (i + 1) * 60_000; // span 2 (cli)
      insTurn.run('conv-s2', i + 1, 'cli', t2 - 100, t2, 'gemini-4-neon', 'gemini-4-neon', 'Neon', 1000, 0, 0, 100, 100);
      accBTurnsTs.push(t2);
    }
    // 1 turn with completed_at_ms IS NULL in span 2
    const tNull = nowMs - 2 * 3600_000 + 30_000;
    insTurn.run('conv-null-b', 1, 'cli', tNull, null, 'gemini-4-neon', 'gemini-4-neon', 'Neon', 1000, 0, 0, 100, 100);
    accBTurnsTs.push(tNull);
    accBTurnsTs.push(nowMs - 3500_000); // conv-dup override turn
    accBTurnsTs.sort((a, b) => b - a);

    const p2 = queryRequestsPage(db, pricingState, {
      fromMs: nowMs - 5 * 3600_000,
      toMs: nowMs,
      sources: ['cli', 'desktop'],
      accountId: accB.id,
      sort: 'time',
      dir: 'desc',
      page: 2,
      pageSize: 10,
    });
    assert.equal(p2.total, 26);
    assert.equal(p2.items.length, 10);
    assert.deepEqual(
      p2.items.map((x) => x.timestampMs),
      accBTurnsTs.slice(10, 20),
      'page 2 across multiple spans + override + NULL row must match exact descending slice'
    );

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compatibility & EXPLAIN QUERY PLAN: true --read-only zero-write on legacy DB without new index, auto-upgrade, rebuildIndex preservation, and plan guards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-compat-'));
  try {
    // 1. Seed a v1.15.1-style DB (without idx_turns_pool_completed_src)
    const { db } = openTelemetryCacheDb(dir);
    const nowMs = Date.now();
    const accB = createAccount(db, { name: 'KeepMe', tier: 'ultra_5x' }, nowMs - 86_400_000).account;
    addAccountSwitch(db, { accountId: accB.id, source: 'all', effectiveFromMs: nowMs - 3600_000 }, nowMs - 3600_000);
    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: nowMs - 1800_000 }, nowMs);
    db.prepare(
      `INSERT INTO turns (conversation_id, step_idx, source, created_at_ms, completed_at_ms, canonical_model_id, raw_model_id, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
       VALUES ('c1', 1, 'cli', ?, ?, 'gemini-4-neon', 'gemini-4-neon', 'gemini', 5000, 10000, 0, 200, 300, 500)`
    ).run(nowMs - 1000, nowMs - 500);
    db.exec('DROP INDEX IF EXISTS idx_turns_pool_completed_src');
    db.close();

    // 2. Boot runtime in --read-only mode: must NOT recreate idx_turns_pool_completed_src or write to DB
    const roRt = createLensRuntime({ dataDir: dir, mode: 'standalone', readOnly: true });
    try {
      const idxRow = roRt.cacheDb
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_turns_pool_completed_src'")
        .get();
      assert.equal(idxRow, undefined, '--read-only boot must NOT create new index on legacy DB');
      const pricing = loadPricingState(dir);
      const qRo = getQuotaStatus(roRt.cacheDb, pricing, { accountId: 'all' }, nowMs);
      assert.equal(qRo.multiAccountActive, true);
      const anRo = getAnalytics(roRt.cacheDb, pricing, { range: '7d', modules: new Set(['io-flow', 'calendar-trends']) });
      assert.equal(anRo.ioFlow.turns, 1);
      const reqRo = queryRequestsPage(roRt.cacheDb, pricing, { fromMs: nowMs - 86_400_000, toMs: nowMs });
      assert.equal(reqRo.total, 1);
    } finally {
      roRt.close();
    }

    // 3. Re-open writable: auto-creates idx_turns_pool_completed_src while preserving all user data
    const { db: rwDb } = openTelemetryCacheDb(dir);
    try {
      const idxRow2 = rwDb
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_turns_pool_completed_src'")
        .get();
      assert.ok(idxRow2, 'writable open must auto-create idx_turns_pool_completed_src');

      // Verify EXPLAIN QUERY PLAN guards on key queries
      const argonPlan = rwDb
        .prepare("EXPLAIN QUERY PLAN SELECT 1 FROM turns WHERE pool = 'argon' LIMIT 1")
        .all()
        .map((r) => r.detail)
        .join(' | ');
      assert.ok(argonPlan.includes('idx_turns_pool_completed_src'), `argon probe must use new index: ${argonPlan}`);

      const rolloverPlan = rwDb
        .prepare("EXPLAIN QUERY PLAN SELECT completed_at_ms FROM turns WHERE pool = '3p' AND completed_at_ms > ? AND completed_at_ms <= ? ORDER BY completed_at_ms ASC LIMIT 1")
        .all(0, nowMs)
        .map((r) => r.detail)
        .join(' | ');
      assert.ok(rolloverPlan.includes('idx_turns_pool_completed_src'), `rollover seek must use new index: ${rolloverPlan}`);
      assert.ok(!rolloverPlan.includes('TEMP B-TREE'), `rollover seek must not use TEMP B-TREE: ${rolloverPlan}`);

      const reqPlan = rwDb
        .prepare("EXPLAIN QUERY PLAN SELECT * FROM turns WHERE source IN ('cli','desktop') AND completed_at_ms > ? AND completed_at_ms <= ? ORDER BY completed_at_ms DESC LIMIT 50")
        .all(nowMs - 7 * 86_400_000, nowMs)
        .map((r) => r.detail)
        .join(' | ');
      assert.ok(!reqPlan.includes('SCAN turns'), `requests range query must not full-scan turns: ${reqPlan}`);

      // rebuildIndex() must preserve accounts, switches, and quota_anchors
      rebuildIndex(rwDb, { sources: ['cli', 'desktop'], dataDir: dir });
      const keptAcc = rwDb.prepare('SELECT id FROM accounts WHERE id = ?').get(accB.id);
      const keptAnch = rwDb.prepare('SELECT COUNT(*) AS cnt FROM quota_anchors WHERE account_id = ?').get(accB.id);
      assert.ok(keptAcc, 'rebuildIndex must preserve accounts');
      assert.equal(keptAnch.cnt, 1, 'rebuildIndex must preserve quota_anchors');
    } finally {
      rwDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra review regressions: >200 overrides + workspace isolation, duplicate sources dedup, physically read-only WAL snapshot (0444/0555), and custom spendFn segment semantics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-astra-reg-'));
  try {
    const { db, dbPath } = openTelemetryCacheDb(dir);
    const pricingState = loadPricingState(dir);
    const nowMs = Date.now();
    const accB = createAccount(db, { name: 'Acc B', tier: 'ultra_5x' }, nowMs - 86_400_000).account;

    // 1. >200 overridden conversations in workspace W + 1 in workspace X -> must NOT leak X into W
    const insFile = db.prepare(
      `INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, title, workspace, last_activity_ms, indexed_at)
       VALUES (?, ?, 'cli', ?, 100, 0, 0, ?, ?, ?, ?)`
    );
    const insOv = db.prepare(
      'INSERT INTO conversation_account_overrides (conversation_id, account_id, updated_at) VALUES (?, ?, ?)'
    );
    db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 201; i++) {
      const cid = `11110000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      insFile.run(`/w/${cid}.db`, cid, nowMs, `W${i}`, 'ws-W', nowMs, nowMs);
      insOv.run(cid, accB.id, nowMs);
    }
    const cidX = '22220000-0000-4000-8000-000000000001';
    insFile.run(`/x/${cidX}.db`, cidX, nowMs, 'X0', 'ws-X', nowMs, nowMs);
    insOv.run(cidX, accB.id, nowMs);

    const insTurn = db.prepare(
      `INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, raw_model_id, display_name, pool,
        uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
      ) VALUES (?, 1, 'cli', ?, ?, 'gemini-4-neon', 'gemini-4-neon', 'Neon', 'gemini', 1000000, 0, 0, 0, 0, 0)`
    );
    // 1 turn ($3) in ws-W, 1 turn ($3) in ws-X
    insTurn.run('11110000-0000-4000-8000-000000000000', nowMs - 2000, nowMs - 1000);
    insTurn.run(cidX, nowMs - 2000, nowMs - 1000);
    db.exec('COMMIT');

    const anW = getAnalytics(db, pricingState, {
      range: '7d',
      sources: ['cli'],
      modules: new Set(['io-flow', 'calendar-trends']),
      workspace: 'ws-W',
      accountId: accB.id,
    });
    assert.equal(anW.ioFlow.turns, 1, '>200 overrides + workspace W must isolate ioFlow to ws-W only');
    assertClose(anW.ioFlow.costUsd, 3.0, '>200 overrides + workspace W ioFlow cost');
    assert.equal(anW.calendarTrends.days.length, 1);
    assert.equal(anW.calendarTrends.days[0].turns, 1, '>200 overrides + workspace W must isolate calendarTrends to ws-W only');
    assertClose(anW.calendarTrends.days[0].costUsd, 3.0, '>200 overrides + workspace W calendarTrends cost');

    // 2. Duplicate sources ['cli', 'cli'] must NOT double-count in analytics or request_speed
    const anDup = getAnalytics(db, pricingState, {
      range: '7d',
      sources: ['cli', 'cli'],
      modules: new Set(['io-flow', 'calendar-trends']),
      accountId: accB.id,
    });
    assert.equal(anDup.ioFlow.turns, 2, 'duplicate sources must not double-count ioFlow');
    assert.equal(anDup.calendarTrends.days[0].turns, 2, 'duplicate sources must not double-count calendarTrends');

    const reqTime = queryRequestsPage(db, pricingState, {
      fromMs: nowMs - 86_400_000,
      toMs: nowMs + 1000,
      sources: ['cli', 'cli'],
      accountId: accB.id,
      sort: 'time',
    });
    const reqCost = queryRequestsPage(db, pricingState, {
      fromMs: nowMs - 86_400_000,
      toMs: nowMs + 1000,
      sources: ['cli', 'cli'],
      accountId: accB.id,
      sort: 'cost',
    });
    assert.equal(reqTime.total, 2);
    assert.equal(reqCost.total, 2, 'duplicate sources must not double-count sort=cost requests page');

    // 3. Custom spendFn-only injection must preserve per-segment call semantics (90->80->70 with spendFn=()=>1 => $10 pool)
    const expEnd = nowMs - 2 * 86_400_000;
    const customAnchors = [
      { id: 1, pool: 'gemini', window_type: '7d', remaining_pct: 90, precision_step: 1, captured_at: expEnd - 3 * 3600_000, reset_at: expEnd, reset_source: 'explicit', reset_precision_ms: 1000 },
      { id: 2, pool: 'gemini', window_type: '7d', remaining_pct: 80, precision_step: 1, captured_at: expEnd - 2 * 3600_000, reset_at: expEnd, reset_source: 'explicit', reset_precision_ms: 1000 },
      { id: 3, pool: 'gemini', window_type: '7d', remaining_pct: 70, precision_step: 1, captured_at: expEnd - 1 * 3600_000, reset_at: expEnd, reset_source: 'explicit', reset_precision_ms: 1000 },
    ];
    const customRes = computeSummaryForPair(null, pricingState, 'gemini', '7d', customAnchors, nowMs, {
      spendFn: () => 1,
    });
    assertClose(customRes.previousCycleEstimation.estimatedPoolUsd, 10, 'custom spendFn must still be invoked per segment');

    db.close();

    // 4. Physically read-only single-file WAL snapshot (0444 file in 0555 dir) queried as non-root user
    assert.equal(existsSync(`${dbPath}-wal`), false, 'closed DB should leave a sealed single-file WAL snapshot');
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const libTmpDir = isRoot ? mkdtempSync(join(tmpdir(), 'agy-lens-ro-lib-')) : null;
    chmodSync(dbPath, 0o444);
    chmodSync(dir, 0o555);
    try {
      let indexerHref = new URL('../sidecars/lens_panel/lib/indexer.mjs', import.meta.url).href;
      if (isRoot && libTmpDir) {
        const srcLibDir = fileURLToPath(new URL('../sidecars/lens_panel/lib', import.meta.url));
        cpSync(srcLibDir, join(libTmpDir, 'lib'), { recursive: true });
        chmodSync(libTmpDir, 0o755);
        chmodSync(join(libTmpDir, 'lib'), 0o755);
        indexerHref = pathToFileURL(join(libTmpDir, 'lib', 'indexer.mjs')).href;
      }
      const probeScript = `
        import { openTelemetryCacheDb } from ${JSON.stringify(indexerHref)};
        const { db } = openTelemetryCacheDb(${JSON.stringify(dir)}, { readOnly: true });
        const cnt = db.prepare('SELECT COUNT(*) AS c FROM turns').get().c;
        db.close();
        process.stdout.write(String(cnt));
      `;
      const execOpts = {
        cwd: tmpdir(),
        encoding: 'utf-8',
        stdio: 'pipe',
        ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
      };
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], execOpts).trim();
      assert.equal(out, '2', 'physically read-only 0444/0555 WAL snapshot must open and query cleanly');
      assert.equal(existsSync(`${dbPath}-wal`), false, 'read-only snapshot open must not create -wal');
      assert.equal(existsSync(`${dbPath}-shm`), false, 'read-only snapshot open must not create -shm');

      // 5. An owner-writable (0644) WAL DB in a 0755 dir must NOT silently fall back to immutable=1 for another uid
      if (isRoot) {
        chmodSync(dir, 0o755);
        chmodSync(dbPath, 0o644);
        assert.throws(
          () => execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], execOpts),
          'owner-writable 0644 DB must not silently open with immutable=1 for unprivileged reader'
        );
      }
    } finally {
      chmodSync(dir, 0o755);
      chmodSync(dbPath, 0o644);
      if (libTmpDir) rmSync(libTmpDir, { recursive: true, force: true });
    }

    // 6. SQLITE_BUSY (5) under BEGIN EXCLUSIVE on rollback-journal DB must NEVER fall back to immutable=1
    const lockDir = mkdtempSync(join(tmpdir(), 'agy-lens-lock-ro-'));
    try {
      const lockDbPath = join(lockDir, 'telemetry_cache.db');
      const writer = new DatabaseSync(lockDbPath);
      writer.exec('PRAGMA journal_mode = DELETE; CREATE TABLE turns(x INT); INSERT INTO turns VALUES (1);');
      writer.exec('BEGIN EXCLUSIVE; UPDATE turns SET x = 2;');
      try {
        assert.throws(
          () => openTelemetryCacheDb(lockDir, { readOnly: true, timeout: 50 }),
          (err) => Number(err?.errcode) === 5,
          'openTelemetryCacheDb(readOnly) must rethrow SQLITE_BUSY (5) and never fall back to immutable=1'
        );
      } finally {
        writer.exec('ROLLBACK');
        writer.close();
      }
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  } finally {
    try { chmodSync(dir, 0o755); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
