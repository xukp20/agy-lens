import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import {
  applyPeerGeneration, createSyncEngine, loadSyncConfig, saveSyncConfig,
  SYNC_CONFIG_FILE, SYNC_PUB_JOURNAL_FILE, SYNC_CREDENTIALS_FILE,
} from '../sidecars/lens_panel/lib/sync_engine.mjs';
import { listSyncPeers } from '../sidecars/lens_panel/lib/sync_schema.mjs';
import { computeDestinationBinding, withSyncOps } from '../sidecars/lens_panel/lib/sync_store.mjs';
import { createFsBlobStore } from '../sidecars/lens_panel/lib/sync_store_fs.mjs';
import { createHttpBlobStore } from '../sidecars/lens_panel/lib/sync_store_http.mjs';
import { createS3BlobStore } from '../sidecars/lens_panel/lib/sync_store_s3.mjs';
import { startSyncHubServer } from '../sidecars/lens_panel/lib/sync_hub.mjs';
import { sha256Hex } from '../sidecars/lens_panel/lib/sync_crypto.mjs';

const DAY = 86_400_000;
const peerId = 'm_aaaaaaaaaaaaaaaa';
const passphrase = 'test-group-only';
const token = 'test-token-for-local-hub';

function directory(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lens-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function machine(t, store, storeAuth) {
  const dataDir = directory(t);
  const { db, dbPath } = openTelemetryCacheDb(dataDir);
  const engine = createSyncEngine({ dataDir, cacheDb: db });
  t.after(() => {
    engine.stopScheduler();
    db.close();
  });
  await engine.configure({ store, storeAuth, enabled: true, passphrase, rememberMasterKey: true });
  return { db, dbPath, engine, dataDir, id: engine.identity.machineId };
}

function addTurn(db, ts = Date.now() - 1000, step = 1) {
  db.prepare(`INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, pool, uncached_in)
              VALUES ('conv', ?, 'cli', ?, 'test-model', 'gemini', 42)`).run(step, ts);
}

function readJournal(node) {
  return JSON.parse(fs.readFileSync(join(node.dataDir, SYNC_PUB_JOURNAL_FILE)));
}

function writeJournal(node, value) {
  fs.writeFileSync(join(node.dataDir, SYNC_PUB_JOURNAL_FILE), JSON.stringify(value));
}

// Fail the first local config rename after the remote commit, leaving the
// real durable intent and ciphertext from the interrupted publication.
async function interruptCommit(node) {
  const rename = fs.renameSync;
  let interrupted = false;
  try {
    fs.renameSync = (src, dst) => {
      if (!interrupted && dst === join(node.dataDir, SYNC_CONFIG_FILE) && readJournal(node).state === 'committing') {
        interrupted = true;
        throw new Error('timeout after upload');
      }
      return rename(src, dst);
    };
    syncBuiltinESMExports();
    await assert.rejects(node.engine.push(), /timeout after upload/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  const journal = readJournal(node);
  assert.equal(journal.state, 'committing');
  assert.equal(loadSyncConfig(node.dataDir).localSeq, 0);
  return journal;
}

test('read-only SQLite push/apply leave pending journal, config, legacy schema and empty UIDs untouched', async (t) => {
  const rootPath = directory(t);
  const a = await machine(t, { type: 'fs', rootPath });
  await a.engine.configure({ syncPreferences: true });
  addTurn(a.db);
  await a.engine.push();
  const base = loadSyncConfig(a.dataDir);
  assert.ok(Object.keys(base.uploadedBlobs).length);
  writeJournal(a, { state: 'committing', pendingSeq: 2 });
  fs.unlinkSync(join(a.dataDir, 'prefs_sync.lock.db'));
  a.db.exec(`ALTER TABLE sync_peers DROP COLUMN last_heartbeat_at;
             ALTER TABLE remote_usage_rollups DROP COLUMN lc_custom_json;`);
  const db = new DatabaseSync(a.dbPath, { readOnly: true });
  t.after(() => db.close());
  const ro = createSyncEngine({ dataDir: a.dataDir, cacheDb: db, readOnly: true });
  const snapshot = () => [SYNC_CONFIG_FILE, SYNC_PUB_JOURNAL_FILE, SYNC_CREDENTIALS_FILE].map((f) => {
    const path = join(a.dataDir, f);
    return [fs.statSync(path).mtimeMs, sha256Hex(fs.readFileSync(path))];
  });
  const before = snapshot();
  const dry = await ro.push({ dryRun: true });
  assert.equal(dry.blobsToUpload, 0);
  assert.equal(dry.ops.put, 0);
  assert.equal(dry.ops.get, 1);
  assert.match(dry.warnings[0], /omitted/);
  assert.equal(fs.existsSync(join(a.dataDir, 'prefs_sync.lock.db')), false);
  a.db.prepare('INSERT INTO quota_global_resets (reset_at,created_at) VALUES (1,1)').run();
  const changed = await ro.push({ dryRun: true });
  assert.equal(changed.blobsToUpload, 1);
  const gen = { machine: { machineId: peerId, seq: 1, generatedAt: Date.now() } };
  assert.equal(ro.applyGeneration(gen, { dryRun: true }).dryRun, true);
  assert.equal(db.prepare('SELECT reset_uid FROM quota_global_resets').get().reset_uid, '');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, 0);
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.existsSync(join(a.dataDir, 'sync_writer.lock')), false);
  assert.throws(() => applyPeerGeneration(db, ro.identity, {
    ...gen, recentRollups: Array(250001).fill(ro.buildLocalGeneration().recentRollups[0]),
  }, { dryRun: true }), { code: 'ROLLUP_CAP_EXCEEDED' });
});

test('immutable crash recovery checks every binding and never forks a pending sequence', async (t) => {
  const store = { type: 'fs', rootPath: directory(t) };
  const a = await machine(t, store);
  addTurn(a.db);
  const journal = await interruptCommit(a);
  const path = join(store.rootPath, journal.manifestKey);
  const bytes = fs.readFileSync(path);
  assert.equal(sha256Hex(bytes), journal.manifestSha256);
  assert.equal(journal.destinationBinding, computeDestinationBinding(store));
  const dir = join(store.rootPath, 'machines', a.id, 'gens');
  for (const [field, bad] of Object.entries({
    destinationBinding: 'other', syncGroupId: 'wrong', keyEpoch: 2, machineId: peerId, pendingSeq: 2,
    manifestKey: 'machines/other/manifest.enc', manifestSha256: '0'.repeat(64),
  })) {
    writeJournal(a, { ...journal, [field]: bad });
    await assert.rejects(a.engine.push(), /publication|manifest/i);
    assert.equal(loadSyncConfig(a.dataDir).localSeq, 0);
    assert.equal(fs.readdirSync(dir).length, 1);
  }
  writeJournal(a, journal);
  const result = await a.engine.push();
  assert.equal(result.seq, 1);
  assert.equal(result.uploadedBlobs, 0);
  assert.equal(result.manifestSha256, journal.manifestSha256);
  assert.equal(readJournal(a).state, 'committed');
  assert.equal(fs.readdirSync(dir).length, 1);
  addTurn(a.db, Date.now(), 2);
  assert.equal((await a.engine.push()).seq, 2);
});

test('missing immutable file replays exact saved ciphertext after an ambiguous timeout', async (t) => {
  const store = { type: 'fs', rootPath: directory(t) };
  const a = await machine(t, store);
  const j = await interruptCommit(a);
  const file = join(store.rootPath, j.manifestKey);
  fs.unlinkSync(file);
  await a.engine.push();
  assert.equal(sha256Hex(fs.readFileSync(file)), j.manifestSha256);
});

async function localHub(t) {
  const rootPath = directory(t);
  const hub = await startSyncHubServer({ dataDir: rootPath, host: '127.0.0.1', port: 0, token });
  t.after(() => hub.close());
  return { rootPath, store: { type: 'http', url: hub.url }, auth: { token } };
}

test('mutable recovery refuses a different ciphertext, restores exact digest and CAS checkpoint', async (t) => {
  const { store, auth, rootPath } = await localHub(t);
  const a = await machine(t, store, auth);
  addTurn(a.db);
  const j = await interruptCommit(a);
  const preview = await a.engine.push({ dryRun: true });
  assert.equal(preview.ops.get, 1);
  assert.equal(loadSyncConfig(a.dataDir).localSeq, 0);
  assert.deepEqual(readJournal(a), j);
  const path = join(rootPath, j.manifestKey);
  const bytes = fs.readFileSync(path);
  fs.writeFileSync(path, 'unexpected writer');
  await assert.rejects(a.engine.push(), { code: 'SYNC_FORK' });
  assert.equal(loadSyncConfig(a.dataDir).localSeq, 0);
  fs.writeFileSync(path, bytes);
  const recovered = await a.engine.push();
  assert.equal(recovered.manifestSha256, j.manifestSha256);
  assert.ok(loadSyncConfig(a.dataDir).lastManifestEtag);
  addTurn(a.db, Date.now(), 2);
  assert.equal((await a.engine.push()).seq, 2);
});

test('direct checks, discovery cadence, manual sync and authenticated heartbeat freshness', async (t) => {
  const { store, auth, rootPath } = await localHub(t);
  const a = await machine(t, store, auth);
  const b = await machine(t, store, auth);
  addTurn(a.db);
  const first = await a.engine.push();
  const pull = await b.engine.pull();
  assert.equal(pull.ops.list, 1);
  assert.equal(pull.results[0].applied, true);
  const initial = listSyncPeers(b.db)[0];
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 3 * 3600_000);
  await b.engine.configure({ discoveryIntervalMs: DAY });
  const stale = await b.engine.pull();
  assert.equal(stale.ops.list, 0);
  assert.equal(stale.ops.get, 3);
  assert.equal(listSyncPeers(b.db)[0].stale, true);
  const beat = await a.engine.push();
  assert.equal(beat.heartbeat, true);
  assert.equal(beat.seq, first.seq);
  assert.equal(beat.ops.put, 1);
  assert.equal(beat.ops.bytesOut, beat.uploadedBytes);
  assert.equal(beat.uploadedBlobs, 0);
  assert.equal(sha256Hex(fs.readFileSync(join(rootPath, first.manifestKey))), first.manifestSha256);
  const fresh = await b.engine.pull();
  assert.equal(fresh.ops.list, 0);
  assert.equal(fresh.results[0].upToDate, true);
  const peer = listSyncPeers(b.db)[0];
  assert.equal(peer.lastGeneratedAt, initial.lastGeneratedAt);
  assert.equal(peer.lastHeartbeatAt, Date.now());
  assert.equal(b.engine.getStatus().syncMeta.peers[0].lastHeartbeatAt, peer.lastHeartbeatAt);
  assert.equal(peer.stale, false);
  assert.equal(peer.forkDetected, false);
  const c = await machine(t, store, auth);
  await c.engine.push();
  assert.equal((await b.engine.pull()).peersProcessed, 1);
  await b.engine.configure({ discoveryIntervalMs: 0 });
  const periodic = await b.engine.pull();
  assert.equal(periodic.ops.list, 1);
  assert.equal(periodic.peersProcessed, 2);
  await b.engine.configure({ discoveryIntervalMs: DAY });
  const manual = await b.engine.syncNow();
  assert.equal(manual.pull.ops.list, 1);
  for (const key of Object.keys(manual.ops)) {
    assert.equal(manual.ops[key], manual.pull.ops[key] + manual.push.ops[key], key);
  }
  fs.writeFileSync(join(rootPath, 'machines', a.id, 'heartbeat.enc'), 'bad heartbeat');
  const invalid = await b.engine.pull();
  assert.match(invalid.warnings.join(' '), /unverifiable heartbeat/);
  assert.equal(listSyncPeers(b.db).find((p) => p.machineId === a.id).lastHeartbeatAt, peer.lastHeartbeatAt);
});

