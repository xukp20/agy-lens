/**
 * Cross-platform opt-in automatic quota alignment via official Antigravity CLI (`agy`).
 *
 * Design principles:
 * - Opt-in only (disabled by default); strictly zero background calls unless enabled.
 * - Never touches OAuth credentials, never probes undocumented local RPC services.
 * - Uses official `agy -p "/usage" --output-format json` (0 model tokens, 0 conversation DBs).
 * - Cross-platform binary resolution & safe `execFile` invocation (`windowsHide: true`,
 *   `cwd: os.tmpdir()`, no shell interpolation).
 * - Multi-layer resilient parser (JSON primary + tabular/TUI text fallback + strict num_turns===0 guard).
 * - Activity-gated (cooldown AND minTurns AND minSpendUsd) + high-precision cycle protection.
 */

import { execFile, spawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  DEFAULT_ACCOUNT_ID,
  addAccountSwitch,
  buildTurnAccountSql,
  findAccountByEmail,
  getSwitchGeneration,
  hasAccountSchema,
  listAccountsState,
  loadAccountsSettings,
  mapPlanTierString,
  normalizeExternalEmail,
  recordSwitchUndoAnchors,
  resolveActiveAccountAt,
  updateAccount,
} from './accounts.mjs';
import { calculateTurnCost, inferPool, writeJsonAtomic } from './pricing.mjs';
import { addQuotaAnchor, getQuotaStatus, normalizePool } from './quota.mjs';
import { evaluateAccountSwitchDetection } from './switch_detector.mjs';
import { hasSyncSchema, queryRemoteQuotaSpend } from './sync_schema.mjs';

const execFileAsync = promisify(execFile);

const AUTH_SYNC_TRIGGERS = new Set(['login_wizard', 'account_switcher']);
const STATE_FILENAME = 'auto_quota_state.json';
const CLI_IDENTITY_FILENAME = 'cli_identity.json';
export const EXTERNAL_SNAPSHOT_FILENAME = 'external_quota.json';
const EXTERNAL_SNAPSHOT_MAX_BYTES = 32 * 1024;
const EXTERNAL_SNAPSHOT_MAX_AGE_MS = 2 * 3600_000;
export const EARLY_NEW_WINDOW_MIN_MS = 10 * 60_000;
const PROBE_CACHE_FILENAME = 'statusline_probe_cache.json';
const PROBE_STATE_FILENAME = 'statusline_probe_state.json';
const PROBE_LOCK_FILENAME = 'statusline_probe.lock';
const PROBE_CACHE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 18_000;
const PROBE_TIER_GRACE_MS = 3_000;
const PROBE_SIGKILL_GRACE_MS = 2_000;
const PROBE_LOCK_STALE_MS = 30_000;
const PROBE_BACKOFF_BASE_MS = 30_000;
const PROBE_BACKOFF_MAX_MS = 30 * 60_000;
const BRIDGE_DEFAULT_MAX_AGE_MS = 10 * 60_000;
const VALID_PROVIDERS = new Set([
  'agy_cli',
  'agy_cli_usage',
  'agy_cli_statusline_bridge',
]);
const VALID_ACCOUNT_MODES = new Set(['timeline', 'fixed']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VERSION_RE = /\b(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/;
const EPOCH_IDLE_CUTOFF_MS = 86_400_000;

export const DEFAULT_AUTO_QUOTA_CONFIG = {
  enabled: false,
  provider: 'agy_cli',
  cliPath: '',
  intervalMinutes: 30,
  minTurns: 5,
  minSpendUsd: 3,
  minSpendUsd3p: 0.5,
  include5h: true,
  loginWatcherEnabled: false,
  externalSnapshotEnabled: false,
  accountMode: 'timeline', // 'timeline' | 'fixed'
  accountId: '',
};

/**
 * Return metadata registry for all quota alignment providers.
 */
export function listAutoQuotaProviders({ platform = process.platform } = {}) {
  return [
    {
      id: 'agy_cli_usage',
      aliases: ['agy_cli'],
      name: 'Official CLI (agy login --status + usage --json)',
      description: 'Uses `agy login --status` (email) and `agy usage --json` (quota & reset times) with 0 model tokens and zero PTY on routine syncs; falls back to an isolated on-demand PTY only when plan_tier is unknown or CLI < 1.5.28.',
      riskNotice: 'Recommended default across all platforms. Uses 0 model tokens without launching TUI on known accounts; background polling is strictly cooldown- and activity-gated.',
      capabilities: {
        quota: true,
        email: true,
        planTier: false,
        backgroundDefault: true,
        onDemandOnly: false,
        passiveReadOnly: false,
        zeroToken: true,
      },
      platformSupport: {
        linux: true,
        darwin: true,
        win32: true,
      },
      available: true,
      defaultForBackground: true,
    },
    {
      id: 'agy_cli_statusline_bridge',
      aliases: [],
      name: 'Passive Read-Only StatusLine Bridge',
      description: 'Passively reads user-written `cli_identity.json` inside AGY Lens data directory without modifying host CLI configuration.',
      riskNotice: 'Strictly read-only. Requires you to manually wire the provided wrapper command into your CLI statusLine setting if desired.',
      capabilities: {
        quota: true,
        email: true,
        planTier: true,
        backgroundDefault: false,
        onDemandOnly: false,
        passiveReadOnly: true,
        zeroToken: true,
      },
      platformSupport: {
        linux: true,
        darwin: true,
        win32: true,
      },
      available: true,
      defaultForBackground: false,
    },
  ];
}

export function sanitizeAutoQuotaConfig(baseCfg, patchCfg) {
  const b =
    baseCfg && typeof baseCfg === 'object'
      ? { ...DEFAULT_AUTO_QUOTA_CONFIG, ...baseCfg }
      : { ...DEFAULT_AUTO_QUOTA_CONFIG };
  const p = patchCfg && typeof patchCfg === 'object' ? patchCfg : {};

  const clampNum = (raw, fallback, min, max, integer = false) => {
    const n = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : fallback;
    if (!Number.isFinite(n)) return fallback;
    const clamped = Math.max(min, Math.min(max, n));
    return integer ? Math.round(clamped) : Math.round(clamped * 100) / 100;
  };

  return {
    enabled: typeof p.enabled === 'boolean' ? p.enabled : Boolean(b.enabled),
    provider:
      typeof p.provider === 'string' && VALID_PROVIDERS.has(p.provider)
        ? p.provider
        : VALID_PROVIDERS.has(b.provider)
          ? b.provider
          : 'agy_cli',
    cliPath:
      typeof p.cliPath === 'string'
        ? p.cliPath.trim().slice(0, 320)
        : typeof b.cliPath === 'string'
          ? b.cliPath.trim().slice(0, 320)
          : '',
    intervalMinutes: clampNum(p.intervalMinutes, b.intervalMinutes, 5, 1440, true),
    minTurns: clampNum(p.minTurns, b.minTurns, 0, 10000, true),
    minSpendUsd: clampNum(p.minSpendUsd, b.minSpendUsd, 0, 10000, false),
    minSpendUsd3p: clampNum(p.minSpendUsd3p, b.minSpendUsd3p, 0, 10000, false),
    include5h: typeof p.include5h === 'boolean' ? p.include5h : Boolean(b.include5h),
    loginWatcherEnabled:
      typeof p.loginWatcherEnabled === 'boolean' ? p.loginWatcherEnabled : Boolean(b.loginWatcherEnabled),
    externalSnapshotEnabled:
      typeof p.externalSnapshotEnabled === 'boolean'
        ? p.externalSnapshotEnabled
        : Boolean(b.externalSnapshotEnabled),
    accountMode:
      typeof p.accountMode === 'string' && VALID_ACCOUNT_MODES.has(p.accountMode)
        ? p.accountMode
        : VALID_ACCOUNT_MODES.has(b.accountMode)
          ? b.accountMode
          : 'timeline',
    accountId:
      typeof p.accountId === 'string'
        ? p.accountId.trim().slice(0, 48)
        : typeof b.accountId === 'string'
          ? b.accountId.trim().slice(0, 48)
          : '',
  };
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function expandHome(rawPath, homeDir = os.homedir(), platform = process.platform) {
  if (!rawPath) return '';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return pathMod.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Cross-platform resolution for the official Antigravity CLI executable (`agy`).
 */
export function resolveAgyCliPath({
  cliPath = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  fileExistsFn = isExecutableFile,
} = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const custom = expandHome(String(cliPath || '').trim(), homeDir, platform);
  if (custom) {
    return fileExistsFn(custom, platform) ? custom : '';
  }

  const names = isWin ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  const pathEnv = env?.PATH || env?.Path || '';
  const sep = isWin ? ';' : ':';
  const seen = new Set();

  for (const dir of pathEnv.split(sep)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '');
    if (!cleanDir) continue;
    for (const name of names) {
      const candidate = pathMod.join(cleanDir, name);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (fileExistsFn(candidate, platform)) return candidate;
    }
  }

  // Standard fallback install directories (important when GUI Desktop sidecars inherit a minimal PATH).
  const fallbacks = isWin
    ? [
        env?.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '',
        pathMod.join(homeDir, '.local', 'bin', 'agy.exe'),
        env?.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, 'Antigravity', 'agy.exe') : '',
        env?.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, 'Programs', 'Antigravity', 'agy.exe') : '',
        env?.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, 'Programs', 'antigravity', 'agy.exe') : '',
        pathMod.join(homeDir, '.antigravity', 'bin', 'agy.exe'),
      ]
    : [
        pathMod.join(homeDir, '.local', 'bin', 'agy'),
        '/opt/homebrew/bin/agy',
        '/usr/local/bin/agy',
        pathMod.join(homeDir, '.antigravity', 'bin', 'agy'),
      ];

  for (const candidate of fallbacks) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (fileExistsFn(candidate, platform)) return candidate;
  }

  return '';
}

export function getInstallGuidance(platform = process.platform) {
  if (platform === 'win32') {
    return {
      platform,
      shellLabel: 'PowerShell',
      command: 'irm https://antigravity.google/cli/install.ps1 | iex',
      altCommand: 'curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd',
      loginCommand: 'agy',
      docsUrl: 'https://antigravity.google/docs/getting-started?tab=cli',
      oneClickSupported: true,
    };
  }
  return {
    platform,
    shellLabel: 'Terminal',
    command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    altCommand: '',
    loginCommand: 'agy',
    docsUrl: 'https://antigravity.google/docs/getting-started?tab=cli',
    oneClickSupported: platform === 'linux' || platform === 'darwin',
  };
}

const OFFICIAL_CLI_INSTALL_URLS = Object.freeze({
  win32: 'https://antigravity.google/cli/install.ps1',
  linux: 'https://antigravity.google/cli/install.sh',
  darwin: 'https://antigravity.google/cli/install.sh',
});
const MAX_INSTALL_SCRIPT_BYTES = 256 * 1024;
const MAX_INSTALL_REDIRECTS = 3;
let cliInstallInFlight = null;

function isAllowedInstallerUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && /(^|\.)antigravity\.google$/i.test(u.hostname);
  } catch {
    return false;
  }
}

async function fetchInstallerScriptWithGuard(startUrl, fetchFn, maxBytes = MAX_INSTALL_SCRIPT_BYTES) {
  let curUrl = startUrl;
  for (let hop = 0; hop <= MAX_INSTALL_REDIRECTS; hop++) {
    if (!isAllowedInstallerUrl(curUrl)) {
      throw new Error(`Disallowed installer URL host: ${curUrl}`);
    }
    const resp = await fetchFn(curUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = typeof resp.headers?.get === 'function' ? resp.headers.get('location') : '';
      if (!loc) throw new Error(`HTTP ${resp.status} redirect without Location header`);
      const nextUrl = new URL(loc, curUrl).toString();
      if (!isAllowedInstallerUrl(nextUrl)) {
        throw new Error(`Unexpected redirect host for installer: ${new URL(nextUrl).hostname}`);
      }
      curUrl = nextUrl;
      continue;
    }
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} downloading official installer`);
    }
    const finalUrl = resp.url || curUrl;
    if (!isAllowedInstallerUrl(finalUrl)) {
      throw new Error(`Unexpected redirect host for installer: ${new URL(finalUrl).hostname}`);
    }
    const contentLen = Number(typeof resp.headers?.get === 'function' ? resp.headers.get('content-length') : 0);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      throw new Error(`Official installer script exceeded safety size cap (${contentLen} bytes)`);
    }
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          total += buf.length;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            throw new Error(`Official installer script exceeded safety size cap (${total} bytes)`);
          }
          chunks.push(buf);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Official installer script exceeded safety size cap');
    }
    return text;
  }
  throw new Error('Too many redirects downloading official installer');
}

function tailInstallerOutput(stdout = '', stderr = '', maxChars = 600) {
  const combined = `${String(stdout || '').trim()}\n${String(stderr || '').trim()}`.trim();
  if (!combined) return '';
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

/**
 * Explicit user-initiated one-click installer for the official Antigravity CLI (`agy`).
 *
 * Security invariants:
 * - Strictly runs only hardcoded official `https://antigravity.google/cli/install.{ps1,sh}` scripts
 *   (never accepts caller-supplied URLs or commands).
 * - Never blindly follows redirects (`--max-redirs 0` on curl; per-hop `antigravity.google` HTTPS validation on fetch).
 * - Enforces 256 KiB download cap while receiving bytes (`--max-filesize` on curl; streaming reader abort on fetch).
 * - Downloads into a private temporary directory, verifies non-empty script size & marker before execution,
 *   uses `execFile` (`shell: false`, `windowsHide: true`), cleans up temp dir, and re-probes `agy --version`.
 */
export async function installAgyCli({
  cliPath = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  fileExistsFn = isExecutableFile,
  execFileFn = execFileAsync,
  fetchFn = globalThis.fetch,
  timeoutMs = 180_000,
} = {}) {
  const scriptUrl = OFFICIAL_CLI_INSTALL_URLS[platform];
  if (!scriptUrl) {
    return {
      ok: false,
      installed: false,
      code: 'unsupported_platform',
      error: `One-click agy CLI installation is not supported on platform: ${platform}`,
      cli: null,
      outputTail: '',
    };
  }

  if (cliInstallInFlight) return cliInstallInFlight;

  const runPromise = (async () => {
    // Short-circuit if already installed and healthy
    const existing = await probeAgyCli({ cliPath, env, platform, homeDir, fileExistsFn, execFileFn });
    if (existing.installed && existing.ok) {
      return {
        ok: true,
        installed: true,
        alreadyInstalled: true,
        code: 'already_installed',
        cli: existing,
        outputTail: '',
        error: '',
      };
    }

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'agy-cli-install-'));
    try {
      if (platform !== 'win32') {
        try {
          chmodSync(tempDir, 0o700);
        } catch {
          // ignore
        }
      }
      const isWin = platform === 'win32';
      const scriptFile = path.join(tempDir, isWin ? 'install.ps1' : 'install.sh');

      // 1. Download official installer script:
      //    - Primary curl path disables redirect following (`--max-redirs 0`, no `-L`) and caps size (`--max-filesize`)
      //      so curl cannot follow redirects to untrusted hosts or exceed the byte cap.
      //    - Fallback fetch path uses manual per-hop redirect host validation & streaming byte-cap abort.
      let scriptText = '';
      let downloadErr = '';
      const curlBin = isWin ? 'curl.exe' : 'curl';
      try {
        await execFileFn(
          curlBin,
          [
            '-fsS',
            '--proto',
            '=https',
            '--tlsv1.2',
            '--max-redirs',
            '0',
            '--max-filesize',
            String(MAX_INSTALL_SCRIPT_BYTES),
            '--max-time',
            '30',
            '-o',
            scriptFile,
            scriptUrl,
          ],
          {
            cwd: tempDir,
            env,
            timeout: 35_000,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
            encoding: 'utf8',
          }
        );
        if (existsSync(scriptFile)) {
          const st = statSync(scriptFile);
          if (st.size > MAX_INSTALL_SCRIPT_BYTES) {
            throw new Error(`Official installer script exceeded safety size cap (${st.size} bytes)`);
          }
          scriptText = readFileSync(scriptFile, 'utf8');
        }
      } catch (err) {
        downloadErr = String(err?.stderr || err?.message || err || '').trim();
      }

      if (!scriptText && typeof fetchFn === 'function') {
        try {
          scriptText = await fetchInstallerScriptWithGuard(scriptUrl, fetchFn, MAX_INSTALL_SCRIPT_BYTES);
          writeFileSync(scriptFile, scriptText, { encoding: 'utf8', mode: 0o600 });
        } catch (err) {
          const msg = String(err?.message || err || '').trim();
          downloadErr = downloadErr ? `${downloadErr}; fetch fallback: ${msg}` : msg;
        }
      }

      if (!scriptText) {
        return {
          ok: false,
          installed: false,
          code: 'download_failed',
          error: downloadErr || `Failed to download official installer from ${scriptUrl}`,
          cli: existing,
          outputTail: '',
        };
      }

      // 2. Sanity-verify downloaded script looks like the official Antigravity CLI bootstrapper
      const validMarker = /antigravity/i.test(scriptText) && (isWin || scriptText.startsWith('#!/'));
      if (!validMarker) {
        return {
          ok: false,
          installed: false,
          code: 'invalid_installer',
          error: 'Downloaded installer script failed basic sanity verification',
          cli: existing,
          outputTail: '',
        };
      }

      // 3. Execute official installer non-interactively (no shell interpolation)
      const runnerCmd = isWin ? 'powershell.exe' : 'bash';
      const runnerArgs = isWin
        ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile]
        : [scriptFile];

      let stdout = '';
      let stderr = '';
      try {
        const res = await execFileFn(runnerCmd, runnerArgs, {
          cwd: tempDir,
          env,
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        });
        stdout = String(res?.stdout || '');
        stderr = String(res?.stderr || '');
      } catch (err) {
        const outTail = tailInstallerOutput(err?.stdout, err?.stderr || err?.message);
        const timedOut = Boolean(err?.killed || err?.code === 'ETIMEDOUT');
        return {
          ok: false,
          installed: false,
          code: timedOut ? 'install_timeout' : 'install_failed',
          error: timedOut
            ? 'Official agy CLI installer timed out'
            : String(err?.stderr || err?.message || 'Official agy CLI installer failed').trim().slice(0, 320),
          cli: existing,
          outputTail: outTail,
        };
      }

      // 4. Re-probe installed agy CLI (resolveAgyCliPath checks %LOCALAPPDATA%\agy\bin and ~/.local/bin)
      const verified = await probeAgyCli({ cliPath, env, platform, homeDir, fileExistsFn, execFileFn });
      const outputTail = tailInstallerOutput(stdout, stderr);
      if (verified.installed && verified.ok) {
        return {
          ok: true,
          installed: true,
          alreadyInstalled: false,
          code: 'installed',
          cli: verified,
          outputTail,
          error: '',
        };
      }
      return {
        ok: false,
        installed: Boolean(verified.installed),
        code: 'install_verify_failed',
        error: verified.error || 'Installer finished, but agy CLI binary could not be verified',
        cli: verified,
        outputTail,
      };
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  })();

  cliInstallInFlight = runPromise;
  try {
    return await runPromise;
  } finally {
    if (cliInstallInFlight === runPromise) {
      cliInstallInFlight = null;
    }
  }
}

let cliUpdateInFlight = null;

/**
 * Return a copy of `env` with `AGY_CLI_DISABLE_AUTO_UPDATE=true` so ephemeral background probes
 * (3–5s quota/statusLine/login checks) never spawn `agy.exe --bg-updater` outside ConPTY.
 * User-initiated terminal runs and explicit `agy update` do NOT set this flag.
 */
