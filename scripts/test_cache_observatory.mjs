import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_IDLE_THRESHOLD_MS,
  DEFAULT_GAP_BREAKPOINTS_SEC,
  GAP_BUCKETS,
  OBS_TIME_GRANULARITIES,
  analyzeTurnsForObservatory,
  buildCompareMarkdown,
} from '../sidecars/lens_panel/lib/cache_observatory.mjs';
import { buildSessionCacheTurnRows, getAnalytics, listRecentConversations, openTelemetryCacheDb, parseLocalDateRange, resolveTimeRange } from '../sidecars/lens_panel/lib/indexer.mjs';
import { addAccountSwitch, createAccount, ensureAccountSchema, mergeAccount } from '../sidecars/lens_panel/lib/accounts.mjs';
import { queryRequestsPage } from '../sidecars/lens_panel/lib/request_speed.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function makeTurn({
  conv = 'conv-1',
  step = 1,
  model = 'gemini-4-neon',
  display = 'Gemini 4 Neon (High)',
  createdMs,
  completedMs,
  uncached = 2000,
  cacheRead = 98000,
  reqId = '',
}) {
  return {
    conversation_id: conv,
    step_idx: step,
    source: 'cli',
    created_at_ms: createdMs,
    completed_at_ms: completedMs,
    canonical_model_id: model,
    display_name: display,
    pool: 'gemini',
    uncached_in: uncached,
    cache_read: cacheRead,
    cache_create: 0,
    thinking_out: 100,
    visible_out: 200,
    total_out: 300,
    provider_request_id: reqId,
  };
}

test('empty input returns valid timeSeries structure for all granularities', () => {
  const toMs = Date.parse('2026-11-22T12:00:00Z');
  const res = analyzeTurnsForObservatory([], null, { fromMs: toMs - 7 * DAY, toMs });
  assert.equal(res.summary.followUpTurns, 0);
  assert.equal(res.timeSeries.activeThresholdSec, Math.round(ACTIVE_IDLE_THRESHOLD_MS / 1000));
  assert.equal(res.timeSeries.anchorToMs, toMs);
  for (const g of OBS_TIME_GRANULARITIES) {
    assert.deepEqual(res.timeSeries.granularities[g], []);
  }
});

