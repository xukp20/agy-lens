/**
 * Zero-dependency E2EE cryptography, KDF, pairing seal, secret redaction,
 * and private file/directory ACL helpers for AGY Lens Multi-Device Sync.
 *
 * Security invariants:
 * - Async scrypt with strict parameter bounds (N in [32768, 131072], r=8, p in [1,4],
 *   maxmem=256 MiB) so 128*N*r*2 never exceeds maxmem and the event loop never stalls.
 * - Per-blob HKDF-SHA256 key separation + AES-256-GCM with domain-bound AAD.
 * - Bounded gunzip decompression (64 MiB cap) to defeat zip bombs.
 * - Fresh 16-byte salt per standalone pairing profile / offline bundle.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';

export const SYNC_CRYPTO_VERSION = 2;
export const DEFAULT_KDF_PARAMS = Object.freeze({
  N: 65536, // 2^16 (~64 MiB), well inside 256 MiB maxmem; fast & strong on laptops/servers
  r: 8,
  p: 1,
  dkLen: 32,
});
export const KDF_MAXMEM_BYTES = 256 * 1024 * 1024;
export const MAX_ENCRYPTED_BLOB_BYTES = 4 * 1024 * 1024;
export const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
export const CHUNK_TARGET_BYTES = 512 * 1024; // <= 512 KiB fits GitHub Contents raw & base64 limits cleanly

const BLOB_MAGIC = Buffer.from('AGYS2\x00', 'ascii'); // 6 bytes
const IV_BYTES = 12;
const TAG_BYTES = 16;

// 128 clear, distinct, easy-to-type English words for 6-word pairing codes (~42 bits + scrypt)
const PAIRING_WORDS = Object.freeze([
  'acorn', 'amber', 'anchor', 'apple', 'atlas', 'aurora', 'badge', 'bamboo',
  'basil', 'beacon', 'berry', 'birch', 'bloom', 'breeze', 'bridge', 'brook',
  'cabin', 'cactus', 'canyon', 'cedar', 'chalk', 'cherry', 'cinder', 'citrus',
  'cliff', 'cloud', 'clover', 'cobalt', 'comet', 'coral', 'cotton', 'crane',
  'creek', 'crest', 'crown', 'crystal', 'daisy', 'dawn', 'delta', 'desert',
  'dune', 'eagle', 'ember', 'falcon', 'fern', 'field', 'finch', 'fjord',
  'flame', 'flint', 'flora', 'forest', 'frost', 'garden', 'garnet', 'geyser',
  'glacier', 'glade', 'grain', 'granite', 'grove', 'harbor', 'hazel', 'hearth',
  'heron', 'hollow', 'horizon', 'indigo', 'island', 'ivory', 'jade', 'jasper',
  'juniper', 'kelp', 'kestrel', 'lagoon', 'lantern', 'larch', 'laurel', 'lemon',
  'lichen', 'lilac', 'linden', 'lotus', 'lunar', 'maple', 'marble', 'meadow',
  'melon', 'mercury', 'mist', 'monarch', 'moss', 'nectar', 'nebula', 'north',
  'oak', 'oasis', 'obsidian', 'ochre', 'olive', 'onyx', 'opal', 'orbit',
  'orchid', 'osprey', 'otter', 'pebble', 'pepper', 'petal', 'pine', 'planet',
  'plume', 'poplar', 'prairie', 'prism', 'quartz', 'quill', 'rain', 'raven',
  'reef', 'ridge', 'river', 'robin', 'saffron', 'sage', 'sierra', 'spruce',
]);

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function validateKdfParams(params) {
  if (!params || typeof params !== 'object') {
    throw new Error('Missing KDF parameters');
  }
  const N = Number(params.N);
  const r = Number(params.r);
  const p = Number(params.p);
  const dkLen = Number(params.dkLen ?? 32);
  if (!isPowerOfTwo(N) || N < 32768 || N > 131072) {
    throw new Error(`Invalid scrypt N=${N} (allowed power-of-two in [32768, 131072])`);
  }
  if (!Number.isInteger(r) || r !== 8) {
    throw new Error(`Invalid scrypt r=${r} (must be 8)`);
  }
  if (!Number.isInteger(p) || p < 1 || p > 4) {
    throw new Error(`Invalid scrypt p=${p} (allowed 1..4)`);
  }
  if (!Number.isInteger(dkLen) || dkLen !== 32) {
    throw new Error(`Invalid scrypt dkLen=${dkLen} (must be 32)`);
  }
  // OpenSSL scrypt needs ~128 * N * r * (1 + overhead) bytes; 128 * 131072 * 8 = 128 MiB <= 256 MiB
  if (128 * N * r * 2 > KDF_MAXMEM_BYTES) {
    throw new Error('scrypt parameters exceed memory envelope');
  }
  return { N, r, p, dkLen };
}

export function generateSaltB64(bytes = 16) {
  return randomBytes(bytes).toString('base64');
}

export function decodeSalt(saltB64) {
  if (typeof saltB64 !== 'string' || !saltB64.trim()) {
    throw new Error('Missing KDF salt');
  }
  const buf = Buffer.from(saltB64, 'base64');
  if (buf.length < 16 || buf.length > 64) {
    throw new Error(`Invalid KDF salt length: ${buf.length}`);
  }
  return buf;
}

export function deriveMasterKey(passphrase, saltB64, kdfParams = DEFAULT_KDF_PARAMS) {
  if (typeof passphrase !== 'string' || passphrase.length < 1) {
    return Promise.reject(new Error('Passphrase is required'));
  }
  const salt = decodeSalt(saltB64);
  const validated = validateKdfParams(kdfParams);
  return new Promise((resolvePromise, rejectPromise) => {
    scryptCb(
      Buffer.from(passphrase, 'utf-8'),
      salt,
      validated.dkLen,
      {
        N: validated.N,
        r: validated.r,
        p: validated.p,
        maxmem: KDF_MAXMEM_BYTES,
      },
      (err, derivedKey) => {
        if (err) rejectPromise(err);
        else resolvePromise(Buffer.from(derivedKey));
      }
    );
  });
}

export function deriveSubKey(masterKey, saltB64, info) {
  const mk = Buffer.isBuffer(masterKey) ? masterKey : Buffer.from(String(masterKey || ''), 'base64');
  if (mk.length !== 32) {
    throw new Error('Invalid master key length (expected 32 bytes)');
  }
  const salt = decodeSalt(saltB64);
  const out = hkdfSync('sha256', mk, salt, Buffer.from(String(info), 'utf-8'), 32);
  return Buffer.from(out);
}

export function computeKeyCheckHmac(masterKey, saltB64) {
  const checkKey = deriveSubKey(masterKey, saltB64, 'agy-lens:v2:keycheck');
  return createHmac('sha256', checkKey).update('agy-lens:keycheck:v2').digest('base64');
}

export function verifyKeyCheckHmac(masterKey, saltB64, expectedB64) {
  if (typeof expectedB64 !== 'string' || !expectedB64) return false;
  try {
    const actual = Buffer.from(computeKeyCheckHmac(masterKey, saltB64), 'base64');
    const expected = Buffer.from(expectedB64, 'base64');
    if (actual.length !== expected.length || actual.length === 0) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function canonicalMetaString(meta) {
  const kdfParams = validateKdfParams(meta?.kdfParams || DEFAULT_KDF_PARAMS);
  return JSON.stringify({
    v: Number(meta?.v || SYNC_CRYPTO_VERSION),
    syncGroupId: String(meta?.syncGroupId || ''),
    keyEpoch: Number(meta?.keyEpoch || 1),
    kdf: String(meta?.kdf || 'scrypt'),
    kdfParams: { N: kdfParams.N, r: kdfParams.r, p: kdfParams.p, dkLen: kdfParams.dkLen },
    saltB64: String(meta?.saltB64 || ''),
    createdAt: Number(meta?.createdAt || 0),
  });
}

export function computeMetaHeaderMac(masterKey, meta) {
  const canonical = canonicalMetaString(meta);
  const macKey = deriveSubKey(
    masterKey,
    meta.saltB64,
    `agy-lens:v2:meta:${meta.syncGroupId}:${meta.keyEpoch}`
  );
  return createHmac('sha256', macKey).update(canonical, 'utf-8').digest('base64');
}

export function verifyMetaHeaderMac(masterKey, meta) {
  if (!meta || typeof meta !== 'object' || typeof meta.headerMacB64 !== 'string') return false;
  try {
    const expected = Buffer.from(computeMetaHeaderMac(masterKey, meta), 'base64');
    const actual = Buffer.from(meta.headerMacB64, 'base64');
    if (expected.length !== actual.length || expected.length === 0) return false;
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function buildBlobAad({ syncGroupId, keyEpoch, machineId, kind, objectKey }) {
  return Buffer.from(
    `agy-lens:sync:v2|${syncGroupId}|${Number(keyEpoch)}|${machineId}|${kind}|${objectKey}`,
    'utf-8'
  );
}

/**
 * Compress JSON/Buffer payload with gzip and encrypt with AES-256-GCM using per-blob HKDF key & AAD.
 * Wire format: MAGIC(6) || IV(12) || AUTH_TAG(16) || CIPHERTEXT(...)
 */
