import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildWatchedTargets, createAuthWatcher } from '../sidecars/lens_panel/lib/auth_watcher.mjs';
import {
  EXTERNAL_SNAPSHOT_FILENAME,
  createAutoQuotaManager,
  readExternalQuotaSnapshot,
} from '../sidecars/lens_panel/lib/auto_quota.mjs';
import { createAccount, ensureAccountSchema, updateAccount } from '../sidecars/lens_panel/lib/accounts.mjs';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';

function makeTmpDir(prefix = 'agy-watcher-test-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('buildWatchedTargets selects platform-specific non-secret metadata targets without state.vscdb', () => {
  const lin = buildWatchedTargets({ platform: 'linux', homeDir: '/home/u', env: {}, dataDir: '/data' });
  assert.ok(lin.some((t) => t.id === 'cli_oauth_meta' && t.path.endsWith('antigravity-oauth-token')));
  assert.ok(
    lin.some(
      (t) => t.id === 'app_credential_scope_meta' && t.path === '/home/u/.config/Antigravity/credential-user-scope'
    )
  );
  assert.ok(lin.some((t) => t.id === 'daemon_descriptors'));
  assert.ok(!lin.some((t) => String(t.path).includes('state.vscdb')), 'must never watch noisy state.vscdb');

  const linXdg = buildWatchedTargets({
    platform: 'linux',
    homeDir: '/home/u',
    env: { XDG_CONFIG_HOME: '/custom/cfg' },
    dataDir: '/data',
  });
  assert.ok(
    linXdg.some(
      (t) => t.id === 'app_credential_scope_meta' && t.path === '/custom/cfg/Antigravity/credential-user-scope'
    )
  );

  const mac = buildWatchedTargets({ platform: 'darwin', homeDir: '/Users/u', env: {}, dataDir: '/data' });
  assert.ok(!mac.some((t) => t.id === 'cli_oauth_meta'));
  assert.ok(
    mac.some(
      (t) =>
        t.id === 'app_credential_scope_meta' &&
        t.path === '/Users/u/Library/Application Support/Antigravity/credential-user-scope'
    )
  );
  assert.ok(mac.some((t) => t.id === 'daemon_descriptors'));
  assert.ok(mac.some((t) => t.id === 'app_state_pbtxt'));
  assert.ok(!mac.some((t) => String(t.path).includes('keychain')));

  const win = buildWatchedTargets({ platform: 'win32', homeDir: 'C:\\Users\\u', env: {}, dataDir: 'C:\\data' });
  assert.ok(!win.some((t) => t.id === 'cli_oauth_meta'));
  assert.ok(
    win.some(
      (t) =>
        t.id === 'app_credential_scope_meta' &&
        t.path === 'C:\\Users\\u\\AppData\\Roaming\\Antigravity\\credential-user-scope'
    )
  );
  assert.ok(win.some((t) => t.id === 'daemon_descriptors'));
  assert.ok(!win.some((t) => String(t.path).includes('state.vscdb')));

  const winCustom = buildWatchedTargets({
    platform: 'win32',
    homeDir: 'C:\\Users\\u',
    env: { APPDATA: 'D:\\Roaming' },
    dataDir: 'C:\\data',
  });
  assert.ok(
    winCustom.some(
      (t) => t.id === 'app_credential_scope_meta' && t.path === 'D:\\Roaming\\Antigravity\\credential-user-scope'
    )
  );
});

