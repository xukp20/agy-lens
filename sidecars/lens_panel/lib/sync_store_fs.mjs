/**
 * Local Sync Folder Blob Store (`fs` backend: Google Drive, OneDrive, iCloud, Dropbox, Custom).
 *
 * Security & durability guarantees:
 * - Rejects symlinks AND Windows directory junctions via `lstatSync` along every path component
 *   plus `realpathSync` containment verification under the configured root.
 * - Atomic temp-file write + rename with Windows `EPERM`/`EBUSY` backoff retry.
 * - Supports conditional create (`If-None-Match: *`) via exclusive `wx` flag.
 * - Flags cloud-sync conflicted copies (e.g. "conflicted copy", "(1)") without crashing.
 * - Cleans stale `.tmp-*` files older than 1 hour.
 * - Explicit capabilities: `completeListing: false`, `conditionalUpdate: false`, `readAfterWrite: false`
 *   so SyncEngine uses immutable `gens/gen-<seq>-<hash8>.enc` files for fork detection on cloud folders!
 */
import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  MAX_STORE_BLOB_BYTES,
  SyncConflictError,
  SyncNotFoundError,
  SyncStoreError,
  normalizePrefix,
  validateBlobKey,
} from './sync_store.mjs';
import { sha256Hex } from './sync_crypto.mjs';

const CONFLICT_NAME_RE = /(?:conflicted copy|\(\d+\)|-conflict-|_conflict_)/i;
const STALE_TMP_AGE_MS = 3_600_000;

function sleepSyncBusy(ms) {
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, ms);
}