export function encryptBlob(payload, masterKey, saltB64, meta) {
  const rawBuf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(JSON.stringify(payload), 'utf-8');
  if (rawBuf.length > MAX_DECOMPRESSED_BYTES) {
    throw new Error(`Payload exceeds uncompressed limit (${rawBuf.length} bytes)`);
  }
  const gz = gzipSync(rawBuf, { level: 6 });
  const totalLen = BLOB_MAGIC.length + IV_BYTES + TAG_BYTES + gz.length;
  if (totalLen > MAX_ENCRYPTED_BLOB_BYTES) {
    throw new Error(`Encrypted blob exceeds ${MAX_ENCRYPTED_BLOB_BYTES} bytes (${totalLen})`);
  }
  const info = `agy-lens:v2:${meta.syncGroupId}:${Number(meta.keyEpoch)}:${meta.kind}:${meta.objectKey}`;
  const key = deriveSubKey(masterKey, saltB64, info);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildBlobAad(meta));
  const enc = Buffer.concat([cipher.update(gz), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wire = Buffer.concat([BLOB_MAGIC, iv, tag, enc]);
  return {
    wire,
    sha256: sha256Hex(wire),
    plaintextSha256: sha256Hex(rawBuf),
    bytes: wire.length,
    rawBytes: rawBuf.length,
  };
}

export function decryptBlob(wireBuf, masterKey, saltB64, meta, { parseJson = true } = {}) {
  const buf = Buffer.isBuffer(wireBuf) ? wireBuf : Buffer.from(wireBuf);
  if (buf.length > MAX_ENCRYPTED_BLOB_BYTES) {
    throw new Error(`Encrypted blob exceeds ${MAX_ENCRYPTED_BLOB_BYTES} bytes`);
  }
  const headerLen = BLOB_MAGIC.length + IV_BYTES + TAG_BYTES;
  if (buf.length < headerLen) {
    throw new Error('Encrypted blob too short or corrupted');
  }
  if (!buf.subarray(0, BLOB_MAGIC.length).equals(BLOB_MAGIC)) {
    throw new Error('Unsupported sync blob header magic');
  }
  const iv = buf.subarray(BLOB_MAGIC.length, BLOB_MAGIC.length + IV_BYTES);
  const tag = buf.subarray(BLOB_MAGIC.length + IV_BYTES, headerLen);
  const enc = buf.subarray(headerLen);

  const info = `agy-lens:v2:${meta.syncGroupId}:${Number(meta.keyEpoch)}:${meta.kind}:${meta.objectKey}`;
  const key = deriveSubKey(masterKey, saltB64, info);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(buildBlobAad(meta));
  decipher.setAuthTag(tag);

  let gz;
  try {
    gz = Buffer.concat([decipher.update(enc), decipher.final()]);
  } catch {
    throw new Error('Sync blob authentication failed (wrong passphrase, wrong keyEpoch, or tampered data)');
  }
  const raw = gunzipSync(gz, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  if (!parseJson) return raw;
  return JSON.parse(raw.toString('utf-8'));
}

/**
 * Generate a 6-word pairing code (dash-separated, lowercase).
 */
export function generatePairingCode() {
  const words = [];
  const bytes = randomBytes(6);
  for (let i = 0; i < 6; i++) {
    words.push(PAIRING_WORDS[bytes[i] % PAIRING_WORDS.length]);
  }
  return words.join('-');
}

export function normalizePairingCode(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s,_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Seal a time-limited pairing profile (.agylens-profile) with a fresh salt and expiresAt in AAD.
 */
export async function sealPairingProfile(payload, pairingCode, { ttlMinutes = 15, nowMs = Date.now() } = {}) {
  const code = normalizePairingCode(pairingCode);
  if (!code || code.split('-').length < 4) {
    throw new Error('Pairing code must contain at least 4 words');
  }
  const ttlClamped = Math.max(1, Math.min(24 * 60, Math.round(Number(ttlMinutes) || 15)));
  const expiresAt = nowMs + ttlClamped * 60_000;
  const saltB64 = generateSaltB64(16);
  const kdfParams = { ...DEFAULT_KDF_PARAMS };
  const key = await deriveMasterKey(code, saltB64, kdfParams);
  const iv = randomBytes(IV_BYTES);
  const aad = Buffer.from(`agy-lens:pairing:v2|${expiresAt}`, 'utf-8');
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf-8'), { level: 6 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(gz), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: 'agy-lens-pairing',
    v: SYNC_CRYPTO_VERSION,
    createdAt: nowMs,
    expiresAt,
    kdf: 'scrypt',
    kdfParams,
    saltB64,
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    ciphertextB64: enc.toString('base64'),
  };
}

export async function openPairingProfile(sealed, pairingCode, { nowMs = Date.now() } = {}) {
  if (!sealed || typeof sealed !== 'object' || sealed.format !== 'agy-lens-pairing') {
    throw new Error('Invalid pairing profile format');
  }
  const expiresAt = Number(sealed.expiresAt || 0);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new Error('Invalid pairing profile expiry');
  }
  if (nowMs > expiresAt) {
    throw new Error('Pairing profile has expired');
  }
  const code = normalizePairingCode(pairingCode);
  if (!code) throw new Error('Pairing code is required');
  const kdfParams = validateKdfParams(sealed.kdfParams);
  const key = await deriveMasterKey(code, sealed.saltB64, kdfParams);
  const iv = Buffer.from(String(sealed.ivB64 || ''), 'base64');
  const tag = Buffer.from(String(sealed.tagB64 || ''), 'base64');
  const enc = Buffer.from(String(sealed.ciphertextB64 || ''), 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Malformed pairing profile cryptographic fields');
  }
  const aad = Buffer.from(`agy-lens:pairing:v2|${expiresAt}`, 'utf-8');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  let gz;
  try {
    gz = Buffer.concat([decipher.update(enc), decipher.final()]);
  } catch {
    throw new Error('Failed to decrypt pairing profile (incorrect pairing code or corrupted file)');
  }
  const raw = gunzipSync(gz, { maxOutputLength: 4 * 1024 * 1024 });
  return JSON.parse(raw.toString('utf-8'));
}

/**
 * Seal/open standalone offline sync bundles (.agylens) with a fresh 16-byte salt per export.
 */
export async function sealOfflineBundle(bundleObj, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('Passphrase must be at least 8 characters for encrypted export');
  }
  const saltB64 = generateSaltB64(16);
  const kdfParams = { ...DEFAULT_KDF_PARAMS };
  const key = await deriveMasterKey(passphrase, saltB64, kdfParams);
  const iv = randomBytes(IV_BYTES);
  const aad = Buffer.from(`agy-lens:offline-bundle:v${SYNC_CRYPTO_VERSION}`, 'utf-8');
  const gz = gzipSync(Buffer.from(JSON.stringify(bundleObj), 'utf-8'), { level: 6 });
  // Keep <= 5 MiB compressed so base64-encoded JSON stays comfortably under the 8 MiB HTTP import cap
  if (gz.length > 5 * 1024 * 1024) {
    throw new Error('Offline bundle exceeds 5 MiB compressed limit');
  }
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(gz), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: 'agy-lens-bundle',
    v: SYNC_CRYPTO_VERSION,
    encrypted: true,
    kdf: 'scrypt',
    kdfParams,
    saltB64,
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    ciphertextB64: enc.toString('base64'),
  };
}