test('timeSeries aggregates 1h/5h/1d/7d accurately and separates <=5m active zone from >5m idle misses', () => {
  const base = Date.parse('2026-11-20T04:00:00Z');
  const toMs = base + 2 * DAY; // 2026-11-22T04:00:00Z

  const rows = [
    // Day 1 (Nov 20): conv-1 cold start + 1 short-gap unexpected 0% miss + 1 bounce-back hit
    makeTurn({ conv: 'conv-1', step: 1, createdMs: base, completedMs: base + 1000, uncached: 10000, cacheRead: 90000 }),
    // 20s idle -> unexpected 0% miss (<=5m active zone!)
    makeTurn({ conv: 'conv-1', step: 2, createdMs: base + 21_000, completedMs: base + 25_000, uncached: 100000, cacheRead: 0 }),
    // 5s idle -> bounce-back hit (<=5m active zone!)
    makeTurn({ conv: 'conv-1', step: 3, createdMs: base + 30_000, completedMs: base + 35_000, uncached: 2000, cacheRead: 98000 }),

    // Day 2 (Nov 21): conv-2 (Neon) with 1 long-idle (>10m) miss + 1 short-gap hit, plus conv-3 (Hydrogen)
    makeTurn({ conv: 'conv-2', step: 1, createdMs: base + DAY, completedMs: base + DAY + 1000, uncached: 5000, cacheRead: 95000 }),
    // 15m idle -> unexpected 0% miss (OUTSIDE <=5m active zone!)
    makeTurn({ conv: 'conv-2', step: 2, createdMs: base + DAY + 901_000, completedMs: base + DAY + 905_000, uncached: 100000, cacheRead: 0 }),
    // 10s idle -> hit (<=5m active zone!)
    makeTurn({ conv: 'conv-2', step: 3, createdMs: base + DAY + 915_000, completedMs: base + DAY + 920_000, uncached: 1000, cacheRead: 99000 }),

    // Model switch & compaction must be excluded from both matrix and timeSeries
    makeTurn({
      conv: 'conv-2',
      step: 4,
      model: 'gemini-4-hydrogen',
      display: 'Gemini 4 Hydrogen (High)',
      createdMs: base + DAY + 925_000,
      completedMs: base + DAY + 930_000,
      uncached: 50000,
      cacheRead: 0,
    }),
    // Follow-up on Hydrogen (valid follow-up after model switch)
    makeTurn({
      conv: 'conv-2',
      step: 5,
      model: 'gemini-4-hydrogen',
      display: 'Gemini 4 Hydrogen (High)',
      createdMs: base + DAY + 935_000,
      completedMs: base + DAY + 940_000,
      uncached: 2000,
      cacheRead: 48000,
    }),
  ];

  // Custom breakpoints WITHOUT 300s to verify activeThreshold (<=5m) is independent of gapBreakpointsSec
  const res = analyzeTurnsForObservatory(rows, null, {
    fromMs: base - HOUR,
    toMs,
    gapBreakpointsSec: [10, 60, 600],
  });

  // Total valid follow-ups: 2 (Day 1) + 2 (Day 2 Neon) + 1 (Day 2 Hydrogen) = 5
  assert.equal(res.summary.followUpTurns, 5);
  assert.equal(res.summary.modelSwitchTurns, 1);

  const daySlices = res.timeSeries.granularities['1d'];
  assert.equal(daySlices.length, 2);

  // Day 1: 2 turns, both <=5m, 1 unexpected 0% miss
  const d1 = daySlices[0];
  assert.equal(d1.all.turns, 2);
  assert.equal(d1.all.activeTurns, 2);
  assert.equal(d1.all.activeUnexpMisses, 1);
  assert.equal(d1.all.unexpMisses, 1);
  assert.equal(d1.all.hits, 1);
  assert.ok(d1.byModel['gemini-4-neon']);
  assert.equal(d1.byModel['gemini-4-hydrogen'], undefined);

  // Day 2: Neon has 2 turns, 1 overall unexpMiss (at 15m), 0 active (<=5m) unexpMisses!
  const d2 = daySlices[1];
  assert.equal(d2.all.turns, 3);
  assert.equal(d2.byModel['gemini-4-neon'].turns, 2);
  assert.equal(d2.byModel['gemini-4-neon'].unexpMisses, 1);
  assert.equal(d2.byModel['gemini-4-neon'].activeTurns, 1);
  assert.equal(d2.byModel['gemini-4-neon'].activeUnexpMisses, 0);
  assert.equal(d2.byModel['gemini-4-neon'].activeWeightedHitRatio, 0.99);
  assert.equal(d2.byModel['gemini-4-hydrogen'].turns, 1);
  assert.equal(d2.byModel['gemini-4-hydrogen'].activeWeightedHitRatio, 0.96);

  // Verify rolling 5h granularity places Day 1 and Day 2 into distinct 5h slices aligned to toMs
  const fiveHSlices = res.timeSeries.granularities['5h'];
  assert.equal(fiveHSlices.length, 2);
  assert.equal((toMs - fiveHSlices[0].endMs) % (5 * HOUR), 0);
  assert.equal(fiveHSlices[0].endMs - fiveHSlices[0].startMs, 5 * HOUR);

  // Verify modelNames map
  assert.equal(res.timeSeries.modelNames['gemini-4-neon'], 'Gemini 4 Neon (High)');
  assert.equal(res.timeSeries.modelNames['gemini-4-hydrogen'], 'Gemini 4 Hydrogen (High)');

  // Verify Compare Markdown formatter
  const md = buildCompareMarkdown({
    periods: [
      { label: 'Day 1', stats: d1.byModel['gemini-4-neon'] },
      { label: 'Day 2', stats: d2.byModel['gemini-4-neon'] },
    ],
    gapBuckets: res.gapBuckets,
    modelLabel: 'Gemini 4 Neon (High)',
    metric: 'hitRate',
  });
  assert.match(md, /Prompt Cache Period Comparison/);
  assert.match(md, /\| Day 1 \| 2 \| 49\.0% \| 50\.00% \(1\/2\) \|/);
  assert.match(md, /\| Day 2 \| 2 \| 99\.0% \| 0\.00% \(0\/1\) \|/);
});

test('timeSeries caps 1h slices to 24 most recent non-empty slices', () => {
  const base = Date.parse('2026-11-20T00:00:00Z');
  const rows = [
    makeTurn({ conv: 'conv-cap', step: 0, createdMs: base, completedMs: base + 1000, uncached: 5000, cacheRead: 95000 }),
  ];
  for (let h = 1; h <= 30; h++) {
    const ts = base + h * HOUR;
    rows.push(
      makeTurn({
        conv: 'conv-cap',
        step: h,
        createdMs: ts,
        completedMs: ts + 1000,
        uncached: 2000,
        cacheRead: 98000,
      })
    );
  }
  const toMs = base + 31 * HOUR;
  const res = analyzeTurnsForObservatory(rows, null, { fromMs: base, toMs });
  assert.equal(res.timeSeries.granularities['1h'].length, 24);
  // Oldest kept slice should be hour 7 (30 - 24 + 1 = 7)
  assert.equal(res.timeSeries.granularities['1h'][0].startMs, base + 7 * HOUR);
  assert.equal(res.timeSeries.granularities['1h'][23].startMs, base + 30 * HOUR);
});

