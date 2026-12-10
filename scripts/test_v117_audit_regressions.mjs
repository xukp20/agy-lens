import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import {
  ensureAccountSchema,
  createAccount,
  updateAccount,
  mergeAccount,
  addAccountSwitch,
  recordSwitchUndoAnchors,
  undoAccountSwitch,
  saveAccountsSettings,
} from '../sidecars/lens_panel/lib/accounts.mjs';
import { ensureSyncSchema } from '../sidecars/lens_panel/lib/sync_schema.mjs';
import { computeNextAutoSyncDelayMs } from '../sidecars/lens_panel/lib/sync_engine.mjs';
import { addQuotaAnchor, updateQuotaAnchor, getQuotaStatus } from '../sidecars/lens_panel/lib/quota.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import { evaluateStep1 } from '../sidecars/lens_panel/lib/switch_detector.mjs';
import { createAuthWatcher } from '../sidecars/lens_panel/lib/auth_watcher.mjs';
import {
  EXTERNAL_SNAPSHOT_FILENAME,
  readExternalQuotaSnapshot,
  createAutoQuotaManager,
  probeAgyCli,
  updateAgyCli,
} from '../sidecars/lens_panel/lib/auto_quota.mjs';
import { createCliLoginWizard } from '../sidecars/lens_panel/lib/cli_login_wizard.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';

function makeTmpDir(prefix = 'agy-v117-reg-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('v1.17 regression: wizard cancel during lock wait or logout poll stops trailing fetchUsageFn and syncOk separates sync error', async () => {
  // 1. Cancel while waiting on auth op lock
  let releaseLockResolve;
  let usageCalls = 0;
  const wizLock = createCliLoginWizard({
    platform: 'linux',
    resolveCliPathFn: () => '/usr/bin/fake-agy',
    acquireAuthOpLockFn: () =>
      new Promise((resolve) => {
        releaseLockResolve = () => resolve(() => {});
      }),
    fetchUsageFn: async () => {
      usageCalls += 1;
      return { ok: false, code: 'not_authenticated' };
    },
  });
  const startP = wizLock.start({ mode: 'auto' });
  wizLock.cancel();
  releaseLockResolve();
  await startP;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(usageCalls, 0, 'cancelled session waiting on lock must not proceed to fetchUsageFn');
  wizLock.close();

  // 2. Cancel during logging_out after /logout sent clears local pollInterval and does not fire usage poll
  let logoutPollCalls = 0;
  let fakeChild = null;
  const wizLogout = createCliLoginWizard({
    platform: 'linux',
    resolveCliPathFn: () => '/usr/bin/fake-agy',
    fetchUsageFn: async () => {
      logoutPollCalls += 1;
      return {
        ok: true,
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 80 }],
      };
    },
    spawnPtyHelperFn: () => {
      const child = new EventEmitter();
      child.pid = 54321;
      child.exitCode = null;
      child.stdout = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = () => {};
      fakeChild = child;
      setTimeout(() => {
        child.stdout.write(JSON.stringify({ type: 'started', pid: 54322 }) + '\n');
        child.stdout.write(
          JSON.stringify({
            type: 'out',
            b64: Buffer.from('Type a message or /help\n> \n', 'utf8').toString('base64'),
          }) + '\n'
        );
      }, 20);
      return child;
    },
  });
  try {
    await wizLogout.start({ mode: 'switch' });
    // Wait until prompt ready + /logout + Enter scheduled (~1.2s)
    await new Promise((r) => setTimeout(r, 1250));
    const callsBeforeCancel = logoutPollCalls;
    wizLogout.cancel();
    // Wait > 2.4s to ensure the 2.2s pollInterval does NOT fire after cancel
    await new Promise((r) => setTimeout(r, 2400));
    assert.equal(
      logoutPollCalls,
      callsBeforeCancel,
      'cancelling after /logout must clear logout pollInterval so no trailing usage query fires'
    );
    assert.ok(fakeChild, 'fakeChild should have spawned');
  } finally {
    wizLogout.close();
  }

  // 3. Post-login sync failure still finishes as done with syncOk: false
  let signedIn = false;
  const wizSyncErr = createCliLoginWizard({
    platform: 'linux',
    resolveCliPathFn: () => '/usr/bin/fake-agy',
    fetchUsageFn: async () =>
      signedIn
        ? { ok: true, buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 95 }] }
        : { ok: false, code: 'not_authenticated' },
    spawnPtyHelperFn: () => {
      const child = new EventEmitter();
      child.pid = 54330;
      child.exitCode = null;
      child.stdout = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.on('data', (chunk) => {
        const raw = String(chunk);
        for (const line of raw.split('\n').filter(Boolean)) {
          if (line.startsWith('SEND:')) {
            const decoded = Buffer.from(line.slice(5), 'base64').toString('utf8');
            if (decoded.includes('4/0ValidCode')) {
              signedIn = true;
              child.stdout.write(
                JSON.stringify({
                  type: 'out',
                  b64: Buffer.from('Successfully authenticated! Type a message\n', 'utf8').toString('base64'),
                }) + '\n'
              );
            }
          }
        }
      });
      child.kill = () => {};
      setTimeout(() => {
        const url =
          'https://accounts.google.com/o/oauth2/auth?client_id=cid&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&code_challenge=abc123&code_challenge_method=S256&state=SYNCERR';
        child.stdout.write(
          JSON.stringify({
            type: 'out',
            b64: Buffer.from(`Open URL:\n${url}\nPaste authorization code... `, 'utf8').toString('base64'),
          }) + '\n'
        );
      }, 20);
      return child;
    },
    onPostLoginSync: async () => {
      throw new Error('simulated post-sync failure');
    },
  });
  try {
    await wizSyncErr.start({ mode: 'auto' });
    const d1 = Date.now() + 3000;
    while (Date.now() < d1 && wizSyncErr.getStatus().state !== 'awaiting_code') {
      await new Promise((r) => setTimeout(r, 30));
    }
    const stAwait = wizSyncErr.getStatus();
    assert.equal(stAwait.state, 'awaiting_code');
    wizSyncErr.submitCode({ sessionId: stAwait.sessionId, code: '4/0ValidCode' });
    const d2 = Date.now() + 5000;
    while (Date.now() < d2 && !['done', 'error'].includes(wizSyncErr.getStatus().state)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const finalSt = wizSyncErr.getStatus();
    assert.equal(finalSt.state, 'done');
    assert.equal(finalSt.result?.syncOk, false);
    assert.match(String(finalSt.result?.syncError || ''), /simulated post-sync failure/);
  } finally {
    wizSyncErr.close();
  }
});

