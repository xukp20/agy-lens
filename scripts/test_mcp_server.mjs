import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  INDEX_READY_BIT_CLI, INDEX_READY_MAGIC_V2, openTelemetryCacheDb,
} from '../sidecars/lens_panel/lib/indexer.mjs';
import { handleMcpRequest } from '../sidecars/lens_panel/lib/mcp_server.mjs';

const CLI = join(import.meta.dirname, '../bin/agy-lens.mjs');
const names = ['get_usage_summary', 'get_quota_status', 'get_cache_observatory', 'get_doctor_report'];
const request = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const call = (name, args = {}, id = 1) => request('tools/call', { name, arguments: args }, id);
const line = (v) => (typeof v === 'string' ? v : JSON.stringify(v)) + '\n';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function cli(dir, frames) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, 'mcp'], {
    input: frames.map(line).join(''), encoding: 'utf8', timeout: 15000, maxBuffer: 2 ** 21,
    env: { ...process.env, HOME: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: dir },
  });
  for (const stream of [stdout, stderr]) {
    assert.doesNotMatch(stream, /secret-|example\.org|sync_credentials|\/Users|externalEmail|conversationId|topSessions|topWastedSessions|topAnomalies|scatterPoints|issueMarkdown/i);
    assert.ok(!stream.includes(dir));
  }
  assert.equal(status, 0, stderr);
  assert.ok(stdout.endsWith('\n'));
  return stdout.slice(0, -1).split('\n').map((s) => {
    assert.ok(Buffer.byteLength(s) + 1 <= 65536);
    const frame = JSON.parse(s);
    assert.equal(frame.jsonrpc, '2.0');
    return frame;
  });
}

function payload(frame) {
  assert.equal(frame.result?.isError, false, JSON.stringify(frame));
  assert.equal(frame.result.content.length, 1);
  assert.equal(frame.result.content[0].type, 'text');
  return JSON.parse(frame.result.content[0].text);
}

test('stdio negotiates versions, ignores notifications, and recovers after protocol errors', (t) => {
  const dir = temp(t);
  const versions = ['2024-11-05', '2025-03-26', '2099-01-01'];
  const responses = cli(dir, [
    ...versions.map((protocolVersion, i) => request('initialize', {
      protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' },
    }, i)),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'unknown' },
    request('ping', {}, 'abc'), request('tools/list'), request('unknown'), '{secret-malformed',
    { method: 'ping', id: 2 }, request('tools/call', {}), request('initialize', []), request('ping'),
  ]);
  assert.equal(responses.length, 11);
  for (let i = 0; i < 3; i++) {
    assert.equal(responses[i].id, i);
    assert.equal(responses[i].result.protocolVersion, versions[Math.min(i, 1)]);
    assert.deepEqual(responses[i].result.capabilities, { tools: {} });
    assert.equal(responses[i].result.serverInfo.name, 'agy-lens');
  }
  assert.deepEqual(responses[3], { jsonrpc: '2.0', id: 'abc', result: {} });
  assert.deepEqual(responses[4].result.tools.map((tool) => tool.name), names);
  for (const { inputSchema } of responses[4].result.tools) {
    assert.equal(inputSchema.type, 'object');
    assert.equal(inputSchema.additionalProperties, false);
  }
  assert.deepEqual(responses.slice(5, 10).map((r) => r.error.code), [-32601, -32700, -32600, -32602, -32602]);
  assert.equal(responses[6].id, null);
  assert.deepEqual(responses.at(-1).result, {});
  assert.deepEqual(readdirSync(dir), []);
});