function expireCachedBlob(a) {
  const cfg = loadSyncConfig(a.dataDir);
  const key = `machines/${a.id}/blobs/${'f'.repeat(32)}.enc`;
  cfg.uploadedBlobs.expired = { key, uploadedAt: Date.now() - 2 * DAY };
  saveSyncConfig(a.dataDir, cfg);
  return key;
}

for (const type of ['fs', 'http']) {
  test(`${type} partial scan blocks push GC, group reset and peer removal`, async (t) => {
    const root = type === 'http' ? await localHub(t) : { rootPath: directory(t) };
    const store = root.store || { type, rootPath: root.rootPath };
    const a = await machine(t, store, root.auth);
    const b = await machine(t, store, root.auth);
    addTurn(a.db);
    const old = expireCachedBlob(a);
    const base = join(root.rootPath, 'machines', a.id);
    fs.mkdirSync(join(base, 'blobs'), { recursive: true });
    fs.writeFileSync(join(root.rootPath, old), 'still here');
    const conflict = join(base, 'conflicted copy.enc');
    fs.writeFileSync(conflict, 'conflict');
    const adapter = type === 'fs' ? createFsBlobStore(store) : createHttpBlobStore(store, root.auth);
    const listed = await adapter.list('machines');
    assert.equal(listed.truncated, true);
    assert.match(listed.warnings.join(' '), /conflicted/);
    const pushed = await a.engine.push();
    assert.equal(pushed.ops.delete, 0);
    assert.match(pushed.warnings.join(' '), /incomplete listing/);
    assert.ok(fs.existsSync(join(root.rootPath, old)));
    const pulled = await b.engine.pull();
    assert.equal(pulled.truncated, true);
    assert.equal((await b.engine.pull()).ops.list, 1);
    await assert.rejects(b.engine.managePeer(a.id, 'remove_remote'), { code: 'INCOMPLETE_LISTING' });
    assert.equal(listSyncPeers(b.db).length, 1);
    await assert.rejects(a.engine.resetRemoteGroup({ newPassphrase: passphrase, confirm: true }), {
      code: 'INCOMPLETE_LISTING',
    });
    assert.ok(fs.existsSync(join(root.rootPath, pushed.manifestKey)));
    fs.unlinkSync(conflict);
    addTurn(a.db, Date.now(), 2);
    const next = await a.engine.push();
    if (type === 'fs') {
      assert.equal(next.ops.delete, 0);
      await assert.rejects(b.engine.managePeer(a.id, 'remove_remote'), { code: 'INCOMPLETE_LISTING' });
      const res = await a.engine.resetRemoteGroup({ newPassphrase: passphrase, confirm: true });
      assert.ok(fs.existsSync(join(root.rootPath, res.archivedGroup, pushed.manifestKey)));
      assert.equal(fs.readdirSync(join(a.dataDir, 'sync_backups'), { recursive: true })
        .some((p) => p.endsWith(SYNC_CREDENTIALS_FILE)), false);
    } else {
      assert.equal(next.ops.delete, 1);
      assert.equal(fs.existsSync(join(root.rootPath, old)), false);
      assert.equal(loadSyncConfig(a.dataDir).uploadedBlobs.expired, undefined);
    }
  });
}