test('auth_watcher ignores .lease/.keeper noise, ignores cli_identity capturedAt spam, coalesces debounce, and honors self-suppression', async () => {
  const tmp = makeTmpDir();
  const homeDir = path.join(tmp, 'home');
  const dataDir = path.join(tmp, 'data');
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  const cliDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(daemonDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const tokenFile = path.join(cliDir, 'antigravity-oauth-token');
  writeFileSync(tokenFile, 'opaque-not-read');
  writeFileSync(path.join(daemonDir, 'ls_111.json'), '{}');
  writeFileSync(
    path.join(dataDir, 'cli_identity.json'),
    JSON.stringify({ email: 'a@example.com', plan_tier: 'Pro', capturedAt: Date.now() })
  );

  let fakeNow = Date.now();
  const events = [];
  const watcher = createAuthWatcher({
    dataDir,
    platform: 'linux',
    homeDir,
    pollIntervalMs: 60_000,
    debounceMs: 60,
    eventCooldownMs: 500,
    selfSuppressMs: 1_000,
    nowFn: () => fakeNow,
    onAuthEvent: async (ev) => {
      events.push(ev);
      return { changed: true };
    },
  });

  try {
    watcher.configure({ loginWatcher: true, externalSnapshot: false });

    // 1. Noisy .lease / .keeper / .host / .lock files must NEVER trigger
    writeFileSync(path.join(daemonDir, 'ls_111.json.lease'), 'heartbeat');
    writeFileSync(path.join(daemonDir, 'ls_111.json.keeper'), 'heartbeat');
    watcher.pollOnce();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(events.length, 0, '.lease/.keeper noise must not trigger');

    // 2. Updating cli_identity.json capturedAt WITHOUT changing email/plan_tier must NOT trigger
    writeFileSync(
      path.join(dataDir, 'cli_identity.json'),
      JSON.stringify({ email: 'a@example.com', plan_tier: 'Pro', capturedAt: fakeNow + 5000 })
    );
    watcher.pollOnce();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(events.length, 0, 'identical cli_identity email+tier must not trigger');

    // 3. New daemon descriptor (hub_222.json) + token mtime change coalesce into 1 debounced event
    writeFileSync(path.join(daemonDir, 'hub_222.json'), '{}');
    const laterSec = Math.floor((fakeNow + 10_000) / 1000);
    utimesSync(tokenFile, laterSec, laterSec);
    watcher.pollOnce();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(events.length, 1);
    assert.ok(events[0].sources.includes('daemon_descriptors'));
    assert.ok(events[0].sources.includes('cli_oauth_meta'));

    // 4. Self-trigger suppression prevents our own CLI sync from re-triggering
    fakeNow += 2_000;
    watcher.beginSuppression();
    writeFileSync(path.join(daemonDir, 'hub_333.json'), '{}');
    watcher.pollOnce();
    watcher.endSuppression(1_000);
    watcher.pollOnce();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(events.length, 1, 'changes during self-suppression must be re-baselined and ignored');

    // 5. After suppression expires, changing email in cli_identity.json triggers cleanly
    fakeNow += 5_000;
    writeFileSync(
      path.join(dataDir, 'cli_identity.json'),
      JSON.stringify({ email: 'b@example.com', plan_tier: 'Ultra 5x', capturedAt: fakeNow })
    );
    watcher.pollOnce();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(events.length, 2);
    assert.deepEqual(events[1].sources, ['cli_identity_bridge']);

    // 6. Logout/file removal (transition to absent) must NOT fire a doomed pre-login sync,
    // while subsequent sign-in recreation triggers cleanly.
    fakeNow += 5_000;
    unlinkSync(tokenFile);
    watcher.pollOnce();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(events.length, 2, 'file removal (logout) must not trigger premature sync');

    fakeNow += 2_000;
    writeFileSync(tokenFile, 'new-account-token');
    watcher.pollOnce();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(events.length, 3, 'recreating token on sign-in must trigger sync');
    assert.deepEqual(events[2].sources, ['cli_oauth_meta']);
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('auth_watcher per-source circuit breaker auto-mutes after 6 no-change triggers in 1h', async () => {
  const tmp = makeTmpDir();
  const homeDir = path.join(tmp, 'home');
  const cliDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(cliDir, { recursive: true });
  const tokenFile = path.join(cliDir, 'antigravity-oauth-token');
  writeFileSync(tokenFile, 'x');

  let fakeNow = Date.now();
  let calls = 0;
  const watcher = createAuthWatcher({
    dataDir: path.join(tmp, 'data'),
    platform: 'linux',
    homeDir,
    pollIntervalMs: 60_000,
    debounceMs: 20,
    eventCooldownMs: 100,
    selfSuppressMs: 100,
    nowFn: () => fakeNow,
    onAuthEvent: async () => {
      calls += 1;
      return { changed: false };
    },
  });

  try {
    watcher.configure({ loginWatcher: true });
    for (let i = 1; i <= 8; i++) {
      fakeNow += 2_000;
      writeFileSync(tokenFile, `x-${i}`);
      watcher.pollOnce();
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(calls, 6, 'circuit breaker must mute noisy source after 6 no-change triggers');
    const st = watcher.getStatus();
    assert.ok(st.mutedSources.some((m) => m.id === 'cli_oauth_meta'));
  } finally {
    watcher.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('readExternalQuotaSnapshot & ingestExternalQuotaSnapshot enforce allowlist, secret rejection, symlink guard, and non-CLI isolation', () => {
  const tmp = makeTmpDir('agy-ext-snap-');
  const dataDir = path.join(tmp, 'data');
  mkdirSync(dataDir, { recursive: true });
  const snapPath = path.join(dataDir, EXTERNAL_SNAPSHOT_FILENAME);
  const nowMs = Date.now();

  try {
    // 1. Rejects secret-like keys (even camelCase nested)
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: 1,
        source: 'companion',
        hostKind: 'app',
        instanceId: 'inst-1',
        observedAtMs: nowMs,
        account: { email: 'a@example.com', accessToken: 'leak' },
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 80 }],
      })
    );
    const rSecret = readExternalQuotaSnapshot(dataDir, { nowMs });
    assert.equal(rSecret.ok, false);
    assert.equal(rSecret.code, 'forbidden_secret_key');

    // 2. Rejects unknown top-level fields
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: 1,
        source: 'companion',
        hostKind: 'app',
        instanceId: 'inst-1',
        observedAtMs: nowMs,
        extraField: 123,
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 80 }],
      })
    );
    const rUnknown = readExternalQuotaSnapshot(dataDir, { nowMs });
    assert.equal(rUnknown.ok, false);
    assert.equal(rUnknown.code, 'unknown_field');

    // 3. Rejects symlinks (POSIX)
    if (process.platform !== 'win32') {
      const target = path.join(tmp, 'real.json');
      writeFileSync(target, '{}');
      unlinkSync(snapPath);
      symlinkSync(target, snapPath);
      const rLink = readExternalQuotaSnapshot(dataDir, { nowMs });
      assert.equal(rLink.ok, false);
      assert.equal(rLink.code, 'symlink_rejected');
      unlinkSync(snapPath);
    }

    // 4. Rejects > 32 KiB file
    writeFileSync(snapPath, ' '.repeat(33 * 1024));
    const rBig = readExternalQuotaSnapshot(dataDir, { nowMs });
    assert.equal(rBig.ok, false);
    assert.equal(rBig.code, 'file_too_large');

    // 5. Valid App snapshot in multi-account mode maps strictly by bound email, writes external_snapshot source, and rejects duplicate observedAtMs
    const { db } = openTelemetryCacheDb(dataDir);
    ensureAccountSchema(db, nowMs);
    updateAccount(db, { id: 'default', externalEmail: 'cli@example.com' }, nowMs);
    const { account: accB } = createAccount(db, { name: 'AppB', externalEmail: 'appb@example.com' }, nowMs);
    const pricing = loadPricingState(dataDir);
    const mgr = createAutoQuotaManager({ dataDir });

    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: 1,
        source: 'companion_ls',
        hostKind: 'app',
        instanceId: 'mac-app',
        observedAtMs: nowMs - 5000,
        account: { email: 'appb@example.com', tier: 'pro' },
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 77.5, resetAt: nowMs + 5 * 86400_000 }],
      })
    );
    const ing1 = mgr.ingestExternalQuotaSnapshot(db, pricing, { externalSnapshotEnabled: true }, { nowMs });
    assert.equal(ing1.ok, true);
    assert.equal(ing1.accountId, accB.id);
    assert.equal(ing1.inserted.length, 1);

    const row = db.prepare('SELECT account_id, anchor_source FROM quota_anchors WHERE id = ?').get(ing1.inserted[0].id);
    assert.equal(row.account_id, accB.id);
    assert.equal(row.anchor_source, 'external_snapshot');

    // Duplicate observedAtMs rejected
    const ing2 = mgr.ingestExternalQuotaSnapshot(db, pricing, { externalSnapshotEnabled: true }, { nowMs });
    assert.equal(ing2.code, 'stale_or_duplicate_snapshot');
    assert.equal(ing2.inserted.length, 0);

    // Unidentified App snapshot in multi-account mode MUST NOT pollute default CLI account
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: 1,
        source: 'companion_ls',
        hostKind: 'app',
        instanceId: 'mac-app',
        observedAtMs: nowMs - 1000,
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 50 }],
      })
    );
    const ing3 = mgr.ingestExternalQuotaSnapshot(db, pricing, { externalSnapshotEnabled: true }, { nowMs });
    assert.equal(ing3.code, 'unidentified_external_snapshot');
    assert.equal(ing3.inserted.length, 0);
    db.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Linux unified token metadata and empty session markers detect both presence transitions', async (t) => {
  const homeDir = makeTmpDir();
  const base = path.join(homeDir, '.gemini');
  mkdirSync(path.join(base, 'antigravity-cli'), { recursive: true });
  const targets = buildWatchedTargets({ platform: 'linux', homeDir, env: {} });
  const tokens = ['antigravity-cli/antigravity-oauth-token-unified', 'jetski-standalone-oauth-token-unified'];
  const markers = [...tokens.map((name) => name + '-session'), 'antigravity-unified-session'];
  const lookup = (name) => targets.find((target) => target.path === path.join(base, name));
  for (const name of tokens) assert.equal(lookup(name).kind, 'file_stat');
  for (const name of markers) assert.equal(lookup(name).mode, 'file_exists');
  const events = [];
  const watcher = createAuthWatcher({
    customTargets: targets, pollIntervalMs: 60_000, selfSuppressMs: 0, eventCooldownMs: 0,
    onAuthEvent: ({ sources }) => events.push(sources.sort()),
  });
  t.after(() => {
    watcher.stop();
    rmSync(homeDir, { recursive: true, force: true });
  });
  watcher.configure({ loginWatcher: true });
  const flush = async () => {
    watcher.pollOnce();
    await watcher.flushAuthEvent();
  };
  for (const name of [...tokens, ...markers]) writeFileSync(lookup(name).path, '');
  await flush();
  const markerIds = markers.map((name) => lookup(name).id).sort();
  assert.deepEqual(events, [markerIds]);
  for (const name of [...tokens, ...markers]) writeFileSync(lookup(name).path, 'opaque');
  await flush();
  const tokenIds = tokens.map((name) => lookup(name).id).sort();
  assert.deepEqual(events[1], tokenIds);
  for (const name of [...tokens, ...markers]) unlinkSync(lookup(name).path);
  await flush();
  assert.deepEqual(events, [markerIds, tokenIds, markerIds]);
});