test('stdio accepts exactly 256 KiB, drains an oversized UTF-8 frame once and resumes', (t) => {
  const ping = JSON.stringify(request('ping', {}, 1));
  const atLimit = ping.padEnd(256 * 1024);
  const oversized = JSON.stringify(request('ping', { padding: 'é'.repeat(150000) }, 2));
  const responses = cli(temp(t), [atLimit, oversized, request('ping', {}, 3)]);
  assert.equal(responses.length, 3);
  assert.deepEqual(responses[0], { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(responses[1].id, null);
  assert.equal(responses[1].error.code, -32600);
  assert.match(responses[1].error.message, /frame too large/i);
  assert.deepEqual(responses[2], { jsonrpc: '2.0', id: 3, result: {} });
});

test('direct handler rejects unsafe and out-of-range arguments before cache access', () => {
  assert.equal(handleMcpRequest(call('read_file')).error.code, -32602);
  for (const [name, args] of [
    ...[{ redact: false }, { includeLabels: true }, { workspace: '/Users/secret-path' }, { range: '1y' },
      { from: '2026-02-30' }, { from: 20, to: 1 }, { to: -1 }, { range: 'custom' }, { groupBy: [] },
      { groupBy: ['title'] }, { groupBy: ['model', 'model'] }, { groupBy: 'model,note' }, { format: 'csv' },
      { deviceScope: 'peer:../../tmp' }, { limit: 0 }, { limit: 65 }, { limit: 2.3 }, null,
    ].map((a) => [names[0], a]),
    [names[1], { compact: false }], [names[1], { limit: 25 }], [names[2], { range: 'custom' }],
    [names[2], { limit: 17 }], [names[3], { deep: 1 }], [names[3], { dataDir: 'secret-dir' }],
  ]) {
    const { result } = handleMcpRequest(call(name, args), '/missing');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /arguments/);
    assert.doesNotMatch(result.content[0].text, /secret/);
  }
});

function snapshot(dir) {
  return Object.fromEntries(readdirSync(dir).sort().map((file) => [file, readFileSync(join(dir, file))]));
}

test('missing, empty and metadata-only caches stay untouched and fail every tool', (t) => {
  const dir = temp(t);
  function check(path) {
    const before = snapshot(dir);
    for (const { result } of cli(path, names.map((name) => call(name)))) {
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Open AGY Lens.*indexing/);
    }
    assert.deepEqual(snapshot(dir), before);
  }
  check(join(dir, 'absent'));
  check(dir);
  const { db } = openTelemetryCacheDb(dir);
  check(dir);
  db.exec(`INSERT INTO quota_anchors (pool, window_type, remaining_pct, precision_step, captured_at, created_at)
    VALUES ('gemini','7d',90,1,1,1);
    PRAGMA user_version = ${INDEX_READY_MAGIC_V2 | INDEX_READY_BIT_CLI};`);
  db.close();
  check(dir);
});

function seed(dir) {
  const { db } = openTelemetryCacheDb(dir);
  const now = Date.now() - 1000;
  const hour = 3600000;
  const reset = now + 2 * hour;
  const save = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
  save('settings.json', { sources: { desktop: false }, quota5hRatioByPool: { gemini: 0.37 }, obsGapBreakpointsSec: [30, 300] });
  save('quota_estimation_settings.json', { mode: 'legacy' });
  save('sync_credentials.json', { password: 'secret-credential' });
  save('pricing_overrides.json', { models: { priced: {
    input_per_1m: 10, output_per_1m: 20, cache_read_per_1m: 2, pool: 'gemini', notes: 'secret-pricing',
  } } });
  db.exec(`
    PRAGMA user_version = ${INDEX_READY_MAGIC_V2 | INDEX_READY_BIT_CLI};
    INSERT INTO accounts (id,name,external_email,note,tier,created_at)
      VALUES ('secret-id','secret-name','user@example.org','secret-note','pro',1);
    INSERT INTO sync_peers (machine_id,display_name,last_generated_at,last_contact_at)
      VALUES ('secret-peer','secret-laptop',${now},${now});
    INSERT INTO conversation_account_overrides VALUES ('secret-conv','secret-id',${now});
    INSERT INTO indexed_files (db_path,conversation_id,source,db_mtime_ms,db_size,wal_mtime_ms,wal_size,title,workspace,indexed_at)
      VALUES ('/Users/secret-db','secret-conv','cli',0,0,0,0,'secret-title','/Users/secret-workspace',${now});
    INSERT INTO turns (conversation_id,step_idx,source,created_at_ms,completed_at_ms,canonical_model_id,
      display_name,raw_model_id,provider_request_id,pool,uncached_in,cache_read)
      VALUES ('secret-conv',1,'cli',${now - 60000},${now - 59000},'priced','secret-display','secret-prompt','secret-req','gemini',10000,90000),
             ('secret-conv',2,'cli',${now - 40000},${now - 39000},'priced','secret-display','secret-prompt','secret-req','gemini',200000,0);
  `);
  const anchor = db.prepare(`INSERT INTO quota_anchors
    (pool,window_type,account_id,captured_at,remaining_pct,precision_step,reset_at,reset_source,note,created_at)
    VALUES ('gemini',?,'secret-id',?,?,0.1,?,'explicit','secret-anchor',?)`);
  for (let i = 0; i < 3; i++) anchor.run('5h', now - i * hour / 4, 30 + 10 * i, reset, now);
  anchor.run('7d', now, 70, now + 24 * hour, now);
  return { db, now, reset };
}