const s3Config = { type: 's3', endpoint: 'https://storage.example.test', bucket: 'sync-test' };
const s3Auth = { accessKeyId: 'test-id', secretAccessKey: 'test-secret' };

test('S3 repeated continuation token and missing completeness marker fail closed before deletion', async (t) => {
  const objects = new Map();
  let deletes = 0;
  let mode = 'normal';
  t.mock.method(globalThis, 'fetch', async (input, opts) => {
    const url = new URL(input);
    const key = url.pathname.slice('/sync-test/'.length);
    if (url.searchParams.has('list-type')) {
      const prefix = url.searchParams.get('prefix') || '';
      const body = [...objects.keys()].filter((k) => k.startsWith(prefix))
        .map((k) => `<Contents><Key>${k}</Key></Contents>`).join('');
      const flag = mode === 'repeat'
        ? '<IsTruncated>true</IsTruncated><NextContinuationToken>again</NextContinuationToken>'
        : mode === 'missing' ? '' : '<IsTruncated>false</IsTruncated>';
      return new Response(`<ListBucketResult>${flag}${body}</ListBucketResult>`);
    }
    if (opts.method === 'DELETE') {
      deletes++;
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (opts.method === 'PUT') objects.set(key, Buffer.from(opts.body));
    if (!objects.has(key)) return new Response(null, { status: 404 });
    const headers = { etag: sha256Hex(objects.get(key)) };
    return new Response(opts.method === 'PUT' ? null : objects.get(key), { headers });
  });
  const a = await machine(t, s3Config, s3Auth);
  const old = expireCachedBlob(a);
  objects.set(old, Buffer.from('expired'));
  mode = 'repeat';
  const first = await a.engine.push();
  assert.equal(first.ops.list, 2);
  assert.match(first.warnings.join(' '), /continuation token/);
  mode = 'missing';
  addTurn(a.db);
  const second = await a.engine.push();
  assert.match(second.warnings.join(' '), /incomplete/i);
  await assert.rejects(a.engine.managePeer(peerId, 'remove_remote'), { code: 'INCOMPLETE_LISTING' });
  await assert.rejects(a.engine.resetRemoteGroup({ newPassphrase: passphrase, confirm: true }), { code: 'INCOMPLETE_LISTING' });
  mode = 'normal';
  objects.set(`machines/${peerId}/manifest.enc`, Buffer.from('unversioned'));
  await assert.rejects(a.engine.managePeer(peerId, 'remove_remote'), /missing.*version/i);
  assert.equal(deletes, 0);
  assert.ok(objects.has(old));
});

test('request accounting counts S3 and HTTP retries, failed payloads, and every listing page', async (t) => {
  let puts = 0;
  let lists = 0;
  let inputBytes = 0;
  t.mock.method(globalThis, 'fetch', async (input, opts) => {
    const url = new URL(input);
    const respond = (body, status = 200) => {
      inputBytes += Buffer.byteLength(body);
      return new Response(body, { status });
    };
    if (opts.method === 'PUT') return ++puts === 1 ? respond('busy', 503) : respond('ok');
    if (url.searchParams.has('list-type')) {
      const more = !url.searchParams.has('continuation-token');
      return respond(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more
        ? '<NextContinuationToken>page2</NextContinuationToken>' : ''}</ListBucketResult>`);
    }
    if (++lists === 1) return respond('retry', 503);
    if (lists === 2) return respond(JSON.stringify({ items: [], nextCursor: '2', truncated: true, warnings: ['partial'] }));
    return respond(JSON.stringify({ items: [] }));
  });
  const s3 = createS3BlobStore(s3Config, s3Auth);
  const http = createHttpBlobStore({ url: 'https://storage.example.test' });
  const { ops } = await withSyncOps(async () => {
    await s3.put('test.enc', Buffer.from('hello'));
    assert.equal((await s3.list()).truncated, false);
    const result = await http.list();
    assert.equal(result.truncated, true);
    assert.ok(result.warnings.includes('partial'));
  });
  assert.deepEqual(ops, { put: 2, list: 5, get: 0, head: 0, delete: 0, bytesIn: inputBytes, bytesOut: 10 });
});

test('closed UTC months skip raw turn queries until a local edit, external commit or rate change', async (t) => {
  const store = { type: 'fs', rootPath: directory(t) };
  const a = await machine(t, store);
  const b = await machine(t, store);
  await b.engine.push();
  await a.engine.pull();
  const ts = Date.now() - 120 * DAY;
  addTurn(a.db, ts);
  let coldReads = 0;
  const prepare = a.db.prepare.bind(a.db);
  t.mock.method(a.db, 'prepare', (sql) => {
    const stmt = prepare(sql);
    if (sql.includes('FROM turns t') && sql.includes('t.completed_at_ms > ?')) {
      const all = stmt.all.bind(stmt);
      t.mock.method(stmt, 'all', (...args) => {
        const rows = all(...args);
        if (rows.some((r) => r.completed_at_ms === ts)) coldReads++;
        return rows;
      });
    }
    return stmt;
  });
  assert.equal((await a.engine.push()).uploadedBlobs, 1);
  assert.equal(coldReads, 1);
  await b.engine.push();
  assert.equal((await a.engine.pull()).results[0].upToDate, true);
  assert.equal((await a.engine.push()).heartbeat, true);
  assert.equal(coldReads, 1);
  a.db.exec('UPDATE turns SET uncached_in = 45');
  assert.equal((await a.engine.push()).uploadedBlobs, 1);
  assert.equal(coldReads, 2);
  const second = new DatabaseSync(a.dbPath);
  second.exec('UPDATE turns SET uncached_in = 49');
  second.close();
  assert.equal((await a.engine.push()).uploadedBlobs, 1);
  assert.equal(coldReads, 3);
  fs.writeFileSync(join(a.dataDir, 'pricing_overrides.json'), JSON.stringify({
    models: { 'test-model': { input_per_1m: 2, long_context_threshold: 42 } },
  }));
  await a.engine.push();
  assert.equal(coldReads, 4);
});

test('lost HTTP success response and failed verification leave an exactly recoverable publication', async (t) => {
  const { store, auth, rootPath } = await localHub(t);
  const a = await machine(t, store, auth);
  addTurn(a.db);
  const fetch = globalThis.fetch;
  let lost = false;
  const flaky = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (!url.endsWith('/manifest.enc')) return fetch(url, opts);
    if (opts.method === 'GET') return new Response('offline', { status: 503, headers: { 'Retry-After': '20' } });
    const res = await fetch(url, opts);
    if (res.ok) {
      await res.arrayBuffer();
      lost = true;
      throw new Error('timeout after successful publication');
    }
    return res;
  });
  await assert.rejects(a.engine.push(), (err) => {
    assert.equal(lost, true);
    assert.equal(err.ops.put, 3); // shard, lost success, retry with If-None-Match
    assert.equal(err.ops.get, 2); // meta and failed reconciliation
    return true;
  });
  flaky.mock.restore();
  const j = readJournal(a);
  assert.equal(j.state, 'committing');
  assert.equal(sha256Hex(fs.readFileSync(join(rootPath, j.manifestKey))), j.manifestSha256);
  const result = await a.engine.push();
  assert.equal(result.manifestSha256, j.manifestSha256);
  assert.equal(result.uploadedBlobs, 0);
  assert.equal(result.seq, 1);
});

test('GC refuses a changing listing even when both scans claim completeness', async (t) => {
  const { store, auth, rootPath } = await localHub(t);
  const a = await machine(t, store, auth);
  addTurn(a.db);
  const old = expireCachedBlob(a);
  fs.mkdirSync(join(rootPath, 'machines', a.id, 'blobs'), { recursive: true });
  fs.writeFileSync(join(rootPath, old), 'old');
  const fetch = globalThis.fetch;
  let scans = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.includes('/v1/blobs?prefix=') && ++scans === 2) {
      fs.writeFileSync(join(rootPath, 'machines', a.id, 'new.enc'), 'concurrent writer');
    }
    return fetch(url, opts);
  });
  const res = await a.engine.push();
  assert.match(res.warnings.join(' '), /listing changed/i);
  assert.equal(res.ops.delete, 0);
  assert.ok(fs.existsSync(join(rootPath, old)));
  assert.equal(loadSyncConfig(a.dataDir).uploadedBlobs.expired.key, old);
});

for (const transition of ['group', 'destination', 'profile']) {
  test(`${transition} switch retires the old intent only when committing the switch`, async (t) => {
    const store = { type: 'fs', rootPath: directory(t) };
    const a = await machine(t, store);
    const pending = await interruptCommit(a);
    const target = transition === 'group' ? store : { type: 'fs', rootPath: directory(t) };
    if (transition === 'group') {
      await a.engine.configure({ store, passphrase });
      assert.deepEqual(readJournal(a), pending);
      fs.renameSync(join(store.rootPath, 'machines'), join(store.rootPath, 'old-machines'));
      fs.unlinkSync(join(store.rootPath, 'meta.json'));
    }
    if (transition === 'profile') {
      const { profileId } = await a.engine.saveProfile({ store: target });
      const switched = await a.engine.activateProfile(profileId, { migrateFromCurrent: true });
      assert.equal(switched.pushedSeq, 1);
      assert.equal(switched.status.config.syncGroupId, pending.syncGroupId);
    } else {
      if (transition === 'destination') {
        const lock = join(a.dataDir, 'sync_writer.lock');
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
        await assert.rejects(a.engine.configure({ store: target, passphrase }), { code: 'SYNC_CONFLICT' });
        assert.deepEqual(readJournal(a), pending);
        fs.unlinkSync(lock);
      }
      await a.engine.configure({ store: target, passphrase });
      assert.equal((await a.engine.push()).seq, 1);
    }
    assert.equal(readJournal(a).state, 'committed');
    assert.ok(fs.readdirSync(a.dataDir).some((f) => f.startsWith(SYNC_PUB_JOURNAL_FILE + '.quarantined-')));
  });
}

for (const action of ['resetMachineId', 'resetRemoteGroup', 'rotateKey']) {
  test(`${action} retires pending intent under the writer lock and can publish again`, async (t) => {
    const store = { type: 'fs', rootPath: directory(t) };
    const a = await machine(t, store);
    addTurn(a.db);
    const j = await interruptCommit(a);
    if (action === 'resetMachineId') {
      const lock = join(a.dataDir, 'sync_writer.lock');
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
      assert.throws(() => a.engine.resetMachineId(), { code: 'SYNC_CONFLICT' });
      assert.deepEqual(readJournal(a), j);
      fs.unlinkSync(lock);
      assert.notEqual(a.engine.resetMachineId().machineId, a.id);
    } else if (action === 'resetRemoteGroup') {
      const reset = await a.engine.resetRemoteGroup({ newPassphrase: 'new-test-pass', confirm: true });
      assert.equal(reset.push.seq, 1);
      assert.notEqual(reset.status.config.syncGroupId, j.syncGroupId);
    } else {
      assert.equal((await a.engine.rotateKey('new-test-pass')).keyEpoch, 2);
    }
    const result = await a.engine.push();
    assert.equal(result.seq, action === 'rotateKey' ? 2 : 1);
    assert.equal(readJournal(a).state, 'committed');
    assert.notEqual(result.manifestSha256, j.manifestSha256);
  });
}

test('unscoped legacy publication recovers a real commit or rebuilds an absent one', async (t) => {
  for (const absent of [true, false]) {
    const store = { type: 'fs', rootPath: directory(t) };
    const a = await machine(t, store);
    const { state, pendingSeq, manifestKey, manifestSha256, at } = await interruptCommit(a);
    if (absent) fs.unlinkSync(join(store.rootPath, manifestKey));
    writeJournal(a, { state, pendingSeq, manifestKey, manifestSha256, at });
    await a.engine.push();
    const names = fs.readdirSync(join(store.rootPath, 'machines', a.id, 'gens'));
    assert.equal(names.filter((k) => k.startsWith('gen-0000000001-')).length, 1);
    assert.equal(readJournal(a).state, 'committed');
  }
});

test('failed key rotation after a locked restart preserves the pending HTTP head for retry', async (t) => {
  const { store, auth } = await localHub(t);
  const a = await machine(t, store, auth);
  const pending = await interruptCommit(a);
  const cfg = loadSyncConfig(a.dataDir);
  cfg.rememberMasterKey = false;
  saveSyncConfig(a.dataDir, cfg);
  const restarted = createSyncEngine({ dataDir: a.dataDir, cacheDb: a.db });
  t.after(() => restarted.stopScheduler());
  assert.equal(restarted.getStatus().needsUnlock, true);
  const fetch = globalThis.fetch;
  const failure = t.mock.method(globalThis, 'fetch', (url, opts) =>
    opts.method === 'PUT' && url.endsWith('/meta.json') ? new Response(null, { status: 507 }) : fetch(url, opts)
  );
  await assert.rejects(restarted.rotateKey('new-test-pass'), { status: 507 });
  failure.mock.restore();
  assert.deepEqual(readJournal(a), pending);
  await restarted.rotateKey('new-test-pass');
  const recovered = loadSyncConfig(a.dataDir);
  assert.equal(recovered.lastManifestSha256, pending.manifestSha256);
  assert.ok(recovered.lastManifestEtag);
  const result = await restarted.push();
  assert.equal(result.seq, pending.pendingSeq + 1);
  assert.equal(readJournal(a).state, 'committed');
});

for (const type of ['webdav', 's3']) {
  test(`${type} retries a failed manifest PUT only over absence or the exact predecessor`, async (t) => {
    const objects = new Map();
    let failureStatus;
    let attempts = 0;
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const { pathname, searchParams } = new URL(url);
      const key = pathname.slice(type === 's3' ? '/sync-test/'.length : 1);
      if (searchParams.has('list-type')) {
        return new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
      }
      if (opts.method === 'PROPFIND') return new Response('<D:multistatus xmlns:D="DAV:"></D:multistatus>', { status: 207 });
      if (opts.method === 'MKCOL') return new Response(null, { status: 201 });
      if (opts.method === 'PUT') {
        if (key.endsWith('/manifest.enc')) {
          attempts++;
          if (failureStatus) return new Response('failed', { status: failureStatus });
        }
        objects.set(key, Buffer.from(opts.body));
        return new Response(null, { status: 201 });
      }
      return objects.has(key) ? new Response(objects.get(key)) : new Response(null, { status: 404 });
    });
    const a = type === 's3'
      ? await machine(t, { ...s3Config, supportsConditionalUpdate: false }, s3Auth)
      : await machine(t, { type, url: 'https://dav.example.test' }, { token });
    for (const seq of [1, 2]) {
      addTurn(a.db, Date.now() - 1000, seq);
      failureStatus = type === 's3' && seq === 1 ? 507 : 503;
      attempts = 0;
      await assert.rejects(a.engine.push(), { status: failureStatus });
      assert.equal(attempts, 1);
      const j = readJournal(a);
      const prev = objects.get(j.manifestKey);
      await assert.rejects(a.engine.push(), { status: failureStatus });
      assert.equal(attempts, 2, 'journal replay must also issue only one PUT');
      failureStatus = 0;
      objects.set(j.manifestKey, Buffer.from('unexpected head'));
      await assert.rejects(a.engine.push(), { code: 'SYNC_FORK' });
      assert.equal(objects.get(j.manifestKey).toString(), 'unexpected head');
      if (prev) objects.set(j.manifestKey, prev);
      else objects.delete(j.manifestKey);
      const result = await a.engine.push();
      assert.equal(result.seq, seq);
      assert.equal(sha256Hex(objects.get(j.manifestKey)), j.manifestSha256);
    }
  });
}

for (const published of [false, true]) {
  test(`recovery rejects ${published ? 'published corrupt' : 'unpublished missing'} shards and rebuilds safely`, async (t) => {
    const { store, auth, rootPath } = await localHub(t);
    const a = await machine(t, store, auth);
    addTurn(a.db);
    const j = await interruptCommit(a);
    const dir = `machines/${a.id}/blobs`;
    const key = `${dir}/${fs.readdirSync(join(rootPath, dir))[0]}`;
    const file = join(rootPath, key);
    const bytes = fs.readFileSync(file);
    const cfg = loadSyncConfig(a.dataDir);
    cfg.uploadedBlobs[j.cacheKeys[0]] = { key, sha256: sha256Hex(bytes), bytes: bytes.length };
    saveSyncConfig(a.dataDir, cfg);
    if (published) fs.writeFileSync(file, Buffer.alloc(bytes.length));
    else {
      fs.unlinkSync(file);
      fs.unlinkSync(join(rootPath, j.manifestKey));
    }
    await assert.rejects(a.engine.push(), /shard/i);
    assert.equal(fs.existsSync(join(rootPath, j.manifestKey)), published);
    assert.equal(loadSyncConfig(a.dataDir).localSeq, 0);
    assert.deepEqual(loadSyncConfig(a.dataDir).uploadedBlobs, {});
    const result = await a.engine.push();
    assert.equal(result.seq, published ? 2 : 1);
    assert.equal(result.uploadedBlobs, 1);
    const b = await machine(t, store, auth);
    assert.equal((await b.engine.pull()).results[0].applied, true);
  });
}

test('newer immutable generation prevents both accepting and replaying an older intent', async (t) => {
  const store = { type: 'fs', rootPath: directory(t) };
  const a = await machine(t, store);
  const j = await interruptCommit(a);
  const dir = join(store.rootPath, 'machines', a.id, 'gens');
  fs.writeFileSync(join(dir, 'gen-0000000010-deadbeef.enc'), 'newer');
  for (const absent of [false, true]) {
    if (absent) fs.unlinkSync(join(store.rootPath, j.manifestKey));
    await assert.rejects(a.engine.push(), { code: 'SYNC_FORK' });
    assert.deepEqual(readJournal(a), j);
    assert.equal(loadSyncConfig(a.dataDir).localSeq, 0);
    assert.equal(fs.readdirSync(dir).length, absent ? 1 : 2);
  }
});

for (const action of ['reset', 'remove_remote']) {
  test(`HTTP ${action} leaves reused shards intact on manifest conflict`, async (t) => {
    const { store, auth, rootPath } = await localHub(t);
    const a = await machine(t, store, auth);
    const b = await machine(t, store, auth);
    addTurn(a.db);
    const { manifestKey } = await a.engine.push();
    const [shard] = loadSyncConfig(a.dataDir).prevManifestBlobs;
    const target = action === 'reset' ? `machines/${a.id}/gens/gen-0000000001-deadbeef.enc` : manifestKey;
    if (target !== manifestKey) {
      fs.mkdirSync(join(rootPath, 'machines', a.id, 'gens'));
      fs.copyFileSync(join(rootPath, manifestKey), join(rootPath, target));
    }
    const fetch = globalThis.fetch;
    const deletes = [];
    t.mock.method(globalThis, 'fetch', (url, opts) => {
      if (opts.method === 'DELETE') {
        deletes.push(url);
        if (url.endsWith('/' + target)) fs.writeFileSync(join(rootPath, target), 'newer manifest');
      }
      return fetch(url, opts);
    });
    const op = action === 'reset' ? a.engine.resetRemoteGroup({ confirm: true, newPassphrase: passphrase })
      : b.engine.managePeer(a.id, 'remove_remote');
    await assert.rejects(op, { code: 'SYNC_CONFLICT', status: 412 });
    assert.equal(deletes.some((url) => url.includes(`/machines/${a.id}/blobs/`)), false);
    assert.ok(fs.existsSync(join(rootPath, shard)));
  });
}

test('missing HTTP shard ETags block cleanup before any DELETE or GC cache eviction', async (t) => {
  const { store, auth, rootPath } = await localHub(t);
  const a = await machine(t, store, auth);
  const b = await machine(t, store, auth);
  const old = expireCachedBlob(a);
  fs.mkdirSync(join(rootPath, 'machines', a.id, 'blobs'), { recursive: true });
  fs.writeFileSync(join(rootPath, old), 'expired');
  const fetch = globalThis.fetch;
  let deletes = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'DELETE') deletes++;
    const res = await fetch(url, opts);
    if (new URL(url).pathname !== '/v1/blobs') return res;
    const listing = await res.json();
    for (const item of listing.items) if (item.key === old) delete item.etag;
    return Response.json(listing);
  });
  assert.match((await a.engine.push()).warnings.join(' '), /missing.*version/i);
  assert.equal(loadSyncConfig(a.dataDir).uploadedBlobs.expired.key, old);
  await assert.rejects(b.engine.managePeer(a.id, 'remove_remote'), /missing.*version/i);
  await assert.rejects(a.engine.resetRemoteGroup({ newPassphrase: passphrase, confirm: true }), /missing.*version/i);
  assert.equal(deletes, 0);
});

for (const action of ['reset', 'remove_remote', 'gc']) {
  test(`HTTP ${action} preserves an object replaced between the last listing and DELETE`, async (t) => {
    const { store, auth, rootPath } = await localHub(t);
    const a = await machine(t, store, auth);
    const b = await machine(t, store, auth);
    const first = await a.engine.push();
    const key = action === 'reset' ? 'meta.json' : action === 'gc' ? expireCachedBlob(a) : first.manifestKey;
    if (action === 'gc') {
      addTurn(a.db);
      fs.mkdirSync(join(rootPath, 'machines', a.id, 'blobs'), { recursive: true });
      fs.writeFileSync(join(rootPath, key), 'expired');
    }
    const file = join(rootPath, key);
    const fetch = globalThis.fetch;
    let version;
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      if (opts.method === 'DELETE' && url.endsWith('/' + key)) {
        version = new Headers(opts.headers).get('if-match');
        fs.writeFileSync(file, 'replacement');
      }
      return fetch(url, opts);
    });
    if (action === 'gc') {
      assert.match((await a.engine.push()).warnings.join(' '), /conflict/i);
    } else {
      const op = action === 'reset' ? a.engine.resetRemoteGroup({ confirm: true, newPassphrase: passphrase })
        : b.engine.managePeer(a.id, 'remove_remote');
      await assert.rejects(op, { code: 'SYNC_CONFLICT', status: 412 });
    }
    assert.ok(version);
    assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
  });
}

test('remote removal waits for an in-flight shard pull before pruning peer data and discovery', async (t) => {
  const { store, auth } = await localHub(t);
  const a = await machine(t, store, auth);
  const b = await machine(t, store, auth);
  addTurn(a.db);
  await a.engine.push();
  const fetch = globalThis.fetch;
  let removal;
  let peersAtRemoval;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (new URL(url).searchParams.get('prefix') === `machines/${a.id}`) peersAtRemoval ??= listSyncPeers(b.db).length;
    const res = await fetch(url, opts);
    if (url.includes(`/machines/${a.id}/blobs/`) && opts.method === 'GET') {
      removal ??= b.engine.managePeer(a.id, 'remove_remote');
    }
    return res;
  });
  assert.equal((await b.engine.pull()).results[0].applied, true);
  await removal;
  assert.equal(peersAtRemoval, 1);
  assert.deepEqual(listSyncPeers(b.db), []);
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM remote_usage_rollups').get().n, 0);
  assert.deepEqual(loadSyncConfig(b.dataDir).discovery.peers, []);
});

test('remote removal prunes discovery and a stale direct 404 cannot recreate the peer', async (t) => {
  const { store, auth } = await localHub(t);
  const a = await machine(t, store, auth);
  const b = await machine(t, store, auth);
  await a.engine.push();
  await b.engine.configure({ discoveryIntervalMs: DAY });
  await b.engine.pull();
  const prior = loadSyncConfig(b.dataDir);
  assert.deepEqual(prior.discovery.peers, [a.id]);
  await b.engine.managePeer(a.id, 'remove_remote');
  assert.deepEqual(loadSyncConfig(b.dataDir).discovery.peers, []);
  assert.equal((await b.engine.pull()).ops.get, 1);
  saveSyncConfig(b.dataDir, prior);
  const stale = await b.engine.pull();
  assert.equal(stale.ops.list, 0);
  assert.equal(stale.ops.get, 2);
  assert.deepEqual(listSyncPeers(b.db), []);
  assert.deepEqual(loadSyncConfig(b.dataDir).discovery.peers, []);
});

test('legacy S3 auth upgrades only for the stored endpoint path and preserves checkpoints', async (t) => {
  const store = { ...s3Config, endpoint: s3Config.endpoint + '/tenant-a' };
  const objects = new Map();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { pathname, searchParams } = new URL(url);
    requests.push(pathname);
    if (searchParams.has('list-type')) {
      const rows = [...objects.keys()].map((k) => `<Contents><Key>${k}</Key></Contents>`).join('');
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${rows}</ListBucketResult>`);
    }
    const key = pathname.slice('/tenant-a/sync-test/'.length);
    if (opts.method === 'PUT') objects.set(key, Buffer.from(opts.body));
    if (!objects.has(key)) return new Response(null, { status: 404 });
    return new Response(opts.method === 'PUT' ? null : objects.get(key), { headers: { etag: sha256Hex(objects.get(key)) } });
  });
  const a = await machine(t, store, s3Auth);
  addTurn(a.db);
  const first = await a.engine.push();
  const { activeProfileId, uploadedBlobs } = loadSyncConfig(a.dataDir);
  const path = join(a.dataDir, SYNC_CREDENTIALS_FILE);
  const read = () => JSON.parse(fs.readFileSync(path));
  const legacy = read();
  legacy.destinationBinding = legacy.profileAuthById[activeProfileId].destinationBinding = computeDestinationBinding(s3Config);
  const changed = { ...store, endpoint: s3Config.endpoint + '/tenant-b' };
  for (const method of ['push', 'configure']) {
    fs.writeFileSync(path, JSON.stringify(legacy));
    await assert.rejects(a.engine.configure({ store: changed, profileId: activeProfileId }), { code: 'SYNC_AUTH_ERROR' });
    if (method === 'configure') await a.engine.configure({ store });
    else assert.equal((await a.engine.push()).heartbeat, true);
    assert.equal(read().destinationBinding, computeDestinationBinding(store));
    assert.equal(read().profileAuthById[activeProfileId].destinationBinding, computeDestinationBinding(store));
    const cfg = loadSyncConfig(a.dataDir);
    assert.equal(cfg.localSeq, 1);
    assert.equal(cfg.lastManifestSha256, first.manifestSha256);
    assert.deepEqual(cfg.uploadedBlobs, uploadedBlobs);
  }
  assert.ok(requests.every((p) => p.startsWith('/tenant-a/')));
});

