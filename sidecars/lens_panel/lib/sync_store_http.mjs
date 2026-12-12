/**
 * Generic HTTP Blob Store client (`http` backend: built-in `agy-lens sync-hub`,
 * Cloudflare Worker + R2, or any 4-endpoint REST blob server).
 *
 * Protocol:
 * - GET    /v1/health
 * - GET    /v1/blobs?prefix=<p>&cursor=<c>  -> { items: [{ key, size, etag, mtimeMs }], nextCursor? }
 * - GET    /v1/blobs/<key>                  -> binary body + ETag
 * - PUT    /v1/blobs/<key>                  -> binary body, optional If-None-Match: * / If-Match: <etag>
 * - DELETE /v1/blobs/<key>
 */
import {
  MAX_STORE_BLOB_BYTES,
  SyncAuthError,
  SyncConflictError,
  SyncNotFoundError,
  SyncRateLimitError,
  SyncStoreError,
  normalizePrefix,
  parseRetryAfterMs,
  drainResponseBody,
  readResponseBufferBounded,
  safeSyncFetch,
  validateBlobKey,
  validateRemoteUrl,
} from './sync_store.mjs';
import { redactSecrets } from './sync_crypto.mjs';

function encodeKeyPath(key) {
  return key
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
}

export function createHttpBlobStore(storeConfig = {}, storeAuth = {}) {
  const baseUrl = validateRemoteUrl(String(storeConfig.url || '').trim(), { allowLoopbackHttp: true });
  const baseStr = `${baseUrl.origin}${baseUrl.pathname.replace(/\/+$/, '')}`;
  const prefix = normalizePrefix(storeConfig.prefix || '');
  const token = String(storeAuth.token || '').trim();
  const extraSecrets = token ? [token] : [];

  const capabilities = Object.freeze({
    completeListing: true,
    conditionalCreate: true,
    conditionalUpdate: true,
    readAfterWrite: true,
    supportsDelete: true,
    useImmutableGens: false,
    supportsBatchPut: false,
    readConcurrency: 6,
    writeConcurrency: 6,
    maxBlobBytes: MAX_STORE_BLOB_BYTES,
  });

  function fullKeyPath(rawKey) {
    const key = validateBlobKey(rawKey);
    return prefix ? `${prefix}/${key}` : key;
  }

  function stripPrefix(fullKey) {
    if (!prefix) return fullKey;
    if (fullKey.startsWith(`${prefix}/`)) return fullKey.slice(prefix.length + 1);
    return null;
  }

  function headers(extra = {}) {
    const h = { 'User-Agent': 'agy-lens-sync/2', ...extra };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  async function classifyError(res, context) {
    let text = '';
    try {
      text = redactSecrets((await readResponseBufferBounded(res, 32 * 1024)).toString('utf-8'), extraSecrets);
    } catch {
      // ignore
    }
    const status = res.status;
    if (status === 401 || status === 403) {
      throw new SyncAuthError(`HTTP sync store authentication failed (${context}): HTTP ${status}`, { status });
    }
    if (status === 404) {
      throw new SyncNotFoundError(`HTTP sync object not found (${context})`, { status });
    }
    if (status === 409 || status === 412) {
      throw new SyncConflictError(`HTTP sync conflict (${context}): ${text}`, { status });
    }
    if (status === 429 || status === 503) {
      throw new SyncRateLimitError(`HTTP sync rate limited (${context})`, {
        status,
        retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after'), 4000),
      });
    }
    throw new SyncStoreError(`HTTP sync error ${status} (${context}): ${text.slice(0, 240)}`, {
      status,
      retryable: status >= 500,
    });
  }

  return {
    type: 'http',
    capabilities,
    describeDestination() {
      return `${baseStr}${prefix ? ` (${prefix})` : ''}`;
    },

    async list(keyPrefix = '') {
      const subPrefix = keyPrefix ? normalizePrefix(keyPrefix) : '';
      const fullPrefix = prefix && subPrefix ? `${prefix}/${subPrefix}` : prefix || subPrefix;
      const items = [];
      const warnings = new Set();
      const cursors = new Set();
      let cursor = '';
      let pages = 0;
      const MAX_PAGES = 50;

      while (pages < MAX_PAGES) {
        pages++;
        const qs = new URLSearchParams();
        if (fullPrefix) qs.set('prefix', fullPrefix);
        if (cursor) qs.set('cursor', cursor);
        const url = `${baseStr}/v1/blobs${qs.toString() ? `?${qs.toString()}` : ''}`;
        const res = await safeSyncFetch(url, { operation: 'list', headers: headers(), extraSecrets });
        if (res.status !== 200) await classifyError(res, 'list');
        const json = JSON.parse((await readResponseBufferBounded(res, 2 * 1024 * 1024)).toString('utf-8'));
        if (!Array.isArray(json?.items)) {
          throw new SyncStoreError('Malformed HTTP sync list response', { code: 'MALFORMED_RESPONSE' });
        }
        if (json.truncated || json.complete === false || json.incomplete) warnings.add('Incomplete HTTP listing');
        for (const w of json.warnings || []) warnings.add(redactSecrets(String(w), extraSecrets));
        for (const it of json.items) {
          const rel = stripPrefix(String(it.key || ''));
          if (!rel || (subPrefix && !rel.startsWith(`${subPrefix}/`))) {
            warnings.add('Unexpected HTTP listing prefix');
            continue;
          }
          items.push({
            key: rel,
            size: Number(it.size || 0),
            etag: String(it.etag || ''),
            mtimeMs: Number(it.mtimeMs || 0),
          });
        }
        if (!json.nextCursor) {
          items.sort((a, b) => a.key.localeCompare(b.key));
          return { items, warnings: [...warnings], truncated: warnings.size > 0 };
        }
        cursor = String(json.nextCursor);
        if (cursors.has(cursor)) return { items, warnings: [...warnings, 'Repeated HTTP cursor'], truncated: true };
        cursors.add(cursor);
      }
      return { items, warnings: [...warnings, 'HTTP listing hit pagination cap'], truncated: true };
    },

    async get(rawKey) {
      const fullKey = fullKeyPath(rawKey);
      const url = `${baseStr}/v1/blobs/${encodeKeyPath(fullKey)}`;
      const res = await safeSyncFetch(url, { headers: headers(), extraSecrets });
      if (res.status === 404) {
        await drainResponseBody(res);
        throw new SyncNotFoundError(`Not found: ${rawKey}`);
      }
      if (res.status !== 200) await classifyError(res, `get ${rawKey}`);
      const data = await readResponseBufferBounded(res, MAX_STORE_BLOB_BYTES);
      const etag = (res.headers.get('etag') || '').replace(/^"|"$/g, '');
      return { data, etag, size: data.length };
    },

    async put(rawKey, dataBuf, opts = {}) {
      const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
      if (buf.length > MAX_STORE_BLOB_BYTES) {
        throw new SyncStoreError(`Blob exceeds ${MAX_STORE_BLOB_BYTES} bytes`, { code: 'BLOB_TOO_LARGE' });
      }
      const fullKey = fullKeyPath(rawKey);
      const url = `${baseStr}/v1/blobs/${encodeKeyPath(fullKey)}`;
      const extra = { 'Content-Type': 'application/octet-stream' };
      if (opts.ifNoneMatch === '*') extra['If-None-Match'] = '*';
      else if (opts.ifMatch) extra['If-Match'] = `"${String(opts.ifMatch).replace(/^"|"$/g, '')}"`;
      const res = await safeSyncFetch(url, {
        method: 'PUT',
        headers: headers(extra),
        body: buf,
        extraSecrets,
      });
      if (res.status === 409 || res.status === 412) {
        await drainResponseBody(res);
        throw new SyncConflictError(`HTTP sync precondition failed for ${rawKey}`);
      }
      if (res.status < 200 || res.status >= 300) {
        await classifyError(res, `put ${rawKey}`);
      }
      const etag = (res.headers.get('etag') || '').replace(/^"|"$/g, '');
      await drainResponseBody(res);
      return { etag, size: buf.length };
    },

    async delete(rawKey, { ifMatch } = {}) {
      const fullKey = fullKeyPath(rawKey);
      const url = `${baseStr}/v1/blobs/${encodeKeyPath(fullKey)}`;
      const extra = ifMatch ? { 'If-Match': `"${String(ifMatch).replace(/^"|"$/g, '')}"` } : {};
      const res = await safeSyncFetch(url, { method: 'DELETE', headers: headers(extra), extraSecrets });
      if (res.status === 404) {
        await drainResponseBody(res);
        return { deleted: false };
      }
      if (res.status < 200 || res.status >= 300) {
        await classifyError(res, `delete ${rawKey}`);
      }
      await drainResponseBody(res);
      return { deleted: true };
    },

    async testConnection() {
      const started = Date.now();
      // Verify BOTH health and authenticated list (Codex P1-8: health alone is insufficient)
      const hRes = await safeSyncFetch(`${baseStr}/v1/health`, { headers: headers(), extraSecrets });
      if (hRes.status !== 200) await classifyError(hRes, 'health');
      await drainResponseBody(hRes);
      const listed = await this.list('');
      const hasMeta = listed.items.some((i) => i.key === 'meta.json');
      return {
        ok: true,
        latencyMs: Date.now() - started,
        objectCount: listed.items.length,
        hasMeta,
        warnings: listed.warnings,
        truncated: listed.truncated,
        capabilities,
      };
    },
  };
}