test('healthy single-account quota reports 50% in both windows without a headroom warning', (t) => {
  const dir = temp(t);
  const { db } = seed(dir);
  db.exec(`
    DELETE FROM conversation_account_overrides;
    UPDATE quota_anchors SET account_id = 'default', remaining_pct = 50;
    DELETE FROM accounts WHERE id = 'secret-id';
  `);
  db.close();
  const status = payload(handleMcpRequest(call('get_quota_status'), dir));
  assert.equal(status.byAccount.length, 1);
  const windows = status.byAccount[0].summaries.filter((s) => s.pool === 'gemini');
  assert.deepEqual(windows.map((s) => s.remainingPct), [50, 50]);
  for (const pool of ['gemini', '3p']) {
    assert.deepEqual(status.recommendation.byPool[pool], { accountAlias: null, reason: 'single_account' });
  }
});

test('an unindexed enabled source blocks partial results without scanning its databases', (t) => {
  const dir = temp(t);
  seed(dir).db.close();
  const source = join(dir, '.gemini', 'antigravity', 'conversations');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'abcdef01.db'), 'secret-conversation');
  const before = snapshot(source);
  assert.equal(payload(cli(dir, [call(names[0])])[0]).totals.turns, 2);
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ sources: { desktop: true, cli: true } }));
  for (const { result } of cli(dir, names.map((name) => call(name)))) assert.equal(result.isError, true);
  assert.deepEqual(snapshot(source), before);
});

