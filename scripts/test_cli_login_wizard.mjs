import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  createCliLoginWizard,
  extractVerifiedOAuthUrl,
  hasAuthCodePrompt,
  validateAuthCodeInput,
} from '../sidecars/lens_panel/lib/cli_login_wizard.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';

const callback = 'https://antigravity.google/oauth-callback';
const url = 'https://accounts.google.com/o/oauth2/auth?client_id=cid&state=xyz&code_challenge=abc' +
  '&code_challenge_method=S256&redirect_uri=' + encodeURIComponent(callback);
const prompt = 'Paste the authorization code (or full callback URL) and press Enter:';
const signedIn = 'Signed in as old@example.com (Google OAuth).';
const signedInNew = 'Signed in as new@example.com (Google OAuth).';

test('require exact OAuth endpoint, redirect, PKCE S256 and explicit input prompt', () => {
  assert.equal(extractVerifiedOAuthUrl(`Open:\n${url}\r\n${prompt}`), url);
  for (const bad of [
    url.replace('https:', 'http:'), url.replace('accounts.google.com', 'accounts.google.com.evil'),
    url.replace('/auth?', '/auth/other?'), url.replace('S256', 'plain'),
    url.replace('oauth-callback', 'other'), url + '%2Fevil', url + '&redirect_uri=evil',
    url.replace('state=xyz', 'state='), url.replace('code_challenge=abc', 'challenge=abc'),
  ]) assert.equal(extractVerifiedOAuthUrl(bad), '');
  assert.ok(hasAuthCodePrompt(prompt));
  assert.ok(hasAuthCodePrompt('Paste the authorization code (or full callback URL)'));
  assert.ok(hasAuthCodePrompt('Paste authorization code:'));
  assert.equal(hasAuthCodePrompt('Waiting for authorization code'), false);
});

test('validate bare code and full callback without trimming or accepting alternate URLs', () => {
  const prefix = callback + '?code=';
  for (const code of ['4/0abcde', 'x'.repeat(2048), prefix + 'x'.repeat(4096 - prefix.length),
    callback + '?state=abc&code=4%2F0ValidCode']) {
    assert.deepEqual(validateAuthCodeInput(code), { ok: true, code });
  }
  for (const code of [null, 123, 'x'.repeat(7), 'x'.repeat(2049), prefix + 'x'.repeat(4097 - prefix.length),
    ' hasSpace', 'hasSpace ', 'has\tTab123', 'abc\n1234567', 'abcd1234\r', 'abcd1234\x1b', 'abcd1234\x7f',
    'abcde\u00a012345', callback, callback + '?state=abc', prefix + 'abc%0Adef', prefix + 'abc&code=def',
    prefix + 'abc\ndef', prefix + 'a b', prefix.replace('https:', 'http:') + 'test',
    prefix.replace('google', 'google.evil') + 'abc', prefix.replace('callback', 'callback/../callback') + 'test']) {
    assert.equal(validateAuthCodeInput(code).ok, false, String(code));
  }
});

function fixture(t, { version = '1.6.1', help = '--no-browser\n--status', initial = 1, final = signedInNew, ...opts } = {}) {
  const calls = [];
  const signals = [];
  const releases = [];
  const child = new EventEmitter();
  for (const name of ['stdin', 'stdout', 'stderr']) child[name] = new PassThrough();
  child.kill = (signal) => signals.push(signal);
  let statusCount = 0;
  let locked = false;
  const wizard = createCliLoginWizard({
    platform: 'win32',
    resolveCliPathFn: () => 'fake-agy.exe',
    acquireAuthOpLockFn: async () => {
      locked = true;
      return (options) => {
        locked = false;
        releases.push(options);
      };
    },
    execFileImpl(file, args, options, cb) {
      assert.equal(locked, true);
      calls.push(args.join(' '));
      const text = args[0] === '--version' ? version : args[1] === '--help' ? help : statusCount++ ? final : initial;
      if (typeof text === 'number') cb({ code: text }, '', 'private error text');
      else cb(null, text, '');
    },
    spawnImpl(file, args, options) {
      assert.equal(locked, true);
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
      calls.push(args.join(' '));
      return child;
    },
    ...opts,
  });
  t.after(() => wizard.close());
  return { wizard, child, calls, signals, releases, locked: () => locked };
}

