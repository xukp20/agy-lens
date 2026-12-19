import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';
import { createAccount, listAccountsState } from '../sidecars/lens_panel/lib/accounts.mjs';
import { runDoctorReport } from '../sidecars/lens_panel/lib/doctor.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import { createSwitcherBridge } from '../sidecars/lens_panel/lib/switcher_bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SWITCHER_BIN = path.join(REPO_ROOT, 'extras', 'account-switcher', 'bin', 'agy-switcher.mjs');

function makeTokenJson(email, refreshToken, accessToken = 'ya29.fake_access') {
  return JSON.stringify({
    token: {
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '2099-01-01T00:00:00Z',
    },
    auth_method: 'consumer',
    unified: true,
    id_token_email: email,
  });
}

function writeCliToken(homeDir, email, refreshToken) {
  const cliDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(cliDir, 'antigravity-oauth-token-unified'), makeTokenJson(email, refreshToken), {
    mode: 0o600,
  });
  writeFileSync(path.join(cliDir, 'antigravity-oauth-token-unified-session'), '', { mode: 0o600 });
}

test('switcher_bridge: uninstalled state, read-only hiding, install + capture + sync switch + receipt dedup + doctor isolation', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agy-sw-bridge-'));
  const fakeHome = path.join(root, 'home');
  const dataDir = path.join(root, 'lens-data');
  const switcherHome = path.join(root, 'switcher-home');
  mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const fakeBin = path.join(root, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true, mode: 0o700 });
  const fakeAgy = path.join(fakeBin, 'agy');
  writeFileSync(fakeAgy, '#!/bin/sh\necho "Status: inactive"\nexit 0\n', { mode: 0o755 });
  chmodSync(fakeAgy, 0o755);

  const testEnv = {
    PATH: `${fakeBin}:${process.env.PATH || ''}`,
    HOME: fakeHome,
    XDG_RUNTIME_DIR: path.join(root, 'xdg-runtime'),
    AGY_SWITCHER_HOME: switcherHome,
  };

  // 1. Before install: bridge reports not installed, gate is false
  const preBridge = createSwitcherBridge({
    dataDir,
    platform: 'linux',
    homeDir: fakeHome,
    env: testEnv,
    pluginRoot: REPO_ROOT,
  });
  const preStatus = await preBridge.getStatus({ readOnly: false });
  assert.equal(preStatus.installed, false);
  assert.equal(preStatus.enabled, false);
  assert.equal(preBridge.shouldSuppressExternal(), false);
  assert.match(preStatus.installCommand, /agy-switcher\.mjs/);

  // 2. Install optional switcher into external switcherHome (outside dataDir & plugin tree)
  const installOut = JSON.parse(
    execFileSync(process.execPath, [SWITCHER_BIN, 'install', '--json'], {
      env: testEnv,
      encoding: 'utf8',
    })
  );
  assert.equal(installOut.ok, true);
  assert.equal(installOut.installed, true);
  assert.equal(installOut.enabled, true);

  // Prepare two synthetic accounts in isolated fakeHome and capture both via runtime HTTP routes
  let liveEmail = 'alpha@example.com';
  const resetIso = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
  const rt = createLensRuntime({
    dataDir,
    readOnly: false,
    autoQuotaOptions: {
      platform: 'linux',
      homeDir: fakeHome,
      env: testEnv,
      allowOnDemandProbe: false,
      fileExistsFn: () => true,
      execFileFn: async (_cmd, args) => {
        if (args[0] === 'login' && args[1] === '--status') {
          return { stdout: `Signed in as ${liveEmail} (Google OAuth).\n`, stderr: '' };
        }
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 0,
            command: {
              name: 'usage',
              data: {
                groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-weekly', remaining_fraction: 0.8, reset_time: resetIso }] }],
              },
            },
          }),
          stderr: '',
        };
      },
    },
  });
  t.after(() => rt.close());

  const routes = new Map();
  rt.registerRoutes((method, p, handler) => routes.set(`${method} ${p}`, handler));

  createAccount(rt.cacheDb, { name: 'Alpha', externalEmail: 'alpha@example.com', tier: 'pro' });
  const betaAcc = createAccount(rt.cacheDb, { name: 'Beta', externalEmail: 'beta@example.com', tier: 'pro' }).account;

  // Read-only context must never expose installed state or slots
  const roStatus = await routes.get('GET /api/account-switcher/status')({}, { readOnly: true });
  assert.equal(roStatus.readOnly, true);
  assert.equal(roStatus.installed, false);
  assert.deepEqual(roStatus.slots, []);

  // Capture Alpha
  writeCliToken(fakeHome, 'alpha@example.com', '1//refresh_alpha_SECRET_SENTINEL');
  const capA = await routes.get('POST /api/account-switcher/capture')({ label: 'Alpha' }, { readOnly: false });
  assert.equal(capA.ok, true);
  assert.equal(capA.slot.label, 'Alpha');
  assert.doesNotMatch(JSON.stringify(capA), /SECRET_SENTINEL|ya29\.fake/);

  // Capture Beta
  writeCliToken(fakeHome, 'beta@example.com', '1//refresh_beta_SECRET_SENTINEL');
  const capB = await routes.get('POST /api/account-switcher/capture')({ label: 'Beta' }, { readOnly: false });
  assert.equal(capB.ok, true);
  const slotA = capA.slot.slotId;
  const slotB = capB.slot.slotId;

  // Switch from Beta -> Alpha -> Beta (verify CLI file updated, receipt consumed, and AGY Lens recorded switch)
  liveEmail = 'alpha@example.com';
  const swA = await routes.get('POST /api/account-switcher/switch')({ slotId: slotA, scope: 'cli' }, { readOnly: false });
  assert.equal(swA.ok, true);
  assert.equal(swA.mode, 'sync');
  assert.doesNotMatch(JSON.stringify(swA), /SECRET_SENTINEL|ya29\.fake/);

  const tokenOnDiskA = JSON.parse(
    readFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), 'utf8')
  );
  assert.equal(tokenOnDiskA.token.refresh_token, '1//refresh_alpha_SECRET_SENTINEL');

  liveEmail = 'beta@example.com';
  const swB = await routes.get('POST /api/account-switcher/switch')({ slotId: slotB, scope: 'cli' }, { readOnly: false });
  assert.equal(swB.ok, true);
  const accState = listAccountsState(rt.cacheDb);
  assert.equal(accState.activeBySource.cli, betaAcc.id, 'AGY Lens timeline must reflect switched CLI account');

  // Doctor report must never leak vault secrets
  const doc = runDoctorReport({
    cacheDb: rt.cacheDb,
    dataDir,
    pricingState: loadPricingState(dataDir),
  });
  assert.doesNotMatch(JSON.stringify(doc), /SECRET_SENTINEL|ya29\.fake|switcher-home/);

  // Uninstall keeps vault intact; status reflects uninstalled
  execFileSync(process.execPath, [SWITCHER_BIN, 'uninstall', '--json'], { env: testEnv });
  const afterUninstall = await routes.get('GET /api/account-switcher/status')({}, { readOnly: false });
  assert.equal(afterUninstall.installed, false);
  assert.equal(afterUninstall.enabled, false);
});