test('no tool probes credentials, including during hierarchical estimation', (t) => {
  const dir = temp(t);
  seed(dir).db.close();
  writeFileSync(join(dir, 'quota_estimation_settings.json'), '{"mode":"hierarchical"}');
  let touches = 0;
  for (const method of ['openSync', 'readFileSync', 'statSync', 'lstatSync', 'existsSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      if (/sync_credentials|oauth|keychain/i.test(String(args[0]))) touches++;
      return original(...args);
    });
  }
  syncBuiltinESMExports();
  try {
    const results = names.map((name) => payload(handleMcpRequest(call(name), dir)));
    assert.equal(results[1].estimationMode, 'hierarchical');
    assert.equal(touches, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const live of [true, false]) {
  test(`real tools read ${live ? 'live WAL' : 'closed cache'} with configured estimates, redaction and no writes`, (t) => {
    const dir = temp(t);
    const { db, now, reset } = seed(dir);
    if (live) t.after(() => db.close());
    else db.close();
    const before = snapshot(dir);
    assert.equal(Boolean(before['telemetry_cache.db-wal']?.length), live);
    const [usage, quota, cache, doctor, md, peer] = cli(dir, [
      call(names[0], { groupBy: ['model', 'workspaceAlias', 'accountAlias', 'pricingSource'], deviceScope: 'all_devices' }),
      call(names[1]), call(names[2], { range: 'all' }), call(names[3], { deep: true }),
      call(names[0], { format: 'markdown', groupBy: 'model, workspaceAlias' }),
      call(names[0], { deviceScope: 'peer:secret-peer' }),
    ]);
    assert.deepEqual(snapshot(dir), before);
    const report = payload(usage);
    assert.equal(report.totals.turns, 2);
    assert.ok(Math.abs(report.totals.estimatedUsd - 2.28) < 1e-8);
    assert.equal(report.rows[0].accountAlias, 'Account #1');
    assert.equal(report.rows[0].workspaceAlias, 'Project #1');
    assert.equal(report.rows[0].pricingSource, 'override');
    assert.match(md.result.content[0].text, /^# Usage report[\s\S]*USD 2\.28/);
    assert.equal(payload(peer).deviceScope, 'peer');
    const status = payload(quota);
    assert.equal(status.estimationMode, 'legacy');
    const pro = status.byAccount.find((a) => a.tier === 'pro');
    assert.equal(status.recommendation.byPool.gemini.accountAlias, pro.accountAlias);
    const windows = pro.summaries.filter((s) => s.pool === 'gemini');
    const five = windows.find((s) => s.windowType === '5h');
    assert.equal(five.cycleResetAt, reset);
    assert.equal(five.remainingPct, 30);
    assert.equal(five.ratioTo7d, 0.37);
    assert.equal(five.pacing.status, 'ahead');
    assert.equal(five.pacing.etaRange.length, 2);
    assert.equal(windows.find((s) => s.windowType === '7d').remainingPct, 70);
    const obs = payload(cache);
    assert.equal(obs.summary.followUpTurns, 1);
    assert.equal(obs.summary.wastedTokens, 100000);
    assert.equal(obs.summary.missPenaltyUsd, 0.8);
    assert.equal(obs.matrix[0].canonicalId, 'priced');
    assert.equal(obs.matrix[0].hitRate, 0);
    assert.equal(obs.matrix[0].buckets[0].key, '<=30s');
    assert.equal(obs.matrix[0].buckets[0].total, 1);
    const health = payload(doctor);
    assert.equal(health.storage.quickCheck, 'ok');
    assert.equal(health.storage.rows.turns, 2);
    assert.equal(health.sync.peerCount, 1);
    const custom = payload(handleMcpRequest(call(names[0], { range: 'custom', from: now - 50000, to: now }), dir));
    assert.equal(custom.totals.turns, 1);
    assert.equal(custom.totals.estimatedUsd, 2);
  });
}

test('large datasets preserve total usage and bound every serialized frame', (t) => {
  const dir = temp(t);
  const { db, now } = seed(dir);
  db.exec(`
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<300)
    INSERT INTO turns (conversation_id,step_idx,source,completed_at_ms,created_at_ms,canonical_model_id,pool,uncached_in)
      SELECT 'secret-conv-'||i,step,'cli',${now}+step,${now}+step,printf('model-%090d',i),'gemini',1000
      FROM ids CROSS JOIN (SELECT 1 AS step UNION ALL SELECT 2);
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<40)
    INSERT INTO accounts (id,name,created_at) SELECT 'secret-acc-'||i,'secret-alias-'||i,1 FROM ids;
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<100)
    INSERT INTO sync_peers (machine_id) SELECT 'secret-peer-'||i FROM ids;
  `);
  db.close();
  const groupBy = ['day', 'model', 'pool', 'workspaceAlias', 'accountAlias', 'source', 'pricingSource'];
  const [usage, quota, obs, doctor, small] = cli(dir, [
    call(names[0], { groupBy }), call(names[1]), call(names[2]), call(names[3]), call(names[0], { limit: 2 }),
  ]).map(payload);
  assert.equal(usage.rows.length, 64);
  assert.equal(usage.totals.turns, 602);
  assert.equal(small.rows.length, 2);
  assert.equal(small.rows[1].model, 'Other');
  assert.equal(small.totals.turns, usage.totals.turns);
  assert.equal(quota.byAccount.length, 24);
  assert.equal(quota.truncated, true);
  assert.equal(obs.matrix.length, 16);
  assert.equal(obs.truncated, true);
  assert.equal(doctor.sync.peerCount, 101);
  assert.equal(doctor.sync.peers, undefined);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`stdio closes cleanly on ${signal} while stdin remains open`, { timeout: 10000 }, async (t) => {
    const dir = temp(t);
    seed(dir).db.close();
    const before = snapshot(dir);
    const child = spawn(process.execPath, [CLI, 'mcp', '--data-dir', dir], { env: { ...process.env, HOME: dir } });
    t.after(() => child.kill());
    const closed = once(child, 'close');
    child.stdin.write(line(call(names[3])));
    const [out] = await once(child.stdout, 'data');
    assert.equal(payload(JSON.parse(out)).storage.rows.turns, 2);
    child.kill(signal);
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(snapshot(dir), before);
  });
}
