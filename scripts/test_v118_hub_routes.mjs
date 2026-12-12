import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';
import {
  INDEX_READY_BIT_CLI, INDEX_READY_BIT_DESKTOP, INDEX_READY_MAGIC_V2, openTelemetryCacheDb,
} from '../sidecars/lens_panel/lib/indexer.mjs';
import { DETECTOR_STATE_FILENAME } from '../sidecars/lens_panel/lib/switch_detector.mjs';

const cliPath = fileURLToPath(new URL('../bin/agy-lens.mjs', import.meta.url));
const credentialChecks = ['openSync', 'readFileSync', 'existsSync', 'statSync', 'lstatSync'];

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'agy-hub-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dataDir = join(home, 'data');
  fs.mkdirSync(dataDir);
  const { db, dbPath } = openTelemetryCacheDb(dataDir);
  const now = Date.now();
  db.exec(`
    PRAGMA user_version = ${INDEX_READY_MAGIC_V2 | INDEX_READY_BIT_CLI | INDEX_READY_BIT_DESKTOP};
    UPDATE accounts SET name = 'PrivateTeam' WHERE id = 'default';
    INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size,
      wal_mtime_ms, wal_size, workspace, indexed_at)
      VALUES ('/hidden/cache', 'conv', 'cli', 0, 0, 0, 0, '/hidden/Saturn', ${now});
    INSERT INTO quota_global_resets (reset_at, created_at)
      VALUES (1, 1), (2, 2), (3, 3);
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<205)
      INSERT INTO account_switches (source, account_id, effective_from_ms, created_at)
      SELECT 'cli', 'default', n, n FROM seq;
  `);
  const anchor = db.prepare(`INSERT INTO quota_anchors (pool, window_type, account_id, captured_at,
    remaining_pct, precision_step, reset_at, reset_source, origin_machine_id, created_at)
    VALUES ('gemini', '5h', 'default', ?, ?, 0.1, ?, 'explicit', ?, ?)`);
  const turn = db.prepare(`INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms,
    canonical_model_id, pool, uncached_in) VALUES ('conv', ?, 'cli', ?, 'gemini-4-neon', 'gemini', 100000)`);
  for (let i = 0; i < 10; i++) {
    const at = now - (10 - i) * 120000;
    anchor.run(at, 99 - i, now + 3600000, '', at);
    turn.run(i, at + 1000);
  }
  anchor.run(now, 89, now + 3600000, 'remote', now);
  db.close();
  fs.writeFileSync(join(dataDir, 'sync_credentials.json'), 'credential-trap');
  return { home, dataDir, dbPath, now };
}

async function serve(t) {
  const f = fixture(t);
  const server = await startStandaloneServer({ port: 0, readOnly: true, dataDir: f.dataDir });
  t.after(() => server.close());
  assert.equal(server.runtime.cacheSource, 'disk');
  const get = (path) => fetch(new URL(path, server.url));
  async function json(path, status = 200) {
    const res = await get(path);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    const body = await res.json();
    assert.equal(res.status, status, JSON.stringify(body.error));
    return body;
  }
  return { ...f, get, json, runtime: server.runtime };
}

test('read-only quota keeps full and compact cache entries separate and loads calibration lazily', async (t) => {
  const { json } = await serve(t);
  const query = 'pool=gemini&window=5h&account=default&deviceScope=local_only&quotaCalibMode=manual';
  const path = '/api/quota/anchors?' + query;
  const compact = await json(path + '&compact=1');
  assert.equal(compact.counts.anchors, 10);
  assert.ok(!('anchors' in compact));
  const full = await json(path);
  assert.equal(full.anchors.length, 10);
  assert.ok(!('anchors' in await json(path + '&compact=1')));
  const detail = await json('/api/quota/calibration?' + query);
  assert.ok(detail.subsets.base.segmentFits.length > 0);
  assert.deepEqual(detail, full.summaries[0].estimation.calibration);
  assert.match((await json('/api/quota/calibration?pool=gemini', 400)).error, /windowType/);
});