test('v1.17 regression: strictUnique requires excluding active account on 7d resets (5h jump with shared 7d cannot auto-switch)', () => {
  const tmp = makeTmpDir();
  const nowMs = Date.now();
  const r7Gem = nowMs + 4 * 86400_000;
  const r7Tp = nowMs + 5 * 86400_000;
  const r5Old = nowMs + 2 * 3600_000;
  const r5Jump = nowMs + 4.5 * 3600_000;

  try {
    const { db } = openTelemetryCacheDb(tmp);
    ensureAccountSchema(db, nowMs);
    const { account: accB } = createAccount(db, { name: 'AccB' }, nowMs);
    // Both default (active) and accB share identical 7d resets; only 5h differs
    addQuotaAnchor(db, { accountId: 'default', pool: 'gemini', windowType: '7d', remainingPct: 70, capturedAt: nowMs - 600_000, resetAt: r7Gem, anchorSource: 'auto_agy_cli' }, nowMs);
    addQuotaAnchor(db, { accountId: 'default', pool: 'third_party', windowType: '7d', remainingPct: 80, capturedAt: nowMs - 600_000, resetAt: r7Tp, anchorSource: 'auto_agy_cli' }, nowMs);
    addQuotaAnchor(db, { accountId: 'default', pool: 'gemini', windowType: '5h', remainingPct: 60, capturedAt: nowMs - 600_000, resetAt: r5Old, anchorSource: 'auto_agy_cli' }, nowMs);
    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 70, capturedAt: nowMs - 600_000, resetAt: r7Gem, anchorSource: 'auto_agy_cli' }, nowMs);
    addQuotaAnchor(db, { accountId: accB.id, pool: 'third_party', windowType: '7d', remainingPct: 80, capturedAt: nowMs - 600_000, resetAt: r7Tp, anchorSource: 'auto_agy_cli' }, nowMs);
    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '5h', remainingPct: 90, capturedAt: nowMs - 600_000, resetAt: r5Jump, anchorSource: 'auto_agy_cli' }, nowMs);

    const pricing = loadPricingState(tmp);
    const step1 = evaluateStep1(
      db,
      pricing,
      {
        buckets: [
          { pool: 'gemini', windowType: '7d', remainingPct: 69, resetAt: r7Gem },
          { pool: 'third_party', windowType: '7d', remainingPct: 79, resetAt: r7Tp },
          { pool: 'gemini', windowType: '5h', remainingPct: 88, resetAt: r5Jump },
        ],
        activeAccountId: 'default',
        nowMs,
      }
    );
    assert.notEqual(step1.strictUnique, true, 'strictUnique must not be true when active account still matches all observed 7d resets');
    db.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.17 regression: external snapshot rejects null remainingPct, isolates app snapshot from CLI fixed binding, and auth_watcher preserves pending events across suppression', async () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  mkdirSync(dataDir, { recursive: true });
  const snapPath = path.join(dataDir, EXTERNAL_SNAPSHOT_FILENAME);
  const nowMs = Date.now();

  try {
    // 1. Null remainingPct rejected
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: 1,
        source: 'companion',
        hostKind: 'app',
        instanceId: 'inst-1',
        observedAtMs: nowMs,
        account: { email: 'a@example.com' },
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: null }],
      })
    );
    const badSnap = readExternalQuotaSnapshot(dataDir, { nowMs });
    assert.equal(badSnap.ok, false);
    assert.equal(badSnap.code, 'invalid_bucket');

    // 2. App snapshot with unknown email never falls back to CLI fixed binding
    const { db } = openTelemetryCacheDb(dataDir);
    ensureAccountSchema(db, nowMs);
    updateAccount(db, { id: 'default', externalEmail: 'cli@example.com' }, nowMs);
    const { account: accB } = createAccount(db, { name: 'AccB', externalEmail: 'b@example.com' }, nowMs);
    const pricing = loadPricingState(dataDir);
    const mgr = createAutoQuotaManager({ dataDir });
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: 1,
        source: 'companion',
        hostKind: 'app',
        instanceId: 'inst-1',
        observedAtMs: nowMs - 1000,
        account: { email: 'unbound@example.com' },
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 55 }],
      })
    );
    const ing = mgr.ingestExternalQuotaSnapshot(
      db,
      pricing,
      { externalSnapshotEnabled: true, targetAccountId: accB.id },
      { nowMs }
    );
    assert.equal(ing.code, 'unmapped_external_account');
    assert.equal(ing.inserted?.length || 0, 0);
    db.close();

    // 3. auth_watcher treats 0-byte file_stat as absent and preserves pending event across beginSuppression/endSuppression
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    mkdirSync(geminiDir, { recursive: true });
    const credFile = path.join(geminiDir, 'jetski-standalone-oauth-token');
    writeFileSync(credFile, ''); // 0-byte empty file should be treated as absent
    let fakeNow = nowMs;
    const events = [];
    const watcher = createAuthWatcher({
      platform: 'linux',
      homeDir,
      dataDir,
      pollIntervalMs: 60_000,
      debounceMs: 80,
      eventCooldownMs: 10,
      selfSuppressMs: 20,
      nowFn: () => fakeNow,
      onAuthEvent: async (ev) => {
        events.push(ev);
        return { changed: true };
      },
    });
    watcher.configure({ loginWatcher: true });
    // Trigger an external change so it enters debounce
    fakeNow += 1000;
    writeFileSync(credFile, '{"x":1}');
    watcher.pollOnce();
    // Begin suppression BEFORE debounce fires, then end suppression -> pending event must still flush!
    watcher.beginSuppression('test');
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(events.length, 0, 'must not fire while suppressed');
    fakeNow += 500;
    watcher.endSuppression('test');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(events.length, 1, 'pending external event observed before suppression must flush after endSuppression');
    watcher.stop();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.17 regression: sync schema tier_changed_at self-heal, merge_adopt alias preservation, undo anchor UID guard, and straddling remote bucket dedup', () => {
  const tmp = makeTmpDir();
  const nowMs = Date.now();
  try {
    const { db } = openTelemetryCacheDb(tmp);
    ensureAccountSchema(db, nowMs);
    ensureSyncSchema(db, { localMachineId: 'm_local' });

    // 1. P0-7: Neither indexer startup nor sync init heuristically wipes v1.16 free->pro cutoffs (local or cross-device);
    //    authoritative reconciliation happens when the author machine emits explicit `tier.changedAt`.
    const { account: accLocal } = createAccount(db, { name: 'LocalUpgrade', tier: 'pro', tierSource: 'auto_plan_tier' }, nowMs);
    const { account: accRemote } = createAccount(db, { name: 'RemoteLegacyUpgrade', tier: 'pro', tierSource: 'auto_plan_tier' }, nowMs);
    const tsCutoff = nowMs - 3600_000;
    db.prepare('UPDATE accounts SET tier_changed_at = ?, field_versions_json = ? WHERE id = ?').run(
      tsCutoff,
      JSON.stringify({ tier: { versionTs: tsCutoff, authorMachineId: 'm_local' } }),
      accLocal.id
    );
    db.prepare('UPDATE accounts SET tier_changed_at = ?, field_versions_json = ? WHERE id = ?').run(
      tsCutoff,
      JSON.stringify({ tier: { versionTs: tsCutoff, authorMachineId: 'm_remote' } }),
      accRemote.id
    );
    // Both indexer restart (without localMachineId) and sync init (with localMachineId) preserve both cutoffs
    ensureSyncSchema(db);
    assert.equal(db.prepare('SELECT tier_changed_at FROM accounts WHERE id = ?').get(accLocal.id).tier_changed_at, tsCutoff);
    assert.equal(db.prepare('SELECT tier_changed_at FROM accounts WHERE id = ?').get(accRemote.id).tier_changed_at, tsCutoff);
    ensureSyncSchema(db, { localMachineId: 'm_local' });
    assert.equal(db.prepare('SELECT tier_changed_at FROM accounts WHERE id = ?').get(accLocal.id).tier_changed_at, tsCutoff);
    assert.equal(db.prepare('SELECT tier_changed_at FROM accounts WHERE id = ?').get(accRemote.id).tier_changed_at, tsCutoff);

    // 2. P0-8: Explicit merge stamps adopted aliases with reason='merge_adopt' so startup self-heal keeps them
    const { account: srcAcc } = createAccount(db, { name: 'SrcAcc', externalEmail: 'src@example.com' }, nowMs);
    const { account: dstAcc } = createAccount(db, { name: 'DstAcc' }, nowMs);
    const { account: thirdAcc } = createAccount(db, { name: 'ThirdAcc' }, nowMs);
    db.prepare(
      `INSERT INTO sync_account_aliases (source_machine_id, remote_account_id, local_account_id, reason, updated_at)
       VALUES ('m_peer3', ?, ?, 'email', ?)`
    ).run(thirdAcc.id, srcAcc.id, nowMs);
    mergeAccount(db, { fromId: srcAcc.id, toId: dstAcc.id }, nowMs + 100);
    const aliasAfterMerge = db
      .prepare("SELECT local_account_id, reason FROM sync_account_aliases WHERE source_machine_id = 'm_peer3' AND remote_account_id = ?")
      .get(thirdAcc.id);
    assert.equal(aliasAfterMerge.local_account_id, dstAcc.id);
    assert.equal(aliasAfterMerge.reason, 'merge_adopt');
    ensureSyncSchema(db, { localMachineId: 'm_local' });
    const aliasAfterHeal = db
      .prepare("SELECT local_account_id FROM sync_account_aliases WHERE source_machine_id = 'm_peer3' AND remote_account_id = ?")
      .get(thirdAcc.id);
    assert.equal(aliasAfterHeal?.local_account_id, dstAcc.id, 'explicitly merged alias must survive stale-email self-heal');

    // Cross-machine 'default' email alias must NEVER be deleted just because local DB also has a 'default' row
    db.prepare(
      `INSERT OR REPLACE INTO sync_account_aliases (source_machine_id, remote_account_id, local_account_id, reason, updated_at)
       VALUES ('m_peer_linux', 'default', ?, 'email', ?)`
    ).run(dstAcc.id, nowMs);
    ensureSyncSchema(db, { localMachineId: 'm_local' });
    const defAliasAfterHeal = db
      .prepare("SELECT local_account_id FROM sync_account_aliases WHERE source_machine_id = 'm_peer_linux' AND remote_account_id = 'default'")
      .get();
    assert.equal(defAliasAfterHeal?.local_account_id, dstAcc.id, "cross-machine 'default' email alias must survive startup self-heal");

    // 3. P0-9: undoAccountSwitch protects edited anchor (rotated UID) AND legacy ID-only snapshot without UID
    const ancEditId = addQuotaAnchor(
      db,
      { accountId: dstAcc.id, pool: 'gemini', windowType: '7d', remainingPct: 85, capturedAt: nowMs - 2000, anchorSource: 'auto_agy_cli' },
      nowMs
    );
    const ancLegacyId = addQuotaAnchor(
      db,
      { accountId: dstAcc.id, pool: 'third_party', windowType: '7d', remainingPct: 90, capturedAt: nowMs - 2000, anchorSource: 'auto_agy_cli' },
      nowMs
    );
    const sw = addAccountSwitch(
      db,
      {
        accountId: dstAcc.id,
        source: 'cli',
        effectiveFromMs: nowMs - 3000,
        undoSnapshot: {
          createdAnchorIds: [ancLegacyId], // legacy snapshot lacking createdAnchorUids
          prevAccountTier: { accountId: dstAcc.id, tier: 'free', tierSource: 'manual', tierChangedAt: null },
        },
      },
      nowMs
    );
    recordSwitchUndoAnchors(db, sw.switchEntry.id, [ancEditId]);
    // Simulate user editing ancEdit -> rotates anchor_uid
    updateQuotaAnchor(db, { id: ancEditId, note: 'user edited' });
    // Simulate auto tier write on dstAcc before undo
    updateAccount(db, { id: dstAcc.id, tier: 'pro', tierSource: 'auto_plan_tier' }, nowMs + 50);

    undoAccountSwitch(db, sw.switchEntry.id, nowMs + 100);
    assert.ok(db.prepare('SELECT id FROM quota_anchors WHERE id = ?').get(ancEditId), 'edited anchor with rotated UID must not be deleted by undo');
    assert.ok(db.prepare('SELECT id FROM quota_anchors WHERE id = ?').get(ancLegacyId), 'legacy ID-only snapshot must conservatively skip deleting sync-UID anchor');
    const dstAfterUndo = db.prepare('SELECT tier, field_versions_json FROM accounts WHERE id = ?').get(dstAcc.id);
    assert.equal(dstAfterUndo.tier, 'free');
    assert.equal(JSON.parse(dstAfterUndo.field_versions_json).tier?.value, 'free');

    // 4. P0-10: Single remote bucket straddling an anchor (both 2-anchor and 1-anchor cycles) is excluded from
    //    remoteCycleSpendUsd and counted ONCE (never doubled or split into both exact and ambiguous).
    const { account: accSplit } = createAccount(db, { name: 'SplitAcc', tier: 'pro' }, nowMs);
    db.prepare(
      `INSERT INTO sync_peers (machine_id, display_name, last_contact_at, last_coverage_at, ignored, fork_detected)
       VALUES ('m_peer', 'Peer', ?, ?, 0, 0)`
    ).run(nowMs, nowMs);
    const t0 = nowMs - 3600_000;
    const t1 = nowMs - 1800_000;
    const reset7d = nowMs + 5 * 86400_000;
    addQuotaAnchor(db, { accountId: accSplit.id, pool: 'gemini', windowType: '7d', remainingPct: 90, capturedAt: t0, resetAt: reset7d, anchorSource: 'auto_agy_cli' }, nowMs);
    addQuotaAnchor(db, { accountId: accSplit.id, pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: t1, resetAt: reset7d, anchorSource: 'auto_agy_cli' }, nowMs);
    // Insert ONE remote rollup bucket straddling t1 (first_turn_ms < t1 < last_turn_ms)
    db.prepare(
      `INSERT INTO remote_usage_rollups
       (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx,
        turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
       VALUES ('m_peer', ?, ?, 3600000, 'cli', 'gemini-4-neon', 'gemini', 0, 2, 1000000, 0, 0, 0, 0, 0, ?, ?)`
    ).run(accSplit.id, t0, t1 - 60_000, t1 + 60_000);

    const pricingState = loadPricingState(tmp);
    const overview = getQuotaStatus(
      db,
      pricingState,
      {
        accountId: accSplit.id,
        deviceScope: 'all',
        localMachineId: 'm_local',
      },
      nowMs
    );
    const gem7d = overview.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.ok(gem7d?.syncSpendSplit, 'expected syncSpendSplit on multi-device summary');
    assert.equal(gem7d.syncSpendSplit.calibrationComplete, false);
    assert.equal(gem7d.syncSpendSplit.ambiguousRowCount, 1, 'single straddling bucket must be counted once, not once per adjacent segment');
    assert.equal(gem7d.syncSpendSplit.remoteCycleSpendUsd, 0);
    assert.equal(gem7d.syncSpendSplit.ambiguousSpendUsd, 3, '1M uncached input of gemini-4-neon = $3 (must not double-count to $6)');

    // Also verify single-anchor cycle with a single bucket straddling that lone anchor
    const { account: accSingle } = createAccount(db, { name: 'SingleAnchorAcc', tier: 'pro' }, nowMs);
    addQuotaAnchor(db, { accountId: accSingle.id, pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: t1, resetAt: reset7d, anchorSource: 'auto_agy_cli' }, nowMs);
    db.prepare(
      `INSERT INTO remote_usage_rollups
       (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx,
        turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
       VALUES ('m_peer', ?, ?, 3600000, 'cli', 'gemini-4-neon', 'gemini', 0, 2, 1000000, 0, 0, 0, 0, 0, ?, ?)`
    ).run(accSingle.id, t0, t1 - 60_000, t1 + 60_000);
    const singleOv = getQuotaStatus(
      db,
      pricingState,
      {
        accountId: accSingle.id,
        deviceScope: 'all',
        localMachineId: 'm_local',
      },
      nowMs
    );
    const singleGem = singleOv.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(singleGem.syncSpendSplit.calibrationComplete, false);
    assert.equal(singleGem.syncSpendSplit.remoteCycleSpendUsd, 0, 'single-anchor straddling bucket must not be counted in remoteCycleSpendUsd');
    assert.equal(singleGem.syncSpendSplit.ambiguousRowCount, 1);
    assert.equal(singleGem.syncSpendSplit.ambiguousSpendUsd, 3);

    db.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.17 regression: switch-proposals GET keeps offerDesktopSync in auto mode, hides in off mode, and confirm registers anchors for undo', async () => {
  const tmp = makeTmpDir();
  const nowMs = Date.now();
  const dataDir = path.join(tmp, 'data');
  mkdirSync(dataDir, { recursive: true });
  saveAccountsSettings(dataDir, { desktopSyncMode: 'auto' });
  writeFileSync(
    path.join(dataDir, 'switch_detector_state.json'),
    JSON.stringify({
      state: 'NORMAL',
      sinceMs: nowMs,
      lastAutoSwitchNotice: {
        switchId: 9,
        toAccountId: 'acc_2',
        toAccountName: 'Acc2',
        offerDesktopSync: true,
        createdAt: nowMs,
      },
    })
  );
  const rt = createLensRuntime({ dataDir, readOnly: false });
  const routes = new Map();
  rt.registerRoutes((method, p, handler) => routes.set(`${method} ${p}`, handler));
  try {
    const rAuto = await routes.get('GET /api/accounts/switch-proposals')({}, {});
    assert.equal(rAuto.notice?.offerDesktopSync, true, 'auto mode must preserve valid CLI-only desktop sync CTA');

    saveAccountsSettings(dataDir, { desktopSyncMode: 'off' });
    const rOff = await routes.get('GET /api/accounts/switch-proposals')({}, {});
    assert.equal(rOff.notice?.offerDesktopSync, false, 'off mode must hide desktop sync CTA');

    // Confirming a pending proposal with observedBuckets must record inserted anchor IDs + UIDs in undo_snapshot
    const accNew = createAccount(rt.cacheDb, { name: 'ConfirmedAcc', externalEmail: 'conf@example.com' }, nowMs).account;
    writeFileSync(
      path.join(dataDir, 'pending_switch_proposal.json'),
      JSON.stringify({
        id: 'prop-confirm-undo-1',
        revision: 1,
        level: 'B',
        createdAt: nowMs - 10_000,
        updatedAt: nowMs - 5_000,
        observedAt: nowMs - 5_000,
        expiresAt: nowMs + 3600_000,
        fromAccountId: 'default',
        suggestedAccountId: accNew.id,
        email: 'conf@example.com',
        effectiveFromMs: nowMs - 60_000,
        timeConfidence: 'exact',
        observedBuckets: [
          { pool: 'gemini', windowType: '7d', remainingPct: 82, resetAt: nowMs + 5 * 86400_000 },
        ],
      })
    );
    const confRes = await routes.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: 'prop-confirm-undo-1',
      proposalRevision: 1,
      accountId: accNew.id,
      effectiveFromMs: nowMs - 60_000,
    });
    assert.equal(confRes.ok, true);
    assert.ok(confRes.switchEntry?.id > 0);
    assert.ok((confRes.quotaSync?.inserted?.length || 0) >= 1, 'confirm must commit observed quota buckets');
    const insertedId = confRes.quotaSync.inserted[0].id;
    const swRow = rt.cacheDb.prepare('SELECT undo_snapshot FROM account_switches WHERE id = ?').get(confRes.switchEntry.id);
    const snap = JSON.parse(swRow.undo_snapshot || '{}');
    assert.ok(snap.createdAnchorIds?.includes(insertedId), 'confirm route must register inserted anchor ID into undo_snapshot');
    assert.ok(snap.createdAnchorUids?.[String(insertedId)], 'confirm route must register anchor_uid into undo_snapshot');

    // Undoing the confirmed switch removes the anchor cleanly
    const undoRes = undoAccountSwitch(rt.cacheDb, confRes.switchEntry.id, nowMs + 100);
    assert.ok(undoRes.removedAnchorIds.includes(insertedId));
    assert.equal(rt.cacheDb.prepare('SELECT id FROM quota_anchors WHERE id = ?').get(insertedId), undefined);
  } finally {
    rt.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.17 regression: ephemeral probes set AGY_CLI_DISABLE_AUTO_UPDATE=true while updateAgyCli runs agy update cleanly and honors read-only guard', async () => {
  const seenEnvs = [];
  let curVer = '1.5.27';
  const fakeExec = async (_cmd, args, opts) => {
    seenEnvs.push({ args: [...args], disableAutoUpdate: opts?.env?.AGY_CLI_DISABLE_AUTO_UPDATE });
    if (args.includes('--version')) return { stdout: `${curVer}\n`, stderr: '' };
    if (args.includes('update')) {
      curVer = '1.5.28';
      return { stdout: 'Updated to 1.5.28\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  // Probe must inject AGY_CLI_DISABLE_AUTO_UPDATE='true'
  const pr = await probeAgyCli({
    cliPath: '/usr/local/bin/agy',
    env: {},
    platform: 'linux',
    fileExistsFn: (p) => p === '/usr/local/bin/agy',
    execFileFn: fakeExec,
  });
  assert.equal(pr.ok, true);
  assert.equal(seenEnvs[0].disableAutoUpdate, 'true');

  // updateAgyCli must NOT inject AGY_CLI_DISABLE_AUTO_UPDATE='true' on the actual `update` call
  const upd = await updateAgyCli({
    cliPath: '/usr/local/bin/agy',
    env: {},
    platform: 'linux',
    fileExistsFn: (p) => p === '/usr/local/bin/agy',
    execFileFn: fakeExec,
  });
  assert.equal(upd.ok, true);
  assert.equal(upd.updated, true);
  assert.equal(upd.code, 'updated');
  assert.equal(upd.prevVersion, '1.5.27');
  assert.equal(upd.version, '1.5.28');
  const updateCall = seenEnvs.find((e) => e.args.includes('update'));
  assert.equal(updateCall?.disableAutoUpdate, undefined);

  // Second update with same version reports already_latest
  const upd2 = await updateAgyCli({
    cliPath: '/usr/local/bin/agy',
    env: {},
    platform: 'linux',
    fileExistsFn: (p) => p === '/usr/local/bin/agy',
    execFileFn: fakeExec,
  });
  assert.equal(upd2.ok, true);
  assert.equal(upd2.updated, false);
  assert.equal(upd2.code, 'already_latest');

  // Read-only route guard
  const tmp = makeTmpDir();
  const roRt = createLensRuntime({ dataDir: tmp, readOnly: true });
  const roRoutes = new Map();
  roRt.registerRoutes((method, p, handler) => roRoutes.set(`${method} ${p}`, handler));
  try {
    const blocked = await roRoutes.get('POST /api/auto-quota/update-cli')({});
    assert.equal(blocked.status, 403);
  } finally {
    roRt.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.17 regression: computeNextAutoSyncDelayMs catches up overdue offline peers in 5-15s and preserves remainder/backoff', () => {
  const now = 1_800_000_000_000;
  // Disabled when autoSyncMinutes <= 0
  assert.equal(computeNextAutoSyncDelayMs({ autoSyncMinutes: 0, nowMs: now }), null);
  // Offline 3h with 30m interval -> overdue catch-up in 5-15s
  const overdueDelay = computeNextAutoSyncDelayMs({
    autoSyncMinutes: 30,
    lastPushAt: now - 3 * 3600_000,
    lastPullAt: now - 3 * 3600_000,
    nowMs: now,
    randomFn: () => 0.5,
  });
  assert.equal(overdueDelay, 10_000, '3h offline machine must catch up within 5-15s instead of waiting another 30m');
  // Restarted 10m after last sync with 30m interval -> waits only remaining 20m + jitter
  const remDelay = computeNextAutoSyncDelayMs({
    autoSyncMinutes: 30,
    lastPushAt: now - 10 * 60_000,
    nowMs: now,
    randomFn: () => 0,
  });
  assert.equal(remDelay, 20 * 60_000);
  // Consecutive background errors start at 30s and double up to the normal sync interval cap (30m, even with max jitter)
  assert.equal(computeNextAutoSyncDelayMs({ autoSyncMinutes: 30, consecutiveErrors: 1, nowMs: now, randomFn: () => 0 }), 30_000);
  assert.equal(computeNextAutoSyncDelayMs({ autoSyncMinutes: 30, consecutiveErrors: 2, nowMs: now, randomFn: () => 0 }), 60_000);
  assert.equal(computeNextAutoSyncDelayMs({ autoSyncMinutes: 30, consecutiveErrors: 3, nowMs: now, randomFn: () => 0 }), 120_000);
  assert.equal(computeNextAutoSyncDelayMs({ autoSyncMinutes: 30, consecutiveErrors: 6, nowMs: now, randomFn: () => 0 }), 16 * 60_000);
  assert.equal(computeNextAutoSyncDelayMs({ autoSyncMinutes: 30, consecutiveErrors: 7, nowMs: now, randomFn: () => 0 }), 30 * 60_000);
  assert.equal(computeNextAutoSyncDelayMs({ autoSyncMinutes: 30, consecutiveErrors: 7, nowMs: now, randomFn: () => 0.99 }), 30 * 60_000);
  assert.equal(computeNextAutoSyncDelayMs({ autoSyncMinutes: 30, consecutiveErrors: 12, nowMs: now, randomFn: () => 0.99 }), 30 * 60_000);
});
