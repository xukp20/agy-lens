import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createCliLoginWizard,
  extractVerifiedOAuthUrl,
  hasAuthCodePrompt,
  stripAnsi,
  validateAuthCodeInput,
} from '../sidecars/lens_panel/lib/cli_login_wizard.mjs';

test('extractVerifiedOAuthUrl reconstructs wrapped PKCE S256 URLs and rejects non-Google/non-PKCE URLs', () => {
  const wrapped = [
    'Open the URL below in your browser:',
    '────────────────────────────────────────',
    'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=12345.apps.googleusercontent.com',
    '&code_challenge=abc123XYZ&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback',
    '&response_type=code&state=xyz789──────────',
    '────────────────────────────────────────',
    'After authenticating, copy the code displayed in the browser and paste it below:',
    'authorization code...',
  ].join('\r\n');

  const url = extractVerifiedOAuthUrl(stripAnsi(wrapped));
  assert.ok(url.startsWith('https://accounts.google.com/o/oauth2/auth?'));
  assert.equal(new URL(url).searchParams.get('state'), 'xyz789');
  assert.equal(hasAuthCodePrompt(stripAnsi(wrapped)), true);

  // Reject non-PKCE URL
  const noPkce =
    'https://accounts.google.com/o/oauth2/auth?client_id=123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc';
  assert.equal(extractVerifiedOAuthUrl(noPkce), '');

  // Reject wrong host
  const evilHost =
    'https://evil.example.com/o/oauth2/auth?client_id=123&code_challenge=x&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc';
  assert.equal(extractVerifiedOAuthUrl(evilHost), '');
});

test('validateAuthCodeInput rejects control chars / injection and accepts clean OAuth codes', () => {
  assert.equal(validateAuthCodeInput('4/0AbCdefGhIjKlMnOpQrStUvWxYz-12345').ok, true);
  assert.equal(validateAuthCodeInput('short').ok, false);
  assert.equal(validateAuthCodeInput('4/0AbCdefGh\r\n/logout').ok, false);
  assert.equal(validateAuthCodeInput('4/0AbCdefGh\x1b[31m').ok, false);
  assert.equal(validateAuthCodeInput('has spaces inside code').ok, false);
});

