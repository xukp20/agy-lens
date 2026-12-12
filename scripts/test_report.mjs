import test from 'node:test';
import assert from 'node:assert/strict';
import { openTelemetryCacheDb, localDateKey } from '../sidecars/lens_panel/lib/indexer.mjs';
import {
  buildUsageReport,
  formatReportCsv,
  formatReportJson,
  formatReportMarkdown,
} from '../sidecars/lens_panel/lib/report.mjs';

const NOW = Date.UTC(2026, 10, 11, 12);
const HOUR = 3_600_000;
const RATE = {
  input_per_1m: 2, cache_read_per_1m: 0.5, cache_write_per_1m: 2, output_per_1m: 4,
  thinking_per_1m: 5, long_context_threshold: 200_000, input_above_per_1m: 3,
  notes: 'secret-rate-note', pool: 'gemini',
};
const PRICING = {
  defaults: { version: '2026-11-01', models: {} },
  overrides: { priced: RATE },
  remote: { models: {} },
};
const GROUPS = ['day', 'model', 'pool', 'accountAlias', 'workspaceAlias', 'source', 'pricingSource'];
const MEASURES = [
  'turns', 'incompleteTurns', 'uncachedIn', 'cacheRead', 'cacheCreate', 'totalOut',
  'thinkingOut', 'visibleOut', 'longContextTurns', 'unpricedTurns', 'unpricedTokens',
  'estimatedUsd', 'cacheSavedUsd',
];

function fixture(t) {
  const { db } = openTelemetryCacheDb('', { readOnly: true, forceEphemeralMemory: true });
  t.after(() => db.close());
  const insert = db.prepare(`
    INSERT INTO turns (conversation_id, step_idx, source, created_at_ms, completed_at_ms,
      canonical_model_id, raw_model_id, provider_request_id, display_name, pool,
      uncached_in, cache_read, cache_create, total_out, thinking_out, visible_out)
    VALUES (?, ?, ?, ?, ?, ?, 'secret-raw', 'secret-request', 'secret-display', 'gemini', ?, ?, ?, ?, ?, ?)
  `);
  let step = 0;
  function turn({
    id = 'secret-conv', source = 'cli', time = NOW, incomplete = false, model = 'priced',
    input = 100, read = 0, create = 0, out = 0, thinking = 0,
  } = {}) {
    insert.run(id, ++step, source, time, incomplete ? null : time, model, input, read, create, out, thinking, out - thinking);
  }
  function file(id, workspace, indexedAt = NOW - 10, source = 'cli') {
    db.prepare(`INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size,
      wal_mtime_ms, wal_size, title, workspace, indexed_at) VALUES (?, ?, ?, 0, 0, 0, 0, 'secret-title', ?, ?)`)
      .run('/secret-dir/' + id + indexedAt, id, source, workspace, indexedAt);
  }
  function account(conv, name) {
    const id = 'secret-user-' + conv;
    db.prepare(`INSERT INTO accounts (id, name, external_email, note, created_at)
      VALUES (?, ?, 'private@example.org', 'secret-account-note', ?)`).run(id, name, NOW);
    db.prepare('INSERT INTO conversation_account_overrides VALUES (?, ?, ?)').run(conv, id, NOW);
    return id;
  }
  function report(opts = {}, pricing = PRICING) {
    return buildUsageReport(db, pricing, { nowMs: NOW, ...opts });
  }
  return { db, turn, file, account, report };
}

function seedRemote(db) {
  db.prepare(`INSERT INTO sync_peers (machine_id, display_name, last_generated_at, last_contact_at)
    VALUES ('secret-machine', 'secret-laptop', ?, ?)`).run(NOW - 4 * HOUR, NOW);
  db.prepare(`INSERT INTO sync_account_aliases VALUES ('secret-machine', 'secret-remote', 'default', '', ?)`).run(NOW);
  db.prepare(`INSERT INTO remote_usage_rollups (machine_id, account_id, bucket_ms, bucket_size_ms,
    source, canonical_model_id, pool, long_ctx, turns_count, uncached_in, cache_read, cache_create,
    thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
    VALUES ('secret-machine', 'secret-remote', ?, ?, 'desktop', 'priced', 'gemini', 1,
      2, 500000, 200, 10, 50, 150, 200, ?, ?)`)
    .run(NOW - HOUR, HOUR, NOW - HOUR + 10, NOW - 1);
}

