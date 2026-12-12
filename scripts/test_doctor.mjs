import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { formatDoctorText, runDoctorReport } from '../sidecars/lens_panel/lib/doctor.mjs';
import {
  INDEX_READY_BIT_DESKTOP,
  INDEX_READY_MAGIC_V2,
  openTelemetryCacheDb,
} from '../sidecars/lens_panel/lib/indexer.mjs';
import { PEER_STALE_THRESHOLD_MS } from '../sidecars/lens_panel/lib/sync_schema.mjs';

const nowMs = 1_800_000_000_000;
const secret = '/Users/alice/private@example.org?token=DO_NOT_PRINT';

function tempDir(t) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'agy-doctor-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

function populate(dataDir) {
  const { db, dbPath } = openTelemetryCacheDb(dataDir);
  db.exec(`
    PRAGMA user_version = ${INDEX_READY_MAGIC_V2 | INDEX_READY_BIT_DESKTOP};
    INSERT INTO indexed_files
      (db_path, conversation_id, source, db_mtime_ms, db_size, wal_mtime_ms, wal_size, indexed_at)
      VALUES ('${secret}', 'abc', 'desktop', 100, 20, 0, 0, 300);
    INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms)
      VALUES ('abc', 1, 'desktop', 100), ('abc', 2, 'desktop', 200);
  `);
  db.close();
  return dbPath;
}

