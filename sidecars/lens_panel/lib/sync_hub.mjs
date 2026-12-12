/**
 * Built-in zero-dependency Self-Hosted HTTP Blob Store (`agy-lens sync-hub`).
 *
 * Implements Codex P1-8 hardening:
 * - Binds `127.0.0.1` by default (never exposes unauthenticated LAN port silently).
 * - Enforces streamed byte-limit counter (4 MiB hard cap, ignoring untrusted Content-Length).
 * - Enforces per-request timeout & in-flight concurrency cap.
 * - Constant-time Bearer token validation (`timingSafeEqual` over SHA-256 digest).
 * - Cursor-paginated `GET /v1/blobs?prefix=&cursor=`.
 * - Conditional `If-None-Match: *` and `If-Match: <etag>` on `PUT /v1/blobs/<key>`.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createFsBlobStore } from './sync_store_fs.mjs';
import {
  MAX_STORE_BLOB_BYTES,
  SyncConflictError,
  SyncNotFoundError,
  validateBlobKey,
} from './sync_store.mjs';
import { enforcePrivatePermissions } from './sync_crypto.mjs';

const PAGE_SIZE = 500;
const MAX_CONCURRENT_REQUESTS = 32;
const REQUEST_TIMEOUT_MS = 20_000;

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const da = createHash('sha256').update(a, 'utf-8').digest();
  const db = createHash('sha256').update(b, 'utf-8').digest();
  return timingSafeEqual(da, db);
}

function readStreamBounded(req, maxBytes = MAX_STORE_BLOB_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        const err = new Error(`Payload exceeds ${maxBytes} bytes`);
        err.statusCode = 413;
        rejectPromise(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks, total));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj), 'utf-8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export async function startSyncHubServer({
  host = '127.0.0.1',
  port = 4329,
  dataDir,
  token,
  maxBlobBytes = MAX_STORE_BLOB_BYTES,
} = {}) {
  if (!dataDir) throw new Error('sync-hub requires --dir <dataDir>');
  if (!token || String(token).length < 16) {
    throw new Error('sync-hub requires a Bearer token of at least 16 characters');
  }
  const resolvedDir = resolve(dataDir);
  mkdirSync(resolvedDir, { recursive: true });
  enforcePrivatePermissions(resolvedDir, { isDir: true });

  const fsStore = createFsBlobStore({ rootPath: resolvedDir });
  let inFlight = 0;
  // Serialize conditional PUT and DELETE checks per key in-process
  const keyLocks = new Map();
  function withKeyLock(key, fn) {
    const prev = keyLocks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {}).finally(() => {
      if (keyLocks.get(key) === tail) keyLocks.delete(key);
    });
    keyLocks.set(key, tail);
    return next;
  }

  const server = createServer(async (req, res) => {
    if (inFlight >= MAX_CONCURRENT_REQUESTS) {
      sendJson(res, 503, { error: 'Too many concurrent requests' }, { 'Retry-After': '1' });
      return;
    }
    inFlight++;
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      try {
        res.writeHead(408);
        res.end();
      } catch {
        // ignore
      }
      req.destroy();
    });

    try {
      const auth = String(req.headers.authorization || '');
      const m = auth.match(/^Bearer\s+(.+)$/i);
      if (!m || !safeTokenEqual(m[1].trim(), token)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      const url = new URL(req.url || '/', `http://${host}:${port}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (method === 'GET' && pathname === '/v1/health') {
        sendJson(res, 200, { ok: true, service: 'agy-lens-sync-hub', version: 2 });
        return;
      }

      if (method === 'GET' && pathname === '/v1/blobs') {
        const prefix = url.searchParams.get('prefix') || '';
        const cursor = Number(url.searchParams.get('cursor') || 0);
        const startIdx = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
        const listed = await fsStore.list(prefix);
        const slice = listed.items.slice(startIdx, startIdx + PAGE_SIZE);
        const nextCursor = startIdx + PAGE_SIZE < listed.items.length ? String(startIdx + PAGE_SIZE) : null;
        sendJson(res, 200, { items: slice, nextCursor, truncated: listed.truncated, warnings: listed.warnings });
        return;
      }

      if (pathname.startsWith('/v1/blobs/')) {
        let rawKey;
        try {
          rawKey = pathname
            .slice('/v1/blobs/'.length)
            .split('/')
            .map((s) => decodeURIComponent(s))
            .join('/');
        } catch {
          sendJson(res, 400, { error: 'Invalid URL encoding in key' });
          return;
        }
        let key;
        try {
          key = validateBlobKey(rawKey);
        } catch (err) {
          sendJson(res, 400, { error: err.message });
          return;
        }

        if (method === 'GET') {
          try {
            const obj = await fsStore.get(key);
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(obj.data.length),
              ETag: `"${obj.etag}"`,
              'Cache-Control': 'no-store',
            });
            res.end(obj.data);
          } catch (err) {
            if (err instanceof SyncNotFoundError) {
              sendJson(res, 404, { error: 'Not found' });
            } else {
              throw err;
            }
          }
          return;
        }

        if (method === 'PUT') {
          const cl = Number(req.headers['content-length']);
          if (Number.isFinite(cl) && cl > maxBlobBytes) {
            req.resume(); // drain cleanly so HTTP client reads 413 instead of TCP RST
            sendJson(res, 413, { error: `Payload exceeds ${maxBlobBytes} bytes` });
            return;
          }
          let body;
          try {
            body = await readStreamBounded(req, maxBlobBytes);
          } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message }, { Connection: 'close' });
            return;
          }
          const ifNoneMatch = req.headers['if-none-match'];
          const ifMatch = req.headers['if-match'];
          try {
            const putRes = await withKeyLock(key, async () => {
              if (ifMatch) {
                const expected = String(ifMatch).replace(/^W\//, '').replace(/^"|"$/g, '');
                let cur;
                try {
                  cur = await fsStore.get(key);
                } catch (e) {
                  if (e instanceof SyncNotFoundError) {
                    throw new SyncConflictError('If-Match target does not exist');
                  }
                  throw e;
                }
                if (cur.etag !== expected) {
                  throw new SyncConflictError('If-Match ETag mismatch');
                }
              }
              return fsStore.put(key, body, { ifNoneMatch: ifNoneMatch === '*' ? '*' : undefined });
            });
            sendJson(res, 200, { ok: true, etag: putRes.etag, size: putRes.size }, { ETag: `"${putRes.etag}"` });
          } catch (err) {
            if (err instanceof SyncConflictError) {
              sendJson(res, 412, { error: err.message });
            } else {
              throw err;
            }
          }
          return;
        }

        if (method === 'DELETE') {
          const ifMatch = req.headers['if-match']?.replace(/^"|"$/g, '');
          const delRes = await withKeyLock(key, () => fsStore.delete(key, { ifMatch }));
          sendJson(res, 200, { ok: true, deleted: delRes.deleted });
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err?.status || 500, { error: err?.message || 'Internal error' });
      }
    } finally {
      inFlight--;
    }
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, host, () => {
      server.removeListener('error', rejectPromise);
      resolvePromise();
    });
  });
  const addr = server.address();
  return {
    server,
    host: addr.address,
    port: addr.port,
    url: `http://${addr.address === '::' ? '127.0.0.1' : addr.address}:${addr.port}`,
    close: () =>
      new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      }),
  };
}
