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

await test('6. github store: raw media reads, tree listing, SHA conditional updates & round-trip', async () => {
  const files = new Map();
  let sawRawAccept = false;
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
    if (p === '/repos/me/sync-repo/git/ref/heads/agy-lens-sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: { sha: 'abc123' } }));
      return;
    }
    if (p === '/repos/me/sync-repo/git/trees/agy-lens-sync') {
      const tree = [...files.entries()].map(([path, v]) => ({ path, type: 'blob', size: v.buf.length, sha: v.sha }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tree, truncated: false }));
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
    await runTwoMachineRoundTrip(
      { type: 'github', owner: 'me', repo: 'sync-repo', branch: 'agy-lens-sync', apiBase: ghSrv.url },
      { token: 'ghp_mocktoken1234567890' }
    );
    assert.equal(sawRawAccept, true, 'GitHub store must use application/vnd.github.raw+json for blob reads');
  } finally {
    await ghSrv.close();
  }
});

for (const d of tempDirs) {
  try { rmSync(d, { recursive: true, force: true }); } catch {}
}

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