test('incremental row cap includes retained months, excludes replaced and expired rows, and rolls back', async (t) => {
  const a = await machine(t, { type: 'fs', rootPath: directory(t) });
  const nowMs = Date.now();
  addTurn(a.db, nowMs - 1000);
  const gen = a.engine.buildLocalGeneration();
  gen.machine.machineId = peerId;
  const hour = 3_600_000;
  const bucket = Math.floor((nowMs - 120 * DAY) / hour) * hour;
  const month = new Date(bucket).toISOString().slice(0, 7);
  a.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 250001)
    INSERT INTO remote_usage_rollups (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id,
      pool, turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
    SELECT ?, 'acct', CASE WHEN i=1 THEN 0 ELSE ? END, ?, 'cli', i, 'gemini', 1,1,0,0,0,0,0,0,0 FROM n`)
    .run(peerId, bucket, hour);
  const apply = (changedMonths, dryRun = false) =>
    applyPeerGeneration(a.db, a.engine.identity, gen, { changedMonths, nowMs, dryRun });
  const count = () => a.db.prepare('SELECT COUNT(*) AS n FROM remote_usage_rollups').get().n;
  assert.throws(() => apply([], true), { code: 'ROLLUP_CAP_EXCEEDED' });
  assert.throws(() => apply([]), { code: 'ROLLUP_CAP_EXCEEDED' });
  assert.equal(count(), 250001);
  assert.equal(listSyncPeers(a.db).length, 0);
  a.db.prepare('DELETE FROM remote_usage_rollups WHERE canonical_model_id = ?').run('2');
  assert.equal(apply([]).applied, true);
  assert.equal(count(), 250000);
  gen.machine.seq++;
  gen.monthlyRollups[month] = [{ ...gen.recentRollups[0], bucketMs: bucket, bucketSizeMs: hour }];
  assert.equal(apply([month]).applied, true);
  assert.equal(count(), 2);
});

test('moving the fallback date of an undated remote rate invalidates closed-month long-context splits', async (t) => {
  const a = await machine(t, { type: 'fs', rootPath: directory(t) });
  const ts = Date.now() - 120 * DAY;
  addTurn(a.db, ts);
  a.db.exec("UPDATE turns SET canonical_model_id = 'gemini-4-neon'");
  const update = (fetchedAt) => fs.writeFileSync(join(a.dataDir, 'remote_pricing_cache.json'), JSON.stringify({
    cacheVersion: 2, fetchedAt, models: { 'gemini-4-neon': { long_context_threshold: 20 } },
  }));
  update(ts - DAY);
  assert.equal((await a.engine.push()).uploadedBlobs, 1);
  update(ts + DAY);
  assert.equal((await a.engine.push()).uploadedBlobs, 1);
});

test('public GitHub reset accepts advisory warnings, rejects truncation and compares listed SHAs on every retry', async (t) => {
  const store = { type: 'github', owner: 'example', repo: 'public-sync', prefix: 'sync' };
  const files = new Map();
  const blobs = new Map();
  let tree = [];
  let truncated = false;
  let replaceOnPatch = false;
  let patches = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const path = new URL(url).pathname.slice('/repos/example/public-sync'.length);
    const body = opts.body && JSON.parse(opts.body);
    if (!path) return Response.json({ private: false, permissions: { push: true } });
    if (path.startsWith('/git/ref/heads/')) return Response.json({ object: { sha: 'head' } });
    if (path === '/git/commits/head') return Response.json({ tree: { sha: 'base' } });
    if (path.startsWith('/git/trees/')) {
      return Response.json({ truncated, tree: [...files].map(([path, sha]) => ({ type: 'blob', path, sha })) });
    }
    if (path.startsWith('/contents/')) {
      const key = path.slice('/contents/'.length);
      if (opts.method === 'PUT') {
        const buf = Buffer.from(body.content, 'base64');
        const sha = sha256Hex(buf);
        blobs.set(sha, buf);
        files.set(key, sha);
        return Response.json({ content: { sha } });
      }
      const sha = files.get(key);
      if (!sha) return new Response(null, { status: 404 });
      return new Response(blobs.get(sha), { headers: { etag: sha } });
    }
    if (path === '/git/blobs') {
      const data = Buffer.from(body.content, 'base64');
      const sha = sha256Hex(data);
      blobs.set(sha, data);
      return Response.json({ sha });
    }
    if (path === '/git/trees') {
      tree = body.tree;
      return Response.json({ sha: 'tree' });
    }
    if (path === '/git/commits') return Response.json({ sha: 'commit' });
    if (path.startsWith('/git/refs/heads/')) {
      patches++;
      if (replaceOnPatch) {
        replaceOnPatch = false;
        files.set('sync/meta.json', 'replacement');
        return new Response(null, { status: 422 });
      }
      for (const entry of tree) {
        if (entry.sha) files.set(entry.path, entry.sha);
        else files.delete(entry.path);
      }
      return Response.json({});
    }
    throw new Error(`Unexpected GitHub request ${path}`);
  });
  const a = await machine(t, store, { token });
  const reset = () => a.engine.resetRemoteGroup({ confirm: true, newPassphrase: 'another-passphrase' });
  truncated = true;
  await assert.rejects(reset(), { code: 'INCOMPLETE_LISTING' });
  truncated = false;
  assert.equal((await reset()).push.seq, 1);
  const before = patches;
  replaceOnPatch = true;
  await assert.rejects(reset(), { code: 'SYNC_CONFLICT' });
  assert.equal(patches, before + 1);
  assert.equal(files.get('sync/meta.json'), 'replacement');
});
