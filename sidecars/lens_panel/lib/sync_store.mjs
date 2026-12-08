/**
 * Unified SyncBlobStore contract, typed errors, explicit backend capabilities,
 * destination-binding fingerprint, redirect-rejecting fetch helper, and store factory.
 */
import { MAX_ENCRYPTED_BLOB_BYTES, redactSecrets } from './sync_crypto.mjs';

export const MAX_STORE_BLOB_BYTES = MAX_ENCRYPTED_BLOB_BYTES; // 4 MiB
export const DEFAULT_HTTP_TIMEOUT_MS = 25_000;

export class SyncStoreError extends Error {
  constructor(message, { code = 'SYNC_STORE_ERROR', status = null, retryable = false, cause = null } = {}) {
    super(redactSecrets(message));
    this.name = 'SyncStoreError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    if (cause) this.cause = cause;
  }
}

export class SyncNotFoundError extends SyncStoreError {
  constructor(message = 'Object not found', opts = {}) {
    super(message, { code: 'SYNC_NOT_FOUND', status: 404, retryable: false, ...opts });
    this.name = 'SyncNotFoundError';
  }
}

export class SyncConflictError extends SyncStoreError {
  constructor(message = 'Precondition / revision conflict', opts = {}) {
    super(message, { code: 'SYNC_CONFLICT', status: 412, retryable: true, ...opts });
    this.name = 'SyncConflictError';
  }
}

export class SyncAuthError extends SyncStoreError {
  constructor(message = 'Authentication or permission failed', opts = {}) {
    super(message, { code: 'SYNC_AUTH_ERROR', status: 401, retryable: false, ...opts });
    this.name = 'SyncAuthError';
  }
}

export class SyncRateLimitError extends SyncStoreError {
  constructor(message = 'Backend rate limit exceeded', { retryAfterMs = 5000, ...opts } = {}) {
    super(message, { code: 'SYNC_RATE_LIMIT', status: 429, retryable: true, ...opts });
    this.name = 'SyncRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

export class SyncForkError extends SyncStoreError {
  constructor(message = 'Conflicting writer generation (fork) detected', opts = {}) {
    super(message, { code: 'SYNC_FORK', status: 409, retryable: false, ...opts });
    this.name = 'SyncForkError';
  }
}

export class SyncReadOnlyError extends SyncStoreError {
  constructor(message = 'Operation blocked because AGY Lens is running in read-only mode', opts = {}) {
    super(message, { code: 'SYNC_READ_ONLY', status: 403, retryable: false, ...opts });
    this.name = 'SyncReadOnlyError';
  }
}

const SAFE_KEY_RE = /^[a-zA-Z0-9._/-]+$/;

export function validateBlobKey(rawKey) {
  const key = String(rawKey || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!key || key.length > 320 || !SAFE_KEY_RE.test(key)) {
    throw new SyncStoreError(`Invalid sync object key: "${key}"`, { code: 'INVALID_KEY' });
  }
  const segs = key.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') {
      throw new SyncStoreError(`Unsafe sync object key segment in "${key}"`, { code: 'INVALID_KEY' });
    }
  }
  return key;
}

export function normalizePrefix(rawPrefix) {
  const cleaned = String(rawPrefix || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  return validateBlobKey(cleaned);
}

export function isLoopbackHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

/**
 * Validate remote backend URL:
 * - Rejects embedded username/password (userinfo)
 * - Requires https:// unless pointing explicitly to loopback (127.0.0.1 / ::1 / localhost)
 */
export function validateRemoteUrl(rawUrl, { allowLoopbackHttp = true } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new SyncStoreError('Invalid remote URL', { code: 'INVALID_URL' });
  }
  if (u.username || u.password) {
    throw new SyncStoreError('Embedded credentials in URL are not allowed; use auth fields instead', {
      code: 'INVALID_URL',
    });
  }
  const isHttps = u.protocol === 'https:';
  const isLoopHttp = allowLoopbackHttp && u.protocol === 'http:' && isLoopbackHostname(u.hostname);
  if (!isHttps && !isLoopHttp) {
    throw new SyncStoreError(
      `Remote URL must use https:// (got ${u.protocol} for ${u.hostname})`,
      { code: 'INSECURE_URL' }
    );
  }
  return u;
}

/**
 * Compute normalized destination binding key for storeAuth credentials.
 * Changing backend type, origin, bucket, repo, or root path produces a different key,
 * invalidating saved secrets so they can never be sent to an altered destination.
 */
export function computeDestinationBinding(storeConfig) {
  const cfg = storeConfig || {};
  const type = String(cfg.type || '').trim().toLowerCase();
  const pref = cfg.prefix ? normalizePrefix(cfg.prefix) : '';
  if (type === 'fs') {
    return `fs:${String(cfg.rootPath || '').trim()}|${pref}`;
  }
  if (type === 'github') {
    let apiOrigin = 'https://api.github.com';
    if (cfg.apiBase) {
      try {
        apiOrigin = new URL(String(cfg.apiBase).trim()).origin.toLowerCase();
      } catch {
        apiOrigin = String(cfg.apiBase).trim().toLowerCase();
      }
    }
    const branch = String(cfg.branch || 'agy-lens-sync').trim();
    return `github:${apiOrigin}/${String(cfg.owner || '').trim().toLowerCase()}/${String(cfg.repo || '').trim().toLowerCase()}@${branch}|${pref}`;
  }
  if (type === 's3') {
    let origin = '';
    try {
      origin = new URL(String(cfg.endpoint || '').trim()).origin.toLowerCase();
    } catch {
      origin = String(cfg.endpoint || '').trim().toLowerCase();
    }
    return `s3:${origin}/${String(cfg.bucket || '').trim()}|${pref}`;
  }
  if (type === 'webdav') {
    let base = '';
    try {
      const u = new URL(String(cfg.url || '').trim());
      base = `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
    } catch {
      base = String(cfg.url || '').trim().toLowerCase();
    }
    return `webdav:${base}|${pref}`;
  }
  if (type === 'http') {
    let base = '';
    try {
      const u = new URL(String(cfg.url || '').trim());
      base = `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
    } catch {
      base = String(cfg.url || '').trim().toLowerCase();
    }
    return `http:${base}|${pref}`;
  }
  return `unknown:${type}`;
}

