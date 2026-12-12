import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { createAccount, setConversationAccountOverride } from '../sidecars/lens_panel/lib/accounts.mjs';
import {
  INDEX_READY_BIT_CLI,
  INDEX_READY_BIT_DESKTOP,
  INDEX_READY_MAGIC_V2,
  getAnalytics,
  getDbIndexRevision,
  getIndexStatus,
  getSessionSnapshot,
  openTelemetryCacheDb,
  rebuildIndex,
  resolveSourceDirs,
  runIncrementalIndex,
} from '../sidecars/lens_panel/lib/indexer.mjs';
import { calculateTurnCost } from '../sidecars/lens_panel/lib/pricing.mjs';
import {
  queryAggregatedSpend,
  queryRawTurnsInRange,
  withReadSnapshot,
} from '../sidecars/lens_panel/lib/turn_query.mjs';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';

const desktopId = 'aaaaaaaa-1111-2222-3333-444444444444';
const cliId = 'bbbbbbbb-1111-2222-3333-444444444444';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'lens-index-'));
  const oldHome = process.env.HOME;
  const oldData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.HOME = home;
  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const { db, dbPath } = openTelemetryCacheDb(home);
  t.after(() => {
    db.close();
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldData !== undefined) process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = oldData;
    rmSync(home, { recursive: true, force: true });
  });
  const sourcePath = (source, id) => join(resolveSourceDirs()[source], 'conversations', id + '.db');
  return { db, dbPath, home, desktop: sourcePath('desktop', desktopId), cli: sourcePath('cli', cliId), sourcePath };
}