function assertSafe(report) {
  for (const format of [formatReportJson, formatReportCsv, formatReportMarkdown]) {
    const text = format(report);
    assert.doesNotMatch(text, /secret-|example\.org|\/Users|C:\\|\/private|\/home|@company/iu);
  }
}

function assertSums(rows, totals) {
  assert.deepEqual(Object.keys(totals), MEASURES);
  for (const key of MEASURES) {
    const values = rows.map((r) => r[key]).filter((n) => n !== null && n !== '' && n !== '—');
    const sum = values.length ? values.reduce((s, n) => s + Number(n), 0) : null;
    assert.equal(sum, totals[key], key);
  }
}

function assertReconciles(report) {
  const json = JSON.parse(formatReportJson(report));
  assert.deepEqual(json, report);
  assertSums(json.rows, json.totals);
  const [csvHeader, ...csvBody] = formatReportCsv(report).trimEnd().split('\r\n');
  const columns = csvHeader.split(',');
  const csv = csvBody.map((line) => {
    const cells = [...line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g)].map((m) => m[1]);
    assert.equal(cells.length, columns.length);
    return Object.fromEntries(columns.map((k, i) => [k, cells[i]]));
  });
  assert.equal(csv.length, report.rows.length);
  assert.equal(csv[0].deviceScope, report.deviceScope);
  assert.equal(csv[0].fromMs, String(report.fromMs));
  assert.equal(csv[0].toMs, String(report.toMs));
  assertSums(csv, report.totals);

  const [header, , ...body] = formatReportMarkdown(report).split('\n')
    .filter((line) => line.startsWith('| ')).map((line) => line.slice(2, -2).split(' | '));
  const total = body.pop();
  assert.equal(total[0], 'Total');
  assert.equal(body.length, report.rows.length);
  for (const key of MEASURES) assert.equal(total[header.indexOf(key)], String(report.totals[key] ?? '—'));
  assertSums(body.map((cells) => Object.fromEntries(header.map((k, i) => [k, cells[i]]))), report.totals);
}

