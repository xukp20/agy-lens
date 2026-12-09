/**
 * Cold-Start Onboarding, Pairing Profiles (.agylens-profile), Offline Bundles (.agylens),
 * and Hardened SSH Bootstrap (`lib/sync_bootstrap.mjs`).
 *
 * Security invariants:
 * - Unified generation format across live sync, SSH bootstrap, and offline bundles (anti-rollback everywhere!).
 * - Pairing join is strictly 2-step: decrypt & preview normalized destination locally BEFORE any network call;
 *   only after user approval does join verify remote meta.json HMAC and commit config.
 * - SSH bootstrap uses `spawn('ssh', ..., { shell: false })`, strict target regex, `StrictHostKeyChecking=yes`
 *   (or explicit `accept-new` opt-in), fixed remote command, 16 MiB stdout cap, and NEVER transfers credentials.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  computeKeyCheckHmac,
  decryptBlob,
  generatePairingCode,
  openOfflineBundle,
  openPairingProfile,
  redactSecrets,
  sealOfflineBundle,
  sealPairingProfile,
  sha256Hex,
  verifyMetaHeaderMac,
} from './sync_crypto.mjs';
import {
  loadSyncConfig,
  loadSyncCredentials,
  saveSyncConfig,
  saveSyncCredentials,
} from './sync_engine.mjs';
import {
  SyncAuthError,
  SyncReadOnlyError,
  SyncStoreError,
  computeDestinationBinding,
} from './sync_store.mjs';
import { createBlobStore } from './sync_store_factory.mjs';

const SAFE_SSH_TARGET_RE = /^[A-Za-z0-9._@:\[\]-]{1,128}$/;
const SAFE_REMOTE_DATA_DIR_RE = /^[A-Za-z0-9._/~:@ -]{1,256}$/;
const MAX_SSH_STDOUT_BYTES = 16 * 1024 * 1024;
const SSH_TIMEOUT_MS = 45_000;
// Fixed non-interpolated remote export command covering Linux (~/.local/bin) & macOS (/opt/homebrew/bin) PATHs
const FIXED_REMOTE_EXPORT_CMD =
  'PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH" agy-lens sync export --plaintext --stdout';

export async function exportOfflineBundle(syncEngine, { plaintext = false, passphrase = '', includePeers = true } = {}) {
  const gen = syncEngine.buildLocalGeneration({ portable: true, includePeers: Boolean(includePeers) });
  if (plaintext) {
    return {
      format: 'agy-lens-bundle',
      v: 2,
      encrypted: false,
      exportedAt: Date.now(),
      payload: gen,
    };
  }
  if (!passphrase || String(passphrase).length < 8) {
    throw new SyncAuthError('Passphrase (min 8 chars) is required for encrypted .agylens export');
  }
  return sealOfflineBundle(gen, passphrase);
}

export async function importOfflineBundle(
  syncEngine,
  bundleObj,
  { passphrase = '', dryRun = false, forceReset = false } = {}
) {
  if (!dryRun && syncEngine.readOnly) throw new SyncReadOnlyError();
  const generation = await openOfflineBundle(bundleObj, passphrase);
  return syncEngine.applyGeneration(generation, {
    dryRun,
    forceReset,
    allowPortableRefresh: true,
    backupReason: 'offline-import',
  });
}

/**
 * Export a time-limited (.agylens-profile) sealed onboarding file encrypted with a 6-word pairing code.
 */
export async function exportPairingProfile(
  syncEngine,
  dataDir,
  { ttlMinutes = 15, includeMasterKey = true, pairingCode = '' } = {}
) {
  if (syncEngine.readOnly) throw new SyncReadOnlyError();
  const cfg = loadSyncConfig(dataDir);
  const creds = loadSyncCredentials(dataDir);
  if (!cfg.enabled || !cfg.store || !cfg.syncGroupId) {
    throw new SyncStoreError('Configure and enable a sync backend before generating a pairing profile');
  }
  if (cfg.store.type === 'github' && cfg.store.authMode === 'gh_cli') {
    throw new SyncStoreError(
      'GitHub gh_cli mode uses machine-local gh auth and cannot be sealed into a pairing file; switch to PAT mode to pair devices without gh CLI'
    );
  }
  const binding = computeDestinationBinding(cfg.store);
  const storeAuth = creds.destinationBinding === binding ? creds.storeAuth || {} : {};
  const masterKey = syncEngine.getUnlockedMasterKey();
  if (includeMasterKey && !masterKey) {
    throw new SyncAuthError('Unlock sync passphrase first to include key in pairing profile');
  }

  const activeProf = (cfg.profiles || []).find((p) => p.id === cfg.activeProfileId);
  const code = pairingCode || generatePairingCode();
  const payload = {
    v: 2,
    syncGroupId: cfg.syncGroupId,
    keyEpoch: cfg.keyEpoch,
    kdfParams: cfg.kdfParams,
    kdfSaltB64: cfg.kdfSaltB64,
    keyCheckHmacB64: creds.keyCheckHmacB64,
    masterKeyB64: includeMasterKey && masterKey ? masterKey.toString('base64') : '',
    profileName: activeProf?.name || '',
    store: cfg.store,
    storeAuth,
    exportedBy: syncEngine.identity.displayName,
  };
  const profile = await sealPairingProfile(payload, code, { ttlMinutes });
  return {
    pairingCode: code,
    expiresAt: profile.expiresAt,
    profile,
  };
}