test('CLI Login Wizard end-to-end POSIX PTY round-trip with fake CLI, lock exclusivity, single-submit, and read-only scrubbing', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX PTY wizard test runs on Linux/macOS');
    return;
  }

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-wiz-test-'));
  const codeCaptureFile = path.join(tmp, 'received_code.txt');
  const fakeCliPath = path.join(tmp, 'fake-agy');

  // Fake CLI that mimics official agy 1.5.27 OAuth PKCE prompt
  writeFileSync(
    fakeCliPath,
    `#!/usr/bin/env python3
import sys, time
sys.stdout.write("Welcome to the Antigravity CLI. You are currently not signed in.\\n")
sys.stdout.write("Select login method:\\n> 1. Google OAuth\\n")
sys.stdout.flush()
line1 = sys.stdin.readline()
sys.stdout.write("Open the URL below in your browser:\\n")
sys.stdout.write("https://accounts.google.com/o/oauth2/auth?client_id=test-client&code_challenge=CHAL123&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=ST999\\n")
sys.stdout.write("After authenticating, copy the code displayed in the browser and paste it below:\\n")
sys.stdout.write("authorization code...\\n")
sys.stdout.flush()
code = sys.stdin.readline().strip()
with open(${JSON.stringify(codeCaptureFile)}, "w") as f:
    f.write(code)
sys.stdout.write("Successfully authenticated!\\n")
sys.stdout.flush()
time.sleep(0.1)
`,
    'utf8'
  );
  chmodSync(fakeCliPath, 0o755);

  let lockAcquired = 0;
  let lockReleased = 0;
  let signedIn = false;
  let postSyncCalled = 0;

  const wizard = createCliLoginWizard({
    platform: process.platform,
    sessionTtlMs: 30_000,
    resolveCliPathFn: () => fakeCliPath,
    fetchUsageFn: async () => {
      if (!signedIn) return { ok: false, code: 'not_authenticated', error: 'Please sign in' };
      return { ok: true, stdout: '{}', stderr: '' };
    },
    acquireAuthOpLockFn: async () => {
      lockAcquired += 1;
      return () => {
        lockReleased += 1;
      };
    },
    onPostLoginSync: async ({ wizardCompletedAtMs }) => {
      postSyncCalled += 1;
      assert.ok(Number.isFinite(wizardCompletedAtMs));
      return {
        ok: true,
        status: 'synced',
        accountId: 'acc_new',
        detection: { step1: { email: 'wizard-user@example.com' } },
      };
    },
  });

  try {
    const startRes = await wizard.start({ mode: 'login' });
    assert.equal(startRes.ok, true);
    assert.equal(lockAcquired, 1);

    // Wait for awaiting_code (requires BOTH verified PKCE URL AND prompt)
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && wizard.getStatus().state !== 'awaiting_code') {
      await new Promise((r) => setTimeout(r, 100));
    }
    const stAwait = wizard.getStatus();
    assert.equal(stAwait.state, 'awaiting_code');
    assert.ok(stAwait.authUrl.includes('code_challenge_method=S256'));

    // Read-only view MUST scrub sessionId and authUrl
    const roSt = wizard.getStatus({ readOnly: true });
    assert.equal(roSt.sessionId, '');
    assert.equal(roSt.authUrl, '');

    // Wrong sessionId rejected
    const badSess = wizard.submitCode({ sessionId: 'wrong-nonce', code: '4/0TestCode123456' });
    assert.equal(badSess.ok, false);
    assert.equal(badSess.code, 'invalid_session');

    // Control char injection rejected without consuming session
    const badCtrl = wizard.submitCode({ sessionId: stAwait.sessionId, code: '4/0Test\n/logout' });
    assert.equal(badCtrl.ok, false);
    assert.equal(badCtrl.code, 'invalid_code');
    assert.equal(wizard.getStatus().state, 'awaiting_code');

    // Valid code submit -> single-submit atomic transition
    signedIn = true;
    const okSub = wizard.submitCode({ sessionId: stAwait.sessionId, code: '4/0ValidAuthCode98765' });
    assert.equal(okSub.ok, true);
    assert.equal(okSub.status.authUrl, '', 'authUrl must be cleared immediately on submit');

    // Second submit rejected
    const dupSub = wizard.submitCode({ sessionId: stAwait.sessionId, code: '4/0AnotherCode12345' });
    assert.equal(dupSub.ok, false);

    // Wait for verification + post-login sync
    const doneDeadline = Date.now() + 8000;
    while (Date.now() < doneDeadline && wizard.getStatus().state !== 'done') {
      await new Promise((r) => setTimeout(r, 100));
    }
    const finalSt = wizard.getStatus();
    assert.equal(finalSt.state, 'done');
    assert.equal(finalSt.result?.authenticated, true);
    assert.equal(finalSt.result?.email, 'wizard-user@example.com');
    assert.equal(postSyncCalled, 1);
    assert.equal(lockReleased, 1, 'auth op lock must be released on completion');
    assert.equal(readFileSync(codeCaptureFile, 'utf8').trim(), '4/0ValidAuthCode98765');
  } finally {
    wizard.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('CLI Login Wizard auto-detects signed-in session -> confirm_switch -> /logout -> OAuth flow', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX PTY wizard test runs on Linux/macOS');
    return;
  }

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-wiz-auto-'));
  const stateFile = path.join(tmp, 'signed_in.flag');
  writeFileSync(stateFile, '1', 'utf8');
  const fakeCliPath = path.join(tmp, 'fake-agy-switch');

  // Fake CLI that mimics real agy 1.5.27:
  // - When signed in: prints banner + `>` prompt + `ctx 0/512k`, waits for `/logout` + Enter, removes flag, exits.
  // - When signed out: prints OAuth menu + PKCE URL + authorization code prompt.
  writeFileSync(
    fakeCliPath,
    `#!/usr/bin/env python3
import os, sys, time
flag = ${JSON.stringify(stateFile)}
if os.path.exists(flag):
    sys.stdout.write("Antigravity CLI 1.5.27\\nold@example.com\\n/tmp\\n>\\ntmp | Neon High | ctx 0/512k 0%\\n")
    sys.stdout.flush()
    line = sys.stdin.readline().strip()
    if "/logout" in line:
        os.remove(flag)
        sys.stdout.write("Logged out successfully.\\n")
        sys.stdout.flush()
    time.sleep(0.05)
else:
    sys.stdout.write("Select login method:\\n> 1. Google OAuth\\n")
    sys.stdout.flush()
    sys.stdin.readline()
    sys.stdout.write("https://accounts.google.com/o/oauth2/auth?client_id=test-client&code_challenge=CHAL999&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=ST777\\nauthorization code...\\n")
    sys.stdout.flush()
    time.sleep(3)
`,
    'utf8'
  );
  chmodSync(fakeCliPath, 0o755);

  const wizard = createCliLoginWizard({
    platform: process.platform,
    sessionTtlMs: 30_000,
    resolveCliPathFn: () => fakeCliPath,
    getCurrentIdentityFn: () => ({ signedIn: true, email: 'old@example.com', planTier: 'Pro', accountName: 'OldAcc' }),
    fetchUsageFn: async () => {
      try {
        readFileSync(stateFile, 'utf8');
        return { ok: true, stdout: '{}', stderr: '' };
      } catch {
        return { ok: false, code: 'not_authenticated', error: 'Please sign in' };
      }
    },
  });

  try {
    const startRes = await wizard.start({ mode: 'auto' });
    assert.equal(startRes.ok, true);
    // Must return immediately in checking or confirm_switch without hanging HTTP
    const deadline1 = Date.now() + 5000;
    while (Date.now() < deadline1 && wizard.getStatus().state === 'checking') {
      await new Promise((r) => setTimeout(r, 50));
    }
    const stConfirm = wizard.getStatus();
    assert.equal(stConfirm.state, 'confirm_switch');
    assert.equal(stConfirm.currentAccount?.email, 'old@example.com');
    // Read-only view must NOT leak currentAccount email
    assert.equal(wizard.getStatus({ readOnly: true }).currentAccount, null);

    const confRes = wizard.confirmSwitch({ sessionId: stConfirm.sessionId });
    assert.equal(confRes.ok, true);
    assert.equal(confRes.status.state, 'logging_out');

    const deadline2 = Date.now() + 12000;
    while (Date.now() < deadline2 && wizard.getStatus().state !== 'awaiting_code') {
      await new Promise((r) => setTimeout(r, 100));
    }
    const stUrl = wizard.getStatus();
    assert.equal(stUrl.state, 'awaiting_code');
    assert.ok(stUrl.authUrl.includes('state=ST777'));
  } finally {
    wizard.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('CLI Login Wizard does NOT prematurely kill agy on pre-submit "not signed in" text during token exchange', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX PTY wizard test runs on Linux/macOS');
    return;
  }

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-wiz-nosig-'));
  const doneFlag = path.join(tmp, 'token_written.flag');
  const fakeCliPath = path.join(tmp, 'fake-agy-slow-exchange');

  // Reproduces real agy 1.5.27 output: prints "You are currently not signed in." before OAuth,
  // then echoes code + "Signing in..." and takes ~1.4s to finish token exchange before writing token flag.
  writeFileSync(
    fakeCliPath,
    `#!/usr/bin/env python3
import os, sys, time
flag = ${JSON.stringify(doneFlag)}
sys.stdout.write("Welcome to the Antigravity CLI. You are currently not signed in.\\nSelect login method:\\n> 1. Google OAuth\\n")
sys.stdout.flush()
sys.stdin.readline()
sys.stdout.write("https://accounts.google.com/o/oauth2/auth?client_id=test-client&code_challenge=CHAL2&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=ST2\\nauthorization code...\\n")
sys.stdout.flush()
code = sys.stdin.readline().strip()
sys.stdout.write("  Signing in...\\n")
sys.stdout.flush()
time.sleep(1.4)
with open(flag, "w") as f:
    f.write(code)
sys.stdout.write("Antigravity CLI 1.5.27\\n>\\ntmp | Neon High | ctx 0/512k 0%\\n")
sys.stdout.flush()
time.sleep(5)
`,
    'utf8'
  );
  chmodSync(fakeCliPath, 0o755);

  const wizard = createCliLoginWizard({
    platform: process.platform,
    sessionTtlMs: 30_000,
    resolveCliPathFn: () => fakeCliPath,
    fetchUsageFn: async () => {
      try {
        const c = readFileSync(doneFlag, 'utf8').trim();
        if (c) return { ok: true, stdout: '{}', stderr: '' };
      } catch {
        // not yet written
      }
      return { ok: false, code: 'not_authenticated', error: 'Please sign in' };
    },
    onPostLoginSync: async () => ({
      accountId: 'acc_new',
      status: 'synced',
      detection: { step1: { email: 'slow-exchange@example.com' } },
    }),
  });

  try {
    await wizard.start({ mode: 'auto' });
    const d1 = Date.now() + 8000;
    while (Date.now() < d1 && wizard.getStatus().state !== 'awaiting_code') {
      await new Promise((r) => setTimeout(r, 80));
    }
    const stAwait = wizard.getStatus();
    assert.equal(stAwait.state, 'awaiting_code');

    const sub = wizard.submitCode({ sessionId: stAwait.sessionId, code: '4/0SlowExchangeValidCode' });
    assert.equal(sub.ok, true);

    const d2 = Date.now() + 10_000;
    while (Date.now() < d2 && !['done', 'error'].includes(wizard.getStatus().state)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const finalSt = wizard.getStatus();
    assert.equal(finalSt.state, 'done', `expected done, got ${finalSt.state}: ${finalSt.error}`);
    assert.equal(finalSt.result?.email, 'slow-exchange@example.com');
  } finally {
    wizard.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('cli_login_wizard kills SIGTERM-ignoring grandchild CLI process cleanly with zero orphans on cancel', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX PTY orphan test');
    return;
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-wiz-orphan-'));
  const pidFile = path.join(tmp, 'grandchild.pid');
  const fakeCliPath = path.join(tmp, 'stubborn_agy');
  writeFileSync(
    fakeCliPath,
    `#!/usr/bin/env python3
import os, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open(${JSON.stringify(pidFile)}, "w") as f:
    f.write(str(os.getpid()))
sys.stdout.write("Select login method\\n")
sys.stdout.flush()
time.sleep(60)
`,
    'utf8'
  );
  chmodSync(fakeCliPath, 0o755);

  const wizard = createCliLoginWizard({
    platform: process.platform,
    sessionTtlMs: 30_000,
    resolveCliPathFn: () => fakeCliPath,
    fetchUsageFn: async () => ({ ok: false, code: 'not_authenticated', error: 'Please sign in' }),
  });

  let grandchildPid = 0;
  try {
    await wizard.start({ mode: 'auto' });
    const d1 = Date.now() + 5000;
    while (Date.now() < d1) {
      try {
        const raw = readFileSync(pidFile, 'utf8').trim();
        if (raw && Number(raw) > 1) {
          grandchildPid = Number(raw);
          break;
        }
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(grandchildPid > 1, 'stubborn grandchild CLI must have started');

    // Cancel session -> Python helper + Node escalation MUST kill the SIGTERM-ignoring grandchild!
    wizard.cancel();
    let alive = true;
    const d2 = Date.now() + 4500;
    while (Date.now() < d2) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 80));
      } catch (err) {
        if (err?.code === 'ESRCH') {
          alive = false;
          break;
        }
        throw err;
      }
    }
    assert.equal(alive, false, `grandchild PID ${grandchildPid} must not leak as orphan after cancel`);
  } finally {
    wizard.close();
    if (grandchildPid > 1) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // already dead
      }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI Login Wizard enables Windows ConPTY when PowerShell exists, degrades cleanly without it, and handles split UTF-8 chunks', async () => {
  const unsupportedWin = createCliLoginWizard({
    platform: 'win32',
    resolvePowerShellFn: () => '',
  });
  assert.equal(unsupportedWin.getStatus().supported, false);
  const startFail = await unsupportedWin.start({ mode: 'auto' });
  assert.equal(startFail.ok, false);
  assert.equal(startFail.code, 'unsupported_platform');

  // Supported Windows wizard with injected fake bidirectional helper
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const sentPayloads = [];
  let killed = false;
  let capturedCols = 0;

  const winWiz = createCliLoginWizard({
    platform: 'win32',
    env: {},
    resolveCliPathFn: () => 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe',
    resolvePowerShellFn: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    fetchUsageFn: async () => ({ ok: false, code: 'not_authenticated', error: 'Please sign in' }),
    spawnPtyHelperFn: ({ cols }) => {
      capturedCols = cols;
      const child = new EventEmitter();
      child.pid = 43210;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = () => {
        killed = true;
        child.exitCode = 0;
        child.emit('exit', 0);
        child.emit('close', 0);
      };
      child.stdin.on('data', (chunk) => {
        const lines = chunk.toString('utf8').split('\n').filter(Boolean);
        for (const l of lines) {
          if (l === 'CANCEL') {
            child.kill();
          } else if (l.startsWith('SEND:')) {
            const txt = Buffer.from(l.slice(5), 'base64').toString('utf8');
            sentPayloads.push(txt);
            if (txt === '\r') {
              // Emit a UTF-8 multi-byte box char split across two out frames + PKCE URL + prompt
              const msg = Buffer.from(
                '─ https://accounts.google.com/o/oauth2/auth?client_id=cid&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&code_challenge=abc123&code_challenge_method=S256&state=WIN99\nPaste authorization code... ',
                'utf8'
              );
              const part1 = msg.subarray(0, 2); // splits 3-byte '─' (0xE2 0x94 0x80)
              const part2 = msg.subarray(2);
              child.stdout.write(JSON.stringify({ type: 'out', b64: part1.toString('base64') }) + '\n');
              child.stdout.write(JSON.stringify({ type: 'out', b64: part2.toString('base64') }) + '\n');
            }
          }
        }
      });
      setTimeout(() => {
        child.stdout.write(JSON.stringify({ type: 'started', pid: 54321 }) + '\n');
        child.stdout.write(
          JSON.stringify({
            type: 'out',
            b64: Buffer.from('Select login method:\n> 1. Google OAuth\n', 'utf8').toString('base64'),
          }) + '\n'
        );
      }, 20);
      return child;
    },
  });

  try {
    const st0 = winWiz.getStatus();
    assert.equal(st0.supported, true, 'Windows with PowerShell must report supported=true');
    assert.equal(st0.defaultExpanded, false, 'Windows desktop must stay defaultExpanded=false like macOS');

    const res = await winWiz.start({ mode: 'auto' });
    assert.equal(res.ok, true);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && winWiz.getStatus().state !== 'awaiting_code') {
      await new Promise((r) => setTimeout(r, 30));
    }
    const st = winWiz.getStatus();
    assert.equal(st.state, 'awaiting_code');
    assert.equal(st.pkceVerified, true);
    assert.ok(st.authUrl.includes('state=WIN99'));
    assert.equal(capturedCols, 1000, 'Windows ConPTY should request wide 1000-col width to avoid URL wrapping');
    assert.ok(sentPayloads.includes('\r'), 'Wizard must press Enter on Google OAuth menu');

    winWiz.cancel();
    assert.equal(killed, true, 'Cancel must signal Windows helper to exit cleanly');
  } finally {
    winWiz.close();
  }
});
