/**
 * Unified SyncBlobStore contract, typed errors, explicit backend capabilities,
 * destination-binding fingerprint, redirect-rejecting fetch helper, and store factory.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { lookup as dnsLookup } from 'node:dns/promises';
import { MAX_ENCRYPTED_BLOB_BYTES, redactSecrets } from './sync_crypto.mjs';

export const MAX_STORE_BLOB_BYTES = MAX_ENCRYPTED_BLOB_BYTES; // 4 MiB
export const DEFAULT_HTTP_TIMEOUT_MS = 25_000;

// Count transport attempts, including retries and page requests. Nested pull/push
// calls keep individual totals while contributing to the enclosing syncNow.
const counters = new AsyncLocalStorage();

export async function withSyncOps(fn) {
  const ops = { list: 0, get: 0, head: 0, put: 0, delete: 0, bytesIn: 0, bytesOut: 0 };
  const parent = counters.getStore();
  try {
    const result = await counters.run(ops, fn);
    return { ...result, ops: { ...ops } };
  } catch (err) {
    err.ops = ops;
    throw err;
  } finally {
    if (parent) for (const key of Object.keys(ops)) parent[key] += ops[key];
  }
}

export function recordSyncOp(op, bytesOut = 0, bytesIn = 0) {
  const ops = counters.getStore();
  if (!ops) return;
  if (op) ops[op]++;
  ops.bytesOut += bytesOut;
  ops.bytesIn += bytesIn;
}

export function completeScan(listed) {
  return Array.isArray(listed?.items) && listed.truncated === false && listed.complete !== false &&
    Array.isArray(listed.warnings) && listed.warnings.length === 0;
}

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
 * Detect loopback, RFC1918 private, link-local, cloud metadata (169.254.169.254),
 * CGNAT, and IPv4-mapped IPv6 hosts so peer-imported remote configs can never cause SSRF.
 */
export function isPrivateOrMetadataHostname(hostname) {
  const raw = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return true;
  if (
    raw === 'localhost' ||
    raw.endsWith('.localhost') ||
    raw.endsWith('.local') ||
    raw.endsWith('.internal') ||
    raw === '::1' ||
    raw === '::' ||
    raw === '0:0:0:0:0:0:0:1' ||
    raw === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }

  function isPrivateIpv4Octets(a, b) {
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local & cloud metadata 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }

  // Standard dotted IPv4
  const ipv4 = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const octs = ipv4.slice(1).map(Number);
    if (octs.some((n) => n < 0 || n > 255)) return true;
    return isPrivateIpv4Octets(octs[0], octs[1]);
  }
  // Numeric integer / hex / octal IPv4 encodings (e.g. 2130706433, 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(raw)) {
    return true;
  }

  // IPv6 checks (including IPv4-mapped ::ffff:a.b.c.d and Node's normalized ::ffff:7f00:1)
  if (raw.includes(':')) {
    if (/^(fc|fd|fe[89ab])/i.test(raw)) return true;
    const mappedDot = raw.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (mappedDot) {
      return isPrivateIpv4Octets(Number(mappedDot[1]), Number(mappedDot[2]));
    }
    const mappedHex = raw.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff);
    }
    if (raw.startsWith('::ffff:')) return true;
  }
  return false;
}

/**
 * Runtime DNS verification for untrusted/peer-imported endpoints:
 * rejects any hostname whose DNS resolution returns a private, loopback, link-local, or metadata IP.
 */
export async function assertPublicRoutableHost(hostname) {
  const host = String(hostname || '').trim();
  if (isPrivateOrMetadataHostname(host)) {
    throw new SyncStoreError(`Remote host "${host}" is not publicly routable`, { code: 'SSRF_BLOCKED' });
  }
  let records;
  try {
    records = await dnsLookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new SyncStoreError(`DNS resolution failed for "${host}": ${redactSecrets(err?.message || err)}`, {
      code: 'SYNC_NETWORK_ERROR',
      retryable: true,
      cause: err,
    });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new SyncStoreError(`DNS resolution returned no addresses for "${host}"`, { code: 'SSRF_BLOCKED' });
  }
  for (const rec of records) {
    if (!rec?.address || isPrivateOrMetadataHostname(rec.address)) {
      throw new SyncStoreError(`Remote host "${host}" resolved to non-public address`, { code: 'SSRF_BLOCKED' });
    }
  }
}

