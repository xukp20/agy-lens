/**
 * GitHub Private Repo Blob Store (`github` backend).
 *
 * Implements Codex P1-5 fixes:
 * - Raw media reads (`Accept: application/vnd.github.raw+json`) so blobs > 1 MiB (up to 4 MiB) work cleanly.
 * - Git Trees API listing (with fallback for empty repo / missing branch) avoiding 1,000-entry Contents cap.
 * - Dedicated branch auto-initialization (default `agy-lens-sync`) if repo is empty or branch doesn't exist yet.
 * - Serialized write queue per store instance + SHA-preserving conditional PUT (`ifMatch` / `ifNoneMatch`)
 *   with automatic single retry on branch-head 409/422 contention when no explicit precondition was violated.
 * - Primary & secondary rate-limit (`403`/`429` + `Retry-After` / `X-RateLimit-Remaining`) classification.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_STORE_BLOB_BYTES,
  SyncAuthError,
  SyncConflictError,
  SyncNotFoundError,
  SyncRateLimitError,
  SyncStoreError,
  normalizePrefix,
  parseRetryAfterMs,
  readResponseBufferBounded,
  safeSyncFetch,
  validateBlobKey,
  validateRemoteUrl,
} from './sync_store.mjs';
import { redactSecrets } from './sync_crypto.mjs';

const GITHUB_API_BASE = 'https://api.github.com';
const SAFE_REPO_PART_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;

let _ghProbeCache = { at: 0, value: null };

export function findGhBinary() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\GitHub CLI\\gh.exe',
          process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe') : '',
          process.env.USERPROFILE ? join(process.env.USERPROFILE, 'scoop', 'shims', 'gh.exe') : '',
        ]
      : ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, ['gh'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && existsSync(first)) return first;
  } catch {
    // not in PATH
  }
  return '';
}

export function probeGhCliStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && _ghProbeCache.value && now - _ghProbeCache.at < 60_000) {
    return _ghProbeCache.value;
  }
  const ghBin = findGhBinary();
  if (!ghBin) {
    const res = { available: false, loggedIn: false, owner: '' };
    _ghProbeCache = { at: now, value: res };
    return res;
  }
  try {
    const out = execFileSync(ghBin, ['auth', 'status'], {
      encoding: 'utf-8',
      timeout: 4000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const m = String(out || '').match(/Logged in to [^\s]+ account ([A-Za-z0-9-]+)/i);
    const res = { available: true, loggedIn: true, owner: m ? m[1] : '' };
    _ghProbeCache = { at: now, value: res };
    return res;
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    const logged = /Logged in to [^\s]+ account ([A-Za-z0-9-]+)/i.exec(combined);
    const res = logged
      ? { available: true, loggedIn: true, owner: logged[1] }
      : { available: true, loggedIn: false, owner: '' };
    _ghProbeCache = { at: now, value: res };
    return res;
  }
}

export function resolveGhCliToken() {
  const ghBin = findGhBinary();
  if (!ghBin) {
    throw new SyncAuthError('GitHub CLI (gh) is not installed on this machine');
  }
  try {
    const tok = execFileSync(ghBin, ['auth', 'token'], {
      encoding: 'utf-8',
      timeout: 8000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!tok) {
      throw new SyncAuthError('GitHub CLI (gh) is not logged in; run "gh auth login" first');
    }
    return tok;
  } catch (err) {
    if (err instanceof SyncAuthError) throw err;
    throw new SyncAuthError('GitHub CLI (gh) is not logged in; run "gh auth login" first');
  }
}

export function createGitHubPrivateRepo({ owner = '', repo = '', description = 'AGY Lens E2EE encrypted multi-device sync store' } = {}) {
  const cleanOwner = String(owner || '').trim();
  const cleanRepo = String(repo || '').trim();
  if (!cleanOwner || !SAFE_REPO_PART_RE.test(cleanOwner) || !cleanRepo || !SAFE_REPO_PART_RE.test(cleanRepo)) {
    throw new SyncStoreError('Valid GitHub owner and repo are required', { code: 'INVALID_CONFIG' });
  }
  const ghBin = findGhBinary();
  if (!ghBin) {
    throw new SyncAuthError('GitHub CLI (gh) is not installed on this machine');
  }
  const fullName = `${cleanOwner}/${cleanRepo}`;
  try {
    execFileSync(ghBin, ['repo', 'view', fullName, '--json', 'nameWithOwner,isPrivate'], {
      encoding: 'utf-8',
      timeout: 12_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, fullName, alreadyExists: true };
  } catch {
    // Does not exist yet -> create private repo
  }
  try {
    execFileSync(
      ghBin,
      ['repo', 'create', fullName, '--private', '--description', description],
      {
        encoding: 'utf-8',
        timeout: 20_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    return { ok: true, fullName, alreadyExists: false };
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '').trim().slice(0, 240);
    throw new SyncStoreError(`Failed to create GitHub private repo ${fullName}: ${stderr}`);
  }
}

function encodeGitHubPath(path) {
  return path
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
}

export function createGitHubBlobStore(storeConfig = {}, storeAuth = {}) {
  const owner = String(storeConfig.owner || '').trim();
  const repo = String(storeConfig.repo || '').trim();
  const branch = String(storeConfig.branch || 'agy-lens-sync').trim() || 'agy-lens-sync';
  const prefix = normalizePrefix(storeConfig.prefix || '');
  const authMode = String(storeConfig.authMode || 'pat').trim().toLowerCase() === 'gh_cli' ? 'gh_cli' : 'pat';
  const staticToken = String(storeAuth.token || '').trim();
  const apiUrl = validateRemoteUrl(String(storeConfig.apiBase || GITHUB_API_BASE).trim(), {
    allowLoopbackHttp: true,
  });
  const apiBase = `${apiUrl.origin}${apiUrl.pathname.replace(/\/+$/, '')}`;

  if (!owner || !SAFE_REPO_PART_RE.test(owner) || !repo || !SAFE_REPO_PART_RE.test(repo)) {
    throw new SyncStoreError('Valid GitHub owner and repo are required', { code: 'INVALID_CONFIG' });
  }
  if (!SAFE_BRANCH_RE.test(branch) || branch.includes('..')) {
    throw new SyncStoreError('Invalid GitHub branch name', { code: 'INVALID_CONFIG' });
  }
  if (authMode === 'pat' && !staticToken) {
    throw new SyncAuthError('GitHub Personal Access Token (PAT) is required');
  }

  let cachedGhToken = '';
  let cachedGhTokenAt = 0;
  function getToken() {
    if (authMode === 'pat') return staticToken;
    const now = Date.now();
    if (cachedGhToken && now - cachedGhTokenAt < 5 * 60_000) return cachedGhToken;
    cachedGhToken = resolveGhCliToken();
    cachedGhTokenAt = now;
    return cachedGhToken;
  }

  const capabilities = Object.freeze({
    completeListing: true,
    conditionalCreate: true,
    conditionalUpdate: true,
    readAfterWrite: true,
    supportsDelete: true,
    useImmutableGens: false,
    maxBlobBytes: MAX_STORE_BLOB_BYTES,
  });

  // Serialize writes on one branch to avoid GitHub Contents API head-ref 409 contention
  let writeChain = Promise.resolve();
  function runSerialized(fn) {
    const p = writeChain.then(fn, fn);
    writeChain = p.catch(() => {});
    return p;
  }

  function fullKeyPath(rawKey) {
    const key = validateBlobKey(rawKey);
    return prefix ? `${prefix}/${key}` : key;
  }

  function stripPrefix(fullPath) {
    if (!prefix) return fullPath;
    if (fullPath.startsWith(`${prefix}/`)) return fullPath.slice(prefix.length + 1);
    return null;
  }

  function baseHeaders(accept = 'application/vnd.github+json') {
    return {
      Authorization: `Bearer ${getToken()}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agy-lens-sync/2',
    };
  }

  async function classifyError(res, context) {
    let bodyText = '';
    const activeTok = authMode === 'pat' ? staticToken : cachedGhToken;
    try {
      const buf = await readResponseBufferBounded(res, 64 * 1024);
      bodyText = redactSecrets(buf.toString('utf-8'), activeTok ? [activeTok] : []);
    } catch {
      // ignore
    }
    const status = res.status;
    if (status === 401) {
      throw new SyncAuthError(`GitHub authentication failed (${context}): ${bodyText}`, { status });
    }
    if (status === 403 || status === 429) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      const retryAfter = res.headers.get('retry-after');
      if (status === 429 || remaining === '0' || retryAfter || /rate limit|secondary rate/i.test(bodyText)) {
        const retryAfterMs = parseRetryAfterMs(retryAfter, 15_000);
        throw new SyncRateLimitError(`GitHub rate limit (${context}): ${bodyText}`, {
          status,
          retryAfterMs,
        });
      }
      throw new SyncAuthError(`GitHub permission denied (${context}): ${bodyText}`, { status });
    }
    if (status === 404) {
      throw new SyncNotFoundError(`GitHub resource not found (${context})`, { status });
    }
    if (status === 409 || status === 422) {
      throw new SyncConflictError(`GitHub conflict (${context}): ${bodyText}`, { status });
    }
    throw new SyncStoreError(`GitHub API error HTTP ${status} (${context}): ${bodyText}`, {
      status,
      retryable: status >= 500,
    });
  }

  async function ensureBranchReady() {
    // Check if target branch exists
    const refUrl = `${apiBase}/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`;
    const refRes = await safeSyncFetch(refUrl, { headers: baseHeaders(), extraSecrets: [getToken()] });
    if (refRes.status === 200) return true;
    if (refRes.status !== 404 && refRes.status !== 409) {
      await classifyError(refRes, 'check branch');
    }

    // Check repo metadata to see default_branch
    const repoUrl = `${apiBase}/repos/${owner}/${repo}`;
    const repoRes = await safeSyncFetch(repoUrl, { headers: baseHeaders(), extraSecrets: [getToken()] });
    if (repoRes.status !== 200) await classifyError(repoRes, 'read repo');
    const repoJson = JSON.parse((await readResponseBufferBounded(repoRes, 256 * 1024)).toString('utf-8'));
    const defaultBranch = repoJson.default_branch || 'main';

    // Try branching off defaultBranch if it has commits
    const defRefUrl = `${apiBase}/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`;
    const defRes = await safeSyncFetch(defRefUrl, { headers: baseHeaders(), extraSecrets: [getToken()] });
    if (defRes.status === 200) {
      const defJson = JSON.parse((await readResponseBufferBounded(defRes, 256 * 1024)).toString('utf-8'));
      const baseSha = defJson?.object?.sha;
      if (baseSha && branch !== defaultBranch) {
        const createRefRes = await safeSyncFetch(`${apiBase}/repos/${owner}/${repo}/git/refs`, {
          method: 'POST',
          headers: { ...baseHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseSha }),
          extraSecrets: [getToken()],
        });
        if (createRefRes.status === 201 || createRefRes.status === 422) return true;
        await classifyError(createRefRes, 'create sync branch');
      }
      return true;
    }
    // Empty repo: GitHub Contents API initializes branch automatically on first PUT
    return false;
  }

  async function getFileMeta(path) {
    const url = `${apiBase}/repos/${owner}/${repo}/contents/${encodeGitHubPath(path)}?ref=${encodeURIComponent(branch)}`;
    const res = await safeSyncFetch(url, { headers: baseHeaders(), extraSecrets: [getToken()] });
    if (res.status === 404) return null;
    if (res.status !== 200) await classifyError(res, `stat ${path}`);
    // Contents API JSON includes base64 content for blobs up to 1 MiB (~1.4 MiB JSON); allow 2 MiB cap
    const json = JSON.parse((await readResponseBufferBounded(res, 2 * 1024 * 1024)).toString('utf-8'));
    if (Array.isArray(json) || json.type !== 'file') return null;
    return { sha: json.sha, size: Number(json.size || 0) };
  }

  return {
    type: 'github',
    capabilities,
    describeDestination() {
      const hostTag = apiBase !== GITHUB_API_BASE ? `${apiBase} :: ` : '';
      return `${hostTag}github.com/${owner}/${repo}@${branch}${prefix ? `/${prefix}` : ''}`;
    },

    async list(keyPrefix = '') {
      const subPrefix = keyPrefix ? normalizePrefix(keyPrefix) : '';
      const filterFullPrefix = prefix && subPrefix ? `${prefix}/${subPrefix}` : prefix || subPrefix;
      const treeUrl = `${apiBase}/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
      const res = await safeSyncFetch(treeUrl, { headers: baseHeaders(), extraSecrets: [getToken()] });
      if (res.status === 404 || res.status === 409) {
        return { items: [], warnings: [], truncated: false };
      }
      if (res.status !== 200) await classifyError(res, 'list tree');
      const json = JSON.parse((await readResponseBufferBounded(res, 4 * 1024 * 1024)).toString('utf-8'));
      const items = [];
      for (const entry of json.tree || []) {
        if (entry.type !== 'blob' || !entry.path) continue;
        if (filterFullPrefix && !entry.path.startsWith(`${filterFullPrefix}/`) && entry.path !== filterFullPrefix) {
          continue;
        }
        const rel = stripPrefix(entry.path);
        if (!rel) continue;
        items.push({
          key: rel,
          size: Number(entry.size || 0),
          etag: entry.sha || '',
        });
      }
      items.sort((a, b) => a.key.localeCompare(b.key));
      return {
        items,
        warnings: json.truncated ? ['GitHub tree listing truncated; consider pruning old shards'] : [],
        truncated: Boolean(json.truncated),
      };
    },

    async get(rawKey) {
      const path = fullKeyPath(rawKey);
      // Use raw media type so blobs up to 4 MiB work without Base64 1 MiB Contents API failure
      const url = `${apiBase}/repos/${owner}/${repo}/contents/${encodeGitHubPath(path)}?ref=${encodeURIComponent(branch)}`;
      const res = await safeSyncFetch(url, {
        headers: baseHeaders('application/vnd.github.raw+json'),
        extraSecrets: [getToken()],
      });
      if (res.status === 404) throw new SyncNotFoundError(`Not found: ${rawKey}`);
      if (res.status !== 200) await classifyError(res, `get ${rawKey}`);
      const data = await readResponseBufferBounded(res, MAX_STORE_BLOB_BYTES);
      const etag = (res.headers.get('etag') || '').replace(/^W\//, '').replace(/^"|"$/g, '');
      return { data, etag, size: data.length };
    },

    async put(rawKey, dataBuf, opts = {}) {
      const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
      if (buf.length > MAX_STORE_BLOB_BYTES) {
        throw new SyncStoreError(`Blob exceeds ${MAX_STORE_BLOB_BYTES} bytes`, { code: 'BLOB_TOO_LARGE' });
      }
      const path = fullKeyPath(rawKey);

      return runSerialized(async () => {
        await ensureBranchReady();
        const url = `${apiBase}/repos/${owner}/${repo}/contents/${encodeGitHubPath(path)}`;
        const maxAttempts = opts.ifMatch || opts.ifNoneMatch ? 1 : 2;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          let sha = undefined;
          if (opts.ifMatch) {
            sha = String(opts.ifMatch).replace(/^"|"$/g, '');
          } else if (opts.ifNoneMatch === '*') {
            const existing = await getFileMeta(path);
            if (existing) {
              throw new SyncConflictError(`Object already exists on GitHub: ${rawKey}`);
            }
          } else {
            const existing = await getFileMeta(path);
            if (existing) sha = existing.sha;
          }

          const bodyObj = {
            message: `agy-lens sync: ${rawKey}`,
            content: buf.toString('base64'),
            branch,
          };
          if (sha) bodyObj.sha = sha;

          const res = await safeSyncFetch(url, {
            method: 'PUT',
            headers: { ...baseHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj),
            extraSecrets: [getToken()],
          });
          if (res.status === 200 || res.status === 201) {
            const json = JSON.parse((await readResponseBufferBounded(res, 256 * 1024)).toString('utf-8'));
            return {
              etag: json?.content?.sha || '',
              size: buf.length,
            };
          }
          if ((res.status === 409 || res.status === 422) && attempt < maxAttempts) {
            continue;
          }
          await classifyError(res, `put ${rawKey}`);
        }
      });
    },

    async delete(rawKey) {
      const path = fullKeyPath(rawKey);
      return runSerialized(async () => {
        const existing = await getFileMeta(path);
        if (!existing) return { deleted: false };
        const url = `${apiBase}/repos/${owner}/${repo}/contents/${encodeGitHubPath(path)}`;
        const res = await safeSyncFetch(url, {
          method: 'DELETE',
          headers: { ...baseHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: `agy-lens sync delete: ${rawKey}`,
            sha: existing.sha,
            branch,
          }),
          extraSecrets: [getToken()],
        });
        if (res.status === 404) return { deleted: false };
        if (res.status !== 200) await classifyError(res, `delete ${rawKey}`);
        return { deleted: true };
      });
    },

    async testConnection() {
      const started = Date.now();
      const repoUrl = `${apiBase}/repos/${owner}/${repo}`;
      const res = await safeSyncFetch(repoUrl, { headers: baseHeaders(), extraSecrets: [getToken()] });
      if (res.status !== 200) await classifyError(res, 'test repo');
      const repoJson = JSON.parse((await readResponseBufferBounded(res, 256 * 1024)).toString('utf-8'));
      const perms = repoJson.permissions || {};
      if (perms.push === false) {
        throw new SyncAuthError('GitHub token lacks write (Contents: Read & Write) permission on this repository');
      }
      const listed = await this.list('');
      const hasMeta = listed.items.some((i) => i.key === 'meta.json');
      return {
        ok: true,
        latencyMs: Date.now() - started,
        objectCount: listed.items.length,
        hasMeta,
        privateRepo: Boolean(repoJson.private),
        warnings: repoJson.private ? listed.warnings : ['Repository is PUBLIC; a PRIVATE repository is strongly recommended even with E2EE', ...listed.warnings],
        capabilities,
      };
    },
  };
}