export function withNoAutoUpdateEnv(env = process.env) {
  return { ...(env || {}), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
}

/**
 * Explicit user-initiated update for the official Antigravity CLI (`agy update`).
 */
export async function updateAgyCli({
  cliPath = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  fileExistsFn = isExecutableFile,
  execFileFn = execFileAsync,
  timeoutMs = 180_000,
} = {}) {
  if (cliUpdateInFlight) return cliUpdateInFlight;

  const runPromise = (async () => {
    const before = await probeAgyCli({ cliPath, env, platform, homeDir, fileExistsFn, execFileFn });
    if (!before.installed || !before.cliPath) {
      return {
        ok: false,
        updated: false,
        alreadyLatest: false,
        code: 'cli_not_installed',
        prevVersion: '',
        version: '',
        cli: before,
        outputTail: '',
        error: before.error || 'agy CLI is not installed',
      };
    }

    const prevVersion = String(before.version || '').trim();
    let stdout = '';
    let stderr = '';
    try {
      const res = await execCliBinary(before.cliPath, ['update'], {
        timeoutMs,
        env,
        platform,
        execFileFn,
        disableAutoUpdate: false,
      });
      stdout = String(res?.stdout || '');
      stderr = String(res?.stderr || '');
    } catch (err) {
      const outTail = tailInstallerOutput(err?.stdout, err?.stderr || err?.message);
      const timedOut = Boolean(err?.killed || err?.code === 'ETIMEDOUT');
      return {
        ok: false,
        updated: false,
        alreadyLatest: false,
        code: timedOut ? 'update_timeout' : 'update_failed',
        prevVersion,
        version: prevVersion,
        cli: before,
        outputTail: outTail,
        error: timedOut
          ? 'agy update timed out'
          : String(err?.stderr || err?.message || 'agy update failed').trim().slice(0, 320),
      };
    }

    const after = await probeAgyCli({ cliPath, env, platform, homeDir, fileExistsFn, execFileFn });
    const outputTail = tailInstallerOutput(stdout, stderr);
    const nextVersion = String(after?.version || prevVersion || '').trim();
    const versionChanged = Boolean(nextVersion && prevVersion && nextVersion !== prevVersion);
    const alreadyLatest =
      !versionChanged &&
      (/already\s+(up[- ]to[- ]date|latest|current)/i.test(outputTail) || Boolean(nextVersion && nextVersion === prevVersion));
    return {
      ok: Boolean(after?.installed && after?.ok),
      updated: versionChanged,
      alreadyLatest,
      code: !(after?.installed && after?.ok)
        ? 'update_verify_failed'
        : versionChanged
          ? 'updated'
          : 'already_latest',
      prevVersion,
      version: nextVersion,
      cli: after,
      outputTail,
      error: after?.installed && after?.ok ? '' : after?.error || 'Updated agy CLI could not be verified',
    };
  })();

  cliUpdateInFlight = runPromise;
  try {
    return await runPromise;
  } finally {
    if (cliUpdateInFlight === runPromise) {
      cliUpdateInFlight = null;
    }
  }
}

async function execCliBinary(
  binaryPath,
  args,
  {
    timeoutMs = 15000,
    env = process.env,
    platform = process.platform,
    execFileFn = execFileAsync,
    disableAutoUpdate = true,
  } = {}
) {
  const isWinCmd = platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
  if (isWinCmd && /[&|<>^()%!"]/.test(binaryPath)) {
    throw new Error('Unsafe characters in Windows .cmd/.bat CLI path');
  }
  const cmd = isWinCmd ? env.ComSpec || env.COMSPEC || 'cmd.exe' : binaryPath;
  let cmdArgs = args;
  let extraOpts = {};
  if (isWinCmd) {
    const inner = [quoteWinArg(binaryPath), ...args.map((a) => quoteWinArg(String(a ?? '')))].join(' ');
    cmdArgs = ['/d', '/s', '/c', `"${inner}"`];
    extraOpts = { windowsVerbatimArguments: true };
  }
  const childEnv = disableAutoUpdate ? withNoAutoUpdateEnv(env) : env;
  return execFileFn(cmd, cmdArgs, {
    cwd: os.tmpdir(),
    env: childEnv,
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
    ...extraOpts,
  });
}

export async function probeAgyCli({
  cliPath = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  fileExistsFn = isExecutableFile,
  execFileFn = execFileAsync,
} = {}) {
  const resolved = resolveAgyCliPath({ cliPath, env, platform, homeDir, fileExistsFn });
  if (!resolved) {
    return {
      ok: false,
      installed: false,
      status: 'not_installed',
      cliPath: '',
      version: '',
      platform,
      error: cliPath ? `Specified agy CLI path not found or not executable: ${cliPath}` : 'agy CLI not found',
    };
  }

  try {
    const res = await execCliBinary(resolved, ['--version'], {
      timeoutMs: 12000,
      env,
      platform,
      execFileFn,
    });
    const text = `${res?.stdout || ''}\n${res?.stderr || ''}`.trim();
    const m = text.match(VERSION_RE);
    return {
      ok: true,
      installed: true,
      status: 'ready',
      cliPath: resolved,
      version: m ? m[1] : text.slice(0, 32),
      platform,
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      installed: true,
      status: 'cli_error',
      cliPath: resolved,
      version: '',
      platform,
      error: (err?.stderr || err?.message || 'Failed to run agy --version').toString().trim().slice(0, 240),
    };
  }
}

export function classifyCliError(err, stdout = '', stderr = '') {
  const combined = `${stderr || ''}\n${stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`.trim();
  const low = combined.toLowerCase();
  if (err?.code === 'ENOENT') {
    return { code: 'not_installed', message: 'agy CLI executable not found' };
  }
  if (err?.killed || err?.code === 'ETIMEDOUT' || low.includes('timed out') || low.includes('interrupted')) {
    return { code: 'timeout', message: 'agy /usage timed out' };
  }
  if (
    /unauthenticated|not logged in|please log ?in|sign in|login required|no credentials|invalid_grant|token expired|oauth.*401|status 401/i.test(
      combined
    )
  ) {
    return { code: 'not_authenticated', message: 'agy CLI is not logged in; run `agy` in a terminal to sign in' };
  }
  if (/eof|econnrefused|enotfound|ehostunreach|dial tcp|proxy|tls|certificate|network|connection reset/i.test(combined)) {
    return { code: 'network_error', message: combined.split('\n').filter(Boolean)[0]?.slice(0, 200) || 'Network error' };
  }
  return {
    code: 'cli_error',
    message: combined.split('\n').filter(Boolean)[0]?.slice(0, 200) || 'agy /usage failed',
  };
}

function shouldRetryWithoutAllProxy(env, err, stdout, stderr) {
  const hasAllProxy = Boolean(env?.ALL_PROXY || env?.all_proxy);
  const hasHttpProxy = Boolean(env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy);
  if (!hasAllProxy || !hasHttpProxy) return false;
  const combined = `${stderr || ''}\n${stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`;
  return /eof|socks|proxy/i.test(combined);
}

function isUnsupportedUsageJsonFailure(err, stdout = '', stderr = '') {
  const combined = `${stderr || ''}\n${stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`;
  // Anchor the offending subcommand/flag token IMMEDIATELY after the error phrase so same-line help
  // hints like `unknown flag: --bad (see --json for usage)` can never match.
  return /(?:unknown command|no such command|unrecognized (?:command|subcommand))[: \t"'`]+usage(?![\w-:])|(?:unknown (?:flag|option|shorthand)|unrecognized (?:flag|option|argument)|invalid (?:flag|option)|flag provided but not defined|unexpected argument)[: \t"'`]+(?:--?json(?![\w-])|usage(?![\w-:]))/i.test(
    combined
  );
}

async function execCliWithProxyRetry(
  resolved,
  args,
  { timeoutMs = 45000, env = process.env, platform = process.platform, execFileFn = execFileAsync } = {}
) {
  try {
    const res = await execCliBinary(resolved, args, {
      timeoutMs,
      env,
      platform,
      execFileFn,
    });
    return {
      ok: true,
      stdout: String(res?.stdout || ''),
      stderr: String(res?.stderr || ''),
    };
  } catch (err) {
    const out1 = String(err?.stdout || '');
    const err1 = String(err?.stderr || '');
    if (shouldRetryWithoutAllProxy(env, err, out1, err1)) {
      const retryEnv = { ...env };
      delete retryEnv.ALL_PROXY;
      delete retryEnv.all_proxy;
      try {
        const res2 = await execCliBinary(resolved, args, {
          timeoutMs,
          env: retryEnv,
          platform,
          execFileFn,
        });
        return {
          ok: true,
          stdout: String(res2?.stdout || ''),
          stderr: String(res2?.stderr || ''),
        };
      } catch (err2) {
        return {
          ok: false,
          err: err2,
          stdout: String(err2?.stdout || ''),
          stderr: String(err2?.stderr || ''),
        };
      }
    }
    return {
      ok: false,
      err,
      stdout: out1,
      stderr: err1,
    };
  }
}

/**
 * Lightweight (~30ms, zero-disk-side-effect, zero-PTY) identity lookup via `agy login --status` (CLI >= 1.5.28).
 * Returns `{ ok: true, signedIn: true, email }` when signed in, `{ ok: true, signedIn: false, email: '' }` when signed out,
 * or `{ ok: false, code }` on unsupported older CLIs / mock runners so callers degrade cleanly.
 */
export async function fetchAgyLoginStatusEmail({
  cliPath = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  fileExistsFn = isExecutableFile,
  execFileFn = execFileAsync,
  timeoutMs = 5000,
} = {}) {
  const resolved = resolveAgyCliPath({ cliPath, env, platform, homeDir, fileExistsFn });
  if (!resolved) {
    return { ok: false, code: 'not_installed', signedIn: null, email: '', cliPath: '' };
  }
  try {
    const res = await execCliBinary(resolved, ['login', '--status'], {
      timeoutMs,
      env,
      platform,
      execFileFn,
    });
    const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`;
    const m = combined.match(/^\s*Signed in as ([^\s@]+@[^\s@]+)(?=\s|$)/im);
    if (m?.[1]) {
      return {
        ok: true,
        code: 'ok',
        signedIn: true,
        email: normalizeExternalEmail(m[1]),
        cliPath: resolved,
      };
    }
    return { ok: false, code: 'unrecognized_output', signedIn: null, email: '', cliPath: resolved };
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`;
    const unsupported =
      /flag provided but not defined|unknown (?:flag|command|option|subcommand)|unrecognized (?:flag|command|option)|^\s*Usage(?:\s+of\s+agy)?:/im.test(
        combined
      );
    if (!unsupported && Number(err?.code) === 1 && /not signed in/i.test(combined)) {
      return { ok: true, code: 'not_authenticated', signedIn: false, email: '', cliPath: resolved };
    }
    return {
      ok: false,
      code: unsupported ? 'unsupported' : 'error',
      signedIn: null,
      email: '',
      cliPath: resolved,
    };
  }
}

/**
 * Execute `agy usage --json` first (0 model tokens, natural exit),
 * falling back cleanly to legacy `agy -p "/usage" --output-format json --print-timeout 35s`
 * if `usage --json` is unsupported on older CLI versions.
 */
export async function fetchAgyUsageRaw({
  cliPath = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  fileExistsFn = isExecutableFile,
  execFileFn = execFileAsync,
  allowLegacyFallback = true,
} = {}) {
  const resolved = resolveAgyCliPath({ cliPath, env, platform, homeDir, fileExistsFn });
  if (!resolved) {
    return {
      ok: false,
      code: 'not_installed',
      cliPath: '',
      stdout: '',
      stderr: '',
      error: 'agy CLI not found',
    };
  }

  const primary = await execCliWithProxyRetry(resolved, ['usage', '--json'], {
    timeoutMs: 30000,
    env,
    platform,
    execFileFn,
  });

  if (primary.ok) {
    const hasJson = Boolean(extractJsonObject(primary.stdout));
    const trimmedOut = primary.stdout.trim();
    const looksLikeHelp = /^\s*Usage(?:\s+of\s+agy)?:/im.test(trimmedOut);
    if (hasJson || (!looksLikeHelp && trimmedOut.length > 0)) {
      return {
        ok: true,
        code: 'ok',
        cliPath: resolved,
        stdout: primary.stdout,
        stderr: primary.stderr,
        error: '',
        usedCommand: 'usage_json',
      };
    }
    // Empty stdout or generic help text on exit 0 must NOT silently invoke legacy `-p /usage`
    // (which can trigger a model turn). Return an explicit error instead.
    return {
      ok: false,
      code: looksLikeHelp ? 'cli_error' : 'empty_output',
      cliPath: resolved,
      stdout: primary.stdout,
      stderr: primary.stderr,
      error: looksLikeHelp
        ? 'agy usage --json returned help text instead of usage data'
        : 'agy usage --json returned empty output',
      usedCommand: 'usage_json',
    };
  } else {
    const classified = classifyCliError(primary.err, primary.stdout, primary.stderr);
    // Auth, timeout, and network failures — or background auto-syncs when legacy fallback is disabled —
    // must never silently fall back to legacy `-p /usage`.
    if (
      !allowLegacyFallback ||
      classified.code === 'not_authenticated' ||
      classified.code === 'timeout' ||
      classified.code === 'network_error' ||
      !isUnsupportedUsageJsonFailure(primary.err, primary.stdout, primary.stderr)
    ) {
      return {
        ok: false,
        code: classified.code,
        cliPath: resolved,
        stdout: primary.stdout,
        stderr: primary.stderr,
        error: classified.message,
      };
    }
  }

  // Fallback for older CLI builds that only support `-p "/usage"`.
  const legacyArgs = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '35s'];
  const fallback = await execCliWithProxyRetry(resolved, legacyArgs, {
    timeoutMs: 45000,
    env,
    platform,
    execFileFn,
  });
  if (fallback.ok) {
    return {
      ok: true,
      code: 'ok',
      cliPath: resolved,
      stdout: fallback.stdout,
      stderr: fallback.stderr,
      error: '',
      usedCommand: 'print_usage',
    };
  }
  const classified = classifyCliError(fallback.err, fallback.stdout, fallback.stderr);
  return {
    ok: false,
    code: classified.code,
    cliPath: resolved,
    stdout: fallback.stdout,
    stderr: fallback.stderr,
    error: classified.message,
  };
}

// =========================================================================
// Resilient 3-Layer `/usage` Parser
// =========================================================================

function normalizePoolHint(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return null;
  if (/\b3p\b|third[-_\s]?party|claude|anthropic|gpt|openai|oss/.test(s)) return '3p';
  if (/gemini|google|argon|neon|carbon|hydrogen|helium|flash/.test(s)) return 'gemini';
  return null;
}

function normalizeWindowHint(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return null;
  if (/\bweekly\b|\b7d\b|7[-_\s]?day|week/.test(s)) return '7d';
  if (/\b5h\b|five[-_\s]?hour|5[-_\s]?hour|5hr/.test(s)) return '5h';
  return null;
}

function parseDurationToResetMs(text, nowMs) {
  const s = String(text || '');
  const dMatch = s.match(/(\d+)\s*(?:days?|d\b|天)/i);
  const hMatch = s.match(/(\d+)\s*(?:hours?|hrs?|h\b|小时|时)/i);
  const mMatch = s.match(/(\d+)\s*(?:minutes?|mins?|m\b|分钟|分)/i);
  if (!dMatch && !hMatch && !mMatch) return null;
  const days = dMatch ? Number(dMatch[1]) : 0;
  const hours = hMatch ? Number(hMatch[1]) : 0;
  const mins = mMatch ? Number(mMatch[1]) : 0;
  const deltaMs = ((days * 24 + hours) * 60 + mins) * 60_000;
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return null;
  let resetPrecisionMs = 5 * 60_000;
  if (!mMatch && hMatch) resetPrecisionMs = 60 * 60_000;
  else if (!mMatch && !hMatch && dMatch) resetPrecisionMs = 24 * 60 * 60_000;
  return {
    resetAt: Math.round(nowMs + deltaMs),
    resetPrecisionMs,
  };
}

/**
 * Check whether a quota bucket represents an unstarted idle 100% window.
 */
export function isIdleFullBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return false;
  const pct = Number(bucket.remainingPct);
  return Number.isFinite(pct) && pct >= 99.995 && bucket.resetAt == null;
}

function parseResetField(bucket, nowMs, remainingPct = null) {
  const isoCandidate =
    bucket?.reset_time ?? bucket?.resetTime ?? bucket?.refreshes_at ?? bucket?.refreshesAt ?? null;
  let parsedIsoMs = null;
  if (typeof isoCandidate === 'string' && isoCandidate.trim()) {
    const parsed = Date.parse(isoCandidate.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      parsedIsoMs = Math.round(parsed);
    }
  } else if (typeof isoCandidate === 'number' && Number.isFinite(isoCandidate)) {
    if (isoCandidate > 1e12 || (isoCandidate >= 0 && isoCandidate <= EPOCH_IDLE_CUTOFF_MS)) {
      parsedIsoMs = Math.round(isoCandidate);
    }
  }

  const secCandidate = bucket?.reset_in_seconds ?? bucket?.resetInSeconds;
  const hasSec =
    secCandidate !== undefined &&
    secCandidate !== null &&
    secCandidate !== '' &&
    Number.isFinite(Number(secCandidate)) &&
    Number(secCandidate) >= 0;
  const sec = hasSec ? Number(secCandidate) : null;
  const isFull = remainingPct != null && Number.isFinite(Number(remainingPct)) && Number(remainingPct) >= 99.995;

  // Dual-condition 1970 epoch idle-reset normalization:
  // ONLY normalize to null when BOTH parsedResetMs <= 86_400_000 AND remainingPct >= 99.995.
  if (parsedIsoMs != null && parsedIsoMs <= EPOCH_IDLE_CUTOFF_MS && isFull) {
    return { resetAt: null, resetPrecisionMs: null, localResetAt: null, serverResetAt: null };
  }

  // When official JSON gives reset_in_seconds (>= 0), compute local-clock-aligned resetAt.
  // Do NOT null a depleted (< 99.995%) bucket whose reset_in_seconds === 0!
  if (hasSec) {
    if (sec === 0 && isFull && (parsedIsoMs == null || parsedIsoMs <= EPOCH_IDLE_CUTOFF_MS)) {
      return { resetAt: null, resetPrecisionMs: null, localResetAt: null, serverResetAt: null };
    }
    const localResetAt = Math.round(nowMs + sec * 1000);
    const serverResetAt = parsedIsoMs != null && parsedIsoMs > EPOCH_IDLE_CUTOFF_MS ? parsedIsoMs : null;
    return {
      resetAt: localResetAt,
      localResetAt,
      serverResetAt,
      resetPrecisionMs: serverResetAt != null ? 1000 : 60_000,
    };
  }

  if (parsedIsoMs != null && parsedIsoMs > EPOCH_IDLE_CUTOFF_MS) {
    return {
      resetAt: parsedIsoMs,
      localResetAt: parsedIsoMs,
      serverResetAt: parsedIsoMs,
      resetPrecisionMs: 1000,
    };
  }

  if (typeof bucket?.description === 'string' && bucket.description) {
    const dur = parseDurationToResetMs(bucket.description, nowMs);
    if (dur) {
      return {
        ...dur,
        localResetAt: dur.resetAt,
        serverResetAt: null,
      };
    }
  }
  return null;
}

function detectDecimalPrecisionStep(rawVal) {
  const s = String(rawVal ?? '').trim().replace(/%$/, '');
  const m = s.match(/\.(\d+)/);
  if (!m) return 1;
  return m[1].length >= 2 ? 0.01 : 0.1;
}

function parseRemainingField(bucket) {
  const fracRaw =
    bucket?.remaining_fraction ??
    bucket?.remainingFraction ??
    bucket?.remaining_ratio ??
    bucket?.remainingRatio;
  if (fracRaw !== undefined && fracRaw !== null && fracRaw !== '') {
    const f = Number(fracRaw);
    if (Number.isFinite(f) && f >= 0 && f <= 1.0001) {
      const clamped = Math.max(0, Math.min(1, f));
      return {
        remainingPct: Math.round(clamped * 10000) / 100,
        precisionStep: 0.01,
      };
    }
  }

  const pctRaw =
    bucket?.remaining_pct ??
    bucket?.remainingPct ??
    bucket?.remaining_percent ??
    bucket?.remainingPercent;
  if (pctRaw !== undefined && pctRaw !== null && pctRaw !== '') {
    const n = Number(pctRaw);
    if (Number.isFinite(n) && n >= 0 && n <= 100) {
      return {
        remainingPct: Math.round(n * 100) / 100,
        precisionStep: detectDecimalPrecisionStep(pctRaw),
      };
    }
  }
  return null;
}

function extractEmailFromObject(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const candidates = [
    obj?.command?.data?.account,
    obj?.command?.data?.email,
    obj?.command?.data?.user?.email,
    obj?.data?.account,
    obj?.data?.email,
    obj?.account,
    obj?.email,
    obj?.user_email,
    obj?.user?.email,
  ];
  for (const c of candidates) {
    if (typeof c === 'string') {
      const cleaned = c.trim().toLowerCase();
      if (EMAIL_RE.test(cleaned)) return cleaned;
    }
  }
  return '';
}

function extractJsonObject(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to tolerant extraction
  }

  // Try lines from the end (handles leading warning/status lines before JSON payload).
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // continue
    }
  }

  // Last resort: outermost braces slice.
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(raw.slice(first, last + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // ignore
    }
  }
  return null;
}

function parseTextFallbackBuckets(text, nowMs) {
  const buckets = [];
  const raw = String(text || '');
  if (!raw.trim()) return { buckets, email: '' };

  let email = '';
  const emailMatch = raw.match(/Account:\s*([^\s@]+@[^\s@]+\.[^\s@]+)/i);
  if (emailMatch && EMAIL_RE.test(emailMatch[1].trim().toLowerCase())) {
    email = emailMatch[1].trim().toLowerCase();
  }

  // Format A: Tabular / single-line format (`Gemini Models   Weekly Limit Remaining   68%   2026-12-03T07:39:04Z`)
  const lines = raw.split(/\r?\n/);
  let currentPool = null;
  let currentWin = null;
  let pendingPct = null;

  const flushPending = (resetInfo) => {
    if (currentPool && currentWin && pendingPct) {
      buckets.push({
        pool: currentPool,
        windowType: currentWin,
        remainingPct: pendingPct.remainingPct,
        precisionStep: pendingPct.precisionStep,
        resetAt: resetInfo?.resetAt ?? null,
        resetPrecisionMs: resetInfo?.resetPrecisionMs ?? null,
        sourceLayer: 'text',
      });
    }
    pendingPct = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Single-line tabular match: pool + window + pct + optional timestamp
    const pctInline = line.match(/(\d{1,3}(?:\.\d{1,2})?)\s*%/);
    const poolInline = normalizePoolHint(line);
    const winInline = normalizeWindowHint(line);

    if (poolInline && winInline && pctInline) {
      flushPending(null);
      const val = Number(pctInline[1]);
      if (Number.isFinite(val) && val >= 0 && val <= 100) {
        let resetInfo = null;
        const isoM = line.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/);
        const localM = line.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s*(?:[+-]\d{2}(?::?\d{2})?|Z)?/);
        if (isoM) {
          const ts = Date.parse(isoM[0]);
          if (Number.isFinite(ts) && ts > 0) resetInfo = { resetAt: Math.round(ts), resetPrecisionMs: 1000 };
        } else if (localM) {
          const normalized = localM[0]
            .trim()
            .replace(/\s+/, 'T')
            .replace(/\s+([+-]\d{2})(?::?(\d{2}))?$/, (_, h, m) => `${h}:${m || '00'}`)
            .replace(/\s+Z$/, 'Z');
          const ts = Date.parse(normalized);
          if (Number.isFinite(ts) && ts > 0) resetInfo = { resetAt: Math.round(ts), resetPrecisionMs: 60_000 };
        }
        buckets.push({
          pool: poolInline,
          windowType: winInline,
          remainingPct: Math.round(val * 100) / 100,
          precisionStep: detectDecimalPrecisionStep(pctInline[1]),
          resetAt: resetInfo?.resetAt ?? null,
          resetPrecisionMs: resetInfo?.resetPrecisionMs ?? null,
          sourceLayer: 'text',
        });
      }
      continue;
    }

    // Multi-line TUI block match
    if (poolInline && !winInline && !pctInline && /models?|group/i.test(line)) {
      flushPending(null);
      currentPool = poolInline;
      currentWin = null;
      continue;
    }
    if (winInline && !pctInline) {
      flushPending(null);
      currentWin = winInline;
      continue;
    }
    if (currentPool && currentWin && pctInline && !pendingPct) {
      const val = Number(pctInline[1]);
      if (Number.isFinite(val) && val >= 0 && val <= 100) {
        pendingPct = {
          remainingPct: Math.round(val * 100) / 100,
          precisionStep: detectDecimalPrecisionStep(pctInline[1]),
        };
      }
      continue;
    }
    if (pendingPct && /refresh|reset|available/i.test(line)) {
      const resetInfo = parseDurationToResetMs(line, nowMs);
      flushPending(resetInfo);
      continue;
    }
  }
  flushPending(null);

  return { buckets, email };
}