test('discardPending and the external disk gate drop stale debounce events and rebaseline on unlock', async (t) => {
  const homeDir = makeTmpDir();
  const file = path.join(homeDir, 'marker');
  const lock = path.join(homeDir, 'lock');
  let now = 1000;
  let count = 0;
  const watcher = createAuthWatcher({
    customTargets: [{ id: 'marker', kind: 'file_stat', mode: 'file_exists', path: file }],
    pollIntervalMs: 60_000, selfSuppressMs: 0, eventCooldownMs: 0,
    nowFn: () => now,
    shouldSuppressExternal: () => existsSync(lock),
    onAuthEvent: () => { count++; },
  });
  t.after(() => {
    watcher.stop();
    rmSync(homeDir, { recursive: true, force: true });
  });
  watcher.configure({ loginWatcher: true });
  writeFileSync(file, '');
  watcher.pollOnce();
  watcher.beginSuppression();
  watcher.beginSuppression();
  watcher.endSuppression();
  watcher.endSuppression({ discardPending: true, graceMs: 10 });
  assert.equal(watcher.getStatus().suppressed, true);
  now += 10;
  assert.equal(watcher.getStatus().suppressed, false);
  await watcher.flushAuthEvent();
  assert.equal(count, 0);
  unlinkSync(file);
  watcher.pollOnce();
  writeFileSync(lock, '');
  await watcher.flushAuthEvent();
  assert.equal(watcher.getStatus().suppressed, true);
  watcher.pollOnce();
  watcher.beginSuppression();
  watcher.endSuppression();
  writeFileSync(file, '');
  unlinkSync(lock);
  watcher.pollOnce();
  await watcher.flushAuthEvent();
  assert.equal(count, 0);
  unlinkSync(file);
  watcher.pollOnce();
  await watcher.flushAuthEvent();
  assert.equal(count, 1);
});