const IMPORTABLE_STORE_TYPES = new Set(['s3', 'webdav', 'http', 'github']);
const SAFE_IMPORT_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const SAFE_IMPORT_GH_PART_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_IMPORT_GH_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;

/**
 * Pure static validator for peer-imported cloud remote store configurations (ZERO network I/O).
 * Rejects `fs`, non-HTTPS, URL userinfo, loopback/private/link-local/metadata IPs, and unknown fields.
 */
export function validateImportedRemoteStore(rawStore, { allowPrivateForTest = false } = {}) {
  if (!rawStore || typeof rawStore !== 'object' || Array.isArray(rawStore)) {
    throw new SyncStoreError('Invalid imported remote store configuration', { code: 'INVALID_IMPORT_STORE' });
  }
  const type = String(rawStore.type || '').trim().toLowerCase();
  if (!IMPORTABLE_STORE_TYPES.has(type)) {
    throw new SyncStoreError(`Store type "${type}" cannot be synced across devices`, { code: 'INVALID_IMPORT_STORE' });
  }
  const preset = String(rawStore.preset || type).trim().slice(0, 32);
  const prefix = rawStore.prefix ? normalizePrefix(rawStore.prefix) : '';

  function checkPublicHttpsUrl(rawUrl) {
    const u = validateRemoteUrl(rawUrl, { allowLoopbackHttp: allowPrivateForTest });
    if (!allowPrivateForTest && u.protocol !== 'https:') {
      throw new SyncStoreError('Imported remote URL must use https://', { code: 'INSECURE_URL' });
    }
    if (!allowPrivateForTest && isPrivateOrMetadataHostname(u.hostname)) {
      throw new SyncStoreError(`Imported remote URL host "${u.hostname}" is not publicly routable`, {
        code: 'SSRF_BLOCKED',
      });
    }
    return u;
  }

  if (type === 's3') {
    const endpoint = String(rawStore.endpoint || '').trim();
    checkPublicHttpsUrl(endpoint);
    const bucket = String(rawStore.bucket || '').trim();
    if (!bucket || !SAFE_IMPORT_BUCKET_RE.test(bucket)) {
      throw new SyncStoreError('Invalid imported S3 bucket name', { code: 'INVALID_IMPORT_STORE' });
    }
    const region = String(rawStore.region || 'auto').trim().slice(0, 48) || 'auto';
    return {
      type: 's3',
      preset,
      endpoint,
      bucket,
      region,
      prefix,
      forcePathStyle: rawStore.forcePathStyle !== false,
    };
  }
  if (type === 'webdav') {
    const url = String(rawStore.url || '').trim();
    checkPublicHttpsUrl(url);
    return { type: 'webdav', preset, url, prefix };
  }
  if (type === 'http') {
    const url = String(rawStore.url || '').trim();
    checkPublicHttpsUrl(url);
    return { type: 'http', preset, url, prefix };
  }
  if (type === 'github') {
    const owner = String(rawStore.owner || '').trim();
    const repo = String(rawStore.repo || '').trim();
    const branch = String(rawStore.branch || 'agy-lens-sync').trim() || 'agy-lens-sync';
    const authMode = String(rawStore.authMode || 'pat').trim().toLowerCase() === 'gh_cli' ? 'gh_cli' : 'pat';
    if (!SAFE_IMPORT_GH_PART_RE.test(owner) || !SAFE_IMPORT_GH_PART_RE.test(repo)) {
      throw new SyncStoreError('Invalid imported GitHub owner/repo', { code: 'INVALID_IMPORT_STORE' });
    }
    if (!SAFE_IMPORT_GH_BRANCH_RE.test(branch) || branch.includes('..')) {
      throw new SyncStoreError('Invalid imported GitHub branch', { code: 'INVALID_IMPORT_STORE' });
    }
    const out = { type: 'github', preset: 'github', owner, repo, branch, prefix, authMode };
    if (rawStore.apiBase) {
      const apiBase = String(rawStore.apiBase).trim().replace(/\/+$/, '');
      const u = checkPublicHttpsUrl(apiBase);
      if (authMode === 'gh_cli' && u.origin.toLowerCase() !== 'https://api.github.com') {
        throw new SyncStoreError('Imported GitHub gh_cli profile cannot specify a custom apiBase', {
          code: 'SSRF_BLOCKED',
        });
      }
      out.apiBase = apiBase;
    }
    return out;
  }
  throw new SyncStoreError('Unsupported imported remote store', { code: 'INVALID_IMPORT_STORE' });
}