test('all formats reconcile mixed pricing, token splits, incomplete turns and inclusive bounds', (t) => {
  const { turn, report } = fixture(t);
  turn({ time: NOW - 101 });
  turn({ time: NOW - 100, input: 200000, read: 1000, create: 10, out: 50, thinking: 30 });
  turn({ time: NOW - 10, model: 'missing', input: 10, read: 20, create: 30, out: 40, thinking: 15 });
  turn({ source: 'desktop', incomplete: true });
  turn({ time: NOW + 1 });
  const r = report({ groupBy: GROUPS, fromMs: NOW - 100, toMs: NOW });
  assert.equal(r.schemaVersion, 1);
  assert.equal(r.generatedAt, NOW);
  assert.equal(r.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(r.currency, 'USD');
  assert.equal(r.rows[0].day, localDateKey(NOW - 100));
  assert.equal(r.rows[0].pricingSource, 'override');
  assert.equal(r.rows[0].workspaceAlias, '(unknown)');
  assert.equal(r.rows.find((row) => row.pricingSource === 'unpriced').estimatedUsd, null);
  assert.deepEqual(r.coverage, { localTurns: 3, remoteTurns: 0, pricedTurns: 2, unpricedTurns: 1, unpricedTokens: 100 });
  assert.deepEqual(r.totals, {
    turns: 3, incompleteTurns: 1, uncachedIn: 200110, cacheRead: 1020, cacheCreate: 40,
    totalOut: 90, thinkingOut: 45, visibleOut: 45, longContextTurns: 1, unpricedTurns: 1,
    unpricedTokens: 100, estimatedUsd: r.totals.estimatedUsd, cacheSavedUsd: r.totals.cacheSavedUsd,
  });
  assert.ok(Math.abs(r.totals.estimatedUsd - 0.60095) < 1e-12);
  assert.ok(Math.abs(r.totals.cacheSavedUsd - 0.00251) < 1e-12);
  assertReconciles(r);
  assertSafe(r);
  const mixed = report({ fromMs: NOW - 100, groupBy: ['source'] });
  assert.equal(mixed.rows[0].unpricedTurns, 1);
  assert.ok(mixed.rows[0].estimatedUsd > 0);
  assertReconciles(mixed);
  const unpriced = report({ fromMs: NOW - 10, toMs: NOW - 10 });
  assert.equal(unpriced.totals.estimatedUsd, null);
  assert.match(formatReportMarkdown(unpriced), /Unpriced/);
  assertReconciles(unpriced);
});

test('empty sources fail closed locally and across peers, with no synthetic usage', (t) => {
  const { db, turn, report } = fixture(t);
  turn();
  seedRemote(db);
  for (const deviceScope of ['local_only', 'all_devices', 'peer:secret-machine']) {
    const r = report({ deviceScope, sources: [] });
    assert.deepEqual(r.sources, []);
    assert.deepEqual(r.rows, []);
    assert.equal(formatReportCsv(r).trimEnd().split('\r\n').length, 1);
    assert.ok(Object.values(r.totals).every((n) => n === 0));
    assert.equal(r.coverage.remoteTurns, 0);
    assertSafe(r);
  }
  assert.equal(report({ sources: ['secret-source'] }).totals.turns, 0);
  assert.throws(() => report({ groupBy: ['title'] }), /groupBy/);
  assert.throws(() => report({ groupBy: ['__proto__'] }), /groupBy/);
  assert.throws(() => report({ deviceScope: 'peer:' }), /deviceScope/);
  assert.throws(() => report({ fromMs: NOW + 1 }), /time range/);
  assert.throws(() => report({ maxRows: 0 }), /maxRows/);
});

test('one query-only snapshot, fixed range and pricing fingerprint independent of private metadata', (t) => {
  const { db, file, turn, report } = fixture(t);
  file('secret-conv', '/home/secret-dir');
  turn({ time: NOW - 5 * HOUR });
  turn({ time: NOW - 5 * HOUR - 1 });
  db.exec('PRAGMA query_only = ON');
  const calls = [];
  const exec = db.exec.bind(db);
  db.exec = (sql) => { calls.push(sql); return exec(sql); };
  const r = report({ range: '5h' });
  assert.deepEqual(calls, ['BEGIN DEFERRED', 'COMMIT']);
  assert.equal(r.indexAsOf, NOW - 10);
  assert.equal(r.fromMs, NOW - 5 * HOUR);
  assert.equal(r.toMs, NOW);
  assert.equal(r.totals.turns, 1);
  assert.equal(r.pricingVersion, PRICING.defaults.version);
  assert.match(r.pricingFingerprint, /^[0-9a-f]{64}$/);
  const other = structuredClone(PRICING);
  other.overrides.priced.notes = 'other private notes';
  assert.deepEqual(report({ range: '5h' }, other), r);
  other.overrides.priced.input_per_1m++;
  assert.notEqual(report({}, other).pricingFingerprint, r.pricingFingerprint);
  assertSafe(r);
});

test('pricing snapshot includes historical slices and ignores inherited model keys', (t) => {
  const { db, turn, report } = fixture(t);
  const pricing = structuredClone(PRICING);
  delete pricing.overrides.priced;
  pricing.defaults.models.priced = { pool: 'gemini', rates: [
    { ...RATE, effective_from: '2026-01-01' },
    { ...RATE, effective_from: '2026-11-11', input_per_1m: 4 },
  ] };
  turn({ time: NOW - 24 * HOUR });
  turn();
  turn({ model: 'constructor' });
  const original = structuredClone(pricing);
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    if (sql === 'BEGIN DEFERRED') pricing.defaults.models.priced.rates[0].input_per_1m = 10;
    return exec(sql);
  };
  const r = report({}, pricing);
  assert.deepEqual(r, report({}, original));
  assert.equal(r.totals.unpricedTurns, 1);
  assert.ok(Math.abs(r.totals.estimatedUsd - 0.0006) < 1e-12);
  assert.match(formatReportMarkdown(r), /USD 0\.0006 estimated/);
  assert.notEqual(r.pricingFingerprint, report({}, pricing).pricingFingerprint);
  assertReconciles(r);
});

