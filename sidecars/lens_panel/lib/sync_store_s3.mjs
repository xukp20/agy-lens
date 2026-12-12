/**
 * S3-Compatible Blob Store (`s3` backend: Cloudflare R2, AWS S3, Backblaze B2, MinIO, Generic S3).
 *
 * Zero-dependency AWS Signature Version 4 (SigV4) over Node.js `node:crypto` + `fetch`.
 * Implements Codex P1-6 fixes:
 * - Signs the exact wire URI path and RFC 3986 sorted query string (including `continuation-token`).
 * - Supports optional `sessionToken` (`x-amz-security-token`), custom `region` (`auto` for R2),
 *   and both path-style (default for R2/MinIO/custom endpoints) and virtual-host style.
 * - Strictly validates `<ListBucketResult>` XML structure so malformed HTTP 200 is never mistaken
 *   for an empty bucket, and follows full `IsTruncated` / `NextContinuationToken` pagination.
 * - Supports conditional `If-None-Match: *` and `If-Match` (native on R2 & AWS S3).
 */
import { createHash, createHmac } from 'node:crypto';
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

const SAFE_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

function hmacBuf(key, data) {
  return createHmac('sha256', key).update(data, 'utf-8').digest();
}

function sha256HexBuf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * RFC 3986 strict URI encoding (required by AWS SigV4 for canonical query & path segments).
 */
