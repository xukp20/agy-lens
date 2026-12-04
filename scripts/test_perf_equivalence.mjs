import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

import {
  buildTurnAccountSql,
  createAccount,
  addAccountSwitch,
  setConversationAccountOverride,
  rebuildAccountIntervals,
} from '../sidecars/lens_panel/lib/accounts.mjs';
import {
  INDEX_READY_BIT_CLI,
  INDEX_READY_MAGIC_V2,
  decodeIndexedSourceBits,
  getAnalytics,
  localDateKey,
  openTelemetryCacheDb,
  rebuildIndex,
  runIncrementalIndex,
} from '../sidecars/lens_panel/lib/indexer.mjs';
import {
  buildRangeTurnCostSql,
  calculateTurnCost,
  loadPricingState,
} from '../sidecars/lens_panel/lib/pricing.mjs';
import {
  addQuotaAnchor,
  computeSummaryForPair,
  getQuotaStatus,
} from '../sidecars/lens_panel/lib/quota.mjs';
import { formatRequestRow, queryRequestsPage } from '../sidecars/lens_panel/lib/request_speed.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';
import {
  findFirstTurnTimestampAfter,
  loadAccountQueryContext,
  loadCanonicalIndexedFilesMap,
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

function encodeVarintBytes(n) {
  let v = BigInt(n);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return out;
}

function encodePbVarint(fieldNum, value) {
  return [...encodeVarintBytes((fieldNum << 3) | 0), ...encodeVarintBytes(value)];
}

function encodePbBytes(fieldNum, payloadBytes) {
  return [...encodeVarintBytes((fieldNum << 3) | 2), ...encodeVarintBytes(payloadBytes.length), ...payloadBytes];
}

function encodePbTimestamp(epochMs) {
  const sec = Math.floor(epochMs / 1000);
  const nanos = Math.round((epochMs % 1000) * 1e6);
  return [...encodePbVarint(1, sec), ...encodePbVarint(2, nanos)];
}

test('Dot audit regressions: read-only memory indexing + hot disk attach, cost/TPS pagination parity, and 901-pt scatter trend', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const now = Date.now();

  // 1. P1: `agy-lens status --json` on empty dataDir with 1 real-format Antigravity CLI conversation
  // must index in memory (zero disk writes) and report 1 turn instead of false 0.
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-lens-dot-home-'));
  const emptyDataDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot-ro-empty-'));
  try {
    const convDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const convUuid = '11111111-2222-3333-4444-555555555555';
    const srcDbPath = join(convDir, `${convUuid}.db`);
    const srcDb = new DatabaseSync(srcDbPath);
    srcDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    const createdMs = now - 60_000;
    const firstTokMs = now - 59_000;
    const completedMs = now - 55_000;
    const usageBlob = [
      ...encodePbVarint(1, 1020),
      ...encodePbVarint(2, 1200),
      ...encodePbVarint(3, 400),
      ...encodePbVarint(5, 800),
      ...encodePbVarint(9, 100),
      ...encodePbVarint(10, 300),
    ];
    const stepMeta = Buffer.from([
      ...encodePbBytes(1, encodePbTimestamp(createdMs)),
      ...encodePbBytes(6, encodePbTimestamp(firstTokMs)),
      ...encodePbBytes(7, encodePbTimestamp(completedMs)),
      ...encodePbBytes(9, usageBlob),
      ...encodePbVarint(11, 1020),
    ]);
    // status=3 (completed)
    srcDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?)').run(stepMeta);
    srcDb.close();

    const statusOut = execFileSync(
      process.execPath,
      [join(rootDir, 'bin', 'agy-lens.mjs'), 'status', '--json', '--data-dir', emptyDataDir],
      { encoding: 'utf-8', env: { ...process.env, HOME: fakeHome } }
    );
    const statusJson = JSON.parse(statusOut);
    assert.equal(statusJson.today.turns, 1, 'status --json on empty dataDir must report 1 real turn, not false 0');
    assert.equal(statusJson.last7d.turns, 1, 'status --json last7d must report 1 real turn');
    assert.equal(statusJson.cacheSource, 'memory', 'status --json should report ephemeral memory cacheSource');
    assert.equal(
      existsSync(join(emptyDataDir, 'telemetry_cache.db')),
      false,
      'status --json must NOT write telemetry_cache.db to disk'
    );
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(emptyDataDir, { recursive: true, force: true });
  }

  // 2. P1: `serve --read-only` started before telemetry_cache.db exists must hot-attach once a writer
  // creates telemetry_cache.db on disk (and pick up subsequent writes) without restarting.
  const hotDataDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot-hot-attach-'));
  const srv = await startStandaloneServer({
    host: '127.0.0.1',
    port: 0,
    readOnly: true,
    dataDir: hotDataDir,
  });
  try {
    const h0 = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
    assert.equal(h0.readOnly, true);
    assert.equal(h0.cacheSource, 'memory');
    const a0 = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=7d`).then((r) => r.json());
    const turns0 = (a0.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
    assert.equal(turns0, 0);
    assert.equal(existsSync(join(hotDataDir, 'telemetry_cache.db')), false);

    // Separate writer creates telemetry_cache.db and writes 1 turn
    const { db: writer1 } = openTelemetryCacheDb(hotDataDir, { readOnly: false });
    writer1
      .prepare(
        `INSERT INTO turns (
          conversation_id, step_idx, source, created_at_ms, completed_at_ms,
          canonical_model_id, raw_model_id, display_name, pool,
          uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
        ) VALUES ('conv_hot', 0, 'cli', ?, ?, 'gemini-4-neon', 'gemini-4-neon', 'Neon', 'gemini', 1000, 500, 0, 100, 200, 300)`
      )
      .run(now - 20_000, now - 15_000);
    writer1.close();

    // Immediately query running read-only server (within 5s readCache TTL, no restart)
    const a1 = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=7d`).then((r) => r.json());
    const turns1 = (a1.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
    assert.equal(turns1, 1, 'running --read-only server must hot-attach newly created disk cache');
    const h1 = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
    assert.equal(h1.cacheSource, 'disk', 'health must report disk cacheSource after hot-attach');
    assert.ok(h1.revs.data > h0.revs.data, 'data revision must bump on hot-attach');

    // Subsequent write by external writer should also bypass readCache immediately
    const { db: writer2 } = openTelemetryCacheDb(hotDataDir, { readOnly: false });
    writer2
      .prepare(
        `INSERT INTO turns (
          conversation_id, step_idx, source, created_at_ms, completed_at_ms,
          canonical_model_id, raw_model_id, display_name, pool,
          uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
        ) VALUES ('conv_hot', 1, 'cli', ?, ?, 'gemini-4-neon', 'gemini-4-neon', 'Neon', 'gemini', 1000, 500, 0, 100, 200, 300)`
      )
      .run(now - 10_000, now - 5_000);
    writer2.close();

    const a2 = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=7d`).then((r) => r.json());
    const turns2 = (a2.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
    assert.equal(turns2, 2, 'running --read-only server must reflect subsequent external DB writes immediately');
  } finally {
    await srv.close();
    rmSync(hotDataDir, { recursive: true, force: true });
  }

  // 3. P2: Computed-sort pagination (`cost`, `tps`, `e2eTps`) exact parity vs brute-force JS reference
  // covering BOTH single-rate SQL fast path AND cross-date-boundary Top-K heap fallback.
  const sortDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot-sort-'));
  try {
    const { db } = openTelemetryCacheDb(sortDir);
    const rng = makeSeededRng(20261204);
    const ps = loadPricingState(sortDir);
    // Add a synthetic date-sliced model to force Top-K heap fallback when range crosses 2026-10-01
    ps.defaults.models['dated-test-model'] = {
      pool: 'gemini',
      rates: [
        { effective_from: '2026-01-01', input_per_1m: 1.0, output_per_1m: 4.0, cache_read_per_1m: 0.1, cache_write_per_1m: 1.0 },
        { effective_from: '2026-10-01', input_per_1m: 5.0, output_per_1m: 20.0, cache_read_per_1m: 0.5, cache_write_per_1m: 5.0 },
      ],
    };

    const models = ['gemini-4-neon', 'claude-opus-5-5', 'claude-sonnet-5-5', 'unpriced-xyz', 'dated-test-model'];
    const baseMs = Date.UTC(2026, 8, 25, 0, 0, 0); // 2026-09-25
    const ins = db.prepare(`
      INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, first_token_at_ms, completed_at_ms,
        ttft_ms, gen_ms, canonical_model_id, raw_model_id, display_name, pool,
        uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (let i = 0; i < 65; i++) {
      const m = models[i % models.length];
      const ts = baseMs + i * 6 * 3600 * 1000; // spans 2026-09-25 -> 2026-10-11 (crosses 2026-10-01!)
      const ttft = i % 9 === 0 ? 18_000 : i % 11 === 0 ? null : Math.floor(rng() * 3000);
      const gen = i % 7 === 0 ? 30 : i % 13 === 0 ? null : 80 + Math.floor(rng() * 4000);
      const uin = i % 8 === 0 ? 250_000 : 100 + Math.floor(rng() * 30_000); // triggers long-context >200k too
      const cr = i % 5 === 0 ? 0 : Math.floor(rng() * 40_000);
      const cc = Math.floor(rng() * 2000);
      const th = Math.floor(rng() * 600);
      const vis = i % 6 === 0 ? 0 : Math.floor(rng() * 800);
      const tot = th + vis + (i % 6 === 0 ? 150 : 0);
      const created = i % 15 === 0 ? null : ts - (ttft ?? 0) - (gen ?? 0);
      ins.run(
        `c_${i % 10}`,
        i,
        i % 2 === 0 ? 'cli' : 'desktop',
        created,
        created != null && ttft != null ? created + ttft : null,
        ts,
        ttft,
        gen,
        m,
        m,
        m,
        m.startsWith('claude') ? '3p' : 'gemini',
        uin,
        cr,
        cc,
        th,
        vis,
        tot
      );
    }

    const runBruteRef = (fromMs, toMs, { sort, dir, page, pageSize, model = 'all', flag = 'all' }) => {
      const all = db
        .prepare('SELECT * FROM turns WHERE completed_at_ms >= ? AND completed_at_ms <= ?')
        .all(fromMs, toMs)
        .map((r) => formatRequestRow({ ...r, resolved_acc: 'default', title: '', workspace: '' }, ps));
      let filtered = all;
      if (model && model !== 'all') filtered = filtered.filter((r) => r.canonicalModelId === model);
      if (flag === 'cold') filtered = filtered.filter((r) => r.cold);
      if (flag === 'slow') filtered = filtered.filter((r) => r.slow);
      const mult = dir === 'asc' ? 1 : -1;
      filtered.sort((a, b) => {
        const va = sort === 'cost' ? a.costUsd : sort === 'tps' ? (a.decodeTps ?? -1) : (a.e2eTps ?? -1);
        const vb = sort === 'cost' ? b.costUsd : sort === 'tps' ? (b.decodeTps ?? -1) : (b.e2eTps ?? -1);
        if (va !== vb) return (va - vb) * mult;
        return (b.timestampMs - a.timestampMs) || (b.stepIdx - a.stepIdx);
      });
      const offset = (page - 1) * pageSize;
      return { total: filtered.length, items: filtered.slice(offset, offset + pageSize) };
    };

    // Constant-rate window (2026-10-02 -> 2026-10-12): verifies SQL rangeCostSql fast path
    const constFrom = Date.UTC(2026, 9, 2, 0, 0, 0);
    const constTo = Date.UTC(2026, 9, 12, 0, 0, 0);
    assert.ok(
      buildRangeTurnCostSql(ps, models, constFrom, constTo),
      'constant-rate window must use SQL rangeCostSql fast path'
    );

    // Cross-boundary window (2026-09-25 -> 2026-10-12): verifies Top-K heap fallback
    const crossFrom = baseMs;
    const crossTo = Date.UTC(2026, 9, 12, 0, 0, 0);
    assert.equal(
      buildRangeTurnCostSql(ps, models, crossFrom, crossTo),
      null,
      'cross-date-boundary window must cleanly fall back to Top-K heap'
    );

    for (const [label, lo, hi] of [
      ['sql-fast', constFrom, constTo],
      ['topk-fallback', crossFrom, crossTo],
    ]) {
      for (const sort of ['cost', 'tps', 'e2eTps']) {
        for (const dir of ['desc', 'asc']) {
          for (const page of [1, 2, 7]) {
            const actual = queryRequestsPage(db, ps, { fromMs: lo, toMs: hi, sort, dir, page, pageSize: 10 });
            const refPage = Math.min(page, Math.max(1, Math.ceil(actual.total / 10)));
            const expected = runBruteRef(lo, hi, { sort, dir, page: refPage, pageSize: 10 });
            assert.equal(actual.total, expected.total, `${label} ${sort} ${dir} p=${page} total`);
            assert.deepEqual(
              actual.items.map((x) => [x.conversationId, x.stepIdx]),
              expected.items.map((x) => [x.conversationId, x.stepIdx]),
              `${label} ${sort} ${dir} p=${page} order parity`
            );
          }
        }
      }
    }
    db.close();
  } finally {
    rmSync(sortDir, { recursive: true, force: true });
  }

  // 4. Pre-existing bug: 901-point scatter downsampling must NOT drop a real 1-turn slice (09:00)
  // and flip the 10:00 vs prev delta from -35.0pp to +10.0pp.
  const obsSrc = readFileSync(join(rootDir, 'sidecars', 'lens_panel', 'web', 'modules', 'observatory.js'), 'utf-8');
  const sandbox = { window: {} };
  vm.runInNewContext(obsSrc, sandbox);
  const obsMod = sandbox.window.__AGY_LENS_MODULES__.observatory.createObservatoryUi({
    state: { obsScatterSliceKey: '', obsModelFilter: 'all' },
    dom: {},
    DEFAULT_CONFIG: {},
    t: (k) => k,
    renderCustomDropdown: () => '',
    fmt: {
      baseName: (s) => String(s || ''),
      clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
      esc: (s) => String(s ?? ''),
      fmtDurationMs: (ms) => `${ms}ms`,
      fmtPct: (r) => `${r}`,
      fmtTimeShort: (ms) => `${ms}`,
      fmtTokens: (n) => `${n}`,
      fmtUsd: (n) => `${n}`,
      num: (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d),
      shortModelName: (s) => String(s || ''),
    },
  });

  const t08 = Date.UTC(2026, 11, 4, 8, 0, 0);
  const t09 = Date.UTC(2026, 11, 4, 9, 0, 0);
  const t10 = Date.UTC(2026, 11, 4, 10, 0, 0);
  const t11 = Date.UTC(2026, 11, 4, 11, 0, 0);
  const co = {
    timeSeries: {
      granularities: {
        '1h': [
          { key: '08:00', startMs: t08, endMs: t09, all: { turns: 450, weightedHitRatio: 0.50 }, byModel: {} },
          { key: '09:00', startMs: t09, endMs: t10, all: { turns: 1, weightedHitRatio: 0.95 }, byModel: {} },
          { key: '10:00', startMs: t10, endMs: t11, all: { turns: 450, weightedHitRatio: 0.60 }, byModel: {} },
        ],
      },
    },
  };
  // Simulate 900-point downsample dropping the single 09:00 scatter point
  const sampledPts = [
    ...Array.from({ length: 450 }, (_, i) => ({ completedAt: t08 + i * 1000, idleGapMs: 5000, hitRatio: 0.5 })),
    ...Array.from({ length: 450 }, (_, i) => ({ completedAt: t10 + i * 1000, idleGapMs: 5000, hitRatio: 0.6 })),
  ];
  const res = obsMod.resolveObsScatterSlices(co, sampledPts, '1h', 'all');
  assert.equal(res.slices.length, 3, '09:00 slice must be retained via full timeSeries stats even with 0 sampled scatter points');
  assert.equal(res.curSlice.slice.key, '10:00');
  assert.equal(res.prevSlice.slice.key, '09:00', 'prevSlice must be 09:00, not 08:00');
  const deltaPp = (res.curSlice.stats.weightedHitRatio - res.prevSlice.stats.weightedHitRatio) * 100;
  assert.ok(Math.abs(deltaPp - -35.0) < 1e-6, `expected -35.0pp vs 09:00, got ${deltaPp}`);
});