function assertRedacted(report, dataDir) {
  for (const output of [JSON.stringify(report), formatDoctorText(report)]) {
    assert.doesNotMatch(output, /alice|Users|example\.org|DO_NOT_PRINT|private-machine|https?:\/\//i);
    assert.ok(!output.includes(dataDir));
  }
}

test('missing cache reports an actionable error without creating a directory or database', (t) => {
  const root = tempDir(t);
  for (const dataDir of [root, join(root, 'absent')]) {
    const report = runDoctorReport({ dataDir, deepCheck: true });
    assert.equal(report.ok, false);
    assert.equal(report.severity, 'error');
    assert.deepEqual(report.issues.map((i) => i.code), ['db_missing']);
    assert.equal(report.storage.quickCheck, null);
    assert.match(formatDoctorText(report), /ERROR.*telemetry cache/);
    assertRedacted(report, dataDir);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test('an explicit null cache handle follows disk availability without creating SQLite sidecars', (t) => {
  const dataDir = tempDir(t);
  const diagnose = () => runDoctorReport({ dataDir, cacheDb: null, deepCheck: true });
  const missing = diagnose();
  assert.equal(missing.severity, 'error');
  assert.equal(missing.issues[0].code, 'db_missing');
  populate(dataDir);
  const report = diagnose();
  assert.equal(report.storage.rows.turns, 2);
  assert.equal(report.storage.quickCheck, 'ok');
  assert.deepEqual(fs.readdirSync(dataDir), ['telemetry_cache.db']);
});

test('anchors alone are metadata, even with a partial schema and no sync tables', (t) => {
  const dataDir = tempDir(t);
  const path = join(dataDir, 'telemetry_cache.db');
  const writer = new DatabaseSync(path);
  writer.exec(`CREATE TABLE quota_anchors(note TEXT); INSERT INTO quota_anchors VALUES ('${secret}')`);
  for (const partial of [true, false]) {
    if (!partial) {
      writer.exec('CREATE TABLE turns(completed_at_ms INTEGER); CREATE TABLE indexed_files(source, indexed_at)');
    }
    const report = runDoctorReport({ dataDir });
    assert.equal(report.severity, 'warn');
    assert.deepEqual(report.issues.map((i) => i.code), ['metadata_only']);
    assert.equal(report.storage.rows.quota_anchors, 1);
    assert.equal(report.storage.rows.turns, partial ? null : 0);
    assert.deepEqual(report.index.ready, { desktop: false, cli: false });
    assert.equal(report.sync.peerCount, 0);
    assert.match(formatDoctorText(report), /Metadata only.*0 turns/);
    assertRedacted(report, dataDir);
  }
  writer.close();
});

test('closed WAL cache stays byte-identical without creating sidecars, including deep checks', (t) => {
  const dataDir = tempDir(t);
  const path = populate(dataDir);
  const before = fs.readFileSync(path);
  const backup = join(dataDir, 'sync_backups', 'private-machine');
  fs.mkdirSync(join(backup, 'nested'), { recursive: true });
  fs.mkdirSync(join(dataDir, 'sync_backups', 'another'));
  fs.writeFileSync(join(backup, 'file'), 'abc');
  fs.writeFileSync(join(backup, 'nested', 'file'), 'defgh');
  if (process.platform !== 'win32') fs.symlinkSync(dataDir, join(backup, 'loop'));
  const report = runDoctorReport({ dataDir, deepCheck: true });
  assert.deepEqual(report.issues, []);
  assert.equal(report.ok, true);
  assert.equal(report.severity, 'ok');
  assert.deepEqual(report.index.ready, { desktop: true, cli: false });
  assert.equal(report.index.oldestTurnAt, 100);
  assert.equal(report.index.newestTurnAt, 200);
  assert.equal(report.index.nullCompletedTurns, 0);
  const { storage } = report;
  assert.deepEqual(storage.rows, {
    turns: 2, indexed_files: 1, quota_anchors: 0, quota_global_resets: 0, accounts: 1, account_switches: 0,
  });
  assert.equal(storage.dbBytes, before.length);
  assert.equal(storage.walBytes, 0);
  assert.equal(storage.pageCount * storage.pageSize, before.length);
  assert.ok(storage.freelistCount >= 0);
  assert.equal(storage.quickCheck, 'ok');
  assert.equal(storage.backupCount, 2);
  assert.equal(storage.backupBytes, 8);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['sync_backups', 'telemetry_cache.db']);
  assert.deepEqual(fs.readFileSync(path), before);
  assertRedacted(report, dataDir);
  const text = formatDoctorText(report);
  assert.match(text, /2 turns/);
  assert.match(text, /quick check ok/);
  assert.ok(text.split('\n').length <= 4);
});

test('live WAL is included without changing or checkpointing the database or WAL', (t) => {
  const dataDir = tempDir(t);
  const path = populate(dataDir);
  const writer = new DatabaseSync(path);
  t.after(() => writer.close());
  writer.exec("INSERT INTO turns (conversation_id, step_idx, source) VALUES ('abc', 3, 'desktop')");
  const before = fs.readFileSync(path);
  const wal = fs.readFileSync(path + '-wal');
  // Check the standalone CLI case before this process can reuse the writer's WAL reader marks.
  if (process.platform !== 'win32') {
    const shm = fs.readFileSync(path + '-shm');
    const moduleUrl = new URL('../sidecars/lens_panel/lib/doctor.mjs', import.meta.url);
    const script = `
      import { runDoctorReport } from '${moduleUrl.href}';
      const report = runDoctorReport({ dataDir: process.argv[1], deepCheck: true });
      process.stdout.write(JSON.stringify(report));
    `;
    const standalone = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, dataDir]));
    assert.equal(standalone.storage.rows.turns, 3);
    assert.equal(standalone.storage.quickCheck, 'ok');
    assert.deepEqual(fs.readFileSync(path + '-shm'), shm);
  }
  const report = runDoctorReport({ dataDir });
  assert.ok(wal.length > 0);
  assert.equal(report.storage.walBytes, wal.length);
  assert.equal(report.storage.rows.turns, 3);
  assert.equal(report.index.nullCompletedTurns, 1);
  assert.deepEqual(fs.readFileSync(path), before);
  assert.deepEqual(fs.readFileSync(path + '-wal'), wal);
});