test('switcher_bridge: disk gate suppresses watcher on pending receipt and boot reconcile consumes receipt once', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agy-sw-boot-'));
  const fakeHome = path.join(root, 'home');
  const dataDir = path.join(root, 'lens-data');
  const switcherHome = path.join(root, 'switcher-home');
  mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const fakeBin = path.join(root, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true, mode: 0o700 });
  const fakeAgy = path.join(fakeBin, 'agy');
  writeFileSync(fakeAgy, '#!/bin/sh\necho "Status: inactive"\nexit 0\n', { mode: 0o755 });
  chmodSync(fakeAgy, 0o755);

  const testEnv = {
    PATH: `${fakeBin}:${process.env.PATH || ''}`,
    HOME: fakeHome,
    XDG_RUNTIME_DIR: path.join(root, 'xdg-runtime'),
    AGY_SWITCHER_HOME: switcherHome,
  };
  execFileSync(process.execPath, [SWITCHER_BIN, 'install', '--json'], { env: testEnv });

  // Plant a synthetic unconsumed committed receipt as if an async cold-switch finished before restart
  const receiptsDir = path.join(switcherHome, 'receipts');
  mkdirSync(receiptsDir, { recursive: true, mode: 0o700 });
  const txId = '11111111-2222-4333-8444-555555555555';
  const slotId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const now = Date.now();
  writeFileSync(
    path.join(receiptsDir, `${txId}.json`),
    JSON.stringify({
      txId,
      status: 'committed',
      email: 'cold.target@example.com',
      slotId,
      scope: 'cli+hub',
      switchedAtMs: now,
      expiresAtMs: now + 30 * 60_000,
      errorCode: null,
      staleProcesses: [],
    }),
    { mode: 0o600 }
  );

  let committedCount = 0;
  let lastReceipt = null;
  const bridge = createSwitcherBridge({
    dataDir,
    platform: 'linux',
    homeDir: fakeHome,
    env: testEnv,
    pluginRoot: REPO_ROOT,
    onReceiptCommitted: async (r) => {
      committedCount += 1;
      lastReceipt = r;
      return { accountId: 'acc_cold', emailVerified: true, syncOk: true };
    },
  });

  assert.equal(bridge.shouldSuppressExternal(), true, 'pending receipt must trigger auth_watcher disk gate');
  const rec1 = await bridge.reconcilePending();
  assert.equal(rec1.ok, true);
  assert.equal(rec1.processed, 1);
  assert.equal(committedCount, 1);
  assert.equal(lastReceipt.txId, txId);
  assert.equal(lastReceipt.scope, 'cli+hub');
  assert.equal(bridge.shouldSuppressExternal(), false, 'disk gate must clear after receipt is consumed');

  // Re-running reconcile is idempotent
  const rec2 = await bridge.reconcilePending();
  assert.equal(rec2.processed, 0);
  assert.equal(committedCount, 1);
});