/**
 * Step 1 of Pairing Join: decrypt locally WITHOUT making any network request,
 * returning destination & group metadata for explicit user confirmation (Codex P0-8).
 */
export async function previewPairingProfile(sealedProfile, pairingCode) {
  const payload = await openPairingProfile(sealedProfile, pairingCode);
  if (!payload?.store?.type || !payload?.syncGroupId) {
    throw new SyncStoreError('Malformed pairing profile contents');
  }
  const store = createBlobStore(payload.store, payload.storeAuth || {});
  return {
    syncGroupId: payload.syncGroupId,
    keyEpoch: Number(payload.keyEpoch || 1),
    storeType: payload.store.type,
    destination: store.describeDestination(),
    hasMasterKey: Boolean(payload.masterKeyB64),
    hasStoreAuth: Object.keys(payload.storeAuth || {}).length > 0,
    exportedBy: payload.exportedBy || '',
    expiresAt: Number(sealedProfile.expiresAt || 0),
  };
}

/**
 * Step 2 of Pairing Join (after explicit destination approval):
 * Verifies remote meta.json HMAC & connection BEFORE saving config/creds, then pulls initial peer state.
 */
export async function joinWithPairingProfile(
  syncEngine,
  dataDir,
  sealedProfile,
  pairingCode,
  { passphrase = '', rememberMasterKey = false, autoSyncMinutes = null, approvedDestination = '' } = {}
) {
  if (syncEngine.readOnly) throw new SyncReadOnlyError();
  const payload = await openPairingProfile(sealedProfile, pairingCode);
  if (!payload?.store?.type || !payload?.syncGroupId) {
    throw new SyncStoreError('Malformed pairing profile contents');
  }

  const store = createBlobStore(payload.store, payload.storeAuth || {});
  const desc = store.describeDestination();
  if (!approvedDestination || approvedDestination !== desc) {
    throw new SyncStoreError(
      'Explicit destination approval (from preview) is required before joining a pairing profile'
    );
  }

  // Verify remote meta.json & authenticate masterKey BEFORE persisting anything
  const rawMeta = await store.get('meta.json');
  const meta = JSON.parse(rawMeta.data.toString('utf-8'));
  if (meta.syncGroupId !== payload.syncGroupId || Number(meta.keyEpoch) !== Number(payload.keyEpoch)) {
    throw new SyncAuthError('Pairing profile group/epoch does not match remote store meta.json');
  }

  let masterKey = null;
  if (payload.masterKeyB64) {
    masterKey = Buffer.from(payload.masterKeyB64, 'base64');
  } else if (passphrase) {
    const { deriveMasterKey } = await import('./sync_crypto.mjs');
    masterKey = await deriveMasterKey(passphrase, meta.saltB64, meta.kdfParams);
  }
  if (!masterKey || !verifyMetaHeaderMac(masterKey, meta)) {
    throw new SyncAuthError('Failed to verify group key against remote meta.json');
  }

  // Save config & destination-bound credentials under THIS machine's own fresh machineId,
  // also registering the joined remote in `profiles` + `activeProfileId` while preserving existing profiles.
  const cfg = loadSyncConfig(dataDir);
  const prevCreds = loadSyncCredentials(dataDir);
  const nextBinding = computeDestinationBinding(payload.store);
  const existingProfiles = Array.isArray(cfg.profiles) ? [...cfg.profiles] : [];
  const matchedIdx = existingProfiles.findIndex((p) => computeDestinationBinding(p.store || {}) === nextBinding);
  const activeProfileId = matchedIdx >= 0 ? existingProfiles[matchedIdx].id : `prof_${randomBytes(6).toString('hex')}`;
  const presetLabels = {
    r2: 'Cloudflare R2',
    aws: 'AWS S3',
    b2: 'Backblaze B2',
    jianguoyun: '坚果云',
    infinicloud: 'InfiniCLOUD',
    nextcloud: 'Nextcloud',
    github: 'GitHub',
    gdrive: 'Google Drive',
    onedrive: 'OneDrive',
    icloud: 'iCloud',
    dropbox: 'Dropbox',
    hub: 'sync-hub',
    worker: 'CF Worker',
  };
  const fallbackName =
    presetLabels[String(payload.store?.preset || '').trim()] || String(payload.store?.type || 'remote').toUpperCase();
  const resolvedProfileName =
    String(payload.profileName || '').trim().slice(0, 40) ||
    (matchedIdx >= 0 ? existingProfiles[matchedIdx].name : '') ||
    fallbackName;
  const profileEntry = {
    id: activeProfileId,
    name: resolvedProfileName,
    store: payload.store,
    updatedAt: Date.now(),
  };
  if (matchedIdx >= 0) existingProfiles[matchedIdx] = profileEntry;
  else existingProfiles.push(profileEntry);

  const sameGroupAndDest = Boolean(
    cfg.store &&
      computeDestinationBinding(cfg.store) === nextBinding &&
      cfg.syncGroupId === meta.syncGroupId &&
      Number(cfg.keyEpoch || 1) === Number(meta.keyEpoch || 1)
  );

  // Preserve existing sequence/manifest checkpoint when idempotently re-joining the exact same
  // sync group & destination (e.g. testing a pairing file on the same machine!). If localSeq is 0
  // on a mutable store, probe remote manifest.enc for this machineId to self-heal cleanly.
  let nextLocalSeq = sameGroupAndDest ? Number(cfg.localSeq || 0) : 0;
  let nextManifestSha = sameGroupAndDest ? String(cfg.lastManifestSha256 || '') : '';
  let nextManifestEtag = sameGroupAndDest ? String(cfg.lastManifestEtag || '') : '';
  const nextUploadedBlobs = sameGroupAndDest && cfg.uploadedBlobs ? { ...cfg.uploadedBlobs } : {};
  const nextPrevManifestBlobs = sameGroupAndDest && Array.isArray(cfg.prevManifestBlobs) ? [...cfg.prevManifestBlobs] : [];

  if (nextLocalSeq === 0 && !store.capabilities?.useImmutableGens && syncEngine?.identity?.machineId) {
    try {
      const mKey = `machines/${syncEngine.identity.machineId}/manifest.enc`;
      const headObj = await store.get(mKey);
      const headManifest = decryptBlob(headObj.data, masterKey, meta.saltB64, {
        syncGroupId: meta.syncGroupId,
        keyEpoch: Number(meta.keyEpoch),
        machineId: syncEngine.identity.machineId,
        kind: 'manifest',
        objectKey: mKey,
      });
      if (Number(headManifest?.seq) > 0) {
        nextLocalSeq = Number(headManifest.seq);
        nextManifestSha = sha256Hex(headObj.data);
        nextManifestEtag = headObj.etag || '';
      }
    } catch {
      // No prior manifest for this machine on remote (expected for brand-new devices)
    }
  }

  const nextCfg = {
    ...cfg,
    enabled: true,
    syncGroupId: meta.syncGroupId,
    keyEpoch: Number(meta.keyEpoch),
    kdfParams: meta.kdfParams,
    kdfSaltB64: meta.saltB64,
    store: payload.store,
    activeProfileId,
    profiles: existingProfiles,
    autoSyncMinutes:
      autoSyncMinutes != null
        ? Math.max(0, Number(autoSyncMinutes) || 0)
        : sameGroupAndDest
          ? Math.max(0, Number(cfg.autoSyncMinutes ?? 15) || 0)
          : 15,
    rememberMasterKey: Boolean(rememberMasterKey),
    localSeq: nextLocalSeq,
    lastManifestSha256: nextManifestSha,
    lastManifestEtag: nextManifestEtag,
    uploadedBlobs: nextUploadedBlobs,
    prevManifestBlobs: nextPrevManifestBlobs,
    lastError: '',
  };
  const nextProfileAuthById = { ...(prevCreds.profileAuthById || {}) };
  // Preserve previous active profile's top-level auth if it wasn't yet copied into profileAuthById
  if (
    cfg.activeProfileId &&
    cfg.activeProfileId !== activeProfileId &&
    cfg.store &&
    prevCreds.storeAuth &&
    Object.keys(prevCreds.storeAuth).length > 0 &&
    !nextProfileAuthById[cfg.activeProfileId]
  ) {
    const prevBinding = computeDestinationBinding(cfg.store);
    if (prevCreds.destinationBinding === prevBinding) {
      nextProfileAuthById[cfg.activeProfileId] = {
        destinationBinding: prevBinding,
        storeAuth: { ...prevCreds.storeAuth },
      };
    }
  }
  nextProfileAuthById[activeProfileId] = {
    destinationBinding: nextBinding,
    storeAuth: payload.storeAuth || {},
  };
  const nextCreds = {
    schemaVersion: 2,
    destinationBinding: nextBinding,
    keyCheckHmacB64: computeKeyCheckHmac(masterKey, meta.saltB64),
    masterKeyB64: rememberMasterKey ? masterKey.toString('base64') : '',
    storeAuth: payload.storeAuth || {},
    profileAuthById: nextProfileAuthById,
  };

  syncEngine.setSessionMasterKey(masterKey);
  saveSyncCredentials(dataDir, nextCreds);
  saveSyncConfig(dataDir, nextCfg);
  syncEngine.startScheduler();

  const pullRes = await syncEngine.pull();
  return {
    ok: true,
    destination: desc,
    syncGroupId: meta.syncGroupId,
    pull: pullRes,
  };
}

