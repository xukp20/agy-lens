/**
 * CLI handlers for `agy-lens sync ...` and `agy-lens sync-hub ...`.
 */
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLensRuntime } from './server_core.mjs';
import { runIncrementalIndex } from './indexer.mjs';
import {
  exportOfflineBundle,
  exportPairingProfile,
  importOfflineBundle,
  joinWithPairingProfile,
  previewPairingProfile,
  runSshBootstrap,
} from './sync_bootstrap.mjs';
import { enforcePrivatePermissions } from './sync_crypto.mjs';
import { startSyncHubServer } from './sync_hub.mjs';
import { createGitHubPrivateRepo } from './sync_store_github.mjs';

function printSyncHelp() {
  process.stdout.write(`AGY Lens Multi-Device Sync CLI

Usage:
  agy-lens sync status [--json] [--data-dir <dir>]
  agy-lens sync defaults [--json]
  agy-lens sync machine rename <name> [--data-dir <dir>]
  agy-lens sync machine reset-id [--data-dir <dir>]
  agy-lens sync peer list | ignore <id> | unignore <id> | reset <id> | remove <id> [--remote]
  agy-lens sync profiles list [--json]
  agy-lens sync profiles save --name <label> --type <fs|github|s3|webdav|http> [backend flags] [--id <id>] [--json]
  agy-lens sync profiles activate <id|name> [--migrate] [--passphrase-env <VAR>] [--remember-key] [--json]
  agy-lens sync profiles delete <id|name> [--json]
  agy-lens sync configure --type <fs|github|s3|webdav|http> [backend flags] [--name <label>] --passphrase-env <VAR>
  agy-lens sync enable [--passphrase-env <VAR>] [--remember-key] [--json]
  agy-lens sync disable [--json]
  agy-lens sync set [--auto-sync-min <n>] [--default-scope local_only|all_devices] [--probe-role auto|primary|passive] [--share-profiles on|off] [--share-creds on|off] [--sync-prefs on|off] [--json]
  agy-lens sync migration follow | dismiss [--passphrase-env <VAR>] [--json]
  agy-lens sync folder-init <dir> --passphrase-env <VAR> [--name <label>] [--prefix <p>] [--remember-key]
  agy-lens sync test [--profile <id|name>] [--data-dir <dir>]
  agy-lens sync push | pull | now [--dry-run] [--json] [--passphrase-env <VAR>]
  agy-lens sync rotate-key --passphrase-env <VAR> [--json]
  agy-lens sync recovery-key [--out <file>] [--json]
  agy-lens sync reset-group --new-passphrase-env <VAR> --confirm [--remember-key] [--keep-old-blobs] [--json]
  agy-lens sync export [--out <file> | --stdout] [--plaintext] [--passphrase-env <VAR>]
  agy-lens sync import <file> [--dry-run] [--force] [--passphrase-env <VAR>]
  agy-lens sync bootstrap --from-ssh <target> [--remote-data-dir <dir>] [--dry-run] [--accept-new-host-key]
  agy-lens sync pairing-export --out <file> [--ttl-min 15]
  agy-lens sync join <file> --code <6-word-code> [--approve] [--remember-key]
  agy-lens sync-hub --dir <path> [--host 127.0.0.1] [--port 4329] --token-env <VAR>

Security note: Prefer --passphrase-env / --token-env / --secret-env over passing secrets directly on the command line.
`);
}

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      flags.help = true;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const boolFlags = new Set([
          'json',
          'dry-run',
          'plaintext',
          'stdout',
          'remote',
          'remember-key',
          'approve',
          'force',
          'accept-new-host-key',
          'path-style',
          'virtual-host',
          'disable',
          'migrate',
          'create-repo',
          'confirm',
          'keep-old-blobs',
        ]);
        if (boolFlags.has(key) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = argv[++i];
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function readSecretFlag(flags, directKey, envKey) {
  if (flags[envKey]) {
    const val = process.env[String(flags[envKey])];
    if (val) return val;
    throw new Error(`Environment variable ${flags[envKey]} is not set or empty`);
  }
  if (flags[directKey] && typeof flags[directKey] === 'string') {
    return flags[directKey];
  }
  return '';
}

function outResult(obj, asJson, humanLines = []) {
  if (asJson) {
    process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  } else {
    for (const line of humanLines) process.stdout.write(line + '\n');
  }
}

export async function runSyncCli(argv, { pluginRoot }) {
  const sub = argv[0] || '';
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    printSyncHelp();
    return;
  }

  const { pos, flags } = parseFlags(argv.slice(1));
  if (flags.help) {
    printSyncHelp();
    return;
  }

  const readOnlyCmd =
    sub === 'status' ||
    sub === 'defaults' ||
    sub === 'test' ||
    sub === 'recovery-key' ||
    (sub === 'profiles' && (pos[0] || 'list') === 'list') ||
    (sub === 'export' && Boolean(flags.stdout)) ||
    Boolean(flags['dry-run']);
  const runtime = createLensRuntime({
    pluginRoot,
    dataDir: flags['data-dir'] || null,
    mode: 'standalone',
    readOnly: readOnlyCmd,
  });

  try {
    const engine = runtime.syncEngine;
    const asJson = Boolean(flags.json);

    function parseStoreAndAuthFromFlags(typeRaw, dirPosArg = '') {
      const type = String(typeRaw || '').toLowerCase();
      const store = { type, preset: flags.preset || type, prefix: flags.prefix || '' };
      const storeAuth = {};
      if (type === 'fs') {
        const rawDir = dirPosArg || flags.dir || flags['root-path'] || '';
        if (!rawDir) throw new Error('Missing sync folder path (--dir or --root-path)');
        store.rootPath = resolve(rawDir);
      } else if (type === 'github') {
        store.owner = flags.owner || '';
        store.repo = flags.repo || '';
        store.branch = flags.branch || 'agy-lens-sync';
        store.authMode = String(flags['auth-mode'] || 'pat').toLowerCase() === 'gh_cli' ? 'gh_cli' : 'pat';
        if (store.authMode === 'pat') {
          const tok = readSecretFlag(flags, 'token', 'token-env');
          if (tok) storeAuth.token = tok;
        }
        if (flags['create-repo']) {
          createGitHubPrivateRepo({ owner: store.owner, repo: store.repo });
        }
      } else if (type === 's3') {
        store.endpoint = flags.endpoint || '';
        store.bucket = flags.bucket || '';
        store.region = flags.region || 'auto';
        store.forcePathStyle = !flags['virtual-host'];
        const ak = readSecretFlag(flags, 'access-key', 'access-key-env');
        const sk = readSecretFlag(flags, 'secret-key', 'secret-key-env');
        if (ak) storeAuth.accessKeyId = ak;
        if (sk) storeAuth.secretAccessKey = sk;
        const sess = readSecretFlag(flags, 'session-token', 'session-token-env');
        if (sess) storeAuth.sessionToken = sess;
      } else if (type === 'webdav') {
        store.url = flags.url || '';
        const tok = readSecretFlag(flags, 'token', 'token-env');
        if (tok) {
          storeAuth.token = tok;
        } else {
          if (flags.username) storeAuth.username = flags.username;
          const pw = readSecretFlag(flags, 'password', 'password-env');
          if (pw) storeAuth.password = pw;
        }
      } else if (type === 'http') {
        store.url = flags.url || '';
        const tok = readSecretFlag(flags, 'token', 'token-env');
        if (tok) storeAuth.token = tok;
      } else {
        throw new Error('Specify --type fs|github|s3|webdav|http');
      }
      return { type, store, storeAuth: Object.keys(storeAuth).length > 0 ? storeAuth : null };
    }

    function resolveProfileByRef(ref) {
      const q = String(ref || '').trim();
      const profiles = engine.getStatus().profiles || [];
      return (
        profiles.find((p) => p.id === q) ||
        profiles.find((p) => p.name.toLowerCase() === q.toLowerCase()) ||
        null
      );
    }

    if (sub === 'defaults') {
      const st = engine.getStatus();
      const ld = st.localDefaults || {};
      outResult(ld, asJson, [
        `GitHub   : owner=${ld.github?.owner || '(not detected)'} repo=${ld.github?.repo || 'agy-lens-sync'} branch=${ld.github?.branch || 'agy-lens-sync'}${ld.github?.source ? ` (from ${ld.github.source})` : ''}`,
        `GDrive   : ${ld.fs?.gdrive || '(not detected)'}`,
        `OneDrive : ${ld.fs?.onedrive || '(not detected)'}`,
        `iCloud   : ${ld.fs?.icloud || '(not detected)'}`,
        `Dropbox  : ${ld.fs?.dropbox || '(not detected)'}`,
      ]);
      return;
    }

    if (sub === 'profiles') {
      const action = pos[0] || 'list';
      if (action === 'list') {
        const profiles = engine.getStatus().profiles || [];
        outResult(
          profiles,
          asJson,
          profiles.length === 0
            ? ['No saved remote profiles yet.']
            : profiles.map(
                (p) =>
                  `${p.isActive ? '*' : ' '} ${p.id}  ${p.name.padEnd(20)}  ${String(p.store?.type || '').toUpperCase().padEnd(7)}  creds=${p.hasCredentials ? 'saved' : 'none'}`
              )
        );
        return;
      }
      if (action === 'save') {
        const { store, storeAuth } = parseStoreAndAuthFromFlags(flags.type);
        const res = await engine.saveProfile({
          id: flags.id || '',
          name: flags.name || '',
          store,
          storeAuth,
        });
        outResult(res, asJson, [`Saved remote profile "${flags.name || store.type}" (${res.profileId})`]);
        return;
      }
      if (action === 'activate') {
        const ref = pos[1] || flags.id || '';
        const prof = resolveProfileByRef(ref);
        if (!prof) throw new Error(`Saved remote profile not found: "${ref}"`);
        const passphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
        const res = await engine.activateProfile(prof.id, {
          passphrase,
          rememberMasterKey: flags['remember-key'] !== undefined ? Boolean(flags['remember-key']) : undefined,
          migrateFromCurrent: Boolean(flags.migrate),
        });
        outResult(res, asJson, [
          res.migrated
            ? `Migrated to "${prof.name}" (${prof.id}): pulled=${res.pulledPeersBeforeMigrate}, pushed seq=${res.pushedSeq}`
            : `Activated remote "${prof.name}" (${prof.id})`,
        ]);
        return;
      }
      if (action === 'delete') {
        const ref = pos[1] || flags.id || '';
        const prof = resolveProfileByRef(ref);
        if (!prof) throw new Error(`Saved remote profile not found: "${ref}"`);
        const res = await engine.deleteProfile(prof.id);
        outResult(res, asJson, [`Deleted remote profile "${prof.name}" (${prof.id})`]);
        return;
      }
      throw new Error('Usage: agy-lens sync profiles list | save | activate <id|name> [--migrate] | delete <id|name>');
    }

    if (sub === 'enable') {
      const st = engine.getStatus();
      const passphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
      const targetProf =
        (st.profiles || []).find((p) => p.id === st.config.activeProfileId) || (st.profiles || [])[0] || null;
      if (targetProf) {
        const res = await engine.activateProfile(targetProf.id, {
          passphrase,
          rememberMasterKey: flags['remember-key'] !== undefined ? Boolean(flags['remember-key']) : undefined,
          migrateFromCurrent: false,
        });
        outResult(res, asJson, [`Enabled sync on "${targetProf.name}" (${targetProf.id})`]);
      } else if (st.config.store) {
        const res = await engine.configure({
          enabled: true,
          store: st.config.store,
          passphrase,
          rememberMasterKey: flags['remember-key'] !== undefined ? Boolean(flags['remember-key']) : undefined,
        });
        outResult(res, asJson, [`Enabled sync (${st.config.store.type})`]);
      } else {
        throw new Error('No remote configured yet. Run "agy-lens sync configure ..." or "agy-lens sync profiles save ..." first.');
      }
      return;
    }

    if (sub === 'disable') {
      const st = await engine.configure({ enabled: false });
      outResult(st, asJson, ['Sync disabled.']);
      return;
    }

    if (sub === 'set') {
      const parseOnOff = (v) => {
        if (v === undefined) return undefined;
        const s = String(v).trim().toLowerCase();
        if (['1', 'true', 'on', 'yes'].includes(s)) return true;
        if (['0', 'false', 'off', 'no'].includes(s)) return false;
        throw new Error(`Invalid boolean flag value "${v}" (use on|off)`);
      };
      const res = await engine.configure({
        autoSyncMinutes: flags['auto-sync-min'] !== undefined ? Number(flags['auto-sync-min']) : undefined,
        defaultAnalyticsDeviceScope: flags['default-scope'] !== undefined ? String(flags['default-scope']) : undefined,
        probeRole: flags['probe-role'] !== undefined ? String(flags['probe-role']) : undefined,
        shareRemoteProfiles: parseOnOff(flags['share-profiles']),
        shareRemoteCredentials: parseOnOff(flags['share-creds']),
        syncPreferences: parseOnOff(flags['sync-prefs']),
      });
      outResult(res, asJson, [
        `Updated sync preferences: autoSync=${res.config.autoSyncMinutes}m scope=${res.config.defaultAnalyticsDeviceScope} probeRole=${res.config.probeRole} shareProfiles=${res.config.shareRemoteProfiles} shareCreds=${res.config.shareRemoteCredentials} syncPrefs=${res.config.syncPreferences}`,
      ]);
      return;
    }

    if (sub === 'migration') {
      const action = pos[0] || '';
      if (action === 'follow') {
        const passphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
        const res = await engine.followMigration({
          passphrase,
          rememberMasterKey: flags['remember-key'] !== undefined ? Boolean(flags['remember-key']) : undefined,
        });
        outResult(res, asJson, [`Followed migration to "${res.followedTo}" cleanly.`]);
        return;
      }
      if (action === 'dismiss') {
        const res = engine.dismissMigrationNotice();
        outResult(res, asJson, ['Dismissed pending migration notice.']);
        return;
      }
      throw new Error('Usage: agy-lens sync migration follow | dismiss [--passphrase-env <VAR>] [--json]');
    }

    if (sub === 'status') {
      const st = engine.getStatus();
      outResult(st, asJson, [
        `Machine : ${st.identity.displayName} (${st.identity.machineId}) [${st.identity.platform}/${st.identity.arch}]`,
        `Sync    : ${st.config.enabled ? `enabled (${st.config.store?.type || 'none'})` : 'disabled'} · group=${st.config.syncGroupId || '-'} · seq=${st.config.localSeq}`,
        `Key     : ${st.unlocked ? 'unlocked' : st.needsUnlock ? 'locked (passphrase required)' : 'not set'} · autoSync=${st.config.autoSyncMinutes}m · syncPrefs=${st.config.syncPreferences ? 'on' : 'off'}`,
        `Peers   : ${st.peers.length} total (${st.syncMeta.activePeerCount} active, ${st.syncMeta.stalePeers.length} stale, ${st.syncMeta.forkedPeers.length} forked)`,
        ...(st.config.lastError ? [`LastErr : ${st.config.lastError}`] : []),
      ]);
      return;
    }

    if (sub === 'machine') {
      const action = pos[0] || '';
      if (action === 'rename') {
        const name = pos.slice(1).join(' ');
        if (!name) throw new Error('Usage: agy-lens sync machine rename <name>');
        const id = engine.renameMachine(name);
        outResult(id, asJson, [`Renamed local machine to "${id.displayName}" (${id.machineId})`]);
        return;
      }
      if (action === 'reset-id') {
        const id = engine.resetMachineId();
        outResult(id, asJson, [`Allocated new machineId: ${id.machineId} (displayName="${id.displayName}")`]);
        return;
      }
      throw new Error('Usage: agy-lens sync machine rename <name> | reset-id');
    }

    if (sub === 'peer') {
      const action = pos[0] || 'list';
      if (action === 'list') {
        const st = engine.getStatus();
        outResult(
          st.peers,
          asJson,
          st.peers.length === 0
            ? ['No synced peers yet.']
            : st.peers.map(
                (p) =>
                  `${p.machineId}  ${p.displayName.padEnd(20)}  ${p.platform.padEnd(7)}  seq=${p.lastSeq}  ${p.forkDetected ? 'FORK' : p.ignored ? 'IGNORED' : p.stale ? 'STALE' : 'OK'}`
              )
        );
        return;
      }
      const peerId = pos[1] || '';
      if (!peerId) throw new Error(`Missing peer machineId for "sync peer ${action}"`);
      const mapped =
        action === 'ignore'
          ? 'ignore'
          : action === 'unignore'
            ? 'unignore'
            : action === 'reset'
              ? 'reset_from_remote'
              : action === 'remove'
                ? flags.remote
                  ? 'remove_remote'
                  : 'remove_local'
                : '';
      if (!mapped) throw new Error(`Unknown peer action "${action}"`);
      const res = await engine.managePeer(peerId, mapped);
      const resetIssues =
        mapped === 'reset_from_remote' && Array.isArray(res?.results)
          ? res.results.filter((r) => r && (r.error || r.forkDetected))
          : [];
      if (resetIssues.length > 0) process.exitCode = 1;
      outResult(res, asJson, [
        resetIssues.length > 0
          ? `Peer ${peerId}: ${mapped} finished with ${resetIssues.length} error/fork issue(s).`
          : `Peer ${peerId}: ${mapped} completed.`,
      ]);
      return;
    }

    if (sub === 'folder-init' || sub === 'configure') {
      if (flags.disable) {
        const st = await engine.configure({ enabled: false });
        outResult(st, asJson, ['Sync disabled.']);
        return;
      }
      const { type, store, storeAuth } = parseStoreAndAuthFromFlags(
        sub === 'folder-init' ? 'fs' : flags.type,
        sub === 'folder-init' ? pos[0] || '' : ''
      );
      const passphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
      const res = await engine.configure({
        enabled: true,
        store,
        storeAuth,
        passphrase,
        profileId: flags['profile-id'] || '',
        profileName: flags.name || '',
        autoSyncMinutes: flags['auto-sync-min'] != null ? Number(flags['auto-sync-min']) : undefined,
        rememberMasterKey: Boolean(flags['remember-key']),
      });
      outResult(res, asJson, [
        `Configured ${type} sync (group=${res.config.syncGroupId}, profile=${res.config.activeProfileId}, latency=${res.connection?.latencyMs || 0}ms, existingObjects=${res.connection?.objectCount || 0})`,
      ]);
      return;
    }

    if (sub === 'test') {
      const st = engine.getStatus();
      if (flags.profile) {
        const prof = resolveProfileByRef(flags.profile);
        if (!prof) throw new Error(`Saved remote profile not found: "${flags.profile}"`);
        const res = await engine.testStoreConfig(prof.store, null, { useSavedAuth: true, profileId: prof.id });
        outResult(res, asJson, [
          `Connection OK (${prof.name} / ${prof.store.type}): ${res.latencyMs}ms · ${res.objectCount} objects · meta=${res.hasMeta}`,
        ]);
        return;
      }
      if (!st.config.store) throw new Error('No sync store configured yet');
      const res = await engine.testStoreConfig(st.config.store, null, {
        useSavedAuth: true,
        profileId: st.config.activeProfileId || '',
      });
      outResult(res, asJson, [
        `Connection OK (${st.config.store.type}): ${res.latencyMs}ms · ${res.objectCount} objects · meta=${res.hasMeta}`,
      ]);
      return;
    }

    if (sub === 'push' || sub === 'pull' || sub === 'now') {
      const cfg = runtime.loadConfig();
      const sources = runtime.enabledSourcesList(cfg, null);
      runIncrementalIndex(runtime.cacheDb, { sources });
      const passphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
      const opts = { passphrase, dryRun: Boolean(flags['dry-run']) };
      const res =
        sub === 'push'
          ? await engine.push(opts)
          : sub === 'pull'
            ? await engine.pull(opts)
            : await engine.syncNow(opts);
      const pullResults =
        sub === 'pull' ? res.results || [] : sub === 'now' ? res.pull?.results || [] : [];
      const forkedCount = pullResults.filter((r) => r?.forkDetected).length;
      const errCount = pullResults.filter((r) => r?.error).length;
      if (forkedCount > 0 || errCount > 0) process.exitCode = 1;
      const issueSuffix =
        forkedCount > 0 || errCount > 0 ? ` (${forkedCount} forked, ${errCount} errors)` : '';
      outResult(res, asJson, [
        sub === 'push'
          ? `Push ${opts.dryRun ? '(dry-run) ' : ''}OK: seq=${res.seq}, uploaded=${res.uploadedBlobs ?? res.blobsToUpload}/${res.totalBlobs ?? res.blobsTotal} blobs`
          : sub === 'pull'
            ? `Pull ${opts.dryRun ? '(dry-run) ' : ''}${issueSuffix ? 'WARN' : 'OK'}: ${res.peersProcessed} peers checked${issueSuffix}`
            : `Sync ${opts.dryRun ? '(dry-run) ' : ''}${issueSuffix ? 'WARN' : 'OK'}: pull=${res.pull?.peersProcessed ?? 0} peers${issueSuffix}, push seq=${res.push?.seq}`,
      ]);
      return;
    }

    if (sub === 'rotate-key') {
      const newPassphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
      const res = await engine.rotateKey(newPassphrase);
      outResult(res, asJson, [
        `Rotated sync group key to keyEpoch=${res.keyEpoch}. Update passphrase on other devices.`,
        `New Emergency Recovery Key (save privately): ${res.recoveryKey}`,
      ]);
      return;
    }

    if (sub === 'recovery-key') {
      const res = engine.exportRecoveryKey();
      if (flags.out) {
        const outPath = resolve(String(flags.out));
        if (existsSync(outPath) && lstatSync(outPath).isSymbolicLink()) {
          throw new Error('Refusing to overwrite symlink for --out path');
        }
        writeFileSync(outPath, res.cardText, { encoding: 'utf-8', mode: 0o600 });
        enforcePrivatePermissions(outPath);
        outResult(
          { ok: true, outPath, syncGroupId: res.syncGroupId, keyEpoch: res.keyEpoch, fileName: res.fileName },
          asJson,
          [`Saved Emergency Recovery Card to ${outPath} (syncGroupId=${res.syncGroupId}, keyEpoch=${res.keyEpoch})`]
        );
      } else {
        outResult(res, asJson, [res.cardText.trimEnd()]);
      }
      return;
    }

    if (sub === 'reset-group') {
      const cfg = runtime.loadConfig();
      const sources = runtime.enabledSourcesList(cfg, null);
      runIncrementalIndex(runtime.cacheDb, { sources });
      const newPassphrase =
        readSecretFlag(flags, 'new-passphrase', 'new-passphrase-env') ||
        readSecretFlag(flags, 'passphrase', 'passphrase-env');
      const confirmed =
        flags.confirm === true && !pos.some((p) => String(p).toLowerCase() === 'false');
      const res = await engine.resetRemoteGroup({
        newPassphrase,
        rememberMasterKey: flags['remember-key'] === undefined ? undefined : flags['remember-key'] !== false && String(flags['remember-key']).toLowerCase() !== 'false',
        cleanRemote: !flags['keep-old-blobs'],
        confirm: confirmed,
      });
      outResult(res, asJson, [
        `Reset remote sync group OK: new syncGroupId=${res.status?.config?.syncGroupId} (cleaned ${res.cleanedObjects} old remote objects, pushed seq=${res.push?.seq}).`,
        `New Emergency Recovery Key (save privately): ${res.recoveryKey}`,
      ]);
      return;
    }

    if (sub === 'export') {
      const cfg = runtime.loadConfig();
      const sources = runtime.enabledSourcesList(cfg, null);
      runIncrementalIndex(runtime.cacheDb, { sources });
      const plaintext = Boolean(flags.plaintext);
      const passphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
      const bundle = await exportOfflineBundle(engine, { plaintext, passphrase });
      const text = JSON.stringify(bundle);
      if (flags.stdout || !flags.out) {
        process.stdout.write(text + '\n');
      } else {
        const outPath = resolve(String(flags.out));
        writeFileSync(outPath, text, { encoding: 'utf-8', mode: 0o600 });
        enforcePrivatePermissions(outPath);
        outResult({ ok: true, outPath, encrypted: !plaintext }, asJson, [`Exported bundle to ${outPath}`]);
      }
      return;
    }

    if (sub === 'import') {
      const file = pos[0] || flags.file || '';
      if (!file) throw new Error('Usage: agy-lens sync import <file> [--dry-run] [--passphrase-env VAR]');
      const bundleObj = JSON.parse(readFileSync(resolve(file), 'utf-8'));
      const passphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
      const res = await importOfflineBundle(engine, bundleObj, {
        passphrase,
        dryRun: Boolean(flags['dry-run']),
        forceReset: Boolean(flags.force),
      });
      outResult(res, asJson, [
        `Import ${flags['dry-run'] ? '(dry-run) ' : ''}from ${res.displayName || res.machineId}: +${res.accountsAdded || 0} accounts, +${res.anchorsAdded || 0} anchors, ${res.rollupsWritten || 0} rollups`,
      ]);
      return;
    }

    if (sub === 'bootstrap') {
      const target = flags['from-ssh'] || pos[0] || '';
      if (!target) throw new Error('Usage: agy-lens sync bootstrap --from-ssh <target> [--remote-data-dir <dir>] [--dry-run]');
      const res = await runSshBootstrap(engine, target, {
        dryRun: Boolean(flags['dry-run']),
        acceptNewHostKey: Boolean(flags['accept-new-host-key']),
        remoteDataDir: flags['remote-data-dir'] || '',
      });
      outResult(res, asJson, [
        `SSH bootstrap ${flags['dry-run'] ? '(dry-run) ' : ''}from ${target} (${res.displayName || res.machineId}): +${res.accountsAdded || 0} accounts, +${res.anchorsAdded || 0} anchors, ${res.rollupsWritten || 0} rollups`,
      ]);
      return;
    }

    if (sub === 'pairing-export') {
      const outPath = resolve(String(flags.out || 'agy-lens.agylens-profile'));
      const passphrase = readSecretFlag(flags, 'passphrase', 'passphrase-env');
      if (passphrase) await engine.unlock(passphrase);
      const res = await exportPairingProfile(engine, runtime.dataDir, {
        ttlMinutes: Number(flags['ttl-min'] || 15),
      });
      writeFileSync(outPath, JSON.stringify(res.profile, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
      enforcePrivatePermissions(outPath);
      outResult({ ok: true, outPath, pairingCode: res.pairingCode, expiresAt: res.expiresAt }, asJson, [
        `Pairing profile saved: ${outPath}`,
        `6-word pairing code : ${res.pairingCode}`,
        `Expires at          : ${new Date(res.expiresAt).toISOString()}`,
        `Note: Time-limited sealed onboarding file — transfer securely and delete after joining.`,
      ]);
      return;
    }

    if (sub === 'join') {
      const file = pos[0] || flags.file || '';
      const code = readSecretFlag(flags, 'code', 'code-env');
      if (!file || !code) {
        throw new Error('Usage: agy-lens sync join <file.agylens-profile> --code <6-word-code> [--approve] [--remember-key]');
      }
      const sealed = JSON.parse(readFileSync(resolve(file), 'utf-8'));
      const preview = await previewPairingProfile(sealed, code);
      if (!flags.approve) {
        outResult({ preview, requiresApproval: true }, asJson, [
          `Pairing profile preview (no network connection made yet):`,
          `  Backend     : ${preview.storeType}`,
          `  Destination : ${preview.destination}`,
          `  Sync Group  : ${preview.syncGroupId} (epoch ${preview.keyEpoch})`,
          `  Exported By : ${preview.exportedBy || '-'}`,
          `Re-run with --approve to verify and join this sync group.`,
        ]);
        return;
      }
      const res = await joinWithPairingProfile(engine, runtime.dataDir, sealed, code, {
        rememberMasterKey: Boolean(flags['remember-key']),
        approvedDestination: preview.destination,
      });
      outResult(res, asJson, [
        `Joined sync group ${res.syncGroupId} (${res.destination})! Pulled ${res.pull?.peersProcessed || 0} peer(s).`,
      ]);
      return;
    }

    throw new Error(`Unknown sync subcommand "${sub}". Run "agy-lens sync --help".`);
  } finally {
    runtime.close();
  }
}

export async function runSyncHubCli(argv) {
  const { flags } = parseFlags(argv);
  if (flags.help) {
    process.stdout.write(`Usage: agy-lens sync-hub --dir <path> [--host 127.0.0.1] [--port 4329] --token-env <VAR>\n`);
    return;
  }
  const dir = flags.dir || flags['data-dir'];
  if (!dir) throw new Error('sync-hub requires --dir <path>');
  const token = readSecretFlag(flags, 'token', 'token-env');
  const host = String(flags.host || '127.0.0.1');
  const port = Number(flags.port || 4329);
  const handle = await startSyncHubServer({ host, port, dataDir: dir, token });
  process.stdout.write(`[agy-lens sync-hub] listening on ${handle.url} (dir=${resolve(dir)})\n`);
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    process.stdout.write(`[agy-lens sync-hub] WARNING: non-loopback bind detected — terminate TLS via reverse proxy!\n`);
  }
  const stop = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