function sourceDb(path, tokens = 42, step = 0) {
  mkdirSync(dirname(path), { recursive: true });
  const src = new DatabaseSync(path);
  try {
    src.exec(`
      CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    // Step field 9 contains usage field 2 (uncached input, single-byte varint).
    src.prepare('INSERT OR REPLACE INTO steps VALUES (?, 15, 3, ?)').run(step, Buffer.from([74, 2, 16, tokens]));
  } finally {
    src.close();
  }
}

function state(db) {
  return {
    turns: db.prepare('SELECT * FROM turns ORDER BY conversation_id, step_idx').all(),
    files: db.prepare('SELECT * FROM indexed_files ORDER BY db_path').all(),
    enums: db.prepare('SELECT * FROM model_enums ORDER BY model_enum').all(),
    version: db.prepare('PRAGMA user_version').get().user_version,
    revision: getDbIndexRevision(db),
  };
}

test('rebuild preserves missing and unreadable sources, including partially staged data', (t) => {
  const { db, home, desktop, sourcePath } = fixture(t);
  sourceDb(desktop);
  const opts = { sources: ['desktop'], dataDir: home };
  runIncrementalIndex(db, opts);
  const before = state(db);
  assert.equal(before.turns.length, 1);
  rmSync(dirname(desktop), { recursive: true });
  const missing = rebuildIndex(db, opts);
  assert.deepEqual(state(db), before);
  assert.deepEqual(missing.failedSources, ['desktop']);
  assert.equal(getIndexStatus(db).bySource.desktop.missing, 1);

  sourceDb(desktop, 11);
  const bad = sourcePath('desktop', 'ffffffff');
  writeFileSync(bad, 'invalid sqlite');
  const broken = rebuildIndex(db, opts);
  assert.deepEqual(state(db), before);
  assert.deepEqual(broken.failedSources, ['desktop']);
  assert.equal(broken.changedDbs, 0);
  assert.equal(getIndexStatus(db).bySource.desktop.unreadable, 1);
  rmSync(bad);
  assert.equal(rebuildIndex(db, opts).changedDbs, 1);
  assert.equal(state(db).turns[0].uncached_in, 11);
});

test('rebuild publishes complete sources only and preserves unrelated readiness and rows', (t) => {
  const { db, desktop, cli } = fixture(t);
  sourceDb(cli);
  rebuildIndex(db, { sources: ['cli'] });
  const before = state(db);
  assert.equal(before.version, INDEX_READY_MAGIC_V2 | INDEX_READY_BIT_CLI);
  sourceDb(desktop, 25);
  rmSync(dirname(cli), { recursive: true });
  const result = rebuildIndex(db);
  assert.deepEqual(result.failedSources, ['cli']);
  assert.equal(result.changedDbs, 1);
  const after = state(db);
  assert.equal(after.version, before.version | INDEX_READY_BIT_DESKTOP);
  assert.deepEqual(after.turns[1], before.turns[0]);
  assert.deepEqual(after.files.find((f) => f.source === 'cli'), before.files[0]);
  sourceDb(desktop, 30, 1);
  rebuildIndex(db, { sources: ['desktop'] });
  assert.equal(state(db).turns.length, 3);
  assert.deepEqual(state(db).turns.at(-1), before.turns[0]);
});

test('full rebuild transfers a conversation from a readable empty Desktop directory to CLI', (t) => {
  const { db, desktop, sourcePath } = fixture(t);
  sourceDb(desktop);
  rebuildIndex(db, { sources: ['desktop'] });
  assert.equal(state(db).turns[0].source, 'desktop');

  const moved = sourcePath('cli', desktopId);
  mkdirSync(dirname(moved), { recursive: true });
  renameSync(desktop, moved);
  const result = rebuildIndex(db);
  assert.deepEqual(result.failedSources, []);
  assert.equal(result.changedDbs, 1);
  const { turns, files } = state(db);
  assert.deepEqual(turns.map((r) => [r.conversation_id, r.source, r.uncached_in]), [[desktopId, 'cli', 42]]);
  assert.deepEqual(files.map((r) => [r.db_path, r.source]), [[moved, 'cli']]);
});

test('cross-source turn collisions abort publication both within staging and against cached owners', (t) => {
  const { db, desktop, sourcePath } = fixture(t);
  sourceDb(desktop);
  const other = sourcePath('cli', desktopId);
  sourceDb(other, 33);
  const empty = state(db);
  assert.throws(() => rebuildIndex(db), /collision/i);
  assert.deepEqual(state(db), empty);
  rebuildIndex(db, { sources: ['desktop'] });
  const before = state(db);
  assert.throws(() => rebuildIndex(db, { sources: ['cli'] }), /collision/i);
  assert.deepEqual(state(db), before);
  runIncrementalIndex(db, { sources: ['cli'], force: true });
  assert.deepEqual(state(db), before);
  rmSync(other);
  sourceDb(other, 33, 1);
  rebuildIndex(db, { sources: ['cli'] });
  assert.equal(state(db).turns.length, 2);
});

test('empty and truncated rebuild owners are reclaimed only after the lock goes stale', (t) => {
  const { db, desktop, home } = fixture(t);
  sourceDb(desktop);
  const opts = { sources: ['desktop'], dataDir: home };
  const lock = join(home, '.index.lock');
  const owner = join(lock, 'owner.json');
  const old = new Date(Date.now() - 180000);
  for (const contents of ['', '{"pid":']) {
    mkdirSync(lock);
    writeFileSync(owner, contents);
    assert.throws(() => rebuildIndex(db, opts), /in progress/);
    utimesSync(owner, old, old);
    utimesSync(lock, old, old);
    assert.equal(rebuildIndex(db, opts).changedDbs, 1);
    assert.equal(existsSync(lock), false);
  }
});

test('stale cleanup removes only the renamed directory if another rebuild wins acquisition', (t) => {
  const { db, home } = fixture(t);
  const lock = join(home, '.index.lock');
  const owner = join(lock, 'owner.json');
  const winner = JSON.stringify({ pid: process.pid, token: 'winner' });
  mkdirSync(lock);
  writeFileSync(owner, '{');
  const old = new Date(Date.now() - 180000);
  utimesSync(lock, old, old);

  const rename = fs.renameSync;
  let moved;
  try {
    fs.renameSync = (src, dst) => {
      rename(src, dst);
      if (src !== lock) return;
      moved = dst;
      mkdirSync(lock);
      writeFileSync(owner, winner);
    };
    syncBuiltinESMExports();
    assert.throws(() => rebuildIndex(db, { dataDir: home }), /in progress/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(dirname(moved), home);
  assert.equal(existsSync(moved), false);
  assert.equal(readFileSync(owner, 'utf8'), winner);
});

test('rebuild release preserves a replacement owner even with the same pid', (t) => {
  const { db, home } = fixture(t);
  const owner = join(home, '.index.lock', 'owner.json');
  const exec = db.exec.bind(db);
  t.mock.method(db, 'exec', (sql) => {
    const metadata = JSON.parse(readFileSync(owner, 'utf8'));
    assert.ok(metadata.token);
    writeFileSync(owner, JSON.stringify({ ...metadata, token: 'replacement' }));
    return exec(sql);
  }, { times: 1 });
  rebuildIndex(db, { dataDir: home });
  assert.equal(JSON.parse(readFileSync(owner, 'utf8')).token, 'replacement');
});

test('an active rebuild lock cannot be reclaimed just because the rebuild is slow', (t) => {
  const { db, desktop, home } = fixture(t);
  sourceDb(desktop);
  runIncrementalIndex(db, { sources: ['desktop'] });
  const before = state(db);
  const lock = join(home, '.index.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
  const old = new Date(Date.now() - 180000);
  utimesSync(lock, old, old);
  assert.throws(() => rebuildIndex(db, { dataDir: home }), /in progress/);
  assert.deepEqual(state(db), before);
});

test('rebuild detects intervening commits, lock contention and publication errors, then retries cleanly', (t) => {
  const { db, dbPath, desktop, home } = fixture(t);
  const opts = { sources: ['desktop'], dataDir: home };
  sourceDb(desktop);
  rebuildIndex(db, opts);
  sourceDb(desktop, 91);
  const other = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 1');
    const before = state(db);
    other.exec('BEGIN IMMEDIATE');
    assert.throws(() => rebuildIndex(db, opts), /locked|busy/i);
    other.exec('ROLLBACK');
    assert.deepEqual(state(db), before);

    const exec = db.exec.bind(db);
    let intervened = false;
    db.exec = (sql) => {
      if (!intervened && /BEGIN IMMEDIATE/i.test(sql)) {
        intervened = true;
        other.exec('UPDATE turns SET uncached_in = 77');
      }
      return exec(sql);
    };
    assert.throws(() => rebuildIndex(db, opts), /concurrent|changed|revision/i);
    db.exec = exec;
    assert.ok(intervened);
    before.turns[0].uncached_in = 77;
    assert.deepEqual(state(db), before);

    db.exec("CREATE TEMP TRIGGER fail_publish BEFORE INSERT ON main.turns BEGIN SELECT RAISE(ABORT, 'publish failed'); END");
    assert.throws(() => rebuildIndex(db, opts), /publish failed/);
    assert.deepEqual(state(db), before);
    db.exec('DROP TRIGGER fail_publish');
    withReadSnapshot(other, () => {
      assert.equal(state(other).turns[0].uncached_in, 77);
      rebuildIndex(db, opts);
      assert.equal(state(other).turns[0].uncached_in, 77);
    });
    assert.equal(state(other).turns[0].uncached_in, 91);
  } finally {
    other.close();
  }
});

const pricing = {
  defaults: { models: { priced: { rates: [
    { effective_from: '2024-01-01', input_per_1m: 2, cache_read_per_1m: 0.25, output_per_1m: 8,
      long_context_threshold: 200000, input_above_per_1m: 4, output_above_per_1m: 12 },
    { effective_from: '2025-03-01', input_per_1m: 3, cache_read_per_1m: 0.5, output_per_1m: 10,
      long_context_threshold: 100000.5, input_above_per_1m: 6, output_above_per_1m: 15 },
  ] } } },
};

test('status reports live counts, per-source scan metadata, and optional pricing coverage', (t) => {
  const { db, home, desktop } = fixture(t);
  const empty = getIndexStatus(db);
  assert.equal(empty.lastScanAt, null);
  assert.equal(empty.lastIndexedChangeAt, null);
  assert.equal(empty.unpricedRatio, null);
  assert.equal(getIndexStatus(db, pricing).unpricedRatio, 0);
  assert.deepEqual(empty.bySource.cli, {
    indexed: 0, discovered: null, changed: null, missing: null, unreadable: null,
  });
  sourceDb(desktop);
  const opts = { sources: ['desktop'], force: true };
  runIncrementalIndex(db, opts);
  db.exec(`INSERT INTO turns (conversation_id, step_idx, source, canonical_model_id, completed_at_ms, uncached_in)
    VALUES ('other', 1, 'cli', 'priced', NULL, 1), ('other', 2, 'cli', 'priced', -1, 5),
           ('other', 3, 'cli', 'missing', 100, 7)`);
  const status = getIndexStatus(db, pricing);
  assert.equal(status.desktopDbs, 1);
  assert.equal(status.cliDbs, 0);
  assert.equal(status.indexedTurns, 4);
  assert.equal(status.nullCompletedTurns, 3);
  assert.equal(status.unpricedRatio, 0.5);
  assert.equal(getIndexStatus(db).unpricedRatio, null);
  assert.ok(status.lastIndexedAt > 0 && status.lastIndexedChangeAt >= status.lastIndexedAt);
  assert.ok(status.lastScanAt >= status.lastIndexedChangeAt);
  assert.deepEqual(status.bySource.desktop, {
    discovered: 1, indexed: 1, changed: 1, missing: 0, unreadable: 0,
  });
  runIncrementalIndex(db, opts);
  const next = getIndexStatus(db);
  assert.equal(next.bySource.desktop.changed, 0);
  assert.equal(next.lastIndexedChangeAt, status.lastIndexedChangeAt);
  const reader = openTelemetryCacheDb(home, { readOnly: true }).db;
  try {
    const snapshot = getIndexStatus(reader, pricing);
    assert.equal(snapshot.bySource.desktop.indexed, 1);
    assert.equal(snapshot.lastScanAt, null);
    assert.equal(snapshot.unpricedRatio, 0.5);
  } finally {
    reader.close();
  }
});

test('80-turn session keeps exact totals and predecessor-aware diagnostics across the chart boundary', (t) => {
  const { db, desktop } = fixture(t);
  sourceDb(desktop);
  runIncrementalIndex(db, { sources: ['desktop'] });
  const insert = db.prepare(`
    INSERT OR REPLACE INTO turns (conversation_id, step_idx, source, created_at_ms, completed_at_ms,
      canonical_model_id, uncached_in, cache_read, total_out, thinking_out, visible_out, ttft_ms, gen_ms)
    VALUES (?, ?, 'desktop', ?, ?, 'priced', ?, ?, 120, 20, 100, ?, 750)
  `);
  const start = Date.UTC(2025, 2, 1) - 30000;
  for (let i = 0; i < 80; i++) {
    const read = i % 2 === 0 ? 6000 : 26000;
    const ts = start + 1000 * i;
    insert.run(desktopId, i, ts, ts + 950, 30000 - read, read, i);
  }
  const opts = { conversationId: desktopId };
  const { ioFlow, cacheDiagnostics: chart, liveContext } = getSessionSnapshot(db, pricing, opts);
  assert.equal(chart.totalTurns, 80);
  assert.equal(chart.chartTruncated, true);
  assert.equal(chart.turns.length, 49);
  assert.equal(chart.turns[0].stepIdx, 31);
  assert.equal(chart.turns[0].firstTurn, false);
  assert.equal(chart.turns[1].drop, true);
  assert.equal(chart.turns[1].idleGapMs, 50);
  assert.equal(chart.turns.at(-1).stepIdx, 79);
  assert.equal(liveContext.turnCount, 80);
  assert.equal(liveContext.truncations, 39);
  assert.equal(liveContext.sessionDurationMs, 79950);
  assert.equal(ioFlow.totalTokens, 80 * 30120);
  assert.equal(ioFlow.thinkingOut, 80 * 20);
  assert.equal(ioFlow.visibleOut, 80 * 100);
  assert.equal(ioFlow.avgTtftMs, 40);
  assert.equal(chart.session.totalCacheRead, 40 * 32000);
  const costs = db.prepare('SELECT * FROM turns ORDER BY step_idx').all().map((r) => calculateTurnCost(r, pricing));
  assert.equal(ioFlow.costUsd, costs.reduce((n, c) => n + c.costUsd, 0));
  assert.equal(chart.session.cacheSavedUsd, costs.reduce((n, c) => n + c.cacheSavedUsd, 0));
  assert.deepEqual(chart.turns.map((r) => r.costUsd), costs.slice(-49).map((c) => c.costUsd));
  db.exec('DELETE FROM turns WHERE step_idx >= 48');
  const small = getSessionSnapshot(db, pricing, { ...opts, modules: new Set(['cache-diagnostics']) });
  assert.equal(small.cacheDiagnostics.turns.length, 48);
  assert.equal(small.cacheDiagnostics.chartTruncated, false);
  assert.equal(small.cacheDiagnostics.turns[0].firstTurn, true);
  assert.equal(small.ioFlow, null);
  assert.equal(small.liveContext, null);
});

test('wide IO matches detailed analytics with workspace, account, source and timestamp filters', (t) => {
  const { db, desktop, cli } = fixture(t);
  sourceDb(desktop);
  sourceDb(cli);
  rebuildIndex(db);
  const account = createAccount(db, { name: 'Work' });
  setConversationAccountOverride(db, { conversationId: desktopId, accountId: account.id });
  const boundary = Date.UTC(2025, 2, 1);
  db.exec(`
    UPDATE indexed_files SET workspace = source;
    UPDATE turns SET completed_at_ms = ${boundary}, canonical_model_id = 'priced', uncached_in = 100001;
    INSERT INTO turns (conversation_id, source, step_idx, created_at_ms, completed_at_ms,
      canonical_model_id, uncached_in, cache_read, visible_out, thinking_out, total_out, ttft_ms, gen_ms)
    VALUES ('${desktopId}', 'desktop', 1, ${boundary - 1}, NULL, 'priced', 199900, 100, 15, 5, 24, 0, 0),
           ('${desktopId}', 'desktop', 2, ${boundary + 1}, ${boundary + 2}, 'unknown', 2, 0, 7, 0, 7, 1, -1),
           ('${desktopId}', 'desktop', 3, ${boundary + 1}, 0, 'priced', 1, 2, 3, 4, 7, 1, 2);
  `);
  for (const filters of [
    { accountId: account.id, workspace: 'desktop', sources: ['desktop'] },
    { accountId: 'default' },
    { workspace: 'cli', sources: ['desktop'] },
    { sources: ['cli', 'desktop', 'cli'] },
  ]) {
    const opts = { range: 'all', ...filters };
    const wide = getAnalytics(db, pricing, { ...opts, modules: new Set(['io-flow']) });
    const detail = getAnalytics(db, pricing, { ...opts, modules: new Set(['io-flow', 'model-cost']) });
    assert.deepEqual(wide.ioFlow, detail.ioFlow);
  }
});

test('GET /api/requests matches request-speed analytics for exact raw workspaces', async (t) => {
  const { db, home, desktop, cli } = fixture(t);
  sourceDb(desktop);
  sourceDb(desktop, 25, 1);
  sourceDb(cli);
  rebuildIndex(db);
  const raw = 'file:///work/Team%20A+B & C ';
  const other = raw.trim();
  db.prepare("UPDATE indexed_files SET workspace = CASE source WHEN 'desktop' THEN ? ELSE ? END").run(raw, other);
  db.exec('UPDATE turns SET completed_at_ms = 1700000000000 + step_idx, canonical_model_id = source');

  const srv = await startStandaloneServer({ port: 0, dataDir: home, readOnly: true });
  try {
    const get = async (path) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/${path}`);
      assert.equal(res.status, 200);
      return res.json();
    };
    for (const [workspace, expected, deviceScope = 'all_devices'] of [
      ['', [desktopId, desktopId, cliId]],
      [raw, [desktopId, desktopId]],
      [other, [cliId]],
      ['missing', []],
      [raw, [], 'peer:other'],
      ['', [], 'peer:other'],
      [raw, [], 'peers_only'],
      ['', [], 'peers_only'],
      ['', [desktopId, desktopId, cliId]],
    ]) {
      const query = new URLSearchParams({ range: 'all', sources: 'desktop,cli', deviceScope });
      if (workspace) query.set('workspace', workspace);
      const analytics = await get(`analytics?modules=request-speed&${query}`);
      const requests = await get(`requests?${query}`);
      assert.equal(analytics.deviceScope, deviceScope);
      assert.equal(analytics.requestSpeed.totals.requests, expected.length);
      assert.equal(requests.total, analytics.requestSpeed.totals.requests);
      assert.deepEqual(requests.items.map((r) => r.conversationId).sort(), expected);
      assert.equal(requests.availableModels.reduce((n, m) => n + m.count, 0), expected.length);
    }
  } finally {
    await srv.close();
  }
});