test('read-only quota history filters anchors and seeks across anchor and reset pages', async (t) => {
  const { json } = await serve(t);
  const path = '/api/quota/history';
  const filter = 'pool=gemini&windowType=5h&accountId=default&deviceScope=local_only';
  const page = await json(path + '?' + filter + '&limit=2');
  assert.equal(page.totalCount, 10);
  assert.deepEqual(page.items.map((r) => r.id), [10, 9]);
  const next = await json(path + '?kind=anchors&' + filter + '&limit=2&cursor=' + page.nextCursor);
  assert.deepEqual(next.items.map((r) => r.id), [8, 7]);
  for (const query of ['pool=3p', 'window=7d', 'accountId=other']) {
    assert.equal((await json(path + '?' + query)).totalCount, 0);
  }
  const resets = await json(path + '?kind=resets&limit=0');
  assert.equal(resets.totalCount, 3);
  assert.deepEqual(resets.items.map((r) => r.resetAt), [3]);
  const end = await json(path + '?kind=resets&cursor=' + resets.nextCursor);
  assert.deepEqual(end.items.map((r) => r.resetAt), [2, 1]);
  assert.equal(end.hasMore, false);
  assert.match((await json(path + '?cursor=bad', 400)).error, /cursor/);
});

test('read-only account switches clamp page sizes and honor cursors', async (t) => {
  const { json } = await serve(t);
  const path = '/api/accounts/switches';
  assert.equal((await json(path)).items.length, 50);
  assert.equal((await json(path + '?limit=bad')).items.length, 50);
  assert.equal((await json(path + '?limit=-5')).items.length, 1);
  const first = await json(path + '?limit=999');
  assert.equal(first.items.length, 200);
  assert.equal(first.totalCount, 205);
  const last = await json(path + '?cursor=' + first.nextCursor);
  assert.deepEqual(last.items.map((r) => r.id), [5, 4, 3, 2, 1]);
  assert.equal(last.nextCursor, null);
  assert.match((await json(path + '?cursor=bad', 400)).error, /cursor/);
});

test('accounts retains the active notice switch beyond the latest 200 switches', async (t) => {
  const { dataDir, json } = await serve(t);
  fs.writeFileSync(join(dataDir, DETECTOR_STATE_FILENAME), JSON.stringify({ lastAutoSwitchNotice: { switchId: 2 } }));
  const { notice } = await json('/api/accounts/switch-proposals');
  const { switches, totalSwitchesCount } = await json('/api/accounts');
  assert.equal(totalSwitchesCount, 205);
  assert.equal(switches.length, 201);
  assert.equal(switches.at(-1).id, notice.switchId);
  assert.equal(switches.at(-1).accountId, 'default');
});

test('reports honor configured sources and range, account aliases and peers_only', async (t) => {
  const { dataDir, json } = await serve(t);
  fs.writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
    sources: { desktop: true, cli: false }, defaultRange: 'all',
  }));
  const defaults = await json('/api/report');
  assert.deepEqual(defaults.sources, ['desktop']);
  assert.equal(defaults.fromMs, 0);
  assert.equal(defaults.totals.turns, 0);
  const path = '/api/report?sources=cli&range=5h';
  const override = await json(path);
  assert.equal(override.toMs - override.fromMs, 5 * 3600000);
  assert.equal(override.totals.turns, 10);
  assert.equal((await json(path + '&account=other')).totals.turns, 0);
  assert.equal((await json(path + '&account=other&accountId=all')).totals.turns, 0);
  assert.equal((await json(path + '&accountId=other')).totals.turns, 0);
  const peers = await json(path + '&deviceScope=peers_only');
  assert.equal(peers.deviceScope, 'peers_only');
  assert.equal(peers.totals.turns, 0);
});