test('reject outdated, unparseable and feature-incomplete CLI before querying status', async (t) => {
  for (const opts of [{ version: '1.5.27' }, { version: 'unknown' }, { version: 1 },
    { help: '--status' }, { help: '--no-browser --status-extra' }, { help: 2 }]) {
    const { wizard, calls, releases } = fixture(t, opts);
    await wizard.start();
    await setImmediate();
    assert.equal(wizard.getStatus().errorCode, 'cli_upgrade_required');
    assert.match(wizard.getStatus().error, /1\.5\.28.*Settings/);
    assert.equal(calls.includes('login --status'), false);
    assert.equal(releases.length, 1);
  }
});

test('status errors and malformed successful responses fail closed without exposing CLI output', async (t) => {
  for (const initial of [2, 127, 'unexpected']) {
    const { wizard, releases } = fixture(t, { initial });
    await wizard.start();
    await setImmediate();
    assert.equal(wizard.getStatus().errorCode, 'probe_failed');
    assert.doesNotMatch(JSON.stringify(wizard.getStatus()), /private error text/);
    assert.equal(releases.length, 1);
  }
});

test('Windows switch confirms even in switch mode, verifies and syncs under lock without signing out', async (t) => {
  let sync;
  const { wizard, child, calls, releases, locked } = fixture(t, {
    version: '1.5.28',
    initial: signedIn,
    onPostLoginSync: async (info) => {
      sync = { ...info, locked: locked() };
      return { ok: true, accountId: 'new' };
    },
  });
  const started = await wizard.start({ mode: 'switch' });
  const { sessionId } = started.status;
  assert.equal(started.status.state, 'checking');
  assert.equal((await wizard.start()).code, 'wizard_already_active');
  await setImmediate();
  assert.equal(wizard.getStatus().supported, true);
  assert.equal(wizard.getStatus().state, 'confirm_switch');
  assert.equal(wizard.getStatus().currentEmail, 'old@example.com');
  assert.equal(wizard.getStatus().currentAccount.email, 'old@example.com');
  assert.deepEqual(calls, ['--version', 'login --help', 'login --status']);
  assert.equal(wizard.confirmSwitch({ sessionId: 'wrong' }).code, 'invalid_session');
  assert.ok(wizard.confirmSwitch({ sessionId }).ok);
  assert.equal(wizard.confirmSwitch({ sessionId }).ok, false);
  child.stdout.write(url.slice(0, 42));
  child.stderr.write('Paste the authoriz');
  child.stdout.write(url.slice(42));
  assert.equal(wizard.getStatus().state, 'awaiting_url');
  child.stderr.write('ation code (or full callback URL) and press Enter:');
  assert.equal(wizard.getStatus().authUrl, url);
  const ro = wizard.getStatus({ readOnly: true });
  assert.equal(ro.sessionId, '');
  assert.equal(ro.currentEmail, '');
  assert.equal(ro.currentAccount, null);
  assert.equal(ro.authUrl, '');
  assert.equal(wizard.submitCode({ sessionId, code: 'short' }).code, 'invalid_code');
  const code = callback + '?state=xyz&code=4%2F0ValidCode';
  assert.ok(wizard.submitCode({ sessionId, code }).ok);
  assert.equal(wizard.submitCode({ sessionId, code }).code, 'not_awaiting_code');
  assert.equal(child.stdin.read().toString(), code + '\n');
  assert.equal(wizard.getStatus().state, 'submitting_code');
  assert.equal(wizard.getStatus().authUrl, '');
  child.stdout.write(code);
  assert.equal(sync, undefined);
  child.emit('exit', 0);
  child.emit('close', 0);
  await setImmediate();
  assert.deepEqual(calls, ['--version', 'login --help', 'login --status', 'login --no-browser', 'login --status']);
  assert.equal(sync.locked, true);
  assert.equal(sync.email, 'new@example.com');
  assert.equal(wizard.getStatus().currentEmail, sync.email);
  assert.equal(wizard.getStatus().result.email, sync.email);
  assert.equal(wizard.getStatus().result.accountId, 'new');
  assert.equal(wizard.getStatus({ readOnly: true }).result, null);
  assert.doesNotMatch(JSON.stringify(wizard.getStatus()), /ValidCode/);
  assert.deepEqual(releases, [{ discardPending: true }]);
});