test('timeSeries handles boundary_cut, compaction exclusion, activeTurns===0, totalIn===0, and pipe escaping', () => {
  const base = Date.parse('2026-11-21T08:00:00Z');
  const toMs = base + 2 * HOUR;
  const rows = [
    // Cold start with 100k context (95% cached)
    makeTurn({ conv: 'c-edge', step: 1, createdMs: base, completedMs: base + 1000, uncached: 5000, cacheRead: 95000 }),
    // Boundary cut: prevHit=95%, curCacheRead=15000 (in [5000, 28000]), curHit=15% (<40%), 30s idle (<=5m)
    makeTurn({ conv: 'c-edge', step: 2, createdMs: base + 31_000, completedMs: base + 35_000, uncached: 85000, cacheRead: 15000 }),
    // Compacted turn: prevTotal=100k > 20k, curTotal=20k < 65k -> must be excluded from both matrix & timeSeries
    makeTurn({ conv: 'c-edge', step: 3, createdMs: base + 40_000, completedMs: base + 45_000, uncached: 20000, cacheRead: 0 }),
    // Long-idle (>5m) turn in second hour with 0 input tokens (edge guard: weightedHitRatio -> null)
    makeTurn({ conv: 'c-edge', step: 4, createdMs: base + HOUR + 600_000, completedMs: base + HOUR + 605_000, uncached: 0, cacheRead: 0 }),
  ];

  const res = analyzeTurnsForObservatory(rows, null, { fromMs: base - HOUR, toMs });
  assert.equal(res.summary.boundaryCuts, 1);
  assert.equal(res.summary.compactedTurns, 1);
  assert.equal(res.summary.followUpTurns, 2);

  const hourSlices = res.timeSeries.granularities['1h'];
  assert.equal(hourSlices.length, 2);
  // Hour 1: boundary_cut recorded in both overall and active
  assert.equal(hourSlices[0].all.boundaryCuts, 1);
  assert.equal(hourSlices[0].all.activeBoundaryCuts, 1);
  assert.equal(hourSlices[0].all.activeTurns, 1);
  // Hour 2: only long-idle zero-input turn -> activeTurns===0 & weightedHitRatio===null (never 0)
  assert.equal(hourSlices[1].all.turns, 1);
  assert.equal(hourSlices[1].all.activeTurns, 0);
  assert.equal(hourSlices[1].all.activeWeightedHitRatio, null);
  assert.equal(hourSlices[1].all.weightedHitRatio, null);

  // Markdown formatter edge cases: empty list & pipe/newline escaping
  const emptyMd = buildCompareMarkdown({ periods: [], gapBuckets: res.gapBuckets, modelLabel: 'A|B\nC' });
  assert.match(emptyMd, /A\\\|B C/);
  assert.doesNotMatch(emptyMd, /\| Period \|/);

  const md = buildCompareMarkdown({
    periods: [{ label: 'Nov 21 | A\nB', stats: hourSlices[1].all }],
    gapBuckets: res.gapBuckets,
    modelLabel: 'Gemini|4',
    metric: 'weightedHitRatio',
  });
  assert.match(md, /Gemini\\\|4/);
  assert.match(md, /\| Nov 21 \\\| A B \| 1 \| — \| — \|/);
});

test('1h slice keys use unique UTC hour startMs so repeated local hours never collide', () => {
  const h1 = Date.parse('2026-11-01T05:15:00Z');
  const h2 = Date.parse('2026-11-01T06:15:00Z'); // 1 hour later (repeated 01:xx in America/New_York DST fall-back)
  const rows = [
    makeTurn({ conv: 'c-dst', step: 0, createdMs: h1 - 10_000, completedMs: h1 - 5_000, uncached: 5000, cacheRead: 95000 }),
    makeTurn({ conv: 'c-dst', step: 1, createdMs: h1, completedMs: h1 + 1000, uncached: 2000, cacheRead: 98000 }),
    makeTurn({ conv: 'c-dst', step: 2, createdMs: h2, completedMs: h2 + 1000, uncached: 2000, cacheRead: 98000 }),
  ];
  const res = analyzeTurnsForObservatory(rows, null, { fromMs: h1 - HOUR, toMs: h2 + HOUR });
  const hSlices = res.timeSeries.granularities['1h'];
  assert.equal(hSlices.length, 2);
  assert.notEqual(hSlices[0].key, hSlices[1].key);
  assert.equal(hSlices[1].startMs - hSlices[0].startMs, HOUR);
  assert.ok(h1 + 1000 >= hSlices[0].startMs && h1 + 1000 < hSlices[0].endMs);
  assert.ok(h2 + 1000 >= hSlices[1].startMs && h2 + 1000 < hSlices[1].endMs);
});

test('default gap breakpoints omit 10s and start at 1m', () => {
  assert.deepEqual(DEFAULT_GAP_BREAKPOINTS_SEC, [60, 300, 600, 3600]);
  assert.deepEqual(GAP_BUCKETS, ['<=1m', '1-5m', '5-10m', '10-60m', '>1h']);
});

