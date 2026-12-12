/**
 * Generic RFC 4918 WebDAV Blob Store (`webdav` backend:
 * 坚果云 Jianguoyun, InfiniCLOUD, Nextcloud, Alist, rclone serve webdav, Generic WebDAV).
 *
 * Implements Codex P1-7 fixes:
 * - Bounded namespace-aware XML parser inspecting per-`<response>` and per-`<propstat>` HTTP status codes
 *   inside `207 Multi-Status`.
 * - Constrains resolved `<href>` values strictly to configured origin & base path (ignoring out-of-scope entries).
 * - Handles `MKCOL 405` by verifying via `PROPFIND Depth: 0` whether path is an existing collection
 *   vs a conflicting file (throwing SyncConflictError if a file occupies the intended directory).
 * - Uses `Depth: 1` bounded directory traversal (respecting Jianguoyun listing caps and 600 req/min limit
 *   with automatic `429`/`503` backoff & per-call request budget).
 * - Supports Basic Auth (username + app password) and optional Bearer token.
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
  runWithConcurrency,
  safeSyncFetch,
  validateBlobKey,
  validateRemoteUrl,
} from './sync_store.mjs';
import { redactSecrets } from './sync_crypto.mjs';

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:">
  <D:prop>
    <D:resourcetype/>
    <D:getcontentlength/>
    <D:getetag/>
    <D:getlastmodified/>
  </D:prop>
</D:propfind>`;

function unescapeXml(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractTag(xml, localName) {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localName}>`,
    'i'
  );
  const m = xml.match(re);
  return m ? unescapeXml(m[1]) : null;
}

function parseHttpStatusCode(statusLine) {
  const m = String(statusLine || '').match(/HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
  return m ? Number(m[1]) : 0;
}

function parseMultiStatusXml(xmlText) {
  if (!/<(?:[A-Za-z0-9_-]+:)?multistatus\b/i.test(xmlText)) {
    throw new SyncStoreError('Malformed WebDAV 207 XML response (missing multistatus)', {
      code: 'MALFORMED_XML',
    });
  }
  const entries = [];
  const respRe = /<(?:[A-Za-z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi;
  let m;
  while ((m = respRe.exec(xmlText)) !== null) {
    const block = m[1];
    const hrefRaw = extractTag(block, 'href');
    if (!hrefRaw) continue;

    // Check top-level response status if present
    const propstatRe = /<(?:[A-Za-z0-9_-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?propstat>/gi;
    let pm;
    let foundOkProp = false;
    let isCollection = false;
    let size = 0;
    let etag = '';
    let mtimeMs = 0;
    let errorStatus = 0;

    while ((pm = propstatRe.exec(block)) !== null) {
      const pBlock = pm[1];
      const stCode = parseHttpStatusCode(extractTag(pBlock, 'status'));
      if (stCode >= 200 && stCode < 300) {
        foundOkProp = true;
        const rtype = extractTag(pBlock, 'resourcetype') || '';
        if (/<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(rtype)) {
          isCollection = true;
        }
        const lenStr = extractTag(pBlock, 'getcontentlength');
        if (lenStr != null && lenStr.trim() !== '') {
          const n = Number(lenStr.trim());
          if (Number.isFinite(n)) size = n;
        }
        const et = extractTag(pBlock, 'getetag');
        if (et) etag = et.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
        const lm = extractTag(pBlock, 'getlastmodified');
        if (lm) {
          const parsed = Date.parse(lm.trim());
          if (Number.isFinite(parsed)) mtimeMs = parsed;
        }
      } else if (stCode >= 400 && !errorStatus) {
        errorStatus = stCode;
      }
    }

    if (!foundOkProp) {
      const respStatus = parseHttpStatusCode(extractTag(block, 'status'));
      if (respStatus >= 400 || errorStatus >= 400) {
        continue; // Per-resource failure (e.g. 404/403 on a sub-entry); skip cleanly
      }
    }

    entries.push({
      hrefRaw: hrefRaw.trim(),
      isCollection,
      size,
      etag,
      mtimeMs,
    });
  }
  return entries;
}

function encodeWebDavRelPath(relPath) {
  return relPath
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');
}

function decodePathSafe(rawPath) {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

export function createWebDavBlobStore(storeConfig = {}, storeAuth = {}) {
  const baseUrl = validateRemoteUrl(String(storeConfig.url || '').trim(), { allowLoopbackHttp: true });
  const basePathNorm = baseUrl.pathname.replace(/\/+$/, '');
  const prefix = normalizePrefix(storeConfig.prefix || '');
  const username = String(storeAuth.username || '').trim();
  const password = String(storeAuth.password || '').trim();
  const bearerToken = String(storeAuth.token || '').trim();

  if (!bearerToken && (!username || !password)) {
    throw new SyncAuthError('WebDAV username + password (or bearer token) is required');
  }

  const extraSecrets = [password, bearerToken].filter(Boolean);
  const authHeader = bearerToken
    ? `Bearer ${bearerToken}`
    : `Basic ${Buffer.from(`${username}:${password}`, 'utf-8').toString('base64')}`;

  const capabilities = Object.freeze({
    completeListing: false, // Jianguoyun & some WebDAV servers cap directory listings
    conditionalCreate: false,
    conditionalUpdate: false,
    readAfterWrite: true,
    supportsDelete: true,
    useImmutableGens: false,
    supportsBatchPut: false,
    readConcurrency: 3,
    writeConcurrency: 2, // conservative for Jianguoyun 600 req/min & InfiniCLOUD limits
    maxBlobBytes: MAX_STORE_BLOB_BYTES,
  });

  // Track created directories & deduplicate in-flight MKCOL promises across concurrent writes
  const knownDirs = new Set();
  const pendingDirs = new Map();

  function fullRelKey(rawKey) {
    const key = validateBlobKey(rawKey);
    return prefix ? `${prefix}/${key}` : key;
  }

  function buildUrlForRelPath(relPath, { trailingSlash = false } = {}) {
    const encoded = relPath ? encodeWebDavRelPath(relPath) : '';
    const joined = encoded ? `${basePathNorm}/${encoded}` : `${basePathNorm}`;
    const finalPath = trailingSlash ? `${joined.replace(/\/+$/, '')}/` : joined || '/';
    return `${baseUrl.origin}${finalPath}`;
  }

  /**
   * Resolve a `<href>` returned in PROPFIND against baseUrl, constraining strictly
   * to the configured origin and base path (+ optional prefix).
   */
  function resolveHrefToRelKey(hrefRaw) {
    let resolved;
    try {
      resolved = new URL(hrefRaw, `${baseUrl.origin}${basePathNorm}/`);
    } catch {
      return null;
    }
    if (resolved.origin.toLowerCase() !== baseUrl.origin.toLowerCase()) {
      return null; // Reject cross-origin href
    }
    const decodedPath = decodePathSafe(resolved.pathname).replace(/\/+$/, '');
    const decodedBase = decodePathSafe(basePathNorm).replace(/\/+$/, '');
    const expectedBase = prefix ? `${decodedBase}/${prefix}` : decodedBase;
    if (decodedPath === expectedBase) return ''; // root itself
    if (!decodedPath.startsWith(`${expectedBase}/`)) {
      return null; // Outside configured basePath/prefix
    }
    return decodedPath.slice(expectedBase.length + 1);
  }

  async function davFetch(url, opts = {}) {
    const headers = {
      Authorization: authHeader,
      'User-Agent': 'agy-lens-sync/2',
      ...(opts.headers || {}),
    };
    return safeSyncFetch(url, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      timeoutMs: opts.timeoutMs,
      extraSecrets,
      maxRetries: 2,
      idempotent: opts.idempotent !== undefined ? opts.idempotent : true,
      allowRedirectStatus: Boolean(opts.allowRedirectStatus),
    });
  }

  async function classifyDavError(res, context) {
    let text = '';
    try {
      const buf = await readResponseBufferBounded(res, 32 * 1024);
      text = redactSecrets(buf.toString('utf-8'), extraSecrets);
    } catch {
      // ignore
    }
    const status = res.status;
    if (status === 401 || status === 403) {
      throw new SyncAuthError(`WebDAV authentication/permission failed (${context}): HTTP ${status}`, { status });
    }
    if (status === 404) {
      throw new SyncNotFoundError(`WebDAV resource not found (${context})`, { status });
    }
    if (status === 409 || status === 412) {
      throw new SyncConflictError(`WebDAV conflict (${context}): HTTP ${status}`, { status });
    }
    if (status === 429 || status === 503) {
      throw new SyncRateLimitError(`WebDAV rate limited (${context}): HTTP ${status}`, {
        status,
        retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after'), 5000),
      });
    }
    throw new SyncStoreError(`WebDAV HTTP ${status} (${context}): ${text.slice(0, 240)}`, {
      status,
      retryable: status >= 500,
    });
  }

  async function isCollectionAt(relDir) {
    const url = buildUrlForRelPath(relDir, { trailingSlash: true });
    const res = await davFetch(url, {
      method: 'PROPFIND',
      headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
    if (res.status === 207) {
      const xml = (await readResponseBufferBounded(res, 256 * 1024)).toString('utf-8');
      const entries = parseMultiStatusXml(xml);
      return entries.some((e) => e.isCollection);
    }
    await drainResponseBody(res);
    return false;
  }

  async function ensureSingleCollection(cur) {
    if (knownDirs.has(cur)) return;
    const inflight = pendingDirs.get(cur);
    if (inflight) return inflight;
    const p = (async () => {
      const url = buildUrlForRelPath(cur, { trailingSlash: true });
      const res = await davFetch(url, { method: 'MKCOL', idempotent: true, allowRedirectStatus: true });
      if (res.status === 201 || res.status === 200 || res.status === 204) {
        await drainResponseBody(res);
        knownDirs.add(cur);
        return;
      }
      if (res.status === 405 || res.status === 301 || res.status === 302) {
        // Codex P1-7: verify via PROPFIND Depth: 0 that path is actually a collection, not a file!
        await drainResponseBody(res);
        const okCol = await isCollectionAt(cur);
        if (!okCol) {
          throw new SyncConflictError(`WebDAV path "${cur}" exists as a file, not a directory (MKCOL 405)`);
        }
        knownDirs.add(cur);
        return;
      }
      await classifyDavError(res, `MKCOL ${cur}`);
    })();
    pendingDirs.set(cur, p);
    try {
      await p;
    } finally {
      // Always evict (including on rejection!) so a transient error never poisons the cache
      pendingDirs.delete(cur);
    }
  }

  async function ensureCollection(relDir) {
    if (!relDir || knownDirs.has(relDir)) return;
    const segs = relDir.split('/').filter(Boolean);
    let cur = '';
    for (const seg of segs) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (knownDirs.has(cur)) continue;
      await ensureSingleCollection(cur);
    }
  }

  return {
    type: 'webdav',
    capabilities,
    describeDestination() {
      return `${baseUrl.origin}${basePathNorm}${prefix ? `/${prefix}` : ''}`;
    },

    async list(keyPrefix = '') {
      const subPrefix = keyPrefix ? normalizePrefix(keyPrefix) : '';
      const startRel = prefix && subPrefix ? `${prefix}/${subPrefix}` : prefix || subPrefix;
      const items = [];
      const warnings = [];
      const visited = new Set();
      const queue = [{ rel: startRel, depth: 0 }];
      const MAX_REQUESTS = 40;
      let reqCount = 0;
      let truncated = false;

      while (queue.length > 0) {
        const batch = [];
        while (queue.length > 0 && batch.length < 2) {
          const cur = queue.shift();
          if (visited.has(cur.rel) || cur.depth > 5) continue;
          if (reqCount >= MAX_REQUESTS) {
            truncated = true;
            warnings.push(`WebDAV directory walk hit request budget (${MAX_REQUESTS})`);
            queue.length = 0;
            break;
          }
          visited.add(cur.rel);
          reqCount++;
          batch.push(cur);
        }
        if (batch.length === 0) break;

        await runWithConcurrency(batch, 2, async (cur) => {
          const url = buildUrlForRelPath(cur.rel, { trailingSlash: true });
          const res = await davFetch(url, {
            method: 'PROPFIND',
            headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
            body: PROPFIND_BODY,
          });
          if (res.status === 404) return drainResponseBody(res);
          if (res.status !== 207) {
            await classifyDavError(res, `PROPFIND ${cur.rel || '/'}`);
          }
          const xml = (await readResponseBufferBounded(res, 2 * 1024 * 1024)).toString('utf-8');
          const entries = parseMultiStatusXml(xml);
          for (const ent of entries) {
            const relKey = resolveHrefToRelKey(ent.hrefRaw);
            if (relKey === null) continue;
            const fullRel = prefix ? (relKey ? `${prefix}/${relKey}` : prefix) : relKey;
            if (fullRel === cur.rel) continue; // skip directory self-entry
            if (ent.isCollection) {
              if (!visited.has(fullRel)) {
                queue.push({ rel: fullRel, depth: cur.depth + 1 });
              }
            } else if (relKey) {
              items.push({
                key: relKey,
                size: ent.size,
                etag: ent.etag,
                mtimeMs: ent.mtimeMs,
              });
            }
          }
        });
      }

      items.sort((a, b) => a.key.localeCompare(b.key));
      return { items, warnings, truncated };
    },

    async get(rawKey) {
      const rel = fullRelKey(rawKey);
      const url = buildUrlForRelPath(rel, { trailingSlash: false });
      const res = await davFetch(url, { method: 'GET' });
      if (res.status === 404) {
        await drainResponseBody(res);
        throw new SyncNotFoundError(`Not found: ${rawKey}`);
      }
      if (res.status !== 200) await classifyDavError(res, `GET ${rawKey}`);
      const data = await readResponseBufferBounded(res, MAX_STORE_BLOB_BYTES);
      const etag = (res.headers.get('etag') || '').replace(/^W\//, '').replace(/^"|"$/g, '');
      return { data, etag, size: data.length };
    },

    async put(rawKey, dataBuf, opts = {}) {
      const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
      if (buf.length > MAX_STORE_BLOB_BYTES) {
        throw new SyncStoreError(`Blob exceeds ${MAX_STORE_BLOB_BYTES} bytes`, { code: 'BLOB_TOO_LARGE' });
      }
      const rel = fullRelKey(rawKey);
      const slashIdx = rel.lastIndexOf('/');
      if (slashIdx > 0) {
        await ensureCollection(rel.slice(0, slashIdx));
      }
      const url = buildUrlForRelPath(rel, { trailingSlash: false });
      const headers = { 'Content-Type': 'application/octet-stream' };
      if (opts.ifNoneMatch === '*') {
        // Best-effort existence check since not all WebDAV servers enforce If-None-Match on PUT
        const headRes = await davFetch(url, { method: 'HEAD' });
        if (headRes.status >= 200 && headRes.status < 300) {
          throw new SyncConflictError(`WebDAV object already exists: ${rawKey}`);
        }
        headers['If-None-Match'] = '*';
      } else if (opts.ifMatch) {
        headers['If-Match'] = `"${String(opts.ifMatch).replace(/^"|"$/g, '')}"`;
      }
      const res = await davFetch(url, { method: 'PUT', headers, body: buf, idempotent: !opts.noRetry });
      if (res.status === 412 || res.status === 409) {
        await drainResponseBody(res);
        throw new SyncConflictError(`WebDAV conflict on PUT ${rawKey}`);
      }
      if (res.status < 200 || res.status >= 300) {
        await classifyDavError(res, `PUT ${rawKey}`);
      }
      const etag = (res.headers.get('etag') || '').replace(/^W\//, '').replace(/^"|"$/g, '');
      await drainResponseBody(res);
      return { etag, size: buf.length };
    },

    async delete(rawKey) {
      const rel = fullRelKey(rawKey);
      const url = buildUrlForRelPath(rel, { trailingSlash: false });
      const res = await davFetch(url, { method: 'DELETE' });
      if (res.status === 404) {
        await drainResponseBody(res);
        return { deleted: false };
      }
      if (res.status < 200 || res.status >= 300) {
        await classifyDavError(res, `DELETE ${rawKey}`);
      }
      await drainResponseBody(res);
      return { deleted: true };
    },

    async testConnection() {
      const started = Date.now();
      // Verify root auth first
      const rootUrl = buildUrlForRelPath('', { trailingSlash: true });
      const rootRes = await davFetch(rootUrl, {
        method: 'PROPFIND',
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      });
      if (rootRes.status !== 207 && rootRes.status !== 200) {
        await classifyDavError(rootRes, 'PROPFIND root');
      }
      if (prefix) {
        await ensureCollection(prefix);
      }
      await drainResponseBody(rootRes);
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
