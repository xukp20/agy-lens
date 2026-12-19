/**
 * Read-only discovery and restricted subprocess bridge for the optional external
 * `agy-account-switcher` module (`extras/account-switcher/`).
 *
 * Security invariants:
 * - Zero static/dynamic import of `extras/account-switcher/`.
 * - Zero direct reading of vault secrets or OS credentials.
 * - Zero network downloads or code installation inside the main plugin.
 * - Strict command + argument allowlists over `execFile` (no shell).
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..', '..');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABEL_RE = /^[\p{L}\p{N} _.-]{1,48}$/u;
const ALLOWED_SCOPES = new Set(['cli', 'cli+hub', 'desktop', 'hub', 'keychain']);
const MAX_CONSUMED_TX = 100;
const CONSUMED_TX_FILE = 'switcher_consumed_tx.json';

function isWithin(dir, target) {
  const rel = relative(dir, target);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function safeLstat(p) {
  try {
    return lstatSync(p);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
}

function readJsonSafe(p) {
  try {
    const st = safeLstat(p);
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(p, data) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, p);
}

export function resolveSwitcherHome({ homeDir = homedir(), platform = process.platform, env = process.env } = {}) {
  if (env?.AGY_SWITCHER_HOME && isAbsolute(env.AGY_SWITCHER_HOME)) {
    return resolve(env.AGY_SWITCHER_HOME);
  }
  if (platform === 'darwin') {
    return join(homeDir, 'Library', 'Application Support', 'agy-account-switcher');
  }
  if (platform === 'win32') {
    return join(env?.LOCALAPPDATA || join(homeDir, 'AppData', 'Local'), 'agy-account-switcher');
  }
  return join(homeDir, '.local', 'state', 'agy-account-switcher');
}

export function getLocalSwitcherSourceEntry({ pluginRoot = PLUGIN_ROOT } = {}) {
  const localEntry = join(pluginRoot, 'extras', 'account-switcher', 'bin', 'agy-switcher.mjs');
  const st = safeLstat(localEntry);
  if (st && !st.isSymbolicLink() && st.isFile()) return localEntry;
  return '';
}

export function getSwitcherInstallCommand({ pluginRoot = PLUGIN_ROOT } = {}) {
  const localEntry = getLocalSwitcherSourceEntry({ pluginRoot });
  if (localEntry) {
    return `node "${localEntry}" install`;
  }
  return 'node extras/account-switcher/bin/agy-switcher.mjs install';
}

function isCompatibleVersion(ver) {
  const m = String(ver || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  return Number(m[1]) === 1;
}

function execSwitcherAsync(execFileImpl, nodeExe, entryPath, args, env, timeoutMs = 25_000) {
  return new Promise((resolvePromise) => {
    execFileImpl(
      nodeExe,
      [entryPath, ...args, '--json'],
      {
        env,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout = '', stderr = '') => {
        const text = String(stdout || '').trim();
        let parsed = null;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
        }
        if (parsed && typeof parsed === 'object') {
          resolvePromise(parsed);
          return;
        }
        resolvePromise({
          ok: false,
          errorCode: err?.killed ? 'TIMEOUT' : 'BRIDGE_EXEC_FAILED',
          error: (stderr && String(stderr).trim().slice(0, 160)) || err?.message || 'Switcher command failed',
        });
      }
    );
  });
}

function resolveNodeRuntime(preferred, platform, env) {
  const isElectronHelper = /Antigravity(?:\.app| Helper)/i.test(String(preferred || ''));
  if (!isElectronHelper) return { exe: preferred, extraEnv: {} };
  const exeName = platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [
    ...String(env?.PATH || '').split(delimiter).filter(Boolean).map((d) => join(d, exeName)),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin/node', '/usr/local/bin/node'] : []),
  ];
  for (const c of candidates) {
    try {
      const st = lstatSync(c);
      if (st.isFile() || st.isSymbolicLink()) return { exe: c, extraEnv: {} };
    } catch {
      // continue
    }
  }
  return { exe: preferred, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
}

export function createSwitcherBridge({
  dataDir,
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
  pluginRoot = PLUGIN_ROOT,
  nodeExe = process.execPath,
  execFileImpl = execFile,
  acquireAuthOpLockFn = null,
  onReceiptCommitted = null,
} = {}) {
  const switcherHome = resolveSwitcherHome({ homeDir, platform, env });
  const consumedPath = dataDir ? join(dataDir, CONSUMED_TX_FILE) : '';
  let lastNotice = null;
  let reconciling = false;

  function loadConsumedSet() {
    if (!consumedPath) return [];
    const data = readJsonSafe(consumedPath);
    return Array.isArray(data?.txIds) ? data.txIds.filter((id) => typeof id === 'string') : [];
  }

  function markTxConsumed(txId) {
    if (!consumedPath || !UUID_RE.test(txId)) return;
    const list = loadConsumedSet();
    if (list.includes(txId)) return;
    const next = [...list, txId].slice(-MAX_CONSUMED_TX);
    try {
      writeJsonAtomic(consumedPath, { txIds: next, updatedAt: Date.now() });
    } catch {
      // ignore persistence errors
    }
  }

  function discoverInstallation() {
    const state = readJsonSafe(join(switcherHome, 'state.json'));
    const target = state?.target && isAbsolute(state.target) ? resolve(state.target) : join(switcherHome, 'runtime');
    if (dataDir && isWithin(resolve(dataDir), target)) {
      return { installed: false, enabled: false, compatible: false, version: '', entryPath: '' };
    }
    if (isWithin(resolve(pluginRoot), target)) {
      return { installed: false, enabled: false, compatible: false, version: '', entryPath: '' };
    }
    const manifest = readJsonSafe(join(target, 'manifest.json'));
    if (!manifest || manifest.name !== 'agy-account-switcher') {
      return { installed: false, enabled: false, compatible: false, version: '', entryPath: '' };
    }
    const entryPath = join(target, 'bin', 'agy-switcher.mjs');
    const st = safeLstat(entryPath);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return { installed: false, enabled: false, compatible: false, version: '', entryPath: '' };
    }
    const compatible = isCompatibleVersion(manifest.version);
    const enabled = Boolean(state?.enabled === true);
    return {
      installed: true,
      enabled,
      compatible,
      version: String(manifest.version || ''),
      target,
      entryPath,
    };
  }

  /**
   * Cheap synchronous filesystem gate for `auth_watcher.mjs`:
   * suppresses watcher events whenever the external switcher holds a lock, has an open journal,
   * or has unconsumed receipts waiting to be processed.
   */
  function shouldSuppressExternal() {
    try {
      if (safeLstat(join(switcherHome, 'switch.lock'))) return true;
      if (safeLstat(join(switcherHome, 'tx.journal'))) return true;
      const receiptsDir = join(switcherHome, 'receipts');
      if (existsSync(receiptsDir)) {
        const now = Date.now();
        const entries = readdirSync(receiptsDir);
        for (const name of entries) {
          if (!name.endsWith('.json')) continue;
          const r = readJsonSafe(join(receiptsDir, name));
          if (r && Number.isFinite(Number(r.expiresAtMs)) && Number(r.expiresAtMs) > now) {
            return true;
          }
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  async function runCmd(args, timeoutMs = 25_000) {
    const inst = discoverInstallation();
    if (!inst.installed || !inst.enabled) {
      return { ok: false, errorCode: 'NOT_ENABLED', error: 'Account switcher is not installed or enabled.' };
    }
    if (!inst.compatible) {
      return {
        ok: false,
        errorCode: 'INCOMPATIBLE_VERSION',
        error: `Account switcher version ${inst.version || 'unknown'} is not compatible.`,
      };
    }
    const runtime = resolveNodeRuntime(nodeExe, platform, env);
    const childEnv = {
      ...env,
      ...runtime.extraEnv,
      HOME: homeDir,
      AGY_SWITCHER_HOME: switcherHome,
    };
    return execSwitcherAsync(execFileImpl, runtime.exe, inst.entryPath, args, childEnv, timeoutMs);
  }

  async function applyReceipt(receipt, { lockAlreadyHeld = false } = {}) {
    if (!receipt || !UUID_RE.test(receipt.txId)) return null;
    const consumed = loadConsumedSet();
    if (consumed.includes(receipt.txId)) {
      return { deduplicated: true, receipt };
    }
    if (receipt.status === 'failed') {
      lastNotice = {
        txId: receipt.txId,
        status: 'failed',
        errorCode: receipt.errorCode || 'SWITCH_FAILED',
        scope: receipt.scope,
        switchedAtMs: receipt.switchedAtMs,
        staleProcesses: receipt.staleProcesses || [],
      };
      markTxConsumed(receipt.txId);
      return { applied: false, receipt };
    }
    if (receipt.status === 'committed' || receipt.status === 'stale_ls') {
      let syncOutcome = null;
      if (typeof onReceiptCommitted === 'function') {
        syncOutcome = await onReceiptCommitted(receipt, { lockAlreadyHeld });
      }
      lastNotice = {
        txId: receipt.txId,
        status: receipt.status,
        email: receipt.email || '',
        scope: receipt.scope,
        switchedAtMs: receipt.switchedAtMs,
        staleProcesses: receipt.staleProcesses || [],
        accountId: syncOutcome?.accountId || '',
        emailVerified: Boolean(syncOutcome?.emailVerified),
        syncOk: syncOutcome?.syncOk !== false,
      };
      markTxConsumed(receipt.txId);
      return { applied: true, receipt, syncOutcome };
    }
    return null;
  }

  async function reconcilePending({ waitForLockMs = 0 } = {}) {
    if (reconciling) return { ok: true, skipped: 'busy', processed: 0 };
    const inst = discoverInstallation();
    if (!inst.installed || !inst.enabled || !inst.compatible) {
      return { ok: true, skipped: 'not_enabled', processed: 0 };
    }
    reconciling = true;
    try {
      const deadline = Date.now() + Math.max(0, Number(waitForLockMs) || 0);
      while (safeLstat(join(switcherHome, 'switch.lock')) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (safeLstat(join(switcherHome, 'switch.lock'))) {
        return { ok: true, skipped: 'locked', processed: 0 };
      }
      if (safeLstat(join(switcherHome, 'tx.journal'))) {
        await runCmd(['recover'], 20_000);
      }
      let processed = 0;
      for (let i = 0; i < 16; i += 1) {
        const res = await runCmd(['consume-receipt'], 15_000);
        if (!res?.ok || !res.receipt) break;
        await applyReceipt(res.receipt);
        processed += 1;
      }
      return { ok: true, processed };
    } finally {
      reconciling = false;
    }
  }

  async function getStatus({ readOnly = false } = {}) {
    if (readOnly) {
      return {
        readOnly: true,
        installed: false,
        enabled: false,
        compatible: false,
        platform,
        slots: [],
      };
    }
    const inst = discoverInstallation();
    const installCommand = getSwitcherInstallCommand({ pluginRoot });
    const canLocalInstall = Boolean(getLocalSwitcherSourceEntry({ pluginRoot }));
    if (!inst.installed || !inst.enabled || !inst.compatible) {
      return {
        readOnly: false,
        installed: inst.installed,
        enabled: inst.enabled,
        compatible: inst.compatible,
        canLocalInstall,
        version: inst.version,
        platform,
        installCommand,
        slots: [],
        lastNotice,
      };
    }
    const [st, listed] = await Promise.all([runCmd(['status'], 10_000), runCmd(['list'], 10_000)]);
    return {
      readOnly: false,
      installed: true,
      enabled: true,
      compatible: true,
      canLocalInstall,
      version: st?.version || inst.version,
      platform: st?.platform || platform,
      vaultProtection: st?.vaultProtection || st?.protection || '',
      sharedFsWarning: Boolean(st?.sharedFsWarning),
      multiUserWarning: Boolean(st?.multiUserWarning),
      hasLock: Boolean(st?.hasLock),
      hasJournal: Boolean(st?.hasJournal),
      pendingReceiptsCount: Number(st?.pendingReceiptsCount || 0),
      activeSlotSummary: st?.activeSlotSummary || null,
      slots: Array.isArray(listed?.slots) ? listed.slots : [],
      installCommand,
      lastNotice,
      errorCode: st?.ok === false ? st.errorCode : '',
    };
  }

  async function installLocal({ confirmed = false } = {}) {
    if (!confirmed) {
      return { ok: false, errorCode: 'CONFIRM_REQUIRED', error: 'Explicit user confirmation is required.' };
    }
    const localEntry = getLocalSwitcherSourceEntry({ pluginRoot });
    if (!localEntry) {
      return {
        ok: false,
        errorCode: 'LOCAL_SOURCE_MISSING',
        error: 'Local optional switcher source is not present in this installation.',
      };
    }
    const runtime = resolveNodeRuntime(nodeExe, platform, env);
    const childEnv = {
      ...env,
      ...runtime.extraEnv,
      HOME: homeDir,
      AGY_SWITCHER_HOME: switcherHome,
    };
    return execSwitcherAsync(execFileImpl, runtime.exe, localEntry, ['install'], childEnv, 25_000);
  }

  async function uninstallLocal() {
    const inst = discoverInstallation();
    const entry = inst.entryPath || getLocalSwitcherSourceEntry({ pluginRoot });
    if (!entry) return { ok: true, installed: false, enabled: false };
    const runtime = resolveNodeRuntime(nodeExe, platform, env);
    const childEnv = {
      ...env,
      ...runtime.extraEnv,
      HOME: homeDir,
      AGY_SWITCHER_HOME: switcherHome,
    };
    return execSwitcherAsync(execFileImpl, runtime.exe, entry, ['uninstall'], childEnv, 20_000);
  }

  async function capture({ scope = '', label = '', lockAlreadyHeld = false } = {}) {
    const args = ['capture'];
    if (scope) {
      if (!ALLOWED_SCOPES.has(scope)) return { ok: false, errorCode: 'INVALID_SCOPE' };
      args.push('--scope', scope);
    }
    if (label) {
      const clean = String(label).trim();
      if (!LABEL_RE.test(clean)) return { ok: false, errorCode: 'INVALID_LABEL' };
      args.push('--label', clean);
    }
    const release = !lockAlreadyHeld && acquireAuthOpLockFn ? await acquireAuthOpLockFn() : null;
    try {
      const res = await runCmd(args, 20_000);
      return res;
    } finally {
      release?.({ discardPending: false });
    }
  }

  async function switchSlot({ slotId = '', scope = '', noRestart = false, hot = false } = {}) {
    const cleanSlot = String(slotId || '').trim();
    if (!UUID_RE.test(cleanSlot)) return { ok: false, errorCode: 'INVALID_SLOT' };
    const args = ['switch', '--slot', cleanSlot];
    if (scope) {
      if (!ALLOWED_SCOPES.has(scope)) return { ok: false, errorCode: 'INVALID_SCOPE' };
      args.push('--scope', scope);
    }
    if (hot) args.push('--hot');
    else if (noRestart) args.push('--no-restart');

    const release = acquireAuthOpLockFn ? await acquireAuthOpLockFn() : null;
    let discardPending = false;
    try {
      const res = await runCmd(args, 30_000);
      if (res?.mode === 'sync' && res.txId) {
        const claimed = await runCmd(['consume-receipt', '--tx-id', res.txId], 15_000);
        const receiptToApply = claimed?.ok && claimed.receipt ? claimed.receipt : res.receipt;
        if (res.ok && receiptToApply) {
          await applyReceipt(receiptToApply, { lockAlreadyHeld: true });
          discardPending = receiptToApply.status === 'committed' || receiptToApply.status === 'stale_ls';
        }
      }
      if (res && !res.ok && res.receipt) {
        if (!res.errorCode && res.receipt.errorCode) res.errorCode = res.receipt.errorCode;
        if (!Array.isArray(res.processes) && Array.isArray(res.receipt.staleProcesses) && res.receipt.staleProcesses.length) {
          res.processes = res.receipt.staleProcesses;
        }
      }
      return res;
    } finally {
      release?.({ discardPending });
    }
  }

  async function removeSlot({ slotId = '' } = {}) {
    const cleanSlot = String(slotId || '').trim();
    if (!UUID_RE.test(cleanSlot)) return { ok: false, errorCode: 'INVALID_SLOT' };
    return runCmd(['remove', '--slot', cleanSlot], 15_000);
  }

  async function triggerRecover() {
    const res = await runCmd(['recover'], 20_000);
    await reconcilePending({ waitForLockMs: 500 });
    return res;
  }

  return {
    switcherHome,
    discoverInstallation,
    shouldSuppressExternal,
    reconcilePending,
    getStatus,
    installLocal,
    uninstallLocal,
    capture,
    switchSlot,
    removeSlot,
    triggerRecover,
  };
}