/**
 * Hardened SSH one-shot bootstrap:
 * - Strictly validates SSH target (no leading `-`, safe host/user chars only)
 * - Enforces StrictHostKeyChecking=yes (or explicit `acceptNewHostKey: true` -> accept-new)
 * - Runs fixed remote plaintext generation export (NEVER fetches remote credentials!)
 * - Caps stdout at 16 MiB and stages JSON verification before DB backup & atomic commit.
 */
export async function runSshBootstrap(
  syncEngine,
  target,
  { dryRun = false, acceptNewHostKey = false, remoteDataDir = '' } = {}
) {
  if (!dryRun && syncEngine.readOnly) throw new SyncReadOnlyError();
  const cleanTarget = String(target || '').trim();
  if (!cleanTarget || cleanTarget.startsWith('-') || !SAFE_SSH_TARGET_RE.test(cleanTarget)) {
    throw new SyncStoreError(`Invalid SSH target: "${cleanTarget}"`, { code: 'INVALID_SSH_TARGET' });
  }
  const cleanRemoteDir = String(remoteDataDir || '').trim();
  if (cleanRemoteDir && (!SAFE_REMOTE_DATA_DIR_RE.test(cleanRemoteDir) || cleanRemoteDir.includes('..'))) {
    throw new SyncStoreError(`Invalid remote data directory: "${cleanRemoteDir}"`, { code: 'INVALID_CONFIG' });
  }
  const remoteCmd = cleanRemoteDir
    ? `${FIXED_REMOTE_EXPORT_CMD} --data-dir '${cleanRemoteDir}'`
    : FIXED_REMOTE_EXPORT_CMD;

  const hostKeyOpt = acceptNewHostKey ? 'StrictHostKeyChecking=accept-new' : 'StrictHostKeyChecking=yes';
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    hostKeyOpt,
    '-o',
    'ConnectTimeout=15',
    '--',
    cleanTarget,
    remoteCmd,
  ];

  const stdoutText = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('ssh', args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      rejectPromise(new SyncStoreError(`SSH bootstrap timed out after ${SSH_TIMEOUT_MS / 1000}s`));
    }, SSH_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      outBytes += chunk.length;
      if (outBytes > MAX_SSH_STDOUT_BYTES) {
        settled = true;
        clearTimeout(timer);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        rejectPromise(new SyncStoreError('SSH bootstrap output exceeded 16 MiB safety cap'));
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      if (errChunks.length < 32) errChunks.push(chunk);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new SyncStoreError(`Failed to spawn ssh: ${redactSecrets(err.message)}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const stderr = redactSecrets(Buffer.concat(errChunks).toString('utf-8').trim());
        rejectPromise(
          new SyncStoreError(`SSH bootstrap failed (exit ${code}): ${stderr || 'check host key & remote agy-lens CLI'}`)
        );
        return;
      }
      resolvePromise(Buffer.concat(outChunks, outBytes).toString('utf-8'));
    });
  });

  // Stage & validate JSON before touching SQLite
  let parsed;
  try {
    parsed = JSON.parse(stdoutText);
  } catch {
    throw new SyncStoreError('SSH remote output was not valid AGY Lens generation JSON');
  }
  const generation = parsed?.format === 'agy-lens-bundle' && parsed.payload ? parsed.payload : parsed;
  if (!generation?.machine?.machineId) {
    throw new SyncStoreError('SSH remote output missing machine generation metadata');
  }
  return syncEngine.applyGeneration(generation, {
    dryRun,
    allowPortableRefresh: true,
    backupReason: 'ssh-bootstrap',
  });
}