test('parseLocalDateRange & resolveTimeRange support minute-level custom ranges and validate dates', () => {
  const day = parseLocalDateRange('2026-12-01');
  assert.ok(day);
  assert.equal(day.end - day.start, 86400 * 1000 - 1);

  const minRange = parseLocalDateRange('2026-12-01T14:25');
  assert.ok(minRange);
  assert.equal(new Date(minRange.start).getHours(), 14);
  assert.equal(new Date(minRange.start).getMinutes(), 25);
  assert.equal(new Date(minRange.start).getSeconds(), 0);
  assert.equal(new Date(minRange.end).getSeconds(), 59);
  assert.equal(minRange.end - minRange.start, 59_999);

  // Invalid date/time rejected
  assert.equal(parseLocalDateRange('2026-02-31T10:00'), null);
  assert.equal(parseLocalDateRange('2026-12-01T25:00'), null);

  // resolveTimeRange minute bounds + inverted swap
  const r1 = resolveTimeRange('custom', '2026-12-01T10:15', '2026-12-01T15:45');
  assert.equal(r1.key, 'custom');
  assert.equal(r1.fromMs, parseLocalDateRange('2026-12-01T10:15').start);
  assert.equal(r1.toMs, parseLocalDateRange('2026-12-01T15:45').end);

  const rSwapped = resolveTimeRange('custom', '2026-12-01T15:45', '2026-12-01T10:15');
  assert.equal(rSwapped.fromMs, parseLocalDateRange('2026-12-01T10:15').start);
  assert.equal(rSwapped.toMs, parseLocalDateRange('2026-12-01T15:45').end);
});