test('failed child or unverified login never syncs, sync failure stays separate from successful login', async (t) => {
  for (const [exit, final, expected] of [[1, signedInNew, 'login_failed'], [0, 1, 'verify_failed'],
    [0, 2, 'verify_failed'], [0, signedInNew, '']]) {
    let syncs = 0;
    const { wizard, child, releases } = fixture(t, { final, onPostLoginSync() {
      syncs++;
      throw new Error('simulated post-sync failure');
    } });
    const { status: { sessionId } } = await wizard.start();
    await setImmediate();
    child.stdout.write(url + '\n' + prompt);
    assert.ok(wizard.submitCode({ sessionId, code: '4/0ValidCode' }).ok);
    child.emit('close', exit);
    await setImmediate();
    const state = wizard.getStatus();
    assert.equal(state.errorCode, expected);
    assert.equal(releases.length, 1);
    assert.equal(syncs, expected ? 0 : 1);
    if (!expected) {
      assert.equal(state.state, 'done');
      assert.equal(state.result.syncOk, false);
      assert.match(state.result.syncError, /simulated post-sync failure/);
    }
  }
});

test('cancel during verification stops the status process and ignores its late callback', async (t) => {
  const probe = new EventEmitter();
  const signals = [];
  probe.kill = (signal) => signals.push(signal);
  let callback;
  let syncs = 0;
  let step = 0;
  const { wizard, child, releases } = fixture(t, {
    execFileImpl(file, args, options, done) {
      step++;
      if (step === 1) return Promise.resolve({ stdout: '1.6.1' });
      if (step === 2) return Promise.resolve({ stdout: '--status --no-browser' });
      if (step === 3) return Promise.reject({ code: 1 });
      callback = done;
      return probe;
    },
    onPostLoginSync: () => { syncs++; },
  });
  const { status: { sessionId } } = await wizard.start();
  await setImmediate();
  child.stdout.write(url + '\n' + prompt);
  wizard.submitCode({ sessionId, code: '4/0ValidCode' });
  child.emit('exit', 0);
  assert.equal(wizard.getStatus().state, 'verifying');
  wizard.cancel({ sessionId });
  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(releases, [{ discardPending: true }]);
  probe.emit('exit', 0);
  callback(null, signedInNew);
  await setImmediate();
  assert.equal(syncs, 0);
  assert.equal(wizard.getStatus().state, 'cancelled');
});

test('timeout closes stdin, releases immediately and escalates if the CLI ignores SIGTERM', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { wizard, child, signals, releases } = fixture(t, { sessionTtlMs: 200 });
  await wizard.start();
  await setImmediate();
  child.stdout.write(url.replace('S256', 'plain') + '\n' + prompt);
  assert.equal(wizard.getStatus().state, 'awaiting_url');
  t.mock.timers.tick(200);
  assert.equal(wizard.getStatus().errorCode, 'session_timeout');
  assert.equal(child.stdin.writableEnded, true);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(releases, [{ discardPending: false }]);
  t.mock.timers.tick(1000);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  child.emit('exit', 0);
  assert.equal(wizard.getStatus().state, 'error');
});