test('aliases preserve identity across groups, hide private fields and distinguish identical basenames', (t) => {
  const { db, file, account, turn, report } = fixture(t);
  const first = account('one', '研发组 🐋');
  account('two', 'private@example.org');
  account('three', '/home/secret-user');
  file('one', '/Users/secret-dir/old', NOW - 100);
  file('one', '/Users/secret-dir/项目');
  file('two', 'C:\\private\\项目');
  file('three', '/private/user@company');
  turn({ id: 'one', time: NOW - 20 });
  turn({ id: 'one', model: 'other', time: NOW - 10 });
  turn({ id: 'two' });
  turn({ id: 'three', model: 'person@example.org' });
  db.prepare('INSERT INTO conversation_account_overrides VALUES (?, ?, ?)').run('four', 'unattributed', NOW);
  turn({ id: 'four', model: '/home/secret-model' });
  const opts = { groupBy: ['accountAlias', 'workspaceAlias', 'model'] };
  const r = report(opts);
  assert.deepEqual(r, report(opts));
  assert.deepEqual(r.rows.map((row) => row.accountAlias),
    ['Account #1', 'Account #1', 'Account #2', 'Account #3', 'Unattributed']);
  assert.deepEqual(r.rows.map((row) => row.workspaceAlias),
    ['Project #1', 'Project #1', 'Project #2', 'Project #3', '(unknown)']);
  assertSafe(r);
  for (const format of [formatReportCsv, formatReportJson, formatReportMarkdown]) {
    assert.doesNotMatch(format(r), /研发组|项目/);
  }
  assert.deepEqual(report({ ...opts, includeLabels: 'false' }), r);
  const labels = report({ ...opts, includeLabels: true });
  assertSafe(labels);
  assert.equal(labels.rows[0].accountAlias, '研发组 🐋');
  assert.equal(labels.rows[0].workspaceAlias, '项目');
  assert.equal(labels.rows[2].workspaceAlias, '项目 (2)');
  for (const format of [formatReportCsv, formatReportJson, formatReportMarkdown]) {
    assert.match(format(labels), /研发组 🐋/);
    assert.match(format(labels), /项目/);
  }
  assert.equal(report({ accountId: first }).totals.turns, 2);
  assert.equal(report({ workspace: '/Users/secret-dir/项目' }).totals.turns, 2);
  assert.equal(report({ workspace: '/Users/secret-dir/old' }).totals.turns, 0);
  assert.equal(report({ workspace: '/Users/secret-dir/项目', accountId: 'default' }).totals.turns, 0);
});

test('CSV quotes RFC 4180 fields and neutralizes formulas before leading whitespace, Markdown escapes markup', (t) => {
  const { turn, account, report } = fixture(t);
  const labels = ['=CMD|payload', '  +1+1', '@SUM', '\t-42', 'a,"b"', '雪|*[x]_<b>', '\t =1'];
  for (const [i, label] of labels.entries()) {
    account(String(i), label);
    turn({ id: String(i) });
  }
  const r = report({ includeLabels: true, groupBy: ['accountAlias'] });
  const csv = formatReportCsv(r);
  assert.ok(csv.endsWith('\r\n'));
  assert.equal(csv.split('\r\n').length, labels.length + 2);
  for (const value of [...labels.slice(0, 4), labels.at(-1)]) assert.ok(csv.includes(`,'${value},`), value);
  assert.ok(csv.includes(',"a,""b""",'));
  assert.ok(csv.includes('"desktop,cli"'));
  const md = formatReportMarkdown(r);
  assert.ok(md.includes('雪\\|\\*\\[x\\]\\_\\<b\\>'));
  assert.ok(md.includes('=CMD\\|payload'));
  assert.doesNotMatch(md, /<b>/);
  assert.deepEqual(r.rows.map((row) => row.accountAlias), labels);
});

test('concentration requires 100 priced local requests with positive cost and excludes unpriced requests', (t) => {
  const { turn, report } = fixture(t);
  turn({ model: 'missing', input: 10_000_000 });
  for (let i = 0; i < 99; i++) turn({ input: 0 });
  assert.equal('concentration' in report(), false);
  turn({ input: 0 });
  assert.equal('concentration' in report(), false);
  turn({ input: 100, time: NOW - 2 });
  turn({ input: 300, time: NOW - 1 });
  const small = report({ toMs: NOW - 1 });
  assert.equal('concentration' in small, false);
  const r = report();
  assert.equal(r.concentration.sampleSize, 102);
  assert.equal(r.concentration.top1PctCostShare, 1);
  assert.match(formatReportMarkdown(r), /Top 1% of 102 priced requests/);
});