test('legacy config migrates 90d defaultRange and [10,60,300,600,3600] breakpoints once while preserving explicit 10s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-cfg-mig-'));
  try {
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        defaultRange: '90d',
        obsGapBreakpointsSec: [10, 60, 300, 600, 3600],
      })
    );
    const rt = createLensRuntime({ dataDir: dir, mode: 'standalone' });
    try {
      const loaded = rt.loadConfig();
      assert.equal(loaded.defaultRange, '30d');
      assert.deepEqual(loaded.obsGapBreakpointsSec, [60, 300, 600, 3600]);

      // Explicit user save restoring 10s must be preserved on subsequent loads
      rt.saveConfig({ obsGapBreakpointsSec: [10, 60, 300, 600, 3600] });
      const reloaded = rt.loadConfig();
      assert.deepEqual(reloaded.obsGapBreakpointsSec, [10, 60, 300, 600, 3600]);

      // Boolean values must be ignored in quota5hRatioByPool
      rt.saveConfig({ quota5hRatioByPool: { gemini: true, '3p': 0.2 } });
      const afterRatio = rt.loadConfig();
      assert.equal(afterRatio.quota5hRatioByPool.gemini, undefined);
      assert.equal(afterRatio.quota5hRatioByPool['3p'], 0.2);

      // Explicit user turning include5h off stays false after v2 migration
      rt.saveConfig({ autoQuota: { include5h: false } });
      assert.equal(rt.loadConfig().autoQuota.include5h, false);
    } finally {
      rt.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('modelCost.topSessions and cacheObservatory.topWastedSessions rank conversations and keep issueMarkdown sanitized', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-top-sess-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const base = Date.parse('2020-05-01T10:00:00Z');

    db.prepare(`
      INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, workspace, title, last_activity_ms, indexed_at)
      VALUES ('/tmp/a', ?, 'cli', ?, 100, 0, 0, '/proj/alpha', 'Secret Alpha Refactor', ?, ?),
             ('/tmp/b', ?, 'desktop', ?, 100, 0, 0, '/proj/beta', 'Secret Beta Debug', ?, ?)
    `).run('conv-alpha', base, base, base, 'conv-beta', base, base, base);

    const ins = db.prepare(`
      INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, display_name, pool, uncached_in, cache_read, cache_create,
        thinking_out, visible_out, total_out
      ) VALUES (?, ?, ?, ?, ?, 'gemini-4-neon', 'Gemini 4 Neon', 'gemini', ?, ?, 0, 100, 200, 300)
    `);
    // conv-alpha: 2 turns, huge uncached 0% miss on step 2 (expensive + wasted!)
    ins.run('conv-alpha', 1, 'cli', base, base + 1000, 10_000, 90_000);
    ins.run('conv-alpha', 2, 'cli', base + 20_000, base + 25_000, 200_000, 0);
    // conv-beta: 2 turns, clean cache hit (cheaper, no miss waste)
    ins.run('conv-beta', 1, 'desktop', base + 30_000, base + 31_000, 5_000, 45_000);
    ins.run('conv-beta', 2, 'desktop', base + 40_000, base + 41_000, 1_000, 50_000);

    const analytics = getAnalytics(
      db,
      pricing,
      {
        range: 'custom',
        from: String(base - 1000),
        to: String(base + 60_000),
        sources: ['cli', 'desktop'],
        modules: new Set(['model-cost', 'cache-observatory']),
      }
    );

    const topS = analytics.modelCost.topSessions;
    assert.equal(topS.length, 2);
    assert.equal(topS[0].conversationId, 'conv-alpha');
    assert.equal(topS[0].title, 'Secret Alpha Refactor');
    assert.equal(topS[0].peakContextTokens, 200_000);
    assert.ok(topS[0].costUsd > topS[1].costUsd);

    const wasted = analytics.cacheObservatory.topWastedSessions;
    assert.equal(wasted.length, 1);
    assert.equal(wasted[0].conversationId, 'conv-alpha');
    assert.equal(wasted[0].title, 'Secret Alpha Refactor');
    assert.equal(wasted[0].unexpectedFullMisses, 1);
    assert.ok(wasted[0].missPenaltyUsd > 0);
    assert.equal(analytics.cacheObservatory.topAnomalies[0].conversationId, 'conv-alpha');

    // Privacy check: issueMarkdown must NEVER contain local conversation titles or IDs
    assert.doesNotMatch(analytics.cacheObservatory.issueMarkdown, /Secret Alpha Refactor|conv-alpha/);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('calendarTrends aggregates full all-time history beyond 90 days for cumulative totals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-cal-all-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const oldMs = Date.parse('2019-06-15T12:00:00Z');
    const recentMs = Date.now() - 3600_000;

    db.prepare(`
      INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, workspace, title, last_activity_ms, indexed_at)
      VALUES ('/tmp/old', 'conv-old', 'cli', ?, 100, 0, 0, '/proj/cal-hist-only', 'Old Turn', ?, ?),
             ('/tmp/new', 'conv-new', 'cli', ?, 100, 0, 0, '/proj/cal-hist-only', 'New Turn', ?, ?)
    `).run(oldMs, oldMs, oldMs, recentMs, recentMs, recentMs);

    const ins = db.prepare(`
      INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, display_name, pool, uncached_in, cache_read, cache_create,
        thinking_out, visible_out, total_out
      ) VALUES (?, 1, 'cli', ?, ?, 'gemini-4-neon', 'Gemini 4 Neon', 'gemini', 100000, 50000, 0, 1000, 2000, 3000)
    `);
    ins.run('conv-old', oldMs, oldMs);
    ins.run('conv-new', recentMs, recentMs);

    const analytics = getAnalytics(db, pricing, {
      range: 'today',
      sources: ['cli'],
      workspace: '/proj/cal-hist-only',
      modules: new Set(['calendar-trends']),
    });

    const days = analytics.calendarTrends?.days || [];
    assert.equal(days.length, 2, 'must include historical day older than 90d even when global range is today');
    const oldDay = days.find((d) => d.date.startsWith('2019-06-'));
    assert.ok(oldDay, 'expected 2019-06 historical day in calendarTrends.days');
    assert.equal(oldDay.turns, 1);
    assert.equal(oldDay.totalTokens, 153000);
    assert.ok(oldDay.costUsd > 0);

    // Memo cache hit on identical call, then invalidation when a new turn arrives
    const analytics2 = getAnalytics(db, pricing, {
      range: 'today',
      sources: ['cli'],
      workspace: '/proj/cal-hist-only',
      modules: new Set(['calendar-trends']),
    });
    assert.strictEqual(analytics2.calendarTrends, analytics.calendarTrends, 'calendarTrends should hit memo cache when DB is unchanged');

    ins.run('conv-new-2', recentMs + 1000, recentMs + 1000);
    db.prepare(`
      INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, workspace, title, last_activity_ms, indexed_at)
      VALUES ('/tmp/new2', 'conv-new-2', 'cli', ?, 100, 0, 0, '/proj/cal-hist-only', 'New Turn 2', ?, ?)
    `).run(recentMs + 1000, recentMs + 1000, recentMs + 1000);
    const analytics3 = getAnalytics(db, pricing, {
      range: 'today',
      sources: ['cli'],
      workspace: '/proj/cal-hist-only',
      modules: new Set(['calendar-trends']),
    });
    assert.notStrictEqual(analytics3.calendarTrends, analytics.calendarTrends, 'calendarTrends memo cache must invalidate after new turn');
    assert.equal(
      analytics3.calendarTrends.days.reduce((a, d) => a + d.turns, 0),
      3,
      'updated calendarTrends must reflect newly inserted turn'
    );

    // Account switch + mergeAccount must also invalidate per-account calendarTrendsCache
    ensureAccountSchema(db);
    const accA = createAccount(db, { name: 'Acc A' }).account;
    const accB = createAccount(db, { name: 'Acc B' }).account;
    addAccountSwitch(db, { source: 'cli', accountId: accA.id, effectiveFromMs: oldMs - 1000 });
    const calA = getAnalytics(db, pricing, {
      range: 'today',
      sources: ['cli'],
      workspace: '/proj/cal-hist-only',
      accountId: accA.id,
      modules: new Set(['calendar-trends']),
    });
    assert.equal(calA.calendarTrends.days.reduce((a, d) => a + d.turns, 0), 3);
    const calB1 = getAnalytics(db, pricing, {
      range: 'today',
      sources: ['cli'],
      workspace: '/proj/cal-hist-only',
      accountId: accB.id,
      modules: new Set(['calendar-trends']),
    });
    assert.equal(calB1.calendarTrends.days.length, 0);
    mergeAccount(db, { fromId: accA.id, toId: accB.id });
    const calB2 = getAnalytics(db, pricing, {
      range: 'today',
      sources: ['cli'],
      workspace: '/proj/cal-hist-only',
      accountId: accB.id,
      modules: new Set(['calendar-trends']),
    });
    assert.notStrictEqual(calB2.calendarTrends, calB1.calendarTrends, 'mergeAccount must invalidate calendarTrendsCache');
    assert.equal(calB2.calendarTrends.days.reduce((a, d) => a + d.turns, 0), 3, 'merged account must see transferred turns');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('canonical indexed_files JOIN prevents turn duplication across duplicate db_path rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-dup-idx-'));
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const base = Date.parse('2020-07-01T10:00:00Z');

    // Same (source='cli', conversation_id='conv-dup') recorded under two different db_paths
    db.prepare(`
      INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, workspace, title, last_activity_ms, indexed_at)
      VALUES ('/tmp/old/conv-dup.db', 'conv-dup', 'cli', ?, 100, 0, 0, '/proj/old-ws', 'Old Title', ?, ?),
             ('/tmp/new/conv-dup.db', 'conv-dup', 'cli', ?, 200, 0, 0, '/proj/new-ws', 'Canonical Title', ?, ?)
    `).run(base, base, base, base + 60_000, base + 60_000, base + 60_000);

    const ins = db.prepare(`
      INSERT INTO turns (
        conversation_id, step_idx, source, created_at_ms, completed_at_ms,
        canonical_model_id, display_name, pool, uncached_in, cache_read, cache_create,
        thinking_out, visible_out, total_out
      ) VALUES ('conv-dup', ?, 'cli', ?, ?, 'gemini-4-neon', 'Gemini 4 Neon', 'gemini', ?, ?, 0, 0, 100, 100)
    `);
    // 3 turns, 100k prompt each: 90k -> 0 -> 90k (2 follow-ups, weighted hit = 90k/200k = 45%)
    ins.run(1, base, base + 1000, 10_000, 90_000);
    ins.run(2, base + 15_000, base + 16_000, 100_000, 0);
    ins.run(3, base + 30_000, base + 31_000, 10_000, 90_000);

    const analytics = getAnalytics(db, pricing, {
      range: 'custom',
      from: String(base - 1000),
      to: String(base + 60_000),
      sources: ['cli'],
      modules: new Set(['model-cost', 'cache-observatory']),
    });

    assert.equal(analytics.cacheObservatory.summary.followUpTurns, 2, 'followUpTurns must not double-count');
    assert.ok(
      Math.abs(analytics.cacheObservatory.summary.weightedFollowUpHitRatio - 0.45) < 0.001,
      `expected weightedFollowUpHitRatio 0.45, got ${analytics.cacheObservatory.summary.weightedFollowUpHitRatio}`
    );
    assert.equal(analytics.modelCost.topSessions.length, 1);
    assert.equal(analytics.modelCost.topSessions[0].turns, 3, 'topSessions turns must not double-count');
    assert.equal(analytics.modelCost.topSessions[0].title, 'Canonical Title');
    assert.equal(analytics.modelCost.topSessions[0].workspace, '/proj/new-ws');

    // Old stale workspace must not match canonical metadata
    const oldWsAnalytics = getAnalytics(db, pricing, {
      range: 'custom',
      from: String(base - 1000),
      to: String(base + 60_000),
      sources: ['cli'],
      workspace: '/proj/old-ws',
      modules: new Set(['model-cost', 'cache-observatory']),
    });
    assert.equal(oldWsAnalytics.modelCost.topSessions.length, 0);
    assert.equal(oldWsAnalytics.cacheObservatory.summary.followUpTurns, 0);

    // queryRequestsPage must also return exact 3 rows without duplication
    const reqPage = queryRequestsPage(db, pricing, {
      sources: ['cli'],
      fromMs: base - 1000,
      toMs: base + 60_000,
      sort: 'cost',
    });
    assert.equal(reqPage.items.length, 3);
    assert.equal(reqPage.items[0].title, 'Canonical Title');

    // listRecentConversations must deduplicate duplicate db_path rows per (source, conversation_id)
    const futureMs = Date.now() + 3_600_000;
    db.prepare(`
      INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, workspace, title, last_activity_ms, indexed_at)
      VALUES ('/tmp/old/conv-dup-rec.db', 'conv-dup-rec', 'cli', ?, 100, 0, 0, '/proj/old-ws', 'Old Recent', ?, ?),
             ('/tmp/new/conv-dup-rec.db', 'conv-dup-rec', 'cli', ?, 200, 0, 0, '/proj/new-ws', 'Canonical Recent', ?, ?)
    `).run(futureMs, futureMs, futureMs, futureMs + 60_000, futureMs + 60_000, futureMs + 60_000);
    const recent = listRecentConversations(db, { sources: ['cli'], limit: 15 });
    const dupEntries = recent.filter((r) => r.conversationId === 'conv-dup-rec');
    assert.equal(dupEntries.length, 1, 'listRecentConversations must return exactly 1 row per conversation');
    assert.equal(dupEntries[0].title, 'Canonical Recent');
    assert.equal(dupEntries[0].workspace, '/proj/new-ws');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('topSessions returns union of Top-20 across sort keys, include5h:false is preserved, and invalid custom range returns 400', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-p1p2-'));
  try {
    // 1. Persisted autoQuota.include5h: false must NOT be overwritten on load
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ autoQuota: { enabled: true, include5h: false } }),
      'utf8'
    );
    const rt = createLensRuntime({ dataDir: dir, mode: 'standalone' });
    try {
      const routes = new Map();
      rt.registerRoutes((m, p, h) => routes.set(`${m} ${p}`, h));
      const cfgRes = await routes.get('GET /api/config')({});
      assert.equal(cfgRes.config.autoQuota.enabled, true);
      assert.equal(cfgRes.config.autoQuota.include5h, false, 'persisted include5h:false must be respected');

      // 2. Invalid non-empty custom range parameter must return jsonError(400, ...) HTTP error payload
      const badAn = await routes.get('GET /api/analytics')({
        range: 'custom',
        from: '2026-02-31T10:00',
        to: '2026-03-01T10:00',
      });
      assert.equal(badAn.status, 400);
      assert.ok(String(badAn.contentType || '').startsWith('application/json'));
      assert.ok(JSON.parse(badAn.body).error, '400 response must serialize JSON error body');
      const badReq = await routes.get('GET /api/requests')({
        range: 'custom',
        from: 'not-a-date',
        to: '2026-03-01T10:00',
      });
      assert.equal(badReq.status, 400);
      assert.ok(String(badReq.contentType || '').startsWith('application/json'));
      assert.ok(JSON.parse(badReq.body).error, '400 response must serialize JSON error body');

      // 3. Top Sessions multi-sort union: 20 expensive 1-turn sessions + 1 cheap 8-turn session
      const db = rt.cacheDb;
      const pricing = loadPricingState(dir);
      const base = Date.parse('2020-08-01T10:00:00Z');
      const insFile = db.prepare(`
        INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, workspace, title, last_activity_ms, indexed_at)
        VALUES (?, ?, 'cli', ?, 100, 0, 0, '/proj/union', ?, ?, ?)
      `);
      const insTurn = db.prepare(`
        INSERT INTO turns (
          conversation_id, step_idx, source, created_at_ms, completed_at_ms,
          canonical_model_id, display_name, pool, uncached_in, cache_read, cache_create,
          thinking_out, visible_out, total_out
        ) VALUES (?, ?, 'cli', ?, ?, 'gemini-4-neon', 'Gemini 4 Neon', 'gemini', ?, 0, 0, 0, 100, 100)
      `);
      for (let i = 0; i < 20; i++) {
        const cid = `exp-${i}`;
        insFile.run(`/tmp/${cid}`, cid, base + i * 1000, `Exp ${i}`, base + i * 1000, base + i * 1000);
        insTurn.run(cid, 1, base + i * 1000, base + i * 1000 + 500, 500_000);
      }
      // 21st session: cheap per turn, but 8 turns (#1 by turns!)
      insFile.run('/tmp/many-turns', 'many-turns', base + 30_000, 'Many Turns', base + 30_000, base + 30_000);
      for (let s = 1; s <= 8; s++) {
        insTurn.run('many-turns', s, base + 30_000 + s * 100, base + 30_000 + s * 100 + 50, 1000);
      }

      const an = getAnalytics(db, pricing, {
        range: 'custom',
        from: String(base - 1000),
        to: String(base + 100_000),
        sources: ['cli'],
        workspace: '/proj/union',
        modules: new Set(['model-cost']),
      });
      const many = an.modelCost.topSessions.find((s) => s.conversationId === 'many-turns');
      assert.ok(many, 'cheap 8-turn session must be included in topSessions union');
      assert.equal(many.turns, 8);
    } finally {
      rt.close();
    }

    // Also verify missing include5h defaults to true
    const dir2 = mkdtempSync(join(tmpdir(), 'agy-lens-inc5h-def-'));
    try {
      writeFileSync(join(dir2, 'settings.json'), JSON.stringify({ autoQuota: { enabled: true } }), 'utf8');
      const rt2 = createLensRuntime({ dataDir: dir2, mode: 'standalone' });
      try {
        const routes2 = new Map();
        rt2.registerRoutes((m, p, h) => routes2.set(`${m} ${p}`, h));
        const cfg2 = await routes2.get('GET /api/config')({});
        assert.equal(cfg2.config.autoQuota.include5h, true, 'missing include5h should default to true');
      } finally {
        rt2.close();
      }
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSessionCacheTurnRows distinguishes initial cold vs mid-session miss and tracks idle gap & causes', () => {
  const base = 1_775_000_000_000;
  const turns = [
    {
      step_idx: 1,
      created_at_ms: base,
      completed_at_ms: base + 4_000,
      canonical_model_id: 'gemini-4-neon',
      display_name: 'Gemini 4 Neon',
      cache_read: 0,
      uncached_in: 30_000,
      cache_create: 0,
    },
    {
      step_idx: 2,
      created_at_ms: base + 29_000, // 25s idle after prev completed
      completed_at_ms: base + 35_000,
      canonical_model_id: 'gemini-4-neon',
      display_name: 'Gemini 4 Neon',
      cache_read: 90_000,
      uncached_in: 10_000,
      cache_create: 0,
    },
    {
      step_idx: 3,
      created_at_ms: base + 55_000, // 20s idle
      completed_at_ms: base + 60_000,
      canonical_model_id: 'gemini-4-neon',
      display_name: 'Gemini 4 Neon',
      cache_read: 20_000,
      uncached_in: 30_000, // 50k < 100k * 0.65 => compacted; hitRatio 0.4 < 0.9 - 0.25 => drop
      cache_create: 0,
    },
    {
      step_idx: 4,
      created_at_ms: base + 60_000 + 720_000, // 12m idle
      completed_at_ms: base + 60_000 + 728_000,
      canonical_model_id: 'claude-opus-5-5',
      display_name: 'Claude Opus 5.5',
      cache_read: 0,
      uncached_in: 60_000,
      cache_create: 5_000,
    },
  ];
  const costs = [{ costUsd: 0.05 }, { costUsd: 0.03 }, { costUsd: 0.08 }, { costUsd: 0.32 }];

  const rows = buildSessionCacheTurnRows(turns, costs);
  assert.equal(rows.length, 4);

  // Turn 1: initial cold start
  assert.equal(rows[0].firstTurn, true);
  assert.equal(rows[0].cold, true);
  assert.equal(rows[0].drop, false);
  assert.equal(rows[0].idleGapMs, null);
  assert.equal(rows[0].prevHitRatio, null);
  assert.equal(rows[0].modelSwitched, false);
  assert.equal(rows[0].compacted, false);
  assert.equal(rows[0].costUsd, 0.05);

  // Turn 2: normal cache hit
  assert.equal(rows[1].firstTurn, false);
  assert.equal(rows[1].cold, false);
  assert.equal(rows[1].drop, false);
  assert.equal(rows[1].idleGapMs, 25_000);
  assert.equal(rows[1].prevHitRatio, 0);
  assert.equal(rows[1].hitRatio, 0.9);
  assert.equal(rows[1].modelSwitched, false);
  assert.equal(rows[1].compacted, false);

  // Turn 3: partial drop with compaction
  assert.equal(rows[2].firstTurn, false);
  assert.equal(rows[2].cold, false);
  assert.equal(rows[2].drop, true);
  assert.equal(rows[2].idleGapMs, 20_000);
  assert.equal(rows[2].prevHitRatio, 0.9);
  assert.equal(rows[2].compacted, true);
  assert.equal(rows[2].modelSwitched, false);

  // Turn 4: mid-session full miss with 12m idle + model switch
  assert.equal(rows[3].firstTurn, false);
  assert.equal(rows[3].cold, true);
  assert.equal(rows[3].drop, false);
  assert.equal(rows[3].idleGapMs, 720_000);
  assert.equal(rows[3].prevHitRatio, 0.4);
  assert.equal(rows[3].modelSwitched, true);
  assert.equal(rows[3].modelName, 'Claude Opus 5.5');
  assert.equal(rows[3].cacheCreate, 5_000);
  assert.equal(rows[3].costUsd, 0.32);

  // Edge cases: empty array and omitted turnCosts
  assert.deepEqual(buildSessionCacheTurnRows([]), []);
  const single = buildSessionCacheTurnRows([turns[0]]);
  assert.equal(single.length, 1);
  assert.equal(single[0].firstTurn, true);
  assert.equal(single[0].costUsd, null);
});