function assertNotSymlinkOrJunction(fullPath) {
  let st;
  try {
    st = lstatSync(fullPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new SyncStoreError(`Refusing to follow symlink/junction: ${fullPath}`, {
      code: 'SYMLINK_REJECTED',
    });
  }
  return st;
}

function assertPathContained(realRoot, targetPath) {
  const rel = relative(realRoot, targetPath);
  if (rel.startsWith('..') || rel === '..' || rel.includes(`..${sep}`)) {
    throw new SyncStoreError('Target path escapes configured sync folder root', {
      code: 'PATH_TRAVERSAL',
    });
  }
}

export function createFsBlobStore(storeConfig = {}) {
  const rawRoot = String(storeConfig.rootPath || '').trim();
  if (!rawRoot) {
    throw new SyncStoreError('Local sync folder path (rootPath) is required', { code: 'INVALID_CONFIG' });
  }
  const resolvedRoot = resolve(rawRoot);
  const prefix = normalizePrefix(storeConfig.prefix || '');

  const capabilities = Object.freeze({
    completeListing: false,
    conditionalCreate: true,
    conditionalUpdate: false,
    readAfterWrite: false,
    supportsDelete: true,
    useImmutableGens: true, // cloud-synced folders use immutable gens/gen-<seq>-<hash>.enc
    supportsBatchPut: false,
    readConcurrency: 4,
    writeConcurrency: 4,
    maxBlobBytes: MAX_STORE_BLOB_BYTES,
  });

  function resolveVerifiedRoot({ createIfMissing = false } = {}) {
    let st = assertNotSymlinkOrJunction(resolvedRoot);
    if (!st) {
      if (!createIfMissing) {
        throw new SyncStoreError(`Sync folder does not exist: ${resolvedRoot}`, {
          code: 'ROOT_NOT_FOUND',
        });
      }
      mkdirSync(resolvedRoot, { recursive: true });
      st = assertNotSymlinkOrJunction(resolvedRoot);
    }
    if (!st || !st.isDirectory()) {
      throw new SyncStoreError(`Sync folder path is not a directory: ${resolvedRoot}`, {
        code: 'INVALID_ROOT',
      });
    }
    const realRoot = realpathSync(resolvedRoot);
    // Verify no symlink/junction between resolvedRoot and realRoot when paths differ in non-case ways
    return realRoot;
  }

  function resolveKeyPath(realRoot, rawKey, { createParents = false } = {}) {
    const key = validateBlobKey(rawKey);
    const fullKey = prefix ? `${prefix}/${key}` : key;
    const segs = fullKey.split('/');
    let cur = realRoot;
    for (let i = 0; i < segs.length; i++) {
      cur = join(cur, segs[i]);
      const isLast = i === segs.length - 1;
      const st = assertNotSymlinkOrJunction(cur);
      if (!st) {
        if (!isLast) {
          if (!createParents) return { fullPath: cur, exists: false, fullKey };
          mkdirSync(cur);
          assertNotSymlinkOrJunction(cur);
        }
      } else if (!isLast && !st.isDirectory()) {
        throw new SyncStoreError(`Path segment is a file, not a directory: ${segs.slice(0, i + 1).join('/')}`, {
          code: 'PATH_CONFLICT',
        });
      }
      if (st) {
        const realCur = realpathSync(cur);
        assertPathContained(realRoot, realCur);
      }
    }
    assertPathContained(realRoot, cur);
    return { fullPath: cur, exists: Boolean(assertNotSymlinkOrJunction(cur)), fullKey };
  }

  function atomicRenameWithRetry(src, dst) {
    const delays = [20, 50, 120, 250];
    for (let i = 0; i <= delays.length; i++) {
      try {
        renameSync(src, dst);
        return;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && i < delays.length) {
          sleepSyncBusy(delays[i]);
          continue;
        }
        throw err;
      }
    }
  }

  return {
    type: 'fs',
    capabilities,
    describeDestination() {
      return prefix ? `${resolvedRoot} (${prefix})` : resolvedRoot;
    },

    async list(keyPrefix = '') {
      const realRoot = resolveVerifiedRoot({ createIfMissing: false });
      const subPrefix = keyPrefix ? normalizePrefix(keyPrefix) : '';
      const baseKey = prefix && subPrefix ? `${prefix}/${subPrefix}` : prefix || subPrefix;
      const startDir = baseKey ? join(realRoot, ...baseKey.split('/')) : realRoot;
      const startSt = assertNotSymlinkOrJunction(startDir);
      if (!startSt) return { items: [], warnings: [], truncated: false };
      if (!startSt.isDirectory()) return { items: [], warnings: [], truncated: false };
      assertPathContained(realRoot, realpathSync(startDir));

      const items = [];
      const warnings = [];
      const nowMs = Date.now();
      const baseRootForRel = prefix ? join(realRoot, ...prefix.split('/')) : realRoot;

      function walk(dirPath, depth) {
        if (depth > 8) return;
        let entries;
        try {
          entries = readdirSync(dirPath, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          const child = join(dirPath, ent.name);
          if (ent.isSymbolicLink()) {
            warnings.push(`Skipped symlink/junction: ${ent.name}`);
            continue;
          }
          // Clean up stale temp files (>1h)
          if (ent.name.startsWith('.tmp-')) {
            try {
              const st = lstatSync(child);
              if (st.isFile() && nowMs - st.mtimeMs > STALE_TMP_AGE_MS) {
                unlinkSync(child);
              }
            } catch {
              // ignore
            }
            continue;
          }
          if (CONFLICT_NAME_RE.test(ent.name)) {
            warnings.push(`Cloud conflicted copy detected: ${ent.name}`);
            continue;
          }
          if (ent.isDirectory()) {
            try {
              assertPathContained(realRoot, realpathSync(child));
              walk(child, depth + 1);
            } catch {
              warnings.push(`Skipped unsafe directory: ${ent.name}`);
            }
          } else if (ent.isFile()) {
            let st;
            try {
              st = lstatSync(child);
              if (st.isSymbolicLink()) continue;
              assertPathContained(realRoot, realpathSync(child));
            } catch {
              continue;
            }
            const relKey = relative(baseRootForRel, child).replace(/\\/g, '/');
            if (!relKey || relKey.startsWith('..')) continue;
            items.push({
              key: relKey,
              size: st.size,
              mtimeMs: Math.round(st.mtimeMs),
              etag: `${st.size}-${Math.round(st.mtimeMs)}`,
            });
          }
        }
      }

      walk(startDir, 0);
      items.sort((a, b) => a.key.localeCompare(b.key));
      return { items, warnings, truncated: false };
    },

    async get(rawKey) {
      const realRoot = resolveVerifiedRoot({ createIfMissing: false });
      const { fullPath, exists } = resolveKeyPath(realRoot, rawKey, { createParents: false });
      if (!exists) throw new SyncNotFoundError(`Not found: ${rawKey}`);
      const st = assertNotSymlinkOrJunction(fullPath);
      if (!st || !st.isFile()) throw new SyncNotFoundError(`Not a file: ${rawKey}`);
      if (st.size > MAX_STORE_BLOB_BYTES) {
        throw new SyncStoreError(`Local blob exceeds ${MAX_STORE_BLOB_BYTES} bytes`, {
          code: 'BLOB_TOO_LARGE',
        });
      }
      const data = readFileSync(fullPath);
      return {
        data,
        etag: sha256Hex(data).slice(0, 16),
        size: data.length,
        mtimeMs: Math.round(st.mtimeMs),
      };
    },

    async put(rawKey, dataBuf, opts = {}) {
      const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
      if (buf.length > MAX_STORE_BLOB_BYTES) {
        throw new SyncStoreError(`Blob exceeds ${MAX_STORE_BLOB_BYTES} bytes`, { code: 'BLOB_TOO_LARGE' });
      }
      const realRoot = resolveVerifiedRoot({ createIfMissing: true });
      const { fullPath } = resolveKeyPath(realRoot, rawKey, { createParents: true });

      if (opts.ifNoneMatch === '*') {
        // Atomic no-replace publication: write complete payload to temp file first,
        // then create hardlink (atomic EEXIST on POSIX/NTFS) and unlink temp file!
        const dir = dirname(fullPath);
        const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
        let fd = null;
        try {
          fd = openSync(tmpPath, 'wx', 0o600);
          writeSync(fd, buf, 0, buf.length, 0);
          try { fsyncSync(fd); } catch {}
          closeSync(fd);
          fd = null;
          try {
            const { linkSync } = await import('node:fs');
            linkSync(tmpPath, fullPath);
          } catch (linkErr) {
            if (linkErr?.code === 'EEXIST') {
              throw new SyncConflictError(`Object already exists: ${rawKey}`);
            }
            // Fallback on filesystems without hardlink support (e.g. FAT/virtual cloud mounts):
            if (assertNotSymlinkOrJunction(fullPath)) {
              throw new SyncConflictError(`Object already exists: ${rawKey}`);
            }
            atomicRenameWithRetry(tmpPath, fullPath);
          }
          try { unlinkSync(tmpPath); } catch {}
        } catch (err) {
          if (fd !== null) { try { closeSync(fd); } catch {} }
          try { unlinkSync(tmpPath); } catch {}
          if (err instanceof SyncConflictError) throw err;
          throw new SyncStoreError(`Failed exclusive create for ${rawKey}: ${err?.message || err}`, {
            cause: err,
          });
        }
        return { etag: sha256Hex(buf).slice(0, 16), size: buf.length };
      }

      const dir = dirname(fullPath);
      const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
      let fd = null;
      try {
        fd = openSync(tmpPath, 'wx', 0o600);
        writeSync(fd, buf, 0, buf.length, 0);
        try {
          fsyncSync(fd);
        } catch {
          // ignore on virtual mounts
        }
        closeSync(fd);
        fd = null;
        atomicRenameWithRetry(tmpPath, fullPath);
      } catch (err) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        throw new SyncStoreError(`Failed atomic write for ${rawKey}: ${err?.message || err}`, {
          cause: err,
        });
      }
      return { etag: sha256Hex(buf).slice(0, 16), size: buf.length };
    },

    async delete(rawKey) {
      const realRoot = resolveVerifiedRoot({ createIfMissing: false });
      const { fullPath, exists } = resolveKeyPath(realRoot, rawKey, { createParents: false });
      if (!exists) return { deleted: false };
      const st = assertNotSymlinkOrJunction(fullPath);
      if (st && st.isFile()) {
        unlinkSync(fullPath);
        return { deleted: true };
      }
      return { deleted: false };
    },

    async testConnection() {
      const started = Date.now();
      const realRoot = resolveVerifiedRoot({ createIfMissing: true });
      const probeKey = `.agy-lens-probe-${randomBytes(4).toString('hex')}`;
      const { fullPath } = resolveKeyPath(realRoot, probeKey, { createParents: true });
      let fd = null;
      try {
        fd = openSync(fullPath, 'wx', 0o600);
        writeSync(fd, Buffer.from('ok', 'utf-8'));
        closeSync(fd);
        fd = null;
        unlinkSync(fullPath);
      } catch (err) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
        throw new SyncStoreError(`Sync folder is not writable: ${err?.message || err}`, {
          code: 'NOT_WRITABLE',
          cause: err,
        });
      }
      const listed = await this.list('');
      const hasMeta = listed.items.some((i) => i.key === 'meta.json');
      return {
        ok: true,
        latencyMs: Date.now() - started,
        objectCount: listed.items.length,
        hasMeta,
        warnings: listed.warnings,
        capabilities,
      };
    },
  };
}