test('100k multi-month turns match raw pricing, long-context bands and token totals', (t) => {
  const { db } = fixture(t);
  const start = Date.UTC(2025, 0, 1);
  const end = start + 100000 * 120000;
  db.exec(`
    WITH RECURSIVE seq(i) AS (VALUES (0) UNION ALL SELECT i+1 FROM seq WHERE i<99999)
    INSERT INTO turns (conversation_id, step_idx, source, created_at_ms, completed_at_ms,
      canonical_model_id, uncached_in, cache_read, cache_create, total_out, thinking_out, visible_out,
      ttft_ms, gen_ms)
    SELECT printf('%08x', i / 100), i % 100, IIF(i % 2, 'cli', 'desktop'),
      ${start} + i * 120000, IIF(i % 31, ${start} + i * 120000, NULL),
      IIF(i % 13, 'priced', 'unpriced'),
      IIF(i % 7 < 4, 200000, 100000) + (i % 3) - 1 - 1010, 1000, 10,
      30 + i % 20, 11, 20, IIF(i % 5, i % 100, NULL), IIF(i % 3, 400, -1)
    FROM seq
  `);
  const range = {
    allowedSources: ['desktop', 'cli'], startExcl: start - 1, endIncl: end, includeNullCompleted: true,
  };
  const t0 = performance.now();
  const raw = queryRawTurnsInRange(db, { ...range, selectColsAliased: 't.*' });
  assert.equal(raw.length, 100000);
  let usd = 0;
  let unpriced = 0;
  let long = 0;
  let tokens = 0;
  let ttft = 0;
  let ttftCount = 0;
  const expected = new Map();
  for (const r of raw) {
    const cost = calculateTurnCost(r, pricing);
    usd += cost.costUsd;
    unpriced += Number(cost.unpriced);
    long += Number(cost.longContext);
    tokens += r.uncached_in + r.cache_read + r.cache_create + r.total_out;
    if (r.ttft_ms != null) {
      ttft += r.ttft_ms;
      ttftCount++;
    }
    const day = Math.floor((r.completed_at_ms ?? r.created_at_ms) / 86400000);
    const prompt = r.uncached_in + r.cache_read + r.cache_create;
    const band = cost.unpriced ? 0 : prompt > 200000 ? 2 : prompt > 100000.5 ? 1 : 0;
    const key = [day, r.canonical_model_id, band].join('/');
    const bucket = expected.get(key) || { count: 0, microUsd: 0 };
    bucket.count++;
    // All fixture prices are integral microdollars for these tokens, including discounted cache reads.
    bucket.microUsd += Math.round(cost.costUsd * 1e6);
    expected.set(key, bucket);
  }
  const t1 = performance.now();
  const agg = queryAggregatedSpend(db, pricing, { ...range, includeRawTokens: true });
  const t2 = performance.now();
  let bucketTokens = 0;
  let bucketUnpriced = 0;
  for (const b of agg.buckets) {
    const key = [b.day_bucket, b.cid, b.lc_band].join('/');
    const bucket = expected.get(key);
    assert.ok(bucket, key);
    bucket.count -= b.cnt;
    bucket.microUsd -= Math.round(b.costUsd * 1e6);
    bucketTokens += b.raw_ui + b.raw_cr + b.raw_cc + b.raw_tot_out;
    if (b.unpriced) bucketUnpriced += b.cnt;
  }
  for (const [key, bucket] of expected) assert.deepEqual(bucket, { count: 0, microUsd: 0 }, key);
  assert.equal(agg.turnsCount, raw.length);
  assert.equal(bucketTokens, tokens);
  assert.equal(bucketUnpriced, unpriced);
  assert.equal(getIndexStatus(db, pricing).unpricedRatio, unpriced / raw.length);
  const t3 = performance.now();
  const { ioFlow } = getAnalytics(db, pricing, {
    range: 'custom', from: start, to: end, modules: new Set(['io-flow']),
  });
  const t4 = performance.now();
  assert.equal(ioFlow.turns, raw.length);
  assert.equal(ioFlow.longContextTurns, long);
  assert.equal(ioFlow.unpricedTurns, unpriced);
  assert.equal(ioFlow.totalTokens, tokens);
  assert.equal(ioFlow.avgTtftMs, Math.round(ttft / ttftCount));
  assert.equal(ioFlow.avgGenMs, 400);
  assert.equal(ioFlow.costUsd, usd);
  t.diagnostic(`100k turns: raw + pricing ${Math.round(t1 - t0)}ms, ${agg.buckets.length} SQL buckets ${Math.round(t2 - t1)}ms, IO ${Math.round(t4 - t3)}ms, bucket USD delta ${agg.spendUsd - usd}`);
});
