/**
 * Drive only the official CLI's non-browser flow. Credentials stay with agy.
 * Never retain submitted input, echo process output, or expose a session to read-only viewers.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import os from 'node:os';

import { resolveAgyCliPath } from './auto_quota.mjs';

const DEFAULT_SESSION_TTL_MS = 5 * 60_000;
const CALLBACK = 'https://antigravity.google/oauth-callback';
const UPGRADE_HINT = 'Update the official agy CLI to 1.5.28 or later in Settings to use CLI sign-in.';

export function extractVerifiedOAuthUrl(text) {
  const raw = text.match(/(?:^|\s)(https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s]+)/)?.[1];
  if (!raw || raw.includes('#')) return '';
  let params;
  try {
    params = new URL(raw).searchParams;
  } catch {
    return '';
  }
  for (const key of ['client_id', 'state', 'code_challenge', 'code_challenge_method', 'redirect_uri']) {
    if (params.getAll(key).length !== 1 || !params.get(key).trim()) return '';
  }
  return params.get('code_challenge_method') === 'S256' && params.get('redirect_uri') === CALLBACK ? raw : '';
}

export function hasAuthCodePrompt(text) {
  return /\bpaste (?:the )?authorization code\b/i.test(text);
}

export function validateAuthCodeInput(code) {
  if (typeof code !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(code)) {
    return { ok: false, error: 'Enter a code or callback URL without whitespace or control characters.' };
  }
  if (code.startsWith(CALLBACK + '?') && !code.includes('#')) {
    const codes = new URL(code).searchParams.getAll('code');
    if (codes.length === 1 && /^[\x21-\x7e]+$/.test(codes[0])) return { ok: true, code };
  } else if (code.length >= 8 && code.length <= 2048 && !/[:?#\\]|^\/\//.test(code)) {
    return { ok: true, code };
  }
  return { ok: false, error: 'Expected an 8–2048 character authorization code or a full Antigravity callback URL.' };
}

function supportedVersion(text) {
  const match = text.match(/\bv?(\d+)\.(\d+)\.(\d+)\b/);
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 28)));
}

function stopChild(child) {
  if (!child) return;
  const kill = (signal) => {
    if (child.exitCode != null || child.signalCode != null) return;
    try {
      child.kill(signal);
    } catch {
      // Process may already have exited.
    }
  };
  child.stdin?.end();
  kill('SIGTERM');
  const timer = setTimeout(() => kill('SIGKILL'), 1000);
  timer.unref();
  child.once('exit', () => clearTimeout(timer));
}

export function createCliLoginWizard({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  resolveCliPathFn = resolveAgyCliPath,
  spawnImpl = spawn,
  execFileImpl = execFile,
  acquireAuthOpLockFn = null,
  onPostLoginSync = null,
  nowFn = () => Date.now(),
} = {}) {
  const options = {
    env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    windowsHide: true,
    cwd: os.tmpdir(),
  };
  let session = null;
  let closed = false;

  function getStatus({ readOnly = false } = {}) {
    const visible = readOnly ? null : session;
    const awaiting = visible?.state === 'awaiting_code';
    const currentEmail = visible?.currentEmail || '';
    return {
      supported: true,
      platform,
      isRemoteSsh: Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY),
      defaultExpanded: true,
      state: session?.state || 'idle',
      sessionId: visible?.id || '',
      mode: session?.mode || '',
      currentEmail,
      currentAccount: currentEmail ? { signedIn: true, email: currentEmail } : null,
      authUrl: awaiting ? visible.authUrl : '',
      awaitingCodePrompt: awaiting,
      pkceVerified: awaiting,
      errorCode: visible?.errorCode || '',
      error: visible?.error || '',
      result: visible?.result || null,
      startedAt: session?.startedAt ?? null,
      expiresAt: session?.expiresAt ?? null,
      readOnly: Boolean(readOnly),
    };
  }

  function finish(s, state, errorCode = '', error = '') {
    if (!s.active) return;
    s.active = false;
    s.state = state;
    s.errorCode = errorCode;
    s.error = error;
    s.authUrl = '';
    clearTimeout(s.timer);
    stopChild(s.child);
    s.child = null;
    s.releaseLock?.({ discardPending: s.loginCompleted });
    s.releaseLock = null;
  }

  // Track short-lived probes too, so cancellation cannot leave a status check running.
  async function probe(s, args) {
    const result = await new Promise((resolve) => {
      const done = (err, stdout = '', stderr = '') => resolve({
        code: err ? err.code ?? -1 : 0,
        text: `${stdout}\n${stderr}`,
      });
      const child = execFileImpl(s.cliPath, args, { ...options, timeout: 10_000, killSignal: 'SIGKILL' }, done);
      if (child?.then) {
        child.then(({ stdout, stderr, code }) => done(code ? { code } : null, stdout, stderr), done);
      } else {
        s.child = child;
      }
    });
    s.child = null;
    return result;
  }

  async function signedInEmail(s) {
    const { code, text } = await probe(s, ['login', '--status']);
    if (code === 1) return '';
    const email = code === 0 && text.match(/^\s*Signed in as ([^\s@]+@[^\s@]+)(?=\s|$)/im)?.[1];
    if (!email) throw new Error('Invalid CLI login status');
    return email;
  }

  async function verifyAndSync(s) {
    s.state = 'verifying';
    let email;
    try {
      email = await signedInEmail(s);
    } catch {
      // Never forward raw CLI output.
    }
    if (!s.active) return;
    if (!email) {
      finish(s, 'error', 'verify_failed', 'Could not verify sign-in with agy login --status.');
      return;
    }
    s.currentEmail = email;
    const completedAtMs = nowFn();
    let sync;
    try {
      sync = await onPostLoginSync?.({ wizardCompletedAtMs: completedAtMs, email });
    } catch (err) {
      sync = { ok: false, error: err?.message };
    }
    if (!s.active) return;
    const failed = sync?.ok === false || ['error', 'failed'].includes(sync?.status);
    s.result = {
      authenticated: true,
      email,
      completedAtMs,
      syncOk: !failed,
      syncError: failed ? sync?.error || sync?.code || 'Quota alignment failed' : '',
      status: sync?.status || (failed ? 'sync_failed' : 'synced'),
      accountId: sync?.accountId || null,
      switchNotice: sync?.switchNotice || null,
      proposal: sync?.proposal || null,
    };
    finish(s, 'done');
  }

  function beginLogin(s) {
    s.state = 'awaiting_url';
    let child;
    try {
      child = spawnImpl(s.cliPath, ['login', '--no-browser'], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      finish(s, 'error', 'spawn_failed', 'Could not start agy login.');
      return;
    }
    s.child = child;
    // The two pipes can arrive in either order, even between fragments of a URL.
    const output = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) {
      const stream = child[name];
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (!s.active || s.state !== 'awaiting_url') return;
        output[name] = (output[name] + chunk).slice(-32_768);
        const text = `${output.stdout}\n${output.stderr}`;
        if (!hasAuthCodePrompt(text)) return;
        const url = extractVerifiedOAuthUrl(text);
        if (!url) return;
        s.authUrl = url;
        s.state = 'awaiting_code';
        output.stdout = output.stderr = '';
      });
    }
    child.stdin.on('error', () => {
      if (s.child === child) finish(s, 'error', 'stdin_write_failed', 'Could not send input to agy login.');
    });
    child.once('error', () => finish(s, 'error', 'spawn_failed', 'Could not start agy login.'));
    function onExit(code) {
      if (!s.active || s.child !== child) return;
      s.child = null;
      if (code !== 0 || s.state !== 'submitting_code') {
        finish(s, 'error', 'login_failed', 'CLI sign-in did not complete. Please retry.');
        return;
      }
      s.loginCompleted = true;
      void verifyAndSync(s);
    }
    child.once('exit', onExit);
    child.once('close', onExit);
  }

  async function checkAndDispatch(s) {
    const version = await probe(s, ['--version']);
    if (!s.active) return;
    if (version.code !== 0 || !supportedVersion(version.text)) {
      finish(s, 'error', 'cli_upgrade_required', UPGRADE_HINT);
      return;
    }
    const help = await probe(s, ['login', '--help']);
    if (!s.active) return;
    const flags = help.text.split(/[\s,]+/);
    if (help.code !== 0 || !flags.includes('--no-browser') || !flags.includes('--status')) {
      finish(s, 'error', 'cli_upgrade_required', UPGRADE_HINT);
      return;
    }
    const email = await signedInEmail(s);
    if (!s.active) return;
    if (email) {
      s.currentEmail = email;
      s.state = 'confirm_switch';
    } else {
      beginLogin(s);
    }
  }

  async function start({ mode = 'auto', cliPath = '' } = {}) {
    if (closed) return { ok: false, code: 'wizard_closed', error: 'CLI login wizard has been closed' };
    if (session?.active) {
      return { ok: false, code: 'wizard_already_active', error: 'CLI sign-in already in progress', status: getStatus() };
    }
    const resolved = resolveCliPathFn({ cliPath, env, platform, homeDir });
    const binary = typeof resolved === 'string' ? resolved : resolved?.cliPath;
    if (!binary) return { ok: false, code: 'cli_missing', error: 'Official agy CLI not found' };

    const startedAt = nowFn();
    const s = {
      id: randomBytes(16).toString('hex'),
      active: true,
      state: 'checking',
      mode: ['login', 'switch'].includes(mode) ? mode : 'auto',
      cliPath: binary,
      startedAt,
      expiresAt: startedAt + sessionTtlMs,
      loginCompleted: false,
    };
    session = s;
    s.timer = setTimeout(() => finish(s, 'error', 'session_timeout', 'CLI sign-in timed out.'), sessionTtlMs);
    s.timer.unref();
    try {
      const release = await acquireAuthOpLockFn?.();
      if (!s.active) {
        release?.();
        return { ok: false, code: s.errorCode || 'cancelled', error: s.error || 'CLI sign-in cancelled' };
      }
      s.releaseLock = release;
    } catch {
      finish(s, 'error', 'lock_failed', 'Could not acquire the authentication lock.');
      return { ok: false, code: s.errorCode, error: s.error };
    }
    // Keep /start responsive while the UI polls /status.
    checkAndDispatch(s).catch(() => finish(s, 'error', 'probe_failed', 'Could not determine CLI sign-in status.'));
    return { ok: true, status: getStatus() };
  }

  const invalidSession = { ok: false, code: 'invalid_session', error: 'No matching active login wizard session' };

  function confirmSwitch({ sessionId } = {}) {
    if (!session?.active || session.id !== sessionId) return invalidSession;
    if (session.state !== 'confirm_switch') {
      return { ok: false, code: 'not_confirming_switch', error: 'CLI sign-in is not awaiting confirmation' };
    }
    session.mode = 'switch';
    beginLogin(session);
    return { ok: true, status: getStatus() };
  }

  function submitCode({ sessionId, code } = {}) {
    const s = session;
    if (!s?.active || s.id !== sessionId) return invalidSession;
    if (s.state !== 'awaiting_code') {
      return { ok: false, code: 'not_awaiting_code', error: 'CLI sign-in is not awaiting input' };
    }
    const check = validateAuthCodeInput(code);
    if (!check.ok) return { ok: false, code: 'invalid_code', error: check.error };
    s.state = 'submitting_code';
    s.authUrl = '';
    try {
      s.child.stdin.write(check.code + '\n');
    } catch {
      finish(s, 'error', 'stdin_write_failed', 'Could not send input to agy login.');
      return { ok: false, code: s.errorCode, error: s.error };
    } finally {
      code = check.code = '';
    }
    return { ok: true, status: getStatus() };
  }

  function cancel({ sessionId = '' } = {}) {
    if (sessionId && session?.id !== sessionId) return invalidSession;
    if (session?.active) finish(session, 'cancelled');
    return { ok: true, status: getStatus() };
  }

  function close() {
    closed = true;
    cancel();
  }

  return { getStatus, start, confirmSwitch, submitCode, cancel, close };
}