function rfc3986Encode(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

function encodeS3Path(rawPath) {
  const cleaned = String(rawPath || '/');
  return (
    '/' +
    cleaned
      .replace(/^\/+/, '')
      .split('/')
      .filter((s, idx, arr) => s.length > 0 || (idx === arr.length - 1 && cleaned.endsWith('/')))
      .map((seg) => rfc3986Encode(seg))
      .join('/')
  );
}

function unescapeXml(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${tag}>`, 'i');
  const m = xml.match(re);
  return m ? unescapeXml(m[1]) : null;
}

function parseListObjectsV2Xml(xmlText) {
  if (!/<(?:[A-Za-z0-9_-]+:)?ListBucketResult\b/i.test(xmlText)) {
    throw new SyncStoreError('Malformed S3 ListObjectsV2 XML response (missing ListBucketResult)', {
      code: 'MALFORMED_XML',
    });
  }
  const flag = extractXmlTag(xmlText, 'IsTruncated')?.trim();
  const warnings = [];
  if (!/<\/(?:[A-Za-z0-9_-]+:)?ListBucketResult>\s*$/i.test(xmlText) || !/^(true|false)$/i.test(flag)) {
    warnings.push('Incomplete S3 ListObjectsV2 response');
  }
  const isTruncated = /^true$/i.test(flag);
  const nextToken = extractXmlTag(xmlText, 'NextContinuationToken') || null;
  const items = [];
  const blockRe = /<(?:[A-Za-z0-9_-]+:)?Contents\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?Contents>/gi;
  let m;
  while ((m = blockRe.exec(xmlText)) !== null) {
    const block = m[1];
    const key = extractXmlTag(block, 'Key');
    if (!key) continue;
    const size = Number(extractXmlTag(block, 'Size') || 0);
    const etag = String(extractXmlTag(block, 'ETag') || '').replace(/^"|"$/g, '');
    const lastModStr = extractXmlTag(block, 'LastModified');
    const mtimeMs = lastModStr ? Date.parse(lastModStr) : 0;
    items.push({
      key,
      size: Number.isFinite(size) ? size : 0,
      etag,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
    });
  }
  const count = extractXmlTag(xmlText, 'KeyCount');
  if ((count != null && Number(count) !== items.length) ||
      (xmlText.match(/<(?:[A-Za-z0-9_-]+:)?Contents\b/gi) || []).length !== items.length ||
      (!isTruncated && nextToken)) {
    warnings.push('Inconsistent S3 ListObjectsV2 response');
  }
  return { items, isTruncated, nextToken, warnings };
}

export function createS3BlobStore(storeConfig = {}, storeAuth = {}) {
  const endpointRaw = String(storeConfig.endpoint || '').trim();
  const bucket = String(storeConfig.bucket || '').trim();
  const region = String(storeConfig.region || 'auto').trim() || 'auto';
  const prefix = normalizePrefix(storeConfig.prefix || '');
  const forcePathStyle = storeConfig.forcePathStyle !== false; // default true (works for R2, MinIO, AWS, B2)
  const accessKeyId = String(storeAuth.accessKeyId || '').trim();
  const secretAccessKey = String(storeAuth.secretAccessKey || '').trim();
  const sessionToken = String(storeAuth.sessionToken || '').trim();

  const endpointUrl = validateRemoteUrl(endpointRaw, { allowLoopbackHttp: true });
  if (!bucket || !SAFE_BUCKET_RE.test(bucket)) {
    throw new SyncStoreError('Valid S3 bucket name is required', { code: 'INVALID_CONFIG' });
  }
  if (!accessKeyId || !secretAccessKey) {
    throw new SyncAuthError('S3 Access Key ID and Secret Access Key are required');
  }

  const extraSecrets = [secretAccessKey, sessionToken].filter(Boolean);
  const capabilities = Object.freeze({
    completeListing: true,
    conditionalCreate: true,
    conditionalUpdate: storeConfig.supportsConditionalUpdate !== false,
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

  async function s3Request({
    method,
    objectKey = null,
    query = {},
    body = Buffer.alloc(0),
    extraHeaders = {},
    maxRetries = 2,
  }) {
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
    const payloadHash = sha256HexBuf(bodyBuf);

    const basePath = endpointUrl.pathname.replace(/\/+$/, '');
    let host = endpointUrl.host;
    let rawPath;
    if (forcePathStyle) {
      rawPath = objectKey ? `${basePath}/${bucket}/${objectKey}` : `${basePath}/${bucket}`;
    } else {
      host = `${bucket}.${endpointUrl.host}`;
      rawPath = objectKey ? `${basePath}/${objectKey}` : `${basePath}/`;
    }
    const canonicalUri = encodeS3Path(rawPath);

    // Build RFC 3986 sorted canonical query string (used identically on wire & in SigV4 signature)
    const queryPairs = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v)])
      .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');
    const wireUrl = `${endpointUrl.protocol}//${host}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;

    const attempts = Math.max(0, Number(maxRetries) || 0) + 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      // Fresh x-amz-date & SigV4 signature on every attempt (never reuse stale signed headers across backoff!)
      const now = new Date();
      const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
      const dateStamp = amzDate.slice(0, 8);

      const headersToSign = {
        host,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
      };
      if (sessionToken) {
        headersToSign['x-amz-security-token'] = sessionToken;
      }
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v !== undefined && v !== null) {
          headersToSign[k.toLowerCase()] = String(v).trim();
        }
      }

      const sortedHeaderKeys = Object.keys(headersToSign).sort();
      const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headersToSign[k]}\n`).join('');
      const signedHeaders = sortedHeaderKeys.join(';');

      const canonicalRequest = [
        method,
        canonicalUri,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        payloadHash,
      ].join('\n');

      const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
      const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        credentialScope,
        sha256HexBuf(Buffer.from(canonicalRequest, 'utf-8')),
      ].join('\n');

      const kDate = hmacBuf(`AWS4${secretAccessKey}`, dateStamp);
      const kRegion = hmacBuf(kDate, region);
      const kService = hmacBuf(kRegion, 's3');
      const kSigning = hmacBuf(kService, 'aws4_request');
      const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf-8').digest('hex');

      const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
      const wireHeaders = { ...headersToSign, authorization: authHeader };
      delete wireHeaders.host;

      let res;
      try {
        res = await safeSyncFetch(wireUrl, {
          method,
          operation: query['list-type'] ? 'list' : null,
          headers: wireHeaders,
          body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : bodyBuf,
          extraSecrets,
          maxRetries: 0, // retries handled here so SigV4 timestamp is always fresh
        });
      } catch (err) {
        if (err?.retryable && attempt + 1 < attempts) {
          const delay = Math.min(8000, 450 * 2 ** attempt + Math.floor(Math.random() * 250));
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw err;
      }

      if ((res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504) && attempt + 1 < attempts) {
        const ra = res.headers.get('retry-after');
        const mandatedMs = ra ? parseRetryAfterMs(ra, 0) : 0;
        if (mandatedMs > 10_000) return res;
        await drainResponseBody(res);
        const delay = mandatedMs > 0 ? Math.max(250, mandatedMs) : Math.min(8000, 450 * 2 ** attempt + Math.floor(Math.random() * 250));
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      return res;
    }
  }

  async function classifyS3Error(res, context) {
    let text = '';
    try {
      const buf = await readResponseBufferBounded(res, 64 * 1024);
      text = redactSecrets(buf.toString('utf-8'), extraSecrets);
    } catch {
      // ignore
    }
    const errCode = extractXmlTag(text, 'Code') || '';
    const errMsg = extractXmlTag(text, 'Message') || text.slice(0, 300);
    const status = res.status;
    if (status === 401 || status === 403 || errCode === 'InvalidAccessKeyId' || errCode === 'SignatureDoesNotMatch' || errCode === 'AccessDenied') {
      throw new SyncAuthError(`S3 authentication/permission failed (${context}): ${errCode || status} ${errMsg}`, {
        status,
      });
    }
    if (status === 404 || errCode === 'NoSuchKey' || errCode === 'NoSuchBucket') {
      throw new SyncNotFoundError(`S3 object/bucket not found (${context}): ${errCode || status}`, { status });
    }
    if (status === 409 || status === 412 || errCode === 'PreconditionFailed' || errCode === 'ConditionalRequestConflict') {
      throw new SyncConflictError(`S3 precondition conflict (${context}): ${errCode || status}`, { status });
    }
    if (status === 429 || status === 503 || errCode === 'SlowDown') {
      throw new SyncRateLimitError(`S3 rate limited (${context}): ${errCode || status}`, {
        status,
        retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after'), 4000),
      });
    }
    throw new SyncStoreError(`S3 HTTP ${status} (${context}): ${errCode} ${errMsg}`, {
      status,
      retryable: status >= 500,
    });
  }

  return {
    type: 's3',
    capabilities,
    describeDestination() {
      return `${endpointUrl.origin}/${bucket}${prefix ? `/${prefix}` : ''}`;
    },

    async list(keyPrefix = '') {
      const subPrefix = keyPrefix ? normalizePrefix(keyPrefix) : '';
      const fullPrefix = prefix && subPrefix ? `${prefix}/${subPrefix}` : prefix || subPrefix;
      const items = [];
      const seenTokens = new Set();
      let continuationToken = null;
      let pages = 0;
      const MAX_PAGES = 50;

      while (pages < MAX_PAGES) {
        pages++;
        const query = { 'list-type': '2', 'max-keys': '1000' };
        if (fullPrefix) query.prefix = `${fullPrefix}/`;
        if (continuationToken) query['continuation-token'] = continuationToken;

        const res = await s3Request({ method: 'GET', query });
        if (res.status !== 200) await classifyS3Error(res, 'list');
        const xmlText = (await readResponseBufferBounded(res, 4 * 1024 * 1024)).toString('utf-8');
        const parsed = parseListObjectsV2Xml(xmlText);
        for (const it of parsed.items) {
          const rel = stripPrefix(it.key);
          if (!rel || (subPrefix && !rel.startsWith(`${subPrefix}/`))) {
            parsed.warnings.push('Unexpected S3 listing prefix');
            continue;
          }
          items.push({ ...it, key: rel });
        }
        if (parsed.warnings.length) return { items, warnings: parsed.warnings, truncated: true };
        if (!parsed.isTruncated) {
          return { items, warnings: [], truncated: false };
        }
        if (!parsed.nextToken) {
          throw new SyncStoreError(
            'Malformed S3 ListObjectsV2 pagination: IsTruncated=true without NextContinuationToken',
            { code: 'MALFORMED_PAGINATION' }
          );
        }
        if (seenTokens.has(parsed.nextToken)) {
          return { items, warnings: ['Repeated S3 continuation token'], truncated: true };
        }
        seenTokens.add(parsed.nextToken);
        continuationToken = parsed.nextToken;
      }
      return {
        items,
        warnings: ['S3 listing hit safety pagination cap (50 pages)'],
        truncated: true,
      };
    },

    async get(rawKey) {
      const key = fullKeyPath(rawKey);
      const res = await s3Request({ method: 'GET', objectKey: key });
      if (res.status === 404) {
        await drainResponseBody(res);
        throw new SyncNotFoundError(`Not found: ${rawKey}`);
      }
      if (res.status !== 200) await classifyS3Error(res, `get ${rawKey}`);
      const data = await readResponseBufferBounded(res, MAX_STORE_BLOB_BYTES);
      const etag = (res.headers.get('etag') || '').replace(/^"|"$/g, '');
      return { data, etag, size: data.length };
    },

    async put(rawKey, dataBuf, opts = {}) {
      const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
      if (buf.length > MAX_STORE_BLOB_BYTES) {
        throw new SyncStoreError(`Blob exceeds ${MAX_STORE_BLOB_BYTES} bytes`, { code: 'BLOB_TOO_LARGE' });
      }
      const key = fullKeyPath(rawKey);
      const extraHeaders = { 'content-type': 'application/octet-stream' };
      if (opts.ifNoneMatch === '*') {
        extraHeaders['if-none-match'] = '*';
      } else if (opts.ifMatch && capabilities.conditionalUpdate) {
        const clean = String(opts.ifMatch).replace(/^"|"$/g, '');
        extraHeaders['if-match'] = `"${clean}"`;
      }
      const res = await s3Request({
        method: 'PUT', objectKey: key, body: buf, extraHeaders, maxRetries: opts.noRetry ? 0 : undefined,
      });
      if (res.status === 412 || res.status === 409) {
        await drainResponseBody(res);
        throw new SyncConflictError(`S3 conditional write failed for ${rawKey}`);
      }
      if (res.status < 200 || res.status >= 300) {
        await classifyS3Error(res, `put ${rawKey}`);
      }
      const etag = (res.headers.get('etag') || '').replace(/^"|"$/g, '');
      await drainResponseBody(res);
      return { etag, size: buf.length };
    },

    async delete(rawKey, { ifMatch } = {}) {
      const key = fullKeyPath(rawKey);
      const extraHeaders = ifMatch ? { 'if-match': `"${String(ifMatch).replace(/^"|"$/g, '')}"` } : {};
      const res = await s3Request({ method: 'DELETE', objectKey: key, extraHeaders });
      if (res.status === 404) {
        await drainResponseBody(res);
        return { deleted: false };
      }
      if (res.status < 200 || res.status >= 300) {
        await classifyS3Error(res, `delete ${rawKey}`);
      }
      await drainResponseBody(res);
      return { deleted: true };
    },

    async testConnection() {
      const started = Date.now();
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