test('cancel reaps a real SIGTERM-ignoring piped process', { skip: process.platform === 'win32', timeout: 7000 }, async (t) => {
  let proc;
  const { wizard, locked } = fixture(t, {
    platform: process.platform,
    spawnImpl(file, args, opts) {
      proc = spawn(process.execPath, ['-e', `
        process.on('SIGTERM', () => {});
        process.stdin.resume();
        setInterval(() => {}, 10000);
        console.log(${JSON.stringify(url)}, '\\n', ${JSON.stringify(prompt)});
      `], opts);
      return proc;
    },
  });
  await wizard.start();
  await setImmediate();
  t.after(() => proc.kill('SIGKILL'));
  await once(proc.stdout, 'data');
  assert.equal(wizard.getStatus().state, 'awaiting_code');
  const exited = once(proc, 'exit');
  wizard.cancel();
  assert.equal(locked(), false);
  assert.equal(wizard.getStatus().state, 'cancelled');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
});

test('HTTP routes use real pipes to a temporary CLI, verify email and write the first anchor', { skip: process.platform === 'win32' }, async (t) => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'agy-login-'));
  writeFileSync(path.join(homeDir, 'agy'), `#!/usr/bin/env node
    const fs = require('node:fs');
    const marker = process.env.HOME + '/signed-in';
    switch (process.argv.slice(2).join(' ')) {
      case '--version': console.log('1.6.1'); break;
      case 'login --help': console.log('  --no-browser  --status'); break;
      case 'login --status':
        if (!fs.existsSync(marker)) process.exit(1);
        console.log(${JSON.stringify(signedInNew)});
        break;
      case 'login --no-browser':
        console.log(${JSON.stringify(url)});
        process.stderr.write(${JSON.stringify(prompt)});
        process.stdin.once('data', (data) => {
          if (String(data) !== '4/0ValidCode\\n') process.exit(2);
          fs.writeFileSync(marker, '');
          process.exit(0);
        });
        break;
      case 'usage --json':
        console.log(JSON.stringify({status:'SUCCESS', num_turns:0, command:{name:'usage',data:{groups:[
          {id:'gemini', buckets:[{id:'gemini-weekly', window:'weekly', remaining_fraction:0.71,
            reset_time:new Date(Date.now()+345600000).toISOString()}]}
        ]}}}));
        break;
      default: process.exit(3);
    }
  `, { mode: 0o700 });
  const runtime = createLensRuntime({
    dataDir: homeDir,
    autoQuotaOptions: {
      homeDir, allowOnDemandProbe: false,
      env: { HOME: homeDir, PATH: homeDir + path.delimiter + path.dirname(process.execPath) },
    },
  });
  t.after(() => {
    runtime.close();
    rmSync(homeDir, { recursive: true, force: true });
  });
  const routes = new Map();
  runtime.registerRoutes((method, route, fn) => routes.set(method + ' ' + route, fn));
  const status = () => routes.get('GET /api/cli-login/status')({});
  const post = (name, body) => routes.get('POST /api/cli-login/' + name)(body);
  const { status: { sessionId } } = await post('start', {});
  await t.waitFor(() => assert.equal(status().state, 'awaiting_code'), { timeout: 5000 });
  assert.ok((await post('submit-code', { sessionId, code: '4/0ValidCode' })).ok);
  await t.waitFor(() => assert.equal(status().state, 'done'), { timeout: 5000 });
  assert.equal(status().result.email, 'new@example.com');
  assert.equal(status().result.status, 'synced');
  await post('start', {});
  await t.waitFor(() => assert.equal(status().state, 'confirm_switch'), { timeout: 5000 });
  assert.ok((await post('confirm-switch', { sessionId: status().sessionId })).ok);
  assert.ok((await post('cancel', { sessionId: status().sessionId })).ok);
  assert.equal(status().state, 'cancelled');
});
