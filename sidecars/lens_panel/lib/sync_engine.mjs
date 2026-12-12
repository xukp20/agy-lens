/**
 * AGY Lens Multi-Device Sync Engine (`lib/sync_engine.mjs`).
 *
 * Implements the full v2 protocol:
 * - Immutable content-addressed shards (`blobs/<sha256>.enc`, <= 512 KiB chunks) + atomic manifest commit
 *   (`manifest.enc` on conditional stores, immutable `gens/gen-<seq>-<hash8>.enc` on cloud folders).
 * - Interprocess writer lock (`sync_writer.lock`) + durable publication journal (`sync_pub_journal.json`)
 *   + in-process async mutex + equal-seq fork detection & quarantine.
 * - Order- and receiver-clock-independent CRDT reconciliation (immutable per-field versions,
 *   deterministic competing redirect resolution, durable tombstones, anchor conflict protection).
 * - Unified generation format shared across live sync, SSH bootstrap, and offline bundles.
 * - Consistent `withReadSnapshot` reads, `VACUUM INTO` backups with private ACLs (excluding credentials),
 *   destination-bound `storeAuth`, explicit `rememberMasterKey` opt-in, and service-layer `readOnly`.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_ACCOUNT_ID,
  ACCOUNT_COLORS,
  isDefaultPlaceholderName,
  normalizeAccountColor,
  normalizeAccountTier,
  normalizeExternalEmail,
  normalizeTierSource,
  rebuildAccountIntervals,
  resolveActiveAccountAt,
  suggestAccountNameFromEmail,
} from './accounts.mjs';
import { writeJsonAtomic, loadPricingState, calculateTurnCost, resolveRate } from './pricing.mjs';
import {
  PREFS_SYNC_STATE_FILE,
  PREFS_SYNC_LOCK_FILE,
  buildUserPrefsExportItems,
  clearGroupPrefsCheckpoint,
  getPeerAppliedPrefsSha,
  mergeAndApplyRemoteUserPrefs,
  replayPendingPrefsApply,
  withPrefsLock,
} from './prefs_sync.mjs';
import { withReadSnapshot, loadAccountQueryContext, queryRawTurnsInRange } from './turn_query.mjs';
import {
  CHUNK_TARGET_BYTES,
  DEFAULT_KDF_PARAMS,
  SYNC_CRYPTO_VERSION,
  computeKeyCheckHmac,
  computeMetaHeaderMac,
  decryptBlob,
  deriveMasterKey,
  encodeRecoveryKey,
  encryptBlob,
  enforcePrivatePermissions,
  formatRecoveryCard,
  generateSaltB64,
  isRecoveryKeyString,
  parseRecoveryKey,
  redactSecrets,
  sha256Hex,
  validateKdfParams,
  verifyKeyCheckHmac,
  verifyMetaHeaderMac,
} from './sync_crypto.mjs';
import {
  COARSE_BUCKET_MS,
  COARSE_RETENTION_MS,
  FINE_BUCKET_MS,
  FINE_RETENTION_MS,
  buildSyncMeta,
  computeDeterministicAnchorUid,
  computeDeterministicResetUid,
  ensureSyncSchema,
  evaluateRemoteRollupRow,
  listSyncPeers,
  loadSyncAliasResolver,
  mergeLcCustomJson,
  normalizeDeviceScope,
  sanitizeLcCustomMap,
} from './sync_schema.mjs';
import {
  SyncAuthError,
  SyncConflictError,
  SyncForkError,
  SyncNotFoundError,
  SyncReadOnlyError,
  SyncStoreError,
  assertPublicRoutableHost,
  completeScan,
  computeDestinationBinding,
  normalizePrefix,
  runWithConcurrency,
  sanitizeImportedStoreAuth,
  validateImportedRemoteStore,
  validateBlobKey,
  withSyncOps,
} from './sync_store.mjs';
import { createBlobStore } from './sync_store_factory.mjs';
import { probeGhCliStatus } from './sync_store_github.mjs';

export const SYNC_IDENTITY_FILE = 'sync_identity.json';
export const SYNC_CONFIG_FILE = 'sync_config.json';
export const SYNC_CREDENTIALS_FILE = 'sync_credentials.json';
export const SYNC_PUB_JOURNAL_FILE = 'sync_pub_journal.json';
export const SYNC_WRITER_LOCK_FILE = 'sync_writer.lock';
export const SYNC_BACKUPS_DIR = 'sync_backups';

const MAX_PEERS_ROLLUP_ROWS = 250_000;
const GENERATION_KEY_RE = /^machines\/(m_[a-f0-9]+)\/gens\/gen-(\d+)-([a-f0-9]+)\.enc$/;
const FUTURE_SKEW_POLICY_MS = 10 * 60_000;
const MAX_BACKUPS_COUNT = 10;
const MAX_BACKUPS_BYTES = 256 * 1024 * 1024;
const BLOB_GC_GRACE_MS = 24 * 3_600_000;
const WRITER_LOCK_STALE_MS = 5 * 60_000;
const LONG_CTX_THRESHOLD_DEFAULT = 200_000;

export function canonicalEmailAccountId(email) {
  const norm = normalizeExternalEmail(email);
  if (!norm) return null;
  return 'acc_e_' + createHash('sha256').update(norm, 'utf-8').digest('hex').slice(0, 12);
}

export function sanitizeMachineName(raw, fallback = '') {
  const s = String(raw || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 48);
  return s || fallback || 'agy-host';
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Load or atomically initialize per-machine identity (`sync_identity.json`).
 */