test('large detached WAL is flagged without creating shared memory or reporting a stale snapshot', (t) => {
  const dataDir = tempDir(t);
  const path = populate(dataDir);
  fs.writeFileSync(path + '-wal', '');
  fs.truncateSync(path + '-wal', 128 * 1024 * 1024);
  const report = runDoctorReport({ dataDir });
  assert.ok(report.issues.some((i) => i.code === 'wal_large'));
  assert.equal(report.storage.rows.turns, null);
  assert.equal(fs.existsSync(path + '-shm'), false);
  assert.equal(report.severity, 'error');
});

test('injected handle stays open, uses only read queries and requires boolean true for quick_check', (t) => {
  const dataDir = tempDir(t);
  const cacheDb = new DatabaseSync(populate(dataDir), { readOnly: true });
  t.after(() => cacheDb.close());
  const prepare = cacheDb.prepare.bind(cacheDb);
  let checks = 0;
  const statements = [];
  t.mock.method(cacheDb, 'prepare', (sql) => {
    statements.push(sql);
    if (/quick_check/i.test(sql)) {
      checks++;
      return { get: () => ({ quick_check: secret }) };
    }
    return prepare(sql);
  });
  for (const deepCheck of [undefined, false, 1, 'true']) {
    const report = runDoctorReport({ dataDir, cacheDb, deepCheck });
    assert.ok(report.ok);
    assert.ok(!('quickCheck' in report.storage));
  }
  assert.equal(checks, 0);
  const report = runDoctorReport({ dataDir, cacheDb, deepCheck: true });
  assert.equal(checks, 1);
  assert.equal(report.storage.quickCheck, 'failed');
  assert.equal(report.severity, 'error');
  assertRedacted(report, dataDir);
  assert.ok(statements.every((sql) => /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)));
  assert.doesNotMatch(statements.join('\n'), /wal_checkpoint|journal_mode|integrity_check/i);
  assert.equal(prepare('SELECT COUNT(*) AS n FROM turns').get().n, 2);
});

// Replace only the doctor's indexer import. No production injection hook is needed.
async function withStatus(body) {
  const indexer = new URL('../sidecars/lens_panel/lib/indexer.mjs', import.meta.url);
  const source = `export * from '${indexer.href}'; export function getIndexStatus(db, pricing) { ${body} }`;
  const url = 'data:text/javascript,' + encodeURIComponent(source);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './indexer.mjs' && context.parentURL?.includes('/doctor.mjs?')) {
        return { url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    return (await import(`../sidecars/lens_panel/lib/doctor.mjs?status=${encodeURIComponent(body)}`)).runDoctorReport;
  } finally {
    hook.deregister();
  }
}

test('legacy status keeps scan and price unknown, while extended status is allowlisted', async (t) => {
  const dataDir = tempDir(t);
  populate(dataDir);
  const legacy = await withStatus('return { lastIndexedAt: 300 };');
  const { index } = legacy({ dataDir });
  assert.equal(index.bySource, 'unknown');
  assert.equal(index.unpricedRatio, null);
  assert.equal(index.lastScanAt, null);
  assert.equal(index.lastIndexedChangeAt, 300);
  assert.equal(index.oldestTurnAt, 100);
  const extended = await withStatus('return pricing.status;');
  const desktop = { discovered: 8, indexed: 5, changed: 3, missing: 2, unreadable: 1 };
  const cli = { discovered: 1, indexed: 1, changed: 0, missing: 0, unreadable: 0 };
  const status = {
    bySource: { desktop: { ...desktop, path: secret }, cli, [secret]: desktop },
    lastScanAt: 800, lastIndexedChangeAt: 500, lastIndexedAt: 400,
    oldestTurnAt: 20, newestTurnAt: 90, nullCompletedTurns: 7, unpricedRatio: 0.25, error: secret,
  };
  const report = extended({ dataDir, pricingState: { status } });
  assert.deepEqual(report.index, {
    ready: { desktop: true, cli: false }, bySource: { desktop, cli },
    lastScanAt: 800, lastIndexedChangeAt: 500,
    oldestTurnAt: 20, newestTurnAt: 90, nullCompletedTurns: 7, unpricedRatio: 0.25,
  });
  assert.equal(report.severity, 'warn');
  assertRedacted(report, dataDir);
  status.bySource.cli.indexed = secret;
  status.lastScanAt = secret;
  status.unpricedRatio = secret;
  assertRedacted(extended({ dataDir, pricingState: { status } }), dataDir);
  const broken = await withStatus(`throw new Error('${secret}');`);
  const degraded = broken({ dataDir });
  assert.equal(degraded.severity, 'warn');
  assert.equal(degraded.storage.rows.turns, 2);
  assertRedacted(degraded, dataDir);
});