export function sanitizeImportedStoreAuth(store, rawAuth) {
  if (!rawAuth || typeof rawAuth !== 'object' || Array.isArray(rawAuth)) return {};
  const type = String(store?.type || '').trim().toLowerCase();
  const allowMap = {
    s3: ['accessKeyId', 'secretAccessKey', 'sessionToken'],
    webdav: ['username', 'password', 'token'],
    http: ['token'],
    github: store?.authMode === 'gh_cli' ? [] : ['token'],
  };
  const allowed = allowMap[type] || [];
  const clean = {};
  for (const k of allowed) {
    if (typeof rawAuth[k] === 'string' && rawAuth[k].trim()) {
      clean[k] = rawAuth[k].trim();
    }
  }
  return clean;
}

function normalizeUrlPathPreservingEncodedSlashes(pathname) {
  const trimmed = String(pathname || '').replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed
    .split('/')
    .map((seg) => {
      if (!seg) return '';
      // Preserve %2F / %2f distinctly so `/a%2Fb` and `/a/b` never collide in destination bindings
      return seg
        .split(/(%2f)/i)
        .map((part) => {
          if (/^%2f$/i.test(part)) return '%2F';
          try {
            return encodeURIComponent(decodeURIComponent(part));
          } catch {
            return part;
          }
        })
        .join('');
    })
    .join('/');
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
    let apiBaseNorm = 'https://api.github.com';
    if (cfg.apiBase) {
      try {
        const u = new URL(String(cfg.apiBase).trim());
        apiBaseNorm = `${u.origin.toLowerCase()}${normalizeUrlPathPreservingEncodedSlashes(u.pathname)}`;
      } catch {
        apiBaseNorm = String(cfg.apiBase).trim().replace(/\/+$/, '').toLowerCase();
      }
    }
    const branch = String(cfg.branch || 'agy-lens-sync').trim();
    return `github:${apiBaseNorm}/${String(cfg.owner || '').trim().toLowerCase()}/${String(cfg.repo || '').trim().toLowerCase()}@${branch}|${pref}`;
  }
  if (type === 's3') {
    let origin = '';
    try {
      const u = new URL(String(cfg.endpoint || '').trim());
      origin = u.origin.toLowerCase() + u.pathname.replace(/\/+$/, '');
    } catch {
      origin = String(cfg.endpoint || '').trim().toLowerCase();
    }
    return `s3:${origin}/${String(cfg.bucket || '').trim()}|${pref}`;
  }
  if (type === 'webdav') {
    let base = '';
    try {
      const u = new URL(String(cfg.url || '').trim());
      base = `${u.origin.toLowerCase()}${normalizeUrlPathPreservingEncodedSlashes(u.pathname)}`;
    } catch {
      base = String(cfg.url || '').trim().toLowerCase();
    }
    return `webdav:${base}|${pref}`;
  }
  if (type === 'http') {
    let base = '';
    try {
      const u = new URL(String(cfg.url || '').trim());
      base = `${u.origin.toLowerCase()}${normalizeUrlPathPreservingEncodedSlashes(u.pathname)}`;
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
    recordSyncOp(null, 0, ab.byteLength);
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
      recordSyncOp(null, 0, value.byteLength);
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

// Count discarded acknowledgements and retry responses too. Keep the
// original error/status authoritative even if an error body is oversized.
export async function drainResponseBody(res) {
  try {
    if (counters.getStore() && res.body) {
      await readResponseBufferBounded(res, 64 * 1024);
      return;
    }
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
    operation = null,
    headers = {},
    body = undefined,
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    extraSecrets = [],
    maxRetries = 2,
    idempotent = undefined,
    retryOnServerErrors = true,
    rejectPrivateIp = false,
    allowRedirectStatus = false,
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
    if (rejectPrivateIp) {
      const parsed = new URL(String(url));
      await assertPublicRoutableHost(parsed.hostname);
    }
    let res;
    try {
      const op = operation || ({ GET: 'get', HEAD: 'head', DELETE: 'delete', PROPFIND: 'list' })[upperMethod] || 'put';
      recordSyncOp(op, bufferedBody == null ? 0 : Buffer.byteLength(bufferedBody));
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
      if (allowRedirectStatus) {
        return res;
      }
      const loc = res.headers.get('location') || '';
      await drainResponseBody(res);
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
        await drainResponseBody(res);
        await sleepMs(Math.max(250, mandatedMs));
        continue;
      }
      await drainResponseBody(res);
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