export function detectLocalSyncDefaults() {
  const home = homedir();
  const ghProbe = probeGhCliStatus();
  const res = {
    github: {
      owner: ghProbe.owner || '',
      repo: 'agy-lens-sync',
      branch: 'agy-lens-sync',
      source: ghProbe.owner ? 'gh' : '',
      ghAvailable: Boolean(ghProbe.available),
      ghLoggedIn: Boolean(ghProbe.loggedIn),
    },
    fs: { gdrive: '', onedrive: '', icloud: '', dropbox: '' },
  };

  // 1. GitHub owner fallback (read-only public handle from gh CLI hosts.yml or ~/.gitconfig; NEVER reads tokens)
  const ghUsernameRe = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
  if (!res.github.owner) {
    const ghHostsCandidates = [
      join(home, '.config', 'gh', 'hosts.yml'),
      process.env.APPDATA ? join(process.env.APPDATA, 'GitHub CLI', 'hosts.yml') : '',
    ].filter(Boolean);
    for (const hp of ghHostsCandidates) {
      try {
        if (!existsSync(hp)) continue;
        const txt = readFileSync(hp, 'utf-8');
        const m = txt.match(/^\s+user:\s*([^\s#]+)/m);
        if (m && ghUsernameRe.test(m[1])) {
          res.github.owner = m[1];
          res.github.source = 'gh';
          break;
        }
      } catch {
        // ignore
      }
    }
  }
  if (!res.github.owner) {
    try {
      const gcPath = join(home, '.gitconfig');
      if (existsSync(gcPath)) {
        const txt = readFileSync(gcPath, 'utf-8');
        const ghSec = txt.match(/\[github\][\s\S]*?(?=\n\[|$)/i);
        const mGh = ghSec?.[0]?.match(/^\s*user\s*=\s*([^\r\n#]+)/m);
        const ghUser = mGh ? mGh[1].trim() : '';
        if (ghUser && ghUsernameRe.test(ghUser)) {
          res.github.owner = ghUser;
          res.github.source = 'gitconfig';
        } else {
          const uSec = txt.match(/\[user\][\s\S]*?(?=\n\[|$)/i);
          const mU = uSec?.[0]?.match(/^\s*name\s*=\s*([^\r\n#]+)/m);
          const uName = mU ? mU[1].trim() : '';
          if (uName && ghUsernameRe.test(uName)) {
            res.github.owner = uName;
            res.github.source = 'gitconfig';
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. Local cloud sync folder roots (appending dedicated `agy-lens` subfolder)
  const firstExistingDir = (candidates) => {
    for (const c of candidates) {
      if (!c) continue;
      try {
        if (existsSync(c) && statSync(c).isDirectory()) return c;
      } catch {
        // ignore
      }
    }
    return '';
  };

  // Google Drive
  const gdriveCandidates = [];
  if (process.platform === 'win32') {
    for (const letter of ['G', 'D', 'E', 'F', 'H', 'I']) {
      gdriveCandidates.push(`${letter}:\\My Drive`, `${letter}:\\我的云端硬盘`);
    }
    gdriveCandidates.push(
      join(home, 'Google Drive'),
      join(home, 'My Drive'),
      'D:\\Files\\GoogleDrive'
    );
  } else if (process.platform === 'darwin') {
    try {
      const cs = join(home, 'Library', 'CloudStorage');
      if (existsSync(cs)) {
        for (const ent of readdirSync(cs)) {
          if (ent.startsWith('GoogleDrive-')) {
            gdriveCandidates.push(join(cs, ent, 'My Drive'), join(cs, ent));
          }
        }
      }
    } catch {
      // ignore
    }
    gdriveCandidates.push(join(home, 'Google Drive'));
  } else {
    gdriveCandidates.push(join(home, 'Google Drive'), join(home, 'google-drive'));
  }
  const gdRoot = firstExistingDir(gdriveCandidates);
  if (gdRoot) res.fs.gdrive = join(gdRoot, 'agy-lens');

  // OneDrive
  const odCandidates = [
    process.env.OneDrive,
    process.env.OneDriveConsumer,
    process.env.OneDriveCommercial,
    join(home, 'OneDrive'),
  ];
  if (process.platform === 'darwin') {
    try {
      const cs = join(home, 'Library', 'CloudStorage');
      if (existsSync(cs)) {
        for (const ent of readdirSync(cs)) {
          if (ent.startsWith('OneDrive-')) odCandidates.push(join(cs, ent));
        }
      }
    } catch {
      // ignore
    }
  }
  const odRoot = firstExistingDir(odCandidates);
  if (odRoot) res.fs.onedrive = join(odRoot, 'agy-lens');

  // iCloud Drive
  const icloudCandidates =
    process.platform === 'darwin'
      ? [join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs')]
      : process.platform === 'win32'
        ? [join(home, 'iCloudDrive')]
        : [];
  const icRoot = firstExistingDir(icloudCandidates);
  if (icRoot) res.fs.icloud = join(icRoot, 'agy-lens');

  // Dropbox
  const dbInfoPaths = [
    join(home, '.dropbox', 'info.json'),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Dropbox', 'info.json') : '',
    process.env.APPDATA ? join(process.env.APPDATA, 'Dropbox', 'info.json') : '',
  ].filter(Boolean);
  let dbRoot = '';
  for (const ip of dbInfoPaths) {
    const info = readJsonSafe(ip);
    const p = info?.personal?.path || info?.business?.path || '';
    if (p && existsSync(p)) {
      dbRoot = p;
      break;
    }
  }
  if (!dbRoot) dbRoot = firstExistingDir([join(home, 'Dropbox')]);
  if (dbRoot) res.fs.dropbox = join(dbRoot, 'agy-lens');

  return res;
}

export function loadOrCreateIdentity(dataDir, { readOnly = false } = {}) {
  const filePath = join(dataDir, SYNC_IDENTITY_FILE);
  const existing = readJsonSafe(filePath);
  if (existing && typeof existing.machineId === 'string' && existing.machineId.startsWith('m_')) {
    return {
      schemaVersion: 2,
      machineId: existing.machineId,
      datasetId: existing.datasetId || `ds_${sha256Hex(existing.machineId).slice(0, 16)}`,
      displayName: sanitizeMachineName(existing.displayName, hostname()),
      platform: existing.platform || process.platform,
      arch: existing.arch || process.arch,
      createdAt: Number(existing.createdAt || Date.now()),
    };
  }
  const identity = {
    schemaVersion: 2,
    machineId: `m_${randomBytes(8).toString('hex')}`,
    datasetId: `ds_${randomBytes(8).toString('hex')}`,
    displayName: sanitizeMachineName(hostname(), 'agy-host'),
    platform: process.platform,
    arch: process.arch,
    createdAt: Date.now(),
  };
  if (!readOnly && dataDir) {
    mkdirSync(dataDir, { recursive: true });
    try {
      const fd = openSync(filePath, 'wx', 0o600);
      writeSync(fd, JSON.stringify(identity, null, 2) + '\n');
      closeSync(fd);
      enforcePrivatePermissions(filePath);
    } catch (err) {
      if (err?.code === 'EEXIST') {
        const raced = readJsonSafe(filePath);
        if (raced?.machineId) return raced;
      }
    }
  }
  return identity;
}

/**
 * Compute next background auto-sync delay (ms) using wall-clock elapsed time since the last sync,
 * so machines waking from sleep or booting after long offline gaps catch up quickly (5–15s grace)
 * instead of waiting a full interval from scratch, while quick restarts only wait the remainder.
 */
export function computeNextAutoSyncDelayMs({
  autoSyncMinutes = 0,
  lastPushAt = 0,
  lastPullAt = 0,
  consecutiveErrors = 0,
  nowMs = Date.now(),
  randomFn = Math.random,
} = {}) {
  const mins = Number(autoSyncMinutes || 0);
  if (!Number.isFinite(mins) || mins <= 0) return null;
  const baseMs = Math.max(1, mins) * 60_000;
  const rnd = Math.min(0.999999, Math.max(0, Number(randomFn?.() ?? 0)));
  const jitterMs = Math.floor(rnd * 15_000);
  const errs = Math.max(0, Math.floor(Number(consecutiveErrors || 0)));
  if (errs > 0) {
    // Exponential retry starting at 30s (30s -> 1m -> 2m -> 4m -> ...), strictly capped at `baseMs` even after jitter
    const retryMs = Math.min(baseMs, 30_000 * Math.pow(2, Math.min(12, errs - 1)));
    const retryJitter = Math.floor(rnd * (retryMs < 120_000 ? 5_000 : 15_000));
    return Math.min(baseMs, retryMs + retryJitter);
  }
  const lastSyncAt = Math.max(Number(lastPushAt || 0), Number(lastPullAt || 0));
  if (lastSyncAt > 0) {
    const elapsed = Math.max(0, nowMs - lastSyncAt);
    if (elapsed >= baseMs) {
      // Already overdue after power-off/sleep: brief 5–15s grace for network readiness + peer de-sync
      return 5_000 + Math.floor(rnd * 10_000);
    }
    return baseMs - elapsed + jitterMs;
  }
  return baseMs + jitterMs;
}

export function defaultSyncConfig() {
  return {
    schemaVersion: 2,
    enabled: false,
    syncGroupId: '',
    keyEpoch: 1,
    kdfParams: { ...DEFAULT_KDF_PARAMS },
    kdfSaltB64: '',
    store: null,
    activeProfileId: '',
    profiles: [],
    autoSyncMinutes: 0,
    discoveryIntervalMs: 30 * 60_000,
    defaultAnalyticsDeviceScope: 'local_only',
    probeRole: 'auto', // 'auto' | 'primary' | 'passive'
    rememberMasterKey: false,
    shareRemoteProfiles: true,
    shareRemoteCredentials: false, // Claude P0-1: strict opt-in for E2EE credential sharing across peers
    autoFollowMigration: false, // Opt-in: automatically verify HMAC & follow peer migration notices on next sync
    syncPreferences: false, // Opt-in: cross-device E2EE sync for whitelisted display/quota/pricing preferences
    profileTombstones: {}, // destinationBinding -> { deletedAt, originMachineId }
    pendingMigrationNotice: null,
    dismissedMigrationNoticeIds: [],
    localSeq: 0,
    lastManifestSha256: '',
    lastManifestEtag: '',
    uploadedBlobs: {}, // sha256 -> { key, uploadedAt }
    prevManifestBlobs: [], // keep 1 generation grace for GC
    lastPushAt: 0,
    lastPullAt: 0,
    lastError: '',
  };
}

export function loadSyncConfig(dataDir) {
  const raw = readJsonSafe(join(dataDir, SYNC_CONFIG_FILE));
  if (!raw || typeof raw !== 'object') return defaultSyncConfig();
  return {
    ...defaultSyncConfig(),
    ...raw,
    kdfParams: raw.kdfParams || { ...DEFAULT_KDF_PARAMS },
    activeProfileId: String(raw.activeProfileId || ''),
    profiles: Array.isArray(raw.profiles) ? raw.profiles.filter((p) => p && typeof p === 'object' && p.id && p.store?.type) : [],
    shareRemoteProfiles: raw.shareRemoteProfiles !== false,
    shareRemoteCredentials: Boolean(raw.shareRemoteCredentials),
    autoFollowMigration: Boolean(raw.autoFollowMigration),
    syncPreferences: Boolean(raw.syncPreferences),
    profileTombstones: raw.profileTombstones && typeof raw.profileTombstones === 'object' ? raw.profileTombstones : {},
    pendingMigrationNotice:
      raw.pendingMigrationNotice && typeof raw.pendingMigrationNotice === 'object' ? raw.pendingMigrationNotice : null,
    dismissedMigrationNoticeIds: Array.isArray(raw.dismissedMigrationNoticeIds)
      ? raw.dismissedMigrationNoticeIds.map(String).slice(-50)
      : [],
    uploadedBlobs: raw.uploadedBlobs && typeof raw.uploadedBlobs === 'object' ? raw.uploadedBlobs : {},
    prevManifestBlobs: Array.isArray(raw.prevManifestBlobs) ? raw.prevManifestBlobs : [],
    defaultAnalyticsDeviceScope: normalizeDeviceScope(raw.defaultAnalyticsDeviceScope, 'local_only'),
  };
}

export function saveSyncConfig(dataDir, cfg) {
  mkdirSync(dataDir, { recursive: true });
  writeJsonAtomic(join(dataDir, SYNC_CONFIG_FILE), cfg, true);
}

/**
 * Reload latest sync_config.json from disk and apply an atomic patch so concurrent CLI/UI
 * operations (e.g. saving a new profile while pull() is awaiting network I/O) are never clobbered.
 */
function patchSyncConfig(dataDir, mutator) {
  const fresh = loadSyncConfig(dataDir);
  mutator(fresh);
  saveSyncConfig(dataDir, fresh);
  return fresh;
}

/**
 * Atomic locked read-modify-write for BOTH sync_credentials.json and sync_config.json (Claude P1-7).
 * Writes credentials first (with private ACL) then config so a crash never leaves config pointing to missing creds.
 */
function patchSyncConfigAndCredentials(dataDir, mutator, { holdLockAlready = false } = {}) {
  const release = holdLockAlready ? () => {} : acquireInterprocessWriterLock(dataDir);
  try {
    const freshCfg = loadSyncConfig(dataDir);
    const freshCreds = loadSyncCredentials(dataDir);
    const mutated = mutator(freshCfg, freshCreds);
    if (mutated !== false) {
      saveSyncCredentials(dataDir, freshCreds);
      saveSyncConfig(dataDir, freshCfg);
    }
    return { cfg: freshCfg, creds: freshCreds };
  } finally {
    release();
  }
}

// Derive legacy bindings only from the persisted destination, never an incoming
// configure/test request. A path change must still require its own credentials.
function upgradeS3Bindings(cfg, creds) {
  let changed = false;
  function upgrade(store, entry) {
    if (store?.type !== 's3' || !entry?.destinationBinding || !URL.canParse(store.endpoint)) return;
    const binding = computeDestinationBinding(store);
    const legacy = computeDestinationBinding({ ...store, endpoint: new URL(store.endpoint).origin });
    if (binding !== legacy && entry.destinationBinding === legacy) {
      entry.destinationBinding = binding;
      changed = true;
    }
  }
  upgrade(cfg.store, creds);
  for (const p of cfg.profiles) upgrade(p.store, creds.profileAuthById[p.id]);
  return changed;
}

export function loadSyncCredentials(dataDir, { persistUpgrade = false } = {}) {
  const raw = readJsonSafe(join(dataDir, SYNC_CREDENTIALS_FILE));
  if (!raw || typeof raw !== 'object') {
    return {
      schemaVersion: 2,
      destinationBinding: '',
      keyCheckHmacB64: '',
      masterKeyB64: '',
      storeAuth: {},
      profileAuthById: {},
    };
  }
  const creds = {
    schemaVersion: 2,
    destinationBinding: String(raw.destinationBinding || ''),
    keyCheckHmacB64: String(raw.keyCheckHmacB64 || ''),
    masterKeyB64: String(raw.masterKeyB64 || ''),
    storeAuth: raw.storeAuth && typeof raw.storeAuth === 'object' ? raw.storeAuth : {},
    profileAuthById: raw.profileAuthById && typeof raw.profileAuthById === 'object' ? raw.profileAuthById : {},
  };
  if (creds.destinationBinding.startsWith('s3:') ||
      Object.values(creds.profileAuthById).some((p) => String(p?.destinationBinding).startsWith('s3:'))) {
    if (upgradeS3Bindings(loadSyncConfig(dataDir), creds) && persistUpgrade) {
      const release = acquireInterprocessWriterLock(dataDir);
      try {
        const fresh = loadSyncCredentials(dataDir);
        saveSyncCredentials(dataDir, fresh);
        return fresh;
      } finally {
        release();
      }
    }
  }
  return creds;
}

export function saveSyncCredentials(dataDir, creds) {
  mkdirSync(dataDir, { recursive: true });
  const filePath = join(dataDir, SYNC_CREDENTIALS_FILE);
  writeJsonAtomic(filePath, creds, true);
  enforcePrivatePermissions(filePath);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Interprocess exclusive writer lock (`sync_writer.lock`) with owner-token release guard
 * and dead-PID-only stale eviction (never evicts a live PID!).
 */
function acquireInterprocessWriterLock(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, SYNC_WRITER_LOCK_FILE);
  const ownerToken = randomBytes(12).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, token: ownerToken, at: Date.now() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, payload);
      closeSync(fd);
      return () => {
        try {
          const cur = readJsonSafe(lockPath);
          if (cur && cur.token === ownerToken) {
            unlinkSync(lockPath);
          }
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const existing = readJsonSafe(lockPath);
      const alive = existing?.pid ? isPidAlive(Number(existing.pid)) : false;
      const ageMs = existing?.at ? Date.now() - Number(existing.at) : 0;
      // Only evict when PID is genuinely dead (or malformed lock older than stale threshold)
      if (!alive && (existing?.pid || ageMs > WRITER_LOCK_STALE_MS)) {
        try {
          unlinkSync(lockPath);
          continue;
        } catch {
          // fall through
        }
      }
      throw new SyncConflictError('Another AGY Lens process is currently publishing a sync generation; retry shortly');
    }
  }
  throw new SyncConflictError('Could not acquire sync writer lock');
}

function getDirTotalBytes(dirPath) {
  let total = 0;
  try {
    for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
      const full = join(dirPath, ent.name);
      if (ent.isDirectory()) total += getDirTotalBytes(full);
      else if (ent.isFile()) total += statSync(full).size;
    }
  } catch {
    // ignore
  }
  return total;
}

/**
 * Create a consistent pre-import SQLite backup via `VACUUM INTO` (never raw WAL file-copy).
 * Excludes `sync_credentials.json`, enforces private ACLs, and preserves at least the last known-good backup.
 */
export function createPreImportBackup(db, dataDir, reason = 'sync') {
  if (!db || !dataDir) return null;
  const backupsRoot = join(dataDir, SYNC_BACKUPS_DIR);
  mkdirSync(backupsRoot, { recursive: true });
  enforcePrivatePermissions(backupsRoot, { isDir: true });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const folderName = `${ts}_${String(reason).replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const backupDir = join(backupsRoot, folderName);
  mkdirSync(backupDir, { recursive: true });
  enforcePrivatePermissions(backupDir, { isDir: true });

  const targetDbPath = join(backupDir, 'telemetry_cache.db');
  // Escape single quotes for SQLite string literal in VACUUM INTO
  const escaped = targetDbPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  enforcePrivatePermissions(targetDbPath);

  // Also back up non-secret sync_config.json, sync_identity.json & prefs_sync_state.json (NEVER sync_credentials.json)
  for (const name of [SYNC_IDENTITY_FILE, SYNC_CONFIG_FILE, PREFS_SYNC_STATE_FILE]) {
    const src = join(dataDir, name);
    if (existsSync(src)) {
      const content = readFileSync(src, 'utf-8');
      writeJsonAtomic(join(backupDir, name), JSON.parse(content), true);
    }
  }

  // Enforce retention policy (<= 10 backups & <= 256 MiB) while ALWAYS preserving the newest backup
  try {
    const entries = readdirSync(backupsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => ({ name: e.name, full: join(backupsRoot, e.name) }))
      .sort((a, b) => b.name.localeCompare(a.name)); // newest first

    let totalBytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const sz = getDirTotalBytes(entries[i].full);
      const keep = i === 0 || (i < MAX_BACKUPS_COUNT && totalBytes + sz <= MAX_BACKUPS_BYTES);
      if (keep) {
        totalBytes += sz;
      } else {
        rmSync(entries[i].full, { recursive: true, force: true });
      }
    }
  } catch {
    // ignore cleanup errors
  }

  return backupDir;
}

/**
 * Compare two immutable field version tuples: (versionTs, versionSeq, authorMachineId).
 * Strictly order-independent and receiver-clock-independent!
 */
function compareFieldVersion(a, b) {
  const tsA = Number(a?.versionTs || 0);
  const tsB = Number(b?.versionTs || 0);
  if (tsA !== tsB) return tsA > tsB ? 1 : -1;
  const seqA = Number(a?.versionSeq || 0);
  const seqB = Number(b?.versionSeq || 0);
  if (seqA !== seqB) return seqA > seqB ? 1 : -1;
  const authA = String(a?.authorMachineId || '');
  const authB = String(b?.authorMachineId || '');
  if (authA === authB) return 0;
  return authA > authB ? 1 : -1;
}

function parseFieldVersions(jsonStr, row, fallbackAuthor) {
  let parsed = {};
  try {
    parsed = JSON.parse(jsonStr || '{}') || {};
  } catch {
    parsed = {};
  }
  const baseTs = Number(row.updated_at || row.created_at || 0);
  const author = row.origin_machine_id || fallbackAuthor || '';
  const fields = ['name', 'color', 'note', 'external_email', 'sort_order', 'archived_at'];
  const out = {};
  for (const f of fields) {
    if (parsed[f] && typeof parsed[f] === 'object') {
      out[f] = {
        value: parsed[f].value !== undefined ? parsed[f].value : row[f],
        versionTs: Number(parsed[f].versionTs || baseTs),
        versionSeq: Number(parsed[f].versionSeq || 1),
        authorMachineId: String(parsed[f].authorMachineId || author),
      };
    } else {
      out[f] = {
        value: row[f],
        versionTs: baseTs,
        versionSeq: 1,
        authorMachineId: author,
      };
    }
  }
  if (parsed.tier && typeof parsed.tier === 'object') {
    const tierSource = normalizeTierSource(parsed.tier.source ?? row.tier_source);
    const versionTs = Number(parsed.tier.versionTs || row.tier_changed_at || baseTs);
    const tierAuthor = String(parsed.tier.authorMachineId || author);
    const hasExplicitChangedAt = Object.prototype.hasOwnProperty.call(parsed.tier, 'changedAt');
    const tierObj = {
      value: normalizeAccountTier(parsed.tier.value ?? row.tier),
      source: tierSource,
      versionTs,
      versionSeq: Number(parsed.tier.versionSeq || 1),
      authorMachineId: tierAuthor,
    };
    if (hasExplicitChangedAt) {
      tierObj.changedAt = parsed.tier.changedAt != null ? Math.round(Number(parsed.tier.changedAt)) : null;
    } else if (parsed.tier.changedAtImplicit) {
      // Relayed legacy version where this peer kept its own NULL cutoff on a same-tier merge:
      // never promote the relayed NULL into an authoritative `changedAt: null` that would wipe the author's cutoff.
      tierObj.changedAtImplicit = true;
    } else if (row.tier_changed_at == null) {
      // On legacy v1.16 rows lacking explicit `changedAt`, a NULL `tier_changed_at` is unambiguously
      // an initial `unknown -> tier` classification (never produced by the v1.16 versionTs poison bug),
      // so emit `changedAt: null` authoritatively to heal poisoned peers. Conversely, a non-null legacy
      // `tier_changed_at` is left implicit so genuine cutoffs survive locally without overwriting a peer's NULL.
      tierObj.changedAt = null;
    }
    out.tier = tierObj;
  } else {
    out.tier = {
      value: normalizeAccountTier(row.tier),
      source: normalizeTierSource(row.tier_source),
      changedAt: row.tier_changed_at != null ? Math.round(Number(row.tier_changed_at)) : null,
      versionTs: Number(row.tier_changed_at || baseTs),
      versionSeq: 1,
      authorMachineId: author,
    };
  }
  return out;
}

/**
 * Deterministic tier merge supporting both manual precedence AND explicit override-clear.
 */
function pickWinningTierVersion(localTier, remoteTier) {
  // If one has a strictly newer timestamp (e.g. user explicitly cleared a manual override back to auto),
  // newer explicit mutation wins; if timestamps tie or auto tries to overwrite manual at equal/older ts, manual wins.
  const cmpTs = Number(remoteTier.versionTs || 0) - Number(localTier.versionTs || 0);
  if (cmpTs !== 0) {
    // Only let auto_plan_tier beat manual if remote explicitly bumped versionSeq/versionTs AFTER manual
    if (remoteTier.source === 'auto_plan_tier' && localTier.source === 'manual' && remoteTier.value === 'unknown') {
      return cmpTs > 0 ? remoteTier : localTier;
    }
    return cmpTs > 0 ? remoteTier : localTier;
  }
  const rank = (t) => (t.source === 'manual' && t.value !== 'unknown' ? 2 : t.value !== 'unknown' ? 1 : 0);
  if (rank(remoteTier) !== rank(localTier)) {
    return rank(remoteTier) > rank(localTier) ? remoteTier : localTier;
  }
  const cmpFv = compareFieldVersion(remoteTier, localTier);
  if (cmpFv !== 0) {
    return cmpFv > 0 ? remoteTier : localTier;
  }
  // Exact version tie (same versionTs, versionSeq, authorMachineId): prefer the version carrying
  // an explicit authoritative `changedAt` so upgraded author peers heal legacy v1.16 copies cleanly.
  const remoteExplicit = Object.prototype.hasOwnProperty.call(remoteTier, 'changedAt');
  const localExplicit = Object.prototype.hasOwnProperty.call(localTier, 'changedAt');
  if (remoteExplicit && !localExplicit) return remoteTier;
  return localTier;
}

/**
 * Split an array of records into chunks whose serialized gzipped+encrypted size stays <= CHUNK_TARGET_BYTES.
 */
function chunkItemsBySize(items, maxRawTargetBytes = CHUNK_TARGET_BYTES * 2) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const chunks = [];
  let cur = [];
  let estBytes = 2;
  for (const item of items) {
    const s = Buffer.byteLength(JSON.stringify(item), 'utf-8') + 1;
    if (cur.length > 0 && estBytes + s > maxRawTargetBytes) {
      chunks.push(cur);
      cur = [item];
      estBytes = 2 + s;
    } else {
      cur.push(item);
      estBytes += s;
    }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * Build a complete, privacy-safe unified generation payload from local SQLite
 * inside a single consistent `withReadSnapshot` (no network I/O).
 */
export function buildLocalGeneration(
  db,
  identity,
  {
    seq,
    appVersion = '',
    pricingVersion = 'v1',
    pricingState = null,
    nowMs = Date.now(),
    prevManifestSha256 = '',
    portable = false,
    includePeers = false,
    dryRun = false,
    monthCache = null,
  } = {}
) {
  if (!dryRun) ensureSyncSchema(db, { localMachineId: identity.machineId });
  // Single hour-aligned resolution cutoff separating 1-min fine buckets (>= fineCutoffMs) from 1-hr coarse buckets (< fineCutoffMs)
  const fineCutoffMs = Math.floor((nowMs - FINE_RETENTION_MS) / COARSE_BUCKET_MS) * COARSE_BUCKET_MS;
  const coarseMinMs = nowMs - COARSE_RETENTION_MS;

  return withReadSnapshot(db, () => {
    const accRows = db.prepare('SELECT * FROM accounts ORDER BY sort_order ASC, created_at ASC').all();
    const localToExportAccId = new Map();
    const exportedAccounts = [];

    for (const row of accRows) {
      const email = normalizeExternalEmail(row.external_email);
      if (row.id === DEFAULT_ACCOUNT_ID && !email) {
        // Codex P0-6: unbound default stays machine-scoped so anonymous defaults never collide
        localToExportAccId.set(DEFAULT_ACCOUNT_ID, `default@${identity.machineId}`);
        continue;
      }
      const exportId = row.id === DEFAULT_ACCOUNT_ID && email ? canonicalEmailAccountId(email) : row.id;
      localToExportAccId.set(row.id, exportId);
      const versions = parseFieldVersions(row.field_versions_json, row, identity.machineId);
      exportedAccounts.push({
        id: exportId,
        name: row.name,
        color: row.color,
        note: row.note || '',
        externalEmail: email,
        tier: normalizeAccountTier(row.tier),
        tierSource: normalizeTierSource(row.tier_source),
        tierChangedAt: row.tier_changed_at ?? null,
        sortOrder: Number(row.sort_order || 0),
        createdAt: Number(row.created_at || nowMs),
        updatedAt: Number(row.updated_at || row.created_at || nowMs),
        archivedAt: row.archived_at ?? null,
        originMachineId: row.origin_machine_id || identity.machineId,
        fieldVersions: versions,
      });
    }

    const tombstones = db
      .prepare('SELECT kind, entity_id, merged_into, deleted_at, origin_machine_id FROM sync_tombstones')
      .all()
      .map((t) => {
        const rawEntity = t.entity_id || '';
        const rawMerged = t.merged_into || '';
        const canonicalEntity =
          t.kind === 'account_merge' && rawEntity ? localToExportAccId.get(rawEntity) || rawEntity : rawEntity;
        const canonicalMerged =
          t.kind === 'account_merge' && rawMerged ? localToExportAccId.get(rawMerged) || rawMerged : rawMerged;
        return {
          kind: t.kind,
          entityId: canonicalEntity,
          mergedInto: canonicalMerged,
          deletedAt: Number(t.deleted_at || 0),
          originMachineId: t.origin_machine_id || identity.machineId,
        };
      })
      .filter((t) => {
        if (t.kind !== 'account_merge') return true;
        // Never export machine-local unbound default redirects or self-redirects across devices
        if (
          !t.entityId ||
          !t.mergedInto ||
          t.mergedInto === t.entityId ||
          t.entityId.startsWith('default@') ||
          t.mergedInto.startsWith('default@')
        ) {
          return false;
        }
        return true;
      });
    const tombstonedAnchorUids = new Set(
      tombstones.filter((t) => t.kind === 'quota_anchor').map((t) => t.entityId)
    );
    const tombstonedResetUids = new Set(
      tombstones.filter((t) => t.kind === 'quota_reset').map((t) => t.entityId)
    );

    const anchorRows = db.prepare('SELECT * FROM quota_anchors ORDER BY captured_at ASC, id ASC').all();
    const quotaAnchors = [];
    for (const a of anchorRows) {
      const localAcc = a.account_id || DEFAULT_ACCOUNT_ID;
      const exportAcc = localToExportAccId.get(localAcc);
      // Do not export unbound default anchors into shared quota pool
      if (!exportAcc || exportAcc.startsWith('default@')) continue;
      const uid = a.anchor_uid || computeDeterministicAnchorUid(a, a.origin_machine_id || identity.machineId);
      if (tombstonedAnchorUids.has(uid)) continue;
      quotaAnchors.push({
        anchorUid: uid,
        accountId: exportAcc,
        pool: a.pool,
        windowType: a.window_type,
        remainingPct: Number(a.remaining_pct),
        precisionStep: Number(a.precision_step || 1),
        capturedAt: Number(a.captured_at),
        resetAt: a.reset_at ?? null,
        resetSource: a.reset_source || '',
        resetPrecisionMs: a.reset_precision_ms ?? null,
        anchorSource: a.anchor_source || 'manual',
        note: a.note || '',
        createdAt: Number(a.created_at || a.captured_at),
        originMachineId: a.origin_machine_id || identity.machineId,
        probeStartedAt: a.probe_started_at ?? null,
        probeFinishedAt: a.probe_finished_at ?? null,
        poolScope: a.pool_scope || 'shared',
      });
    }

    const resetRows = db.prepare('SELECT * FROM quota_global_resets ORDER BY reset_at ASC, id ASC').all();
    const quotaGlobalResets = [];
    for (const r of resetRows) {
      const uid = r.reset_uid || computeDeterministicResetUid(r, r.origin_machine_id || identity.machineId);
      if (tombstonedResetUids.has(uid)) continue;
      quotaGlobalResets.push({
        resetUid: uid,
        resetAt: Number(r.reset_at),
        pools: r.pools || 'gemini',
        windows: r.windows || '7d,5h',
        note: r.note || '',
        createdAt: Number(r.created_at || r.reset_at),
        originMachineId: r.origin_machine_id || identity.machineId,
      });
    }

    // Active accounts snapshot (strictly read-only fleet visibility; never mutates peer timelines)
    const activeDesktop = resolveActiveAccountAt(db, { source: 'desktop', atMs: nowMs }).accountId;
    const activeCli = resolveActiveAccountAt(db, { source: 'cli', atMs: nowMs }).accountId;
    const activeAccounts = {
      desktop: localToExportAccId.get(activeDesktop) || activeDesktop,
      cli: localToExportAccId.get(activeCli) || activeCli,
    };

    // Build OWN rollups only (never re-export remote_usage_rollups!)
    const accCtx = loadAccountQueryContext(db);
    // Only whole UTC months strictly inside both retention boundaries are
    // reusable. total_changes covers same-connection edits; data_version
    // covers other writers. The cache is private to this engine's pushes.
    const monthStart = (ms) => Date.parse(new Date(ms).toISOString().slice(0, 7) + '-01T00:00:00Z');
    const oldest = new Date(coarseMinMs);
    const coldStart = Date.UTC(oldest.getUTCFullYear(), oldest.getUTCMonth() + 1, 1);
    const coldEnd = monthStart(fineCutoffMs);
    const revision = monthCache && sha256Hex(JSON.stringify([
      db.prepare('SELECT total_changes() AS n').get().n - monthCache.contactWrites,
      db.prepare('PRAGMA data_version').get().data_version,
      coldStart, coldEnd, identity.machineId, [...localToExportAccId], [...accCtx.intervalsBySource],
      [...accCtx.overridesMap], pricingState?.defaults, pricingState?.overrides,
      pricingState?.remote?.cacheVersion, pricingState?.remote?.models,
      pricingState?.remote?.fetchedAt && Object.values(pricingState.remote.models || {}).some((r) => r && !r.effective_from)
        ? new Date(pricingState.remote.fetchedAt).toISOString().slice(0, 10) : null,
    ]));
    const reuse = monthCache && monthCache.revision === revision;
    const readTurns = (startExcl, endIncl) => queryRawTurnsInRange(db, {
      allowedSources: ['desktop', 'cli'],
      startExcl,
      endIncl,
      accountId: 'all',
      accCtx,
      includeNullCompleted: false,
      enrichAccount: true,
    });

    const rawTurns = reuse
      ? readTurns(coarseMinMs - 1, coldStart - 1).concat(readTurns(coldEnd - 1, nowMs))
      : readTurns(coarseMinMs - 1, nowMs);
    const recentMap = new Map();
    const monthsMap = new Map(); // yyyy-mm -> Map(bucketKey -> row)
    let minTurnMs = Infinity;
    let maxTurnMs = 0;

    for (const t of rawTurns) {
      const ts = Number(t.completed_at_ms || 0);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (ts < minTurnMs) minTurnMs = ts;
      if (ts > maxTurnMs) maxTurnMs = ts;

      const localAcc = t.resolved_acc || DEFAULT_ACCOUNT_ID;
      const exportAcc = localToExportAccId.get(localAcc) || (localAcc === DEFAULT_ACCOUNT_ID ? `default@${identity.machineId}` : localAcc);
      const isFine = ts >= fineCutoffMs;
      const bucketSize = isFine ? FINE_BUCKET_MS : COARSE_BUCKET_MS;
      const bucketMs = Math.floor(ts / bucketSize) * bucketSize;
      const src = t.source === 'cli' ? 'cli' : 'desktop';
      const modelId = String(t.canonical_model_id || 'unknown');
      const pool = String(t.pool || 'gemini');
      const totalPrompt = Number(t.uncached_in || 0) + Number(t.cache_read || 0) + Number(t.cache_create || 0);
      // Keep base `longCtx` strictly in v1.17-compatible 200k semantics so mixed-version peers
      // never observe corrupted token totals or mispriced 200k buckets.
      const longCtx = totalPrompt > LONG_CTX_THRESHOLD_DEFAULT ? 1 : 0;
      const effRate = pricingState ? resolveRate(modelId, ts, pricingState) : null;
      const effThr =
        effRate && Number(effRate.long_context_threshold) > 0 && Number.isFinite(Number(effRate.long_context_threshold))
          ? Number(effRate.long_context_threshold)
          : 0;
      const hasCustomThr = effThr > 0 && effThr !== LONG_CTX_THRESHOLD_DEFAULT;

      const key = `${exportAcc}|${bucketMs}|${bucketSize}|${src}|${modelId}|${pool}|${longCtx}`;
      let targetMap;
      if (isFine) {
        targetMap = recentMap;
      } else {
        const month = new Date(bucketMs).toISOString().slice(0, 7);
        targetMap = monthsMap.get(month);
        if (!targetMap) {
          targetMap = new Map();
          monthsMap.set(month, targetMap);
        }
      }

      let agg = targetMap.get(key);
      if (!agg) {
        agg = {
          accountId: exportAcc,
          bucketMs,
          bucketSizeMs: bucketSize,
          source: src,
          canonicalModelId: modelId,
          pool,
          longCtx,
          turnsCount: 0,
          uncachedIn: 0,
          cacheRead: 0,
          cacheCreate: 0,
          thinkingOut: 0,
          visibleOut: 0,
          totalOut: 0,
          firstTurnMs: ts,
          lastTurnMs: ts,
        };
        targetMap.set(key, agg);
      }
      const ui = Math.max(0, Math.round(Number(t.uncached_in || 0)));
      const cr = Math.max(0, Math.round(Number(t.cache_read || 0)));
      const cc = Math.max(0, Math.round(Number(t.cache_create || 0)));
      const tho = Math.max(0, Math.round(Number(t.thinking_out || 0)));
      const vis = Math.max(0, Math.round(Number(t.visible_out || 0)));
      const tot = Math.max(0, Math.round(Number(t.total_out || 0)));
      agg.turnsCount += 1;
      agg.uncachedIn += ui;
      agg.cacheRead += cr;
      agg.cacheCreate += cc;
      agg.thinkingOut += tho;
      agg.visibleOut += vis;
      agg.totalOut += tot;
      if (hasCustomThr) {
        if (!agg.lcCustom) agg.lcCustom = {};
        const thrKey = String(effThr);
        if (!agg.lcCustom[thrKey]) {
          agg.lcCustom[thrKey] = { turns: 0, ui: 0, cr: 0, cc: 0, tho: 0, vis: 0, tot: 0 };
        }
        if (totalPrompt > effThr) {
          const sub = agg.lcCustom[thrKey];
          sub.turns += 1;
          sub.ui += ui;
          sub.cr += cr;
          sub.cc += cc;
          sub.tho += tho;
          sub.vis += vis;
          sub.tot += tot;
        }
      }
      if (ts < agg.firstTurnMs) agg.firstTurnMs = ts;
      if (ts > agg.lastTurnMs) agg.lastTurnMs = ts;
    }

    const recentRollups = [...recentMap.values()].sort((a, b) => a.bucketMs - b.bucketMs);
    const monthlyRollups = {};
    for (const [month, mMap] of [...monthsMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      monthlyRollups[month] = [...mMap.values()].sort((a, b) => a.bucketMs - b.bucketMs);
    }

    if (monthCache) {
      if (reuse) {
        for (const [month, rows] of monthCache.months) {
          monthlyRollups[month] = rows;
          for (const row of rows) {
            minTurnMs = Math.min(minTurnMs, row.firstTurnMs);
            maxTurnMs = Math.max(maxTurnMs, row.lastTurnMs);
          }
        }
      } else {
        monthCache.revision = revision;
        monthCache.months = Object.entries(monthlyRollups).filter(([, rows]) =>
          rows[0].bucketMs >= coldStart && rows[0].bucketMs < coldEnd
        );
      }
    }

    // For portable offline backups, optionally carry non-ignored, non-forked peer rollups so a
    // single backup from a hub machine restores full multi-device usage history on a blank machine.
    let extraPeers;
    if (portable && includePeers) {
      const peerRows = db
        .prepare(
          `SELECT machine_id, dataset_id, display_name, platform, arch, app_version,
                  active_accounts_json, last_seq, last_generated_at, last_coverage_at
           FROM sync_peers
           WHERE ignored = 0 AND fork_detected = 0 AND machine_id != ?`
        )
        .all(identity.machineId);
      const aliasResolver = loadSyncAliasResolver(db);
      const collected = [];
      for (const p of peerRows) {
        const rRows = db
          .prepare(
            `SELECT account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx, lc_custom_json,
                    turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out,
                    first_turn_ms, last_turn_ms
             FROM remote_usage_rollups
             WHERE machine_id = ?
             ORDER BY bucket_ms ASC`
          )
          .all(p.machine_id);
        if (rRows.length === 0) continue;
        let activeAcc = {};
        try {
          activeAcc = JSON.parse(p.active_accounts_json || '{}') || {};
        } catch {
          activeAcc = {};
        }
        collected.push({
          machine: {
            machineId: p.machine_id,
            datasetId: p.dataset_id || '',
            displayName: p.display_name || p.machine_id,
            platform: p.platform || '',
            arch: p.arch || '',
            appVersion: p.app_version || '',
            activeAccounts: activeAcc,
            seq: Number(p.last_seq || 1),
            generatedAt: Number(p.last_generated_at || nowMs),
            coverageToMs: Number(p.last_coverage_at || 0),
          },
          rollups: rRows.map((r) => {
            const resolvedLocal = aliasResolver.resolveAccountId(p.machine_id, r.account_id);
            const expAcc =
              localToExportAccId.get(resolvedLocal) ||
              (resolvedLocal === DEFAULT_ACCOUNT_ID ? `default@${p.machine_id}` : resolvedLocal);
            const cleanLcCustom = sanitizeLcCustomMap(r.lc_custom_json);
            return {
              accountId: expAcc,
              bucketMs: Number(r.bucket_ms),
              bucketSizeMs: Number(r.bucket_size_ms),
              source: r.source,
              canonicalModelId: r.canonical_model_id,
              pool: r.pool,
              longCtx: Number(r.long_ctx || 0),
              ...(cleanLcCustom ? { lcCustom: cleanLcCustom } : {}),
              turnsCount: Number(r.turns_count || 0),
              uncachedIn: Number(r.uncached_in || 0),
              cacheRead: Number(r.cache_read || 0),
              cacheCreate: Number(r.cache_create || 0),
              thinkingOut: Number(r.thinking_out || 0),
              visibleOut: Number(r.visible_out || 0),
              totalOut: Number(r.total_out || 0),
              firstTurnMs: Number(r.first_turn_ms),
              lastTurnMs: Number(r.last_turn_ms),
            };
          }),
        });
      }
      if (collected.length > 0) extraPeers = collected;
    }

    return {
      v: SYNC_CRYPTO_VERSION,
      machine: {
        machineId: identity.machineId,
        datasetId: identity.datasetId,
        displayName: identity.displayName,
        platform: identity.platform,
        arch: identity.arch,
        appVersion,
        activeAccounts,
        seq,
        prevManifestSha256,
        generatedAt: nowMs,
        fineCutoffMs,
        coverageFromMs: Number.isFinite(minTurnMs) ? minTurnMs : 0,
        coverageToMs: maxTurnMs,
        pricingVersion,
        ...(portable ? { portable: true } : {}),
      },
      accounts: exportedAccounts,
      tombstones,
      quotaAnchors,
      quotaGlobalResets,
      recentRollups,
      monthlyRollups,
      ...(extraPeers ? { extraPeers } : {}),
    };
  });
}

function validateRollupRow(r) {
  if (!r || typeof r !== 'object') return false;
  const bucketSize = Number(r.bucketSizeMs);
  if (bucketSize !== FINE_BUCKET_MS && bucketSize !== COARSE_BUCKET_MS) return false;
  const bucketMs = Number(r.bucketMs);
  if (!Number.isSafeInteger(bucketMs) || bucketMs < 0 || bucketMs % bucketSize !== 0) return false;
  const firstMs = Number(r.firstTurnMs);
  const lastMs = Number(r.lastTurnMs);
  if (!Number.isSafeInteger(firstMs) || !Number.isSafeInteger(lastMs) || firstMs > lastMs) return false;
  const nums = [
    r.turnsCount,
    r.uncachedIn,
    r.cacheRead,
    r.cacheCreate,
    r.thinkingOut,
    r.visibleOut,
    r.totalOut,
  ];
  for (const n of nums) {
    if (!Number.isSafeInteger(Number(n)) || Number(n) < 0) return false;
  }
  if (r.source !== 'cli' && r.source !== 'desktop') return false;
  if (typeof r.accountId !== 'string' || !r.accountId) return false;
  if (typeof r.canonicalModelId !== 'string' || !r.canonicalModelId) return false;
  return true;
}

/**
 * Apply a verified remote generation (from live pull, SSH bootstrap, or offline bundle)
 * atomically into local SQLite inside `BEGIN IMMEDIATE` (or preview cleanly when `dryRun: true`).
 *
 * Guarantees:
 * - Anti-rollback (`seq < peer.last_seq` rejected unless `forceReset`).
 * - Equal-seq fork quarantine (`seq === peer.last_seq && digest !== peer.last_manifest_sha256`).
 * - Order- and clock-independent CRDT merge (quarantines future timestamps > now + 10m without mutating).
 * - Atomic rollup replacement across single `fineCutoffMs` boundary.
 */
export function applyPeerGeneration(
  db,
  localIdentity,
  generation,
  {
    manifestSha256 = '',
    dryRun = false,
    forceReset = false,
    allowPortableRefresh = false,
    syncGroupId = '',
    nowMs = Date.now(),
    changedMonths = null, // null = full generation replacement (e.g. offline/SSH/first pull)
    rollupHashes = null,
  } = {}
) {
  if (!dryRun) ensureSyncSchema(db, { localMachineId: localIdentity.machineId });
  const m = generation?.machine;
  if (!m || typeof m.machineId !== 'string' || !m.machineId.startsWith('m_')) {
    throw new SyncStoreError('Invalid generation metadata: missing machineId', { code: 'INVALID_GENERATION' });
  }
  const peerId = m.machineId;
  const displayName = sanitizeMachineName(m.displayName, peerId);
  if (peerId === localIdentity.machineId && !forceReset) {
    return { skipped: true, reason: 'self', machineId: peerId, displayName };
  }

  const seq = Number(m.seq || 0);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new SyncStoreError(`Invalid generation seq: ${m.seq}`, { code: 'INVALID_GENERATION' });
  }
  // Portable mode is strictly caller-derived (offline/SSH import paths only — never trusted from live cloud payloads)
  const isPortableImport = Boolean(allowPortableRefresh && !manifestSha256);
  const recentRows = Array.isArray(generation.recentRollups) ? generation.recentRollups : [];
  const monthlyObj = generation.monthlyRollups && typeof generation.monthlyRollups === 'object' ? generation.monthlyRollups : {};
  const totalRollupRows = Object.values(monthlyObj).reduce((n, rows) => n + (Array.isArray(rows) ? rows.length : 0), recentRows.length);
  function checkRollupLimit(retained) {
    if (retained + totalRollupRows > MAX_PEERS_ROLLUP_ROWS) {
      throw new SyncStoreError(`Peer ${peerId} rollup row count exceeds limit (${MAX_PEERS_ROLLUP_ROWS})`, {
        code: 'ROLLUP_CAP_EXCEEDED',
      });
    }
  }
  checkRollupLimit(0);
  const { generatedAt: _volGenAt, ...stableMachine } = m;
  const contentDigest = sha256Hex(
    JSON.stringify({
      machine: stableMachine,
      accounts: generation.accounts || [],
      tombstones: generation.tombstones || [],
      quotaAnchors: generation.quotaAnchors || [],
      quotaGlobalResets: generation.quotaGlobalResets || [],
      recentRollups: generation.recentRollups || [],
      monthlyRollups: generation.monthlyRollups || {},
      ...(Array.isArray(generation.extraPeers) && generation.extraPeers.length > 0
        ? { extraPeers: generation.extraPeers }
        : {}),
    })
  );
  const digest = manifestSha256 || (isPortableImport ? `portable:${contentDigest}` : contentDigest);

  // Helper to check peer sequence/digest/fork state (invoked BOTH pre-check and re-checked inside BEGIN IMMEDIATE)
  const checkPeerCheckpoint = (insideWriteTx = false) => {
    const existingPeer = db.prepare('SELECT * FROM sync_peers WHERE machine_id = ?').get(peerId);
    if (!existingPeer || forceReset) return { ok: true, existingPeer };
    // P1-1: If live cloud syncGroupId changed (cross-remote migration), old group's seq/digest
    // must NOT trigger a false fork against the new sync group's seq=1 baseline.
    const incomingGroup = String(syncGroupId || '').trim();
    const prevGroup = String(existingPeer.sync_group_id || '').trim();
    if (incomingGroup && prevGroup && prevGroup !== incomingGroup) {
      return { ok: true, existingPeer: null };
    }
    if (existingPeer.fork_detected) {
      // Require explicit fork resolution (forceReset) rather than silently clearing quarantine on newer seq
      return {
        ok: false,
        result: {
          skipped: true,
          forkDetected: true,
          machineId: peerId,
          reason: 'Peer is quarantined due to fork; run explicit reset_from_remote to recover',
        },
      };
    }
    const prevSeq = Number(existingPeer.last_seq || 0);
    const prevDigest = String(existingPeer.last_manifest_sha256 || '');
    const prevWasPortable = prevDigest.startsWith('portable:');
    const prevGenAt = Number(existingPeer.last_generated_at || 0);
    const incomingGenAt = Number(m.generatedAt);
    const hasValidGenAt =
      Number.isFinite(incomingGenAt) && incomingGenAt > 0 && incomingGenAt <= nowMs + FUTURE_SKEW_POLICY_MS;

    if (seq < prevSeq) {
      return {
        ok: false,
        result: {
          skipped: true,
          rollbackRejected: true,
          machineId: peerId,
          reason: `Rejected rollback generation seq=${seq} < last_seq=${prevSeq}`,
        },
      };
    }
    if (seq === prevSeq && prevDigest === digest) {
      if (!dryRun && insideWriteTx) {
        // Atomically advance timestamp high-water mark on accepted identical refreshes
        const nextGenAt = hasValidGenAt && incomingGenAt > prevGenAt ? incomingGenAt : prevGenAt;
        db.prepare(
          "UPDATE sync_peers SET last_contact_at = ?, last_generated_at = ?, last_error = '' WHERE machine_id = ?"
        ).run(nowMs, nextGenAt, peerId);
      }
      return { ok: false, result: { skipped: true, upToDate: true, machineId: peerId, displayName, seq } };
    }
    if (seq === prevSeq && prevDigest && digest !== prevDigest) {
      if (isPortableImport) {
        // Live cloud manifest checkpoint is authoritative: a portable snapshot at the same seq cannot overwrite it
        if (!prevWasPortable) {
          return {
            ok: false,
            result: {
              skipped: true,
              rollbackRejected: true,
              machineId: peerId,
              reason: `Cannot overwrite authoritative cloud manifest at seq=${seq} with portable snapshot`,
            },
          };
        }
        // Require a finite, positive, strictly newer timestamp for same-seq portable content updates
        if (!hasValidGenAt || incomingGenAt <= prevGenAt) {
          return {
            ok: false,
            result: {
              skipped: true,
              rollbackRejected: true,
              machineId: peerId,
              reason: `Rejected stale or invalid portable snapshot at seq=${seq} (generatedAt=${m.generatedAt}, last=${prevGenAt})`,
            },
          };
        }
        return { ok: true, existingPeer };
      }
      // Live cloud commit supersedes an earlier portable snapshot at the same seq cleanly
      if (prevWasPortable && manifestSha256) {
        return { ok: true, existingPeer };
      }
      const forkInfo = {
        seq,
        expectedSha256: prevDigest,
        conflictingSha256: digest,
        detectedAt: nowMs,
      };
      if (!dryRun && insideWriteTx) {
        db.prepare(
          `UPDATE sync_peers
           SET fork_detected = 1, fork_info_json = ?, last_contact_at = ?, last_error = ?
           WHERE machine_id = ?`
        ).run(
          JSON.stringify(forkInfo),
          nowMs,
          `Fork detected at seq=${seq} (conflicting generation hash)`,
          peerId
        );
      }
      return {
        ok: false,
        result: {
          skipped: true,
          forkDetected: true,
          machineId: peerId,
          forkInfo,
        },
      };
    }
    return { ok: true, existingPeer };
  };

  if (dryRun) {
    const preCheck = checkPeerCheckpoint(false);
    if (!preCheck.ok) return preCheck.result;
  }
  let existingPeer = db.prepare('SELECT * FROM sync_peers WHERE machine_id = ?').get(peerId);

  // Validate rollup rows before opening write transaction
  for (const r of recentRows) {
    if (!validateRollupRow(r)) {
      throw new SyncStoreError(`Invalid recent rollup row from peer ${peerId}`, { code: 'INVALID_ROLLUP' });
    }
  }
  for (const [month, arr] of Object.entries(monthlyObj)) {
    if (!/^\d{4}-\d{2}$/.test(month) || !Array.isArray(arr)) {
      throw new SyncStoreError(`Invalid monthly rollup shard key "${month}"`, { code: 'INVALID_ROLLUP' });
    }
    for (const r of arr) {
      if (!validateRollupRow(r)) {
        throw new SyncStoreError(`Invalid monthly rollup row (${month}) from peer ${peerId}`, {
          code: 'INVALID_ROLLUP',
        });
      }
    }
  }

  const diff = {
    machineId: peerId,
    displayName: sanitizeMachineName(m.displayName, peerId),
    seq,
    accountsAdded: 0,
    accountsUpdated: 0,
    anchorsAdded: 0,
    anchorsDeleted: 0,
    resetsAdded: 0,
    resetsDeleted: 0,
    tombstonesApplied: 0,
    rollupsWritten: 0,
    quarantinedCount: 0,
    clockSkewWarning: Math.abs(Number(m.generatedAt || nowMs) - nowMs) > 5 * 60_000,
  };

  const applyWork = () => {
    // 1. Apply tombstones first (deterministic competing redirect resolution!)
    const incomingTombstones = Array.isArray(generation.tombstones) ? generation.tombstones : [];
    const existingTombstones = new Map();
    for (const row of db.prepare('SELECT * FROM sync_tombstones').all()) {
      existingTombstones.set(`${row.kind}|${row.entity_id}`, row);
    }

    const upsertTomb = !dryRun && db.prepare(
      `INSERT INTO sync_tombstones (kind, entity_id, merged_into, deleted_at, origin_machine_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(kind, entity_id) DO UPDATE SET
         merged_into = excluded.merged_into,
         deleted_at = excluded.deleted_at,
         origin_machine_id = excluded.origin_machine_id`
    );

    for (const t of incomingTombstones) {
      if (!t || !t.kind || !t.entityId) continue;
      const delAt = Number(t.deletedAt || 0);
      if (delAt > nowMs + FUTURE_SKEW_POLICY_MS) {
        diff.quarantinedCount++;
        continue;
      }
      const key = `${t.kind}|${t.entityId}`;
      const prev = existingTombstones.get(key);
      let shouldWrite = !prev;
      if (prev) {
        // Deterministic competing redirect winner: higher (deleted_at, origin_machine_id, merged_into)
        const cmpTime = delAt - Number(prev.deleted_at || 0);
        const cmpOrigin = String(t.originMachineId || '').localeCompare(String(prev.origin_machine_id || ''));
        const cmpTarget = String(t.mergedInto || '').localeCompare(String(prev.merged_into || ''));
        if (cmpTime > 0 || (cmpTime === 0 && (cmpOrigin > 0 || (cmpOrigin === 0 && cmpTarget < 0)))) {
          shouldWrite = true;
        }
      }
      if (shouldWrite) {
        diff.tombstonesApplied++;
        if (!dryRun) {
          upsertTomb.run(t.kind, t.entityId, t.mergedInto || '', delAt, t.originMachineId || peerId);
        }
        existingTombstones.set(key, {
          kind: t.kind,
          entity_id: t.entityId,
          merged_into: t.mergedInto || '',
          deleted_at: delAt,
          origin_machine_id: t.originMachineId || peerId,
        });
      }

      if (t.kind === 'quota_anchor') {
        const hit = db.prepare('SELECT id FROM quota_anchors WHERE anchor_uid = ?').get(t.entityId);
        if (hit) {
          diff.anchorsDeleted++;
          if (!dryRun) db.prepare('DELETE FROM quota_anchors WHERE id = ?').run(hit.id);
        }
      } else if (t.kind === 'quota_reset') {
        const hit = db.prepare('SELECT id FROM quota_global_resets WHERE reset_uid = ?').get(t.entityId);
        if (hit) {
          diff.resetsDeleted++;
          if (!dryRun) db.prepare('DELETE FROM quota_global_resets WHERE id = ?').run(hit.id);
        }
      }
    }

    // Build redirect resolver with cycle + depth-8 guard
    const redirectMap = new Map();
    for (const t of existingTombstones.values()) {
      if (t.kind === 'account_merge' && t.merged_into) {
        redirectMap.set(t.entity_id, t.merged_into);
      }
    }
    const resolveRedirect = (id) => {
      let cur = id;
      const seen = new Set([cur]);
      for (let i = 0; i < 8; i++) {
        const next = redirectMap.get(cur);
        if (!next || seen.has(next)) break;
        seen.add(next);
        cur = next;
      }
      return cur;
    };

    // 2. Reconcile accounts (order- and clock-independent immutable per-field versions)
    const localAccs = db.prepare('SELECT * FROM accounts').all();
    const localById = new Map(localAccs.map((a) => [a.id, a]));
    const localByEmail = new Map();
    for (const a of localAccs) {
      const em = normalizeExternalEmail(a.external_email);
      if (em) localByEmail.set(em, a);
    }

    const remoteToLocalAcc = new Map();
    const upsertAlias = !dryRun && db.prepare(
      `INSERT INTO sync_account_aliases (source_machine_id, remote_account_id, local_account_id, reason, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_machine_id, remote_account_id) DO UPDATE SET
         local_account_id = excluded.local_account_id,
         reason = excluded.reason,
         updated_at = excluded.updated_at`
    );

    for (const ra of Array.isArray(generation.accounts) ? generation.accounts : []) {
      if (!ra || !ra.id || ra.id === DEFAULT_ACCOUNT_ID) continue;
      const canonicalRemoteId = resolveRedirect(ra.id);
      if (existingTombstones.has(`account_delete|${canonicalRemoteId}`)) continue;

      const remoteEmail = normalizeExternalEmail(ra.externalEmail);
      // Match priority: (a) resolved redirect target, (b) exact email, (c) exact ID
      let targetLocal =
        localById.get(canonicalRemoteId) ||
        (remoteEmail ? localByEmail.get(remoteEmail) : null) ||
        localById.get(ra.id) ||
        null;

      const incomingFv = ra.fieldVersions || {};
      // Policy guard: drop any individual field version with future timestamp > now + 10m
      const cleanFv = {};
      for (const [fname, fv] of Object.entries(incomingFv)) {
        if (Number(fv?.versionTs || 0) > nowMs + FUTURE_SKEW_POLICY_MS) {
          diff.quarantinedCount++;
          continue;
        }
        cleanFv[fname] = fv;
      }

      if (!targetLocal) {
        diff.accountsAdded++;
        const newId = canonicalRemoteId;
        const createdAt = Math.min(Number(ra.createdAt || nowMs), nowMs);
        const color = normalizeAccountColor(ra.color, localById.size);
        const fvMap = parseFieldVersions(
          JSON.stringify(cleanFv),
          {
            name: ra.name || newId,
            color,
            note: ra.note || '',
            external_email: remoteEmail,
            sort_order: Number(ra.sortOrder || localById.size),
            archived_at: ra.archivedAt ?? null,
            tier: normalizeAccountTier(ra.tier),
            tier_source: normalizeTierSource(ra.tierSource),
            tier_changed_at: ra.tierChangedAt ?? null,
            created_at: createdAt,
            updated_at: Number(ra.updatedAt || createdAt),
            origin_machine_id: ra.originMachineId || peerId,
          },
          peerId
        );
        if (!dryRun) {
          let insertName = String(fvMap.name.value || ra.name || newId);
          const insertEmail = normalizeExternalEmail(fvMap.external_email.value || remoteEmail);
          if (insertEmail && isDefaultPlaceholderName(insertName)) {
            const taken = Array.from(localById.values()).map((r) => r.name);
            const sug = suggestAccountNameFromEmail(insertEmail, taken);
            if (sug) {
              insertName = sug;
              fvMap.name = { ...fvMap.name, value: sug };
            }
          }
          db.prepare(
            `INSERT OR IGNORE INTO accounts
             (id, name, color, note, external_email, tier, tier_source, tier_changed_at, sort_order, created_at, archived_at, updated_at, field_versions_json, origin_machine_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            newId,
            insertName,
            normalizeAccountColor(fvMap.color.value || color, localById.size),
            String(fvMap.note.value || ''),
            insertEmail,
            fvMap.tier.value,
            fvMap.tier.source,
            Object.prototype.hasOwnProperty.call(fvMap.tier, 'changedAt')
              ? (fvMap.tier.changedAt ?? null)
              : (ra.tierChangedAt != null ? Math.round(Number(ra.tierChangedAt)) : null),
            Number(fvMap.sort_order.value || localById.size),
            createdAt,
            fvMap.archived_at.value ?? null,
            Math.max(createdAt, Number(ra.updatedAt || createdAt)),
            JSON.stringify(fvMap),
            ra.originMachineId || peerId
          );
          const inserted = db.prepare('SELECT * FROM accounts WHERE id = ?').get(newId);
          if (inserted) {
            localById.set(newId, inserted);
            if (inserted.external_email) localByEmail.set(normalizeExternalEmail(inserted.external_email), inserted);
          }
        }
        remoteToLocalAcc.set(ra.id, newId);
        if (ra.id !== newId && !dryRun) {
          upsertAlias.run(peerId, ra.id, newId, 'redirect', nowMs);
        }
      } else {
        // Merge field by field (100% commutative!)
        const localFv = parseFieldVersions(targetLocal.field_versions_json, targetLocal, localIdentity.machineId);
        const mergedFv = { ...localFv };
        let changed = false;

        for (const fname of ['name', 'color', 'note', 'external_email', 'sort_order', 'archived_at']) {
          const rfv = cleanFv[fname];
          if (!rfv) continue;
          if (fname === 'name') {
            const localIsPlaceholder = isDefaultPlaceholderName(localFv.name?.value);
            const remoteIsPlaceholder = isDefaultPlaceholderName(rfv.value);
            if (!localIsPlaceholder && remoteIsPlaceholder) {
              // Plan A: never let a remote placeholder "Default" overwrite a real local account name
              continue;
            }
            if (localIsPlaceholder && !remoteIsPlaceholder) {
              // Plan A: a real remote name always replaces a local placeholder "Default"
              mergedFv.name = rfv;
              changed = true;
              continue;
            }
          }
          if (compareFieldVersion(rfv, localFv[fname]) > 0) {
            mergedFv[fname] = rfv;
            // Always persist winning version metadata even when values are equal (commutativity!)
            changed = true;
          }
        }
        const mergedEmail = normalizeExternalEmail(mergedFv.external_email?.value);
        if (targetLocal.id === DEFAULT_ACCOUNT_ID && mergedEmail && isDefaultPlaceholderName(mergedFv.name?.value)) {
          const taken = Array.from(localById.values())
            .filter((r) => r.id !== targetLocal.id)
            .map((r) => r.name);
          const sug = suggestAccountNameFromEmail(mergedEmail, taken);
          if (sug) {
            mergedFv.name = {
              value: sug,
              versionTs: Math.max(Number(mergedFv.name?.versionTs || 0) + 1, nowMs),
              originMachineId: localIdentity.machineId,
            };
            changed = true;
          }
        }
        let resolvedTierChangedAtForDb =
          targetLocal.tier_changed_at != null ? Math.round(Number(targetLocal.tier_changed_at)) : null;
        if (cleanFv.tier) {
          const remoteTierValue = normalizeAccountTier(cleanFv.tier.value ?? ra.tier);
          const remoteTierSource = normalizeTierSource(cleanFv.tier.source ?? ra.tierSource);
          const remoteHasExplicitChangedAt = Object.prototype.hasOwnProperty.call(cleanFv.tier, 'changedAt');
          const normalizedRemoteTier = {
            ...cleanFv.tier,
            value: remoteTierValue,
            source: remoteTierSource,
          };
          if (remoteHasExplicitChangedAt) {
            normalizedRemoteTier.changedAt =
              cleanFv.tier.changedAt != null ? Math.round(Number(cleanFv.tier.changedAt)) : null;
          } else {
            delete normalizedRemoteTier.changedAt;
          }
          const winnerTier = pickWinningTierVersion(localFv.tier, normalizedRemoteTier);
          const winnerIsRemote = winnerTier === normalizedRemoteTier;
          const winnerHasExplicitChangedAt = Object.prototype.hasOwnProperty.call(winnerTier, 'changedAt');
          const localHasExplicitChangedAt = Object.prototype.hasOwnProperty.call(localFv.tier, 'changedAt');
          const localDbTierChangedAt = resolvedTierChangedAtForDb;
          let nextDbTierChangedAt = localDbTierChangedAt;
          if (winnerHasExplicitChangedAt) {
            nextDbTierChangedAt = winnerTier.changedAt ?? null;
          } else if (winnerIsRemote) {
            const rawRemoteChangedAt = ra.tierChangedAt != null ? Math.round(Number(ra.tierChangedAt)) : null;
            const isSameKnownTier =
              localFv.tier.value !== 'unknown' && localFv.tier.value === remoteTierValue;
            nextDbTierChangedAt = isSameKnownTier ? localDbTierChangedAt : rawRemoteChangedAt;
            if (isSameKnownTier && localDbTierChangedAt == null && rawRemoteChangedAt != null) {
              // Mark relayed NULL as implicit so exporting this row never overwrites the remote author's real cutoff
              winnerTier.changedAtImplicit = true;
            }
          }
          resolvedTierChangedAtForDb = nextDbTierChangedAt;
          if (
            winnerTier.value !== localFv.tier.value ||
            winnerTier.source !== localFv.tier.source ||
            winnerTier.versionTs !== localFv.tier.versionTs ||
            Number(winnerTier.versionSeq || 1) !== Number(localFv.tier.versionSeq || 1) ||
            String(winnerTier.authorMachineId || '') !== String(localFv.tier.authorMachineId || '') ||
            winnerHasExplicitChangedAt !== localHasExplicitChangedAt ||
            (winnerHasExplicitChangedAt && (winnerTier.changedAt ?? null) !== (localFv.tier.changedAt ?? null)) ||
            nextDbTierChangedAt !== localDbTierChangedAt
          ) {
            mergedFv.tier = winnerTier;
            changed = true;
          }
        }

        if (changed) {
          diff.accountsUpdated++;
          if (!dryRun) {
            const nextEmail = normalizeExternalEmail(mergedFv.external_email.value);
            db.prepare(
              `UPDATE accounts
               SET name = ?, color = ?, note = ?, external_email = ?, tier = ?, tier_source = ?,
                   tier_changed_at = ?, sort_order = ?, archived_at = ?, updated_at = ?, field_versions_json = ?
               WHERE id = ?`
            ).run(
              String(mergedFv.name.value || targetLocal.name),
              normalizeAccountColor(mergedFv.color.value, 0),
              String(mergedFv.note.value ?? ''),
              nextEmail,
              mergedFv.tier.value,
              mergedFv.tier.source,
              resolvedTierChangedAtForDb,
              Number(mergedFv.sort_order.value ?? targetLocal.sort_order),
              mergedFv.archived_at.value ?? null,
              Math.max(Number(targetLocal.updated_at || 0), Number(ra.updatedAt || 0)),
              JSON.stringify(mergedFv),
              targetLocal.id
            );
          }
        }
        remoteToLocalAcc.set(ra.id, targetLocal.id);
        if (ra.id !== targetLocal.id && !dryRun) {
          upsertAlias.run(
            peerId,
            ra.id,
            targetLocal.id,
            remoteEmail && normalizeExternalEmail(targetLocal.external_email) === remoteEmail ? 'email' : 'redirect',
            nowMs
          );
        } else if (ra.id === targetLocal.id && !dryRun) {
          // Clear stale legacy email-based alias when the canonical account exists directly locally,
          // while strictly preserving explicit `merge_adopt` / `redirect` merge mappings.
          db.prepare(
            "DELETE FROM sync_account_aliases WHERE source_machine_id = ? AND remote_account_id = ? AND reason = 'email'"
          ).run(peerId, ra.id);
        }
      }
    }

    // 2b. P1-3: Retire any non-default local account superseded by an account_merge redirect tombstone
    if (!dryRun && redirectMap.size > 0) {
      let retiredAny = false;
      for (const srcId of redirectMap.keys()) {
        if (!srcId || srcId === DEFAULT_ACCOUNT_ID) continue;
        const srcRow = localById.get(srcId);
        if (!srcRow) continue;
        const resolvedDstId = resolveRedirect(srcId);
        if (!resolvedDstId || resolvedDstId === srcId) continue;
        const dstRow =
          localById.get(resolvedDstId) ||
          (srcRow.external_email ? localByEmail.get(normalizeExternalEmail(srcRow.external_email)) : null);
        if (!dstRow || dstRow.id === srcId) continue;
        const dstId = dstRow.id;
        db.prepare('UPDATE quota_anchors SET account_id = ? WHERE account_id = ?').run(dstId, srcId);
        db.prepare('UPDATE account_switches SET account_id = ? WHERE account_id = ?').run(dstId, srcId);
        db.prepare('UPDATE conversation_account_overrides SET account_id = ? WHERE account_id = ?').run(dstId, srcId);
        db.prepare('UPDATE sync_account_aliases SET local_account_id = ? WHERE local_account_id = ?').run(dstId, srcId);
        const srcRollups = db.prepare('SELECT * FROM remote_usage_rollups WHERE account_id = ?').all(srcId);
        for (const rr of srcRollups) {
          const existingDst = db
            .prepare(
              `SELECT lc_custom_json FROM remote_usage_rollups
               WHERE machine_id = ? AND account_id = ? AND bucket_ms = ? AND bucket_size_ms = ?
                 AND source = ? AND canonical_model_id = ? AND pool = ? AND long_ctx = ?`
            )
            .get(
              rr.machine_id,
              dstId,
              rr.bucket_ms,
              rr.bucket_size_ms,
              rr.source,
              rr.canonical_model_id,
              rr.pool,
              rr.long_ctx
            );
          const mergedLcCustom = existingDst
            ? mergeLcCustomJson(existingDst.lc_custom_json, rr.lc_custom_json)
            : String(rr.lc_custom_json || '');
          db.prepare(
            `INSERT INTO remote_usage_rollups
             (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx, lc_custom_json,
              turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx) DO UPDATE SET
               lc_custom_json = excluded.lc_custom_json,
               turns_count = turns_count + excluded.turns_count,
               uncached_in = uncached_in + excluded.uncached_in,
               cache_read = cache_read + excluded.cache_read,
               cache_create = cache_create + excluded.cache_create,
               thinking_out = thinking_out + excluded.thinking_out,
               visible_out = visible_out + excluded.visible_out,
               total_out = total_out + excluded.total_out,
               first_turn_ms = MIN(first_turn_ms, excluded.first_turn_ms),
               last_turn_ms = MAX(last_turn_ms, excluded.last_turn_ms)`
          ).run(
            rr.machine_id,
            dstId,
            rr.bucket_ms,
            rr.bucket_size_ms,
            rr.source,
            rr.canonical_model_id,
            rr.pool,
            rr.long_ctx,
            mergedLcCustom,
            rr.turns_count,
            rr.uncached_in,
            rr.cache_read,
            rr.cache_create,
            rr.thinking_out,
            rr.visible_out,
            rr.total_out,
            rr.first_turn_ms,
            rr.last_turn_ms
          );
        }
        db.prepare('DELETE FROM remote_usage_rollups WHERE account_id = ?').run(srcId);
        db.prepare('DELETE FROM accounts WHERE id = ?').run(srcId);
        localById.delete(srcId);
        remoteToLocalAcc.set(srcId, dstId);
        retiredAny = true;
      }
      if (retiredAny) {
        rebuildAccountIntervals(db, { inTx: true });
      }
    }

    // 3. Reconcile quota anchors (union by anchor_uid, deterministic conflict handling)
    const selectAnchorByUid = db.prepare('SELECT * FROM quota_anchors WHERE anchor_uid = ?');
    const insertAnchor = !dryRun && db.prepare(
      `INSERT INTO quota_anchors
       (account_id, pool, window_type, remaining_pct, precision_step, captured_at, reset_at,
        reset_source, reset_precision_ms, anchor_source, note, created_at,
        origin_machine_id, anchor_uid, probe_started_at, probe_finished_at, pool_scope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const anc of Array.isArray(generation.quotaAnchors) ? generation.quotaAnchors : []) {
      if (!anc || !anc.anchorUid || existingTombstones.has(`quota_anchor|${anc.anchorUid}`)) continue;
      if (Number(anc.capturedAt || 0) > nowMs + FUTURE_SKEW_POLICY_MS) {
        diff.quarantinedCount++;
        continue;
      }
      const mappedAcc =
        remoteToLocalAcc.get(anc.accountId) || resolveRedirect(anc.accountId);
      const existing = selectAnchorByUid.get(anc.anchorUid);
      if (!existing) {
        diff.anchorsAdded++;
        if (!dryRun) {
          insertAnchor.run(
            mappedAcc,
            anc.pool,
            anc.windowType,
            Number(anc.remainingPct),
            Number(anc.precisionStep || 1),
            Number(anc.capturedAt),
            anc.resetAt ?? null,
            anc.resetSource || '',
            anc.resetPrecisionMs ?? null,
            anc.anchorSource || 'sync',
            anc.note || '',
            Number(anc.createdAt || anc.capturedAt),
            anc.originMachineId || peerId,
            anc.anchorUid,
            anc.probeStartedAt ?? null,
            anc.probeFinishedAt ?? null,
            anc.poolScope || 'shared'
          );
        }
      } else {
        // Codex P0-5: anchor_uid content conflict protection (never blindly overwrite)
        const payloadDiffers =
          Math.abs(Number(existing.remaining_pct) - Number(anc.remainingPct)) > 0.001 ||
          String(existing.pool) !== String(anc.pool) ||
          Number(existing.reset_at || 0) !== Number(anc.resetAt || 0);
        if (payloadDiffers) {
          diff.quarantinedCount++;
        }
      }
    }

    // 4. Reconcile quota global resets
    const selectResetByUid = db.prepare('SELECT * FROM quota_global_resets WHERE reset_uid = ?');
    const insertReset = !dryRun && db.prepare(
      `INSERT INTO quota_global_resets (reset_at, pools, windows, note, created_at, origin_machine_id, reset_uid)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const rst of Array.isArray(generation.quotaGlobalResets) ? generation.quotaGlobalResets : []) {
      if (!rst || !rst.resetUid || existingTombstones.has(`quota_reset|${rst.resetUid}`)) continue;
      if (Number(rst.resetAt || 0) > nowMs + 30 * 86_400_000) {
        diff.quarantinedCount++;
        continue;
      }
      if (!selectResetByUid.get(rst.resetUid)) {
        diff.resetsAdded++;
        if (!dryRun) {
          insertReset.run(
            Number(rst.resetAt),
            rst.pools || 'gemini',
            rst.windows || '7d,5h',
            rst.note || '',
            Number(rst.createdAt || rst.resetAt),
            rst.originMachineId || peerId,
            rst.resetUid
          );
        }
      }
    }

    // 5. Atomically replace peer's rollups respecting single `fineCutoffMs` boundary
    const fineCutoffMs = Number(m.fineCutoffMs || 0);
    const coarseMinMs = nowMs - COARSE_RETENTION_MS;
    const insertRollup = !dryRun && db.prepare(
      `INSERT OR REPLACE INTO remote_usage_rollups
       (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx, lc_custom_json,
        turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out,
        first_turn_ms, last_turn_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const writeRows = (rows) => {
      for (const r of rows) {
        diff.rollupsWritten++;
        if (!dryRun) {
          const cleanLcMap = sanitizeLcCustomMap(r.lcCustom);
          const lcCustomJson = cleanLcMap ? JSON.stringify(cleanLcMap) : '';
          insertRollup.run(
            peerId,
            r.accountId,
            Number(r.bucketMs),
            Number(r.bucketSizeMs),
            r.source,
            r.canonicalModelId,
            r.pool,
            r.longCtx ? 1 : 0,
            lcCustomJson,
            Number(r.turnsCount),
            Number(r.uncachedIn),
            Number(r.cacheRead),
            Number(r.cacheCreate),
            Number(r.thinkingOut),
            Number(r.visibleOut),
            Number(r.totalOut),
            Number(r.firstTurnMs),
            Number(r.lastTurnMs)
          );
        }
      }
    };

    if (!dryRun) {
      // Replace all fine (1-min) rows for this peer
      db.prepare('DELETE FROM remote_usage_rollups WHERE machine_id = ? AND bucket_size_ms = ?').run(
        peerId,
        FINE_BUCKET_MS
      );
      // Remove any coarse rows that overlap >= fineCutoffMs (preventing rollover double-count!)
      if (fineCutoffMs > 0) {
        db.prepare(
          'DELETE FROM remote_usage_rollups WHERE machine_id = ? AND bucket_size_ms = ? AND bucket_ms >= ?'
        ).run(peerId, COARSE_BUCKET_MS, fineCutoffMs);
      }
      // Prune expired coarse rows > 400d
      db.prepare('DELETE FROM remote_usage_rollups WHERE machine_id = ? AND bucket_ms < ?').run(
        peerId,
        coarseMinMs
      );
    }
    if (changedMonths === null) {
      // Full replacement of coarse rows
      if (!dryRun) {
        db.prepare('DELETE FROM remote_usage_rollups WHERE machine_id = ? AND bucket_size_ms = ?').run(
          peerId,
          COARSE_BUCKET_MS
        );
      }
    } else {
      // Replace only updated months and delete retired months
      for (const month of changedMonths) {
        const startMs = Date.parse(`${month}-01T00:00:00.000Z`);
        const d = new Date(startMs);
        const nextMonthMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
        if (!dryRun && Number.isFinite(startMs) && Number.isFinite(nextMonthMs)) {
          db.prepare(
            'DELETE FROM remote_usage_rollups WHERE machine_id = ? AND bucket_size_ms = ? AND bucket_ms >= ? AND bucket_ms < ?'
          ).run(peerId, COARSE_BUCKET_MS, startMs, nextMonthMs);
        }
      }
      // Count after pruning and before insertion, under the same BEGIN IMMEDIATE.
      // Preview the same retained set without executing deletes on a read-only DB.
      const retained = dryRun
        ? db.prepare(`SELECT COUNT(*) AS n FROM remote_usage_rollups
            WHERE machine_id = ? AND bucket_size_ms = ? AND bucket_ms >= ? AND bucket_ms < ?
              AND strftime('%Y-%m', bucket_ms / 1000, 'unixepoch') NOT IN (SELECT value FROM json_each(?))`)
            .get(peerId, COARSE_BUCKET_MS, coarseMinMs, fineCutoffMs > 0 ? fineCutoffMs : Number.MAX_SAFE_INTEGER,
              JSON.stringify([...changedMonths]))
        : db.prepare('SELECT COUNT(*) AS n FROM remote_usage_rollups WHERE machine_id = ?').get(peerId);
      checkRollupLimit(retained.n);
    }
    writeRows(recentRows);
    for (const month of changedMonths ?? Object.keys(monthlyObj)) {
      if (Array.isArray(monthlyObj[month])) writeRows(monthlyObj[month]);
    }

    // 5b. P1-4: For portable offline bundles, restore bundled extraPeers usage rollups when local
    // DB does not already have a fresher live checkpoint for those peer machines.
    if (isPortableImport && Array.isArray(generation.extraPeers)) {
      for (const ep of generation.extraPeers) {
        const em = ep?.machine;
        if (!em || typeof em.machineId !== 'string' || !/^m_[a-f0-9]{16}$/.test(em.machineId)) continue;
        if (em.machineId === localIdentity.machineId || em.machineId === peerId) continue;
        const epRows = Array.isArray(ep.rollups) ? ep.rollups : [];
        if (epRows.length === 0 || epRows.length > MAX_PEERS_ROLLUP_ROWS) continue;
        const curEp = db.prepare('SELECT * FROM sync_peers WHERE machine_id = ?').get(em.machineId);
        const curIsLiveCloud =
          curEp && curEp.last_manifest_sha256 && !String(curEp.last_manifest_sha256).startsWith('portable:');
        if (curIsLiveCloud) continue;
        const epSeq = Math.max(1, Number(em.seq || 1));
        if (curEp && Number(curEp.last_seq || 0) > epSeq) continue;

        let validEpRows = 0;
        if (!dryRun) {
          db.prepare('DELETE FROM remote_usage_rollups WHERE machine_id = ?').run(em.machineId);
        }
        for (const r of epRows) {
          if (!validateRollupRow(r)) continue;
          const mappedAcc =
            remoteToLocalAcc.get(r.accountId) ||
            (localById.has(resolveRedirect(r.accountId)) ? resolveRedirect(r.accountId) : r.accountId);
          validEpRows++;
          diff.rollupsWritten++;
          if (!dryRun) {
            const cleanEpLcMap = sanitizeLcCustomMap(r.lcCustom);
            const epLcCustomJson = cleanEpLcMap ? JSON.stringify(cleanEpLcMap) : '';
            insertRollup.run(
              em.machineId,
              mappedAcc,
              Number(r.bucketMs),
              Number(r.bucketSizeMs),
              r.source,
              r.canonicalModelId,
              r.pool,
              Number(r.longCtx || 0) ? 1 : 0,
              epLcCustomJson,
              Number(r.turnsCount),
              Number(r.uncachedIn),
              Number(r.cacheRead),
              Number(r.cacheCreate),
              Number(r.thinkingOut),
              Number(r.visibleOut),
              Number(r.totalOut),
              Number(r.firstTurnMs),
              Number(r.lastTurnMs)
            );
          }
        }
        if (!dryRun && validEpRows > 0) {
          const epDigest = `portable:${sha256Hex(JSON.stringify(epRows))}`;
          db.prepare(
            `INSERT INTO sync_peers
             (machine_id, dataset_id, display_name, platform, arch, app_version, active_accounts_json,
              last_seq, last_manifest_sha256, last_generated_at, last_contact_at, last_coverage_at,
              rollup_hashes_json, ignored, fork_detected, fork_info_json, quarantined_count, last_error, sync_group_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, 0, '', 0, '', '')
             ON CONFLICT(machine_id) DO UPDATE SET
               dataset_id = excluded.dataset_id,
               display_name = excluded.display_name,
               platform = excluded.platform,
               arch = excluded.arch,
               app_version = excluded.app_version,
               active_accounts_json = excluded.active_accounts_json,
               last_seq = excluded.last_seq,
               last_manifest_sha256 = excluded.last_manifest_sha256,
               last_generated_at = excluded.last_generated_at, last_heartbeat_at = 0,
               last_contact_at = excluded.last_contact_at,
               last_coverage_at = excluded.last_coverage_at,
               fork_detected = 0,
               fork_info_json = '',
               last_error = ''`
          ).run(
            em.machineId,
            String(em.datasetId || ''),
            sanitizeMachineName(em.displayName, em.machineId),
            String(em.platform || ''),
            String(em.arch || ''),
            String(em.appVersion || ''),
            JSON.stringify(em.activeAccounts || {}),
            epSeq,
            epDigest,
            Number(em.generatedAt || nowMs),
            nowMs,
            Number(em.coverageToMs || 0)
          );
        }
      }
    }

    // 6. Advance sync_peers atomically in the exact same transaction
    if (!dryRun) {
      const prevHashes = existingPeer?.rollup_hashes_json || '{}';
      const nextHashes = rollupHashes ? JSON.stringify(rollupHashes) : prevHashes;
      const effectiveGroupId = String(syncGroupId || existingPeer?.sync_group_id || '').trim();
      db.prepare(
        `INSERT INTO sync_peers
         (machine_id, dataset_id, display_name, platform, arch, app_version, active_accounts_json,
          last_seq, last_manifest_sha256, last_generated_at, last_contact_at, last_coverage_at,
          rollup_hashes_json, ignored, fork_detected, fork_info_json, quarantined_count, last_error, sync_group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT ignored FROM sync_peers WHERE machine_id = ?), 0), 0, '', ?, '', ?)
         ON CONFLICT(machine_id) DO UPDATE SET
           dataset_id = excluded.dataset_id,
           display_name = excluded.display_name,
           platform = excluded.platform,
           arch = excluded.arch,
           app_version = excluded.app_version,
           active_accounts_json = excluded.active_accounts_json,
           last_seq = excluded.last_seq,
           last_manifest_sha256 = excluded.last_manifest_sha256,
           last_generated_at = excluded.last_generated_at, last_heartbeat_at = 0,
           last_contact_at = excluded.last_contact_at,
           last_coverage_at = excluded.last_coverage_at,
           rollup_hashes_json = excluded.rollup_hashes_json,
           fork_detected = 0,
           fork_info_json = '',
           quarantined_count = excluded.quarantined_count,
           last_error = '',
           sync_group_id = excluded.sync_group_id`
      ).run(
        peerId,
        String(m.datasetId || ''),
        sanitizeMachineName(m.displayName, peerId),
        String(m.platform || ''),
        String(m.arch || ''),
        String(m.appVersion || ''),
        JSON.stringify(m.activeAccounts || {}),
        seq,
        digest,
        Number(m.generatedAt || nowMs),
        nowMs,
        Number(m.coverageToMs || 0),
        nextHashes,
        peerId,
        diff.quarantinedCount,
        effectiveGroupId
      );
    }
  };

  if (dryRun) {
    withReadSnapshot(db, applyWork);
    return { dryRun: true, ...diff };
  }

  let txAbortedResult = null;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Re-check checkpoint inside BEGIN IMMEDIATE to prevent concurrent import races (Codex P1)
    const txCheck = checkPeerCheckpoint(true);
    if (!txCheck.ok) {
      txAbortedResult = txCheck.result;
    } else {
      existingPeer = txCheck.existingPeer;
      applyWork();
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
  if (txAbortedResult) return txAbortedResult;
  return { applied: true, ...diff };
}

/**
 * Create the stateful SyncEngine service attached to a runtime (`dataDir`, `cacheDb`, `readOnly`).
 */
export function createSyncEngine({
  dataDir,
  cacheDb,
  readOnly = false,
  appVersion = '',
  onDataChanged = null,
  allowPrivateImportForTest = false,
} = {}) {
  let identity = loadOrCreateIdentity(dataDir, { readOnly });
  if (!readOnly && cacheDb) {
    ensureSyncSchema(cacheDb, { localMachineId: identity.machineId });
  }

  // In-memory unlocked master key (Buffer) — survives session without forcing disk storage
  let sessionMasterKey = null;
  const monthCache = { contactWrites: 0 };
  let opChain = Promise.resolve();
  let schedulerTimer = null;
  let consecutiveBgErrors = 0;

  function withMutex(fn) {
    const p = opChain.then(fn, fn);
    opChain = p.catch(() => {});
    return p;
  }

  function assertWritable() {
    if (readOnly) {
      throw new SyncReadOnlyError();
    }
  }

  function getEffectiveMasterKey(cfg, creds) {
    if (sessionMasterKey && verifyKeyCheckHmac(sessionMasterKey, cfg.kdfSaltB64, creds.keyCheckHmacB64)) {
      return sessionMasterKey;
    }
    if (cfg.rememberMasterKey && creds.masterKeyB64 && cfg.kdfSaltB64) {
      try {
        const buf = Buffer.from(creds.masterKeyB64, 'base64');
        if (buf.length === 32 && verifyKeyCheckHmac(buf, cfg.kdfSaltB64, creds.keyCheckHmacB64)) {
          sessionMasterKey = buf;
          return buf;
        }
      } catch {
        // ignore invalid stored key
      }
    }
    return null;
  }

  function getBoundStoreAuth(cfg, creds) {
    if (!cfg?.store) return {};
    const expectedBinding = computeDestinationBinding(cfg.store);
    if (creds.destinationBinding && creds.destinationBinding !== expectedBinding) {
      return {}; // Destination changed -> saved credentials are NOT forwarded!
    }
    return creds.storeAuth || {};
  }

  async function ensureGroupMeta(store, cfg, masterKey, { initIfMissing = true } = {}) {
    try {
      const existing = await store.get('meta.json');
      const meta = JSON.parse(existing.data.toString('utf-8'));
      if (!meta || Number(meta.v) !== SYNC_CRYPTO_VERSION || !meta.syncGroupId || !meta.saltB64) {
        throw new SyncStoreError('Unsupported or corrupted remote meta.json', { code: 'INVALID_META' });
      }
      validateKdfParams(meta.kdfParams);
      if (masterKey && !verifyMetaHeaderMac(masterKey, meta)) {
        throw new SyncAuthError('Sync passphrase does not match this remote sync group (meta.json HMAC mismatch)');
      }
      return { meta, created: false };
    } catch (err) {
      if (!(err instanceof SyncNotFoundError)) throw err;
      if (!initIfMissing) {
        throw new SyncNotFoundError('Remote store has not been initialized yet (missing meta.json)');
      }
      const syncGroupId = cfg.syncGroupId || `grp_${randomBytes(8).toString('hex')}`;
      const saltB64 = cfg.kdfSaltB64 || generateSaltB64(16);
      const kdfParams = validateKdfParams(cfg.kdfParams || DEFAULT_KDF_PARAMS);
      const meta = {
        v: SYNC_CRYPTO_VERSION,
        syncGroupId,
        keyEpoch: Number(cfg.keyEpoch || 1),
        kdf: 'scrypt',
        kdfParams,
        saltB64,
        createdAt: Date.now(),
      };
      meta.headerMacB64 = computeMetaHeaderMac(masterKey, meta);
      const buf = Buffer.from(JSON.stringify(meta, null, 2), 'utf-8');
      await store.put('meta.json', buf, { ifNoneMatch: '*' });
      return { meta, created: true };
    }
  }

  function getStatus() {
    const cfg = loadSyncConfig(dataDir);
    const creds = loadSyncCredentials(dataDir);
    const boundAuth = getBoundStoreAuth(cfg, creds);
    const hasCredentials = Object.keys(boundAuth).length > 0;
    const masterKey = getEffectiveMasterKey(cfg, creds);
    const unlocked = Boolean(masterKey);
    const peers = listSyncPeers(cacheDb, { includeIgnored: true });
    const syncMeta = buildSyncMeta(cacheDb, {
      localMachineId: identity.machineId,
      localDatasetId: identity.datasetId,
      analyticsDeviceScope: cfg.defaultAnalyticsDeviceScope,
      quotaDeviceScope: peers.some((p) => !p.ignored) ? 'all_devices' : 'local_only',
    });

    let backupCount = 0;
    try {
      const bDir = join(dataDir, SYNC_BACKUPS_DIR);
      if (existsSync(bDir)) {
        backupCount = readdirSync(bDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
      }
    } catch {
      // ignore
    }

    const profiles = (cfg.profiles || []).map((p) => {
      const binding = computeDestinationBinding(p.store || {});
      const pa = creds.profileAuthById?.[p.id];
      const hasProfileCreds = Boolean(
        pa && pa.destinationBinding === binding && pa.storeAuth && Object.keys(pa.storeAuth).length > 0
      );
      const shareMode =
        p.store?.type === 'fs'
          ? 'local_path'
          : p.store?.type === 'github' && p.store?.authMode === 'gh_cli'
            ? 'shared_local_auth'
            : 'shared';
      return {
        id: p.id,
        name: p.name || defaultProfileName(p.store),
        store: p.store,
        destinationBinding: binding,
        hasCredentials: hasProfileCreds,
        isActive: Boolean(cfg.activeProfileId && cfg.activeProfileId === p.id),
        isLocalOnly: shareMode === 'local_path',
        shareMode,
        pendingRemoteDelete: Boolean(p.pendingRemoteDelete),
        updatedAt: Number(p.updatedAt || 0),
      };
    });

    const activeBinding = cfg.store ? computeDestinationBinding(cfg.store) : '';
    const notice = cfg.pendingMigrationNotice;
    const validNotice =
      notice &&
      notice.toBinding &&
      notice.fromBinding === activeBinding &&
      notice.toBinding !== activeBinding &&
      !(cfg.dismissedMigrationNoticeIds || []).includes(String(notice.noticeId || ''))
        ? notice
        : null;

    return {
      readOnly,
      identity,
      config: {
        enabled: Boolean(cfg.enabled),
        syncGroupId: cfg.syncGroupId,
        keyEpoch: cfg.keyEpoch,
        store: cfg.store,
        activeProfileId: cfg.activeProfileId || '',
        autoSyncMinutes: Number(cfg.autoSyncMinutes || 0),
        discoveryIntervalMs: cfg.discoveryIntervalMs,
        defaultAnalyticsDeviceScope: cfg.defaultAnalyticsDeviceScope,
        probeRole: cfg.probeRole || 'auto',
        rememberMasterKey: Boolean(cfg.rememberMasterKey),
        shareRemoteProfiles: cfg.shareRemoteProfiles !== false,
        shareRemoteCredentials: Boolean(cfg.shareRemoteCredentials),
        autoFollowMigration: Boolean(cfg.autoFollowMigration),
        syncPreferences: Boolean(cfg.syncPreferences),
        localSeq: Number(cfg.localSeq || 0),
        lastPushAt: Number(cfg.lastPushAt || 0),
        lastPullAt: Number(cfg.lastPullAt || 0),
        lastError: cfg.lastError || '',
      },
      profiles,
      pendingMigrationNotice: validNotice,
      hasCredentials,
      hasPassphrase: Boolean(creds.keyCheckHmacB64),
      unlocked,
      needsUnlock: Boolean(cfg.enabled && creds.keyCheckHmacB64 && !unlocked),
      backupCount,
      backupsDir: join(dataDir, SYNC_BACKUPS_DIR),
      localDefaults: detectLocalSyncDefaults(),
      peers,
      syncMeta,
    };
  }

  function renameMachine(newName) {
    assertWritable();
    const cleaned = sanitizeMachineName(newName);
    identity = { ...identity, displayName: cleaned };
    writeJsonAtomic(join(dataDir, SYNC_IDENTITY_FILE), identity, true);
    enforcePrivatePermissions(join(dataDir, SYNC_IDENTITY_FILE));
    return identity;
  }

  // A reset may be the only way out of an unreadable or locked old group.
  // Keep the original intent for diagnosis, outside the active journal path.
  function quarantinePublication() {
    const path = join(dataDir, SYNC_PUB_JOURNAL_FILE);
    if (!existsSync(path)) return;
    const journal = readJsonSafe(path);
    if (journal?.state === 'committed') return;
    renameSync(path, `${path}.quarantined-${randomBytes(8).toString('hex')}`);
  }

  function resetMachineId() {
    assertWritable();
    const release = acquireInterprocessWriterLock(dataDir);
    try {
      quarantinePublication();
      identity = {
        ...identity,
        machineId: `m_${randomBytes(8).toString('hex')}`,
        datasetId: `ds_${randomBytes(8).toString('hex')}`,
        createdAt: Date.now(),
      };
      writeJsonAtomic(join(dataDir, SYNC_IDENTITY_FILE), identity, true);
      enforcePrivatePermissions(join(dataDir, SYNC_IDENTITY_FILE));
      const cfg = loadSyncConfig(dataDir);
      cfg.localSeq = 0;
      cfg.lastManifestSha256 = '';
      cfg.lastManifestEtag = '';
      cfg.uploadedBlobs = {};
      cfg.prevManifestBlobs = [];
      saveSyncConfig(dataDir, cfg);
      return identity;
    } finally {
      release();
    }
  }

  async function resolveMasterKeyInput(
    input,
    { saltB64, kdfParams, syncGroupId = '', keyEpoch = 0, allowRecoveryKey = true } = {}
  ) {
    if (isRecoveryKeyString(input)) {
      if (!allowRecoveryKey) {
        throw new SyncAuthError(
          'Please enter a regular passphrase (not a recovery key) when creating or rotating a sync group'
        );
      }
      let parsed;
      try {
        parsed = parseRecoveryKey(input);
      } catch (err) {
        throw new SyncAuthError(err?.message || 'Invalid recovery key');
      }
      if (syncGroupId && parsed.syncGroupId !== syncGroupId) {
        throw new SyncAuthError('Recovery key belongs to a different sync group');
      }
      if (keyEpoch && parsed.keyEpoch !== Number(keyEpoch)) {
        throw new SyncAuthError('Recovery key is for an older or different key epoch');
      }
      if (saltB64 && parsed.saltB64 !== saltB64) {
        throw new SyncAuthError('Recovery key does not match this sync group salt');
      }
      return parsed.masterKey;
    }
    return deriveMasterKey(input, saltB64, kdfParams);
  }

  function buildRecoveryBundle(masterKey, cfgLike) {
    const syncGroupId = String(cfgLike?.syncGroupId || '');
    const keyEpoch = Number(cfgLike?.keyEpoch || 1);
    const saltB64 = String(cfgLike?.kdfSaltB64 || '');
    const recoveryKey = encodeRecoveryKey({ masterKey, saltB64, syncGroupId, keyEpoch });
    const safeGroup = syncGroupId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'group';
    const fileName = `agy-lens-recovery-${safeGroup}-e${keyEpoch}.txt`;
    const cardText = formatRecoveryCard({
      recoveryKey,
      syncGroupId,
      keyEpoch,
      machineName: identity.displayName || identity.machineId,
    });
    return { recoveryKey, syncGroupId, keyEpoch, fileName, cardText };
  }

  async function unlock(passphrase) {
    const cfg = loadSyncConfig(dataDir);
    const creds = loadSyncCredentials(dataDir);
    if (!cfg.kdfSaltB64 || !creds.keyCheckHmacB64) {
      throw new SyncAuthError('Sync is not configured with a passphrase yet');
    }
    const mk = await resolveMasterKeyInput(passphrase, {
      saltB64: cfg.kdfSaltB64,
      kdfParams: cfg.kdfParams,
      syncGroupId: cfg.syncGroupId,
      keyEpoch: cfg.keyEpoch,
      allowRecoveryKey: true,
    });
    if (!verifyKeyCheckHmac(mk, cfg.kdfSaltB64, creds.keyCheckHmacB64)) {
      throw new SyncAuthError('Incorrect sync passphrase');
    }
    sessionMasterKey = mk;
    return { ok: true, unlocked: true };
  }

  function exportRecoveryKey() {
    const cfg = loadSyncConfig(dataDir);
    const creds = loadSyncCredentials(dataDir);
    if (!cfg.syncGroupId || !cfg.kdfSaltB64) {
      throw new SyncStoreError('Multi-device sync is not configured or enabled', { code: 'NOT_CONFIGURED' });
    }
    const mk = getEffectiveMasterKey(cfg, creds);
    if (!mk || !verifyKeyCheckHmac(mk, cfg.kdfSaltB64, creds.keyCheckHmacB64)) {
      throw new SyncAuthError('Sync key is locked; unlock with your E2EE passphrase first');
    }
    return { ok: true, ...buildRecoveryBundle(mk, cfg) };
  }

  function defaultProfileName(storeConfig) {
    const presetLabels = {
      gdrive: 'Google Drive',
      onedrive: 'OneDrive',
      icloud: 'iCloud',
      dropbox: 'Dropbox',
      github: 'GitHub',
      r2: 'Cloudflare R2',
      aws: 'AWS S3',
      b2: 'Backblaze B2',
      jianguoyun: '坚果云',
      infinicloud: 'InfiniCLOUD',
      nextcloud: 'Nextcloud',
      hub: 'sync-hub',
      worker: 'CF Worker',
    };
    const preset = String(storeConfig?.preset || '').trim();
    if (preset && presetLabels[preset]) return presetLabels[preset];
    return String(storeConfig?.type || 'remote').toUpperCase();
  }

  function sanitizeProfileName(raw, storeConfig) {
    const cleaned = String(raw || '')
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 40);
    return cleaned || defaultProfileName(storeConfig);
  }

  async function testStoreConfig(storeConfig, storeAuth = null, { useSavedAuth = true, profileId = '' } = {}) {
    const creds = loadSyncCredentials(dataDir);
    let effectiveAuth = storeAuth && Object.keys(storeAuth).length > 0 ? storeAuth : {};
    if (Object.keys(effectiveAuth).length === 0 && useSavedAuth) {
      const targetBinding = computeDestinationBinding(storeConfig);
      if (profileId && creds.profileAuthById?.[profileId]?.destinationBinding === targetBinding) {
        effectiveAuth = creds.profileAuthById[profileId].storeAuth || {};
      } else if (creds.destinationBinding === targetBinding) {
        effectiveAuth = creds.storeAuth || {};
      }
    }
    const store = createBlobStore(storeConfig, effectiveAuth);
    return store.testConnection();
  }

  /**
   * Configure & verify sync backend + E2EE passphrase.
   * Implements Codex P0-7: verifies backend connection & remote meta.json auth BEFORE committing config/creds!
   */
  async function configure({
    enabled = undefined,
    store: storeConfig,
    storeAuth = null,
    passphrase = '',
    autoSyncMinutes = undefined,
    discoveryIntervalMs = undefined,
    defaultAnalyticsDeviceScope = undefined,
    probeRole = undefined,
    rememberMasterKey = undefined,
    shareRemoteProfiles = undefined,
    shareRemoteCredentials = undefined,
    autoFollowMigration = undefined,
    syncPreferences = undefined,
    profileId = '',
    profileName = '',
    expectedGroupId = '',
    expectedKeyEpoch = null,
    requireExistingGroup = false,
    preserveGroupForMigration = null,
  } = {}) {
    assertWritable();
    return withMutex(async () => {
      const cfg = loadSyncConfig(dataDir);
      const creds = loadSyncCredentials(dataDir);

      if (discoveryIntervalMs !== undefined) {
        cfg.discoveryIntervalMs = Math.max(0, Number(discoveryIntervalMs) || 0);
      }
      const isPurePrefUpdate =
        !storeConfig &&
        (!storeAuth || Object.keys(storeAuth).length === 0) &&
        !passphrase &&
        (enabled === false || enabled === undefined);

      // Handle pure disable or non-backend preference updates cleanly without redundant network I/O
      if (isPurePrefUpdate) {
        if (enabled === false) cfg.enabled = false;
        if (autoSyncMinutes !== undefined) cfg.autoSyncMinutes = Math.max(0, Number(autoSyncMinutes) || 0);
        if (defaultAnalyticsDeviceScope !== undefined) {
          cfg.defaultAnalyticsDeviceScope = normalizeDeviceScope(defaultAnalyticsDeviceScope, 'local_only');
        }
        if (probeRole !== undefined && ['auto', 'primary', 'passive'].includes(probeRole)) {
          cfg.probeRole = probeRole;
        }
        if (shareRemoteProfiles !== undefined) {
          cfg.shareRemoteProfiles = Boolean(shareRemoteProfiles);
          if (!cfg.shareRemoteProfiles) {
            cfg.shareRemoteCredentials = false;
            cfg.autoFollowMigration = false;
          }
        }
        if (shareRemoteCredentials !== undefined) {
          cfg.shareRemoteCredentials = Boolean(shareRemoteCredentials) && cfg.shareRemoteProfiles !== false;
        }
        if (autoFollowMigration !== undefined) {
          cfg.autoFollowMigration = Boolean(autoFollowMigration) && cfg.shareRemoteProfiles !== false;
        }
        if (syncPreferences !== undefined) {
          cfg.syncPreferences = Boolean(syncPreferences);
        }
        withPrefsLock(dataDir, () => {
          saveSyncConfig(dataDir, cfg);
        });
        rescheduleBackground();
        return getStatus();
      }
      const nextEnabled = enabled === undefined ? true : Boolean(enabled);

      const nextStore = storeConfig ? { ...storeConfig } : cfg.store ? { ...cfg.store } : null;
      if (!nextStore || !nextStore.type) {
        throw new SyncStoreError('Storage backend configuration is required', { code: 'INVALID_CONFIG' });
      }
      if (nextStore.prefix) nextStore.prefix = normalizePrefix(nextStore.prefix);

      const nextBinding = computeDestinationBinding(nextStore);
      const bindingChanged = Boolean(
        (cfg.store && computeDestinationBinding(cfg.store) !== nextBinding) ||
        (creds.destinationBinding && creds.destinationBinding !== nextBinding)
      );

      // Destination-bound credentials: never silently reuse old auth on a changed destination!
      let nextAuth;
      if (storeAuth && Object.keys(storeAuth).length > 0) {
        nextAuth = { ...storeAuth };
      } else if (profileId && creds.profileAuthById?.[profileId]?.destinationBinding === nextBinding) {
        nextAuth = { ...(creds.profileAuthById[profileId].storeAuth || {}) };
      } else if (!bindingChanged) {
        nextAuth = { ...(creds.storeAuth || {}) };
      } else {
        nextAuth = {};
      }

      // Instantiate and verify connection BEFORE saving anything
      const store = createBlobStore(nextStore, nextAuth);
      const conn = await store.testConnection();

      // Check whether remote already has meta.json
      let remoteMeta = null;
      if (conn.hasMeta) {
        const rawMeta = await store.get('meta.json');
        remoteMeta = JSON.parse(rawMeta.data.toString('utf-8'));
        validateKdfParams(remoteMeta.kdfParams);
      }

      const nextRemember =
        rememberMasterKey !== undefined ? Boolean(rememberMasterKey) : Boolean(cfg.rememberMasterKey);

      let masterKey = null;
      let syncGroupId = cfg.syncGroupId;
      let keyEpoch = Number(cfg.keyEpoch || 1);
      let kdfParams = validateKdfParams(cfg.kdfParams || DEFAULT_KDF_PARAMS);
      let kdfSaltB64 = cfg.kdfSaltB64;

      let coldInitialized = false;
      if (remoteMeta) {
        syncGroupId = remoteMeta.syncGroupId;
        keyEpoch = Number(remoteMeta.keyEpoch || 1);
        kdfParams = validateKdfParams(remoteMeta.kdfParams);
        kdfSaltB64 = remoteMeta.saltB64;
        if (expectedGroupId && syncGroupId !== expectedGroupId) {
          throw new SyncAuthError('Target remote sync group or HMAC verification failed; refusing migration');
        }
        if (expectedKeyEpoch !== null && Number(expectedKeyEpoch) !== keyEpoch) {
          throw new SyncAuthError('Target remote sync group or HMAC verification failed; refusing migration');
        }
        if (passphrase) {
          masterKey = await resolveMasterKeyInput(passphrase, {
            saltB64: kdfSaltB64,
            kdfParams,
            syncGroupId,
            keyEpoch,
            allowRecoveryKey: true,
          });
        } else {
          masterKey = getEffectiveMasterKey({ ...cfg, kdfSaltB64, kdfParams }, creds);
        }
        if (!masterKey) {
          throw new SyncAuthError('Passphrase is required to join existing sync group');
        }
        if (!verifyMetaHeaderMac(masterKey, remoteMeta)) {
          throw new SyncAuthError('Incorrect sync passphrase for existing remote sync group');
        }
      } else {
        if (requireExistingGroup) {
          throw new SyncAuthError('Target remote sync group or HMAC verification failed; refusing migration');
        }
        // Cold initialization of a brand-new sync group (or same-group migration onto an empty destination)
        if (
          preserveGroupForMigration &&
          preserveGroupForMigration.masterKey &&
          preserveGroupForMigration.syncGroupId &&
          preserveGroupForMigration.kdfSaltB64
        ) {
          syncGroupId = preserveGroupForMigration.syncGroupId;
          keyEpoch = Number(preserveGroupForMigration.keyEpoch || 1);
          kdfParams = validateKdfParams(preserveGroupForMigration.kdfParams || DEFAULT_KDF_PARAMS);
          kdfSaltB64 = preserveGroupForMigration.kdfSaltB64;
          masterKey = preserveGroupForMigration.masterKey;
        } else if (passphrase) {
          if (isRecoveryKeyString(passphrase)) {
            throw new SyncAuthError(
              'Please enter a regular passphrase (not a recovery key) when creating a new sync group'
            );
          }
          if (String(passphrase).length < 8) {
            throw new SyncAuthError('E2EE sync passphrase must be at least 8 characters');
          }
          syncGroupId = `grp_${randomBytes(8).toString('hex')}`;
          keyEpoch = 1;
          kdfParams = { ...DEFAULT_KDF_PARAMS };
          kdfSaltB64 = generateSaltB64(16);
          masterKey = await deriveMasterKey(passphrase, kdfSaltB64, kdfParams);
          coldInitialized = true;
        } else {
          masterKey = getEffectiveMasterKey(cfg, creds);
          if (!masterKey || !kdfSaltB64) {
            throw new SyncAuthError('E2EE sync passphrase is required when setting up sync');
          }
          if (!syncGroupId || bindingChanged) {
            syncGroupId = `grp_${randomBytes(8).toString('hex')}`;
            keyEpoch = 1;
            coldInitialized = true;
          }
        }
        // Conditional create of meta.json so two cold machines cannot overwrite each other
        await ensureGroupMeta(
          store,
          { ...cfg, syncGroupId, keyEpoch, kdfParams, kdfSaltB64 },
          masterKey,
          { initIfMissing: true }
        );
      }

      const keyCheckHmacB64 = computeKeyCheckHmac(masterKey, kdfSaltB64);

      const existingProfiles = Array.isArray(cfg.profiles) ? [...cfg.profiles] : [];
      let matchedIdx = profileId ? existingProfiles.findIndex((p) => p.id === profileId) : -1;
      if (matchedIdx < 0) {
        matchedIdx = existingProfiles.findIndex((p) => computeDestinationBinding(p.store || {}) === nextBinding);
      }
      const activeProfileId =
        matchedIdx >= 0 ? existingProfiles[matchedIdx].id : profileId || `prof_${randomBytes(6).toString('hex')}`;
      const resolvedProfileName = sanitizeProfileName(
        profileName || (matchedIdx >= 0 ? existingProfiles[matchedIdx].name : ''),
        nextStore
      );
      const nowTs = Date.now();
      const prevProf = matchedIdx >= 0 ? existingProfiles[matchedIdx] : null;
      const prevTombTs = Number(cfg.profileTombstones?.[nextBinding]?.deletedAt || 0);
      const nextUpdatedAt = Math.max(nowTs, Number(prevProf?.updatedAt || 0) + 1, prevTombTs + 1);
      const suppliedCreds = Boolean(storeAuth && Object.keys(storeAuth).length > 0);
      const profileEntry = {
        id: activeProfileId,
        name: resolvedProfileName,
        store: nextStore,
        updatedAt: nextUpdatedAt,
        originMachineId: identity.machineId,
        credsUpdatedAt: suppliedCreds
          ? nextUpdatedAt
          : prevProf && computeDestinationBinding(prevProf.store || {}) === nextBinding
            ? Number(prevProf.credsUpdatedAt || (Object.keys(nextAuth).length > 0 ? nextUpdatedAt : 0))
            : Object.keys(nextAuth).length > 0
              ? nextUpdatedAt
              : 0,
        credsClearedAt: 0,
        pendingRemoteDelete: false,
      };
      if (matchedIdx >= 0) existingProfiles[matchedIdx] = profileEntry;
      else existingProfiles.push(profileEntry);

      const nextTombstones = { ...(cfg.profileTombstones || {}) };
      delete nextTombstones[nextBinding];

      const nextCfg = {
        ...cfg,
        enabled: nextEnabled,
        lastPayloadSha256: '', // Re-establish publication after a backend join/reconfiguration.
        discovery: null,
        syncGroupId,
        keyEpoch,
        kdfParams,
        kdfSaltB64,
        store: nextStore,
        activeProfileId,
        profiles: existingProfiles,
        profileTombstones: nextTombstones,
        autoSyncMinutes:
          autoSyncMinutes !== undefined ? Math.max(0, Number(autoSyncMinutes) || 0) : cfg.autoSyncMinutes,
        defaultAnalyticsDeviceScope:
          defaultAnalyticsDeviceScope !== undefined
            ? normalizeDeviceScope(defaultAnalyticsDeviceScope, 'local_only')
            : cfg.defaultAnalyticsDeviceScope,
        probeRole:
          probeRole !== undefined && ['auto', 'primary', 'passive'].includes(probeRole)
            ? probeRole
            : cfg.probeRole,
        rememberMasterKey: nextRemember,
        shareRemoteProfiles:
          shareRemoteProfiles !== undefined ? Boolean(shareRemoteProfiles) : cfg.shareRemoteProfiles !== false,
        shareRemoteCredentials:
          shareRemoteCredentials !== undefined
            ? Boolean(shareRemoteCredentials)
            : Boolean(cfg.shareRemoteCredentials),
        autoFollowMigration:
          autoFollowMigration !== undefined
            ? Boolean(autoFollowMigration)
            : Boolean(cfg.autoFollowMigration),
        syncPreferences:
          syncPreferences !== undefined
            ? Boolean(syncPreferences)
            : Boolean(cfg.syncPreferences),
        lastError: '',
      };
      const switching = bindingChanged || cfg.syncGroupId !== syncGroupId;
      if (switching) {
        nextCfg.localSeq = 0;
        nextCfg.lastManifestSha256 = '';
        nextCfg.lastManifestEtag = '';
        nextCfg.uploadedBlobs = {};
        nextCfg.prevManifestBlobs = [];
        nextCfg.lastManifestKey = '';
        nextCfg.lastPayloadSha256 = '';
      }

      const nextProfileAuthById = { ...(creds.profileAuthById || {}) };
      nextProfileAuthById[activeProfileId] = {
        destinationBinding: nextBinding,
        storeAuth: nextAuth,
      };
      const nextCreds = {
        schemaVersion: 2,
        destinationBinding: nextBinding,
        keyCheckHmacB64,
        masterKeyB64: nextRemember ? masterKey.toString('base64') : '',
        storeAuth: nextAuth,
        profileAuthById: nextProfileAuthById,
      };

      const release = switching ? acquireInterprocessWriterLock(dataDir) : () => {};
      try {
        withPrefsLock(dataDir, () => {
          if (switching) assertScope(publicationScope(cfg), publicationScope(loadSyncConfig(dataDir)));
          saveSyncCredentials(dataDir, nextCreds);
          saveSyncConfig(dataDir, nextCfg);
          if (switching) quarantinePublication();
        });
        sessionMasterKey = masterKey;
        // P1-1: Reset peer checkpoints whenever destination binding OR syncGroupId changes so migrating
        // to a fresh remote (even when preserving the same syncGroupId!) does NOT trigger false forks
        // when peers follow and restart at seq=1!
        if (switching && cacheDb) {
          try {
            if (bindingChanged) {
              cacheDb
                .prepare(
                  `UPDATE sync_peers
                   SET last_seq = 0, last_heartbeat_at = 0, last_manifest_sha256 = '', rollup_hashes_json = '{}',
                       fork_detected = 0, fork_info_json = '', last_error = '', sync_group_id = ?`
                )
                .run(syncGroupId);
            } else {
              cacheDb
                .prepare(
                  `UPDATE sync_peers
                   SET last_seq = 0, last_heartbeat_at = 0, last_manifest_sha256 = '', rollup_hashes_json = '{}',
                       fork_detected = 0, fork_info_json = '', last_error = '', sync_group_id = ?
                   WHERE sync_group_id != ?`
                )
                .run(syncGroupId, syncGroupId);
            }
          } catch {
            // ignore if sync_peers unavailable
          }
        }
      } finally {
        release();
      }
      rescheduleBackground();
      const recovery = coldInitialized ? buildRecoveryBundle(masterKey, nextCfg) : null;
      return {
        ...getStatus(),
        connection: conn,
        ...(recovery ? { recoveryKey: recovery.recoveryKey, recoveryCardText: recovery.cardText, recoveryFileName: recovery.fileName } : {}),
      };
    });
  }

  /**
   * Save or update a named remote backend profile WITHOUT necessarily activating it.
   * Credentials remain strictly destination-bound per profile.
   */
  async function saveProfile({ id = '', name = '', store: storeConfig, storeAuth = null } = {}) {
    assertWritable();
    return withMutex(async () => {
      if (!storeConfig || !storeConfig.type) {
        throw new SyncStoreError('Storage backend configuration is required', { code: 'INVALID_CONFIG' });
      }
      const nextStore = { ...storeConfig };
      if (nextStore.prefix) nextStore.prefix = normalizePrefix(nextStore.prefix);
      const nextBinding = computeDestinationBinding(nextStore);

      const cfg = loadSyncConfig(dataDir);
      const creds = loadSyncCredentials(dataDir);
      const profiles = Array.isArray(cfg.profiles) ? [...cfg.profiles] : [];
      let idx = id ? profiles.findIndex((p) => p.id === id) : -1;
      const profileId = idx >= 0 ? profiles[idx].id : `prof_${randomBytes(6).toString('hex')}`;
      const prevAuthEntry = creds.profileAuthById?.[profileId];
      const nextAuth =
        storeAuth && Object.keys(storeAuth).length > 0
          ? { ...storeAuth }
          : prevAuthEntry && prevAuthEntry.destinationBinding === nextBinding
            ? { ...(prevAuthEntry.storeAuth || {}) }
            : {};

      // Validate store config structure cleanly (allow pre-saving remote config without credentials yet)
      const validationAuth =
        Object.keys(nextAuth).length > 0
          ? nextAuth
          : {
              username: '__validate__',
              password: '__validate__',
              token: '__validate__',
              accessKeyId: '__validate__',
              secretAccessKey: '__validate__',
            };
      createBlobStore(nextStore, validationAuth);

      const nowTs = Date.now();
      const prevProf = idx >= 0 ? profiles[idx] : null;
      const prevTombTs = Number(cfg.profileTombstones?.[nextBinding]?.deletedAt || 0);
      const nextUpdatedAt = Math.max(nowTs, Number(prevProf?.updatedAt || 0) + 1, prevTombTs + 1);
      const suppliedCreds = Boolean(storeAuth && Object.keys(storeAuth).length > 0);
      const clearedCreds = Boolean(prevAuthEntry && prevAuthEntry.destinationBinding !== nextBinding && !suppliedCreds);
      const entry = {
        id: profileId,
        name: sanitizeProfileName(name || (idx >= 0 ? profiles[idx].name : ''), nextStore),
        store: nextStore,
        updatedAt: nextUpdatedAt,
        originMachineId: identity.machineId,
        credsUpdatedAt: suppliedCreds
          ? nextUpdatedAt
          : clearedCreds
            ? 0
            : Number(prevProf?.credsUpdatedAt || (Object.keys(nextAuth).length > 0 ? nextUpdatedAt : 0)),
        credsClearedAt: clearedCreds ? nextUpdatedAt : 0,
        pendingRemoteDelete: false,
      };
      if (idx >= 0) profiles[idx] = entry;
      else profiles.push(entry);

      cfg.profiles = profiles;
      if (cfg.profileTombstones && cfg.profileTombstones[nextBinding]) {
        delete cfg.profileTombstones[nextBinding];
      }
      creds.profileAuthById = {
        ...(creds.profileAuthById || {}),
        [profileId]: { destinationBinding: nextBinding, storeAuth: nextAuth },
      };
      saveSyncCredentials(dataDir, creds);
      saveSyncConfig(dataDir, cfg);
      return { ok: true, profileId, status: getStatus() };
    });
  }

  /**
   * Delete a saved inactive remote profile and its destination-bound credentials.
   * Records a deletion tombstone for shareable cloud profiles so peers converge cleanly.
   */
  async function deleteProfile(id) {
    assertWritable();
    const pid = String(id || '').trim();
    if (!pid) throw new SyncStoreError('profile id is required', { code: 'INVALID_CONFIG' });
    return withMutex(async () => {
      const cfg = loadSyncConfig(dataDir);
      if (cfg.enabled && cfg.activeProfileId === pid) {
        throw new SyncStoreError('Cannot delete the currently active remote; disable sync or switch remotes first', {
          code: 'ACTIVE_PROFILE',
        });
      }
      const creds = loadSyncCredentials(dataDir);
      const targetProf = (cfg.profiles || []).find((p) => p.id === pid);
      cfg.profiles = (cfg.profiles || []).filter((p) => p.id !== pid);
      if (cfg.activeProfileId === pid) cfg.activeProfileId = '';
      if (targetProf?.store && targetProf.store.type !== 'fs') {
        const b = computeDestinationBinding(targetProf.store);
        const tombs = { ...(cfg.profileTombstones || {}) };
        tombs[b] = {
          deletedAt: Math.max(Date.now(), Number(targetProf.updatedAt || 0) + 1),
          originMachineId: identity.machineId,
        };
        // Bound tombstone table to 200 most recent deletions
        const entries = Object.entries(tombs).sort((a, b2) => Number(b2[1]?.deletedAt || 0) - Number(a[1]?.deletedAt || 0));
        cfg.profileTombstones = Object.fromEntries(entries.slice(0, 200));
      }
      if (creds.profileAuthById && Object.prototype.hasOwnProperty.call(creds.profileAuthById, pid)) {
        delete creds.profileAuthById[pid];
      }
      saveSyncCredentials(dataDir, creds);
      saveSyncConfig(dataDir, cfg);
      return { ok: true, status: getStatus() };
    });
  }

  /**
   * Activate a saved remote profile, optionally migrating data from the current active remote
   * (best-effort pull current peers -> switch & initialize/join target -> push full merged state).
   */
  async function activateProfile(
    id,
    { passphrase = '', rememberMasterKey = undefined, migrateFromCurrent = false } = {}
  ) {
    assertWritable();
    const pid = String(id || '').trim();
    const cfgBefore = loadSyncConfig(dataDir);
    const credsBefore = loadSyncCredentials(dataDir);
    const target = (cfgBefore.profiles || []).find((p) => p.id === pid);
    if (!target) {
      throw new SyncNotFoundError(`Saved remote profile not found: ${pid}`);
    }
    const fromProfileId = cfgBefore.activeProfileId || '';
    let pulledPeersBeforeMigrate = 0;

    if (migrateFromCurrent && cfgBefore.enabled && cfgBefore.store && fromProfileId !== pid) {
      const mk = getEffectiveMasterKey(cfgBefore, credsBefore);
      if (mk) {
        try {
          const pullRes = await pull({ passphrase });
          pulledPeersBeforeMigrate = Number(pullRes?.peersProcessed || 0);
        } catch {
          // Best-effort pre-migration pull: local DB still holds all synced state even if old remote is unreachable
        }
      }
    }

    const targetBinding = computeDestinationBinding(target.store || {});
    const oldBinding = cfgBefore.store ? computeDestinationBinding(cfgBefore.store) : '';
    const authEntry = credsBefore.profileAuthById?.[pid];
    const boundAuth =
      authEntry && authEntry.destinationBinding === targetBinding && authEntry.storeAuth
        ? { ...authEntry.storeAuth }
        : null;

    // Capture the old group's masterKey before switching so migrating to an empty destination
    // preserves the same syncGroupId/keyEpoch/masterKey ONLY when the caller is reusing the existing
    // group's passphrase (or no new passphrase was given). If the caller explicitly supplies a DIFFERENT
    // passphrase, honor their intent to initialize a brand-new group on the empty target remote.
    let prevMasterKey = getEffectiveMasterKey(cfgBefore, credsBefore);
    let passphraseMatchesOldGroup = !passphrase;
    if (passphrase && cfgBefore.kdfSaltB64 && cfgBefore.syncGroupId) {
      try {
        const candidate = await resolveMasterKeyInput(passphrase, {
          saltB64: cfgBefore.kdfSaltB64,
          kdfParams: cfgBefore.kdfParams,
          syncGroupId: cfgBefore.syncGroupId,
          keyEpoch: cfgBefore.keyEpoch,
          allowRecoveryKey: true,
        });
        if (verifyKeyCheckHmac(candidate, cfgBefore.kdfSaltB64, credsBefore.keyCheckHmacB64)) {
          prevMasterKey = candidate;
          passphraseMatchesOldGroup = true;
        }
      } catch {
        // passphrase may be for a different/new group on the target remote
      }
    }
    const preserveGroupForMigration =
      migrateFromCurrent &&
      passphraseMatchesOldGroup &&
      prevMasterKey &&
      cfgBefore.syncGroupId &&
      cfgBefore.kdfSaltB64 &&
      oldBinding !== targetBinding
        ? {
            syncGroupId: cfgBefore.syncGroupId,
            keyEpoch: Number(cfgBefore.keyEpoch || 1),
            kdfParams: cfgBefore.kdfParams || DEFAULT_KDF_PARAMS,
            kdfSaltB64: cfgBefore.kdfSaltB64,
            masterKey: prevMasterKey,
          }
        : null;

    await configure({
      enabled: true,
      store: target.store,
      storeAuth: boundAuth,
      passphrase,
      rememberMasterKey,
      profileId: target.id,
      profileName: target.name,
      preserveGroupForMigration,
    });

    let pushedSeq = null;
    let pulledPeersOnTarget = 0;
    let migrationNoticePublished = false;
    if (migrateFromCurrent) {
      const pushRes = await push({ passphrase });
      pushedSeq = pushRes?.seq ?? null;

      // Best-effort: publish a signed migration notice on the OLD remote using the OLD group's key
      // ONLY when the destination remains in the same syncGroupId & keyEpoch so old peers can decrypt and follow it.
      if (
        cfgBefore.enabled &&
        cfgBefore.store &&
        oldBinding &&
        oldBinding !== targetBinding &&
        target.store?.type !== 'fs' &&
        cfgBefore.shareRemoteProfiles !== false &&
        prevMasterKey
      ) {
        try {
          const cleanToStore = validateImportedRemoteStore(target.store, {
            allowPrivateForTest: allowPrivateImportForTest,
          });
          const afterCfg = loadSyncConfig(dataDir);
          if (
            afterCfg.syncGroupId &&
            afterCfg.syncGroupId === cfgBefore.syncGroupId &&
            Number(afterCfg.keyEpoch || 1) === Number(cfgBefore.keyEpoch || 1)
          ) {
            const notice = {
              noticeId: `mig_${randomBytes(6).toString('hex')}`,
              syncGroupId: cfgBefore.syncGroupId,
              keyEpoch: Number(cfgBefore.keyEpoch || 1),
              fromBinding: oldBinding,
              toBinding: computeDestinationBinding(cleanToStore),
              toName: target.name || defaultProfileName(cleanToStore),
              toStore: cleanToStore,
              migratedAt: Date.now(),
              originMachineId: identity.machineId,
            };
            const oldAuth = credsBefore.destinationBinding === oldBinding ? credsBefore.storeAuth || {} : {};
            const oldStore = createBlobStore(cfgBefore.store, oldAuth);
            const oldKey = `machines/${identity.machineId}/migration_notice.enc`;
            const noticeEnc = encryptBlob(notice, prevMasterKey, cfgBefore.kdfSaltB64, {
              syncGroupId: cfgBefore.syncGroupId,
              keyEpoch: cfgBefore.keyEpoch,
              machineId: identity.machineId,
              kind: 'migration_notice',
              objectKey: oldKey,
            });
            await oldStore.put(oldKey, noticeEnc.wire);
            migrationNoticePublished = true;
          }
        } catch {
          // Best-effort notice only; never fail a completed migration if old remote is offline/read-only
        }
      }
    } else {
      // Independent activation / switch: immediately pull any peers already on the target remote,
      // then push this machine's own data so peers joining the same remote see it right away.
      try {
        const pullTargetRes = await pull({ passphrase });
        pulledPeersOnTarget = Number(pullTargetRes?.peersProcessed || 0);
      } catch {
        // Best-effort pull on target (e.g. empty target or transient read error)
      }
      const pushRes = await push({ passphrase });
      pushedSeq = pushRes?.seq ?? null;
    }

    return {
      ok: true,
      migrated: Boolean(migrateFromCurrent),
      migrationNoticePublished,
      fromProfileId,
      toProfileId: pid,
      pulledPeersBeforeMigrate,
      pulledPeersOnTarget,
      pushedSeq,
      status: getStatus(),
    };
  }

  /**
   * Explicitly follow a peer-published migration notice after user confirmation.
   * Re-validates target store statically, verifies target remote `meta.json` group/epoch/HMAC,
   * activates the target profile, clears the notice, and pulls latest peers.
   */
  async function followMigration({ noticeId = '', passphrase = '', storeAuth = null, rememberMasterKey = undefined } = {}) {
    assertWritable();
    const cfg = loadSyncConfig(dataDir);
    const creds = loadSyncCredentials(dataDir);
    const notice = cfg.pendingMigrationNotice;
    if (!notice || !notice.toStore) {
      throw new SyncNotFoundError('No pending migration notice to follow');
    }
    const reqNoticeId = String(noticeId || '').trim();
    if (reqNoticeId && reqNoticeId !== String(notice.noticeId || '')) {
      throw new SyncConflictError('Migration notice changed or is stale; refresh status and confirm again');
    }
    const dismissedSet = new Set(cfg.dismissedMigrationNoticeIds || []);
    const activeBindingNow = cfg.store ? computeDestinationBinding(cfg.store) : '';
    if (
      dismissedSet.has(String(notice.noticeId || '')) ||
      notice.syncGroupId !== cfg.syncGroupId ||
      Number(notice.keyEpoch) !== Number(cfg.keyEpoch) ||
      notice.fromBinding !== activeBindingNow
    ) {
      throw new SyncStoreError('Migration notice is no longer valid for the active sync group', {
        code: 'INVALID_MIGRATION',
      });
    }
    const cleanToStore = validateImportedRemoteStore(notice.toStore, {
      allowPrivateForTest: allowPrivateImportForTest,
    });
    const toBinding = computeDestinationBinding(cleanToStore);
    if (toBinding !== notice.toBinding) {
      throw new SyncStoreError('Migration notice destination binding mismatch', { code: 'INVALID_MIGRATION' });
    }
    // Enforce runtime DNS public-routable check on the peer-supplied target host before any network I/O
    if (!allowPrivateImportForTest) {
      const targetUrlStr =
        cleanToStore.type === 's3'
          ? cleanToStore.endpoint
          : cleanToStore.type === 'github'
            ? cleanToStore.apiBase || 'https://api.github.com'
            : cleanToStore.url;
      if (targetUrlStr) {
        await assertPublicRoutableHost(new URL(targetUrlStr).hostname);
      }
    }

    // Resolve destination-bound credentials (supplied or pre-synced for that exact binding)
    const matchedProf = (cfg.profiles || []).find((p) => computeDestinationBinding(p.store || {}) === toBinding);
    const savedAuthEntry = matchedProf ? creds.profileAuthById?.[matchedProf.id] : null;
    const effectiveAuth =
      storeAuth && Object.keys(storeAuth).length > 0
        ? { ...storeAuth }
        : savedAuthEntry && savedAuthEntry.destinationBinding === toBinding && savedAuthEntry.storeAuth
          ? { ...savedAuthEntry.storeAuth }
          : {};

    const masterKey = passphrase
      ? await resolveMasterKeyInput(passphrase, {
          saltB64: cfg.kdfSaltB64,
          kdfParams: cfg.kdfParams,
          syncGroupId: cfg.syncGroupId,
          keyEpoch: cfg.keyEpoch,
          allowRecoveryKey: true,
        })
      : getEffectiveMasterKey(cfg, creds);
    if (!masterKey) {
      throw new SyncAuthError('Sync key is locked; unlock with your E2EE passphrase first');
    }

    // Read-only verification against target store meta.json BEFORE switching!
    const targetStore = createBlobStore(cleanToStore, effectiveAuth);
    const rawMeta = await targetStore.get('meta.json');
    const targetMeta = JSON.parse(rawMeta.data.toString('utf-8'));
    if (
      targetMeta.syncGroupId !== cfg.syncGroupId ||
      Number(targetMeta.keyEpoch) !== Number(cfg.keyEpoch) ||
      !verifyMetaHeaderMac(masterKey, targetMeta)
    ) {
      throw new SyncAuthError('Target remote sync group or HMAC verification failed; refusing migration');
    }

    await configure({
      enabled: true,
      store: cleanToStore,
      storeAuth: Object.keys(effectiveAuth).length > 0 ? effectiveAuth : null,
      passphrase,
      rememberMasterKey,
      profileId: matchedProf?.id || '',
      profileName: notice.toName || matchedProf?.name || defaultProfileName(cleanToStore),
      requireExistingGroup: true,
      expectedGroupId: cfg.syncGroupId,
      expectedKeyEpoch: Number(cfg.keyEpoch),
    });

    patchSyncConfig(dataDir, (fresh) => {
      const dismissed = new Set(fresh.dismissedMigrationNoticeIds || []);
      if (notice.noticeId) dismissed.add(String(notice.noticeId));
      fresh.dismissedMigrationNoticeIds = [...dismissed].slice(-50);
      fresh.pendingMigrationNotice = null;
    });

    const pullRes = await pull({ passphrase, _skipAutoFollow: true });
    const pushRes = await push({ passphrase });
    return {
      ok: true,
      followedTo: notice.toName || toBinding,
      pull: pullRes,
      push: pushRes,
      status: getStatus(),
    };
  }

  function dismissMigrationNotice() {
    assertWritable();
    patchSyncConfig(dataDir, (fresh) => {
      const notice = fresh.pendingMigrationNotice;
      const dismissed = new Set(fresh.dismissedMigrationNoticeIds || []);
      if (notice?.noticeId) dismissed.add(String(notice.noticeId));
      fresh.dismissedMigrationNoticeIds = [...dismissed].slice(-50);
      fresh.pendingMigrationNotice = null;
    });
    return { ok: true, status: getStatus() };
  }

  /**
   * Build the E2EE `remote_profiles` payload for live cloud push ONLY (never offline bundles or SSH!).
   */
  function buildSharedRemoteProfilesPayload(cfg, creds) {
    if (cfg.shareRemoteProfiles === false) return null;
    // Never write encrypted cloud credentials into a local filesystem (`fs`) sync folder
    const shareCreds = Boolean(cfg.shareRemoteCredentials) && cfg.store?.type !== 'fs';
    const items = [];
    for (const p of cfg.profiles || []) {
      if (!p?.store?.type || p.store.type === 'fs' || p.pendingRemoteDelete) continue;
      let cleanStore;
      try {
        cleanStore = validateImportedRemoteStore(p.store, { allowPrivateForTest: allowPrivateImportForTest });
      } catch {
        continue; // skip non-shareable or private/local profiles silently
      }
      const binding = computeDestinationBinding(cleanStore);
      const entry = {
        destinationBinding: binding,
        name: sanitizeProfileName(p.name, cleanStore),
        store: cleanStore,
        updatedAt: Number(p.updatedAt || Date.now()),
        originMachineId: String(p.originMachineId || identity.machineId),
        credsUpdatedAt: Number(p.credsUpdatedAt || 0),
        credsClearedAt: Number(p.credsClearedAt || 0),
      };
      if (shareCreds && !(cleanStore.type === 'github' && cleanStore.authMode === 'gh_cli')) {
        const pa = creds.profileAuthById?.[p.id];
        if (pa && pa.destinationBinding === binding && pa.storeAuth) {
          const cleanAuth = sanitizeImportedStoreAuth(cleanStore, pa.storeAuth);
          if (Object.keys(cleanAuth).length > 0) {
            entry.storeAuth = cleanAuth;
          }
        }
      }
      items.push(entry);
    }

    const tombstones = [];
    for (const [binding, info] of Object.entries(cfg.profileTombstones || {})) {
      if (!binding || binding.startsWith('fs:')) continue;
      tombstones.push({
        destinationBinding: binding,
        deletedAt: Number(info?.deletedAt || 0),
        originMachineId: String(info?.originMachineId || identity.machineId),
      });
    }

    if (items.length === 0 && tombstones.length === 0) return null;
    return { v: SYNC_CRYPTO_VERSION, items, tombstones };
  }

  /**
   * Deterministic, SSRF-safe CRDT merge of peer `remote_profiles` into local config + credentials.
   * Uses a single locked atomic critical section (`patchSyncConfigAndCredentials`).
   */
  function applyImportedRemoteProfiles(peerId, payloads, nowMs) {
    if (!Array.isArray(payloads) || payloads.length === 0) return { changed: false };
    const maxAllowedTs = nowMs + FUTURE_SKEW_POLICY_MS;
    const clampTs = (raw) => Math.max(0, Math.min(Number(raw || 0), maxAllowedTs));
    let changed = false;

    patchSyncConfigAndCredentials(dataDir, (freshCfg, freshCreds) => {
      if (freshCfg.shareRemoteProfiles === false) return false;
      const acceptCreds = Boolean(freshCfg.shareRemoteCredentials);
      const profiles = Array.isArray(freshCfg.profiles) ? [...freshCfg.profiles] : [];
      const tombstones = { ...(freshCfg.profileTombstones || {}) };
      const authById = { ...(freshCreds.profileAuthById || {}) };

      // Step 1: Merge incoming deletion tombstones first
      for (const pl of payloads) {
        for (const t of Array.isArray(pl?.tombstones) ? pl.tombstones : []) {
          const binding = String(t?.destinationBinding || '').trim();
          if (!binding || binding.startsWith('fs:')) continue;
          const delTs = clampTs(t.deletedAt);
          if (!delTs) continue;
          const origin = String(t.originMachineId || peerId);
          const prevT = tombstones[binding];
          if (!prevT || delTs > Number(prevT.deletedAt || 0) || (delTs === Number(prevT.deletedAt || 0) && origin > String(prevT.originMachineId || ''))) {
            tombstones[binding] = { deletedAt: delTs, originMachineId: origin };
            changed = true;
          }
        }
      }

      // Apply tombstones against local profiles
      for (let i = profiles.length - 1; i >= 0; i--) {
        const prof = profiles[i];
        if (!prof?.store || prof.store.type === 'fs') continue;
        const b = computeDestinationBinding(prof.store);
        const tb = tombstones[b];
        if (!tb) continue;
        const profTs = Number(prof.updatedAt || 0);
        if (Number(tb.deletedAt || 0) >= profTs) {
          if (freshCfg.enabled && freshCfg.activeProfileId === prof.id) {
            // Claude P1-6: never silently kill an active local sync; mark pendingRemoteDelete instead
            if (!prof.pendingRemoteDelete) {
              profiles[i] = { ...prof, pendingRemoteDelete: true };
              changed = true;
            }
          } else {
            profiles.splice(i, 1);
            delete authById[prof.id];
            if (freshCfg.activeProfileId === prof.id) freshCfg.activeProfileId = '';
            changed = true;
          }
        }
      }

      // Step 2: Merge incoming cloud remote profiles with static SSRF validation + LWW
      for (const pl of payloads) {
        for (const item of Array.isArray(pl?.items) ? pl.items : []) {
          let cleanStore;
          try {
            cleanStore = validateImportedRemoteStore(item?.store, { allowPrivateForTest: allowPrivateImportForTest });
          } catch {
            continue; // Silently reject SSRF/fs/non-HTTPS/malformed peer store
          }
          const binding = computeDestinationBinding(cleanStore);
          if (binding !== String(item?.destinationBinding || '')) continue;

          const inUpdatedAt = clampTs(item.updatedAt);
          const inOrigin = String(item.originMachineId || peerId);
          const inCredsUpdatedAt = clampTs(item.credsUpdatedAt);
          const inCredsClearedAt = clampTs(item.credsClearedAt);

          // Skip if superseded by a newer tombstone
          const tb = tombstones[binding];
          if (tb && Number(tb.deletedAt || 0) >= inUpdatedAt) continue;

          const idx = profiles.findIndex((p) => computeDestinationBinding(p.store || {}) === binding);
          const cleanName = sanitizeProfileName(item.name, cleanStore);

          let targetId;
          if (idx < 0) {
            targetId = `prof_${randomBytes(6).toString('hex')}`;
            profiles.push({
              id: targetId,
              name: cleanName,
              store: cleanStore,
              updatedAt: inUpdatedAt,
              originMachineId: inOrigin,
              credsUpdatedAt: 0,
              credsClearedAt: inCredsClearedAt,
              pendingRemoteDelete: false,
            });
            changed = true;
          } else {
            const loc = profiles[idx];
            targetId = loc.id;
            const locTs = Number(loc.updatedAt || 0);
            const locOrigin = String(loc.originMachineId || '');
            const inHash = sha256Hex(JSON.stringify({ name: cleanName, store: cleanStore }));
            const locHash = sha256Hex(JSON.stringify({ name: loc.name, store: loc.store }));
            const incomingWins =
              inUpdatedAt > locTs ||
              (inUpdatedAt === locTs &&
                (inOrigin > locOrigin || (inOrigin === locOrigin && inHash > locHash)));
            if (incomingWins) {
              profiles[idx] = {
                ...loc,
                name: cleanName,
                store: cleanStore,
                updatedAt: inUpdatedAt,
                originMachineId: inOrigin,
                pendingRemoteDelete: false,
              };
              changed = true;
            }
          }

          // Optional E2EE credential merge (strictly gated on local `shareRemoteCredentials === true`)
          if (acceptCreds && !(cleanStore.type === 'github' && cleanStore.authMode === 'gh_cli')) {
            const profRef = profiles.find((p) => p.id === targetId);
            const locCredsTs = Number(profRef?.credsUpdatedAt || 0);
            const locCredsClearedTs = Number(profRef?.credsClearedAt || 0);
            const locCredsBarrier = Math.max(locCredsTs, locCredsClearedTs);
            const isActiveTarget = Boolean(freshCfg.enabled && freshCfg.activeProfileId === targetId);
            if (inCredsClearedAt > locCredsTs && inCredsClearedAt > locCredsClearedTs && !isActiveTarget) {
              authById[targetId] = { destinationBinding: binding, storeAuth: {} };
              if (profRef) {
                profRef.credsUpdatedAt = 0;
                profRef.credsClearedAt = inCredsClearedAt;
              }
              changed = true;
            } else if (item.storeAuth && typeof item.storeAuth === 'object') {
              const cleanAuth = sanitizeImportedStoreAuth(cleanStore, item.storeAuth);
              const effInCredsTs = inCredsUpdatedAt || inUpdatedAt;
              const existingAuth = authById[targetId];
              const hasLocalAuth = Boolean(
                existingAuth && existingAuth.destinationBinding === binding && Object.keys(existingAuth.storeAuth || {}).length > 0
              );
              // Never allow a stale peer to restore credentials that were explicitly revoked (`credsClearedAt`)
              const beatsClear = effInCredsTs > locCredsClearedTs;
              if (Object.keys(cleanAuth).length > 0 && beatsClear && (!hasLocalAuth || effInCredsTs > locCredsBarrier)) {
                authById[targetId] = { destinationBinding: binding, storeAuth: cleanAuth };
                if (isActiveTarget && freshCreds.destinationBinding === binding) {
                  freshCreds.storeAuth = cleanAuth;
                }
                if (profRef) {
                  profRef.credsUpdatedAt = effInCredsTs;
                  profRef.credsClearedAt = 0;
                }
                changed = true;
              }
            }
          }
        }
      }

      if (!changed) return false;
      const tombEntries = Object.entries(tombstones).sort(
        (a, b) => Number(b[1]?.deletedAt || 0) - Number(a[1]?.deletedAt || 0)
      );
      freshCfg.profiles = profiles;
      freshCfg.profileTombstones = Object.fromEntries(tombEntries.slice(0, 200));
      freshCreds.profileAuthById = authById;
      return true;
    });

    return { changed };
  }

  /**
   * Rotate group passphrase / keyEpoch (explicit revocation step 2 after revoking storage creds,
   * OR passwordless recovery from any already-unlocked device).
   */
  async function rotateKey(newPassphrase) {
    assertWritable();
    if (!newPassphrase || String(newPassphrase).length < 8) {
      throw new SyncAuthError('New passphrase must be at least 8 characters');
    }
    if (isRecoveryKeyString(newPassphrase)) {
      throw new SyncAuthError('Please enter a regular passphrase (not a recovery key) when rotating the sync key');
    }
    return withMutex(async () => {
      const releaseLock = acquireInterprocessWriterLock(dataDir);
      try {
        const cfg = loadSyncConfig(dataDir);
        const creds = loadSyncCredentials(dataDir);
        if (!cfg.store) throw new SyncStoreError('Sync store is not configured');
        const store = createBlobStore(cfg.store, getBoundStoreAuth(cfg, creds));
        const nextEpoch = Number(cfg.keyEpoch || 1) + 1;
        const nextSalt = generateSaltB64(16);
        const nextKdf = { ...DEFAULT_KDF_PARAMS };
        const nextMasterKey = await deriveMasterKey(newPassphrase, nextSalt, nextKdf);

        const meta = {
          v: SYNC_CRYPTO_VERSION,
          syncGroupId: cfg.syncGroupId || `grp_${randomBytes(8).toString('hex')}`,
          keyEpoch: nextEpoch,
          kdf: 'scrypt',
          kdfParams: nextKdf,
          saltB64: nextSalt,
          createdAt: Date.now(),
        };
        meta.headerMacB64 = computeMetaHeaderMac(nextMasterKey, meta);
        const journalPath = join(dataDir, SYNC_PUB_JOURNAL_FILE);
        const journal = readJsonSafe(journalPath);
        const scope = publicationScope(cfg);
        const oldKey = getEffectiveMasterKey(cfg, creds);
        // Resolve an actual commit while the old key still authenticates it.
        // Rotating never needs to publish an abandoned old-epoch manifest.
        if (journal?.state === 'committing' && journal.manifestKey && journal.manifestSha256 &&
            Object.keys(scope).every((k) => !Object.hasOwn(journal, k) || journal[k] === scope[k])) {
          await recoverPublication(store, cfg, oldKey, journalPath, scope, { retiring: true });
        }
        await store.put('meta.json', Buffer.from(JSON.stringify(meta, null, 2), 'utf-8'));

        sessionMasterKey = nextMasterKey;
        const nextKeyCheck = computeKeyCheckHmac(nextMasterKey, nextSalt);
        patchSyncConfigAndCredentials(
          dataDir,
          (freshCfg, freshCreds) => {
            freshCfg.syncGroupId = meta.syncGroupId;
            freshCfg.keyEpoch = nextEpoch;
            // Preserve the sequence and write precondition across epochs.
            // Nothing from the old epoch is eligible for reuse or heartbeat.
            freshCfg.localSeq = cfg.localSeq;
            freshCfg.lastManifestSha256 = cfg.lastManifestSha256;
            freshCfg.lastManifestEtag = cfg.lastManifestEtag;
            freshCfg.lastManifestKey = '';
            freshCfg.lastPayloadSha256 = '';
            freshCfg.kdfSaltB64 = nextSalt;
            freshCfg.kdfParams = nextKdf;
            freshCfg.uploadedBlobs = {};
            freshCfg.prevManifestBlobs = [];
            freshCfg.lastError = '';
            freshCreds.keyCheckHmacB64 = nextKeyCheck;
            freshCreds.masterKeyB64 = freshCfg.rememberMasterKey ? nextMasterKey.toString('base64') : '';
            return true;
          },
          { holdLockAlready: true }
        );
        // A locked recovery only has the predecessor in memory until the checkpoint above succeeds.
        quarantinePublication();
        const recovery = buildRecoveryBundle(nextMasterKey, { ...cfg, syncGroupId: meta.syncGroupId, keyEpoch: nextEpoch, kdfSaltB64: nextSalt });
        return {
          ok: true,
          keyEpoch: nextEpoch,
          syncGroupId: meta.syncGroupId,
          recoveryKey: recovery.recoveryKey,
          cardText: recovery.cardText,
          fileName: recovery.fileName,
        };
      } finally {
        releaseLock();
      }
    });
  }

  // Require a complete, stable view of the target namespace. Cloud folders
  // may only archive on reset, never delete individual objects from a scan.
  async function fencedListing(store, prefix, { archive = false, expectedMeta = null } = {}) {
    const caps = store.capabilities;
    const canDelete = caps.supportsDelete && caps.completeListing && caps.readAfterWrite && caps.conditionalUpdate;
    const scan = async () => {
      const listed = await store.list(prefix);
      if (!completeScan(listed) || (!canDelete && !(archive && store.archiveGroup))) {
        throw new SyncStoreError(`Unsafe or incomplete listing: ${listed.warnings?.join(', ') || store.type}`, {
          code: 'INCOMPLETE_LISTING',
        });
      }
      const seen = new Set();
      for (const { key } of listed.items) {
        if (validateBlobKey(key) !== key || (prefix && !key.startsWith(prefix + '/')) || seen.has(key)) {
          throw new SyncConflictError('Invalid or duplicate key in deletion listing');
        }
        seen.add(key);
      }
      return listed.items;
    };
    const items = await scan();
    const snapshot = (rows) => JSON.stringify(rows.map(({ key, size, etag, mtimeMs }) => [key, size, etag, mtimeMs]).sort());
    if (snapshot(items) !== snapshot(await scan())) throw new SyncConflictError('Remote listing changed during cleanup');
    if (expectedMeta) {
      const meta = JSON.parse((await store.get('meta.json')).data.toString('utf8'));
      if (meta.syncGroupId !== expectedMeta.syncGroupId || meta.keyEpoch !== expectedMeta.keyEpoch) {
        throw new SyncConflictError('Remote group changed during cleanup');
      }
    }
    return new Map(items.map(({ key, etag }) => [key, etag]));
  }

  function requireDeleteVersions(versions, keys) {
    for (const key of keys) {
      const version = versions.get(key);
      if (typeof version !== 'string' || !version.trim().replace(/^"|"$/g, '').trim()) {
        throw new SyncConflictError(`Missing deletion version for ${key}`);
      }
    }
  }

  async function deleteGuarded(store, versions, keys, message) {
    requireDeleteVersions(versions, keys);
    // GitHub compares all SHAs and removes the entire set in one atomic commit.
    if (store.deleteBatch) {
      const result = await store.deleteBatch(keys, { message, ifMatchByKey: versions });
      return result.deletedCount;
    }
    const manifests = [];
    const remaining = [];
    for (const key of keys) {
      if (key === 'meta.json') continue;
      if (key.endsWith('/manifest.enc') || GENERATION_KEY_RE.test(key)) manifests.push(key);
      else remaining.push(key);
    }
    let deleted = 0;
    const remove = async (key) => {
      const result = await store.delete(key, { ifMatch: versions.get(key) });
      if (result.deleted) deleted++;
    };
    // A conflicting manifest may still reference any of the listed shards.
    await runWithConcurrency(manifests, store.capabilities.writeConcurrency, remove);
    await runWithConcurrency(remaining, store.capabilities.writeConcurrency, remove);
    if (keys.includes('meta.json')) await remove('meta.json');
    return deleted;
  }

  /**
   * Ultimate key-loss fallback: reset the remote sync group with a brand-new passphrase
   * while preserving 100% of local SQLite history (with automatic pre-reset DB + config backup).
   */
  async function resetRemoteGroup({
    newPassphrase = '',
    rememberMasterKey = undefined,
    cleanRemote = true,
    store: storeOverride = null,
    storeAuth = null,
    profileId = '',
    profileName = '',
    confirm = false,
  } = {}) {
    assertWritable();
    if (confirm !== true) {
      throw new SyncStoreError('Confirmation is required to reset the remote sync group', { code: 'CONFIRM_REQUIRED' });
    }
    if (!newPassphrase || String(newPassphrase).length < 8) {
      throw new SyncAuthError('New passphrase must be at least 8 characters');
    }
    if (isRecoveryKeyString(newPassphrase)) {
      throw new SyncAuthError('Please enter a regular passphrase (not a recovery key) for the new sync group');
    }

    return withMutex(async () => {
      const releaseLock = acquireInterprocessWriterLock(dataDir);
      try {
        const cfg = loadSyncConfig(dataDir);
        const creds = loadSyncCredentials(dataDir);
        const nextRemember = rememberMasterKey === undefined ? Boolean(cfg.rememberMasterKey) : Boolean(rememberMasterKey);

        // Resolve target store + bound auth (explicit unknown profileId MUST fail rather than falling back)
        let nextStore = storeOverride ? { ...storeOverride } : null;
        const explicitProfileId = String(profileId || '').trim();
        let resolvedProfileId = explicitProfileId || cfg.activeProfileId || '';
        let resolvedProfileName = profileName || '';
        if (!nextStore && explicitProfileId) {
          const prof = (cfg.profiles || []).find((p) => p.id === explicitProfileId);
          if (!prof?.store) {
            throw new SyncNotFoundError(`Saved remote profile not found: ${explicitProfileId}`);
          }
          nextStore = { ...prof.store };
          if (!resolvedProfileName) resolvedProfileName = prof.name;
        } else if (!nextStore && resolvedProfileId) {
          const prof = (cfg.profiles || []).find((p) => p.id === resolvedProfileId);
          if (prof?.store) {
            nextStore = { ...prof.store };
            if (!resolvedProfileName) resolvedProfileName = prof.name;
          }
        }
        if (!nextStore && cfg.store) nextStore = { ...cfg.store };
        if (!nextStore || !nextStore.type) {
          throw new SyncStoreError('Storage backend configuration is required to reset sync group', {
            code: 'INVALID_CONFIG',
          });
        }
        if (nextStore.prefix) nextStore.prefix = normalizePrefix(nextStore.prefix);
        const nextBinding = computeDestinationBinding(nextStore);

        let nextAuth;
        if (storeAuth && Object.keys(storeAuth).length > 0) {
          nextAuth = { ...storeAuth };
        } else if (resolvedProfileId && creds.profileAuthById?.[resolvedProfileId]?.destinationBinding === nextBinding) {
          nextAuth = { ...(creds.profileAuthById[resolvedProfileId].storeAuth || {}) };
        } else if (creds.destinationBinding === nextBinding) {
          nextAuth = { ...(creds.storeAuth || {}) };
        } else {
          nextAuth = {};
        }

        const store = createBlobStore(nextStore, nextAuth);
        const connection = await store.testConnection();
        if (connection.truncated || connection.complete === false || connection.incomplete) {
          throw new SyncStoreError('Incomplete listing during reset', { code: 'INCOMPLETE_LISTING' });
        }

        // Derive brand-new group key material BEFORE deleting anything on remote
        const syncGroupId = `grp_${randomBytes(8).toString('hex')}`;
        const keyEpoch = 1;
        const kdfParams = { ...DEFAULT_KDF_PARAMS };
        const kdfSaltB64 = generateSaltB64(16);
        const masterKey = await deriveMasterKey(newPassphrase, kdfSaltB64, kdfParams);
        const keyCheckHmacB64 = computeKeyCheckHmac(masterKey, kdfSaltB64);

        // Back up SQLite and configuration only. Credentials stay in their original private file.
        createPreImportBackup(cacheDb, dataDir, 'reset-group');

        // Clean old remote group objects (even when keep-old-blobs is set, remove meta.json, manifests & notices
        // so seq=1 conditional create on manifest.enc never conflicts with retained old manifests).
        let cleanedObjects = 0;
        const versions = await fencedListing(store, '', {
          archive: true,
          expectedMeta: connection.hasMeta && cfg.syncGroupId && computeDestinationBinding(cfg.store) === nextBinding
            ? cfg : null,
        });
        assertScope(publicationScope(cfg), publicationScope(loadSyncConfig(dataDir)));
        const allKeys = [...versions.keys()];
        let archivedGroup = null;
        const keysToDelete = cleanRemote
          ? allKeys.filter((k) => k === 'meta.json' || k.startsWith('machines/'))
          : allKeys.filter(
              (k) =>
                k === 'meta.json' ||
                /^machines\/[^/]+\/(?:manifest\.enc|heartbeat\.enc|migration_notice\.enc|gens\/.+)$/.test(k)
            );

        if (connection.hasMeta !== allKeys.includes('meta.json')) {
          throw new SyncConflictError('Remote metadata changed during reset');
        }
        if (store.archiveGroup) {
          archivedGroup = store.archiveGroup();
          cleanedObjects = allKeys.filter((k) => k === 'meta.json' || k.startsWith('machines/')).length;
        } else if (keysToDelete.length > 0) {
          cleanedObjects = await deleteGuarded(store, versions, keysToDelete, 'agy-lens sync reset group');
        }

        quarantinePublication();
        await ensureGroupMeta(
          store,
          { ...cfg, syncGroupId, keyEpoch, kdfParams, kdfSaltB64 },
          masterKey,
          { initIfMissing: true }
        );

        // Update profiles & local config/creds cleanly
        const existingProfiles = Array.isArray(cfg.profiles) ? [...cfg.profiles] : [];
        let matchedIdx = resolvedProfileId ? existingProfiles.findIndex((p) => p.id === resolvedProfileId) : -1;
        if (matchedIdx < 0) {
          matchedIdx = existingProfiles.findIndex((p) => computeDestinationBinding(p.store || {}) === nextBinding);
        }
        const activeProfileId =
          matchedIdx >= 0 ? existingProfiles[matchedIdx].id : resolvedProfileId || `prof_${randomBytes(6).toString('hex')}`;
        const prevProf = matchedIdx >= 0 ? existingProfiles[matchedIdx] : null;
        const profileEntry = {
          ...(prevProf || {}),
          id: activeProfileId,
          name: sanitizeProfileName(resolvedProfileName || prevProf?.name || '', nextStore),
          store: nextStore,
          updatedAt: Math.max(Date.now(), Number(prevProf?.updatedAt || 0) + 1),
          pendingRemoteDelete: false,
        };
        if (matchedIdx >= 0) existingProfiles[matchedIdx] = profileEntry;
        else existingProfiles.push(profileEntry);

        const nextCfg = {
          ...cfg,
          enabled: true,
          syncGroupId,
          keyEpoch,
          kdfParams,
          kdfSaltB64,
          store: nextStore,
          activeProfileId,
          profiles: existingProfiles,
          rememberMasterKey: nextRemember,
          localSeq: 0,
          lastManifestSha256: '',
          lastManifestEtag: '',
          uploadedBlobs: {},
          prevManifestBlobs: [],
          pendingMigrationNotice: null,
          lastError: '',
        };

        // Reset peer checkpoints to the new sync group so rejoining peers never trigger false forks
        if (cacheDb) {
          try {
            cacheDb
              .prepare(
                `UPDATE sync_peers
                 SET last_seq = 0, last_heartbeat_at = 0, last_manifest_sha256 = '', rollup_hashes_json = '{}',
                     fork_detected = 0, fork_info_json = '', last_error = '', sync_group_id = ?`
              )
              .run(syncGroupId);
          } catch {
            // ignore if sync_peers unavailable
          }
        }

        const nextProfileAuthById = { ...(creds.profileAuthById || {}) };
        nextProfileAuthById[activeProfileId] = { destinationBinding: nextBinding, storeAuth: nextAuth };
        const nextCreds = {
          schemaVersion: 2,
          destinationBinding: nextBinding,
          keyCheckHmacB64,
          masterKeyB64: nextRemember ? masterKey.toString('base64') : '',
          storeAuth: nextAuth,
          profileAuthById: nextProfileAuthById,
        };

        sessionMasterKey = masterKey;
        saveSyncCredentials(dataDir, nextCreds);
        saveSyncConfig(dataDir, nextCfg);
        rescheduleBackground();

        // Immediately push this machine's full local history while holding the writer lock
        const pushRes = await withSyncOps(() => pushUnlockedInner({ holdLockAlready: true }));
        const recovery = buildRecoveryBundle(masterKey, nextCfg);
        return {
          ok: true,
          cleanedObjects,
          archivedGroup,
          push: pushRes,
          recoveryKey: recovery.recoveryKey,
          cardText: recovery.cardText,
          fileName: recovery.fileName,
          status: getStatus(),
        };
      } finally {
        releaseLock();
      }
    });
  }

  function publicationScope(cfg) {
    return {
      destinationBinding: computeDestinationBinding(cfg.store),
      syncGroupId: cfg.syncGroupId,
      keyEpoch: Number(cfg.keyEpoch),
      machineId: identity.machineId,
    };
  }

  function assertScope(scope, actual) {
    if (Object.keys(scope).some((k) => scope[k] !== actual[k])) {
      throw new SyncConflictError('Publication destination, group, epoch or machine changed');
    }
  }

  async function readPublication(store, key) {
    try {
      return await store.get(key);
    } catch (err) {
      if (!(err instanceof SyncNotFoundError)) throw err;
      return null;
    }
  }

  function needsHeadCheck(store, localSeq) {
    const caps = store.capabilities;
    return !caps.useImmutableGens && !(localSeq ? caps.conditionalUpdate : caps.conditionalCreate);
  }

  async function checkPredecessor(store, key, cfg) {
    const head = await readPublication(store, key);
    if (cfg.localSeq ? !head || sha256Hex(head.data) !== cfg.lastManifestSha256 : head) {
      throw new SyncForkError('Remote publication changed before manifest write');
    }
  }

  async function recoverPublication(store, cfg, masterKey, journalPath, scope, { retiring = false } = {}) {
    if (!existsSync(journalPath)) return;
    const j = readJsonSafe(journalPath);
    if (j?.state === 'committed') return;
    if (j?.state !== 'committing') throw new SyncConflictError('Unreadable publication journal');
    const legacy = Object.keys(scope).some((k) => !Object.hasOwn(j, k));
    assertScope(scope, legacy ? { ...scope, ...j } : j);
    const seq = j.pendingSeq;
    const checkpoint = Number(cfg.localSeq || 0);
    // A repair can itself be interrupted before a good checkpoint is saved.
    // Retain the authenticated but incomplete parent solely for chaining/CAS.
    if (j.repairBase && seq > checkpoint) {
      const { seq: parent, sha256, etag } = j.repairBase;
      if (parent !== seq - 1 || parent <= checkpoint || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new SyncConflictError('Invalid publication repair base');
      }
      Object.assign(cfg, { localSeq: parent, lastManifestSha256: sha256, lastManifestEtag: etag, lastPayloadSha256: '' });
    }
    const local = Number(cfg.localSeq || 0);
    const base = `machines/${scope.machineId}/`;
    const immutable = store.capabilities.useImmutableGens;
    const prefix = `${base}gens/gen-${String(seq).padStart(10, '0')}-`;
    const validKey = immutable
      ? j.manifestKey?.startsWith(prefix) && /^[0-9a-f]{8}\.enc$/.test(j.manifestKey.slice(prefix.length))
      : j.manifestKey === base + 'manifest.enc';
    if (legacy && (!validKey || seq < local || (seq === local && j.manifestSha256 !== cfg.lastManifestSha256) ||
        !j.manifestSha256)) {
      quarantinePublication();
      return;
    }
    if (!validKey || !Number.isSafeInteger(seq) || seq < 1 || !/^[0-9a-f]{64}$/.test(j.manifestSha256) ||
        (seq !== local + 1 && !(seq === local && cfg.lastManifestSha256 === j.manifestSha256))) {
      throw new SyncConflictError('Unexpected pending publication key, digest or sequence');
    }
    if (immutable) {
      const siblings = await store.list(base + 'gens');
      if (!completeScan(siblings)) throw new SyncConflictError('Incomplete immutable publication listing');
      for (const { key } of siblings.items) {
        const match = key.match(GENERATION_KEY_RE);
        if (!match || match[1] !== scope.machineId) continue;
        const other = Number(match[2]);
        if (other > seq || (other === seq && key !== j.manifestKey)) {
          throw new SyncForkError('Newer or competing immutable publication');
        }
      }
    }
    let remote = await readPublication(store, j.manifestKey);
    const digest = remote && sha256Hex(remote.data);
    let replay = null;
    if (digest !== j.manifestSha256) {
      if (seq === local) throw new SyncConflictError('Pending publication no longer matches saved checkpoint');
      if (!remote && (immutable || !local)) {
        replay = store.capabilities.conditionalCreate ? { ifNoneMatch: '*' } : {};
      } else if (!immutable && local && digest === cfg.lastManifestSha256) {
        if (store.capabilities.conditionalUpdate && (!remote.etag || remote.etag !== cfg.lastManifestEtag)) {
          throw new SyncConflictError('Pending publication predecessor version changed');
        }
        replay = remote.etag ? { ifMatch: remote.etag } : {};
      } else if (remote) {
        throw new SyncForkError('Pending publication ciphertext differs from remote head');
      } else {
        throw new SyncConflictError('Pending publication unresolved');
      }
      if (retiring) {
        if (immutable) cfg.localSeq = seq; // A cloud folder may still be propagating this generation.
        return;
      }
      // Legacy and atomic batch intents cannot replay ciphertext. Rebuild only
      // after proving the predecessor, dropping any unverified cached shards.
      if (legacy || store.capabilities.supportsBatchPut) {
        cfg.uploadedBlobs = {};
        cfg.lastPayloadSha256 = '';
        return j.repairBase;
      }
      if (!j.manifestWire) throw new SyncConflictError('Missing pending publication ciphertext');
      const data = Buffer.from(j.manifestWire, 'base64');
      if (sha256Hex(data) !== j.manifestSha256) throw new SyncConflictError('Corrupt pending manifest');
      remote = { data };
    }
    if (retiring && !masterKey) {
      // Locked key rotation quarantines the exact old ciphertext. Only its
      // occupied sequence and version are needed to fence the new epoch.
      cfg.localSeq = seq;
      cfg.lastManifestSha256 = digest;
      cfg.lastManifestEtag = remote.etag || '';
      return;
    }
    const manifest = decryptBlob(remote.data, masterKey, cfg.kdfSaltB64, {
      ...scope, kind: 'manifest', objectKey: j.manifestKey,
    });
    if (manifest.seq !== seq || manifest.machine?.seq !== seq || manifest.machine.machineId !== scope.machineId ||
        manifest.machineId !== scope.machineId || manifest.syncGroupId !== scope.syncGroupId ||
        manifest.keyEpoch !== scope.keyEpoch || (seq > local && manifest.prevManifestSha256 !== cfg.lastManifestSha256)) {
      throw new SyncConflictError('Pending manifest identity or sequence mismatch');
    }
    if (!Array.isArray(manifest.blobs)) throw new SyncConflictError('Invalid pending manifest shards');
    const verified = await runWithConcurrency(manifest.blobs, store.capabilities.readConcurrency, async (blob) => {
      const obj = await readPublication(store, blob.key);
      return obj && (!blob.bytes || obj.data.length === blob.bytes) && sha256Hex(obj.data) === blob.sha256;
    });
    if (verified.some((ok) => !ok)) {
      const invalid = new Set(manifest.blobs.filter((_, i) => !verified[i]).map((b) => b.key));
      patchSyncConfig(dataDir, (fresh) => {
        assertScope(scope, publicationScope(fresh));
        for (const [key, blob] of Object.entries(fresh.uploadedBlobs)) {
          if (invalid.has(blob.key)) delete fresh.uploadedBlobs[key];
        }
        cfg.uploadedBlobs = fresh.uploadedBlobs;
      });
      if (!j.rebuild && !retiring) {
        writeJsonAtomic(journalPath, { ...j, rebuild: true }, true);
        throw new SyncConflictError('Missing or corrupt publication shard; retry push to rebuild');
      }
      // The previous attempt aborted. Rebuild from local data. An already
      // published damaged head occupies its sequence but is never checkpointed.
      cfg.lastPayloadSha256 = '';
      if (replay) return j.repairBase;
      cfg.localSeq = seq;
      cfg.lastManifestSha256 = digest;
      cfg.lastManifestEtag = remote.etag || '';
      if (seq > checkpoint) return { seq, sha256: digest, etag: cfg.lastManifestEtag };
      return;
    }
    if (replay) {
      if (needsHeadCheck(store, local)) {
        await checkPredecessor(store, j.manifestKey, cfg);
        replay.noRetry = true;
      }
      remote.etag = (await store.put(j.manifestKey, remote.data, replay)).etag;
    }
    if (seq > local) {
      const active = manifest.blobs.map((b) => b.key);
      patchSyncConfig(dataDir, (fresh) => {
        assertScope(scope, publicationScope(fresh));
        fresh.localSeq = seq;
        fresh.lastManifestSha256 = j.manifestSha256;
        fresh.lastManifestEtag = remote.etag || '';
        fresh.lastManifestKey = j.manifestKey;
        fresh.lastPayloadSha256 = j.payloadSha256;
        fresh.prevManifestBlobs = active;
        fresh.lastPushAt = manifest.generatedAt;
        for (const [i, b] of manifest.blobs.entries()) {
          const cacheKey = j.cacheKeys?.[i];
          if (cacheKey) fresh.uploadedBlobs[cacheKey] = { key: b.key, sha256: b.sha256, bytes: b.bytes, uploadedAt: j.at };
        }
        Object.assign(cfg, fresh);
      });
    }
    writeJsonAtomic(journalPath, { state: 'committed', pendingSeq: seq, at: j.at }, true);
  }

  /**
   * Internal push implementation (caller MUST hold `withMutex`).
   * Used by both `push()` and `resetRemoteGroup()` to avoid non-reentrant mutex deadlocks.
   */
  async function pushUnlockedInner({ passphrase = '', dryRun = false, holdLockAlready = false } = {}) {
    const cfg = loadSyncConfig(dataDir);
    const creds = loadSyncCredentials(dataDir, { persistUpgrade: !dryRun && !holdLockAlready });
    if (!cfg.enabled || !cfg.store) {
      throw new SyncStoreError('Multi-device sync is not configured or enabled', { code: 'NOT_CONFIGURED' });
    }
    const masterKey = passphrase
      ? await resolveMasterKeyInput(passphrase, {
          saltB64: cfg.kdfSaltB64,
          kdfParams: cfg.kdfParams,
          syncGroupId: cfg.syncGroupId,
          keyEpoch: cfg.keyEpoch,
          allowRecoveryKey: true,
        })
      : getEffectiveMasterKey(cfg, creds);
    if (!masterKey || !verifyKeyCheckHmac(masterKey, cfg.kdfSaltB64, creds.keyCheckHmacB64)) {
      throw new SyncAuthError('Sync key is locked; unlock with your E2EE passphrase first');
    }
    if (!dryRun) sessionMasterKey = masterKey;

    const scope = publicationScope(cfg);
    const store = createBlobStore(cfg.store, getBoundStoreAuth(cfg, creds));
    try {
      const { meta } = await ensureGroupMeta(store, cfg, masterKey, { initIfMissing: !dryRun });
      if (meta.syncGroupId !== cfg.syncGroupId || Number(meta.keyEpoch) !== Number(cfg.keyEpoch)) {
        throw new SyncConflictError(
          `Remote group/epoch (${meta.syncGroupId}@e${meta.keyEpoch}) differs from local (${cfg.syncGroupId}@e${cfg.keyEpoch}); re-join with updated passphrase`
        );
      }

      const releaseLock = dryRun || holdLockAlready ? () => {} : acquireInterprocessWriterLock(dataDir);
      try {
        // Reload config fresh under writer lock so concurrent updates are never clobbered
        const lockedCfg = loadSyncConfig(dataDir);
        assertScope(scope, publicationScope(lockedCfg));
        Object.assign(cfg, lockedCfg);
        const nowMs = Date.now();
        // Recover from any crashed prior commit in sync_pub_journal.json
        const journalPath = join(dataDir, SYNC_PUB_JOURNAL_FILE);
        const repairBase = dryRun ? null : await recoverPublication(store, cfg, masterKey, journalPath, scope);

        const nextSeq = Number(cfg.localSeq || 0) + 1;
        const pricingState = loadPricingState(dataDir, cacheDb);
        const pricingVersion = String(pricingState?.remote?.fetchedAt || pricingState?.defaults?.version || 'bundled');
        const generation = buildLocalGeneration(cacheDb, identity, {
          seq: nextSeq,
          dryRun,
          monthCache: dryRun || cacheDb.isTransaction ? null : monthCache,
          appVersion,
          pricingVersion,
          pricingState,
          nowMs,
          prevManifestSha256: cfg.lastManifestSha256 || '',
        });

        // Build content-addressed chunked blobs (each <= 512 KiB)
        const blobSpecs = [];
        const addChunkedSection = (kind, items, extraMeta = {}) => {
          const chunks = chunkItemsBySize(items);
          for (let i = 0; i < chunks.length; i++) {
            const payload = { kind, chunkIndex: i, chunkTotal: chunks.length, ...extraMeta, items: chunks[i] };
            const plaintextHash = sha256Hex(JSON.stringify(payload));
            const cacheKey = `${cfg.keyEpoch}:${plaintextHash}`;
            const cached = cfg.uploadedBlobs[cacheKey];
            if (cached && cached.key && cached.sha256 && cached.bytes) {
              blobSpecs.push({
                kind,
                cacheKey,
                key: cached.key,
                sha256: cached.sha256,
                bytes: cached.bytes,
                wire: null,
                month: extraMeta.month || null,
                chunkIndex: i,
                chunkTotal: chunks.length,
              });
              continue;
            }
            // Ciphertext-addressed shard key (never exposes plaintext hash or overwrites an existing shard!)
            const shardUid = randomBytes(16).toString('hex');
            const blobKey = `machines/${identity.machineId}/blobs/${shardUid}.enc`;
            const enc = encryptBlob(payload, masterKey, cfg.kdfSaltB64, {
              syncGroupId: cfg.syncGroupId,
              keyEpoch: cfg.keyEpoch,
              machineId: identity.machineId,
              kind,
              objectKey: blobKey,
            });
            blobSpecs.push({
              kind,
              cacheKey,
              key: blobKey,
              sha256: enc.sha256,
              bytes: enc.bytes,
              wire: enc.wire,
              month: extraMeta.month || null,
              chunkIndex: i,
              chunkTotal: chunks.length,
            });
          }
        };

        addChunkedSection('catalog', generation.accounts);
        addChunkedSection('tombstones', generation.tombstones);
        addChunkedSection('anchors', generation.quotaAnchors);
        addChunkedSection('resets', generation.quotaGlobalResets);
        addChunkedSection('recent_rollups', generation.recentRollups);
        for (const [month, rows] of Object.entries(generation.monthlyRollups).sort(([a], [b]) => a.localeCompare(b))) {
          addChunkedSection('month_rollups', rows, { month });
        }

        // Live-sync-only cross-device user preferences & custom pricing overrides (~512 KiB target chunks,
        // content-hash deduplicated, structurally excluded from offline bundles & SSH bootstrap).
        // The preference helper opens its SQLite lock with create-if-missing.
        // A dry run must not bootstrap that file on older installations.
        const skipPrefs = dryRun && cfg.syncPreferences && !existsSync(join(dataDir, PREFS_SYNC_LOCK_FILE));
        if (cfg.syncPreferences && cfg.syncGroupId && !skipPrefs) {
          const userPrefsItems = buildUserPrefsExportItems(dataDir, identity.machineId, cfg.syncGroupId, { nowMs, dryRun });
          if (userPrefsItems.length > 0) {
            addChunkedSection('user_prefs', userPrefsItems);
          }
        }

        // Live-sync-only shared remote profiles blob (structurally excluded from offline bundles & SSH bootstrap;
        // credentials are additionally excluded when active transport is local `fs`)
        const sharedRemotesPayload = buildSharedRemoteProfilesPayload(cfg, creds);
        if (sharedRemotesPayload) {
          const payloadObj = { kind: 'remote_profiles', chunkIndex: 0, chunkTotal: 1, ...sharedRemotesPayload };
          const cacheSig = `${cfg.keyEpoch}:${sha256Hex(JSON.stringify({ kind: 'remote_profiles', payloadObj }))}`;
          const existingBlob = cfg.uploadedBlobs[cacheSig];
          if (existingBlob && existingBlob.key && existingBlob.sha256) {
            blobSpecs.push({
              kind: 'remote_profiles',
              key: existingBlob.key,
              sha256: existingBlob.sha256,
              bytes: existingBlob.bytes || 0,
              month: null,
              chunkIndex: 0,
              chunkTotal: 1,
              wire: null,
              cacheKey: cacheSig,
            });
          } else {
            const shardUid = randomBytes(16).toString('hex');
            const objKey = `machines/${identity.machineId}/blobs/${shardUid}.enc`;
            const enc = encryptBlob(payloadObj, masterKey, cfg.kdfSaltB64, {
              syncGroupId: cfg.syncGroupId,
              keyEpoch: cfg.keyEpoch,
              machineId: identity.machineId,
              kind: 'remote_profiles',
              objectKey: objKey,
            });
            blobSpecs.push({
              kind: 'remote_profiles',
              key: objKey,
              sha256: enc.sha256,
              bytes: enc.bytes,
              month: null,
              chunkIndex: 0,
              chunkTotal: 1,
              wire: enc.wire,
              cacheKey: cacheSig,
            });
          }
        }

        const manifestPayload = {
          v: SYNC_CRYPTO_VERSION,
          syncGroupId: cfg.syncGroupId,
          keyEpoch: cfg.keyEpoch,
          machineId: identity.machineId,
          datasetId: identity.datasetId,
          seq: nextSeq,
          prevManifestSha256: cfg.lastManifestSha256 || '',
          generatedAt: nowMs,
          fineCutoffMs: generation.machine.fineCutoffMs,
          machine: generation.machine,
          blobs: blobSpecs.map((b) => ({
            kind: b.kind,
            key: b.key,
            sha256: b.sha256,
            bytes: b.bytes,
            month: b.month,
            chunkIndex: b.chunkIndex,
            chunkTotal: b.chunkTotal,
          })),
        };

        // Cutoff changes materialize in the shard hashes when a bucket rolls
        // over. A pricing refresh timestamp alone is not a payload change.
        const { generatedAt, seq, prevManifestSha256, fineCutoffMs, pricingVersion: fetchedAt, ...stableMachine } = generation.machine;
        // A fresh pairing can replace the checkpoint independently of configure().
        const pairedAt = cfg.profiles.find((p) => p.id === cfg.activeProfileId)?.updatedAt;
        const payloadSha256 = sha256Hex(JSON.stringify([scope, pairedAt, stableMachine, manifestPayload.blobs]));
        const newBlobs = blobSpecs.filter((b) => Boolean(b.wire));
        const unchanged = Boolean(cfg.localSeq && cfg.lastManifestSha256 && cfg.lastManifestKey &&
          !newBlobs.length && cfg.lastPayloadSha256 === payloadSha256);
        if (dryRun) {
          return {
            dryRun: true,
            heartbeat: unchanged,
            warnings: skipPrefs ? ['Preferences omitted from preview because the preferences lock is missing'] : [],
            seq: unchanged ? cfg.localSeq : nextSeq,
            blobsTotal: blobSpecs.length,
            blobsToUpload: newBlobs.length,
            accountsCount: generation.accounts.length,
            anchorsCount: generation.quotaAnchors.length,
            recentRollupsCount: generation.recentRollups.length,
            monthsCount: Object.keys(generation.monthlyRollups).length,
          };
        }

        if (unchanged) {
          // Prove the checkpoint is still current before attesting freshness.
          const current = await store.get(cfg.lastManifestKey);
          if (sha256Hex(current.data) !== cfg.lastManifestSha256) throw new SyncForkError('Published head changed');
          const objectKey = `machines/${identity.machineId}/heartbeat.enc`;
          const beat = encryptBlob({
            seq: cfg.localSeq, manifestSha256: cfg.lastManifestSha256, publishedAt: nowMs,
          }, masterKey, cfg.kdfSaltB64, { ...scope, kind: 'heartbeat', objectKey });
          await store.put(objectKey, beat.wire);
          patchSyncConfig(dataDir, (fresh) => {
            assertScope(scope, publicationScope(fresh));
            fresh.lastPushAt = nowMs;
            fresh.lastError = '';
          });
          return {
            ok: true, heartbeat: true, seq: cfg.localSeq, manifestKey: cfg.lastManifestKey,
            manifestSha256: cfg.lastManifestSha256, uploadedBlobs: 0, uploadedBytes: beat.bytes,
            totalBlobs: blobSpecs.length,
          };
        }

        // Step 1: Prepare manifest & commit strategy (atomic putBatch on GitHub vs parallel blobs + manifest-last)
        let manifestKey;
        let manifestEnc;
        if (store.capabilities.useImmutableGens) {
          const seqPad = String(nextSeq).padStart(10, '0');
          const contentSig = sha256Hex(JSON.stringify(manifestPayload)).slice(0, 8);
          manifestKey = `machines/${identity.machineId}/gens/gen-${seqPad}-${contentSig}.enc`;
          manifestEnc = encryptBlob(manifestPayload, masterKey, cfg.kdfSaltB64, {
            syncGroupId: cfg.syncGroupId,
            keyEpoch: cfg.keyEpoch,
            machineId: identity.machineId,
            kind: 'manifest',
            objectKey: manifestKey,
          });
        } else {
          manifestKey = `machines/${identity.machineId}/manifest.enc`;
          manifestEnc = encryptBlob(manifestPayload, masterKey, cfg.kdfSaltB64, {
            syncGroupId: cfg.syncGroupId,
            keyEpoch: cfg.keyEpoch,
            machineId: identity.machineId,
            kind: 'manifest',
            objectKey: manifestKey,
          });
        }

        const putOpts = {};
        if (store.capabilities.useImmutableGens) {
          putOpts.ifNoneMatch = '*';
        } else if (store.capabilities.conditionalUpdate && cfg.lastManifestEtag) {
          putOpts.ifMatch = cfg.lastManifestEtag;
        } else if (store.capabilities.conditionalCreate && nextSeq === 1) {
          putOpts.ifNoneMatch = '*';
        }

        // Helper: reconcile 412/conflict after a retried timeout — if remote already holds our exact bytes,
        // our prior attempt committed on the server (success, NOT a fork!).
        // If verification GET fails due to a transient network/timeout error, rethrow it instead of misreporting a fork.
        async function reconcileManifestConflict(err) {
          let remoteObj;
          try {
            remoteObj = await store.get(manifestKey);
          } catch (readErr) {
            if (readErr?.retryable || readErr?.code === 'SYNC_NETWORK_ERROR') {
              throw readErr;
            }
            throw new SyncForkError(
              `Remote manifest for ${identity.machineId} changed unexpectedly (another cloned/restored writer may share this machineId). Run "agy-lens sync machine reset-id" if this is a restored copy.`,
              { cause: err }
            );
          }
          if (sha256Hex(remoteObj.data) === manifestEnc.sha256) {
            return { etag: remoteObj.etag || '', size: remoteObj.size || manifestEnc.bytes };
          }
          throw new SyncForkError(
            `Remote manifest for ${identity.machineId} changed unexpectedly (another cloned/restored writer may share this machineId). Run "agy-lens sync machine reset-id" if this is a restored copy.`,
            { cause: err }
          );
        }

        const recordIntent = () => writeJsonAtomic(journalPath, {
          ...scope, pendingSeq: nextSeq, manifestKey, manifestSha256: manifestEnc.sha256,
          ...(repairBase ? { repairBase } : {}),
          ...(!store.capabilities.supportsBatchPut ? { manifestWire: manifestEnc.wire.toString('base64') } : {}),
          cacheKeys: blobSpecs.map((b) => b.cacheKey), payloadSha256, state: 'committing', at: nowMs,
        }, true);
        let uploadedCount = 0;
        let uploadedBytes = 0;
        let putRes;

        if (typeof store.putBatch === 'function' && !store.capabilities.useImmutableGens) {
          recordIntent();
          const batchEntries = newBlobs.map((b) => ({
            key: b.key,
            data: b.wire,
            ifNoneMatch: store.capabilities.conditionalCreate ? '*' : undefined,
          }));
          batchEntries.push({
            key: manifestKey,
            data: manifestEnc.wire,
            ...putOpts,
          });

          try {
            const batchRes = await store.putBatch(batchEntries, {
              message: `agy-lens sync: ${identity.machineId} seq ${nextSeq}`,
            });
            putRes = batchRes?.resultsByKey?.get(manifestKey) || { etag: '', size: manifestEnc.bytes };
          } catch (err) {
            if (err instanceof SyncConflictError) {
              putRes = await reconcileManifestConflict(err);
            } else {
              throw err;
            }
          }

          for (const b of newBlobs) {
            cfg.uploadedBlobs[b.cacheKey] = { key: b.key, sha256: b.sha256, bytes: b.bytes, uploadedAt: nowMs };
            uploadedCount++;
            uploadedBytes += b.bytes;
          }
        } else {
          // Standard path (S3 / WebDAV / HTTP / FS): upload all immutable blobs concurrently FIRST,
          // then commit manifest.enc strictly last so peers never observe dangling blob pointers.
          const writeLimit = Math.max(1, Number(store.capabilities.writeConcurrency || 4));
          const uploadedEntries = await runWithConcurrency(newBlobs, writeLimit, async (b) => {
            try {
              await store.put(b.key, b.wire, store.capabilities.conditionalCreate ? { ifNoneMatch: '*' } : {});
            } catch (err) {
              if (err instanceof SyncConflictError && b.key.includes('/blobs/')) {
                // Content-addressed blob already exists (e.g. retried after timeout): verify bytes match!
                const existing = await store.get(b.key);
                if (sha256Hex(existing.data) !== b.sha256) {
                  throw err;
                }
              } else {
                throw err;
              }
            }
            return { cacheKey: b.cacheKey, key: b.key, sha256: b.sha256, bytes: b.bytes, uploadedAt: nowMs };
          });
          for (const entry of uploadedEntries) {
            cfg.uploadedBlobs[entry.cacheKey] = {
              key: entry.key,
              sha256: entry.sha256,
              bytes: entry.bytes,
              uploadedAt: entry.uploadedAt,
            };
            uploadedCount++;
            uploadedBytes += entry.bytes;
          }

          if (needsHeadCheck(store, cfg.localSeq)) {
            await checkPredecessor(store, manifestKey, cfg);
            putOpts.noRetry = true;
          }
          recordIntent();
          try {
            putRes = await store.put(manifestKey, manifestEnc.wire, putOpts);
          } catch (err) {
            if (err instanceof SyncConflictError) {
              putRes = await reconcileManifestConflict(err);
            } else {
              throw err;
            }
          }
        }

        // Step 4: Advance durable local state & mark journal committed
        const activeBlobKeys = new Set(blobSpecs.map((b) => b.key));
        const keepKeys = new Set([...activeBlobKeys, ...(cfg.prevManifestBlobs || [])]);

        patchSyncConfig(dataDir, (fresh) => {
          assertScope(scope, publicationScope(fresh));
          fresh.lastManifestKey = manifestKey;
          fresh.lastPayloadSha256 = payloadSha256;
          fresh.prevManifestBlobs = [...activeBlobKeys];
          fresh.localSeq = nextSeq;
          fresh.lastManifestSha256 = manifestEnc.sha256;
          fresh.lastManifestEtag = putRes?.etag || '';
          fresh.lastPushAt = nowMs;
          fresh.lastError = '';
          fresh.uploadedBlobs = { ...(fresh.uploadedBlobs || {}), ...(cfg.uploadedBlobs || {}) };
        });
        writeJsonAtomic(journalPath, { pendingSeq: nextSeq, state: 'committed', at: nowMs }, true);

        // Step 5: Only consider expired entries in our existing upload cache.
        // Fence against the just-published head, never infer garbage from LIST.
        const warnings = [];
        const base = `machines/${scope.machineId}`;
        const candidates = Object.entries(cfg.uploadedBlobs).filter(([, info]) =>
          info?.key?.startsWith(base + '/blobs/') && !keepKeys.has(info.key) &&
          nowMs - Number(info.uploadedAt) > BLOB_GC_GRACE_MS
        );
        if (candidates.length) {
          try {
            const keys = await fencedListing(store, base, { expectedMeta: scope });
            const head = await store.get(manifestKey);
            const fresh = loadSyncConfig(dataDir);
            assertScope(scope, publicationScope(fresh));
            if (!keys.has(manifestKey) || fresh.lastManifestSha256 !== manifestEnc.sha256 ||
                sha256Hex(head.data) !== manifestEnc.sha256 || [...keepKeys].some((k) => !keys.has(k))) {
              throw new SyncConflictError('Publication changed or missing during cleanup');
            }
            const expired = candidates.filter(([, info]) => keys.has(info.key));
            requireDeleteVersions(keys, expired.map(([, info]) => info.key));
            // Evict before deleting: a crash must never leave a reusable dangling pointer.
            patchSyncConfig(dataDir, (current) => {
              for (const [cacheKey] of expired) delete current.uploadedBlobs[cacheKey];
            });
            for (const [, info] of expired) await store.delete(info.key, { ifMatch: keys.get(info.key) });
          } catch (err) {
            warnings.push(`Skipped blob cleanup: ${redactSecrets(err.message)}`);
          }
        }

        return {
          ok: true,
          seq: nextSeq,
          manifestKey,
          manifestSha256: manifestEnc.sha256,
          warnings,
          uploadedBlobs: uploadedCount,
          uploadedBytes: uploadedBytes + manifestEnc.bytes,
          totalBlobs: blobSpecs.length,
        };
      } finally {
        releaseLock();
      }
    } catch (err) {
      if (!dryRun) {
        try {
          patchSyncConfig(dataDir, (fresh) => {
            fresh.lastError = redactSecrets(err?.message || err);
          });
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  /**
   * Push local generation atomically:
   * 1) Writer lock + read snapshot
   * 2) Chunk <= 512 KiB -> encrypt -> upload immutable blobs/<sha256>.enc (batch or parallel)
   * 3) Journal pending seq -> commit manifest.enc (or immutable gens/gen-<seq>-<hash8>.enc on fs)
   * 4) Mark journal committed + safe grace-period GC of old blobs
   */
  async function push({ passphrase = '', dryRun = false } = {}) {
    if (!dryRun) assertWritable();
    return withSyncOps(() => withMutex(() => pushUnlockedInner({ passphrase, dryRun })));
  }

  /**
   * Pull all peer generations atomically.
   * Verifies 100% of referenced blobs BEFORE applying each peer inside `BEGIN IMMEDIATE`.
   */
  async function pullCore({ passphrase = '', dryRun = false, forcePeerId = null, forceDiscovery = false } = {}) {
    if (!dryRun) assertWritable();
    return withMutex(async () => {
      const cfg = loadSyncConfig(dataDir);
      const creds = loadSyncCredentials(dataDir, { persistUpgrade: !dryRun });
      if (!cfg.enabled || !cfg.store) {
        throw new SyncStoreError('Multi-device sync is not configured or enabled', { code: 'NOT_CONFIGURED' });
      }
      const masterKey = passphrase
        ? await resolveMasterKeyInput(passphrase, {
            saltB64: cfg.kdfSaltB64,
            kdfParams: cfg.kdfParams,
            syncGroupId: cfg.syncGroupId,
            keyEpoch: cfg.keyEpoch,
            allowRecoveryKey: true,
          })
        : getEffectiveMasterKey(cfg, creds);
      if (!masterKey || !verifyKeyCheckHmac(masterKey, cfg.kdfSaltB64, creds.keyCheckHmacB64)) {
        throw new SyncAuthError('Sync key is locked; unlock with your E2EE passphrase first');
      }
      if (!dryRun) sessionMasterKey = masterKey;

      const store = createBlobStore(cfg.store, getBoundStoreAuth(cfg, creds));
      try {
      const { meta } = await ensureGroupMeta(store, cfg, masterKey, { initIfMissing: false });
      if (meta.syncGroupId !== cfg.syncGroupId || Number(meta.keyEpoch) !== Number(cfg.keyEpoch)) {
        throw new SyncConflictError(
          `Remote group/epoch (${meta.syncGroupId}@e${meta.keyEpoch}) changed; please re-enter updated passphrase`
        );
      }

      const nowMs = Date.now();
      const scope = publicationScope(cfg);
      const prior = cfg.discovery;
      const discover = Boolean(forceDiscovery || forcePeerId || store.capabilities.useImmutableGens ||
        !Array.isArray(prior?.peers) || Object.keys(scope).some((k) => prior[k] !== scope[k]) ||
        !(nowMs >= prior.at && nowMs - prior.at < cfg.discoveryIntervalMs));
      const listed = discover ? await store.list('machines') : { items: [], warnings: [], truncated: false };
      if (!discover) {
        for (const pid of prior.peers) {
          if (!/^m_[a-f0-9]+$/.test(pid)) continue;
          listed.items.push({ key: `machines/${pid}/manifest.enc` });
          // Also check known migration sources when another destination is already paired.
          if (cfg.profiles.length > 1) listed.items.push({ key: `machines/${pid}/migration_notice.enc` });
        }
      }
      const skipPrefs = dryRun && cfg.syncPreferences && !existsSync(join(dataDir, PREFS_SYNC_LOCK_FILE));
      if (skipPrefs) listed.warnings.push('Preferences omitted from preview because the preferences lock is missing');
      const listedKeys = new Set(listed.items.map((it) => it.key));
      const peerEntries = new Map(); // peerId -> { manifestKey?, gens: [{ key, seq, hash8 }] }
      const manRe = /^machines\/(m_[a-f0-9]+)\/manifest\.enc$/;

      for (const item of listed.items) {
        const gm = item.key.match(GENERATION_KEY_RE);
        if (gm) {
          const [, pid, seqStr, hash8] = gm;
          if (pid === identity.machineId) continue;
          const entry = peerEntries.get(pid) || { manifestKey: null, gens: [] };
          entry.gens.push({ key: item.key, seq: Number(seqStr), hash8 });
          peerEntries.set(pid, entry);
          continue;
        }
        const mm = item.key.match(manRe);
        if (mm) {
          const [, pid] = mm;
          if (pid === identity.machineId) continue;
          const entry = peerEntries.get(pid) || { manifestKey: null, gens: [] };
          entry.manifestKey = item.key;
          peerEntries.set(pid, entry);
        }
      }

      const results = [];
      let anyMutated = false;
      let backupCreated = false;
      const prefsChangedDomains = new Set();

      const isGroupStillEligible = () => {
        const freshCfg = loadSyncConfig(dataDir);
        return Boolean(
          freshCfg.enabled &&
            freshCfg.syncPreferences &&
            freshCfg.syncGroupId === cfg.syncGroupId &&
            Number(freshCfg.keyEpoch) === Number(cfg.keyEpoch)
        );
      };
      const isPeerStillAllowed = (pid) => {
        if (!pid) return false;
        const pRow = cacheDb.prepare('SELECT ignored, fork_detected FROM sync_peers WHERE machine_id = ?').get(pid);
        return !pRow?.ignored && !pRow?.fork_detected;
      };

      // Recover any interrupted preference disk application before processing peers
      if (!dryRun && cfg.syncPreferences && cfg.syncGroupId) {
        try {
          const replayed = replayPendingPrefsApply(dataDir, cfg.syncGroupId, {
            shouldApply: isGroupStillEligible,
            isPeerAllowed: isPeerStillAllowed,
          });
          for (const d of replayed.changedDomains || []) prefsChangedDomains.add(d);
          if ((replayed.changedKeys || []).length > 0) anyMutated = true;
        } catch {
          // ignore best-effort replay failure; peer pass below will retry
        }
      }

      for (const [peerId, info] of peerEntries.entries()) {
        if (forcePeerId && peerId !== forcePeerId) continue;
        try {
          // Resolve head manifest key (and detect immutable-gen fork on fs!)
          let headKey = info.manifestKey;
          if (info.gens.length > 0) {
            info.gens.sort((a, b) => b.seq - a.seq || a.key.localeCompare(b.key));
            const topSeq = info.gens[0].seq;
            const tied = info.gens.filter((g) => g.seq === topSeq);
            if (tied.length > 1 && forcePeerId !== peerId) {
              // Two immutable generation files with same seq and different hashes = FORK!
              const forkInfo = {
                seq: topSeq,
                files: tied.map((t) => t.key),
                detectedAt: nowMs,
              };
              if (!dryRun) {
                dbMarkPeerFork(cacheDb, peerId, forkInfo, nowMs);
              }
              results.push({ machineId: peerId, skipped: true, forkDetected: true, forkInfo });
              continue;
            }
            headKey = tied[0].key;
          }
          if (!headKey) continue;

          let headObj;
          try {
            headObj = await store.get(headKey);
          } catch (err) {
            if (!discover && err instanceof SyncNotFoundError &&
                !cacheDb.prepare('SELECT 1 FROM sync_peers WHERE machine_id = ?').get(peerId)) {
              peerEntries.delete(peerId);
              continue;
            }
            throw err;
          }
          const manifestSha256 = sha256Hex(headObj.data);
          const manifest = decryptBlob(headObj.data, masterKey, cfg.kdfSaltB64, {
            syncGroupId: cfg.syncGroupId,
            keyEpoch: cfg.keyEpoch,
            machineId: peerId,
            kind: 'manifest',
            objectKey: headKey,
          });

          if (
            manifest.syncGroupId !== cfg.syncGroupId ||
            Number(manifest.keyEpoch) !== Number(cfg.keyEpoch) ||
            manifest.machineId !== peerId ||
            manifest.machine?.machineId !== peerId || manifest.machine.seq !== manifest.seq
          ) {
            throw new SyncStoreError(`Manifest identity/group mismatch for ${peerId}`, { code: 'INVALID_MANIFEST' });
          }

          // A heartbeat is optional (older clients never emit one). Authenticate
          // its group, epoch, peer and key via AAD and bind it to this exact head.
          let heartbeatAt = 0;
          const heartbeatKey = `machines/${peerId}/heartbeat.enc`;
          if (!discover || listedKeys.has(heartbeatKey)) {
            try {
              const obj = await store.get(heartbeatKey);
              const beat = decryptBlob(obj.data, masterKey, cfg.kdfSaltB64, {
                ...scope, machineId: peerId, kind: 'heartbeat', objectKey: heartbeatKey,
              });
              if (beat.seq === manifest.seq && beat.manifestSha256 === manifestSha256 &&
                  Number.isSafeInteger(beat.publishedAt) && beat.publishedAt > manifest.generatedAt &&
                  beat.publishedAt <= nowMs + FUTURE_SKEW_POLICY_MS) heartbeatAt = beat.publishedAt;
            } catch (err) {
              if (!(err instanceof SyncNotFoundError)) listed.warnings.push(`Ignored unverifiable heartbeat for ${peerId}`);
            }
          }
          const touchPeer = () => {
            const { changes } = cacheDb.prepare(
              `UPDATE sync_peers SET last_contact_at = ?, last_heartbeat_at = MAX(last_heartbeat_at, ?), last_error = ''
               WHERE machine_id = ? AND last_seq = ? AND last_manifest_sha256 = ? AND fork_detected = 0`
            ).run(nowMs, heartbeatAt, peerId, manifest.seq, manifestSha256);
            // A successful poll updates only peer metadata, never local attribution or turns.
            monthCache.contactWrites += Number(changes);
          };

          // Quick check: if peer already at this exact seq + hash in this same sync group, skip downloading blobs!
          const rawExistingPeer = cacheDb.prepare('SELECT * FROM sync_peers WHERE machine_id = ?').get(peerId);
          const peerGroupChanged = Boolean(
            rawExistingPeer &&
              cfg.syncGroupId &&
              rawExistingPeer.sync_group_id &&
              rawExistingPeer.sync_group_id !== cfg.syncGroupId
          );
          const existingPeer = peerGroupChanged ? null : rawExistingPeer;
          const manifestBlobs = Array.isArray(manifest.blobs) ? manifest.blobs : [];
          const userPrefsBlobs = manifestBlobs.filter((b) => b.kind === 'user_prefs');
          const prefsBlobSha = userPrefsBlobs.map((b) => String(b.sha256 || '')).join('|');
          const peerIgnored = Boolean(existingPeer?.ignored);
          const wantPrefs =
            Boolean(cfg.syncPreferences) && !skipPrefs &&
            !peerIgnored &&
            userPrefsBlobs.length > 0 &&
            (forcePeerId === peerId || getPeerAppliedPrefsSha(dataDir, cfg.syncGroupId, peerId) !== prefsBlobSha);

          if (
            existingPeer &&
            forcePeerId !== peerId &&
            Number(existingPeer.last_seq) === Number(manifest.seq) &&
            String(existingPeer.last_manifest_sha256) === manifestSha256 &&
            !existingPeer.fork_detected
          ) {
            let prefsRes = null;
            if (wantPrefs) {
              const readLimit = Math.max(1, Number(store.capabilities.readConcurrency || 4));
              const decodedPrefBlobs = await runWithConcurrency(userPrefsBlobs, readLimit, async (b) => {
                const obj = await store.get(b.key);
                const actualHash = sha256Hex(obj.data);
                if (actualHash !== b.sha256) {
                  throw new SyncStoreError(
                    `Blob hash mismatch for ${b.key} (expected ${b.sha256.slice(0, 12)}, got ${actualHash.slice(0, 12)})`,
                    { code: 'BLOB_HASH_MISMATCH' }
                  );
                }
                const dec = decryptBlob(obj.data, masterKey, cfg.kdfSaltB64, {
                  syncGroupId: cfg.syncGroupId,
                  keyEpoch: cfg.keyEpoch,
                  machineId: peerId,
                  kind: b.kind,
                  objectKey: b.key,
                });
                return Array.isArray(dec?.items) ? dec.items : [];
              });
              const prefItems = decodedPrefBlobs.flat();
              prefsRes = mergeAndApplyRemoteUserPrefs(
                dataDir,
                identity.machineId,
                cfg.syncGroupId,
                peerId,
                prefItems,
                {
                  prefsBlobSha,
                  dryRun,
                  nowMs,
                  shouldApply: () => isGroupStillEligible() && isPeerStillAllowed(peerId),
                }
              );
              for (const d of prefsRes.changedDomains || []) prefsChangedDomains.add(d);
              if (!dryRun && prefsRes.applied) anyMutated = true;
            }
            if (!dryRun) touchPeer();
            results.push({
              machineId: peerId,
              upToDate: !prefsRes?.applied,
              seq: Number(manifest.seq),
              ...(prefsRes ? { prefsApplied: Boolean(prefsRes.applied), prefsChangedKeys: prefsRes.changedKeys || [] } : {}),
            });
            continue;
          }

          // Check equal-seq fork BEFORE downloading blobs (allow upgrading an earlier portable checkpoint cleanly)
          if (
            existingPeer &&
            forcePeerId !== peerId &&
            Number(existingPeer.last_seq) === Number(manifest.seq) &&
            existingPeer.last_manifest_sha256 &&
            !String(existingPeer.last_manifest_sha256).startsWith('portable:') &&
            existingPeer.last_manifest_sha256 !== manifestSha256
          ) {
            const forkInfo = {
              seq: Number(manifest.seq),
              expectedSha256: existingPeer.last_manifest_sha256,
              conflictingSha256: manifestSha256,
              detectedAt: nowMs,
            };
            if (!dryRun) dbMarkPeerFork(cacheDb, peerId, forkInfo, nowMs);
            results.push({ machineId: peerId, skipped: true, forkDetected: true, forkInfo });
            continue;
          }

          if (existingPeer && forcePeerId !== peerId && Number(manifest.seq) < Number(existingPeer.last_seq)) {
            results.push({
              machineId: peerId,
              skipped: true,
              rollbackRejected: true,
              reason: `Rejected rollback seq=${manifest.seq} < ${existingPeer.last_seq}`,
            });
            continue;
          }

          // Determine which monthly shards actually changed vs cached hashes
          let cachedMonthHashes = {};
          try {
            cachedMonthHashes = JSON.parse(existingPeer?.rollup_hashes_json || '{}') || {};
          } catch {
            cachedMonthHashes = {};
          }
          const nextMonthHashes = {};
          for (const b of manifestBlobs) {
            if (b.kind === 'month_rollups' && b.month) {
              nextMonthHashes[b.month] = (nextMonthHashes[b.month] || '') + b.sha256;
            }
          }
          const changedMonthsSet = new Set();
          const forceFullMonths = !existingPeer || forcePeerId === peerId;
          for (const [m, h] of Object.entries(nextMonthHashes)) {
            if (forceFullMonths || cachedMonthHashes[m] !== h) changedMonthsSet.add(m);
          }
          for (const oldM of Object.keys(cachedMonthHashes)) {
            if (!nextMonthHashes[oldM]) changedMonthsSet.add(oldM); // retired month -> delete rows!
          }

          // Fetch & verify ALL required blobs BEFORE touching SQLite (Codex P0-1 atomic generation!)
          const sections = {
            catalog: [],
            tombstones: [],
            anchors: [],
            resets: [],
            recent_rollups: [],
            months: {},
            remote_profiles: [],
            user_prefs: [],
          };

          const blobsToFetch = manifestBlobs.filter((b) => {
            if (b.kind === 'month_rollups' && b.month && !changedMonthsSet.has(b.month)) return false;
            if (b.kind === 'user_prefs' && !wantPrefs) return false;
            return true;
          });
          const readLimit = Math.max(1, Number(store.capabilities.readConcurrency || 4));
          const decodedBlobs = await runWithConcurrency(blobsToFetch, readLimit, async (b) => {
            const obj = await store.get(b.key);
            const actualHash = sha256Hex(obj.data);
            if (actualHash !== b.sha256) {
              throw new SyncStoreError(
                `Blob hash mismatch for ${b.key} (expected ${b.sha256.slice(0, 12)}, got ${actualHash.slice(0, 12)})`,
                { code: 'BLOB_HASH_MISMATCH' }
              );
            }
            const dec = decryptBlob(obj.data, masterKey, cfg.kdfSaltB64, {
              syncGroupId: cfg.syncGroupId,
              keyEpoch: cfg.keyEpoch,
              machineId: peerId,
              kind: b.kind,
              objectKey: b.key,
            });
            return { b, dec, arr: Array.isArray(dec?.items) ? dec.items : [] };
          });
          for (const { b, dec, arr } of decodedBlobs) {
            if (b.kind === 'month_rollups' && b.month) {
              sections.months[b.month] = (sections.months[b.month] || []).concat(arr);
            } else if (b.kind === 'remote_profiles' && dec && typeof dec === 'object') {
              sections.remote_profiles.push(dec);
            } else if (sections[b.kind]) {
              sections[b.kind] = sections[b.kind].concat(arr);
            }
          }

          // Create pre-import VACUUM INTO backup once per pull batch before first mutation
          if (!dryRun && !backupCreated) {
            createPreImportBackup(cacheDb, dataDir, 'pull');
            backupCreated = true;
          }

          const generation = {
            v: manifest.v,
            machine: manifest.machine,
            accounts: sections.catalog,
            tombstones: sections.tombstones,
            quotaAnchors: sections.anchors,
            quotaGlobalResets: sections.resets,
            recentRollups: sections.recent_rollups,
            monthlyRollups: sections.months,
          };

          const applied = applyPeerGeneration(cacheDb, identity, generation, {
            manifestSha256,
            dryRun,
            forceReset: forcePeerId === peerId,
            syncGroupId: cfg.syncGroupId,
            nowMs,
            changedMonths: forceFullMonths ? null : [...changedMonthsSet],
            rollupHashes: nextMonthHashes,
          });
          if (applied.applied) {
            anyMutated = true;
            if (heartbeatAt) touchPeer();
          }
          if (!dryRun && !applied.skipped && sections.remote_profiles.length > 0) {
            applyImportedRemoteProfiles(peerId, sections.remote_profiles, nowMs);
          }
          if (!applied.skipped && wantPrefs) {
            const prefsRes = mergeAndApplyRemoteUserPrefs(
              dataDir,
              identity.machineId,
              cfg.syncGroupId,
              peerId,
              sections.user_prefs,
              {
                prefsBlobSha,
                dryRun,
                nowMs,
                shouldApply: () => isGroupStillEligible() && isPeerStillAllowed(peerId),
              }
            );
            for (const d of prefsRes.changedDomains || []) prefsChangedDomains.add(d);
            if (!dryRun && prefsRes.applied) anyMutated = true;
            applied.prefsApplied = Boolean(prefsRes.applied);
            applied.prefsChangedKeys = prefsRes.changedKeys || [];
          }
          results.push(applied);
        } catch (err) {
          const msg = redactSecrets(err?.message || err);
          if (!dryRun) {
            cacheDb
              .prepare(
                `INSERT INTO sync_peers (machine_id, display_name, last_contact_at, last_error)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(machine_id) DO UPDATE SET last_error = excluded.last_error`
              )
              .run(peerId, peerId, nowMs, msg);
          }
          results.push({ machineId: peerId, error: msg });
        }
      }

      // Check for peer-published active-remote migration notices (`machines/<peer>/migration_notice.enc`)
      let discoveredMigrationNotice = null;
      if (!dryRun && cfg.shareRemoteProfiles !== false) {
        const noticeRe = /^machines\/(m_[a-f0-9]+)\/migration_notice\.enc$/;
        const activeBindingNow = cfg.store ? computeDestinationBinding(cfg.store) : '';
        const dismissedSet = new Set(cfg.dismissedMigrationNoticeIds || []);
        let newestNotice = null;
        for (const item of listed.items || []) {
          const nm = item.key.match(noticeRe);
          if (!nm) continue;
          const noticePeerId = nm[1];
          if (noticePeerId === identity.machineId) continue;
          try {
            const nObj = await store.get(item.key);
            const dec = decryptBlob(nObj.data, masterKey, cfg.kdfSaltB64, {
              syncGroupId: cfg.syncGroupId,
              keyEpoch: cfg.keyEpoch,
              machineId: noticePeerId,
              kind: 'migration_notice',
              objectKey: item.key,
            });
            if (
              !dec ||
              dec.syncGroupId !== cfg.syncGroupId ||
              Number(dec.keyEpoch) !== Number(cfg.keyEpoch) ||
              dec.fromBinding !== activeBindingNow ||
              !dec.toBinding ||
              dec.toBinding === activeBindingNow ||
              !dec.noticeId ||
              dismissedSet.has(String(dec.noticeId))
            ) {
              continue;
            }
            const cleanToStore = validateImportedRemoteStore(dec.toStore, {
              allowPrivateForTest: allowPrivateImportForTest,
            });
            if (computeDestinationBinding(cleanToStore) !== dec.toBinding) continue;
            const migTs = Math.min(Number(dec.migratedAt || 0), nowMs + FUTURE_SKEW_POLICY_MS);
            if (!newestNotice || migTs > newestNotice.migratedAt) {
              newestNotice = {
                noticeId: String(dec.noticeId),
                syncGroupId: dec.syncGroupId,
                keyEpoch: Number(dec.keyEpoch),
                fromBinding: dec.fromBinding,
                toBinding: dec.toBinding,
                toName: sanitizeProfileName(dec.toName, cleanToStore),
                toStore: cleanToStore,
                migratedAt: migTs,
                originMachineId: String(dec.originMachineId || noticePeerId),
              };
            }
          } catch {
            // ignore undecryptable/invalid/stale migration notices
          }
        }
        if (newestNotice) {
          patchSyncConfig(dataDir, (fresh) => {
            if (!(fresh.dismissedMigrationNoticeIds || []).includes(newestNotice.noticeId)) {
              fresh.pendingMigrationNotice = newestNotice;
            }
          });
          discoveredMigrationNotice = newestNotice;
        }
      }

      if (!dryRun) {
        // P1-2: Reload latest config before updating lastPullAt so concurrent profile saves are never erased
        patchSyncConfig(dataDir, (fresh) => {
          assertScope(scope, publicationScope(fresh));
          if (discover) {
            fresh.discovery = completeScan(listed) && ![...peerEntries.values()].some((p) => p.gens.length)
              ? { ...scope, at: nowMs, peers: [...peerEntries.keys()] }
              : null;
          } else if (results.some((r) => r.error)) {
            fresh.discovery = null;
          } else if (Array.isArray(fresh.discovery?.peers) && fresh.discovery.at === prior.at) {
            fresh.discovery.peers = fresh.discovery.peers.filter((id) => peerEntries.has(id));
          }
          fresh.lastPullAt = nowMs;
          fresh.lastError = '';
        });
        if ((anyMutated || prefsChangedDomains.size > 0) && typeof onDataChanged === 'function') {
          onDataChanged({
            reason: prefsChangedDomains.size > 0 ? 'prefs_sync' : 'sync',
            domains: [...prefsChangedDomains],
          });
        }
      }

      return {
        ok: true,
        dryRun,
        peersProcessed: results.length,
        discovery: discover,
        truncated: Boolean(listed.truncated),
        warnings: listed.warnings || [],
        results,
        _autoFollowNotice: discoveredMigrationNotice,
      };
      } catch (err) {
        if (!dryRun && !(err instanceof SyncNotFoundError)) {
          try {
            patchSyncConfig(dataDir, (fresh) => {
              fresh.lastError = redactSecrets(err?.message || err);
            });
          } catch {
            // ignore
          }
        }
        throw err;
      }
    });
  }

  function pull(opts = {}) {
    return withSyncOps(() => pullWithMigration(opts));
  }

  async function pullWithMigration(opts) {
    const res = await pullCore(opts);
    const candidate = res?._autoFollowNotice || null;
    if (res && Object.prototype.hasOwnProperty.call(res, '_autoFollowNotice')) {
      delete res._autoFollowNotice;
    }
    if (!opts?.dryRun && candidate && !opts?._skipAutoFollow) {
      const latestCfg = loadSyncConfig(dataDir);
      if (
        latestCfg.autoFollowMigration &&
        latestCfg.shareRemoteProfiles !== false &&
        latestCfg.pendingMigrationNotice?.noticeId === candidate.noticeId
      ) {
        try {
          const fol = await followMigration({
            noticeId: candidate.noticeId,
            passphrase: opts?.passphrase || '',
          });
          res.autoFollowedMigration = {
            noticeId: candidate.noticeId,
            toName: fol.followedTo,
            toBinding: candidate.toBinding,
            push: fol.push,
            pull: fol.pull,
          };
        } catch (err) {
          // Graceful fallback: keep pendingMigrationNotice intact so user can follow manually or supply missing credentials
          res.autoFollowError = redactSecrets(err?.message || err);
        }
      }
    }
    return res;
  }

  function syncNow(opts = {}) {
    return withSyncOps(() => syncRound(opts));
  }

  async function syncRound({ passphrase = '', dryRun = false, scheduled = false } = {}) {
    if (!dryRun) assertWritable();
    const pullRes = await pull({ passphrase, dryRun, forceDiscovery: !scheduled }).catch((err) => {
      // If store has no meta.json yet on cold first sync, push will initialize it
      if (err instanceof SyncNotFoundError) {
        return { ok: true, peersProcessed: 0, results: [], coldInit: true };
      }
      throw err;
    });
    if (pullRes?.autoFollowedMigration?.push) {
      if (!dryRun) {
        consecutiveBgErrors = 0;
        if (!inScheduledSync) rescheduleBackground();
      }
      return { ok: true, dryRun, pull: pullRes, push: pullRes.autoFollowedMigration.push };
    }
    const pushRes = await push({ passphrase, dryRun });
    if (!dryRun) {
      consecutiveBgErrors = 0;
      if (!inScheduledSync) rescheduleBackground();
    }
    return { ok: true, dryRun, pull: pullRes, push: pushRes };
  }

  async function managePeer(machineId, action) {
    assertWritable();
    const pid = String(machineId || '').trim();
    if (!/^m_[a-f0-9]{16}$/.test(pid)) {
      throw new SyncStoreError(`Invalid peer machineId format: "${pid}"`);
    }
    if (action === 'ignore' || action === 'unignore') {
      const info = withPrefsLock(dataDir, () =>
        cacheDb.prepare('UPDATE sync_peers SET ignored = ? WHERE machine_id = ?').run(
          action === 'ignore' ? 1 : 0,
          pid
        )
      );
      if (Number(info?.changes || 0) === 0) {
        throw new SyncNotFoundError(`Peer not found: ${pid}`);
      }
      if (typeof onDataChanged === 'function') onDataChanged();
      return { ok: true, machineId: pid, action };
    }
    if (action === 'reset_from_remote') {
      // Fork recovery: clear peer prefs checkpoint & force-pull remote head cleanly for this peer
      const cfg = loadSyncConfig(dataDir);
      if (cfg.syncGroupId) clearGroupPrefsCheckpoint(dataDir, cfg.syncGroupId, pid);
      return pull({ forcePeerId: pid });
    }
    if (action === 'remove_local' || action === 'remove_remote') {
      if (action === 'remove_remote') {
        const release = acquireInterprocessWriterLock(dataDir);
        try {
          const cfg = loadSyncConfig(dataDir);
          if (!cfg.store || pid === identity.machineId) throw new SyncConflictError('Invalid peer removal target');
          const scope = publicationScope(cfg);
          const store = createBlobStore(cfg.store, getBoundStoreAuth(cfg, loadSyncCredentials(dataDir)));
          const versions = await fencedListing(store, `machines/${pid}`, { expectedMeta: scope });
          assertScope(scope, publicationScope(loadSyncConfig(dataDir)));
          await deleteGuarded(store, versions, [...versions.keys()]);
          patchSyncConfig(dataDir, (fresh) => {
            assertScope(scope, publicationScope(fresh));
            if (Array.isArray(fresh.discovery?.peers)) {
              fresh.discovery.peers = fresh.discovery.peers.filter((id) => id !== pid);
            }
          });
        } finally {
          release();
        }
      }
      cacheDb.exec('BEGIN IMMEDIATE');
      try {
        cacheDb.prepare('DELETE FROM remote_usage_rollups WHERE machine_id = ?').run(pid);
        cacheDb.prepare('DELETE FROM sync_account_aliases WHERE source_machine_id = ?').run(pid);
        cacheDb.prepare('DELETE FROM sync_peers WHERE machine_id = ?').run(pid);
        cacheDb.exec('COMMIT');
        const cfgAfter = loadSyncConfig(dataDir);
        if (cfgAfter.syncGroupId) clearGroupPrefsCheckpoint(dataDir, cfgAfter.syncGroupId, pid);
      } catch (err) {
        try {
          cacheDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
      if (typeof onDataChanged === 'function') onDataChanged();
      return { ok: true, machineId: pid, action };
    }
    throw new SyncStoreError(`Unknown peer action: ${action}`);
  }

  /**
   * Per-machine aggregated usage overview for the Devices Overview Modal (`GET /api/sync/devices`).
   */
  function getDevicesOverview({ fromMs, toMs, sources = ['desktop', 'cli'], accountId = 'all', nowMs = Date.now() } = {}) {
    const cfg = loadSyncConfig(dataDir);
    const localLastPushAt = Number(cfg.lastPushAt || 0);
    const localLastPullAt = Number(cfg.lastPullAt || 0);
    const pricingState = loadPricingState(dataDir, cacheDb);
    const activeSources = [...new Set(sources.filter((s) => s === 'desktop' || s === 'cli'))];
    const peers = listSyncPeers(cacheDb, { nowMs, includeIgnored: true });
    const resolver = loadSyncAliasResolver(cacheDb);

    // Compute local machine KPIs
    const accCtx = loadAccountQueryContext(cacheDb);
    const localTurns = queryRawTurnsInRange(cacheDb, {
      allowedSources: activeSources,
      startExcl: fromMs - 1,
      endIncl: toMs,
      accountId,
      accCtx,
      includeNullCompleted: false,
    });
    const localKpi = { turns: 0, totalTokens: 0, costUsd: 0, geminiUsd: 0, thirdPartyUsd: 0 };
    for (const t of localTurns) {
      const evaluated = calculateTurnCost(t, pricingState);
      localKpi.turns += 1;
      localKpi.totalTokens +=
        Number(t.uncached_in || 0) + Number(t.cache_read || 0) + Number(t.cache_create || 0) + Number(t.total_out || 0);
      const usd = Number(evaluated?.costUsd || 0);
      localKpi.costUsd += usd;
      if ((evaluated?.pool || t.pool) === '3p') localKpi.thirdPartyUsd += usd;
      else localKpi.geminiUsd += usd;
    }

    const activeDesktop = resolveActiveAccountAt(cacheDb, { source: 'desktop', atMs: nowMs }).accountId;
    const activeCli = resolveActiveAccountAt(cacheDb, { source: 'cli', atMs: nowMs }).accountId;

    // Build fallback map from canonical email-hashed ID (`acc_e_<sha256[:12]>`) to local account ID
    // so peer `activeAccounts` exported in canonical form always display local friendly names (e.g. "24").
    const canonicalEmailIdToLocal = new Map();
    for (const accRow of cacheDb.prepare("SELECT id, external_email FROM accounts WHERE external_email != ''").all()) {
      const cid = canonicalEmailAccountId(accRow.external_email);
      if (cid && !canonicalEmailIdToLocal.has(cid)) {
        canonicalEmailIdToLocal.set(cid, accRow.id);
      }
    }
    const resolvePeerActiveId = (machineId, rawId) => {
      const id = String(rawId || '').trim();
      if (!id) return '';
      const mapped = resolver.resolveAccountId(machineId, id);
      if (mapped && canonicalEmailIdToLocal.has(mapped)) {
        return canonicalEmailIdToLocal.get(mapped);
      }
      if (canonicalEmailIdToLocal.has(id)) {
        return canonicalEmailIdToLocal.get(id);
      }
      return mapped || id;
    };

    const devices = [
      {
        machineId: identity.machineId,
        displayName: identity.displayName,
        platform: identity.platform,
        arch: identity.arch,
        isLocal: true,
        ignored: false,
        forkDetected: false,
        stale: false,
        stalenessMs: 0,
        lastGeneratedAt: localLastPushAt,
        lastPushAt: localLastPushAt,
        lastPullAt: localLastPullAt,
        lastContactAt: localLastPullAt || nowMs,
        lastCoverageAt: nowMs,
        activeAccounts: { desktop: activeDesktop, cli: activeCli },
        kpi: {
          turns: localKpi.turns,
          totalTokens: localKpi.totalTokens,
          costUsd: Math.round(localKpi.costUsd * 10000) / 10000,
          geminiUsd: Math.round(localKpi.geminiUsd * 10000) / 10000,
          thirdPartyUsd: Math.round(localKpi.thirdPartyUsd * 10000) / 10000,
        },
      },
    ];

    const srcPh = activeSources.map(() => '?').join(', ');
    for (const p of peers) {
      const rows =
        activeSources.length > 0
          ? cacheDb
              .prepare(
                `SELECT * FROM remote_usage_rollups
                 WHERE machine_id = ? AND last_turn_ms >= ? AND first_turn_ms <= ? AND source IN (${srcPh})`
              )
              .all(p.machineId, fromMs, toMs, ...activeSources)
          : [];
      const kpi = { turns: 0, totalTokens: 0, costUsd: 0, geminiUsd: 0, thirdPartyUsd: 0 };
      for (const r of rows) {
        if (accountId !== 'all' && resolver.resolveAccountId(p.machineId, r.account_id) !== accountId) continue;
        const evaluated = evaluateRemoteRollupRow(r, pricingState);
        kpi.turns += Number(r.turns_count || 0);
        kpi.totalTokens +=
          Number(r.uncached_in || 0) +
          Number(r.cache_read || 0) +
          Number(r.cache_create || 0) +
          Number(r.total_out || 0);
        const usd = Number(evaluated?.costUsd || 0);
        kpi.costUsd += usd;
        if ((evaluated?.pool || r.pool) === '3p') kpi.thirdPartyUsd += usd;
        else kpi.geminiUsd += usd;
      }
      devices.push({
        machineId: p.machineId,
        displayName: p.displayName,
        platform: p.platform,
        arch: p.arch,
        isLocal: false,
        ignored: p.ignored,
        forkDetected: p.forkDetected,
        forkInfo: p.forkInfo,
        stale: p.stale,
        stalenessMs: p.stalenessMs,
        lastGeneratedAt: p.lastGeneratedAt,
        lastHeartbeatAt: p.lastHeartbeatAt,
        lastContactAt: p.lastContactAt,
        lastCoverageAt: p.lastCoverageAt,
        lastError: p.lastError,
        activeAccounts: {
          desktop: resolvePeerActiveId(p.machineId, p.activeAccounts?.desktop),
          cli: resolvePeerActiveId(p.machineId, p.activeAccounts?.cli),
        },
        kpi: {
          turns: kpi.turns,
          totalTokens: kpi.totalTokens,
          costUsd: Math.round(kpi.costUsd * 10000) / 10000,
          geminiUsd: Math.round(kpi.geminiUsd * 10000) / 10000,
          thirdPartyUsd: Math.round(kpi.thirdPartyUsd * 10000) / 10000,
        },
      });
    }

    return {
      devices,
      localMachineId: identity.machineId,
      lastPushAt: localLastPushAt,
      lastPullAt: localLastPullAt,
    };
  }

  let schedulerStopped = false;
  let inScheduledSync = false;

  function rescheduleBackground() {
    if (schedulerTimer) {
      clearTimeout(schedulerTimer);
      schedulerTimer = null;
    }
    if (readOnly || schedulerStopped) return;
    const cfg = loadSyncConfig(dataDir);
    const mins = Number(cfg.autoSyncMinutes || 0);
    if (!cfg.enabled || !cfg.store || mins <= 0) return;

    const now0 = Date.now();
    const initialDelay = computeNextAutoSyncDelayMs({
      autoSyncMinutes: mins,
      lastPushAt: cfg.lastPushAt,
      lastPullAt: cfg.lastPullAt,
      consecutiveErrors: consecutiveBgErrors,
      nowMs: now0,
    });
    if (initialDelay == null) return;
    const dueAtMs = now0 + initialDelay;
    const MAX_WALL_TICK_MS = 60_000;

    const armTick = (prevTickAtMs) => {
      if (schedulerStopped) return;
      const now = Date.now();
      const remaining = dueAtMs - now;
      if (remaining > 0) {
        const chunkMs = Math.min(MAX_WALL_TICK_MS, Math.max(250, remaining));
        const armedAt = now;
        schedulerTimer = setTimeout(() => {
          schedulerTimer = null;
          if (schedulerStopped) return;
          const wokeAt = Date.now();
          const sleepJump = wokeAt - armedAt > chunkMs + 90_000;
          if (sleepJump && wokeAt >= dueAtMs) {
            // Machine just woke from OS sleep and sync is overdue: wait 6s for Wi-Fi/DHCP before syncing
            schedulerTimer = setTimeout(() => {
              schedulerTimer = null;
              void runScheduledSync();
            }, 6_000);
            if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
            return;
          }
          armTick(wokeAt);
        }, chunkMs);
        if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
        return;
      }
      void runScheduledSync();
    };

    const runScheduledSync = async () => {
      if (schedulerStopped) return;
      try {
        const curCfg = loadSyncConfig(dataDir);
        const curCreds = loadSyncCredentials(dataDir);
        if (curCfg.enabled && getEffectiveMasterKey(curCfg, curCreds)) {
          inScheduledSync = true;
          try {
            await syncNow({ scheduled: true });
            consecutiveBgErrors = 0;
          } finally {
            inScheduledSync = false;
          }
        }
      } catch (err) {
        consecutiveBgErrors = Math.min(12, consecutiveBgErrors + 1);
        try {
          const curCfg = loadSyncConfig(dataDir);
          curCfg.lastError = redactSecrets(err?.message || err);
          saveSyncConfig(dataDir, curCfg);
        } catch {
          // ignore
        }
      } finally {
        if (!schedulerStopped) rescheduleBackground();
      }
    };

    armTick(now0);
  }

  return {
    get identity() {
      return identity;
    },
    get readOnly() {
      return readOnly;
    },
    getStatus,
    renameMachine,
    resetMachineId,
    unlock,
    exportRecoveryKey,
    testStoreConfig,
    configure,
    saveProfile,
    deleteProfile,
    activateProfile,
    followMigration,
    dismissMigrationNotice,
    rotateKey,
    resetRemoteGroup: (opts) => withSyncOps(() => resetRemoteGroup(opts)),
    push,
    pull,
    syncNow,
    managePeer: (pid, action) => withSyncOps(() =>
      action === 'remove_remote' ? withMutex(() => managePeer(pid, action)) : managePeer(pid, action)
    ),
    getDevicesOverview,
    buildLocalGeneration: (opts = {}) =>
      buildLocalGeneration(cacheDb, identity, {
        seq: Number(loadSyncConfig(dataDir).localSeq || 0) + 1,
        appVersion,
        pricingState: loadPricingState(dataDir, cacheDb),
        ...opts,
        dryRun: readOnly || opts.dryRun,
      }),
    applyGeneration: (gen, opts = {}) => {
      if (!opts.dryRun) {
        assertWritable();
        // P2-2: Pre-check checkpoint before taking a VACUUM INTO backup so idempotent upToDate
        // repeats (e.g. repeated SSH bootstrap) do not create redundant backups.
        const preview = applyPeerGeneration(cacheDb, identity, gen, { ...opts, dryRun: true });
        if (preview.skipped) {
          if (preview.upToDate) {
            return applyPeerGeneration(cacheDb, identity, gen, opts);
          }
          return preview;
        }
        createPreImportBackup(cacheDb, dataDir, opts.backupReason || 'import');
      }
      const res = applyPeerGeneration(cacheDb, identity, gen, opts);
      if (!opts.dryRun && res.applied && typeof onDataChanged === 'function') {
        onDataChanged();
      }
      return res;
    },
    startScheduler() {
      schedulerStopped = false;
      rescheduleBackground();
    },
    stopScheduler() {
      schedulerStopped = true;
      if (schedulerTimer) {
        clearTimeout(schedulerTimer);
        schedulerTimer = null;
      }
    },
    getUnlockedMasterKey: () => {
      const cfg = loadSyncConfig(dataDir);
      const creds = loadSyncCredentials(dataDir);
      return getEffectiveMasterKey(cfg, creds);
    },
    setSessionMasterKey: (buf) => {
      sessionMasterKey = buf;
    },
  };
}

function dbMarkPeerFork(db, peerId, forkInfo, nowMs) {
  db.prepare(
    `INSERT INTO sync_peers (machine_id, display_name, last_contact_at, fork_detected, fork_info_json, last_error)
     VALUES (?, ?, ?, 1, ?, ?)
     ON CONFLICT(machine_id) DO UPDATE SET
       last_contact_at = excluded.last_contact_at,
       fork_detected = 1,
       fork_info_json = excluded.fork_info_json,
       last_error = excluded.last_error`
  ).run(
    peerId,
    peerId,
    nowMs,
    JSON.stringify(forkInfo),
    `Fork detected at seq=${forkInfo.seq}; review and reset peer from remote head if expected`
  );
}