test('sync uses publication age, fork and generation flags without accessing credentials', (t) => {
  const dataDir = tempDir(t);
  const writer = new DatabaseSync(populate(dataDir));
  const age = PEER_STALE_THRESHOLD_MS + 1;
  writer.exec(`
    INSERT INTO sync_peers
      (machine_id, display_name, last_generated_at, last_contact_at, fork_detected, last_error, ignored)
    VALUES ('private-machine', '${secret}', ${nowMs - age}, ${nowMs}, 1, 'https://example.org', 0),
           ('second', '${secret}', 0, ${nowMs - 100}, 0, '', 0),
           ('third', '${secret}', 0, 0, 0, '', 1);
    CREATE TABLE sync_peer_generations(machine_id TEXT, listing_incomplete INTEGER);
    INSERT INTO sync_peer_generations VALUES ('second', 1), ('second', 0);
  `);
  writer.close();
  const trap = join(dataDir, 'sync_credentials.json');
  fs.writeFileSync(trap, secret, { mode: 0 });
  let touches = 0;
  for (const method of ['openSync', 'readFileSync', 'statSync', 'lstatSync', 'existsSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      if (String(args[0]).includes('sync_credentials.json')) {
        touches++;
        throw new Error('credential trap');
      }
      return original(...args);
    });
  }
  syncBuiltinESMExports();
  let report;
  try {
    report = runDoctorReport({ dataDir, nowMs });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(touches, 0);
  assert.equal(report.severity, 'error');
  assert.deepEqual(report.issues.map((i) => i.code).sort(), ['sync_fork', 'sync_listing_incomplete', 'sync_stale']);
  const { sync } = report;
  assert.equal(sync.peerCount, 3);
  assert.equal(sync.staleCount, 1);
  assert.deepEqual(sync.peers[0], {
    label: 'Peer #1', stalenessMs: age, stale: true, ignored: false, forkDetected: true, incompleteListing: false,
  });
  assert.equal(sync.peers[1].stalenessMs, 100);
  assert.equal(sync.peers[1].incompleteListing, true);
  assert.equal(sync.peers[2].stale, false);
  assertRedacted(report, dataDir);
});

test('peer output is bounded and still detects problems outside the visible sample', (t) => {
  const dataDir = tempDir(t);
  const writer = new DatabaseSync(populate(dataDir));
  writer.exec(`
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<500)
    INSERT INTO sync_peers(machine_id, last_contact_at, fork_detected)
    SELECT 'private-machine' || i, ${nowMs} - i, i=500 FROM seq;
  `);
  writer.close();
  const report = runDoctorReport({ dataDir, nowMs });
  assert.equal(report.sync.peerCount, 500);
  assert.equal(report.sync.peers.length, 32);
  assert.equal(report.sync.forkDetected, true);
  assert.equal(report.severity, 'error');
  assertRedacted(report, dataDir);
});

test('corrupt cache yields a redacted error without changing the file', (t) => {
  const dataDir = tempDir(t);
  const path = join(dataDir, 'telemetry_cache.db');
  fs.writeFileSync(path, secret);
  const report = runDoctorReport({ dataDir, deepCheck: true });
  assert.equal(report.severity, 'error');
  assert.equal(report.issues[0].code, 'db_unreadable');
  assertRedacted(report, dataDir);
  assert.equal(fs.readFileSync(path, 'utf8'), secret);
});