test('Sol review regressions: Top-K tie-breaker total order, read-only getSessionSnapshot, 5-table hot-attach guard, modules=* cache isolation, and huge toMs cost sort', async () => {
  const now = Date.now();

  // 1. P1 #1: 11 identical-(cost, ts, stepIdx) turns across a pricing date boundary must partition cleanly without duplicates/drops
  const tieDir = mkdtempSync(join(tmpdir(), 'agy-lens-sol-tie-'));
  try {
    const { db } = openTelemetryCacheDb(tieDir);
    const ps = loadPricingState(tieDir);
    ps.defaults.models['dated-tie-model'] = {
      pool: 'gemini',
      rates: [
        { effective_from: '2026-01-01', input_per_1m: 1.0, output_per_1m: 4.0, cache_read_per_1m: 0.1, cache_write_per_1m: 1.0 },
        { effective_from: '2026-10-01', input_per_1m: 5.0, output_per_1m: 20.0, cache_read_per_1m: 0.5, cache_write_per_1m: 5.0 },
      ],
    };
    const tsTie = Date.UTC(2026, 9, 5, 12, 0, 0);
    const ins = db.prepare(`
      INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, raw_model_id, display_name, pool,
        uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
      ) VALUES (?, 0, 'cli', ?, ?, 'dated-tie-model', 'dated-tie-model', 'Tie', 'gemini', 1000, 0, 0, 0, 100, 100)
    `);
    for (let i = 1; i <= 11; i++) {
      ins.run(`conv_tie_${String(i).padStart(2, '0')}`, tsTie - 1000, tsTie);
    }
    const crossFrom = Date.UTC(2026, 8, 25, 0, 0, 0);
    const crossTo = Date.UTC(2026, 9, 10, 0, 0, 0);
    assert.equal(buildRangeTurnCostSql(ps, ['dated-tie-model'], crossFrom, crossTo), null);

    const p1 = queryRequestsPage(db, ps, { fromMs: crossFrom, toMs: crossTo, sort: 'cost', dir: 'desc', page: 1, pageSize: 10 });
    const p2 = queryRequestsPage(db, ps, { fromMs: crossFrom, toMs: crossTo, sort: 'cost', dir: 'desc', page: 2, pageSize: 10 });
    assert.equal(p1.items.length, 10);
    assert.equal(p2.items.length, 1);
    const seen = new Set([...p1.items.map((x) => x.conversationId), ...p2.items.map((x) => x.conversationId)]);
    assert.equal(seen.size, 11, 'all 11 tied rows must appear across pages 1..2 with zero duplicates or drops');

    // 5. P2 #3: Huge finite `toMs` (1e16 > MAX_DATE_MS) must NOT throw Invalid time value in cost sort
    const huge = queryRequestsPage(db, ps, { fromMs: 0, toMs: 1e16, sort: 'cost', dir: 'desc', page: 1, pageSize: 10 });
    assert.equal(huge.total, 11);
    assert.equal(huge.items.length, 10);
    db.close();
  } finally {
    rmSync(tieDir, { recursive: true, force: true });
  }

  // 2. P1 #2 + P2 #1 + P2 #2:
  // - Partial-schema DB (turns only, missing quota_anchors) must NOT prematurely hot-attach.
  // - After full schema is ready, GET /api/session on an unindexed source conversation must NOT 500.
  // - GET /api/analytics?range=all&modules=* must NOT poison cache for GET /api/analytics?range=all.
  const partialDir = mkdtempSync(join(tmpdir(), 'agy-lens-sol-hot-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-lens-sol-home-'));
  const prevHome = process.env.HOME;
  try {
    const convDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const convUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const srcDb = new DatabaseSync(join(convDir, `${convUuid}.db`));
    srcDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    srcDb.close();

    process.env.HOME = fakeHome;
    const srv = await startStandaloneServer({ host: '127.0.0.1', port: 0, readOnly: true, dataDir: partialDir });
    try {
      // Create a half-initialized DB with ONLY `turns` (missing quota_anchors etc.)
      const halfDb = new DatabaseSync(join(partialDir, 'telemetry_cache.db'));
      halfDb.exec('CREATE TABLE turns (conversation_id TEXT, step_idx INTEGER);');
      halfDb.close();

      const hHalf = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
      assert.equal(hHalf.cacheSource, 'memory', 'half-initialized disk DB missing core tables must NOT hot-attach');

      // Complete schema initialization + insert 1 turn
      rmSync(join(partialDir, 'telemetry_cache.db'), { force: true });
      const { db: fullWriter } = openTelemetryCacheDb(partialDir, { readOnly: false });
      fullWriter
        .prepare(
          `INSERT INTO turns (
            conversation_id, step_idx, source, created_at_ms, completed_at_ms,
            canonical_model_id, raw_model_id, display_name, pool,
            uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
          ) VALUES ('conv_full', 0, 'cli', ?, ?, 'gemini-4-neon', 'gemini-4-neon', 'Neon', 'gemini', 1000, 500, 0, 100, 200, 300)`
        )
        .run(now - 20_000, now - 15_000);
      fullWriter.close();

      const hFull = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
      assert.equal(hFull.cacheSource, 'disk', 'fully initialized disk DB must hot-attach');

      // GET /api/session on unindexed conversation must NOT throw 500 readonly error
      const sessRes = await fetch(`http://127.0.0.1:${srv.port}/api/session?conversationId=${convUuid}`);
      assert.equal(sessRes.status, 200, 'GET /api/session after hot-attach must return 200, never 500 readonly write');

      // GET /api/analytics?range=all&modules=* must NOT collide with GET /api/analytics?range=all
      const aStar = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=all&modules=*`).then((r) => r.json());
      const aAll = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=all`).then((r) => r.json());
      assert.equal(aStar.modelCost, null, 'explicit modules=* matches no module name');
      assert.ok(aAll.modelCost && Array.isArray(aAll.modelCost.models), 'omitted modules must NOT reuse modules=* cache entry');
      assert.equal(
        aAll.modelCost.models.reduce((s, m) => s + Number(m.turns || 0), 0),
        1,
        'omitted modules must return full modelCost data'
      );
    } finally {
      await srv.close();
    }
  } finally {
    process.env.HOME = prevHome;
    rmSync(partialDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Dot round-2 regressions: no 1->0 flicker before writer initial index, empty DB hot-attach via user_version, and page-scoped indexed_files lookup', async () => {
  const now = Date.now();
  const prevHome = process.env.HOME;

  // 1. Fresh writer with created tables (not yet indexed) must NOT cause running --read-only panel
  // to drop from 1 in-memory turn to 0; once writer finishes runIncrementalIndex, it attaches cleanly at 1.
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-lens-dot2-home-'));
  const roDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot2-ro-'));
  try {
    const convDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const convUuid = '22222222-3333-4444-5555-666666666666';
    const srcDb = new DatabaseSync(join(convDir, `${convUuid}.db`));
    srcDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    const usageBlob = [
      ...encodePbVarint(1, 1020),
      ...encodePbVarint(2, 1200),
      ...encodePbVarint(3, 400),
      ...encodePbVarint(5, 800),
      ...encodePbVarint(9, 100),
      ...encodePbVarint(10, 300),
    ];
    const stepMeta = Buffer.from([
      ...encodePbBytes(1, encodePbTimestamp(now - 60_000)),
      ...encodePbBytes(6, encodePbTimestamp(now - 59_000)),
      ...encodePbBytes(7, encodePbTimestamp(now - 55_000)),
      ...encodePbBytes(9, usageBlob),
      ...encodePbVarint(11, 1020),
    ]);
    srcDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?)').run(stepMeta);
    srcDb.close();

    process.env.HOME = fakeHome;
    const srv = await startStandaloneServer({ host: '127.0.0.1', port: 0, readOnly: true, dataDir: roDir });
    try {
      const aMem = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=7d`).then((r) => r.json());
      const turnsMem = (aMem.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
      assert.equal(turnsMem, 1, 'initial in-memory read-only view must report 1 turn');

      // Writer creates full 5-table schema on disk, BEFORE running initial index
      const { db: writerDb } = openTelemetryCacheDb(roDir, { readOnly: false });
      try {
        const hBeforeIdx = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
        assert.equal(hBeforeIdx.cacheSource, 'memory', 'must stay on memory until writer completes initial index');
        const aBeforeIdx = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=7d`).then((r) => r.json());
        const turnsBeforeIdx = (aBeforeIdx.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
        assert.equal(turnsBeforeIdx, 1, 'must NOT flicker from 1 turn down to 0 before writer completes initial index');

        // Writer completes initial index pass -> stamps PRAGMA user_version = 1 + writes 1 turn
        runIncrementalIndex(writerDb, { sources: ['cli', 'desktop'], force: true });
      } finally {
        writerDb.close();
      }

      const hAfterIdx = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
      assert.equal(hAfterIdx.cacheSource, 'disk', 'must hot-attach to disk once writer commits initial index');
      const aAfterIdx = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=7d`).then((r) => r.json());
      const turnsAfterIdx = (aAfterIdx.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
      assert.equal(turnsAfterIdx, 1, 'must seamlessly stay at 1 turn after attaching disk cache');
    } finally {
      await srv.close();
    }
  } finally {
    process.env.HOME = prevHome;
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(roDir, { recursive: true, force: true });
  }

  // 2. Truly empty machine (0 sessions anywhere): writer completes empty initial index ->
  // sets PRAGMA user_version = 1 -> running --read-only server still hot-attaches cleanly!
  const emptyHome = mkdtempSync(join(tmpdir(), 'agy-lens-dot2-empty-home-'));
  const emptyRoDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot2-empty-ro-'));
  try {
    process.env.HOME = emptyHome;
    const srv = await startStandaloneServer({ host: '127.0.0.1', port: 0, readOnly: true, dataDir: emptyRoDir });
    try {
      const { db: writerDb } = openTelemetryCacheDb(emptyRoDir, { readOnly: false });
      try {
        const h0 = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
        assert.equal(h0.cacheSource, 'memory');
        runIncrementalIndex(writerDb, { sources: ['cli', 'desktop'], force: true });
      } finally {
        writerDb.close();
      }
      const h1 = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
      assert.equal(h1.cacheSource, 'disk', 'truly empty DB must hot-attach once initial index marker is committed');
    } finally {
      await srv.close();
    }
  } finally {
    process.env.HOME = prevHome;
    rmSync(emptyHome, { recursive: true, force: true });
    rmSync(emptyRoDir, { recursive: true, force: true });
  }

  // 3. Page-scoped indexed_files lookup returns ONLY requested conversation_ids with canonical dedup
  const metaDir = mkdtempSync(join(tmpdir(), 'agy-lens-dot2-meta-'));
  try {
    const { db } = openTelemetryCacheDb(metaDir);
    const insF = db.prepare(`
      INSERT INTO indexed_files (
        db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size,
        title, workspace, last_activity_ms, indexed_at
      ) VALUES (?, ?, 'cli', 1, 1, 0, 0, ?, ?, ?, ?)
    `);
    for (let i = 0; i < 40; i++) {
      insF.run(`/tmp/c_${i}.db`, `conv_${i}`, `Title ${i}`, `/ws/${i}`, 1000 + i, 1000 + i);
    }
    // Duplicate db_path for conv_7 with newer activity must win canonically
    insF.run('/tmp/c_7_newer.db', 'conv_7', 'Newer Title 7', '/ws/7_new', 9999, 9999);

    const scoped = loadCanonicalIndexedFilesMap(db, ['conv_7', 'conv_12']);
    assert.equal(scoped.size, 2, 'scoped lookup must return ONLY the 2 requested conversations');
    assert.equal(scoped.get('cli:conv_7')?.title, 'Newer Title 7');
    assert.equal(scoped.get('cli:conv_7')?.workspace, '/ws/7_new');
    assert.equal(scoped.get('cli:conv_12')?.title, 'Title 12');
    assert.equal(scoped.has('cli:conv_0'), false);

    // Verify idx_indexed_files_conv avoids full table SCAN on indexed_files
    const eqp = db
      .prepare("EXPLAIN QUERY PLAN SELECT conversation_id, source, title, workspace FROM indexed_files WHERE conversation_id IN ('conv_7', 'conv_12')")
      .all();
    assert.ok(
      eqp.some((row) => String(row.detail || '').includes('idx_indexed_files_conv')),
      `expected idx_indexed_files_conv index search, got: ${JSON.stringify(eqp)}`
    );
    db.close();
  } finally {
    rmSync(metaDir, { recursive: true, force: true });
  }
});

test('Dot round-3 regressions: anchor-only DB, desktop-only scan, and pre-existing empty disk cache never cause false 0', async () => {
  const now = Date.now();
  const prevHome = process.env.HOME;

  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-lens-dot3-home-'));
  try {
    const convDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const convUuid = '33333333-4444-5555-6666-777777777777';
    const srcDb = new DatabaseSync(join(convDir, `${convUuid}.db`));
    srcDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    const usageBlob = [
      ...encodePbVarint(1, 1020),
      ...encodePbVarint(2, 1200),
      ...encodePbVarint(3, 400),
      ...encodePbVarint(5, 800),
      ...encodePbVarint(9, 100),
      ...encodePbVarint(10, 300),
    ];
    const stepMeta = Buffer.from([
      ...encodePbBytes(1, encodePbTimestamp(now - 60_000)),
      ...encodePbBytes(6, encodePbTimestamp(now - 59_000)),
      ...encodePbBytes(7, encodePbTimestamp(now - 55_000)),
      ...encodePbBytes(9, usageBlob),
      ...encodePbVarint(11, 1020),
    ]);
    srcDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?)').run(stepMeta);
    srcDb.close();

    process.env.HOME = fakeHome;

    // Case 1 & Case 2: running --read-only server with 1 CLI session in memory
    const dir12 = mkdtempSync(join(tmpdir(), 'agy-lens-dot3-c12-'));
    const srv12 = await startStandaloneServer({ host: '127.0.0.1', port: 0, readOnly: true, dataDir: dir12 });
    try {
      const getTurns = async () => {
        const a = await fetch(`http://127.0.0.1:${srv12.port}/api/analytics?range=7d`).then((r) => r.json());
        return (a.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
      };
      assert.equal(await getTurns(), 1, 'initial memory view must show 1 CLI turn');

      // Case 1: Writer creates disk DB and adds ONLY a quota anchor (no turns indexed yet)
      const { db: writer } = openTelemetryCacheDb(dir12, { readOnly: false });
      try {
        addQuotaAnchor(writer, { pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: now - 30_000 });
        const hAnchorOnly = await fetch(`http://127.0.0.1:${srv12.port}/api/health`).then((r) => r.json());
        assert.equal(hAnchorOnly.cacheSource, 'memory', 'anchor-only disk DB must NOT trigger hot-attach');
        assert.equal(await getTurns(), 1, 'anchor-only disk DB must NOT drop 1 turn -> 0');

        // Case 2: Writer scans ONLY Desktop (0 desktop sessions), never scans CLI
        runIncrementalIndex(writer, { sources: ['desktop'], force: true });
        const hDesktopOnly = await fetch(`http://127.0.0.1:${srv12.port}/api/health`).then((r) => r.json());
        assert.equal(hDesktopOnly.cacheSource, 'memory', 'desktop-only scan must NOT mark CLI ready');
        assert.equal(await getTurns(), 1, 'desktop-only scan must NOT drop CLI panel from 1 -> 0');

        // Once writer scans CLI, hot-attach happens cleanly and still reports 1 turn
        runIncrementalIndex(writer, { sources: ['cli'], force: true });
      } finally {
        writer.close();
      }

      const hReady = await fetch(`http://127.0.0.1:${srv12.port}/api/health`).then((r) => r.json());
      assert.equal(hReady.cacheSource, 'disk', 'after CLI scan completes, panel must hot-attach to disk');
      assert.equal(await getTurns(), 1, 'after hot-attach, panel must still show 1 CLI turn');
    } finally {
      await srv12.close();
      rmSync(dir12, { recursive: true, force: true });
    }

    // Case 3: Empty unindexed disk cache ALREADY exists BEFORE serve --read-only starts
    const dir3 = mkdtempSync(join(tmpdir(), 'agy-lens-dot3-c3-'));
    try {
      const { db: preWriter } = openTelemetryCacheDb(dir3, { readOnly: false });
      preWriter.close();

      const srv3 = await startStandaloneServer({ host: '127.0.0.1', port: 0, readOnly: true, dataDir: dir3 });
      try {
        const hInit = await fetch(`http://127.0.0.1:${srv3.port}/api/health`).then((r) => r.json());
        assert.equal(hInit.cacheSource, 'memory', 'pre-existing empty unindexed disk DB must boot in memory mode');
        const aInit = await fetch(`http://127.0.0.1:${srv3.port}/api/analytics?range=7d`).then((r) => r.json());
        const turnsInit = (aInit.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
        assert.equal(turnsInit, 1, 'pre-existing empty unindexed disk DB must NOT report 0 on first request');
      } finally {
        await srv3.close();
      }
    } finally {
      rmSync(dir3, { recursive: true, force: true });
    }
  } finally {
    process.env.HOME = prevHome;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Dot round-4 regressions: legacy user_version=1 ignored, failed scan never marks ready, and memory fallback mirrors disk accounts & anchors', async () => {
  const now = Date.now();
  const prevHome = process.env.HOME;
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-lens-dot4-home-'));
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-dot4-ro-'));

  try {
    const convDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const convUuid = '44444444-5555-6666-7777-888888888888';
    const srcDbPath = join(convDir, `${convUuid}.db`);

    const writeValidSourceDb = () => {
      const s = new DatabaseSync(srcDbPath);
      s.exec(`
        CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
        CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      `);
      const usageBlob = [
        ...encodePbVarint(1, 1020),
        ...encodePbVarint(2, 1200),
        ...encodePbVarint(3, 400),
        ...encodePbVarint(5, 800),
        ...encodePbVarint(9, 100),
        ...encodePbVarint(10, 300),
      ];
      const stepMeta = Buffer.from([
        ...encodePbBytes(1, encodePbTimestamp(now - 60_000)),
        ...encodePbBytes(6, encodePbTimestamp(now - 59_000)),
        ...encodePbBytes(7, encodePbTimestamp(now - 55_000)),
        ...encodePbBytes(9, usageBlob),
        ...encodePbVarint(11, 1020),
      ]);
      s.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?)').run(stepMeta);
      s.close();
    };
    writeValidSourceDb();
    const validBytes = readFileSync(srcDbPath);

    // Pre-seed disk DB with legacy unversioned user_version=1 + custom account "Work" + 1 quota anchor (0 turns)
    const { db: seedDb } = openTelemetryCacheDb(dir, { readOnly: false });
    const { account: workAcc } = createAccount(seedDb, { name: 'Work', color: '#10b981' });
    addQuotaAnchor(seedDb, {
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 75,
      capturedAt: now - 30_000,
      accountId: workAcc.id,
    });
    seedDb.exec('PRAGMA user_version = 1;'); // legacy unversioned marker from older writer
    seedDb.close();

    process.env.HOME = fakeHome;
    const srv = await startStandaloneServer({ host: '127.0.0.1', port: 0, readOnly: true, dataDir: dir });
    try {
      const getTurns = async () => {
        const a = await fetch(`http://127.0.0.1:${srv.port}/api/analytics?range=7d`).then((r) => r.json());
        return (a.modelCost?.models || []).reduce((s, m) => s + Number(m.turns || 0), 0);
      };

      // 1. Legacy user_version=1 must NOT be misread as CLI ready -> stays in memory with 1 turn
      const h0 = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
      assert.equal(h0.cacheSource, 'memory', 'legacy user_version=1 must NOT be treated as CLI ready');
      assert.equal(await getTurns(), 1, 'must report 1 CLI turn in memory fallback');

      // 3a. Memory fallback at startup must mirror disk custom accounts and quota anchors
      const acc0 = await fetch(`http://127.0.0.1:${srv.port}/api/accounts`).then((r) => r.json());
      assert.ok(
        (acc0.accounts || []).some((a) => a.name === 'Work'),
        'memory fallback must expose custom disk account Work'
      );
      const q0 = await fetch(`http://127.0.0.1:${srv.port}/api/quota/anchors?account=${workAcc.id}`).then((r) => r.json());
      assert.equal((q0.anchors || []).length, 1, 'memory fallback must expose disk quota anchor');

      // 2. Corrupt/unreadable CLI source DB during writer scan must NOT mark CLI ready
      writeFileSync(srcDbPath, 'not-a-valid-sqlite-database');
      const { db: writerFail } = openTelemetryCacheDb(dir, { readOnly: false });
      try {
        runIncrementalIndex(writerFail, { sources: ['cli'], force: true });
        const uvAfterFail = Number(writerFail.prepare('PRAGMA user_version').get()?.user_version || 0);
        assert.equal(
          decodeIndexedSourceBits(uvAfterFail) & INDEX_READY_BIT_CLI,
          0,
          'failed CLI scan must NOT set CLI readiness bit'
        );
        // Also add a 2nd anchor on disk while still in memory fallback to verify dynamic metadata mirroring
        addQuotaAnchor(writerFail, {
          pool: 'gemini',
          windowType: '5h',
          remainingPct: 90,
          capturedAt: now - 15_000,
          accountId: workAcc.id,
        });
      } finally {
        writerFail.close();
      }
      // Restore the valid source DB
      writeFileSync(srcDbPath, validBytes);

      const hAfterFail = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
      assert.equal(hAfterFail.cacheSource, 'memory', 'panel must stay on memory after failed CLI scan');
      assert.equal(await getTurns(), 1, 'panel must NOT drop from 1 -> 0 after failed CLI scan');

      // 3b. Dynamically added disk anchor is mirrored while still in memory fallback
      const q1 = await fetch(`http://127.0.0.1:${srv.port}/api/quota/anchors?account=${workAcc.id}`).then((r) => r.json());
      assert.equal((q1.anchors || []).length, 2, 'dynamic disk anchor must mirror into memory fallback');

      // Once writer completes a clean CLI scan, versioned bitmask (0xa101) is set and panel hot-attaches cleanly
      const { db: writerOk } = openTelemetryCacheDb(dir, { readOnly: false });
      try {
        runIncrementalIndex(writerOk, { sources: ['cli'], force: true });
        const uvOk = Number(writerOk.prepare('PRAGMA user_version').get()?.user_version || 0);
        assert.equal(uvOk, INDEX_READY_MAGIC_V2 | INDEX_READY_BIT_CLI);
      } finally {
        writerOk.close();
      }

      const hOk = await fetch(`http://127.0.0.1:${srv.port}/api/health`).then((r) => r.json());
      assert.equal(hOk.cacheSource, 'disk', 'clean CLI scan must trigger hot-attach to disk');
      assert.equal(await getTurns(), 1, 'panel must stay at 1 turn after hot-attach');
    } finally {
      await srv.close();
    }
  } finally {
    process.env.HOME = prevHome;
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