test('peers_only excludes local turns and respects remote account and source filters', (t) => {
  const { db, turn, report } = fixture(t);
  turn({ source: 'desktop' });
  seedRemote(db);
  const opts = { deviceScope: 'peers_only', accountId: 'default' };
  const peers = report(opts);
  assert.equal(peers.deviceScope, 'peers_only');
  assert.equal(peers.coverage.localTurns, 0);
  assert.equal(peers.coverage.remoteTurns, 2);
  assert.equal(peers.totals.turns, 2);
  assert.equal(report({ ...opts, accountId: 'other' }).totals.turns, 0);
  assert.equal(report({ ...opts, sources: ['cli'] }).totals.turns, 0);
  assert.throws(() => report({ ...opts, workspace: 'project' }), /local_only/);
  assertSafe(peers);
});

test('99 versus 100 priced requests and remote suppression, stale peers, overlap and account aliasing', (t) => {
  const { db, turn, report } = fixture(t);
  for (let i = 0; i < 99; i++) turn({ input: 100 });
  turn({ model: 'missing' });
  assert.equal('concentration' in report(), false);
  turn({ input: 9900 });
  const local = report();
  assert.equal(local.concentration.sampleSize, 100);
  assert.ok(Math.abs(local.concentration.top1PctCostShare - 0.5) < 1e-12);
  seedRemote(db);
  const opts = { deviceScope: 'all_devices', accountId: 'default', groupBy: GROUPS, fromMs: NOW - HOUR / 2 };
  const combined = report(opts);
  assert.equal(combined.totals.turns, 103);
  assert.equal(combined.coverage.remoteTurns, 2);
  assert.equal('concentration' in combined, false);
  assert.match(combined.warnings.join(' '), /stale/i);
  assert.match(combined.warnings.join(' '), /partial-hour/i);
  assert.match(combined.warnings.join(' '), /concentration/i);
  assert.equal(new Set(combined.rows.map((row) => row.accountAlias)).size, 1);
  assertReconciles(combined);
  assertSafe(combined);
  assert.throws(() => report({ ...opts, workspace: '/home/secret-dir' }), /workspace/);
  const peer = report({ ...opts, deviceScope: 'peer:secret-machine', includeLabels: true });
  assertSafe(peer);
  assert.equal(peer.deviceScope, 'peer');
  assert.equal(peer.rows.length, 1);
  assert.equal(peer.rows[0].workspaceAlias, '(unknown)');
  assert.equal(peer.rows[0].pricingSource, 'override');
  assert.equal(peer.totals.turns, 2);
  assert.equal(peer.totals.longContextTurns, 2);
  assert.equal(peer.totals.estimatedUsd, 1.50097);
  assert.equal(peer.totals.cacheSavedUsd, 0.0005);
  assert.equal('concentration' in peer, false);
  assert.equal(report({ ...opts, sources: ['cli'] }).coverage.remoteTurns, 0);
  assert.equal(report({ ...opts, accountId: 'other' }).totals.turns, 0);
  assert.equal(report({ ...opts, deviceScope: 'peer:other' }).totals.turns, 0);
  db.exec("UPDATE remote_usage_rollups SET canonical_model_id = 'missing'");
  const unpriced = report({ ...opts, deviceScope: 'peer:secret-machine' });
  assert.equal(unpriced.totals.estimatedUsd, null);
  assert.equal(unpriced.totals.unpricedTurns, 2);
  assert.equal(unpriced.totals.unpricedTokens, 500410);
  assertReconciles(unpriced);
  db.exec('UPDATE sync_peers SET ignored = 1');
  assert.deepEqual(report({ ...opts }).totals, local.totals);
});

test('row cap folds overflow without dropping unpriced usage, totals-only exports retain every measure', (t) => {
  const { turn, report } = fixture(t);
  turn({ model: 'missing1' });
  turn({ model: 'missing2' });
  turn();
  const r = report({ maxRows: 2 });
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[1].model, 'Other');
  assert.equal(r.rows[1].estimatedUsd, null);
  assert.deepEqual(r.totals, report().totals);
  assertReconciles(r);
  const single = report({ maxRows: 1 });
  assert.equal(single.rows.length, 1);
  assertReconciles(single);
  const summary = report({ totalsOnly: true });
  assert.deepEqual(summary.rows, []);
  assert.deepEqual(summary.totals, r.totals);
  assert.deepEqual(report({ groupBy: [] }).rows, [summary.totals]);
  assert.equal(formatReportCsv(summary).trimEnd().split('\r\n').length, 2);
  assert.match(formatReportMarkdown(summary), /\*\*3 turns\*\*/);
});