test('read-only reports filter cached turns, redact by default and download each format', async (t) => {
  const { get, json, now } = await serve(t);
  const path = '/api/report?groupBy=accountAlias,workspaceAlias&range=all&sources=cli';
  const report = await json(path);
  assert.equal(report.totals.turns, 10);
  assert.deepEqual(report.sources, ['cli']);
  assert.equal(report.rows[0].accountAlias, 'Account #1');
  assert.equal(report.rows[0].workspaceAlias, 'Project #1');
  for (const [format, mime, prefix] of [
    ['json', 'application/json', /^\{/], ['csv', 'text/csv', /^fromMs,toMs,/], ['md', 'text/markdown', /^# Usage report/],
  ]) {
    const res = await get(path + '&download=1&format=' + format);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), mime + '; charset=utf-8');
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="agy-lens-report.${format}"`);
    const body = await res.text();
    assert.match(body, prefix);
    assert.doesNotMatch(body, /PrivateTeam|Saturn|hidden/);
  }
  for (const redact of ['0', 'false']) {
    const { rows } = await json(path + '&redact=' + redact);
    assert.equal(rows[0].accountAlias, 'PrivateTeam');
    assert.equal(rows[0].workspaceAlias, 'Saturn');
  }
  assert.equal((await json(path + '&redact=no')).rows[0].accountAlias, 'Account #1');
  assert.equal((await json(path + '&accountId=other')).totals.turns, 0);
  assert.equal((await json(path + '&workspace=/wrong')).totals.turns, 0);
  const bounded = await json(path + `&from=${now - 120000}&to=${now}`);
  assert.equal(bounded.totals.turns, 1);
});

test('report rejects remote workspace filters, bad dimensions, ranges, sources and unsafe extensions', async (t) => {
  const { json } = await serve(t);
  const path = '/api/report?';
  assert.match((await json(path + 'workspace=x&deviceScope=all_devices', 400)).error, /local_only/);
  for (const query of ['format=json%0a&download=1', 'format=constructor', 'range=no', 'from=2026-02-30',
    'from=20&to=10', 'sources=other', 'deviceScope=invalid', 'groupBy=bad']) {
    assert.ok((await json(path + query, 400)).error, query);
  }
});

test('ephemeral doctor matches CLI diagnostics without attaching a newly available closed WAL cache', async (t) => {
  const f = fixture(t);
  const dataDir = join(f.home, 'empty');
  fs.mkdirSync(dataDir);
  const server = await startStandaloneServer({ port: 0, readOnly: true, dataDir });
  t.after(() => server.close());
  const doctor = async () => (await fetch(new URL('/api/doctor?deep=1', server.url))).json();
  assert.equal(server.runtime.cacheSource, 'memory');
  const missing = await doctor();
  assert.equal(missing.severity, 'error');
  assert.equal(missing.issues[0].code, 'db_missing');
  assert.deepEqual(missing.issues, JSON.parse(cli({ ...f, dataDir }, 'doctor', '--json')).issues);
  const path = server.runtime.cacheDbPath;
  assert.equal(fs.existsSync(path), false);
  fs.copyFileSync(f.dbPath, path);
  const report = await doctor();
  assert.equal(report.storage.rows.turns, 10);
  assert.equal(report.storage.quickCheck, 'ok');
  assert.equal(server.runtime.cacheSource, 'memory');
  assert.equal(fs.existsSync(path + '-wal'), false);
  assert.equal(fs.existsSync(path + '-shm'), false);
});

test('read-only doctor performs quick_check only on request and skips sync status and credentials', async (t) => {
  const { runtime, json } = await serve(t);
  const status = t.mock.method(runtime.syncEngine, 'getStatus', () => assert.fail('unexpected sync status'));
  let touches = 0;
  for (const key of credentialChecks) {
    const original = fs[key];
    t.mock.method(fs, key, (...args) => {
      if (String(args[0]).endsWith('sync_credentials.json')) touches++;
      return original(...args);
    });
  }
  syncBuiltinESMExports();
  try {
    const normal = await json('/api/doctor');
    assert.equal(normal.storage.rows.turns, 10);
    assert.ok(!('quickCheck' in normal.storage));
    const deep = await json('/api/doctor?deep=1');
    assert.equal(deep.storage.quickCheck, 'ok');
    assert.equal(status.mock.callCount(), 0);
    assert.equal(touches, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

// Fail even if a credential read is wrapped in a catch inside the subprocess.
const guard = 'data:text/javascript,' + encodeURIComponent(`
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  for (const key of ${JSON.stringify(credentialChecks)}) {
    const original = fs[key];
    fs[key] = (...args) => {
      if (String(args[0]).endsWith('sync_credentials.json')) process.exit(91);
      return original(...args);
    };
  }
  syncBuiltinESMExports();
`);

function cli({ home, dataDir }, ...args) {
  return execFileSync(process.execPath, ['--import', guard, cliPath, ...args], {
    env: { ...process.env, HOME: home, ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir }, encoding: 'utf8',
  });
}

test('CLI report supports aliases, date filters, safe labels, stdout and --out without cache writes', (t) => {
  const f = fixture(t);
  const before = fs.readFileSync(f.dbPath);
  const files = fs.readdirSync(f.dataDir);
  const opts = ['report', '--range', 'all', '--account', 'PrivateTeam', '--workspace', '/hidden/Saturn',
    '--group-by', 'workspaceAlias,accountAlias', '--device-scope', 'local_only'];
  const report = JSON.parse(cli(f, ...opts, '--json'));
  assert.equal(report.totals.turns, 10);
  assert.equal(report.rows[0].workspaceAlias, 'Project #1');
  const md = cli(f, ...opts, '--format', 'md', '--no-redact', '--from', String(f.now - 120000), '--to', String(f.now));
  assert.match(md, /1 turns/);
  assert.match(md, /Saturn.*PrivateTeam/);
  const out = join(f.home, 'export.csv');
  assert.equal(cli(f, ...opts, '--format=csv', '--out', out), '');
  assert.match(fs.readFileSync(out, 'utf8'), /^fromMs,toMs,.*workspaceAlias,accountAlias/);
  assert.deepEqual(fs.readdirSync(f.dataDir), files);
  assert.deepEqual(fs.readFileSync(f.dbPath), before);
});

test('CLI doctor prints text or deep JSON and leaves closed and missing caches untouched', (t) => {
  const f = fixture(t);
  const files = fs.readdirSync(f.dataDir);
  const before = fs.readFileSync(f.dbPath);
  assert.match(cli(f, 'doctor'), /^AGY Lens doctor/);
  const deep = JSON.parse(cli(f, 'doctor', '--deep', '--json'));
  assert.equal(deep.storage.quickCheck, 'ok');
  assert.equal(deep.storage.rows.turns, 10);
  assert.deepEqual(fs.readdirSync(f.dataDir), files);
  assert.deepEqual(fs.readFileSync(f.dbPath), before);
  const missing = join(f.home, 'absent');
  assert.equal(JSON.parse(cli(f, 'doctor', '--data-dir', missing, '--json')).issues[0].code, 'db_missing');
  assert.equal(fs.existsSync(missing), false);
});

test('CLI report includes live WAL data without changing the database or WAL', (t) => {
  const f = fixture(t);
  const { db } = openTelemetryCacheDb(f.dataDir);
  try {
    db.exec("DELETE FROM turns WHERE step_idx = 1");
    const before = fs.readFileSync(f.dbPath);
    const wal = fs.readFileSync(f.dbPath + '-wal');
    assert.ok(wal.length);
    assert.equal(JSON.parse(cli(f, 'report')).totals.turns, 9);
    assert.deepEqual(fs.readFileSync(f.dbPath), before);
    assert.deepEqual(fs.readFileSync(f.dbPath + '-wal'), wal);
  } finally {
    db.close();
  }
});

test('browser exports clean up object URLs and support clipboard, fallback and absent DOM', async () => {
  const context = { window: {}, Blob, setTimeout: (fn) => fn() };
  const format = new URL('../sidecars/lens_panel/web/modules/format.js', import.meta.url);
  runInNewContext(fs.readFileSync(format, 'utf8'), context);
  const { downloadTextBlob, copyTextToClipboard } = context.window.__AGY_LENS_MODULES__.format.createFormatHelpers({});
  assert.equal(downloadTextBlob('usage.md', 'text', 'text/markdown'), false);
  assert.equal(await copyTextToClipboard('text'), false);
  let copied;
  context.navigator = { clipboard: { writeText: async (text) => { copied = text; } } };
  assert.equal(await copyTextToClipboard('native'), true);
  assert.equal(copied, 'native');
  context.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  let blob, revoked, clicked, selected, child;
  context.URL = {
    createObjectURL(value) { blob = value; return 'blob:test'; },
    revokeObjectURL(url) { revoked = url; },
  };
  context.document = {
    body: { appendChild(el) { child = el; } },
    createElement(tag) {
      return {
        style: {},
        click() { clicked = [tag, this.download, this.href]; },
        select() { selected = this.value; },
        remove() { child = null; },
      };
    },
    execCommand(command) { return command === 'copy' && selected === 'fallback'; },
  };
  assert.equal(await copyTextToClipboard('fallback'), true);
  assert.equal(child, null);
  assert.equal(downloadTextBlob('usage.md', 'report', 'text/markdown'), true);
  assert.deepEqual(clicked, ['a', 'usage.md', 'blob:test']);
  assert.equal(await blob.text(), 'report');
  assert.equal(blob.type, 'text/markdown');
  assert.equal(revoked, 'blob:test');
  assert.equal(child, null);
});
