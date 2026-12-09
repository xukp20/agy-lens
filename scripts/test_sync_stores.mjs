#!/usr/bin/env node
/**
 * Multi-backend storage adapter test suite (`fs`, `http`+`sync-hub`, `webdav`, `s3`, `github`).
 * Uses zero-dep local mock servers to validate protocol edge cases (SigV4, 207 XML, MKCOL 405,
 * raw GitHub reads, streamed byte caps, redirect blocking, and full 2-machine sync on every adapter).
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { createAccount } from '../sidecars/lens_panel/lib/accounts.mjs';
import { createSyncEngine } from '../sidecars/lens_panel/lib/sync_engine.mjs';
import { startSyncHubServer } from '../sidecars/lens_panel/lib/sync_hub.mjs';
import { createFsBlobStore } from '../sidecars/lens_panel/lib/sync_store_fs.mjs';
import { createHttpBlobStore } from '../sidecars/lens_panel/lib/sync_store_http.mjs';
import { createWebDavBlobStore } from '../sidecars/lens_panel/lib/sync_store_webdav.mjs';
import { createS3BlobStore } from '../sidecars/lens_panel/lib/sync_store_s3.mjs';
import { createGitHubBlobStore } from '../sidecars/lens_panel/lib/sync_store_github.mjs';
import { SyncConflictError, SyncAuthError, safeSyncFetch } from '../sidecars/lens_panel/lib/sync_store.mjs';
import { sha256Hex } from '../sidecars/lens_panel/lib/sync_crypto.mjs';

let passed = 0;
let failed = 0;
const tempDirs = [];

function mkTmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), `agy-store-${prefix}-`));
  tempDirs.push(d);
  return d;
}

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err?.stack || err}`);
  }
}

async function startMockServer(handler) {
  const srv = createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => srv.close(r)),
  };
}

function readReqBuf(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function runTwoMachineRoundTrip(storeConfig, storeAuth) {
  const dirA = mkTmp('rtA');
  const dirB = mkTmp('rtB');
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });
    engA.renameMachine('Host-A');
    engB.renameMachine('Host-B');
    createAccount(dbA, { name: 'SyncedAcc', externalEmail: 'sync@example.com', tier: 'pro' });
    await engA.configure({ enabled: true, store: storeConfig, storeAuth, passphrase: 'store-test-pass', rememberMasterKey: true });
    const pA = await engA.push();
    assert.equal(pA.seq, 1);

    await engB.configure({ enabled: true, store: storeConfig, storeAuth, passphrase: 'store-test-pass', rememberMasterKey: true });
    const pullB = await engB.pull();
    assert.equal(pullB.peersProcessed, 1);
    const accOnB = dbB.prepare("SELECT name FROM accounts WHERE external_email = 'sync@example.com'").get();
    assert.equal(accOnB?.name, 'SyncedAcc');
  } finally {
    dbA.close();
    dbB.close();
  }
}

console.log('\n=== AGY Lens Multi-Backend Sync Store Tests ===');

await test('1. Redirect blocking & HTTPS enforcement on remote endpoints', async () => {
  const redirSrv = await startMockServer((req, res) => {
    res.writeHead(302, { Location: 'https://evil.example.com/steal' });
    res.end();
  });
  try {
    await assert.rejects(() => safeSyncFetch(`${redirSrv.url}/test`), /redirect/i);
    assert.throws(() => createHttpBlobStore({ url: 'http://remote.example.com' }, { token: '1234567890123456' }), /https/i);
  } finally {
    await redirSrv.close();
  }
});

await test('2. fs store: conditional create (wx), conflicted copy warning, symlink rejection', async () => {
  const root = mkTmp('fs-store');
  const store = createFsBlobStore({ rootPath: root });
  await store.put('meta.json', Buffer.from('{"v":2}'), { ifNoneMatch: '*' });
  await assert.rejects(() => store.put('meta.json', Buffer.from('{"v":3}'), { ifNoneMatch: '*' }), SyncConflictError);
  writeFileSync(join(root, 'state (conflicted copy).enc'), 'junk');
  const listed = await store.list('');
  assert.ok(listed.warnings.some((w) => w.includes('conflicted copy')));
  if (process.platform !== 'win32') {
    symlinkSync('/etc/hosts', join(root, 'escape.enc'));
    await assert.rejects(() => store.get('escape.enc'), /symlink/i);
  }
});

await test('3. http store + built-in sync-hub: auth, conditional puts, streamed byte limit, 2-machine round-trip', async () => {
  const hubDir = mkTmp('hub');
  const token = 'super-secret-hub-token-0123456789';
  const hub = await startSyncHubServer({ host: '127.0.0.1', port: 0, dataDir: hubDir, token, maxBlobBytes: 512 * 1024 });
  try {
    const badStore = createHttpBlobStore({ url: hub.url }, { token: 'wrong-token-1234567890' });
    await assert.rejects(() => badStore.testConnection(), SyncAuthError);

    const store = createHttpBlobStore({ url: hub.url, prefix: 'test' }, { token });
    const put1 = await store.put('a.bin', Buffer.from('v1'), { ifNoneMatch: '*' });
    await assert.rejects(() => store.put('a.bin', Buffer.from('v2'), { ifNoneMatch: '*' }), SyncConflictError);
    await assert.rejects(() => store.put('a.bin', Buffer.from('v2'), { ifMatch: 'wrong-etag' }), SyncConflictError);
    await store.put('a.bin', Buffer.from('v2'), { ifMatch: put1.etag });
    // Oversized blob rejected by streamed byte counter
    await assert.rejects(() => store.put('big.bin', Buffer.alloc(600 * 1024)), /413|exceeds/i);

    await runTwoMachineRoundTrip({ type: 'http', url: hub.url, prefix: 'rt' }, { token });
  } finally {
    await hub.close();
  }
});

await test('4. webdav store: 207 per-resource status, cross-origin href rejection, MKCOL 405 verification & round-trip', async () => {
  const files = new Map();
  const dirs = new Set(['/dav']);
  const davSrv = await startMockServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Basic ' + Buffer.from('alice:apppass').toString('base64')) {
      res.writeHead(401);
      res.end();
      return;
    }
    const pathClean = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/\/+$/, '') || '/';
    if (req.method === 'MKCOL') {
      if (files.has(pathClean)) {
        res.writeHead(405); // file occupies intended directory!
        res.end();
        return;
      }
      if (dirs.has(pathClean)) {
        res.writeHead(405);
        res.end();
        return;
      }
      dirs.add(pathClean);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === 'PROPFIND') {
      const depth = req.headers.depth || '1';
      if (!dirs.has(pathClean) && !files.has(pathClean)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const entries = [];
      const addEntry = (p, isDir, sz = 0) => {
        entries.push(`<D:response><D:href>${encodeURI(p)}${isDir ? '/' : ''}</D:href><D:propstat><D:prop><D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype><D:getcontentlength>${sz}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`);
      };
      addEntry(pathClean, dirs.has(pathClean), files.get(pathClean)?.length || 0);
      if (depth === '1' && dirs.has(pathClean)) {
        const pref = pathClean === '/' ? '/' : `${pathClean}/`;
        for (const d of dirs) {
          if (d.startsWith(pref) && !d.slice(pref.length).includes('/')) addEntry(d, true);
        }
        for (const [f, b] of files) {
          if (f.startsWith(pref) && !f.slice(pref.length).includes('/')) addEntry(f, false, b.length);
        }
        // Inject a cross-origin href + 403 failed resource to verify parser filters both safely!
        entries.push(`<D:response><D:href>https://evil.example/dav/pwn.enc</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`);
        entries.push(`<D:response><D:href>${pref}forbidden.enc</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 403 Forbidden</D:status></D:propstat></D:response>`);
      }
      res.writeHead(207, { 'Content-Type': 'application/xml' });
      res.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${entries.join('')}</D:multistatus>`);
      return;
    }
    if (req.method === 'PUT') {
      const buf = await readReqBuf(req);
      files.set(pathClean, buf);
      res.writeHead(201, { ETag: `"${sha256Hex(buf).slice(0, 12)}"` });
      res.end();
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const buf = files.get(pathClean);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { ETag: `"${sha256Hex(buf).slice(0, 12)}"` });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }
    if (req.method === 'DELETE') {
      files.delete(pathClean);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });

  try {
    // Test MKCOL 405 conflict when a file occupies the prefix path
    files.set('/dav/blocked', Buffer.from('file-here'));
    const blockedStore = createWebDavBlobStore({ url: `${davSrv.url}/dav/`, prefix: 'blocked' }, { username: 'alice', password: 'apppass' });
    await assert.rejects(() => blockedStore.put('meta.json', Buffer.from('x')), SyncConflictError);

    // Full 2-machine round-trip over WebDAV
    await runTwoMachineRoundTrip(
      { type: 'webdav', url: `${davSrv.url}/dav/`, prefix: 'agy-lens' },
      { username: 'alice', password: 'apppass' }
    );
  } finally {
    await davSrv.close();
  }
});

await test('5. s3 store: SigV4 headers, strict XML validation, pagination, conditional puts & round-trip', async () => {
  const objects = new Map();
  let returnBadXml = false;
  const s3Srv = await startMockServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('AWS4-HMAC-SHA256 ') || !req.headers['x-amz-date'] || !req.headers['x-amz-content-sha256']) {
      res.writeHead(403);
      res.end('<Error><Code>AccessDenied</Code></Error>');
      return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    const parts = u.pathname.replace(/^\/+/, '').split('/');
    const bucket = parts[0];
    const key = parts.slice(1).map(decodeURIComponent).join('/');
    if (bucket !== 'test-bucket') {
      res.writeHead(404);
      res.end('<Error><Code>NoSuchBucket</Code></Error>');
      return;
    }
    if (req.method === 'GET' && !key && u.searchParams.get('list-type') === '2') {
      if (returnBadXml) {
        res.writeHead(200);
        res.end('<html>not xml</html>');
        return;
      }
      const pref = u.searchParams.get('prefix') || '';
      const all = [...objects.entries()].filter(([k]) => !pref || k.startsWith(pref)).sort((a, b) => a[0].localeCompare(b[0]));
      const offset = Number(u.searchParams.get('continuation-token') || 0);
      const page = all.slice(offset, offset + 2); // tiny page size to exercise continuation-token pagination!
      const truncated = offset + 2 < all.length;
      const body = `<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${offset + 2}</NextContinuationToken>` : ''}${page.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.buf.length}</Size><ETag>"${v.etag}"</ETag></Contents>`).join('')}</ListBucketResult>`;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(body);
      return;
    }
    if (req.method === 'PUT' && key) {
      if (req.headers['if-none-match'] === '*' && objects.has(key)) {
        res.writeHead(412);
        res.end('<Error><Code>PreconditionFailed</Code></Error>');
        return;
      }
      const buf = await readReqBuf(req);
      const etag = sha256Hex(buf).slice(0, 16);
      objects.set(key, { buf, etag });
      res.writeHead(200, { ETag: `"${etag}"` });
      res.end();
      return;
    }
    if (req.method === 'GET' && key) {
      const item = objects.get(key);
      if (!item) { res.writeHead(404); res.end('<Error><Code>NoSuchKey</Code></Error>'); return; }
      res.writeHead(200, { ETag: `"${item.etag}"` });
      res.end(item.buf);
      return;
    }
    if (req.method === 'DELETE' && key) {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(400);
    res.end();
  });

  try {
    const s3Cfg = { type: 's3', endpoint: s3Srv.url, bucket: 'test-bucket', region: 'auto', prefix: 'sync' };
    const s3Auth = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
    await runTwoMachineRoundTrip(s3Cfg, s3Auth);

    // Malformed XML on HTTP 200 must throw (never treated as empty store)
    returnBadXml = true;
    const s3Store = createS3BlobStore(s3Cfg, s3Auth);
    await assert.rejects(() => s3Store.list(''), /Malformed S3/i);
  } finally {
    await s3Srv.close();
  }
});

await test('6. github store: Git Data API putBatch/deleteBatch, raw media reads, 422 contention retry & round-trip', async () => {
  const files = new Map(); // path -> { buf, sha }
  const gitBlobs = new Map(); // blobSha -> buf
  let headCommitSha = 'commit_init_000000000000000000000000000000';
  let baseTreeSha = 'tree_init_00000000000000000000000000000000';
  let commitCounter = 0;
  let blobCreateCalls = 0;
  let inject422Once = false;
  let simulateTruncatedTree = false;
  let sawRawAccept = false;
  let sawBatchCommit = false;

  const ghSrv = await startMockServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ghp_mocktoken1234567890') {
      res.writeHead(401);
      res.end('{"message":"Bad credentials"}');
      return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    if (p === '/repos/me/sync-repo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ private: true, default_branch: 'main', permissions: { push: true } }));
      return;
    }
    if (p === '/repos/me/sync-repo/git/ref/heads/agy-lens-sync' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: { sha: headCommitSha } }));
      return;
    }
    if (p === `/repos/me/sync-repo/git/commits/${headCommitSha}` && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: headCommitSha, tree: { sha: baseTreeSha } }));
      return;
    }
    if (p === '/repos/me/sync-repo/git/blobs' && req.method === 'POST') {
      blobCreateCalls++;
      const body = JSON.parse((await readReqBuf(req)).toString('utf-8'));
      const buf = Buffer.from(body.content, 'base64');
      const sha = sha256Hex(buf).slice(0, 40);
      gitBlobs.set(sha, buf);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha }));
      return;
    }
    if (p === '/repos/me/sync-repo/git/trees' && req.method === 'POST') {
      const body = JSON.parse((await readReqBuf(req)).toString('utf-8'));
      const nextTreeSha = `tree_${++commitCounter}_${sha256Hex(JSON.stringify(body)).slice(0, 12)}`;
      // Stash pending tree mutations for commit+patch
      gitBlobs.set(`__tree:${nextTreeSha}`, Buffer.from(JSON.stringify(body.tree || []), 'utf-8'));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: nextTreeSha }));
      return;
    }
    if (p === '/repos/me/sync-repo/git/commits' && req.method === 'POST') {
      const body = JSON.parse((await readReqBuf(req)).toString('utf-8'));
      const nextCommitSha = `commit_${++commitCounter}_${sha256Hex(JSON.stringify(body)).slice(0, 12)}`;
      gitBlobs.set(`__commit:${nextCommitSha}`, Buffer.from(body.tree, 'utf-8'));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: nextCommitSha }));
      return;
    }
    if (p === '/repos/me/sync-repo/git/refs/heads/agy-lens-sync' && req.method === 'PATCH') {
      const body = JSON.parse((await readReqBuf(req)).toString('utf-8'));
      if (inject422Once) {
        inject422Once = false;
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end('{"message":"Update is not a fast forward"}');
        return;
      }
      const nextCommitSha = body.sha;
      const nextTreeSha = gitBlobs.get(`__commit:${nextCommitSha}`).toString('utf-8');
      const entries = JSON.parse(gitBlobs.get(`__tree:${nextTreeSha}`).toString('utf-8'));
      for (const ent of entries) {
        if (ent.sha === null) {
          files.delete(ent.path);
        } else {
          const buf = gitBlobs.get(ent.sha);
          files.set(ent.path, { buf, sha: ent.sha });
        }
      }
      headCommitSha = nextCommitSha;
      baseTreeSha = nextTreeSha;
      sawBatchCommit = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: { sha: headCommitSha } }));
      return;
    }
    if (p === '/repos/me/sync-repo/git/trees/agy-lens-sync' || p === `/repos/me/sync-repo/git/trees/${baseTreeSha}`) {
      const tree = simulateTruncatedTree
        ? []
        : [...files.entries()].map(([path, v]) => ({ path, type: 'blob', size: v.buf.length, sha: v.sha }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tree, truncated: simulateTruncatedTree }));
      return;
    }
    if (p.startsWith('/repos/me/sync-repo/contents/')) {
      const key = p.slice('/repos/me/sync-repo/contents/'.length).split('/').map(decodeURIComponent).join('/');
      if (req.method === 'GET') {
        const f = files.get(key);
        if (!f) { res.writeHead(404); res.end('{"message":"Not Found"}'); return; }
        if (String(req.headers.accept || '').includes('raw')) {
          sawRawAccept = true;
          res.writeHead(200, { ETag: `"${f.sha}"` });
          res.end(f.buf);
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'file', sha: f.sha, size: f.buf.length }));
        }
        return;
      }
      if (req.method === 'PUT') {
        const body = JSON.parse((await readReqBuf(req)).toString('utf-8'));
        const existing = files.get(key);
        if (existing && body.sha !== existing.sha) {
          res.writeHead(409);
          res.end('{"message":"sha mismatch"}');
          return;
        }
        const buf = Buffer.from(body.content, 'base64');
        const sha = sha256Hex(buf).slice(0, 40);
        files.set(key, { buf, sha });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ content: { sha } }));
        return;
      }
      if (req.method === 'DELETE') {
        files.delete(key);
        res.writeHead(200);
        res.end('{}');
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const ghCfg = { type: 'github', owner: 'me', repo: 'sync-repo', branch: 'agy-lens-sync', apiBase: ghSrv.url };
    const ghAuth = { token: 'ghp_mocktoken1234567890' };
    await runTwoMachineRoundTrip(ghCfg, ghAuth);
    assert.equal(sawRawAccept, true, 'GitHub store must use application/vnd.github.raw+json for blob reads');
    assert.equal(sawBatchCommit, true, 'GitHub push must use atomic Git Data API putBatch');

    // Pre-upgrade ETag compatibility + 422 fast-forward contention retry (must NOT re-upload blobs!)
    const ghStore = createGitHubBlobStore(ghCfg, ghAuth);
    const put1 = await ghStore.put('compat/test.enc', Buffer.from('v1-content'));
    const blobsBefore = blobCreateCalls;
    inject422Once = true;
    const batchRes = await ghStore.putBatch([
      { key: 'compat/test.enc', data: Buffer.from('v2-content'), ifMatch: put1.etag },
    ]);
    assert.equal(blobCreateCalls - blobsBefore, 1, '422 fast-forward retry must reuse already-uploaded Git blob SHA');
    assert.ok(batchRes.resultsByKey.get('compat/test.enc')?.etag);

    // Truncated tree fallback must still enforce ifNoneMatch / ifMatch via per-file getFileMeta
    simulateTruncatedTree = true;
    await assert.rejects(
      () => ghStore.putBatch([{ key: 'compat/test.enc', data: Buffer.from('clash'), ifNoneMatch: '*' }]),
      (err) => err instanceof SyncConflictError
    );
    simulateTruncatedTree = false;

    // Atomic deleteBatch removes keys cleanly in 1 commit
    const delRes = await ghStore.deleteBatch(['compat/test.enc']);
    assert.equal(delRes.deletedCount, 1);
    assert.equal(files.has('compat/test.enc'), false);
  } finally {
    await ghSrv.close();
  }
});

await test('7. Transport resilience: safeSyncFetch retry/idempotency, S3 SigV4 re-sign, WebDAV concurrent MKCOL dedupe & rejection eviction', async () => {
  // 7a. safeSyncFetch retries GET on 503 + transient socket drop, but NEVER retries non-idempotent POST
  let getHits = 0;
  let postHits = 0;
  const retrySrv = await startMockServer((req, res) => {
    if (req.url === '/flaky-get') {
      getHits++;
      if (getHits === 1) {
        req.socket.destroy();
        return;
      }
      if (getHits === 2) {
        res.writeHead(503, { 'Retry-After': '1' });
        res.end('busy');
        return;
      }
      res.writeHead(200);
      res.end('ok-after-retry');
      return;
    }
    if (req.url === '/non-idempotent-post') {
      postHits++;
      res.writeHead(503);
      res.end('err');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const r1 = await safeSyncFetch(`${retrySrv.url}/flaky-get`, { maxRetries: 2 });
    assert.equal(r1.status, 200);
    assert.equal(await r1.text(), 'ok-after-retry');
    assert.equal(getHits, 3);

    const r2 = await safeSyncFetch(`${retrySrv.url}/non-idempotent-post`, { method: 'POST', maxRetries: 2 });
    assert.equal(r2.status, 503);
    assert.equal(postHits, 1, 'Non-idempotent POST must never be retried automatically');
  } finally {
    await retrySrv.close();
  }

  // 7b. S3 SigV4 re-signs on retry after 503 SlowDown
  let s3Attempts = 0;
  const seenAmzDates = [];
  const s3FlakySrv = await startMockServer((req, res) => {
    s3Attempts++;
    seenAmzDates.push(req.headers['x-amz-date']);
    if (s3Attempts === 1) {
      res.writeHead(503, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>SlowDown</Code><Message>Slow down</Message></Error>');
      return;
    }
    res.writeHead(200, { ETag: '"ok-etag"' });
    res.end();
  });
  try {
    const s3 = createS3BlobStore(
      { type: 's3', endpoint: s3FlakySrv.url, bucket: 'my-bucket', region: 'auto' },
      { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' }
    );
    const pr = await s3.put('a/b.enc', Buffer.from('hello'));
    assert.equal(pr.etag, 'ok-etag');
    assert.equal(s3Attempts, 2, 'S3 should retry 503 SlowDown with fresh SigV4');
    assert.equal(seenAmzDates.length, 2);
  } finally {
    await s3FlakySrv.close();
  }

  // 7c. WebDAV concurrent MKCOL deduplication AND eviction on transient rejection
  let mkcolCalls = 0;
  let failFirstMkcol = true;
  const davDirs = new Set(['/dav/']);
  const davFiles = new Map();
  const davRaceSrv = await startMockServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = decodeURIComponent(u.pathname);
    if (req.method === 'MKCOL') {
      mkcolCalls++;
      if (failFirstMkcol) {
        failFirstMkcol = false;
        res.writeHead(401); // non-retryable failure on first call to test pendingDirs eviction
        res.end();
        return;
      }
      await new Promise((r) => setTimeout(r, 30));
      davDirs.add(p.endsWith('/') ? p : `${p}/`);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      davFiles.set(p, await readReqBuf(req));
      res.writeHead(201, { ETag: '"e1"' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const dav = createWebDavBlobStore(
      { type: 'webdav', url: `${davRaceSrv.url}/dav/` },
      { username: 'u', password: 'p' }
    );
    // First attempt fails -> pendingDirs MUST evict the rejected promise!
    await assert.rejects(() => dav.put('shared/f0.enc', Buffer.from('0')), /authentication/i);
    const afterFailCalls = mkcolCalls;
    // Now 4 concurrent PUTs to the same directory must deduplicate to a SINGLE MKCOL call
    await Promise.all([
      dav.put('shared/f1.enc', Buffer.from('1')),
      dav.put('shared/f2.enc', Buffer.from('2')),
      dav.put('shared/f3.enc', Buffer.from('3')),
      dav.put('shared/f4.enc', Buffer.from('4')),
    ]);
    assert.equal(mkcolCalls - afterFailCalls, 1, 'Concurrent PUTs to same WebDAV dir must deduplicate to 1 MKCOL');
    assert.equal(davFiles.size, 4);
  } finally {
    await davRaceSrv.close();
  }
});

await test('8. Active-remote migration notice: publish on old hub, show banner on peer (no auto-switch), followMigration verifies target HMAC & switches', async () => {
  const hub1Dir = mkTmp('mig-hub1');
  const hub2Dir = mkTmp('mig-hub2');
  const dirA = mkTmp('mig-a');
  const dirB = mkTmp('mig-b');
  const hub1 = await startSyncHubServer({ dataDir: hub1Dir, host: '127.0.0.1', port: 0, token: 'hub1-token-1234567890' });
  const hub2 = await startSyncHubServer({ dataDir: hub2Dir, host: '127.0.0.1', port: 0, token: 'hub2-token-1234567890' });
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA, allowPrivateImportForTest: true });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB, allowPrivateImportForTest: true });

    const hub1Store = { type: 'http', preset: 'hub', url: hub1.url, prefix: 'agy-lens-sync' };
    const hub2Store = { type: 'http', preset: 'hub', url: hub2.url, prefix: 'agy-lens-sync' };

    await engA.configure({ enabled: true, store: hub1Store, storeAuth: { token: 'hub1-token-1234567890' }, passphrase: 'mig-notice-pass', rememberMasterKey: true, shareRemoteCredentials: true });
    await engB.configure({ enabled: true, store: hub1Store, storeAuth: { token: 'hub1-token-1234567890' }, passphrase: 'mig-notice-pass', rememberMasterKey: true, shareRemoteCredentials: true });

    const prof2 = await engA.saveProfile({ name: 'Hub 2', store: hub2Store, storeAuth: { token: 'hub2-token-1234567890' } });
    await engA.push();
    await engB.pull(); // B now also has Hub 2 saved with E2EE creds
    // Push twice on B on Hub 1 so A records B at last_seq=2 before same-group migration!
    await engB.push();
    await engB.push();
    await engA.pull();

    // A migrates from Hub 1 -> Hub 2 WITH explicit passphrase (must preserve same syncGroupId so old peers can decrypt & follow!)
    const migRes = await engA.activateProfile(prof2.profileId, {
      migrateFromCurrent: true,
      passphrase: 'mig-notice-pass',
      rememberMasterKey: true,
    });
    assert.equal(migRes.migrationNoticePublished, true, 'Migration from old remote must publish migration_notice.enc');

    // B pulls Hub 1 -> sees pendingMigrationNotice, does NOT auto-switch!
    await engB.pull();
    const stB = engB.getStatus();
    assert.equal(stB.config.store.url, hub1.url, 'Peer must NEVER auto-switch without explicit user action');
    assert.ok(stB.pendingMigrationNotice && stB.pendingMigrationNotice.toName === 'Hub 2', 'Peer must surface pendingMigrationNotice');

    // Stale/mismatched noticeId must be rejected!
    await assert.rejects(
      () => engB.followMigration({ noticeId: 'mig_wrong_id' }),
      /stale|changed/i,
      'followMigration must reject mismatched noticeId'
    );

    // B explicitly follows migration with exact noticeId -> verifies Hub 2 meta.json HMAC, switches, pulls A, and immediately pushes seq=1!
    const followRes = await engB.followMigration({ noticeId: stB.pendingMigrationNotice.noticeId });
    assert.equal(followRes.ok, true);
    assert.equal(followRes.push?.seq, 1, 'followMigration must immediately push follower state (seq=1) onto new remote');
    const stBAfter = engB.getStatus();
    assert.equal(stBAfter.config.store.url, hub2.url, 'followMigration must switch peer to target remote');
    assert.equal(stBAfter.pendingMigrationNotice, null, 'Notice must clear after following');

    // A pulls Hub 2 -> must see B's seq=1 with ZERO false fork even though B was at last_seq=2 on Hub 1 (same syncGroupId!)
    const pullAAfterFollow = await engA.pull();
    assert.equal(pullAAfterFollow.peersProcessed, 1, 'Migrator must pull follower on Hub 2');
    assert.equal((pullAAfterFollow.results || []).filter((r) => r.error).length, 0, 'Same-group migration must NOT trigger false fork on follower seq=1');
    assert.equal(engA.getStatus().peers.some((p) => p.forkDetected), false, 'Zero forkDetected after same-group migration');

    // Verify autoFollowMigration opt-in: Machine C with autoFollowMigration=true auto-verifies HMAC & follows on next syncNow()!
    const dirC = mkTmp('mig-c');
    const dirD = mkTmp('mig-d');
    const { db: dbC } = openTelemetryCacheDb(dirC);
    const { db: dbD } = openTelemetryCacheDb(dirD);
    try {
      const engC = createSyncEngine({ dataDir: dirC, cacheDb: dbC, allowPrivateImportForTest: true });
      const engD = createSyncEngine({ dataDir: dirD, cacheDb: dbD, allowPrivateImportForTest: true });
      await engC.configure({
        enabled: true,
        store: hub1Store,
        storeAuth: { token: 'hub1-token-1234567890' },
        passphrase: 'mig-notice-pass',
        rememberMasterKey: true,
        shareRemoteCredentials: true,
        autoFollowMigration: true,
      });
      // D has autoFollowMigration=true but shareRemoteCredentials=false (so D lacks Hub 2 token -> must gracefully fall back to banner!)
      await engD.configure({
        enabled: true,
        store: hub1Store,
        storeAuth: { token: 'hub1-token-1234567890' },
        passphrase: 'mig-notice-pass',
        rememberMasterKey: true,
        shareRemoteCredentials: false,
        autoFollowMigration: true,
      });

      const syncC = await engC.syncNow();
      assert.ok(syncC.pull?.autoFollowedMigration, 'Machine C with autoFollowMigration=true + E2EE creds must auto-follow on syncNow');
      assert.equal(engC.getStatus().config.store.url, hub2.url, 'Machine C must now be on Hub 2');
      assert.equal(engC.getStatus().pendingMigrationNotice, null, 'Notice must clear after auto-follow');
      assert.equal(syncC.push?.seq, 1, 'Auto-followed syncNow must immediately push seq=1 to Hub 2');

      const syncD = await engD.syncNow();
      assert.equal(syncD.pull?.autoFollowedMigration, undefined, 'Machine D without Hub 2 creds must NOT switch');
      assert.ok(syncD.pull?.autoFollowError, 'Machine D must surface non-fatal autoFollowError');
      assert.equal(engD.getStatus().config.store.url, hub1.url, 'Machine D must stay safely on Hub 1');
      assert.ok(engD.getStatus().pendingMigrationNotice?.noticeId, 'Machine D must keep pendingMigrationNotice for manual fallback');
    } finally {
      dbC.close();
      dbD.close();
    }

    // Verify resetRemoteGroup with cleanRemote: false (--keep-old-blobs) succeeds on conditional HTTP store!
    const resetRes = await engA.resetRemoteGroup({
      newPassphrase: 'reset-keep-blobs-pass',
      cleanRemote: false,
      confirm: true,
    });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.push.seq, 1, 'resetRemoteGroup(--keep-old-blobs) must cleanly publish seq=1 without 412');
  } finally {
    dbA.close();
    dbB.close();
    await hub1.close();
    await hub2.close();
  }
});

for (const d of tempDirs) {
  try { rmSync(d, { recursive: true, force: true }); } catch {}
}

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