export async function openOfflineBundle(rawObj, passphrase) {
  if (!rawObj || typeof rawObj !== 'object') {
    throw new Error('Invalid offline bundle JSON');
  }
  if (rawObj.format === 'agy-lens-bundle' && rawObj.encrypted === false && rawObj.payload) {
    return rawObj.payload;
  }
  if (rawObj.format !== 'agy-lens-bundle' || rawObj.encrypted !== true) {
    throw new Error('Unrecognized offline bundle format');
  }
  if (!passphrase) {
    throw new Error('Passphrase is required to decrypt this .agylens bundle');
  }
  const kdfParams = validateKdfParams(rawObj.kdfParams);
  const key = await deriveMasterKey(passphrase, rawObj.saltB64, kdfParams);
  const iv = Buffer.from(String(rawObj.ivB64 || ''), 'base64');
  const tag = Buffer.from(String(rawObj.tagB64 || ''), 'base64');
  const enc = Buffer.from(String(rawObj.ciphertextB64 || ''), 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Malformed encrypted offline bundle');
  }
  const aad = Buffer.from(`agy-lens:offline-bundle:v${Number(rawObj.v || SYNC_CRYPTO_VERSION)}`, 'utf-8');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  let gz;
  try {
    gz = Buffer.concat([decipher.update(enc), decipher.final()]);
  } catch {
    throw new Error('Failed to decrypt offline bundle (wrong passphrase or corrupted file)');
  }
  const raw = gunzipSync(gz, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  return JSON.parse(raw.toString('utf-8'));
}

/**
 * Scrub credentials, tokens, basic/bearer headers, and URL userinfo before logging/saving errors.
 */
export function redactSecrets(input, extraSecrets = []) {
  let text = typeof input === 'string' ? input : String(input?.message || input || '');
  if (!text) return '';
  // Scrub URL userinfo: https://user:pass@host -> https://***@host
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@');
  // Scrub Authorization headers
  text = text.replace(/(authorization\s*[:=]\s*(?:bearer|basic|aws4-hmac-sha256)\s+)([^\s"',;]+)/gi, '$1[REDACTED]');
  // Scrub common token prefixes (GitHub PAT, Cloudflare tokens, AWS keys, etc.)
  text = text.replace(/\b(ghp_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9_]{16,}|cfat_[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]');
  // Scrub key=value query params carrying secrets
  text = text.replace(/([?&](?:token|key|secret|password|pass|sig|signature|x-amz-signature|x-amz-security-token)=)([^&\s]+)/gi, '$1[REDACTED]');
  // Scrub explicit caller-provided secret literals
  for (const s of extraSecrets) {
    if (typeof s === 'string' && s.length >= 6) {
      text = text.split(s).join('[REDACTED]');
    }
  }
  return text.slice(0, 1200);
}

/**
 * Restrict a file or directory to current-user-only permissions on POSIX (0600/0700)
 * and Windows (icacls /inheritance:r /grant:r current-user). Best-effort; never throws on restricted shells.
 */
export function enforcePrivatePermissions(targetPath, { isDir = false } = {}) {
  if (!targetPath || !existsSync(targetPath)) return;
  if (process.platform !== 'win32') {
    try {
      chmodSync(targetPath, isDir ? 0o700 : 0o600);
    } catch {
      // ignore chmod failures on exotic filesystems
    }
    return;
  }
  try {
    const user = process.env.USERNAME || '';
    const domain = process.env.USERDOMAIN || '';
    const principal = domain && user ? `${domain}\\${user}` : user;
    if (!principal) return;
    const perm = isDir ? `${principal}:(OI)(CI)F` : `${principal}:F`;
    execFileSync('icacls', [targetPath, '/inheritance:r', '/grant:r', perm], {
      stdio: 'ignore',
      timeout: 4000,
      windowsHide: true,
    });
  } catch {
    // Best-effort on Windows environments where icacls is unavailable
  }
}