test('packaging invariant: npm pack excludes extras/account-switcher completely', () => {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  const files = (parsed?.[0]?.files || []).map((f) => f.path);
  assert.ok(files.length > 10);
  assert.equal(
    files.some((p) => p.startsWith('extras/')),
    false,
    'main plugin npm pack must never include extras/'
  );
});

test('switcher_bridge: 1-click local install requires confirmed=true and uninstall preserves vault', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agy-sw-install-'));
  const fakeHome = path.join(root, 'home');
  const dataDir = path.join(root, 'lens-data');
  const switcherHome = path.join(root, 'switcher-home');
  mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const testEnv = {
    PATH: process.env.PATH || '',
    HOME: fakeHome,
    XDG_RUNTIME_DIR: path.join(root, 'xdg-runtime'),
    AGY_SWITCHER_HOME: switcherHome,
  };

  writeCliToken(fakeHome, 'local@example.com', '1//refresh_local_keep');
  const rt = createLensRuntime({
    dataDir,
    readOnly: false,
    autoQuotaOptions: {
      platform: 'linux',
      homeDir: fakeHome,
      env: testEnv,
      allowOnDemandProbe: false,
      fileExistsFn: () => false,
    },
  });
  t.after(() => rt.close());

  const routes = new Map();
  rt.registerRoutes((method, p, handler) => routes.set(`${method} ${p}`, handler));

  const pre = await routes.get('GET /api/account-switcher/status')({}, { readOnly: false });
  assert.equal(pre.installed, false);
  assert.equal(pre.canLocalInstall, true);

  // Must refuse install without explicit confirmation
  const rejected = await routes.get('POST /api/account-switcher/install')({ confirmed: false }, { readOnly: false });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.errorCode, 'CONFIRM_REQUIRED');

  // Install with confirmed: true succeeds purely from local bundled extras/
  // and auto-captures the active local credential by default (switcherAutoCapture=true)
  const installed = await routes.get('POST /api/account-switcher/install')({ confirmed: true }, { readOnly: false });
  assert.equal(installed.ok, true);
  assert.equal(installed.status.installed, true);
  assert.equal(installed.status.enabled, true);
  assert.equal(installed.status.activeSlotSummary.present, true);
  assert.equal(installed.status.activeSlotSummary.email, 'local@example.com');
  assert.equal(installed.status.slots.length, 1);
  assert.equal(installed.status.slots[0].email, 'local@example.com');

  // Manual capture updates label cleanly without duplicating slot
  const cap = await routes.get('POST /api/account-switcher/capture')({ label: 'Local' }, { readOnly: false });
  assert.equal(cap.ok, true);
  assert.equal(cap.slot.email, 'local@example.com');
  assert.equal(cap.slot.label, 'Local');
  assert.equal(cap.status.slots.length, 1);

  // Toggling switcherAutoCapture off persists in config
  const cfgOff = await routes.get('POST /api/config')({ switcherAutoCapture: false }, { readOnly: false });
  assert.equal(cfgOff.config.switcherAutoCapture, false);

  const uninst = await routes.get('POST /api/account-switcher/uninstall')({}, { readOnly: false });
  assert.equal(uninst.ok, true);
  assert.equal(uninst.status.enabled, false);

  const reinst = await routes.get('POST /api/account-switcher/install')({ confirmed: true }, { readOnly: false });
  assert.equal(reinst.ok, true);
  assert.equal(reinst.status.slots.length, 1);
  assert.equal(reinst.status.slots[0].email, 'local@example.com');
});