/**
 * Read a fetch Response body with a strict streamed byte cap (never trusting Content-Length).
 */
export async function readResponseBufferBounded(res, maxBytes = MAX_STORE_BLOB_BYTES) {
  if (!res.body) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new SyncStoreError(`Remote response exceeds ${maxBytes} byte cap`, { code: 'BLOB_TOO_LARGE' });
    }
    return Buffer.from(ab);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new SyncStoreError(`Remote response exceeds ${maxBytes} byte cap`, { code: 'BLOB_TOO_LARGE' });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

const IDEMPOTENT_HTTP_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'PROPFIND', 'OPTIONS']);
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_WAIT_MS = 10_000;

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function drainResponseBody(res) {
  try {
    res?.body?.cancel?.().catch(() => {});
  } catch {
    // ignore
  }
}

/**
 * Hardened fetch wrapper for remote sync stores:
 * - Rejects ALL HTTP 3xx redirects so saved auth headers are never forwarded across origins
 * - Enforces fresh per-attempt request deadline via AbortSignal.timeout
 * - Automatic exponential backoff + jitter retries strictly gated on `idempotent === true`
 * - Respects `Retry-After` (returning immediately if server mandates >10s wait)
 * - Redacts secrets in thrown errors
 */
export async function safeSyncFetch(
  url,
  {
    method = 'GET',
    headers = {},
    body = undefined,
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    extraSecrets = [],
    maxRetries = 2,
    idempotent = undefined,
    retryOnServerErrors = true,
  } = {}
) {
  const upperMethod = String(method || 'GET').toUpperCase();
  const isIdempotent = typeof idempotent === 'boolean' ? idempotent : IDEMPOTENT_HTTP_METHODS.has(upperMethod);
  const attempts = isIdempotent ? Math.max(0, Number(maxRetries) || 0) + 1 : 1;

  // Materialize body once so retries never attempt to re-read a consumed stream
  let bufferedBody = body;
  if (body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    bufferedBody = Buffer.from(body);
  }

  for (let attempt = 0; attempt < attempts; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: upperMethod,
        headers,
        body: bufferedBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (isIdempotent && attempt + 1 < attempts) {
        const delay = Math.min(MAX_RETRY_WAIT_MS, 400 * 2 ** attempt + Math.floor(Math.random() * 250));
        await sleepMs(delay);
        continue;
      }
      throw new SyncStoreError(`Network request failed: ${redactSecrets(err?.message || err, extraSecrets)}`, {
        code: 'SYNC_NETWORK_ERROR',
        retryable: true,
        cause: err,
      });
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') || '';
      drainResponseBody(res);
      throw new SyncStoreError(
        `Blocked HTTP ${res.status} redirect to ${redactSecrets(loc, extraSecrets)} (redirects are disallowed on authenticated sync requests)`,
        { code: 'SYNC_REDIRECT_BLOCKED', status: res.status, retryable: false }
      );
    }

    if (
      isIdempotent &&
      retryOnServerErrors &&
      RETRYABLE_HTTP_STATUSES.has(res.status) &&
      attempt + 1 < attempts
    ) {
      const retryAfterHeader = res.headers.get('retry-after');
      if (retryAfterHeader) {
        const mandatedMs = parseRetryAfterMs(retryAfterHeader, 0);
        // Never hammer earlier than a server-mandated long Retry-After; surface rate-limit instead
        if (mandatedMs > MAX_RETRY_WAIT_MS) {
          return res;
        }
        drainResponseBody(res);
        await sleepMs(Math.max(250, mandatedMs));
        continue;
      }
      drainResponseBody(res);
      const delay = Math.min(MAX_RETRY_WAIT_MS, 450 * 2 ** attempt + Math.floor(Math.random() * 250));
      await sleepMs(delay);
      continue;
    }

    return res;
  }
}

/**
 * Bounded-concurrency async map with fail-fast abort and clean drain of in-flight workers.
 */
export async function runWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const results = new Array(list.length);
  let nextIdx = 0;
  let firstErr = null;

  async function runWorker() {
    while (!firstErr) {
      const idx = nextIdx++;
      if (idx >= list.length) break;
      try {
        results[idx] = await worker(list[idx], idx);
      } catch (err) {
        if (!firstErr) firstErr = err;
        break;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (firstErr) throw firstErr;
  return results;
}

export function parseRetryAfterMs(headerVal, fallbackMs = 5000) {
  if (!headerVal) return fallbackMs;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(120_000, Math.max(500, Math.round(secs * 1000)));
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.min(120_000, Math.max(500, dateMs - Date.now()));
  }
  return fallbackMs;
}