function dedupeParsedBuckets(buckets) {
  const byKey = new Map();
  for (const b of buckets) {
    if (!b || (b.pool !== 'gemini' && b.pool !== '3p')) continue;
    if (b.windowType !== '7d' && b.windowType !== '5h') continue;
    if (!Number.isFinite(b.remainingPct) || b.remainingPct < 0 || b.remainingPct > 100) continue;
    const key = `${b.pool}|${b.windowType}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, b);
      continue;
    }
    // Prefer finer precision, then presence of resetAt.
    if (
      b.precisionStep < prev.precisionStep ||
      (b.precisionStep === prev.precisionStep && b.resetAt != null && prev.resetAt == null)
    ) {
      byKey.set(key, b);
    }
  }
  return [...byKey.values()];
}

/**
 * Parse output from `agy -p "/usage" --output-format json` (or text fallback).
 */
export function parseAgyUsageOutput(stdout, stderr = '', nowMs = Date.now()) {
  const json = extractJsonObject(stdout);

  if (json) {
    // Safety gate: never accept an LLM-generated turn if `/usage` stopped being a built-in command.
    if (json.num_turns != null && Number(json.num_turns) > 0) {
      return {
        ok: false,
        code: 'parse_error',
        error: 'agy /usage executed a model turn instead of the built-in quota command; aborted for safety',
        buckets: [],
        email: '',
        layer: 'rejected_turn',
      };
    }
    if (typeof json.status === 'string' && json.status.toUpperCase() !== 'SUCCESS') {
      const classified = classifyCliError(null, json.error || json.response || '', stderr);
      return {
        ok: false,
        code: classified.code,
        error: String(json.error || classified.message).slice(0, 200),
        buckets: [],
        email: '',
        layer: 'json_error',
      };
    }

    const email = extractEmailFromObject(json);
    const extracted = [];
    const pushJsonBucket = (pool, windowType, b, rem) => {
      if (!pool || !windowType || !rem) return;
      const resetInfo = parseResetField(b, nowMs, rem.remainingPct);
      extracted.push({
        pool,
        windowType,
        remainingPct: rem.remainingPct,
        precisionStep: rem.precisionStep,
        resetAt: resetInfo?.resetAt ?? null,
        localResetAt: resetInfo?.localResetAt ?? resetInfo?.resetAt ?? null,
        serverResetAt: resetInfo?.serverResetAt ?? null,
        resetPrecisionMs: resetInfo?.resetPrecisionMs ?? null,
        sourceLayer: 'json',
      });
    };

    // Path 1: groups[].buckets[] (current official schema: command.data.groups)
    const groups =
      json?.command?.data?.groups ??
      json?.data?.groups ??
      json?.groups ??
      null;
    if (Array.isArray(groups)) {
      for (const grp of groups) {
        const grpPool = normalizePoolHint(`${grp?.id || ''} ${grp?.name || ''} ${grp?.description || ''}`);
        const grpBuckets = Array.isArray(grp?.buckets) ? grp.buckets : [];
        for (const b of grpBuckets) {
          const pool = normalizePoolHint(`${b?.id || ''} ${b?.pool || ''}`) || grpPool;
          const windowType = normalizeWindowHint(`${b?.window || ''} ${b?.id || ''} ${b?.name || ''}`);
          const rem = parseRemainingField(b);
          pushJsonBucket(pool, windowType, b, rem);
        }
      }
    }

    // Path 2: flat buckets array
    const flatBuckets = json?.command?.data?.buckets ?? json?.data?.buckets ?? json?.buckets ?? null;
    if (extracted.length === 0 && Array.isArray(flatBuckets)) {
      for (const b of flatBuckets) {
        const pool = normalizePoolHint(`${b?.id || ''} ${b?.pool || ''} ${b?.group || ''} ${b?.name || ''}`);
        const windowType = normalizeWindowHint(`${b?.window || ''} ${b?.id || ''} ${b?.name || ''}`);
        const rem = parseRemainingField(b);
        pushJsonBucket(pool, windowType, b, rem);
      }
    }

    // Path 3: keyed quota map (e.g. `{ "gemini-weekly": { remaining_fraction, reset_time, reset_in_seconds } }`)
    const hasTopLevelBucketKeys = Object.keys(json).some((k) => /^(?:gemini|3p|claude|gpt)[-_]/i.test(k));
    const quotaMap = json?.command?.data?.quota ?? json?.data?.quota ?? json?.quota ?? (hasTopLevelBucketKeys ? json : null);
    if (extracted.length === 0 && quotaMap && typeof quotaMap === 'object' && !Array.isArray(quotaMap)) {
      for (const [k, b] of Object.entries(quotaMap)) {
        if (!b || typeof b !== 'object') continue;
        const pool = normalizePoolHint(`${k} ${b?.pool || ''}`);
        const windowType = normalizeWindowHint(`${k} ${b?.window || ''}`);
        const rem = parseRemainingField(b);
        pushJsonBucket(pool, windowType, b, rem);
      }
    }

    const dedupedJson = dedupeParsedBuckets(extracted);
    if (dedupedJson.length > 0) {
      return {
        ok: true,
        code: 'ok',
        error: '',
        buckets: dedupedJson,
        email,
        layer: 'json',
      };
    }

    // Layer 2 fallback: parse `json.response` tabular text if schema moved
    if (typeof json.response === 'string' && json.response.trim()) {
      const fb = parseTextFallbackBuckets(json.response, nowMs);
      const dedupedFb = dedupeParsedBuckets(fb.buckets);
      if (dedupedFb.length > 0) {
        return {
          ok: true,
          code: 'ok',
          error: '',
          buckets: dedupedFb,
          email: email || fb.email,
          layer: 'json_response_text',
        };
      }
    }
  }

  // Layer 2 fallback on raw stdout text
  const rawFb = parseTextFallbackBuckets(stdout, nowMs);
  const dedupedRaw = dedupeParsedBuckets(rawFb.buckets);
  if (dedupedRaw.length > 0) {
    return {
      ok: true,
      code: 'ok',
      error: '',
      buckets: dedupedRaw,
      email: rawFb.email,
      layer: 'raw_text',
    };
  }

  return {
    ok: false,
    code: 'parse_error',
    error: 'Could not parse quota buckets from agy /usage output',
    buckets: [],
    email: '',
    layer: 'none',
  };
}

// =========================================================================
// Account Resolution, Activity Gate & Safe Anchor Persistence
// =========================================================================

function inspectTargetAccountAvailability(cacheDb, accountId, { isFixedMode = false } = {}) {
  if (!hasAccountSchema(cacheDb)) return null;
  const targetId = String(accountId || '').trim();
  if (!targetId || targetId === 'all') return null;
  try {
    const row = cacheDb
      .prepare('SELECT id, archived_at FROM accounts WHERE id = ?')
      .get(targetId);
    if (!row) {
      return isFixedMode ? 'fixed_account_missing' : 'target_account_missing';
    }
    if (row.archived_at != null) {
      return isFixedMode ? 'fixed_account_archived' : 'target_account_archived';
    }
  } catch {
    return null;
  }
  return null;
}

function inactiveTargetAccountMessage(blockCode) {
  switch (blockCode) {
    case 'fixed_account_archived':
      return 'Fixed sync target account is archived; please select another account in Settings';
    case 'fixed_account_missing':
      return 'Fixed sync target account no longer exists; please select another account in Settings';
    case 'target_account_archived':
      return 'Target sync account is archived; please switch to or select an active account';
    case 'target_account_missing':
      return 'Target sync account no longer exists; please switch to or select an active account';
    default:
      return 'Target sync account is unavailable; sync paused';
  }
}

function resolveTargetAccount(cacheDb, autoCfg, { email = '', atMs = Date.now() } = {}) {
  if (!hasAccountSchema(cacheDb)) {
    return {
      accountId: DEFAULT_ACCOUNT_ID,
      matchedBy: 'single',
      blockedByNearSwitch: false,
      blockedByFixedAccount: null,
      blockedByInactiveAccount: null,
      nearSwitch: null,
    };
  }
  const accState = listAccountsState(cacheDb, atMs);

  // 1. Explicit user-fixed account binding for agy CLI takes priority over email & single-account fallback.
  // If the fixed target account has been archived or deleted, PAUSE sync (never write to an archived account
  // and never silently fall back to writing onto a different account).
  if (autoCfg.accountMode === 'fixed' && autoCfg.accountId) {
    const fixedBlock = inspectTargetAccountAvailability(cacheDb, autoCfg.accountId, { isFixedMode: true });
    return {
      accountId: autoCfg.accountId,
      matchedBy: 'fixed',
      blockedByNearSwitch: false,
      blockedByFixedAccount: fixedBlock,
      blockedByInactiveAccount: fixedBlock,
      nearSwitch: null,
    };
  }

  if (!accState.multiAccountActive) {
    const singleBlock = inspectTargetAccountAvailability(cacheDb, DEFAULT_ACCOUNT_ID, { isFixedMode: false });
    return {
      accountId: DEFAULT_ACCOUNT_ID,
      matchedBy: 'single',
      blockedByNearSwitch: false,
      blockedByFixedAccount: null,
      blockedByInactiveAccount: singleBlock,
      nearSwitch: null,
    };
  }

  // 2. Forward-compatible exact email match (if future /usage JSON exposes email & account has external_email)
  if (email) {
    const cols = cacheDb.prepare('PRAGMA table_info(accounts)').all();
    if (cols.some((c) => c.name === 'external_email')) {
      const match = cacheDb
        .prepare(
          `SELECT id FROM accounts
           WHERE lower(trim(external_email)) = ?
           ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END, sort_order ASC
           LIMIT 1`
        )
        .get(email.toLowerCase());
      if (match?.id) {
        const emailBlock = inspectTargetAccountAvailability(cacheDb, match.id, { isFixedMode: false });
        return {
          accountId: match.id,
          matchedBy: 'email',
          blockedByNearSwitch: false,
          blockedByFixedAccount: null,
          blockedByInactiveAccount: emailBlock,
          nearSwitch: null,
        };
      }
    }
  }

  // 3. Follow CLI switch timeline (skip if inside +/-5m near-switch ambiguity band, or if active account is archived)
  const resolved = resolveActiveAccountAt(cacheDb, { source: 'cli', atMs });
  const resolvedId = resolved.accountId || DEFAULT_ACCOUNT_ID;
  const timelineBlock = inspectTargetAccountAvailability(cacheDb, resolvedId, { isFixedMode: false });
  if (resolved.nearSwitch) {
    return {
      accountId: resolvedId,
      matchedBy: 'timeline',
      blockedByNearSwitch: true,
      blockedByFixedAccount: null,
      blockedByInactiveAccount: timelineBlock,
      nearSwitch: resolved.nearSwitch,
    };
  }
  return {
    accountId: resolvedId,
    matchedBy: 'timeline',
    blockedByNearSwitch: false,
    blockedByFixedAccount: null,
    blockedByInactiveAccount: timelineBlock,
    nearSwitch: null,
  };
}

const _activityCacheByDb = new WeakMap();
const ACTIVITY_CACHE_MAX = 16;

function getActivityTurnsSelectCols(cacheDb) {
  try {
    const avail = new Set(cacheDb.prepare('PRAGMA table_info(turns)').all().map((c) => c.name));
    const wanted = [
      'completed_at_ms',
      'created_at_ms',
      'pool',
      'canonical_model_id',
      'raw_model_id',
      'uncached_in',
      'cache_read',
      'cache_create',
      'thinking_out',
      'visible_out',
      'total_out',
    ].filter((c) => avail.has(c));
    return wanted.length > 0 ? wanted : null;
  } catch {
    return null;
  }
}

function measureActivitySince(cacheDb, pricingState, { sinceMs, nowMs, accountId }) {
  const fromMs = Math.max(0, Number(sinceMs) || 0);
  const useMulti = Boolean(accountId && accountId !== 'all' && hasAccountSchema(cacheDb));
  const accState = useMulti ? listAccountsState(cacheDb, nowMs) : null;
  const multiActive = Boolean(accState?.multiAccountActive);

  let hasNullCompleted = false;
  let cacheKey = '';
  let dbCache = _activityCacheByDb.get(cacheDb);
  try {
    // O(1) total_changes() catches every same-connection INSERT/UPDATE/DELETE (including
    // in-place model backfills and conversation override updates); PRAGMA data_version
    // catches cross-connection writes; MAX(completed_at_ms) is a single B-tree right-edge seek.
    const totalChanges = Number(cacheDb.prepare('SELECT total_changes() AS tc').get()?.tc || 0);
    const dataVer = Number(cacheDb.prepare('PRAGMA data_version').get()?.data_version || 0);
    const maxTs = Number(cacheDb.prepare('SELECT MAX(completed_at_ms) AS max_ts FROM turns').get()?.max_ts || 0);
    hasNullCompleted = Boolean(cacheDb.prepare('SELECT 1 FROM turns WHERE completed_at_ms IS NULL LIMIT 1').get());
    const pricingFp = pricingState
      ? `${pricingState.defaults?.version || ''}|${pricingState.remote?.fetchedAt || 0}|${JSON.stringify(pricingState.overrides || {})}`
      : '';
    const cutoffKey = !hasNullCompleted && maxTs <= nowMs ? 'past' : String(nowMs);
    cacheKey = `${dataVer}|${totalChanges}|${maxTs}|${hasNullCompleted ? 1 : 0}|${multiActive ? 1 : 0}|${fromMs}|${cutoffKey}|${accountId || 'all'}|${pricingFp}`;
    if (dbCache && dbCache.has(cacheKey)) {
      return dbCache.get(cacheKey);
    }
  } catch {
    cacheKey = '';
  }

  const wantedCols = getActivityTurnsSelectCols(cacheDb);
  const colsPlain = wantedCols ? wantedCols.join(', ') : '*';
  const colsAliased = wantedCols ? wantedCols.map((c) => `t.${c}`).join(', ') : 't.*';

  let rows = [];
  if (multiActive) {
    const { tsExprSql, joinSql, exprSql } = buildTurnAccountSql('t');
    const rangeCol = hasNullCompleted ? tsExprSql : 't.completed_at_ms';
    rows = cacheDb
      .prepare(
        `SELECT ${colsAliased} FROM turns t
         ${joinSql}
         WHERE ${rangeCol} > ? AND ${rangeCol} <= ? AND (${exprSql}) = ?`
      )
      .all(fromMs, nowMs, accountId);
  } else {
    rows = cacheDb
      .prepare(`SELECT ${colsPlain} FROM turns WHERE completed_at_ms > ? AND completed_at_ms <= ?`)
      .all(fromMs, nowMs);
  }

  let newSpendUsd = 0;
  let geminiSpendUsd = 0;
  let thirdPartySpendUsd = 0;
  let latestGeminiTurnMs = 0;
  let latest3pTurnMs = 0;
  for (const r of rows) {
    const turnPool =
      normalizePool(r.pool) || normalizePool(inferPool(r.canonical_model_id || '', r.raw_model_id || '')) || 'gemini';
    const turnTs = Number(r.completed_at_ms || r.created_at_ms || 0);
    if (turnPool === '3p') {
      if (turnTs > latest3pTurnMs) latest3pTurnMs = turnTs;
    } else if (turnTs > latestGeminiTurnMs) {
      latestGeminiTurnMs = turnTs;
    }
    const c = calculateTurnCost(r, pricingState);
    if (!c.unpriced && Number.isFinite(c.costUsd)) {
      newSpendUsd += c.costUsd;
      if (turnPool === '3p') thirdPartySpendUsd += c.costUsd;
      else geminiSpendUsd += c.costUsd;
    }
  }
  const result = {
    newTurns: rows.length,
    newSpendUsd: Math.round(newSpendUsd * 10000) / 10000,
    geminiSpendUsd: Math.round(geminiSpendUsd * 10000) / 10000,
    thirdPartySpendUsd: Math.round(thirdPartySpendUsd * 10000) / 10000,
    latestTurnAtByPool: { gemini: latestGeminiTurnMs, '3p': latest3pTurnMs },
  };
  if (cacheKey) {
    if (!dbCache) {
      dbCache = new Map();
      _activityCacheByDb.set(cacheDb, dbCache);
    }
    if (dbCache.size >= ACTIVITY_CACHE_MAX) {
      const oldest = dbCache.keys().next().value;
      if (oldest !== undefined) dbCache.delete(oldest);
    }
    dbCache.set(cacheKey, result);
  }
  return result;
}

function getLatestAnchorTimeForAccount(cacheDb, accountId) {
  const qaCols = cacheDb.prepare('PRAGMA table_info(quota_anchors)').all();
  const hasAccCol = qaCols.some((c) => c.name === 'account_id');
  const row =
    hasAccCol && accountId && accountId !== 'all'
      ? cacheDb
          .prepare("SELECT MAX(captured_at) AS max_cap FROM quota_anchors WHERE account_id = ? AND window_type = '7d'")
          .get(accountId)
      : cacheDb.prepare("SELECT MAX(captured_at) AS max_cap FROM quota_anchors WHERE window_type = '7d'").get();
  return Number(row?.max_cap || 0);
}

function buildLastSyncByAccountMap(st) {
  if (st?.lastSyncAtByAccount && typeof st.lastSyncAtByAccount === 'object') {
    return { ...st.lastSyncAtByAccount };
  }
  const legacyTs = Number(st?.lastSyncAt || 0);
  if (legacyTs > 0) {
    const key = st?.lastAccountId || DEFAULT_ACCOUNT_ID;
    return { [key]: legacyTs };
  }
  return {};
}

function getLastSyncAtForAccount(state, accountId) {
  const byAcc = state?.lastSyncAtByAccount;
  if (byAcc && typeof byAcc === 'object' && accountId && Number.isFinite(Number(byAcc[accountId]))) {
    return Number(byAcc[accountId]);
  }
  const legacyLastSyncAt = Number(state?.lastSyncAt || 0);
  if (!legacyLastSyncAt) return 0;
  // Legacy state files only stored a single global lastSyncAt (and optionally lastAccountId).
  // When lastAccountId is absent (pre-multi-account), attribute legacy lastSyncAt only to 'default'.
  if ((!state?.lastAccountId && (!accountId || accountId === DEFAULT_ACCOUNT_ID)) || state?.lastAccountId === accountId) {
    return legacyLastSyncAt;
  }
  return 0;
}

const PAUSE_FUTURE_SKEW_MS = 60_000;

function buildLastPausedByAccountMap(st) {
  const raw = st?.lastPausedAtByAccount;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!key) continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v) && v > 0) {
        out[key] = { at: Math.round(v), reason: '' };
      }
    } else if (v && typeof v === 'object') {
      const at = Number(v.at || 0);
      if (Number.isFinite(at) && at > 0) {
        out[key] = {
          at: Math.round(at),
          reason: typeof v.reason === 'string' ? v.reason : '',
        };
      }
    }
  }
  return out;
}

function getLastPausedForAccount(state, accountId, nowMs) {
  if (!accountId) return { at: 0, reason: '' };
  const raw = state?.lastPausedAtByAccount;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { at: 0, reason: '' };
  const entry = raw[accountId];
  const at = typeof entry === 'number' ? Number(entry) : Number(entry?.at || 0);
  if (!Number.isFinite(at) || at <= 0) return { at: 0, reason: '' };
  // Guard against backward clock jumps / corrupted future timestamps freezing auto-sync indefinitely.
  if (Number.isFinite(nowMs) && at > nowMs + PAUSE_FUTURE_SKEW_MS) {
    return { at: 0, reason: '' };
  }
  const reason = typeof entry === 'object' && typeof entry?.reason === 'string' ? entry.reason : '';
  return { at: Math.round(at), reason };
}

function findCrossedNewWindowBoundary(cacheDb, pricingState, accountId, cfg, lastSyncAt, state, nowMs) {
  try {
    const status = getQuotaStatus(cacheDb, pricingState, { accountId }, nowMs);
    const attemptedMap = state?.lastEarlyBoundaryAttemptByAccount;
    const accEntry = attemptedMap && typeof attemptedMap === 'object' ? attemptedMap[accountId] : null;
    for (const s of status?.summaries || []) {
      if (!s || !s.pool || !s.windowType) continue;
      if (s.windowType === '5h' && !cfg.include5h) continue;
      if (s.cycleExpired === true && s.cycleState === 'expired_inferred' && Number.isFinite(Number(s.cycleWindowStart))) {
        const startMs = Math.round(Number(s.cycleWindowStart));
        if (startMs > 0 && startMs <= nowMs && lastSyncAt < startMs) {
          const pwKey = `${s.pool}|${s.windowType}`;
          const boundaryKey = `${pwKey}|${startMs}`;
          const prevRecorded =
            accEntry && typeof accEntry === 'object'
              ? Number(accEntry[pwKey] || 0)
              : typeof accEntry === 'string' && accEntry === boundaryKey
                ? startMs
                : 0;
          if (prevRecorded < startMs) {
            return boundaryKey;
          }
        }
      }
    }
  } catch {
    // ignore
  }
  return '';
}

/**
 * Evaluate whether automatic background quota alignment is eligible right now.
 * - Normal path: cooldown elapsed AND newTurns >= max(1, minTurns) AND per-pool spend threshold met
 *   (Gemini >= minSpendUsd OR 3P >= minSpendUsd3p; idle = 0 calls even when thresholds are 0).
 * - Early new-window path: when a pool crosses its 5h/7d reset boundary with a post-reset same-pool turn
 *   (inferred via getQuotaStatus) AND >= 10min elapsed since last sync (and no backoff/pause block).
 */
export function evaluateAutoQuotaGate(
  cacheDb,
  pricingState,
  autoCfg,
  state,
  nowMs = Date.now(),
  { skipActivityWhenBlocked = false } = {}
) {
  const cfg = sanitizeAutoQuotaConfig(autoCfg);
  const target = resolveTargetAccount(cacheDb, cfg, { atMs: nowMs });
  const latestAnchorMs = getLatestAnchorTimeForAccount(cacheDb, target.accountId);
  const lastSyncAt = getLastSyncAtForAccount(state, target.accountId);
  const paused = getLastPausedForAccount(state, target.accountId, nowMs);
  const lastAttemptAt = Number(state?.lastAttemptAt || 0);
  const sinceMs = Math.max(latestAnchorMs, lastSyncAt) || Math.max(0, nowMs - 7 * 24 * 3600_000);

  const baseIntervalMs = cfg.intervalMinutes * 60_000;
  const failures = Math.max(0, Number(state?.consecutiveFailures || 0));
  const backoffIntervalMs =
    failures > 0 ? Math.min(24 * 3600_000, baseIntervalMs * Math.pow(2, Math.min(4, failures))) : baseIntervalMs;

  const syncCooldownRef = Math.max(lastSyncAt, latestAnchorMs);
  const refCooldownAt = failures > 0 ? lastAttemptAt : Math.max(syncCooldownRef, paused.at);
  const nextAllowedAt = refCooldownAt > 0 ? refCooldownAt + backoffIntervalMs : 0;
  const cooldownRemainingMs = Math.max(0, nextAllowedAt - nowMs);
  const pauseDrivenCooldown = failures === 0 && cooldownRemainingMs > 0 && paused.at > syncCooldownRef;

  let earlyReason = null;
  const inactiveBlock = target.blockedByInactiveAccount || target.blockedByFixedAccount || null;
  if (!cfg.enabled) earlyReason = 'disabled';
  else if (inactiveBlock) earlyReason = inactiveBlock;
  else if (target.blockedByNearSwitch) earlyReason = 'near_switch';
  else if (cooldownRemainingMs > 0) earlyReason = failures > 0 ? 'backoff' : 'cooldown';

  // Early new-window check is allowed ONLY during normal (non-pause, non-backoff) cooldown when >= 10min elapsed.
  const canCheckEarlyWindow =
    earlyReason === 'cooldown' &&
    failures === 0 &&
    !pauseDrivenCooldown &&
    (refCooldownAt === 0 || nowMs - refCooldownAt >= EARLY_NEW_WINDOW_MIN_MS);

  const earlyBoundaryKey = canCheckEarlyWindow
    ? findCrossedNewWindowBoundary(cacheDb, pricingState, target.accountId, cfg, lastSyncAt, state, nowMs)
    : '';

  if (skipActivityWhenBlocked && earlyReason && !earlyBoundaryKey) {
    return {
      eligible: false,
      reason: earlyReason,
      pauseReason: pauseDrivenCooldown ? paused.reason || 'paused' : null,
      sinceMs,
      cooldownRemainingMs,
      nextAllowedAt: cooldownRemainingMs > 0 ? nextAllowedAt : null,
      newTurns: 0,
      minTurns: cfg.minTurns,
      newSpendUsd: 0,
      geminiSpendUsd: 0,
      thirdPartySpendUsd: 0,
      minSpendUsd: cfg.minSpendUsd,
      minSpendUsd3p: cfg.minSpendUsd3p,
      earlyBoundaryKey: '',
      targetAccountId: target.accountId,
      targetMatchedBy: target.matchedBy,
      blockedByNearSwitch: target.blockedByNearSwitch,
      blockedByFixedAccount: target.blockedByFixedAccount || null,
      blockedByInactiveAccount: inactiveBlock,
    };
  }

  const activity = measureActivitySince(cacheDb, pricingState, {
    sinceMs,
    nowMs,
    accountId: target.accountId,
  });
  let totalNewTurns = activity.newTurns;
  let totalGeminiSpendUsd = activity.geminiSpendUsd || 0;
  let totalThirdPartySpendUsd = activity.thirdPartySpendUsd || 0;
  let totalNewSpendUsd = activity.newSpendUsd;
  if (hasSyncSchema(cacheDb)) {
    const remoteGem = queryRemoteQuotaSpend(cacheDb, pricingState, {
      accountId: target.accountId,
      pool: 'gemini',
      startExcl: sinceMs,
      endIncl: nowMs,
    });
    const remote3p = queryRemoteQuotaSpend(cacheDb, pricingState, {
      accountId: target.accountId,
      pool: '3p',
      startExcl: sinceMs,
      endIncl: nowMs,
    });
    totalNewTurns += remoteGem.turns + remote3p.turns;
    totalGeminiSpendUsd = Math.round((totalGeminiSpendUsd + remoteGem.exactSpendUsd) * 10000) / 10000;
    totalThirdPartySpendUsd = Math.round((totalThirdPartySpendUsd + remote3p.exactSpendUsd) * 10000) / 10000;
    totalNewSpendUsd = Math.round((totalNewSpendUsd + remoteGem.exactSpendUsd + remote3p.exactSpendUsd) * 10000) / 10000;
  }

  let reason = earlyReason || 'eligible';
  if (earlyBoundaryKey && earlyReason === 'cooldown') {
    reason = 'eligible_new_window';
  } else if (!earlyReason) {
    const effectiveMinTurns = Math.max(1, cfg.minTurns);
    const spendEligible =
      cfg.minSpendUsd === 0 && cfg.minSpendUsd3p === 0
        ? true
        : (cfg.minSpendUsd > 0 ? totalGeminiSpendUsd >= cfg.minSpendUsd : totalGeminiSpendUsd > 0) ||
          (cfg.minSpendUsd3p > 0 ? totalThirdPartySpendUsd >= cfg.minSpendUsd3p : totalThirdPartySpendUsd > 0);
    if (totalNewTurns < effectiveMinTurns) reason = 'below_min_turns';
    else if (!spendEligible) reason = 'below_min_spend';
  }

  return {
    eligible: reason === 'eligible' || reason === 'eligible_new_window',
    reason,
    pauseReason: pauseDrivenCooldown ? paused.reason || 'paused' : null,
    sinceMs,
    cooldownRemainingMs,
    nextAllowedAt: cooldownRemainingMs > 0 ? nextAllowedAt : null,
    newTurns: totalNewTurns,
    minTurns: cfg.minTurns,
    newSpendUsd: totalNewSpendUsd,
    geminiSpendUsd: totalGeminiSpendUsd,
    thirdPartySpendUsd: totalThirdPartySpendUsd,
    minSpendUsd: cfg.minSpendUsd,
    minSpendUsd3p: cfg.minSpendUsd3p,
    earlyBoundaryKey: reason === 'eligible_new_window' ? earlyBoundaryKey : '',
    targetAccountId: target.accountId,
    targetMatchedBy: target.matchedBy,
    blockedByNearSwitch: target.blockedByNearSwitch,
    blockedByFixedAccount: target.blockedByFixedAccount || null,
    blockedByInactiveAccount: inactiveBlock,
  };
}

/**
 * Persist parsed quota buckets into `quota_anchors` with high-precision protection and zero-delta dedup.
 */
export function applyParsedQuotaBuckets(
  cacheDb,
  pricingState,
  autoCfg,
  parsed,
  { nowMs = Date.now(), trigger = 'auto', forceAccountId = '', anchorSource = 'auto_agy_cli' } = {}
) {
  const cfg = sanitizeAutoQuotaConfig(autoCfg);
  const target = forceAccountId
    ? {
        accountId: forceAccountId,
        matchedBy: 'explicit',
        blockedByNearSwitch: false,
        blockedByFixedAccount: null,
        blockedByInactiveAccount: inspectTargetAccountAvailability(cacheDb, forceAccountId, {
          isFixedMode: false,
        }),
      }
    : resolveTargetAccount(cacheDb, cfg, { email: parsed.email || '', atMs: nowMs });

  // Unified final write guard: regardless of mode (fixed, timeline, email, or explicit forceAccountId),
  // NEVER write quota anchors into an archived or non-existent account.
  const inactiveBlockCode =
    target.blockedByInactiveAccount ||
    target.blockedByFixedAccount ||
    inspectTargetAccountAvailability(cacheDb, target.accountId, {
      isFixedMode: target.matchedBy === 'fixed',
    });
  if (inactiveBlockCode) {
    return {
      ok: true,
      accountId: target.accountId,
      matchedBy: target.matchedBy,
      skippedByNearSwitch: false,
      skippedByFixedAccount: target.blockedByFixedAccount || null,
      skippedByInactiveAccount: inactiveBlockCode,
      inserted: [],
      skipped: [{ reason: inactiveBlockCode }],
    };
  }

  if (trigger === 'auto' && target.blockedByNearSwitch) {
    return {
      ok: true,
      accountId: target.accountId,
      matchedBy: target.matchedBy,
      skippedByNearSwitch: true,
      inserted: [],
      skipped: [{ reason: 'near_switch' }],
    };
  }

  const allowedWindows = cfg.include5h ? new Set(['7d', '5h']) : new Set(['7d']);
  const currentStatus = getQuotaStatus(cacheDb, pricingState, { accountId: target.accountId }, nowMs);
  const summaryMap = new Map();
  for (const s of currentStatus.summaries || []) {
    summaryMap.set(`${s.pool}|${s.windowType}`, s);
  }

  const inserted = [];
  const skipped = [];
  const pendingWrites = [];

  for (const bucket of parsed.buckets || []) {
    if (!allowedWindows.has(bucket.windowType)) continue;

    // Guard 0: Skip unstarted 5h windows reporting 100% with no resetAt timestamp.
    if (bucket.windowType === '5h' && isIdleFullBucket(bucket)) {
      skipped.push({
        pool: bucket.pool,
        windowType: bucket.windowType,
        remainingPct: bucket.remainingPct,
        reason: 'idle_5h_full',
      });
      continue;
    }

    const sum = summaryMap.get(`${bucket.pool}|${bucket.windowType}`) || null;

    // Guard 0b: Skip unstarted 7d windows reporting 100% with no resetAt when already awaiting first activity
    // (either after natural expiry or an official global reset), so we don't prematurely lock a cycle start.
    if (
      bucket.windowType === '7d' &&
      isIdleFullBucket(bucket) &&
      sum?.cycleExpired &&
      sum?.cycleState === 'awaiting_activity'
    ) {
      skipped.push({
        pool: bucket.pool,
        windowType: bucket.windowType,
        remainingPct: bucket.remainingPct,
        reason: 'idle_7d_full',
      });
      continue;
    }

    const activeAnchors = Array.isArray(sum?.currentCycleAnchors) ? sum.currentCycleAnchors : [];
    const latest = !sum?.cycleExpired ? (sum?.latestAnchor || null) : null;

    // Guard 1: Never inject coarse integer (1.0%) auto anchors into a high-precision (0.01%) cycle.
    const hasHighPrecInCycle = activeAnchors.some((a) => Number(a.precisionStep ?? a.precision_step ?? 1) <= 0.01);
    if (bucket.precisionStep > 0.01 && hasHighPrecInCycle) {
      skipped.push({
        pool: bucket.pool,
        windowType: bucket.windowType,
        remainingPct: bucket.remainingPct,
        reason: 'coarse_precision_guard',
      });
      continue;
    }

    // Guard 2: Zero-delta dedup when remainingPct did not move and resetAt did not shift/learn.
    if (latest) {
      const pctDelta = Math.abs(bucket.remainingPct - Number(latest.remainingPct));
      const existingReset = sum?.cycleResetAt ?? latest.effectiveResetAt ?? latest.resetAt ?? null;
      const resetShifted =
        bucket.resetAt != null &&
        existingReset != null &&
        Math.abs(bucket.resetAt - existingReset) > 15 * 60_000;
      const resetLearned = bucket.resetAt != null && existingReset == null;
      const tol = Math.max(0.005, bucket.precisionStep * 0.5);
      if (pctDelta < tol && !resetShifted && !resetLearned) {
        skipped.push({
          pool: bucket.pool,
          windowType: bucket.windowType,
          remainingPct: bucket.remainingPct,
          reason: 'unchanged',
        });
        continue;
      }
    }

    const rawInputStr =
      bucket.precisionStep <= 0.01
        ? bucket.remainingPct.toFixed(2)
        : bucket.precisionStep <= 0.1
          ? bucket.remainingPct.toFixed(1)
          : String(Math.round(bucket.remainingPct));
    pendingWrites.push({
      bucket,
      basePayload: {
        accountId: target.accountId,
        pool: bucket.pool,
        windowType: bucket.windowType,
        remainingPct: bucket.remainingPct,
        rawInput: rawInputStr,
        precisionStep: bucket.precisionStep,
        capturedAt: nowMs,
        resetAt: bucket.resetAt,
        resetPrecisionMs: bucket.resetPrecisionMs,
        anchorSource: anchorSource || 'auto_agy_cli',
        note: '',
        requireActiveAccount: true,
      },
    });
  }

  if (pendingWrites.length > 0) {
    const isFixedMode = !forceAccountId && cfg.accountMode === 'fixed';
    const mapInactiveCode = (errCode) => {
      if (errCode === 'ACCOUNT_ARCHIVED') {
        return isFixedMode ? 'fixed_account_archived' : 'target_account_archived';
      }
      if (errCode === 'ACCOUNT_MISSING') {
        return isFixedMode ? 'fixed_account_missing' : 'target_account_missing';
      }
      return null;
    };

    // Short write-only transaction around active-account recheck + INSERT batch
    // (never holds write lock during preceding getQuotaStatus recomputation).
    let txMode = 'none';
    try {
      cacheDb.exec('BEGIN IMMEDIATE');
      txMode = 'tx';
    } catch {
      try {
        cacheDb.exec('SAVEPOINT agy_auto_quota_write');
        txMode = 'sp';
      } catch {
        txMode = 'none';
      }
    }

    const commitTx = () => {
      if (txMode === 'tx') cacheDb.exec('COMMIT');
      else if (txMode === 'sp') cacheDb.exec('RELEASE SAVEPOINT agy_auto_quota_write');
    };
    const rollbackTx = () => {
      try {
        if (txMode === 'tx') cacheDb.exec('ROLLBACK');
        else if (txMode === 'sp') {
          cacheDb.exec('ROLLBACK TO SAVEPOINT agy_auto_quota_write');
          cacheDb.exec('RELEASE SAVEPOINT agy_auto_quota_write');
        }
      } catch {
        // ignore rollback error
      }
    };

    const txInactiveBlock = inspectTargetAccountAvailability(cacheDb, target.accountId, { isFixedMode });
    if (txInactiveBlock) {
      rollbackTx();
      return {
        ok: true,
        accountId: target.accountId,
        matchedBy: target.matchedBy,
        skippedByNearSwitch: false,
        skippedByFixedAccount: isFixedMode ? txInactiveBlock : null,
        skippedByInactiveAccount: txInactiveBlock,
        inserted: [],
        skipped: [...skipped, { reason: txInactiveBlock }],
      };
    }

    let abortedInactiveCode = null;
    try {
      for (const { bucket, basePayload } of pendingWrites) {
        let anchorId;
        try {
          anchorId = addQuotaAnchor(cacheDb, basePayload, nowMs);
        } catch (err1) {
          const inactive1 = mapInactiveCode(err1?.code);
          if (inactive1) {
            abortedInactiveCode = inactive1;
            break;
          }
          // Fallback: if clock skew puts resetAt slightly outside window bounds, still persist remainingPct.
          if (basePayload.resetAt != null) {
            try {
              anchorId = addQuotaAnchor(
                cacheDb,
                { ...basePayload, resetAt: null, resetPrecisionMs: null },
                nowMs
              );
            } catch (err2) {
              const inactive2 = mapInactiveCode(err2?.code);
              if (inactive2) {
                abortedInactiveCode = inactive2;
                break;
              }
              skipped.push({
                pool: bucket.pool,
                windowType: bucket.windowType,
                remainingPct: bucket.remainingPct,
                reason: 'insert_failed',
                error: String(err2?.message || err2 || '').slice(0, 120),
              });
              continue;
            }
          } else {
            skipped.push({
              pool: bucket.pool,
              windowType: bucket.windowType,
              remainingPct: bucket.remainingPct,
              reason: 'insert_failed',
            });
            continue;
          }
        }

        inserted.push({
          id: anchorId,
          pool: bucket.pool,
          windowType: bucket.windowType,
          remainingPct: bucket.remainingPct,
          precisionStep: bucket.precisionStep,
          resetAt: bucket.resetAt,
        });
      }

      if (abortedInactiveCode) {
        rollbackTx();
        return {
          ok: true,
          accountId: target.accountId,
          matchedBy: target.matchedBy,
          skippedByNearSwitch: false,
          skippedByFixedAccount: isFixedMode ? abortedInactiveCode : null,
          skippedByInactiveAccount: abortedInactiveCode,
          inserted: [],
          skipped: [...skipped, { reason: abortedInactiveCode }],
        };
      }

      commitTx();
    } catch (txErr) {
      rollbackTx();
      throw txErr;
    }
  }

  return {
    ok: true,
    accountId: target.accountId,
    matchedBy: target.matchedBy,
    skippedByNearSwitch: false,
    inserted,
    skipped,
  };
}

// =========================================================================
// Persistent State & Single-Flight Manager
// =========================================================================

function buildSuggestedAccountNameFromEmail(email, existingNamesLower = new Set()) {
  const localRaw = String(email || '').split('@')[0] || '';
  const withoutPlus = localRaw.split('+')[0] || localRaw;
  const cleaned = withoutPlus.replace(/[^a-zA-Z0-9._-]+/g, ' ').trim();
  if (!cleaned) return 'CLI Account';
  const base = (cleaned.charAt(0).toUpperCase() + cleaned.slice(1)).slice(0, 32);
  if (!existingNamesLower.has(base.toLowerCase())) return base;
  for (let i = 2; i <= 20; i++) {
    const cand = `${base.slice(0, 28)} ${i}`;
    if (!existingNamesLower.has(cand.toLowerCase())) return cand;
  }
  return base;
}

function readStateFile(statePath) {
  try {
    if (!existsSync(statePath)) return {};
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function createAutoQuotaManager({
  dataDir,
  readOnly = false,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  execFileFn = execFileAsync,
  fileExistsFn = isExecutableFile,
  ptyRunnerFn = null,
  allowOnDemandProbe = true,
  onSyncActivity = null,
} = {}) {
  const statePath = path.join(dataDir, STATE_FILENAME);
  let state = readStateFile(statePath);
  let inFlight = null;
  let lastProbeCache = null;
  let lastProbeAt = 0;
  let probeInFlight = null;
  let probeInFlightKey = '';
  let identityProbeInFlight = null;
  let authOpLockHeld = false;
  let authOpLockToken = null;
  let pendingTrailingWatcher = null;
  let syncActivityHandler = typeof onSyncActivity === 'function' ? onSyncActivity : null;

  function notifySyncActivity(phase, info = {}) {
    if (typeof syncActivityHandler === 'function') {
      try {
        syncActivityHandler(phase, info);
      } catch {
        // ignore listener errors
      }
    }
  }

  function setOnSyncActivity(fn) {
    syncActivityHandler = typeof fn === 'function' ? fn : null;
  }

  async function acquireAuthOpLock() {
    while (authOpLockHeld) {
      await new Promise((r) => setTimeout(r, 80));
    }
    authOpLockHeld = true;
    const token = Symbol('authOpLock');
    authOpLockToken = token;
    // Wait for any in-flight sync/probe to drain before mutating CLI auth state
    while (inFlight) {
      try {
        await inFlight;
      } catch {
        // ignore
      }
    }
    while (probeInFlight) {
      try {
        await probeInFlight;
      } catch {
        // ignore
      }
    }
    while (identityProbeInFlight) {
      try {
        await identityProbeInFlight;
      } catch {
        // ignore
      }
    }
    notifySyncActivity('auth_op_start', {});
    return ({ discardPending = false } = {}) => {
      if (authOpLockToken === token) {
        authOpLockHeld = false;
        authOpLockToken = null;
        notifySyncActivity('auth_op_end', { discardPending });
      }
    };
  }

  function isAuthOpLocked() {
    return authOpLockHeld;
  }

  function persistState(patch) {
    state = { ...state, ...patch };
    if (!readOnly) {
      try {
        writeJsonAtomic(statePath, state, true);
      } catch {
        // Ignore persistence errors if dataDir is unavailable
      }
    }
    return state;
  }

  function stampPauseCooldown(accountIds, reason, atMs, { updateStatus = false, clearErrors = false } = {}) {
    if (readOnly) return;
    const ts = Number.isFinite(Number(atMs)) && Number(atMs) > 0 ? Math.round(Number(atMs)) : Date.now();
    const ids = (Array.isArray(accountIds) ? accountIds : [accountIds])
      .map((id) => String(id || '').trim())
      .filter(Boolean);
    if (ids.length === 0) return;
    const nextPaused = buildLastPausedByAccountMap(state);
    for (const id of ids) {
      nextPaused[id] = { at: ts, reason: String(reason || '') };
    }
    const nextStatusPatch = updateStatus
      ? { lastStatus: String(reason || 'paused') }
      : clearErrors && state.lastStatus === 'error'
        ? { lastStatus: 'unchanged' }
        : {};
    persistState({
      lastPausedAtByAccount: nextPaused,
      ...nextStatusPatch,
      ...(clearErrors
        ? {
            consecutiveFailures: 0,
            lastErrorCode: '',
            lastError: '',
          }
        : {}),
    });
  }

  function clearPauseCooldown({ accountIds = [], accountId = '', reason = '', clearAllMatchingReason = false } = {}) {
    if (readOnly) return false;
    const nextPaused = buildLastPausedByAccountMap(state);
    let changed = false;
    const targets = [
      ...(Array.isArray(accountIds) ? accountIds : []),
      ...(accountId ? [accountId] : []),
    ]
      .map((id) => String(id || '').trim())
      .filter(Boolean);
    for (const id of targets) {
      if (Object.prototype.hasOwnProperty.call(nextPaused, id)) {
        delete nextPaused[id];
        changed = true;
      }
    }
    if (clearAllMatchingReason && reason) {
      for (const [k, v] of Object.entries(nextPaused)) {
        if (v?.reason === reason) {
          delete nextPaused[k];
          changed = true;
        }
      }
    }
    if (changed) {
      persistState({ lastPausedAtByAccount: nextPaused });
    }
    return changed;
  }

  async function probe(autoCfg, { force = false } = {}) {
    const cfg = sanitizeAutoQuotaConfig(autoCfg);
    const nowMs = Date.now();
    if (!force && lastProbeCache && lastProbeCache.cliPathInput === cfg.cliPath && nowMs - lastProbeAt < 60_000) {
      return lastProbeCache.result;
    }
    if (!force && probeInFlight && probeInFlightKey === cfg.cliPath) {
      return probeInFlight;
    }
    const run = probeAgyCli({
      cliPath: cfg.cliPath,
      env,
      platform,
      homeDir,
      fileExistsFn,
      execFileFn,
    })
      .then((res) => {
        const doneAt = Date.now();
        lastProbeCache = { cliPathInput: cfg.cliPath, result: res };
        lastProbeAt = doneAt;
        if (res.installed && res.version) {
          persistState({
            detectedCliPath: res.cliPath,
            detectedCliVersion: res.version,
            lastProbeAt: doneAt,
          });
        }
        return res;
      })
      .finally(() => {
        if (probeInFlight === run) {
          probeInFlight = null;
          probeInFlightKey = '';
        }
      });
    probeInFlight = run;
    probeInFlightKey = cfg.cliPath;
    return run;
  }

  async function getStatus(cacheDb, pricingState, autoCfg, { forceProbe = false, readOnly: reqReadOnly = false } = {}) {
    const cfg = sanitizeAutoQuotaConfig(autoCfg);
    const nowMs = Date.now();
    const effReadOnly = Boolean(readOnly || reqReadOnly);
    let cli = null;
    if (effReadOnly) {
      if (lastProbeCache && lastProbeCache.cliPathInput === cfg.cliPath) {
        cli = lastProbeCache.result;
      } else if (state.detectedCliPath) {
        cli = {
          installed: true,
          cliPath: state.detectedCliPath,
          version: state.detectedCliVersion || '',
          cached: true,
        };
      }
    } else if (cfg.enabled || forceProbe) {
      cli = await probe(cfg, { force: forceProbe });
    }
    const gate = evaluateAutoQuotaGate(cacheDb, pricingState, cfg, state, nowMs);
    const normalizedStatus = state.lastStatus === 'mismatch' ? 'idle' : (state.lastStatus || 'idle');
    const normalizedErrCode = state.lastErrorCode === 'suspected_account_mismatch' ? '' : (state.lastErrorCode || '');
    return {
      config: cfg,
      platform,
      installGuidance: getInstallGuidance(platform),
      cli,
      gate,
      syncing: Boolean(inFlight),
      lastAttemptAt: state.lastAttemptAt || null,
      lastSyncAt: state.lastSyncAt || null,
      lastSyncAtByAccount: buildLastSyncByAccountMap(state),
      lastPausedAtByAccount: buildLastPausedByAccountMap(state),
      lastStatus: normalizedStatus, // 'idle' | 'synced' | 'unchanged' | 'error'
      lastErrorCode: normalizedErrCode,
      lastError: state.lastError || '',
      consecutiveFailures: Number(state.consecutiveFailures || 0),
      lastSummary: Array.isArray(state.lastSummary) ? state.lastSummary : [],
      lastAccountId: state.lastAccountId || null,
      lastTrigger: state.lastTrigger || '',
    };
  }

  async function syncNow(
    cacheDb,
    pricingState,
    autoCfg,
    {
      trigger = 'manual',
      accountId = '',
      forceIdentityProbe = false,
      wizardCompletedAtMs = null,
      verifiedEmail = '',
      watcherEventAtMs = null,
      earlyBoundaryKey = '',
    } = {}
  ) {
    if (readOnly) {
      return { ok: false, code: 'read_only', error: 'Auto quota sync is disabled in read-only mode' };
    }
    const authSync = AUTH_SYNC_TRIGGERS.has(trigger);
    if (authOpLockHeld && !authSync) {
      return {
        ok: false,
        code: 'auth_op_in_progress',
        error: 'CLI login/switch operation is currently in progress',
      };
    }
    while (inFlight) {
      if (trigger === 'watcher_event') {
        // Never return a stale pre-switch in-flight result to a watcher event: coalesce into 1 trailing re-sync.
        pendingTrailingWatcher = {
          cacheDb,
          pricingState,
          autoCfg,
          watcherEventAtMs,
          forceIdentityProbe: Boolean(forceIdentityProbe),
        };
        await inFlight;
        if (!pendingTrailingWatcher) {
          continue;
        }
        const nextReq = pendingTrailingWatcher;
        pendingTrailingWatcher = null;
        return syncNow(nextReq.cacheDb, nextReq.pricingState, nextReq.autoCfg, {
          trigger: 'watcher_event',
          watcherEventAtMs: nextReq.watcherEventAtMs ?? null,
          forceIdentityProbe: nextReq.forceIdentityProbe,
        });
      }
      const existing = await inFlight;
      if (authSync) {
        // A pre-switch sample cannot satisfy a post-switch sync.
        continue;
      }
      if (!(trigger === 'manual' && existing?.code === 'near_switch')) {
        return existing;
      }
    }

    const cfg = sanitizeAutoQuotaConfig(autoCfg);
    const runPromise = (async () => {
      notifySyncActivity('sync_start', { trigger });
      const attemptStartedAt = Date.now();
      const explicitManualAcc = trigger === 'manual' ? accountId : '';
      // Record a verified CLI-only switch before sampling the generation. A switch already
      // recorded by the caller needs no second entry. Concurrent changes still invalidate the probe.
      let authSwitchId = null;
      const authEmail = authSync ? normalizeExternalEmail(verifiedEmail) : '';
      if (authEmail && cfg.accountMode !== 'fixed' && hasAccountSchema(cacheDb)) {
        const owner = findAccountByEmail(cacheDb, authEmail);
        const active = resolveActiveAccountAt(cacheDb, { source: 'cli', atMs: attemptStartedAt });
        if (
          owner && owner.archivedAt == null && active.accountId !== owner.id &&
          loadAccountsSettings(dataDir).autoApplyEmailSwitch
        ) {
          const { switchEntry } = addAccountSwitch(cacheDb, {
            accountId: owner.id,
            source: 'cli',
            effectiveFromMs: wizardCompletedAtMs ?? attemptStartedAt,
            origin: 'auto_email',
            undoSnapshot: { prevActiveCliAccountId: active.accountId },
          });
          authSwitchId = switchEntry.id;
        }
      }
      const gateTargetAccId = resolveTargetAccount(cacheDb, cfg, { atMs: attemptStartedAt }).accountId;
      if (earlyBoundaryKey && gateTargetAccId) {
        const prevMap =
          state.lastEarlyBoundaryAttemptByAccount && typeof state.lastEarlyBoundaryAttemptByAccount === 'object'
            ? { ...state.lastEarlyBoundaryAttemptByAccount }
            : {};
        const parts = String(earlyBoundaryKey).split('|');
        if (parts.length === 3) {
          const pwKey = `${parts[0]}|${parts[1]}`;
          const startMs = Math.round(Number(parts[2] || 0));
          const curAccEntry =
            prevMap[gateTargetAccId] && typeof prevMap[gateTargetAccId] === 'object'
              ? { ...prevMap[gateTargetAccId] }
              : {};
          if (startMs > 0) curAccEntry[pwKey] = startMs;
          prevMap[gateTargetAccId] = curAccEntry;
        } else {
          prevMap[gateTargetAccId] = String(earlyBoundaryKey);
        }
        persistState({ lastEarlyBoundaryAttemptByAccount: prevMap });
      }
      const buildInactivePauseResult = (blockCode, { targetAccountId, matchedBy, layer = null } = {}) => {
        const blockMsg = inactiveTargetAccountMessage(blockCode);
        persistState({
          lastStatus: 'paused',
          lastErrorCode: blockCode,
          lastError: blockMsg,
          lastAccountId: targetAccountId || null,
        });
        return {
          ok: true,
          code: blockCode,
          status: blockCode,
          paused: true,
          pauseAnchorWrite: true,
          ...(layer ? { layer } : {}),
          accountId: targetAccountId || null,
          matchedBy: matchedBy || 'target',
          inserted: [],
          skipped: [{ reason: blockCode }],
          summary: [],
          syncedAt: null,
          error: blockMsg,
        };
      };

      // Pre-flight check BEFORE spawning CLI/PTY:
      // - Explicit API accountId: pause immediately if archived or missing
      // - Fixed mode: pause immediately if fixed target is archived or missing
      // - Timeline background auto-sync: pause immediately if current CLI timeline account is archived/missing
      //   (Manual timeline sync still probes so a fresh active email can auto-switch, while the unified final
      //    write check in applyParsedQuotaBuckets blocks any write to an archived/missing account.)
      if (hasAccountSchema(cacheDb)) {
        if (explicitManualAcc) {
          const explicitBlock = inspectTargetAccountAvailability(cacheDb, explicitManualAcc, {
            isFixedMode: false,
          });
          if (explicitBlock) {
            return buildInactivePauseResult(explicitBlock, {
              targetAccountId: explicitManualAcc,
              matchedBy: 'explicit',
            });
          }
        } else if (cfg.accountMode === 'fixed' || trigger === 'auto') {
          const preTarget = resolveTargetAccount(cacheDb, cfg, { atMs: attemptStartedAt });
          const preBlock = preTarget.blockedByInactiveAccount || preTarget.blockedByFixedAccount;
          if (preBlock) {
            return buildInactivePauseResult(preBlock, {
              targetAccountId: preTarget.accountId,
              matchedBy: preTarget.matchedBy,
            });
          }
        }
      }

      // Capture pre-probe switch generation (Codex P0-4): if an account switch occurs while
      // the async PTY/CLI probe is in flight, discard the observation rather than attributing
      // Account A's quota to Account B.
      const preProbeSwitchGen = hasAccountSchema(cacheDb) ? getSwitchGeneration(cacheDb) : null;
      persistState({ lastAttemptAt: attemptStartedAt, lastTrigger: trigger });

      const preStatusCheck =
        !explicitManualAcc && !authEmail
          ? await fetchAgyLoginStatusEmail({
              cliPath: cfg.cliPath,
              env,
              platform,
              homeDir,
              fileExistsFn,
              execFileFn,
            })
          : null;
      const preStatusEmail = preStatusCheck?.ok && preStatusCheck.signedIn ? preStatusCheck.email : '';
      const knownIdentityEmail = preStatusEmail || authEmail;
      const preStatusAcc =
        knownIdentityEmail && hasAccountSchema(cacheDb) ? findAccountByEmail(cacheDb, knownIdentityEmail) : null;
      const preStatusKnownWithTier = Boolean(
        preStatusAcc && !preStatusAcc.archivedAt && preStatusAcc.tier && preStatusAcc.tier !== 'unknown'
      );

      const hasPtyRunner = hasStatusLinePtyRunner({ platform, env, fileExistsFn, ptyRunnerFn });
      const skipPtyForKnownAccount = preStatusKnownWithTier && !forceIdentityProbe;
      const usePtyPrimary =
        !skipPtyForKnownAccount &&
        (authSync || Boolean(forceIdentityProbe)) &&
        allowOnDemandProbe &&
        hasPtyRunner &&
        !explicitManualAcc;

      let raw = null;
      let parsed = null;
      let probeEmail = '';
      let probePlanTier = '';
      let probePrimaryFresh = false;
      let probePrimaryCapturedAt = null;
      let usageSampleAt = null;

      if (usePtyPrimary) {
        const probePrimary = await probeIdentityOnDemand({
          dataDir,
          force: trigger === 'manual' || Boolean(forceIdentityProbe) || authSync || trigger === 'watcher_event',
          reason:
            authSync
              ? `${trigger}_sync`
              : trigger === 'watcher_event'
                ? 'watcher_event_sync'
                : trigger === 'manual'
                  ? 'manual_pty_sync'
                  : 'pty_primary_sync',
          cliPath: cfg.cliPath,
          env,
          platform,
          homeDir,
          fileExistsFn,
          execFileFn,
          ptyRunnerFn,
        });
        if (probePrimary.ok) {
          probePrimaryFresh = !probePrimary.cached;
          probeEmail = probePrimary.email || '';
          probePlanTier = probePrimary.plan_tier || '';
          probePrimaryCapturedAt =
            Number.isFinite(Number(probePrimary.capturedAt)) && Number(probePrimary.capturedAt) > 0
              ? Math.round(Number(probePrimary.capturedAt))
              : null;
          if (probePrimary.cached) {
            // A cached PTY snapshot is display-only: it must NEVER write quota anchors,
            // NEVER auto-switch accounts in account_switches, and NEVER mutate pending proposals.
            // Any account switch or anchor write requires a fresh identity + quota sample.
            const explicitManualAccEarly = trigger === 'manual' ? accountId : '';
            const cachedCheckNowMs = Date.now();
            const accSnap = hasAccountSchema(cacheDb) ? listAccountsState(cacheDb, cachedCheckNowMs) : null;
            const skipAccId =
              explicitManualAccEarly ||
              (cfg.accountMode === 'fixed' && cfg.accountId
                ? cfg.accountId
                : accSnap?.activeBySource?.cli || DEFAULT_ACCOUNT_ID);
            return {
              ok: true,
              code: 'cached_skipped',
              status: 'unchanged',
              layer: 'statusline_pty',
              accountId: skipAccId,
              matchedBy: 'cached_pty',
              inserted: [],
              skipped: [{ reason: 'cached_pty_snapshot' }],
              summary: [],
              syncedAt: null,
            };
          }
          if (Array.isArray(probePrimary.quota) && probePrimary.quota.length > 0) {
            raw = { ok: true, cliPath: cfg.cliPath || state.detectedCliPath || '' };
            parsed = {
              ok: true,
              layer: 'statusline_pty',
              email: probeEmail,
              buckets: probePrimary.quota,
            };
          }
        }
      }

      let bracketedStatusEmail = '';
      if (!parsed) {
        raw = await fetchAgyUsageRaw({
          cliPath: cfg.cliPath,
          env,
          platform,
          homeDir,
          fileExistsFn,
          execFileFn,
          allowLegacyFallback: trigger === 'manual',
        });
        if (!raw.ok) {
          persistState({
            lastStatus: 'error',
            lastErrorCode: raw.code,
            lastError: raw.error,
            consecutiveFailures: Number(state.consecutiveFailures || 0) + 1,
          });
          return { ok: false, code: raw.code, error: raw.error };
        }

        usageSampleAt = Date.now();
        parsed = parseAgyUsageOutput(raw.stdout, raw.stderr, usageSampleAt);
        if (!parsed.ok) {
          persistState({
            lastStatus: 'error',
            lastErrorCode: parsed.code,
            lastError: parsed.error,
            consecutiveFailures: Number(state.consecutiveFailures || 0) + 1,
          });
          return { ok: false, code: parsed.code, error: parsed.error };
        }

        // Bracketed zero-PTY identity verification: confirm `agy login --status` email remained
        // identical across the `usage --json` call so buckets and email strictly belong to the same account.
        if (preStatusEmail && !parsed.email && !authEmail && !explicitManualAcc) {
          const postStatusCheck = await fetchAgyLoginStatusEmail({
            cliPath: cfg.cliPath,
            env,
            platform,
            homeDir,
            fileExistsFn,
            execFileFn,
          });
          if (postStatusCheck?.ok) {
            if (postStatusCheck.signedIn && postStatusCheck.email === preStatusEmail) {
              bracketedStatusEmail = preStatusEmail;
            } else {
              return {
                ok: true,
                code: trigger === 'auto' ? 'near_switch' : 'probe_switch_race',
                status: 'unchanged',
                layer: parsed?.layer || 'usage_json',
                accountId: '',
                matchedBy: 'login_status_race_discarded',
                inserted: [],
                skipped: [{ reason: 'probe_switch_race' }],
                summary: [],
                syncedAt: null,
              };
            }
          }
        }
      }

      let detection = null;
      let detectedForceAcc = explicitManualAcc;
      let autoBoundIdentity = null;

      const postFetchNowMs = Date.now();
      if (preProbeSwitchGen && !explicitManualAcc && hasAccountSchema(cacheDb)) {
        const postProbeSwitchGen = getSwitchGeneration(cacheDb);
        if (
          postProbeSwitchGen.count !== preProbeSwitchGen.count ||
          postProbeSwitchGen.maxId !== preProbeSwitchGen.maxId
        ) {
          return {
            ok: true,
            code: trigger === 'auto' ? 'near_switch' : 'probe_switch_race',
            status: 'unchanged',
            layer: parsed?.layer || 'statusline_pty',
            accountId: '',
            matchedBy: 'switch_race_discarded',
            inserted: [],
            skipped: [{ reason: 'probe_switch_race' }],
            summary: [],
            syncedAt: null,
          };
        }
      }
      const accStateNow = hasAccountSchema(cacheDb) ? listAccountsState(cacheDb, postFetchNowMs) : null;
      const targetCliId =
        explicitManualAcc ||
        (cfg.accountMode === 'fixed' && cfg.accountId ? cfg.accountId : accStateNow?.activeBySource?.cli || DEFAULT_ACCOUNT_ID);
      const targetAccObj = accStateNow?.accounts?.find((a) => a.id === targetCliId) || null;

      const liveCliEmail = parsed.layer !== 'statusline_pty' && Boolean(parsed.email);
      let email = '';
      let planTier = '';
      let emailFromLiveOrFreshProbe = false;
      // Always keep detection buckets & observedAt strictly paired with the exact same sample that
      // produced `email` (never splice a PTY probe email onto buckets from an earlier `usage --json` call).
      let detectionBuckets = Array.isArray(parsed.buckets) ? parsed.buckets : [];
      let detectionObservedAt =
        parsed.layer === 'statusline_pty' && probePrimaryFresh && probePrimaryCapturedAt
          ? probePrimaryCapturedAt
          : usageSampleAt || postFetchNowMs;
      if (probePrimaryFresh && probeEmail) {
        email = normalizeExternalEmail(probeEmail);
        planTier = probePlanTier || '';
        emailFromLiveOrFreshProbe = Boolean(email);
        if (parsed.layer !== 'statusline_pty') {
          const parsedEmailNorm = liveCliEmail ? normalizeExternalEmail(parsed.email) : '';
          if (parsedEmailNorm && parsedEmailNorm === email) {
            // `usage --json` itself returned a complete sample carrying the EXACT SAME matching email:
            // keep its same-sample quota buckets intact.
            detectionBuckets = Array.isArray(parsed.buckets) ? parsed.buckets : [];
            detectionObservedAt = usageSampleAt || postFetchNowMs;
          } else {
            // probePrimary returned identity ONLY without quota, and `usage --json` had no email or a different email.
            // Never mix identity from probePrimary with buckets from a separate unverified sample.
            detectionBuckets = [];
            detectionObservedAt = probePrimaryCapturedAt || postFetchNowMs;
            parsed = { ...parsed, email, buckets: [], layer: 'statusline_pty' };
          }
        }
      } else if (liveCliEmail || authEmail || bracketedStatusEmail) {
        // A locked or bracketed `agy login --status` check takes precedence over stale bridge snapshots.
        email = normalizeExternalEmail(parsed.email || authEmail || bracketedStatusEmail);
        planTier = '';
        emailFromLiveOrFreshProbe = Boolean(email);
      } else {
        const identitySnap =
          !probeEmail ? getLatestIdentitySnapshot(dataDir, BRIDGE_DEFAULT_MAX_AGE_MS, postFetchNowMs) : null;
        email = normalizeExternalEmail(probeEmail || identitySnap?.email || '');
        planTier = probePlanTier || identitySnap?.plan_tier || '';
        emailFromLiveOrFreshProbe = false;
      }

      const applyFreshProbeBundle = (probe) => {
        const bundleNowMs = Date.now();
        email = normalizeExternalEmail(probe.email || '');
        // Never inherit a previous cached account's planTier when the fresh probe omits plan_tier.
        planTier = probe.plan_tier || '';
        emailFromLiveOrFreshProbe = Boolean(email);
        const probeBuckets = Array.isArray(probe.quota) && probe.quota.length > 0 ? probe.quota : [];
        const probeObservedAt =
          Number.isFinite(Number(probe.capturedAt)) && Number(probe.capturedAt) > 0
            ? Math.round(Number(probe.capturedAt))
            : bundleNowMs;
        detectionBuckets = probeBuckets;
        detectionObservedAt = probeObservedAt;
        // Replace `parsed.buckets` atomically even when probeBuckets is empty so direct anchor writes
        // can NEVER persist buckets from a separate earlier `usage --json` sample under the new identity.
        parsed = { ...parsed, email, buckets: probeBuckets, layer: 'statusline_pty' };
      };

      // If user explicitly runs manual sync and the target account has no bound email yet,
      // opportunistically run on-demand PTY identity probe to auto-identify & bind it.
      if (
        trigger === 'manual' &&
        !usePtyPrimary &&
        !emailFromLiveOrFreshProbe &&
        targetAccObj &&
        !targetAccObj.externalEmail &&
        allowOnDemandProbe &&
        hasPtyRunner
      ) {
        const probeManual = await probeIdentityOnDemand({
          dataDir,
          force: true,
          reason: 'manual_identity_bind',
          cliPath: cfg.cliPath,
          env,
          platform,
          homeDir,
          fileExistsFn,
          execFileFn,
          ptyRunnerFn,
        });
        if (probeManual.ok && !probeManual.cached && (probeManual.email || probeManual.plan_tier)) {
          applyFreshProbeBundle(probeManual);
        }
      }

      if (!explicitManualAcc && cfg.accountMode !== 'fixed') {
        // P1 #1 guard: when identity came only from a cached/bridge snapshot (not the live usage fetch),
        // evaluate fresh quota buckets via S2 FIRST so a stale cached A email cannot hide a fresh switch to B!
        if (!emailFromLiveOrFreshProbe && email) {
          const s2EvalNowMs = Math.max(detectionObservedAt, Date.now());
          const s2Check = evaluateAccountSwitchDetection(cacheDb, pricingState, {
            dataDir,
            buckets: parsed.buckets,
            email: '',
            planTier: '',
            observedAtMs: detectionObservedAt,
            readOnly: true,
            nowMs: s2EvalNowMs,
          });
          if (s2Check.shouldProbeIdentity) {
            // Contradiction between fresh buckets and cached identity: drop stale email and force fresh PTY probe!
            email = '';
            planTier = '';
            if (allowOnDemandProbe && hasPtyRunner) {
              const freshProbe = await probeIdentityOnDemand({
                dataDir,
                force: true,
                reason: s2Check.action === 'idle_uncertain' ? 'idle_uncertain' : 's2_cache_contradiction',
                cliPath: cfg.cliPath,
                env,
                platform,
                homeDir,
                fileExistsFn,
                execFileFn,
                ptyRunnerFn,
              });
              if (freshProbe.ok && !freshProbe.cached && (freshProbe.email || freshProbe.plan_tier)) {
                applyFreshProbeBundle(freshProbe);
              }
            }
          }
        }

        // Probe-first evaluation order (prevents fingerprint_high auto-apply from committing BEFORE
        // an available on-demand PTY identity probe gets a chance to fetch authoritative email):
        const resolvedAnchorSource = parsed.layer === 'statusline_pty' ? 'auto_statusline' : 'auto_agy_cli';
        if (!emailFromLiveOrFreshProbe && allowOnDemandProbe && hasPtyRunner) {
          const preEvalNowMs = Math.max(detectionObservedAt, Date.now());
          const preCheck = evaluateAccountSwitchDetection(cacheDb, pricingState, {
            dataDir,
            buckets: detectionBuckets,
            email: '',
            planTier: '',
            observedAtMs: detectionObservedAt,
            wizardCompletedAtMs,
            watcherEventAtMs,
            anchorSource: resolvedAnchorSource,
            readOnly: true,
            nowMs: preEvalNowMs,
          });
          if (preCheck.shouldProbeIdentity) {
            const probeRes = await probeIdentityOnDemand({
              dataDir,
              force: true,
              reason: preCheck.action === 'idle_uncertain' ? 'idle_uncertain' : 's2_anomaly',
              cliPath: cfg.cliPath,
              env,
              platform,
              homeDir,
              fileExistsFn,
              execFileFn,
              ptyRunnerFn,
            });
            if (probeRes.ok && !probeRes.cached && (probeRes.email || probeRes.plan_tier)) {
              applyFreshProbeBundle(probeRes);
            }
          }
        }

        const finalAnchorSource = parsed.layer === 'statusline_pty' ? 'auto_statusline' : 'auto_agy_cli';
        const evalNowMs = Math.max(detectionObservedAt, Date.now());
        detection = evaluateAccountSwitchDetection(cacheDb, pricingState, {
          dataDir,
          buckets: detectionBuckets,
          email: emailFromLiveOrFreshProbe ? email : '',
          planTier: emailFromLiveOrFreshProbe ? planTier : '',
          observedAtMs: detectionObservedAt,
          wizardCompletedAtMs,
          watcherEventAtMs,
          anchorSource: finalAnchorSource,
          readOnly,
          nowMs: evalNowMs,
        });

        if (detection.pauseAnchorWrite) {
          const pauseCode = detection.action === 'idle_uncertain' ? 'idle_uncertain' : 'pending_switch';
          // Stamp per-account pause cooldown on the exact account evaluateAutoQuotaGate resolves so
          // background polling obeys `intervalMinutes` instead of spin-looping every frontend refresh,
          // without mutating `lastSyncAt` / `lastSyncAtByAccount`. Also clear prior transient CLI
          // failure counters since the CLI call & parse succeeded.
          stampPauseCooldown([gateTargetAccId || targetCliId], pauseCode, attemptStartedAt, {
            updateStatus: true,
            clearErrors: true,
          });
          return {
            ok: true,
            code: pauseCode,
            status: pauseCode,
            pauseAnchorWrite: true,
            layer: parsed.layer,
            accountId: detection.accountId,
            matchedBy: detection.step1?.origin || 'detector',
            proposal: detection.proposal || null,
            detection,
            inserted: [],
            skipped: [{ reason: pauseCode }],
            summary: [],
            syncedAt: null,
          };
        }

        if (detection.level === 'A' && detection.accountId) {
          detectedForceAcc = detection.accountId;
        }
      }

      // Auto-bind unbound email & backfill tier ONLY from live fetch or fresh probe
      // (never persist a stale cached identity snapshot as a permanent account binding)
      // and ONLY after S2 switch detection has cleared contradictions.
      if (!readOnly && hasAccountSchema(cacheDb) && email && emailFromLiveOrFreshProbe) {
        const bindNowMs = Math.max(detectionObservedAt, Date.now());
        const latestAccState = listAccountsState(cacheDb, bindNowMs);
        const bindAccId = detectedForceAcc || targetCliId;
        const bindAccObj = latestAccState?.accounts?.find((a) => a.id === bindAccId) || targetAccObj;
        const existingOwner = findAccountByEmail(cacheDb, email);
        const mappedTier = mapPlanTierString(planTier);
        if (!existingOwner && bindAccObj && bindAccObj.archivedAt == null && !bindAccObj.externalEmail) {
          const isSingleAcc = !latestAccState?.multiAccountActive;
          if (isSingleAcc || trigger === 'manual') {
            const shouldSetTier = mappedTier !== 'unknown' && (!bindAccObj.tier || bindAccObj.tier === 'unknown');
            try {
              updateAccount(
                cacheDb,
                {
                  id: bindAccObj.id,
                  externalEmail: email,
                  ...(shouldSetTier ? { tier: mappedTier, tierSource: 'auto_plan_tier' } : {}),
                },
                bindNowMs
              );
              autoBoundIdentity = {
                accountId: bindAccObj.id,
                accountName: bindAccObj.name,
                email,
                tier: shouldSetTier ? mappedTier : bindAccObj.tier,
              };
            } catch {
              // ignore duplicate/constraint race
            }
          }
        } else if (
          existingOwner &&
          existingOwner.archivedAt == null &&
          mappedTier !== 'unknown' &&
          (!existingOwner.tier || existingOwner.tier === 'unknown')
        ) {
          try {
            updateAccount(
              cacheDb,
              { id: existingOwner.id, tier: mappedTier, tierSource: 'auto_plan_tier' },
              bindNowMs
            );
          } catch {
            // ignore
          }
        }
      }

      const eligibleBuckets = (Array.isArray(parsed.buckets) ? parsed.buckets : []).filter((b) =>
        cfg.include5h ? true : b.windowType === '7d'
      );
      if (eligibleBuckets.length === 0) {
        // No usable quota buckets remained after config window filtering (e.g. identity-only PTY probe
        // or 5h-only output when include5h is disabled). Preserve previous `lastSyncAt` while stamping
        // a per-account pause cooldown so background auto-sync respects `intervalMinutes` instead of spin-looping.
        const resolvedNoBucketAcc = detectedForceAcc || targetCliId;
        const noBucketStampIds = explicitManualAcc ? [resolvedNoBucketAcc] : [gateTargetAccId, resolvedNoBucketAcc];
        stampPauseCooldown(noBucketStampIds, 'no_quota_buckets', attemptStartedAt, { clearErrors: true });
        return {
          ok: true,
          code: 'no_quota_buckets',
          status: 'unchanged',
          layer: parsed.layer,
          accountId: resolvedNoBucketAcc,
          matchedBy: detection?.level === 'A' ? 'auto_email' : 'identity_only',
          inserted: [],
          skipped: [{ reason: 'no_quota_buckets' }],
          summary: [],
          syncedAt: null,
          ...(autoBoundIdentity ? { autoBoundIdentity } : {}),
          ...(detection ? { detection, switchNotice: detection.notice || null } : {}),
        };
      }

      const sampleAtMs = detectionObservedAt || Date.now();
      const appliedAnchorSource = parsed.layer === 'statusline_pty' ? 'auto_statusline' : 'auto_agy_cli';
      const applied = applyParsedQuotaBuckets(cacheDb, pricingState, cfg, parsed, {
        nowMs: sampleAtMs,
        trigger,
        forceAccountId: detectedForceAcc,
        anchorSource: appliedAnchorSource,
      });

      // Record first anchors on the switch that established their account.
      const switchId = detection?.level === 'A' ? detection.switchEntry?.id : authSwitchId;
      if (!readOnly && switchId && applied.inserted?.length) {
        try {
          recordSwitchUndoAnchors(
            cacheDb,
            switchId,
            applied.inserted.map((x) => x.id)
          );
        } catch {
          // ignore
        }
      }

      const inactiveAppliedCode = applied.skippedByInactiveAccount || applied.skippedByFixedAccount;
      if (inactiveAppliedCode) {
        if (!explicitManualAcc && gateTargetAccId && applied.accountId !== gateTargetAccId) {
          stampPauseCooldown([gateTargetAccId], inactiveAppliedCode, attemptStartedAt, { clearErrors: true });
        }
        return buildInactivePauseResult(inactiveAppliedCode, {
          targetAccountId: applied.accountId,
          matchedBy: applied.matchedBy,
          layer: parsed.layer,
        });
      }

      if (applied.skippedByNearSwitch) {
        return {
          ok: true,
          code: 'near_switch',
          status: 'near_switch',
          layer: parsed.layer,
          accountId: applied.accountId,
          matchedBy: applied.matchedBy,
          inserted: [],
          skipped: applied.skipped,
          summary: [],
          syncedAt: null,
        };
      }

      const summary = parsed.buckets
        .filter((b) => (cfg.include5h ? true : b.windowType === '7d'))
        .map((b) => ({
          pool: b.pool,
          windowType: b.windowType,
          remainingPct: b.remainingPct,
          precisionStep: b.precisionStep,
          resetAt: b.resetAt,
        }));

      const status = applied.inserted.length > 0 ? 'synced' : 'unchanged';
      const nextByAcc = buildLastSyncByAccountMap(state);
      if (applied.accountId) {
        nextByAcc[applied.accountId] = sampleAtMs;
      }
      const nextPaused = buildLastPausedByAccountMap(state);
      if (applied.accountId) delete nextPaused[applied.accountId];
      if (gateTargetAccId) delete nextPaused[gateTargetAccId];
      persistState({
        lastSyncAt: sampleAtMs,
        lastSyncAtByAccount: nextByAcc,
        lastPausedAtByAccount: nextPaused,
        lastStatus: status,
        lastErrorCode: '',
        lastError: '',
        consecutiveFailures: 0,
        lastSummary: summary,
        lastAccountId: applied.accountId,
        detectedCliPath: raw.cliPath || state.detectedCliPath || '',
      });

      return {
        ok: true,
        code: status,
        status,
        layer: parsed.layer,
        accountId: applied.accountId,
        matchedBy: detection?.level === 'A' ? (detection?.step1?.origin || 'auto_email') : applied.matchedBy,
        inserted: applied.inserted,
        skipped: applied.skipped,
        summary,
        syncedAt: sampleAtMs,
        ...(autoBoundIdentity ? { autoBoundIdentity } : {}),
        ...(detection ? { detection, switchNotice: detection.notice || null } : {}),
      };
    })();

    inFlight = runPromise;
    try {
      return await runPromise;
    } finally {
      if (inFlight === runPromise) {
        inFlight = null;
      }
      notifySyncActivity('sync_end', { trigger });
    }
  }

  /**
   * On-demand 3-step account switch detection (for manual "Detect Account" modal & diagnostics).
   */
  async function detectAccountSwitch(cacheDb, pricingState, autoCfg, { forceProbe = true } = {}) {
    const cfg = sanitizeAutoQuotaConfig(autoCfg);

    const preStatus = await fetchAgyLoginStatusEmail({
      cliPath: cfg.cliPath,
      env,
      platform,
      homeDir,
      fileExistsFn,
      execFileFn,
    });
    const preStatusEmail = preStatus?.ok && preStatus.signedIn ? preStatus.email : '';
    const preStatusAcc =
      preStatusEmail && hasAccountSchema(cacheDb) ? findAccountByEmail(cacheDb, preStatusEmail) : null;
    const preStatusKnownWithTier = Boolean(
      preStatusAcc && !preStatusAcc.archivedAt && preStatusAcc.tier && preStatusAcc.tier !== 'unknown'
    );

    const usageRaw = await fetchAgyUsageRaw({
      cliPath: cfg.cliPath,
      env,
      platform,
      homeDir,
      fileExistsFn,
      execFileFn,
      allowLegacyFallback: false,
    });
    const usageSampleAt = Date.now();
    const usageParsed = usageRaw.ok
      ? parseAgyUsageOutput(usageRaw.stdout, usageRaw.stderr, usageSampleAt)
      : { ok: false, buckets: [], email: '' };

    let bracketedStatusEmail = '';
    if (preStatusEmail && usageParsed.ok && !usageParsed.email) {
      const postStatus = await fetchAgyLoginStatusEmail({
        cliPath: cfg.cliPath,
        env,
        platform,
        homeDir,
        fileExistsFn,
        execFileFn,
      });
      if (postStatus?.ok && postStatus.signedIn && postStatus.email === preStatusEmail) {
        bracketedStatusEmail = preStatusEmail;
      }
    }

    const hasPtyRunner = hasStatusLinePtyRunner({ platform, env, fileExistsFn, ptyRunnerFn });

    let probeRes = null;
    if (allowOnDemandProbe && hasPtyRunner && !preStatusKnownWithTier) {
      probeRes = await probeIdentityOnDemand({
        dataDir,
        force: forceProbe,
        reason: 'manual_detect',
        cliPath: cfg.cliPath,
        env,
        platform,
        homeDir,
        fileExistsFn,
        execFileFn,
        ptyRunnerFn,
      });
    }

    const postProbeNowMs = Date.now();
    const latestSnap = getLatestIdentitySnapshot(dataDir, BRIDGE_DEFAULT_MAX_AGE_MS, postProbeNowMs);
    const probeFresh = Boolean(probeRes?.ok && !probeRes.cached);
    const liveUsageEmail = Boolean(usageParsed.ok && (usageParsed.email || bracketedStatusEmail));
    const probeFreshEmail = Boolean(probeFresh && probeRes?.email);
    // Only live usage or a freshly executed PTY probe may drive persistent switch detection,
    // AND identity + quota buckets + observedAtMs MUST come from the exact same single sample
    // so confirming a proposal can never write account A's quota into account B.
    let email = '';
    let planTier = '';
    let buckets = [];
    let observedAtMs = postProbeNowMs;
    if (probeFreshEmail) {
      email = normalizeExternalEmail(probeRes.email);
      planTier = probeRes.plan_tier || '';
      buckets = Array.isArray(probeRes.quota) ? probeRes.quota : [];
      observedAtMs =
        Number.isFinite(Number(probeRes.capturedAt)) && Number(probeRes.capturedAt) > 0
          ? Math.round(Number(probeRes.capturedAt))
          : postProbeNowMs;
    } else if (liveUsageEmail) {
      email = normalizeExternalEmail(usageParsed.email || bracketedStatusEmail);
      planTier = '';
      buckets = Array.isArray(usageParsed.buckets) ? usageParsed.buckets : [];
      observedAtMs = usageSampleAt;
    } else if (usageParsed.ok && usageParsed.buckets.length > 0) {
      buckets = usageParsed.buckets;
      observedAtMs = usageSampleAt;
    } else if (probeFresh && Array.isArray(probeRes?.quota) && probeRes.quota.length > 0) {
      planTier = probeRes.plan_tier || '';
      buckets = probeRes.quota;
      observedAtMs =
        Number.isFinite(Number(probeRes.capturedAt)) && Number(probeRes.capturedAt) > 0
          ? Math.round(Number(probeRes.capturedAt))
          : postProbeNowMs;
    }

    const evalNowMs = Math.max(observedAtMs, Date.now());
    const detection = evaluateAccountSwitchDetection(cacheDb, pricingState, {
      dataDir,
      buckets,
      email,
      planTier,
      observedAtMs,
      readOnly,
      nowMs: evalNowMs,
    });
    if (!readOnly && detection && !detection.pauseAnchorWrite) {
      clearPauseCooldown({ reason: 'pending_switch', clearAllMatchingReason: true });
      if (detection.action === 'accepted_idle_reset_as_current' || detection.action === 'auto_applied') {
        clearPauseCooldown({ reason: 'idle_uncertain', clearAllMatchingReason: true });
      }
    }

    return {
      ok: true,
      detection,
      identitySnapshot: probeRes?.snapshot || latestSnap || null,
      buckets,
      usageOk: Boolean(usageParsed.ok),
      probeOk: Boolean(probeRes?.ok),
      probeCode: probeRes?.code || (!hasPtyRunner ? 'pty_unavailable' : null),
      proposal: detection.proposal || null,
      notice: detection.notice || null,
      state: listAccountsState(cacheDb, evalNowMs),
    };
  }

  function migrateAccountId(fromId, toId) {
    if (readOnly) return;
    const src = String(fromId || '').trim();
    const dst = String(toId || '').trim();
    if (!src || !dst || src === dst) return;
    const nextByAcc = buildLastSyncByAccountMap(state);
    const nextPaused = buildLastPausedByAccountMap(state);
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(nextByAcc, src)) {
      const srcTs = Number(nextByAcc[src] || 0);
      const dstTs = Number(nextByAcc[dst] || 0);
      if (srcTs > dstTs) nextByAcc[dst] = srcTs;
      delete nextByAcc[src];
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(nextPaused, src)) {
      const nowMs = Date.now();
      const srcEntry = nextPaused[src];
      const dstEntry = nextPaused[dst];
      const srcAt = Number(srcEntry?.at || 0);
      const dstAt = Number(dstEntry?.at || 0);
      const srcValid = Number.isFinite(srcAt) && srcAt > 0 && srcAt <= nowMs + PAUSE_FUTURE_SKEW_MS;
      const dstValid = Number.isFinite(dstAt) && dstAt > 0 && dstAt <= nowMs + PAUSE_FUTURE_SKEW_MS;
      if (srcValid && (!dstValid || srcAt > dstAt)) {
        nextPaused[dst] = srcEntry;
      } else if (!dstValid) {
        delete nextPaused[dst];
      }
      delete nextPaused[src];
      changed = true;
    }
    const nextLastAccountId = state.lastAccountId === src ? dst : state.lastAccountId;
    if (nextLastAccountId !== state.lastAccountId) changed = true;
    if (changed) {
      persistState({
        lastAccountId: nextLastAccountId,
        lastSyncAtByAccount: nextByAcc,
        lastPausedAtByAccount: nextPaused,
      });
    }
  }

  function maybeTriggerBackgroundSync(cacheDb, pricingState, autoCfg) {
    if (readOnly || inFlight || authOpLockHeld) return false;
    const cfg = sanitizeAutoQuotaConfig(autoCfg);
    if (!cfg.enabled) return false;
    // Check cooldown & near-switch BEFORE scanning turns so cached /api/quota/anchors stays <1ms.
    const gate = evaluateAutoQuotaGate(cacheDb, pricingState, cfg, state, Date.now(), {
      skipActivityWhenBlocked: true,
    });
    if (!gate.eligible) return false;
    // Fire-and-forget inside single-flight guard; never blocks request latency.
    syncNow(cacheDb, pricingState, cfg, {
      trigger: 'auto',
      earlyBoundaryKey: gate.earlyBoundaryKey || '',
    }).catch(() => {});
    return true;
  }

  function commitProposalBuckets(
    cacheDb,
    pricingState,
    autoCfg,
    { accountId = '', buckets = [], observedAtMs = null, email = '', anchorSource = 'auto_agy_cli', nowMs = Date.now() } = {}
  ) {
    if (readOnly) return { ok: false, skipped: true, reason: 'read_only', inserted: [] };
    const targetAccId = String(accountId || '').trim();
    if (!targetAccId || !Array.isArray(buckets) || buckets.length === 0) {
      return { ok: false, skipped: true, reason: 'empty_buckets', inserted: [] };
    }
    const cfg = sanitizeAutoQuotaConfig(autoCfg);
    const sampleAtRaw = Number(observedAtMs);
    const sampleAt =
      Number.isFinite(sampleAtRaw) && sampleAtRaw > 0
        ? Math.min(nowMs, Math.round(sampleAtRaw))
        : nowMs;
    const normBuckets = buckets
      .filter((b) => b && b.pool && b.windowType && Number.isFinite(Number(b.remainingPct)))
      .map((b) => {
        const resetAt = b.localResetAt ?? b.resetAt ?? null;
        const stepNum = Number(b.precisionStep);
        const resetPrecNum = Number(b.resetPrecisionMs);
        return {
          pool: b.pool,
          windowType: b.windowType,
          remainingPct: Number(b.remainingPct),
          precisionStep: Number.isFinite(stepNum) && stepNum > 0 ? stepNum : 0.01,
          resetAt,
          resetPrecisionMs:
            Number.isFinite(resetPrecNum) && resetPrecNum > 0
              ? resetPrecNum
              : resetAt != null
                ? 1000
                : null,
        };
      });
    if (normBuckets.length === 0) {
      return { ok: false, skipped: true, reason: 'empty_buckets', inserted: [] };
    }
    const applied = applyParsedQuotaBuckets(
      cacheDb,
      pricingState,
      cfg,
      { email: email || '', buckets: normBuckets },
      { nowMs: sampleAt, trigger: 'manual', forceAccountId: targetAccId, anchorSource: anchorSource || 'auto_agy_cli' }
    );
    const summary = normBuckets
      .filter((b) => (cfg.include5h ? true : b.windowType === '7d'))
      .map((b) => ({
        pool: b.pool,
        windowType: b.windowType,
        remainingPct: b.remainingPct,
        precisionStep: b.precisionStep,
        resetAt: b.resetAt,
      }));
    const status = applied.inserted.length > 0 ? 'synced' : 'unchanged';
    const nextByAcc = buildLastSyncByAccountMap(state);
    nextByAcc[targetAccId] = Math.max(Number(nextByAcc[targetAccId] || 0), sampleAt);
    const nextPaused = buildLastPausedByAccountMap(state);
    delete nextPaused[targetAccId];
    for (const [k, v] of Object.entries(nextPaused)) {
      if (v?.reason === 'pending_switch') delete nextPaused[k];
    }
    persistState({
      lastSyncAt: Math.max(Number(state.lastSyncAt || 0), sampleAt),
      lastSyncAtByAccount: nextByAcc,
      lastPausedAtByAccount: nextPaused,
      lastStatus: status,
      lastErrorCode: '',
      lastError: '',
      consecutiveFailures: 0,
      lastSummary: summary,
      lastAccountId: targetAccId,
      lastTrigger: 'proposal_confirm',
    });
    return {
      ok: true,
      code: status,
      status,
      accountId: targetAccId,
      inserted: applied.inserted,
      skipped: applied.skipped,
      summary,
      syncedAt: sampleAt,
    };
  }

  /**
   * Non-mutating identity discovery for the "Add Account" form:
   * probes the currently logged-in CLI identity without modifying account_switches or pending proposals,
   * and generates a clean recommended account name derived from the email local-part.
   */
  async function probeAccountIdentityOnly(cacheDb, autoCfg, { force = true } = {}) {
    if (authOpLockHeld) {
      return {
        ok: false,
        code: 'auth_op_in_progress',
        error: 'CLI login/switch operation is currently in progress',
        email: '',
        planTier: '',
        tier: 'unknown',
        suggestedName: '',
        alreadyBoundAccount: null,
        capturedAt: null,
        cached: false,
      };
    }
    const cfg = sanitizeAutoQuotaConfig(autoCfg);
    const nowMs = Date.now();
    const hasPtyRunner = hasStatusLinePtyRunner({ platform, env, fileExistsFn, ptyRunnerFn });

    const loginStatus = !readOnly
      ? await fetchAgyLoginStatusEmail({
          cliPath: cfg.cliPath,
          env,
          platform,
          homeDir,
          fileExistsFn,
          execFileFn,
        })
      : null;
    const statusEmail = loginStatus?.ok && loginStatus.signedIn ? loginStatus.email : '';
    const statusBoundAcc = statusEmail && hasAccountSchema(cacheDb) ? findAccountByEmail(cacheDb, statusEmail) : null;
    const statusKnownWithTier = Boolean(
      statusBoundAcc && !statusBoundAcc.archivedAt && statusBoundAcc.tier && statusBoundAcc.tier !== 'unknown'
    );

    let probeRes = null;
    const canRunPtyProbe = !readOnly && allowOnDemandProbe && hasPtyRunner && !statusKnownWithTier;
    if (canRunPtyProbe) {
      const idPromise = probeIdentityOnDemand({
        dataDir,
        force,
        reason: 'add_account_prefill',
        cliPath: cfg.cliPath,
        env,
        platform,
        homeDir,
        fileExistsFn,
        execFileFn,
        ptyRunnerFn,
      });
      identityProbeInFlight = idPromise;
      try {
        probeRes = await idPromise;
      } finally {
        if (identityProbeInFlight === idPromise) {
          identityProbeInFlight = null;
        }
      }
    }
    const latestSnap = getLatestIdentitySnapshot(dataDir, BRIDGE_DEFAULT_MAX_AGE_MS, nowMs);
    // When caller explicitly requested a forced fresh probe and it failed, return ok: false
    // instead of disguising a stale cached snapshot as a successful fresh identity probe
    // (unless zero-PTY `agy login --status` already returned a fresh email).
    if (force && canRunPtyProbe && (!probeRes || !probeRes.ok) && !statusEmail) {
      return {
        ok: false,
        code: probeRes?.code || 'probe_failed',
        error: probeRes?.error || 'Failed to probe current CLI identity',
        email: '',
        planTier: '',
        tier: 'unknown',
        suggestedName: '',
        alreadyBoundAccount: null,
        capturedAt: null,
        cached: false,
        cachedEmail: normalizeExternalEmail(latestSnap?.email || ''),
      };
    }
    const usedFreshProbe = Boolean((probeRes?.ok && !probeRes.cached && probeRes.email) || statusEmail);
    const snap =
      probeRes?.ok && probeRes.email
        ? probeRes
        : statusEmail
          ? { email: statusEmail, plan_tier: '', tier: statusBoundAcc?.tier || 'unknown', capturedAt: nowMs }
          : !force
            ? latestSnap
            : null;
    const email = normalizeExternalEmail(snap?.email || '');
    const planTier = snap?.plan_tier || snap?.planTier || '';
    const tier = mapPlanTierString(planTier || snap?.tier || '');

    const existingAccs = hasAccountSchema(cacheDb) ? listAccountsState(cacheDb, nowMs).accounts || [] : [];
    const boundAcc = email ? findAccountByEmail(cacheDb, email) : null;
    const existingNamesLower = new Set(existingAccs.map((a) => String(a.name || '').trim().toLowerCase()));
    const suggestedName = email ? buildSuggestedAccountNameFromEmail(email, existingNamesLower) : '';

    const unsupportedCode = !hasPtyRunner
      ? 'pty_unavailable'
      : !allowOnDemandProbe
        ? 'probe_disabled'
        : 'no_identity';

    return {
      ok: Boolean(email),
      code: email ? 'ok' : probeRes?.code || unsupportedCode,
      error: email ? '' : probeRes?.error || '',
      email,
      planTier,
      tier,
      suggestedName,
      alreadyBoundAccount: boundAcc ? { id: boundAcc.id, name: boundAcc.name } : null,
      capturedAt: email ? Number(snap?.capturedAt || nowMs) : null,
      cached: Boolean(email && !usedFreshProbe),
    };
  }

  async function installCli(autoCfg) {
    if (readOnly) {
      return {
        ok: false,
        installed: false,
        code: 'read_only',
        error: 'Auto-installing agy CLI is disabled in read-only mode',
        cli: null,
        outputTail: '',
      };
    }
    const cfg = sanitizeAutoQuotaConfig(autoCfg);
    const res = await installAgyCli({
      cliPath: cfg.cliPath,
      env,
      platform,
      homeDir,
      fileExistsFn,
      execFileFn,
    });
    // Refresh cached probe so subsequent getStatus() immediately reflects the new binary
    lastProbeCache = res.cli || null;
    lastProbeAt = Date.now();
    if (res.ok && res.cli?.cliPath) {
      persistState({
        detectedCliPath: res.cli.cliPath,
        detectedCliVersion: res.cli.version || '',
        lastErrorCode: '',
        lastError: '',
      });
    }
    return res;
  }

  async function updateCli(autoCfg) {
    if (readOnly) {
      return {
        ok: false,
        updated: false,
        alreadyLatest: false,
        code: 'read_only',
        prevVersion: '',
        version: '',
        cli: null,
        outputTail: '',
        error: 'Updating agy CLI is disabled in read-only mode',
      };
    }
    if (authOpLockHeld) {
      return {
        ok: false,
        updated: false,
        alreadyLatest: false,
        code: 'auth_op_in_progress',
        prevVersion: '',
        version: '',
        cli: null,
        outputTail: '',
        error: 'Another CLI auth or update operation is currently in progress',
      };
    }
    const releaseLock = await acquireAuthOpLock('cli_update');
    try {
      const cfg = sanitizeAutoQuotaConfig(autoCfg);
      const res = await updateAgyCli({
        cliPath: cfg.cliPath,
        env,
        platform,
        homeDir,
        fileExistsFn,
        execFileFn,
      });
      if (res.cli) {
        lastProbeCache = res.cli;
        lastProbeAt = Date.now();
      }
      if (res.ok && res.cli?.cliPath) {
        persistState({
          detectedCliPath: res.cli.cliPath,
          detectedCliVersion: res.cli.version || '',
          lastErrorCode: '',
          lastError: '',
        });
      }
      return res;
    } finally {
      releaseLock();
    }
  }

  function ingestExternalQuotaSnapshot(cacheDb, pricingState, autoCfg, { nowMs = Date.now() } = {}) {
    if (readOnly) {
      return { ok: false, code: 'read_only', error: 'Read-only mode', inserted: [] };
    }
    const cfg = sanitizeAutoQuotaConfig(autoCfg);
    if (!cfg.externalSnapshotEnabled) {
      return { ok: false, code: 'disabled', error: 'External snapshot ingestion is disabled', inserted: [] };
    }
    const readRes = readExternalQuotaSnapshot(dataDir, { nowMs });
    if (!readRes.ok) {
      return { ok: false, code: readRes.code, error: readRes.error || '', inserted: [] };
    }
    const snap = readRes.snapshot;
    const isAppHost = snap.hostKind === 'app' || snap.hostKind === 'ide';
    let targetAccountId = '';
    if (isAppHost) {
      // Non-CLI host snapshots must NEVER blindly bind to CLI fixed account when email is unknown/unmapped.
      if (snap.account?.email && hasAccountSchema(cacheDb)) {
        const owner = findAccountByEmail(cacheDb, snap.account.email);
        if (owner && owner.archivedAt == null) {
          targetAccountId = owner.id;
        } else {
          return {
            ok: true,
            code: 'unmapped_external_account',
            pauseAnchorWrite: true,
            inserted: [],
          };
        }
      } else {
        const accState = hasAccountSchema(cacheDb) ? listAccountsState(cacheDb, nowMs) : null;
        if (accState?.multiAccountActive) {
          return {
            ok: true,
            code: 'unidentified_external_snapshot',
            pauseAnchorWrite: true,
            inserted: [],
          };
        }
        targetAccountId = accState?.activeBySource?.desktop || DEFAULT_ACCOUNT_ID;
      }
    } else if (cfg.accountMode === 'fixed' && cfg.accountId) {
      if (snap.account?.email && hasAccountSchema(cacheDb)) {
        const owner = findAccountByEmail(cacheDb, snap.account.email);
        if (owner && owner.id !== cfg.accountId) {
          return {
            ok: false,
            code: 'fixed_account_email_mismatch',
            error: 'External snapshot email does not match fixed account',
            inserted: [],
          };
        }
        if (!owner) {
          const fixedAcc = listAccountsState(cacheDb, nowMs)?.accounts?.find((a) => a.id === cfg.accountId);
          const fixedEmail = normalizeExternalEmail(fixedAcc?.externalEmail || '');
          if (fixedEmail && fixedEmail !== normalizeExternalEmail(snap.account.email)) {
            return {
              ok: false,
              code: 'fixed_account_email_mismatch',
              error: 'External snapshot email does not match fixed account',
              inserted: [],
            };
          }
        }
      }
      targetAccountId = cfg.accountId;
    } else if (snap.account?.email && hasAccountSchema(cacheDb)) {
      const owner = findAccountByEmail(cacheDb, snap.account.email);
      if (owner && owner.archivedAt == null) {
        targetAccountId = owner.id;
      } else {
        return {
          ok: true,
          code: 'unmapped_external_account',
          pauseAnchorWrite: true,
          inserted: [],
        };
      }
    } else {
      const resolved = resolveTargetAccount(cacheDb, cfg, { email: snap.account?.email || '', atMs: snap.observedAtMs });
      targetAccountId = resolved.accountId;
    }

    const wmKey = `${snap.source}|${snap.instanceId}|${targetAccountId}`;
    const wmMap =
      state.externalSnapshotWatermarks && typeof state.externalSnapshotWatermarks === 'object'
        ? { ...state.externalSnapshotWatermarks }
        : {};
    const prevObserved = Number(wmMap[wmKey] || 0);
    if (snap.observedAtMs <= prevObserved) {
      return {
        ok: true,
        code: 'stale_or_duplicate_snapshot',
        accountId: targetAccountId,
        inserted: [],
      };
    }

    const applied = applyParsedQuotaBuckets(
      cacheDb,
      pricingState,
      cfg,
      { email: snap.account?.email || '', buckets: snap.buckets },
      {
        nowMs: snap.observedAtMs,
        trigger: 'external_snapshot',
        forceAccountId: targetAccountId,
        anchorSource: 'external_snapshot',
      }
    );
    wmMap[wmKey] = snap.observedAtMs;
    persistState({
      externalSnapshotWatermarks: wmMap,
      lastExternalSnapshotAt: snap.observedAtMs,
      lastExternalSnapshotSource: snap.source,
    });
    return {
      ok: true,
      code: applied.inserted.length > 0 ? 'synced' : 'unchanged',
      accountId: applied.accountId,
      source: snap.source,
      hostKind: snap.hostKind,
      observedAtMs: snap.observedAtMs,
      inserted: applied.inserted,
      skipped: applied.skipped,
    };
  }

  return {
    probe,
    installCli,
    updateCli,
    getStatus,
    syncNow,
    detectAccountSwitch,
    probeAccountIdentityOnly,
    commitProposalBuckets,
    ingestExternalQuotaSnapshot,
    acquireAuthOpLock,
    isAuthOpLocked,
    setOnSyncActivity,
    clearPauseCooldown,
    migrateAccountId,
    maybeTriggerBackgroundSync,
  };
}

// =========================================================================
// On-Demand StatusLine PTY Identity Probe & Read-Only Bridge Reader (C3)
// =========================================================================

const probeInFlightByDir = new Map();

/**
 * Parse a statusLine JSON payload (`statusLine` hook stdin or `cli_identity.json`).
 * Validates `conversation_id === ""` when `requireEmptyConversationId` is true (isolated probe).
 */
export function parseStatuslineIdentityPayload(
  rawInput,
  nowMs = Date.now(),
  { requireEmptyConversationId = true } = {}
) {
  let obj = null;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    obj = rawInput;
  } else if (typeof rawInput === 'string') {
    obj = extractJsonObject(rawInput);
  }
  if (!obj) {
    return {
      ok: false,
      code: 'parse_error',
      error: 'Invalid or empty statusLine JSON payload',
    };
  }

  const convId = typeof obj.conversation_id === 'string' ? obj.conversation_id.trim() : '';
  if (requireEmptyConversationId && convId !== '') {
    return {
      ok: false,
      code: 'invalid_conversation_id',
      error: `Expected empty conversation_id in isolated probe, got "${convId}"`,
    };
  }

  const rawEmail = extractEmailFromObject(obj) || normalizeExternalEmail(obj.email);
  const email = EMAIL_RE.test(rawEmail) ? rawEmail : '';
  const planTierRaw = String(obj.plan_tier ?? obj.planTier ?? '').trim();
  const tier = mapPlanTierString(planTierRaw);

  const capturedAtRaw = Number(obj.capturedAt ?? obj.captured_at);
  const capturedAt =
    Number.isFinite(capturedAtRaw) && capturedAtRaw > EPOCH_IDLE_CUTOFF_MS
      ? Math.round(capturedAtRaw)
      : Math.round(nowMs);

  // Extract quota buckets using the shared 3-layer parser (respecting 1970 dual-condition guard & localResetAt)
  let quota = [];
  if (obj.quota || obj.groups || obj.buckets || obj.command) {
    const parsedQuota = parseAgyUsageOutput(JSON.stringify(obj), '', capturedAt);
    if (parsedQuota.ok) {
      quota = parsedQuota.buckets;
    }
  }

  if (!email && !planTierRaw && quota.length === 0) {
    return {
      ok: false,
      code: 'parse_error',
      error: 'statusLine JSON payload contained no identity or quota fields',
    };
  }

  return {
    ok: true,
    code: 'ok',
    email,
    plan_tier: planTierRaw,
    planTier: planTierRaw,
    tier,
    quota,
    buckets: quota,
    conversation_id: convId,
    capturedAt,
  };
}

/**
 * Strictly read-only reader for user-configured `dataDir/cli_identity.json`.
 * Never reads or modifies `~/.gemini/antigravity-cli/settings.json`.
 */
function readBoundedRegularFileSync(filePath, maxBytes = EXTERNAL_SNAPSHOT_MAX_BYTES) {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, code: 'missing', error: 'File not found' };
    }
    return { ok: false, code: 'read_error', error: err?.message || 'Failed statting file' };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, code: 'symlink_rejected', error: 'Symbolic links are not permitted' };
  }
  if (!lst.isFile()) {
    return { ok: false, code: 'not_regular_file', error: 'Target must be a regular file' };
  }
  let fd = null;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0) |
      (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, code: 'not_regular_file', error: 'Target must be a regular file' };
    }
    if (st.size > maxBytes) {
      return { ok: false, code: 'file_too_large', error: `File exceeds ${maxBytes} bytes limit` };
    }
    const buf = Buffer.alloc(maxBytes + 1);
    const bytesRead = readSync(fd, buf, 0, maxBytes + 1, 0);
    if (bytesRead > maxBytes) {
      return { ok: false, code: 'file_too_large', error: `File exceeds ${maxBytes} bytes limit` };
    }
    return {
      ok: true,
      text: buf.subarray(0, bytesRead).toString('utf8'),
      mtimeMs: st.mtimeMs || 0,
      size: bytesRead,
    };
  } catch (err) {
    const code = err?.code === 'ELOOP' ? 'symlink_rejected' : err?.code === 'ENOENT' ? 'missing' : 'read_error';
    return { ok: false, code, error: err?.message || 'Failed reading file' };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function readStatuslineBridgeSnapshot(
  dataDir,
  { maxAgeMs = BRIDGE_DEFAULT_MAX_AGE_MS, nowMs = Date.now() } = {}
) {
  if (!dataDir) {
    return { ok: false, code: 'missing', snapshot: null, ageMs: null };
  }
  const filePath = path.join(dataDir, CLI_IDENTITY_FILENAME);
  const fileRes = readBoundedRegularFileSync(filePath, EXTERNAL_SNAPSHOT_MAX_BYTES);
  if (!fileRes.ok) {
    return { ok: false, code: fileRes.code, error: fileRes.error, snapshot: null, ageMs: null };
  }
  const rawText = fileRes.text;
  const fileMtimeMs = fileRes.mtimeMs;

  const parsed = parseStatuslineIdentityPayload(rawText, fileMtimeMs || nowMs, {
    requireEmptyConversationId: false,
  });
  if (!parsed.ok) {
    return { ok: false, code: parsed.code || 'parse_error', error: parsed.error, snapshot: null };
  }

  const ageMs = nowMs - parsed.capturedAt;
  if (ageMs > maxAgeMs || ageMs < -60_000) {
    return {
      ok: false,
      code: 'stale',
      ageMs,
      snapshot: parsed,
    };
  }

  return {
    ok: true,
    code: 'ok',
    source: 'agy_cli_statusline_bridge',
    ageMs,
    snapshot: { ...parsed, source: 'agy_cli_statusline_bridge' },
  };
}

const EXTERNAL_SNAPSHOT_ALLOWED_TOP_KEYS = new Set([
  'schemaVersion',
  'source',
  'hostKind',
  'instanceId',
  'observedAtMs',
  'account',
  'buckets',
]);
const EXTERNAL_SNAPSHOT_ALLOWED_ACCOUNT_KEYS = new Set(['email', 'tier', 'label']);
const EXTERNAL_SNAPSHOT_ALLOWED_BUCKET_KEYS = new Set([
  'pool',
  'windowType',
  'remainingPct',
  'resetAt',
  'resetPrecisionMs',
  'precisionStep',
]);
const FORBIDDEN_SECRET_KEY_RE =
  /(?:token|cookie|csrf|authorization|secret|password|passwd|api[_-]?key|bearer|credential|keychain|session[_-]?key)/i;

function hasForbiddenSecretKey(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return false;
  if (Array.isArray(obj)) {
    return obj.some((item) => hasForbiddenSecretKey(item, depth + 1));
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) return true;
    if (v && typeof v === 'object' && hasForbiddenSecretKey(v, depth + 1)) return true;
  }
  return false;
}

/**
 * Strictly read-only, symlink-safe, bounded (<= 32 KiB) reader for `<dataDir>/external_quota.json`.
 * Enforces an explicit field allowlist + recursive secret-key rejection.
 */
export function readExternalQuotaSnapshot(
  dataDir,
  { maxAgeMs = EXTERNAL_SNAPSHOT_MAX_AGE_MS, nowMs = Date.now(), filename = EXTERNAL_SNAPSHOT_FILENAME } = {}
) {
  if (!dataDir) {
    return { ok: false, code: 'missing', snapshot: null };
  }
  const filePath = path.join(dataDir, filename);
  const fileRes = readBoundedRegularFileSync(filePath, EXTERNAL_SNAPSHOT_MAX_BYTES);
  if (!fileRes.ok) {
    return { ok: false, code: fileRes.code, error: fileRes.error, snapshot: null };
  }
  const rawText = fileRes.text;

  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, code: 'parse_error', error: 'Invalid JSON in external_quota.json', snapshot: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'invalid_schema', error: 'Root must be a JSON object', snapshot: null };
  }
  if (hasForbiddenSecretKey(parsed)) {
    return {
      ok: false,
      code: 'forbidden_secret_key',
      error: 'external_quota.json must not contain credentials, tokens, cookies, or CSRF keys',
      snapshot: null,
    };
  }
  for (const k of Object.keys(parsed)) {
    if (!EXTERNAL_SNAPSHOT_ALLOWED_TOP_KEYS.has(k)) {
      return { ok: false, code: 'unknown_field', error: `Unsupported field "${k}"`, snapshot: null };
    }
  }
  if (Number(parsed.schemaVersion) !== 1) {
    return { ok: false, code: 'unsupported_schema_version', error: 'schemaVersion must be 1', snapshot: null };
  }
  const source = String(parsed.source || '').trim().slice(0, 64);
  if (!source || !/^[a-zA-Z0-9._:-]+$/.test(source)) {
    return { ok: false, code: 'invalid_source', error: 'Invalid source identifier', snapshot: null };
  }
  const hostKind = String(parsed.hostKind || '').trim().toLowerCase();
  if (!['app', 'ide', 'cli', 'other'].includes(hostKind)) {
    return { ok: false, code: 'invalid_host_kind', error: 'hostKind must be app, ide, cli, or other', snapshot: null };
  }
  const instanceId = String(parsed.instanceId || 'default').trim().slice(0, 64);
  if (!instanceId || !/^[a-zA-Z0-9._:-]+$/.test(instanceId)) {
    return { ok: false, code: 'invalid_instance_id', error: 'Invalid instanceId', snapshot: null };
  }
  const observedAtMs = Math.round(Number(parsed.observedAtMs));
  if (!Number.isFinite(observedAtMs) || observedAtMs <= 0) {
    return { ok: false, code: 'invalid_timestamp', error: 'Invalid observedAtMs', snapshot: null };
  }
  const ageMs = nowMs - observedAtMs;
  if (ageMs > maxAgeMs || ageMs < -60_000) {
    return { ok: false, code: 'stale', error: 'External quota snapshot is stale or future-dated', ageMs, snapshot: null };
  }

  let account = null;
  if (parsed.account !== undefined && parsed.account !== null) {
    if (typeof parsed.account !== 'object' || Array.isArray(parsed.account)) {
      return { ok: false, code: 'invalid_account', error: 'account must be an object', snapshot: null };
    }
    for (const k of Object.keys(parsed.account)) {
      if (!EXTERNAL_SNAPSHOT_ALLOWED_ACCOUNT_KEYS.has(k)) {
        return { ok: false, code: 'unknown_field', error: `Unsupported account field "${k}"`, snapshot: null };
      }
    }
    const rawEmail = parsed.account.email != null ? normalizeExternalEmail(parsed.account.email) : '';
    if (rawEmail && !EMAIL_RE.test(rawEmail)) {
      return { ok: false, code: 'invalid_email', error: 'Invalid account.email', snapshot: null };
    }
    account = {
      email: rawEmail,
      tier: parsed.account.tier != null ? mapPlanTierString(parsed.account.tier) : 'unknown',
      label: parsed.account.label != null ? String(parsed.account.label).trim().slice(0, 64) : '',
    };
  }

  if (!Array.isArray(parsed.buckets) || parsed.buckets.length === 0 || parsed.buckets.length > 8) {
    return { ok: false, code: 'invalid_buckets', error: 'buckets must be a non-empty array (max 8)', snapshot: null };
  }
  const seenKeys = new Set();
  const buckets = [];
  for (const rawB of parsed.buckets) {
    if (!rawB || typeof rawB !== 'object' || Array.isArray(rawB)) {
      return { ok: false, code: 'invalid_bucket', error: 'Bucket must be an object', snapshot: null };
    }
    for (const k of Object.keys(rawB)) {
      if (!EXTERNAL_SNAPSHOT_ALLOWED_BUCKET_KEYS.has(k)) {
        return { ok: false, code: 'unknown_field', error: `Unsupported bucket field "${k}"`, snapshot: null };
      }
    }
    const pool = normalizePool(rawB.pool);
    const wt = String(rawB.windowType || '').trim().toLowerCase();
    if (!pool || (wt !== '5h' && wt !== '7d')) {
      return { ok: false, code: 'invalid_bucket', error: 'Invalid bucket pool or windowType', snapshot: null };
    }
    const bk = `${pool}|${wt}`;
    if (seenKeys.has(bk)) {
      return { ok: false, code: 'duplicate_bucket', error: `Duplicate bucket ${bk}`, snapshot: null };
    }
    seenKeys.add(bk);
    if (typeof rawB.remainingPct !== 'number' || !Number.isFinite(rawB.remainingPct) || rawB.remainingPct < 0 || rawB.remainingPct > 100) {
      return { ok: false, code: 'invalid_bucket', error: 'remainingPct must be a finite number in [0, 100]', snapshot: null };
    }
    const pct = rawB.remainingPct;
    let resetAt = null;
    if (rawB.resetAt !== undefined && rawB.resetAt !== null) {
      const r = Math.round(Number(rawB.resetAt));
      if (!Number.isFinite(r) || r <= 0) {
        return { ok: false, code: 'invalid_bucket', error: 'Invalid bucket resetAt', snapshot: null };
      }
      resetAt = r;
    }
    const prec = rawB.precisionStep != null ? Number(rawB.precisionStep) : 0.01;
    if (!Number.isFinite(prec) || prec < 0.001 || prec > 10) {
      return { ok: false, code: 'invalid_bucket', error: 'Invalid precisionStep', snapshot: null };
    }
    const resetPrec = rawB.resetPrecisionMs != null ? Number(rawB.resetPrecisionMs) : resetAt != null ? 1000 : null;
    buckets.push({
      pool,
      windowType: wt,
      remainingPct: Math.round(pct * 100) / 100,
      precisionStep: Math.round(prec * 1000) / 1000,
      resetAt,
      resetPrecisionMs: Number.isFinite(resetPrec) && resetPrec > 0 ? Math.round(resetPrec) : null,
    });
  }

  return {
    ok: true,
    code: 'ok',
    ageMs,
    snapshot: {
      schemaVersion: 1,
      source,
      hostKind,
      instanceId,
      observedAtMs,
      account,
      buckets,
    },
  };
}

/**
 * Generate a copyable manual wrapper command + `settings.json` snippet for users
 * who want to opt into the passive read-only `cli_identity.json` bridge.
 */
export function getStatuslineBridgeSnippet(dataDir, { platform = process.platform } = {}) {
  const resolvedDir = dataDir || path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-lens', 'lens_panel', 'data');
  const targetFile = path.join(resolvedDir, CLI_IDENTITY_FILENAME);
  const inlineJs = `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{try{const fs=require('fs'),d=JSON.parse(s);d.capturedAt=Date.now();const t=${JSON.stringify(targetFile)}+'.tmp.'+process.pid;fs.mkdirSync(${JSON.stringify(resolvedDir)},{recursive:true});fs.writeFileSync(t,JSON.stringify(d));fs.renameSync(t,${JSON.stringify(targetFile)})}catch{}})`;
  const command = `node -e ${JSON.stringify(inlineJs)}`;
  const settingsSnippet = JSON.stringify(
    {
      statusLine: {
        type: 'command',
        command,
        enabled: true,
      },
    },
    null,
    2
  );
  return {
    platform,
    targetFile,
    settingsPathHint: path.join('~', '.gemini', 'antigravity-cli', 'settings.json'),
    command,
    settingsSnippet,
    instructions:
      'Optional manual bridge: paste the statusLine block into your AGY CLI settings.json. AGY Lens never writes to your CLI settings.',
  };
}

function shellEscapePosix(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

/**
 * Build POSIX `script` command arguments supporting both GNU util-linux (`-c`)
 * and macOS/BSD (`script -q /dev/null <cmd> <args...>`).
 */
export function buildScriptPtyCommandArgs({ cliPath, settingsJson, platform = process.platform, isGnu = null, pidFile = '' } = {}) {
  const useGnu = typeof isGnu === 'boolean' ? isGnu : platform === 'linux';
  if (useGnu) {
    const baseCmd = `${shellEscapePosix(cliPath)} --settings ${shellEscapePosix(settingsJson)}`;
    const cmdLine = pidFile
      ? `echo $$ > ${shellEscapePosix(pidFile)}; exec ${baseCmd}`
      : baseCmd;
    return ['-q', '-f', '-c', cmdLine, '/dev/null'];
  }
  return ['-q', '/dev/null', cliPath, '--settings', settingsJson];
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryAcquireProbeLock(lockPath, nowMs) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(path.dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: nowMs }), {
        flag: 'wx',
        mode: 0o600,
      });
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
      const owner = readStateFile(lockPath);
      const createdAt = Number(owner?.createdAt || 0);
      const staleByAge = !createdAt || nowMs - createdAt > PROBE_LOCK_STALE_MS;
      const deadOwner = Number.isInteger(Number(owner?.pid)) && Number(owner.pid) > 0 && !isPidAlive(owner.pid);
      if (staleByAge || deadOwner) {
        try {
          unlinkSync(lockPath);
        } catch {
          return null;
        }
        continue;
      }
      return null;
    }
  }
  return null;
}

function resolvePosixHelperBinary(name, env = process.env, fileExistsFn = isExecutableFile) {
  const pathEnv = env?.PATH || '';
  for (const dir of pathEnv.split(':')) {
    const clean = dir.trim();
    if (!clean) continue;
    const candidate = path.posix.join(clean, name);
    if (fileExistsFn(candidate, 'linux')) return candidate;
  }
  for (const fallback of [`/usr/bin/${name}`, `/bin/${name}`, `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`]) {
    if (fileExistsFn(fallback, 'linux')) return fallback;
  }
  return '';
}

export function resolveWindowsPowerShellBinary(env = process.env, fileExistsFn = isExecutableFile) {
  const sysRoot = String(env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows').trim() || 'C:\\Windows';
  const defaultPs = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (fileExistsFn(defaultPs, 'win32')) return defaultPs;

  const pathEnv = String(env?.PATH || env?.Path || '');
  for (const name of ['powershell.exe', 'pwsh.exe']) {
    for (const dir of pathEnv.split(';')) {
      const clean = dir.trim().replace(/^"|"$/g, '');
      if (!clean) continue;
      const candidate = path.win32.join(clean, name);
      if (fileExistsFn(candidate, 'win32')) return candidate;
    }
  }
  return '';
}

function hasStatusLinePtyRunner({ platform = process.platform, env = process.env, fileExistsFn = isExecutableFile, ptyRunnerFn = null } = {}) {
  if (ptyRunnerFn) return true;
  if (platform === 'win32') {
    return Boolean(resolveWindowsPowerShellBinary(env, fileExistsFn));
  }
  return (
    Boolean(resolvePosixHelperBinary('python3', env, fileExistsFn)) ||
    Boolean(resolvePosixHelperBinary('script', env, fileExistsFn))
  );
}

/**
 * Quote a single argument for Win32 CreateProcessW (`CommandLineToArgvW` rules).
 */
export function quoteWinArg(arg) {
  const s = String(arg ?? '');
  if (s.length > 0 && !/[\s"&|<>^()]/.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += '\\'.repeat(backslashes * 2);
  out += '"';
  return out;
}

/**
 * Build a Win32 CreateProcessW command line for `agy --settings <settingsFile>`.
 * Wraps `.cmd`/`.bat` shims via `cmd.exe /d /s /c "..."` so batch wrappers work cleanly in ConPTY.
 */
export function buildWindowsConPtyCommandLine({ cliPath, settingsFile, comSpec = 'cmd.exe' } = {}) {
  const inner = `${quoteWinArg(cliPath)} --settings ${quoteWinArg(settingsFile)}`;
  if (/\.(cmd|bat)$/i.test(String(cliPath || ''))) {
    return `${quoteWinArg(comSpec || 'cmd.exe')} /d /s /c "${inner}"`;
  }
  return inner;
}

async function detectGnuScript(scriptBin, env, execFileFn) {
  try {
    const res = await execFileFn(scriptBin, ['--version'], { timeout: 2000, env, encoding: 'utf8' });
    const out = `${res?.stdout || ''}\n${res?.stderr || ''}`.toLowerCase();
    return out.includes('util-linux');
  } catch {
    return process.platform === 'linux';
  }
}

function terminateProcessGroup(pid, signal) {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // ignore ESRCH
    }
  }
}

function isProcessGroupAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err2) {
      return err2?.code === 'EPERM';
    }
  }
}

function resolveProbeTierGraceMs(tierGraceMs, env = process.env) {
  if (tierGraceMs !== undefined && tierGraceMs !== null && tierGraceMs !== '') {
    const n = Number(tierGraceMs);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  const envRaw = env?.AGY_PROBE_TIER_GRACE_S;
  if (envRaw !== undefined && envRaw !== null && String(envRaw).trim() !== '') {
    const envSec = Number(envRaw);
    if (Number.isFinite(envSec) && envSec >= 0) return Math.round(envSec * 1000);
  }
  return PROBE_TIER_GRACE_MS;
}

async function pollStatuslineOutFile({
  outFile,
  timeoutMs = PROBE_TIMEOUT_MS,
  effTierGraceMs = PROBE_TIER_GRACE_MS,
  isExited,
  stopFn,
  waitExitFn,
  extraErrorFn = null,
}) {
  let capturedRaw = '';
  let timedOut = false;

  const readFileWriteTimeMs = (fallbackMs) => {
    try {
      const st = statSync(outFile);
      if (Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) {
        return Math.min(fallbackMs, Math.round(st.mtimeMs));
      }
    } catch {
      // ignore stat error
    }
    return fallbackMs;
  };

  const inspectPayload = (obj) => {
    const hasEmail = Boolean(
      extractEmailFromObject(obj) || (typeof obj.email === 'string' && EMAIL_RE.test(obj.email.trim()))
    );
    const q = obj.quota || obj.groups || obj.buckets;
    const hasQuota = Boolean(
      q && ((Array.isArray(q) && q.length > 0) || (typeof q === 'object' && Object.keys(q).length > 0))
    );
    const hasTier = Boolean(String(obj.plan_tier ?? obj.planTier ?? '').trim());
    const score = (hasEmail ? 2 : 0) + (hasQuota ? 2 : 0) + (hasTier ? 1 : 0);
    return { hasEmail, hasQuota, hasTier, score };
  };

  const deadlineAt = Date.now() + timeoutMs;
  let partialSinceMs = 0;
  let readyNoTierSinceMs = 0;
  let bestPartialRaw = '';
  let bestPartialAtMs = 0;
  let bestPartialMtimeMs = 0;
  let bestPartialScore = 0;
  let capturedScore = 0;
  let capturedAtMs = 0;
  while (Date.now() < deadlineAt) {
    if (existsSync(outFile)) {
      try {
        const text = readFileSync(outFile, 'utf8').trim();
        const pollNowMs = Date.now();
        const obj = text ? extractJsonObject(text) : null;
        if (obj) {
          const fileMtimeMs = readFileWriteTimeMs(pollNowMs);
          const { hasEmail, hasQuota, hasTier, score } = inspectPayload(obj);
          if (hasEmail && hasQuota && hasTier) {
            capturedRaw = text;
            capturedScore = score;
            capturedAtMs = fileMtimeMs;
            break;
          }
          if (hasEmail || hasQuota || hasTier) {
            const isContentChanged = text !== bestPartialRaw;
            const isMtimeChanged = fileMtimeMs > 0 && fileMtimeMs !== bestPartialMtimeMs;
            if (!bestPartialRaw || score > bestPartialScore || (score === bestPartialScore && (isContentChanged || isMtimeChanged))) {
              bestPartialRaw = text;
              bestPartialScore = score;
              bestPartialAtMs =
                isContentChanged && !isMtimeChanged && bestPartialMtimeMs > 0 ? pollNowMs : fileMtimeMs;
              bestPartialMtimeMs = fileMtimeMs;
            }
            if (hasEmail && hasQuota && !readyNoTierSinceMs) {
              readyNoTierSinceMs = pollNowMs;
            }
            if (!readyNoTierSinceMs) {
              if (!partialSinceMs) {
                partialSinceMs = pollNowMs;
              } else if (pollNowMs - partialSinceMs >= 8500) {
                capturedRaw = bestPartialRaw;
                capturedScore = bestPartialScore;
                capturedAtMs = bestPartialAtMs;
                break;
              }
            }
          }
          if (readyNoTierSinceMs > 0 && pollNowMs - readyNoTierSinceMs >= effTierGraceMs) {
            capturedRaw = bestPartialRaw;
            capturedScore = bestPartialScore;
            capturedAtMs = bestPartialAtMs;
            break;
          }
        }
      } catch {
        // Wait for complete atomic write
      }
    }
    if (isExited()) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  if (!capturedRaw && Date.now() >= deadlineAt && !bestPartialRaw) {
    timedOut = true;
  }

  await stopFn();
  if (typeof waitExitFn === 'function') {
    await waitExitFn();
  }

  // Final quiescent read after shutdown: upgrade to a more complete frame (e.g. plan_tier
  // flushed right before termination) even when an earlier grace-expired partial was selected,
  // and preserve any parser-supported payload (e.g. nested command.data.quota) when no
  // earlier candidate was captured.
  if (capturedScore < 5 && existsSync(outFile)) {
    try {
      const finalText = readFileSync(outFile, 'utf8').trim();
      const finalObj = finalText ? extractJsonObject(finalText) : null;
      if (finalObj) {
        const { score } = inspectPayload(finalObj);
        const baselineScore = capturedRaw ? capturedScore : bestPartialScore;
        if (score > 0 && (capturedRaw ? score > baselineScore : score >= baselineScore)) {
          capturedRaw = finalText;
          capturedScore = score;
          capturedAtMs = readFileWriteTimeMs(Date.now());
        } else if (!capturedRaw && !bestPartialRaw && finalText) {
          capturedRaw = finalText;
          capturedAtMs = readFileWriteTimeMs(Date.now());
        }
      } else if (!capturedRaw && !bestPartialRaw && finalText) {
        capturedRaw = finalText;
        capturedAtMs = readFileWriteTimeMs(Date.now());
      }
    } catch {
      // ignore
    }
  }
  if (!capturedRaw && bestPartialRaw) {
    capturedRaw = bestPartialRaw;
    capturedAtMs = bestPartialAtMs || readFileWriteTimeMs(Date.now());
  }

  if (!capturedRaw) {
    const extraErr = typeof extraErrorFn === 'function' ? extraErrorFn() : null;
    if (extraErr) return extraErr;
    return {
      ok: false,
      code: timedOut ? 'timeout' : 'probe_empty',
      error: timedOut
        ? `statusLine PTY probe timed out after ${timeoutMs}ms`
        : 'statusLine PTY probe exited without capturing identity JSON',
    };
  }

  return { ok: true, stdout: capturedRaw, capturedAt: capturedAtMs || Date.now() };
}

async function runWindowsConPtyStatusline({
  cliPath,
  env = process.env,
  timeoutMs = PROBE_TIMEOUT_MS,
  tierGraceMs = undefined,
  fileExistsFn = isExecutableFile,
} = {}) {
  const psBin = resolveWindowsPowerShellBinary(env, fileExistsFn);
  if (!psBin) {
    return {
      ok: false,
      code: 'no_pty_helper',
      error: 'PowerShell is not available for Windows ConPTY statusLine probe',
    };
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'agy-lens-sl-'));
  try {
    const outFile = path.join(tmpDir, 'statusline.json');
    const stopFile = path.join(tmpDir, 'stop.flag');
    const hookMjs = path.join(tmpDir, 'hook.mjs');
    const hookCmd = path.join(tmpDir, 'hook.cmd');
    const settingsFile = path.join(tmpDir, 'settings.json');
    const ps1File = path.join(tmpDir, 'conpty_runner.ps1');

    writeFileSync(
      hookMjs,
      [
        "import { readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';",
        "import path from 'node:path';",
        'const dest = process.argv[2];',
        "const input = readFileSync(0, 'utf8');",
        'const tmp = path.join(path.dirname(dest), `statusline.${process.pid}.${Date.now()}.tmp`);',
        "writeFileSync(tmp, input, 'utf8');",
        'for (let i = 0; i < 3; i++) {',
        '  try { renameSync(tmp, dest); break; } catch (err) {',
        '    if (i === 2) { try { unlinkSync(tmp); } catch {} throw err; }',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
    const isElectronNode =
      Boolean(env?.ELECTRON_RUN_AS_NODE || process.env.ELECTRON_RUN_AS_NODE) ||
      !/node(\.exe)?$/i.test(path.basename(process.execPath || ''));
    writeFileSync(
      hookCmd,
      `@echo off\r\n${isElectronNode ? 'set "ELECTRON_RUN_AS_NODE=1"\r\n' : ''}"${process.execPath}" "%~dp0hook.mjs" "%~dp0statusline.json"\r\n`,
      'utf8'
    );
    writeFileSync(
      settingsFile,
      JSON.stringify({
        statusLine: {
          type: 'command',
          command: hookCmd.includes(' ') ? `"${hookCmd}"` : hookCmd,
          enabled: true,
        },
      }),
      'utf8'
    );

    // Use in-memory Reflection.Emit P/Invoke instead of `Add-Type -Language CSharp` so Windows
    // PowerShell 5.1 never spawns `csc.exe` (which flashes a visible black console window when
    // launched from a windowless/hidden Node.js parent process).
    const psScript = `
param(
  [Parameter(Mandatory=$true)][string]$CommandLine,
  [Parameter(Mandatory=$true)][string]$WorkDir,
  [Parameter(Mandatory=$true)][string]$StopFile,
  [int]$TimeoutMs = 17500
)
$ErrorActionPreference = 'Stop'

$asmName = New-Object System.Reflection.AssemblyName('AgyLensConPtyNative')
$ab = [System.Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($asmName, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
$mb = $ab.DefineDynamicModule('NativeMod')
$tb = $mb.DefineType('K32', 'Public, Abstract, Sealed')
$cc = [System.Runtime.InteropServices.CallingConvention]::Winapi
$csU = [System.Runtime.InteropServices.CharSet]::Unicode
$csA = [System.Runtime.InteropServices.CharSet]::Auto
$mAttr = [System.Reflection.MethodAttributes]'Public, Static, HideBySig, PinvokeImpl'

$dllImpCtor = [System.Runtime.InteropServices.DllImportAttribute].GetConstructor(@([string]))
$dllImpFields = @(
  [System.Runtime.InteropServices.DllImportAttribute].GetField('SetLastError'),
  [System.Runtime.InteropServices.DllImportAttribute].GetField('CharSet'),
  [System.Runtime.InteropServices.DllImportAttribute].GetField('CallingConvention')
)
function Add-K32PInvoke($name, $ret, $params, $charSet = $csA) {
  $mi = $tb.DefineMethod($name, $mAttr, $ret, $params)
  $cab = New-Object System.Reflection.Emit.CustomAttributeBuilder($dllImpCtor, @('kernel32.dll'), $dllImpFields, @($true, $charSet, $cc))
  $mi.SetCustomAttribute($cab)
  $mi.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
}

$intPtrRef = [IntPtr].MakeByRefType()
Add-K32PInvoke 'CreatePipe' ([bool]) @($intPtrRef, $intPtrRef, [IntPtr], [uint32])
Add-K32PInvoke 'CreatePseudoConsole' ([int]) @([int], [IntPtr], [IntPtr], [uint32], $intPtrRef)
Add-K32PInvoke 'ClosePseudoConsole' ([void]) @([IntPtr])
Add-K32PInvoke 'InitializeProcThreadAttributeList' ([bool]) @([IntPtr], [int], [int], $intPtrRef)
Add-K32PInvoke 'UpdateProcThreadAttribute' ([bool]) @([IntPtr], [uint32], [IntPtr], [IntPtr], [IntPtr], [IntPtr], [IntPtr])
Add-K32PInvoke 'DeleteProcThreadAttributeList' ([void]) @([IntPtr])
Add-K32PInvoke 'CreateProcessW' ([bool]) @([IntPtr], [System.Text.StringBuilder], [IntPtr], [IntPtr], [bool], [uint32], [IntPtr], [string], [IntPtr], [IntPtr]) $csU
Add-K32PInvoke 'CreateJobObjectW' ([IntPtr]) @([IntPtr], [IntPtr]) $csU
Add-K32PInvoke 'SetInformationJobObject' ([bool]) @([IntPtr], [int], [IntPtr], [uint32])
Add-K32PInvoke 'WaitForSingleObject' ([uint32]) @([IntPtr], [uint32])
Add-K32PInvoke 'TerminateProcess' ([bool]) @([IntPtr], [uint32])
Add-K32PInvoke 'CloseHandle' ([bool]) @([IntPtr])
$K32 = $tb.CreateType()

$hInRead = [IntPtr]::Zero; $hInWrite = [IntPtr]::Zero
$hOutRead = [IntPtr]::Zero; $hOutWrite = [IntPtr]::Zero
$hPC = [IntPtr]::Zero; $attrList = [IntPtr]::Zero; $hJob = [IntPtr]::Zero
$siBuf = [IntPtr]::Zero; $piBuf = [IntPtr]::Zero; $jBuf = [IntPtr]::Zero; $jobListPtr = [IntPtr]::Zero
$hProc = [IntPtr]::Zero; $hThread = [IntPtr]::Zero
$fs = $null
$attrInit = $false
try {
  if (-not $K32::CreatePipe([ref]$hInRead, [ref]$hInWrite, [IntPtr]::Zero, 0)) {
    throw ('CONPTY_PIPE_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  if (-not $K32::CreatePipe([ref]$hOutRead, [ref]$hOutWrite, [IntPtr]::Zero, 0)) {
    throw ('CONPTY_PIPE_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }

  $hr = $K32::CreatePseudoConsole((30 -shl 16) -bor 120, $hInRead, $hOutWrite, 0, [ref]$hPC)
  if ($hr -ne 0) {
    throw ('CONPTY_UNAVAILABLE:0x' + $hr.ToString('X'))
  }
  [void]$K32::CloseHandle($hInRead); $hInRead = [IntPtr]::Zero
  [void]$K32::CloseHandle($hOutWrite); $hOutWrite = [IntPtr]::Zero

  $ptrSz = [IntPtr]::Size
  $hJob = $K32::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)
  if ($hJob -eq [IntPtr]::Zero) {
    throw ('CONPTY_JOB_CREATE_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $jSz = if ($ptrSz -eq 8) { 144 } else { 112 }
  $jBuf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($jSz)
  for ($i = 0; $i -lt $jSz; $i++) { [System.Runtime.InteropServices.Marshal]::WriteByte($jBuf, $i, 0) }
  [System.Runtime.InteropServices.Marshal]::WriteInt32($jBuf, 16, 0x00002000)
  if (-not $K32::SetInformationJobObject($hJob, 9, $jBuf, [uint32]$jSz)) {
    throw ('CONPTY_JOB_CONFIG_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $jobListPtr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($ptrSz)
  [System.Runtime.InteropServices.Marshal]::WriteIntPtr($jobListPtr, 0, $hJob)

  $lpSize = [IntPtr]::Zero
  [void]$K32::InitializeProcThreadAttributeList([IntPtr]::Zero, 2, 0, [ref]$lpSize)
  $attrList = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($lpSize)
  if (-not $K32::InitializeProcThreadAttributeList($attrList, 2, 0, [ref]$lpSize)) {
    throw ('CONPTY_ATTR_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $attrInit = $true
  if (-not $K32::UpdateProcThreadAttribute($attrList, 0, [IntPtr]0x00020016, $hPC, [IntPtr]$ptrSz, [IntPtr]::Zero, [IntPtr]::Zero)) {
    throw ('CONPTY_ATTR_UPDATE_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  # Atomically bind the child into the KILL_ON_JOB_CLOSE Job Object inside CreateProcessW
  # via PROC_THREAD_ATTRIBUTE_JOB_LIST (0x0002000D) so no suspended orphan window exists.
  if (-not $K32::UpdateProcThreadAttribute($attrList, 0, [IntPtr]0x0002000D, $jobListPtr, [IntPtr]$ptrSz, [IntPtr]::Zero, [IntPtr]::Zero)) {
    throw ('CONPTY_JOB_ATTR_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }

  $siSz = if ($ptrSz -eq 8) { 112 } else { 72 }
  $siBuf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($siSz)
  for ($i = 0; $i -lt $siSz; $i++) { [System.Runtime.InteropServices.Marshal]::WriteByte($siBuf, $i, 0) }
  [System.Runtime.InteropServices.Marshal]::WriteInt32($siBuf, 0, $siSz)
  [System.Runtime.InteropServices.Marshal]::WriteInt32($siBuf, $(if ($ptrSz -eq 8) { 60 } else { 44 }), 1)
  [System.Runtime.InteropServices.Marshal]::WriteInt16($siBuf, $(if ($ptrSz -eq 8) { 64 } else { 48 }), 0)
  [System.Runtime.InteropServices.Marshal]::WriteIntPtr($siBuf, $(if ($ptrSz -eq 8) { 104 } else { 68 }), $attrList)

  $piSz = 2 * $ptrSz + 8
  $piBuf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($piSz)
  for ($i = 0; $i -lt $piSz; $i++) { [System.Runtime.InteropServices.Marshal]::WriteByte($piBuf, $i, 0) }

  $cmdBuf = New-Object System.Text.StringBuilder($CommandLine)
  # EXTENDED_STARTUPINFO_PRESENT (0x00080000); Job Object is attached atomically via attribute list.
  # Per Microsoft ConPTY guidance, do NOT combine CREATE_NO_WINDOW with PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE;
  # the headless ConPTY owns the child console so child & grandchild hooks stay invisible inside ConPTY.
  $flags = [uint32]0x00080000
  if (-not $K32::CreateProcessW([IntPtr]::Zero, $cmdBuf, [IntPtr]::Zero, [IntPtr]::Zero, $false, $flags, [IntPtr]::Zero, $WorkDir, $siBuf, $piBuf)) {
    throw ('CONPTY_SPAWN_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $hProc = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($piBuf, 0)
  $hThread = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($piBuf, $ptrSz)

  $sfh = New-Object Microsoft.Win32.SafeHandles.SafeFileHandle($hOutRead, $false)
  $fs = New-Object System.IO.FileStream($sfh, [System.IO.FileAccess]::Read, 4096, $false)
  $drainTask = $fs.CopyToAsync([System.IO.Stream]::Null)

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
    if (Test-Path -LiteralPath $StopFile) { break }
    if ($K32::WaitForSingleObject($hProc, 80) -eq 0) { break }
  }
} finally {
  if ($hProc -ne [IntPtr]::Zero) {
    try { [void]$K32::TerminateProcess($hProc, 0) } catch {}
    [void]$K32::CloseHandle($hProc)
  }
  if ($hThread -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hThread) }
  if ($hJob -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hJob) }
  if ($hPC -ne [IntPtr]::Zero) { $K32::ClosePseudoConsole($hPC) }
  if ($null -ne $fs) { try { $fs.Dispose() } catch {} }
  if ($hInRead -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hInRead) }
  if ($hInWrite -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hInWrite) }
  if ($hOutRead -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hOutRead) }
  if ($hOutWrite -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hOutWrite) }
  if ($attrInit) { $K32::DeleteProcThreadAttributeList($attrList) }
  if ($attrList -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($attrList) }
  if ($siBuf -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($siBuf) }
  if ($piBuf -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($piBuf) }
  if ($jBuf -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($jBuf) }
  if ($jobListPtr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($jobListPtr) }
}
`;
    writeFileSync(ps1File, psScript, 'utf8');

    const comSpec = String(env?.ComSpec || env?.COMSPEC || 'cmd.exe');
    const cmdLine = buildWindowsConPtyCommandLine({ cliPath, settingsFile, comSpec });
    const effTierGraceMs = resolveProbeTierGraceMs(tierGraceMs, env);
    const child = spawn(
      psBin,
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        ps1File,
        '-CommandLine',
        cmdLine,
        '-WorkDir',
        tmpDir,
        '-StopFile',
        stopFile,
        '-TimeoutMs',
        String(Math.max(1000, timeoutMs - 500)),
      ],
      {
        cwd: tmpDir,
        env: withNoAutoUpdateEnv(env),
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      }
    );

    let stderrBuf = '';
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += String(chunk).slice(0, 4096 - stderrBuf.length);
        }
      });
    }

    let exited = false;
    const exitPromise = new Promise((resolveExit) => {
      child.once('exit', () => {
        exited = true;
        resolveExit();
      });
      child.once('error', () => {
        exited = true;
        resolveExit();
      });
    });

    const stopWindowsRunner = async () => {
      try {
        writeFileSync(stopFile, '1', 'utf8');
      } catch {
        // ignore
      }
      if (!exited) {
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1500))]);
      }
      if (!exited && child.pid) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        try {
          await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            timeout: 3000,
            windowsHide: true,
          });
        } catch {
          // ignore already-exited errors
        }
      }
    };

    return await pollStatuslineOutFile({
      outFile,
      timeoutMs,
      effTierGraceMs,
      isExited: () => exited,
      stopFn: stopWindowsRunner,
      waitExitFn: () => Promise.race([exitPromise, new Promise((r) => setTimeout(r, 300))]),
      extraErrorFn: () => {
        if (stderrBuf.includes('CONPTY_UNAVAILABLE') || stderrBuf.includes('EntryPointNotFoundException')) {
          return {
            ok: false,
            code: 'conpty_unavailable',
            error: 'Windows ConPTY (CreatePseudoConsole) is unavailable on this OS build',
          };
        }
        return null;
      },
    });
  } finally {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 80));
        }
      }
    }
  }
}

async function runPosixPtyStatusline({
  cliPath,
  env = process.env,
  platform = process.platform,
  timeoutMs = PROBE_TIMEOUT_MS,
  tierGraceMs = undefined,
  fileExistsFn = isExecutableFile,
  execFileFn = execFileAsync,
} = {}) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'agy-lens-sl-'));
  try {
    chmodSync(tmpDir, 0o700);
    const outFile = path.join(tmpDir, 'statusline.json');
    const tmpOut = path.join(tmpDir, 'statusline.json.tmp');
    const hookFile = path.join(tmpDir, 'hook.sh');
    writeFileSync(
      hookFile,
      `#!/bin/sh\ncat > ${shellEscapePosix(tmpOut)} && mv ${shellEscapePosix(tmpOut)} ${shellEscapePosix(outFile)}\n`,
      { mode: 0o700 }
    );
    chmodSync(hookFile, 0o700);

    const settingsJson = JSON.stringify({
      statusLine: {
        type: 'command',
        command: hookFile,
        enabled: true,
      },
    });

    const pythonBin = resolvePosixHelperBinary('python3', env, fileExistsFn);
    let spawnCmd = '';
    let spawnArgs = [];

    let cliPidFile = '';
    if (pythonBin) {
      const pyScript = [
        'import ctypes, json, os, pty, select, signal, subprocess, sys, time',
        'out_file = sys.argv[1]',
        'cmd = sys.argv[2:]',
        'parent_pid = os.getpid()',
        'master, slave = pty.openpty()',
        'def _pdeath():',
        '  os.setsid()',
        '  if sys.platform.startswith("linux"):',
        '    try:',
        '      ctypes.CDLL("libc.so.6").prctl(1, signal.SIGTERM)',
        '    except Exception:',
        '      pass',
        '    if os.getppid() != parent_pid:',
        '      os._exit(1)',
        'proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True, preexec_fn=_pdeath)',
        'os.close(slave)',
        'def _pgroup_alive(pgid):',
        '  try:',
        '    os.killpg(pgid, 0)',
        '    return True',
        '  except ProcessLookupError:',
        '    return False',
        '  except PermissionError:',
        '    return True',
        '  except Exception:',
        '    return False',
        'def _cleanup_tree():',
        '  try:',
        '    os.killpg(proc.pid, signal.SIGTERM)',
        '  except Exception:',
        '    try:',
        '      proc.terminate()',
        '    except Exception:',
        '      pass',
        '  t_end = time.monotonic() + 0.6',
        '  while time.monotonic() < t_end:',
        '    if proc.poll() is not None and not _pgroup_alive(proc.pid):',
        '      break',
        '    time.sleep(0.04)',
        '  if _pgroup_alive(proc.pid) or proc.poll() is None:',
        '    try:',
        '      os.killpg(proc.pid, signal.SIGKILL)',
        '    except Exception:',
        '      try:',
        '        proc.kill()',
        '      except Exception:',
        '        pass',
        '  try:',
        '    proc.wait(timeout=0.4)',
        '  except Exception:',
        '    pass',
        '  try:',
        '    os.close(master)',
        '  except Exception:',
        '    pass',
        'def _on_sig(signum, _frame):',
        '  _cleanup_tree()',
        '  sys.exit(128 + signum)',
        'for _s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):',
        '  try:',
        '    signal.signal(_s, _on_sig)',
        '  except Exception:',
        '    pass',
        'deadline = time.monotonic() + float(os.environ.get("AGY_PROBE_TIMEOUT_S", "17.5"))',
        'tier_grace_s = float(os.environ.get("AGY_PROBE_TIER_GRACE_S", "3.0"))',
        'partial_since = None',
        'ready_no_tier_since = None',
        'try:',
        '  while time.monotonic() < deadline:',
        '    if os.path.exists(out_file) and os.path.getsize(out_file) > 2:',
        '      try:',
        '        with open(out_file, "r", encoding="utf-8", errors="ignore") as f:',
        '          d = json.load(f)',
        '        if isinstance(d, dict):',
        '          has_email = isinstance(d.get("email"), str) and "@" in d.get("email", "")',
        '          q = d.get("quota") or d.get("groups") or d.get("buckets")',
        '          has_quota = bool(q) and (isinstance(q, dict) and len(q) > 0 or isinstance(q, list) and len(q) > 0)',
        '          has_tier = bool(str(d.get("plan_tier") or d.get("planTier") or "").strip())',
        '          if has_email and has_quota and has_tier:',
        '            break',
        '          if has_email and has_quota and ready_no_tier_since is None:',
        '            ready_no_tier_since = time.monotonic()',
        '          if ready_no_tier_since is not None:',
        '            if time.monotonic() - ready_no_tier_since >= tier_grace_s:',
        '              break',
        '          elif has_email or has_quota or has_tier:',
        '            if partial_since is None:',
        '              partial_since = time.monotonic()',
        '            elif time.monotonic() - partial_since >= 8.5:',
        '              break',
        '      except Exception:',
        '        pass',
        '    if proc.poll() is not None:',
        '      break',
        '    r, _, _ = select.select([master], [], [], 0.08)',
        '    if r:',
        '      try:',
        '        os.read(master, 4096)',
        '      except OSError:',
        '        break',
        'finally:',
        '  _cleanup_tree()',
      ].join('\n');
      spawnCmd = pythonBin;
      spawnArgs = ['-c', pyScript, outFile, cliPath, '--settings', settingsJson];
    } else {
      const scriptBin = resolvePosixHelperBinary('script', env, fileExistsFn);
      if (!scriptBin) {
        return { ok: false, code: 'no_pty_helper', error: 'Neither python3 nor script PTY helper is available' };
      }
      const isGnu = await detectGnuScript(scriptBin, env, execFileFn);
      if (isGnu) cliPidFile = path.join(tmpDir, 'cli.pid');
      spawnCmd = scriptBin;
      spawnArgs = buildScriptPtyCommandArgs({ cliPath, settingsJson, platform, isGnu, pidFile: cliPidFile });
    }

    const effTierGraceMs = resolveProbeTierGraceMs(tierGraceMs, env);
    const childEnv = {
      ...withNoAutoUpdateEnv(env),
      AGY_PROBE_TIMEOUT_S: String(Math.max(1, (timeoutMs - 500) / 1000)),
      AGY_PROBE_TIER_GRACE_S: String(effTierGraceMs / 1000),
    };
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: tmpDir,
      env: childEnv,
      detached: true,
      stdio: 'ignore',
    });

    let exited = false;

    const exitPromise = new Promise((resolveExit) => {
      child.once('exit', () => {
        exited = true;
        resolveExit();
      });
      child.once('error', () => {
        exited = true;
        resolveExit();
      });
    });

    const readTrackedCliPid = () => {
      if (!cliPidFile || !existsSync(cliPidFile)) return 0;
      try {
        const n = Number(readFileSync(cliPidFile, 'utf8').trim());
        return Number.isInteger(n) && n > 0 ? n : 0;
      } catch {
        return 0;
      }
    };

    const stopChildGroup = async () => {
      const pids = new Set();
      if (child.pid) pids.add(child.pid);
      const trackedCli = readTrackedCliPid();
      if (trackedCli) pids.add(trackedCli);
      if (pids.size === 0) return;

      for (const p of pids) terminateProcessGroup(p, 'SIGTERM');
      const anyAlive = () => {
        const lateCli = readTrackedCliPid();
        if (lateCli) pids.add(lateCli);
        for (const p of pids) {
          if (isProcessGroupAlive(p)) return true;
        }
        return !exited;
      };

      const graceEnd = Date.now() + PROBE_SIGKILL_GRACE_MS;
      while (Date.now() < graceEnd) {
        if (!anyAlive()) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (anyAlive()) {
        for (const p of pids) terminateProcessGroup(p, 'SIGKILL');
        const killEnd = Date.now() + 300;
        while (Date.now() < killEnd) {
          if (!anyAlive()) break;
          await new Promise((r) => setTimeout(r, 40));
        }
      }
    };

    return await pollStatuslineOutFile({
      outFile,
      timeoutMs,
      effTierGraceMs,
      isExited: () => exited,
      stopFn: stopChildGroup,
      waitExitFn: () => Promise.race([exitPromise, new Promise((r) => setTimeout(r, 150))]),
    });
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

/**
 * On-demand isolated PTY statusLine probe (`agy_cli_statusline_probe`).
 * Supports POSIX PTY (Linux/macOS via python3/script) and Windows ConPTY (Win10 1809+).
 * Guardrails:
 * - Never modifies `~/.gemini/antigravity-cli/settings.json`
 * - Writes zero user input to PTY
 * - Cross-process single-flight lock + 60s TTL result cache + 18s hard timeout
 * - Clean process-tree teardown (POSIX process group SIGTERM->SIGKILL; Windows Job Object KILL_ON_JOB_CLOSE)
 * - Failure exponential backoff with automatic recovery on next successful probe
 */
export async function probeIdentityOnDemand({
  dataDir,
  force = false,
  reason = 'manual',
  cliPath = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  timeoutMs = PROBE_TIMEOUT_MS,
  tierGraceMs = undefined,
  lockWaitMs = 300,
  nowFn = () => Date.now(),
  fileExistsFn = isExecutableFile,
  execFileFn = execFileAsync,
  ptyRunnerFn = null,
} = {}) {
  const nowMs = nowFn();

  if (!dataDir) {
    return { ok: false, code: 'missing_data_dir', error: 'dataDir is required for identity probe', snapshot: null };
  }

  const cachePath = path.join(dataDir, PROBE_CACHE_FILENAME);
  const probeStatePath = path.join(dataDir, PROBE_STATE_FILENAME);
  const lockPath = path.join(dataDir, PROBE_LOCK_FILENAME);

  const readValidCache = (refNowMs) => {
    const cached = readStateFile(cachePath);
    if (
      cached &&
      typeof cached === 'object' &&
      Number.isFinite(Number(cached.capturedAt)) &&
      refNowMs - Number(cached.capturedAt) < PROBE_CACHE_TTL_MS &&
      refNowMs - Number(cached.capturedAt) >= -60_000
    ) {
      return cached;
    }
    return null;
  };

  if (!force) {
    const cached = readValidCache(nowMs);
    if (cached) {
      return {
        ok: true,
        code: 'cached',
        cached: true,
        source: 'agy_cli_statusline_probe',
        reason,
        snapshot: cached,
        ...cached,
      };
    }

    const probeState = readStateFile(probeStatePath);
    const backoffUntil = Number(probeState?.backoffUntil || 0);
    if (backoffUntil > nowMs) {
      return {
        ok: false,
        code: 'backoff',
        reason,
        retryAfterMs: backoffUntil - nowMs,
        backoffUntil,
        consecutiveFailures: Number(probeState?.consecutiveFailures || 0),
        error: probeState?.lastError || 'statusLine identity probe is in failure backoff',
        snapshot: null,
      };
    }
  }

  const dirKey = path.resolve(dataDir);
  if (probeInFlightByDir.has(dirKey)) {
    return probeInFlightByDir.get(dirKey);
  }

  const runPromise = (async () => {
    let releaseLock = tryAcquireProbeLock(lockPath, nowFn());
    if (!releaseLock && lockWaitMs > 0) {
      const waitEnd = nowFn() + lockWaitMs;
      while (nowFn() < waitEnd) {
        await new Promise((r) => setTimeout(r, 50));
        if (!force) {
          const fresh = readValidCache(nowFn());
          if (fresh) {
            return {
              ok: true,
              code: 'cached',
              cached: true,
              source: 'agy_cli_statusline_probe',
              reason,
              snapshot: fresh,
              ...fresh,
            };
          }
        }
        releaseLock = tryAcquireProbeLock(lockPath, nowFn());
        if (releaseLock) break;
      }
    }

    if (!releaseLock) {
      return {
        ok: false,
        code: 'probe_in_progress',
        reason,
        error: 'Identity probe already in progress in another process',
        snapshot: null,
      };
    }

    const recordFailure = (code, message) => {
      const failNow = nowFn();
      const prev = readStateFile(probeStatePath);
      const consecutiveFailures = Number(prev?.consecutiveFailures || 0) + 1;
      const delayMs = Math.min(
        PROBE_BACKOFF_MAX_MS,
        PROBE_BACKOFF_BASE_MS * Math.pow(2, Math.min(5, consecutiveFailures - 1))
      );
      const backoffUntil = failNow + delayMs;
      try {
        writeJsonAtomic(
          probeStatePath,
          {
            consecutiveFailures,
            lastFailureAt: failNow,
            backoffUntil,
            lastErrorCode: code,
            lastError: message,
          },
          true
        );
      } catch {
        // ignore state write error
      }
      return {
        ok: false,
        code,
        reason,
        consecutiveFailures,
        backoffUntil,
        retryAfterMs: delayMs,
        error: message,
        snapshot: null,
      };
    };

    try {
      const resolvedCli = resolveAgyCliPath({ cliPath, env, platform, homeDir, fileExistsFn });
      if (!resolvedCli) {
        return recordFailure('not_installed', 'agy CLI not found');
      }

      const runner =
        ptyRunnerFn || (platform === 'win32' ? runWindowsConPtyStatusline : runPosixPtyStatusline);
      const raw = await runner({
        cliPath: resolvedCli,
        env,
        platform,
        timeoutMs,
        tierGraceMs,
        fileExistsFn,
        execFileFn,
      });

      if (!raw || !raw.ok) {
        return recordFailure(raw?.code || 'probe_failed', raw?.error || 'statusLine PTY probe failed');
      }

      const captureNow =
        Number.isFinite(Number(raw.capturedAt)) && Number(raw.capturedAt) > 0
          ? Math.round(Number(raw.capturedAt))
          : nowFn();
      const parsed = parseStatuslineIdentityPayload(raw.payload ?? raw.stdout, captureNow, {
        requireEmptyConversationId: true,
      });
      if (!parsed.ok) {
        return recordFailure(parsed.code || 'parse_error', parsed.error || 'Failed to parse statusLine probe output');
      }

      const snapshot = {
        ...parsed,
        source: 'agy_cli_statusline_probe',
        reason,
      };
      try {
        writeJsonAtomic(cachePath, snapshot, true);
        writeJsonAtomic(
          probeStatePath,
          {
            consecutiveFailures: 0,
            lastFailureAt: null,
            backoffUntil: 0,
            lastErrorCode: '',
            lastError: '',
            lastSuccessAt: captureNow,
          },
          true
        );
      } catch {
        // ignore cache write errors
      }

      return {
        ok: true,
        code: 'ok',
        cached: false,
        source: 'agy_cli_statusline_probe',
        reason,
        snapshot,
        ...snapshot,
      };
    } finally {
      releaseLock();
    }
  })();

  probeInFlightByDir.set(dirKey, runPromise);
  try {
    return await runPromise;
  } finally {
    if (probeInFlightByDir.get(dirKey) === runPromise) {
      probeInFlightByDir.delete(dirKey);
    }
  }
}

/**
 * Return the freshest identity snapshot across the on-demand probe cache and
 * the strictly read-only passive `cli_identity.json` bridge within `maxAgeMs`.
 */
export function getLatestIdentitySnapshot(
  dataDir,
  maxAgeMs = BRIDGE_DEFAULT_MAX_AGE_MS,
  nowMs = Date.now()
) {
  if (!dataDir) return null;
  const candidates = [];

  const cachedProbe = readStateFile(path.join(dataDir, PROBE_CACHE_FILENAME));
  if (
    cachedProbe &&
    typeof cachedProbe === 'object' &&
    Number.isFinite(Number(cachedProbe.capturedAt)) &&
    nowMs - Number(cachedProbe.capturedAt) <= maxAgeMs &&
    nowMs - Number(cachedProbe.capturedAt) >= -60_000
  ) {
    candidates.push({ ...cachedProbe, source: cachedProbe.source || 'agy_cli_statusline_probe' });
  }

  const bridge = readStatuslineBridgeSnapshot(dataDir, { maxAgeMs, nowMs });
  if (bridge.ok && bridge.snapshot) {
    candidates.push(bridge.snapshot);
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Number(b.capturedAt || 0) - Number(a.capturedAt || 0));
  return candidates[0];
}
