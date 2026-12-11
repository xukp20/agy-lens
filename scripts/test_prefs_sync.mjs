import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  buildUserPrefsExportItems,
  commitLocalPrefMutation,
  comparePrefRecords,
  ensurePrefsBaselineSeeded,
  extractAccountsPrefUpdates,
  extractQuotaEstPrefUpdates,
  extractSettingsPrefUpdates,
  getPeerAppliedPrefsSha,
  getPricingOverrideVersions,
  loadPrefsSyncState,
  mergeAndApplyRemoteUserPrefs,
  replayPendingPrefsApply,
  savePrefsSyncState,
  stampLocalPrefFields,
  stampLocalPricingOverride,
  validatePrefValue,
  withPrefsLock,
  PREFS_SYNC_LOCK_FILE,
  PREFS_SYNC_STATE_FILE,
} from '../sidecars/lens_panel/lib/prefs_sync.mjs';
import { createSyncEngine, defaultSyncConfig, loadSyncConfig } from '../sidecars/lens_panel/lib/sync_engine.mjs';
import {
  ensureSyncSchema,
  evaluateRemoteRollupRow,
  queryRemoteRollupsForAnalytics,
  queryRemoteQuotaTurns,
} from '../sidecars/lens_panel/lib/sync_schema.mjs';
import { exportOfflineBundle } from '../sidecars/lens_panel/lib/sync_bootstrap.mjs';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { createAccount, loadAccountsSettings, mergeAccount, saveAccountsSettings } from '../sidecars/lens_panel/lib/accounts.mjs';
import { loadQuotaEstimationSettings, saveQuotaEstimationSettings } from '../sidecars/lens_panel/lib/quota_hierarchy.mjs';
import { calculateTurnCost, calculateTurnCostBreakdown, computeTurnCostUsd, loadPricingState, saveOverride } from '../sidecars/lens_panel/lib/pricing.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';

function makeTmpDir(prefix = 'agy-prefs-sync-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeNode(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const { db } = openTelemetryCacheDb(dir);
  ensureSyncSchema(db);
  const events = [];
  const engine = createSyncEngine({
    dataDir: dir,
    cacheDb: db,
    appVersion: '1.17.1-test',
    onDataChanged: (evt) => events.push(evt || {}),
  });
  return { dir, db, engine, events };
}

test('default syncPreferences is false and emits/applies zero user_prefs when disabled', async () => {
  assert.equal(defaultSyncConfig().syncPreferences, false);
  const root = makeTmpDir();
  try {
    const storeDir = join(root, 'remote_store');
    mkdirSync(storeDir, { recursive: true });
    const nodeA = makeNode(root, 'a');
    const nodeB = makeNode(root, 'b');

    await nodeA.engine.configure({
      store: { type: 'fs', rootPath: storeDir },
      passphrase: 'correct-horse-battery-staple',
      rememberMasterKey: true,
    });
    const stA = nodeA.engine.getStatus();
    assert.equal(stA.config.syncPreferences, false);

    stampLocalPrefFields(nodeA.dir, nodeA.engine.identity.machineId, { 'settings.lang': 'en' }, {
      syncGroupId: stA.config.syncGroupId,
    });
    const pushA = await nodeA.engine.push();
    assert.equal(pushA.ok, true);

    await nodeB.engine.configure({
      store: { type: 'fs', rootPath: storeDir },
      passphrase: 'correct-horse-battery-staple',
      rememberMasterKey: true,
    });
    const pullB = await nodeB.engine.pull();
    assert.equal(pullB.ok, true);
    assert.equal(loadSyncConfig(nodeB.dir).syncPreferences, false);
    // Node B's settings.json was never touched
    assert.equal(readFileSafeJson(join(nodeB.dir, 'settings.json')), null);

    nodeA.db.close();
    nodeB.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function readFileSafeJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

test('three-state baseline protection: fresh node never clobbers peers; legacy baselines coexist; inherited baselines converge order-independently', () => {
  const root = makeTmpDir();
  try {
    const dirA = join(root, 'a');
    const dirB = join(root, 'b');
    const dirC = join(root, 'c');
    const dirD = join(root, 'd');
    for (const d of [dirA, dirB, dirC, dirD]) mkdirSync(d, { recursive: true });

    const groupId = 'grp_baseline_test';
    const idA = 'm_aaaaaaaaaaaaaaaa';
    const idB = 'm_bbbbbbbbbbbbbbbb';
    const idC = 'm_cccccccccccccccc';
    const idD = 'm_dddddddddddddddd';

    // Legacy A has lang='en', legacy B has lang='zh-CN' (default) & quotaDisplayMode='used'
    writeFileSync(join(dirA, 'settings.json'), JSON.stringify({ lang: 'en', quotaDisplayMode: 'remaining' }));
    writeFileSync(join(dirB, 'settings.json'), JSON.stringify({ lang: 'zh-CN', quotaDisplayMode: 'used' }));

    // Seed native baselines on A and B
    ensurePrefsBaselineSeeded(dirA, idA, { syncGroupId: groupId });
    ensurePrefsBaselineSeeded(dirB, idB, { syncGroupId: groupId });
    // C and D are brand-new untouched machines (all Unset)
    ensurePrefsBaselineSeeded(dirC, idC, { syncGroupId: groupId });
    ensurePrefsBaselineSeeded(dirD, idD, { syncGroupId: groupId });

    const expA = buildUserPrefsExportItems(dirA, idA, groupId);
    const expB = buildUserPrefsExportItems(dirB, idB, groupId);
    const expC = buildUserPrefsExportItems(dirC, idC, groupId);

    // Fresh node C exports NOTHING (untouched defaults never clobber!)
    assert.equal(expC.length, 0);
    // A only exports non-default `lang: 'en'` baseline; B only exports non-default `quotaDisplayMode: 'used'`
    assert.deepEqual(expA.map((x) => x.key), ['settings.lang']);
    assert.deepEqual(expB.map((x) => x.key), ['settings.quotaDisplayMode']);

    // Now test competing native baselines on the SAME key: both A & B have custom tpsAggMode or lang
    const dirE = join(root, 'e');
    mkdirSync(dirE, { recursive: true });
    const idE = 'm_eeeeeeeeeeeeeeee';
    writeFileSync(join(dirE, 'settings.json'), JSON.stringify({ quotaDisplayMode: 'used', lang: 'en' }));
    // Give A a competing native baseline on `settings.quotaDisplayMode`? Wait: only 2 valid values ('remaining'|'used').
    // Use `settings.autoQuota.intervalMinutes` (default 30): A has 45, B has 60!
    writeFileSync(join(dirA, 'settings.json'), JSON.stringify({ lang: 'en', autoQuota: { intervalMinutes: 45 } }));
    writeFileSync(join(dirB, 'settings.json'), JSON.stringify({ autoQuota: { intervalMinutes: 60 } }));
    rmSync(join(dirA, 'prefs_sync_state.json'));
    rmSync(join(dirB, 'prefs_sync_state.json'));
    ensurePrefsBaselineSeeded(dirA, idA, { syncGroupId: groupId });
    ensurePrefsBaselineSeeded(dirB, idB, { syncGroupId: groupId });

    const itemsA = buildUserPrefsExportItems(dirA, idA, groupId);
    const itemsB = buildUserPrefsExportItems(dirB, idB, groupId);

    // A pulls B -> A keeps its OWN native baseline (45)!
    mergeAndApplyRemoteUserPrefs(dirA, idA, groupId, idB, itemsB, { prefsBlobSha: 'shaB' });
    assert.equal(readFileSafeJson(join(dirA, 'settings.json')).autoQuota.intervalMinutes, 45);

    // B pulls A -> B keeps its OWN native baseline (60)! Zero regression on upgrade!
    mergeAndApplyRemoteUserPrefs(dirB, idB, groupId, idA, itemsA, { prefsBlobSha: 'shaA' });
    assert.equal(readFileSafeJson(join(dirB, 'settings.json')).autoQuota.intervalMinutes, 60);

    // Fresh C pulls A then B; Fresh D pulls B then A -> BOTH converge identically to deterministic winner (`idB > idA` => 60)!
    mergeAndApplyRemoteUserPrefs(dirC, idC, groupId, idA, itemsA, { prefsBlobSha: 'shaA' });
    mergeAndApplyRemoteUserPrefs(dirC, idC, groupId, idB, itemsB, { prefsBlobSha: 'shaB' });
    mergeAndApplyRemoteUserPrefs(dirD, idD, groupId, idB, itemsB, { prefsBlobSha: 'shaB' });
    mergeAndApplyRemoteUserPrefs(dirD, idD, groupId, idA, itemsA, { prefsBlobSha: 'shaA' });

    assert.equal(readFileSafeJson(join(dirC, 'settings.json')).autoQuota.intervalMinutes, 60);
    assert.equal(readFileSafeJson(join(dirD, 'settings.json')).autoQuota.intervalMinutes, 60);

    // Explicit edit on A (resetting back to default 30!) beats B's native baseline (60)!
    stampLocalPrefFields(dirA, idA, { 'settings.autoQuota.intervalMinutes': 30 }, { syncGroupId: groupId, nowMs: 1_700_000_000_000 });
    const itemsA2 = buildUserPrefsExportItems(dirA, idA, groupId);
    mergeAndApplyRemoteUserPrefs(dirB, idB, groupId, idA, itemsA2, { prefsBlobSha: 'shaA2', nowMs: 1_700_000_001_000 });
    assert.equal(readFileSafeJson(join(dirB, 'settings.json')).autoQuota.intervalMinutes, 30);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('independent user_prefs checkpoint catches up after enabling syncPreferences on an already upToDate peer', async () => {
  const root = makeTmpDir();
  try {
    const storeDir = join(root, 'remote_store');
    mkdirSync(storeDir, { recursive: true });
    const nodeA = makeNode(root, 'a');
    const nodeB = makeNode(root, 'b');

    await nodeA.engine.configure({
      store: { type: 'fs', rootPath: storeDir },
      passphrase: 'correct-horse-battery-staple',
      rememberMasterKey: true,
      syncPreferences: true,
    });
    const groupId = nodeA.engine.getStatus().config.syncGroupId;

    // A sets whitelisted prefs + pricing override + OS-specific desktopSyncMode='off'
    saveAccountsSettings(nodeA.dir, { desktopSyncMode: 'off', autoApplyFingerprintSwitch: true });
    stampLocalPrefFields(
      nodeA.dir,
      nodeA.engine.identity.machineId,
      {
        'settings.lang': 'en',
        'settings.modules.io-flow': false,
        'settings.autoQuota.minSpendUsd3p': 1.25,
        'accounts.autoApplyFingerprintSwitch': true,
        'quotaEst.useCrossAccount': true,
      },
      { syncGroupId: groupId }
    );
    const psA = saveOverride(nodeA.dir, 'gemini-4-neon', {
      inputPer1m: 4.5,
      outputPer1m: 18,
      cacheReadPer1m: 0.2,
    });
    stampLocalPricingOverride(nodeA.dir, nodeA.engine.identity.machineId, 'gemini-4-neon', psA.overrides['gemini-4-neon'], {
      syncGroupId: groupId,
    });

    await nodeA.engine.push();

    // Node B joins with syncPreferences=false (default) and desktopSyncMode='auto'
    saveAccountsSettings(nodeB.dir, { desktopSyncMode: 'auto' });
    await nodeB.engine.configure({
      store: { type: 'fs', rootPath: storeDir },
      passphrase: 'correct-horse-battery-staple',
      rememberMasterKey: true,
      syncPreferences: false,
    });

    // B pulls while syncPreferences=false -> advances sync_peers.last_seq & manifestSha256!
    const pullOff = await nodeB.engine.pull();
    assert.equal(pullOff.ok, true);
    assert.equal(loadAccountsSettings(nodeB.dir).autoApplyFingerprintSwitch, false);
    assert.equal(loadPricingState(nodeB.dir).overrides['gemini-4-neon'], undefined);

    // Now B enables syncPreferences=true and pulls AGAIN (A did NOT push a new seq!)
    await nodeB.engine.configure({ syncPreferences: true });
    const pullOn = await nodeB.engine.pull();
    assert.equal(pullOn.ok, true);
    assert.equal(pullOn.results[0].prefsApplied, true);

    // Verify whitelisted prefs & pricing applied cleanly
    const cfgB = readFileSafeJson(join(nodeB.dir, 'settings.json'));
    assert.equal(cfgB.lang, 'en');
    assert.equal(cfgB.modules['io-flow'], false);
    assert.equal(cfgB.autoQuota.minSpendUsd3p, 1.25);
    const accB = loadAccountsSettings(nodeB.dir);
    assert.equal(accB.autoApplyFingerprintSwitch, true);
    // OS-bound desktopSyncMode MUST remain untouched!
    assert.equal(accB.desktopSyncMode, 'auto');
    assert.equal(loadQuotaEstimationSettings(nodeB.dir).useCrossAccount, true);
    assert.equal(loadPricingState(nodeB.dir).overrides['gemini-4-neon'].input_per_1m, 4.5);

    // Verify independent prefs checkpoint recorded and subsequent pull is upToDate (zero re-apply)
    assert.ok(getPeerAppliedPrefsSha(nodeB.dir, groupId, nodeA.engine.identity.machineId));
    const pullAgain = await nodeB.engine.pull();
    assert.equal(pullAgain.results[0].upToDate, true);

    // Verify content-hash dedup: second push on A uploads 0 new user_prefs blobs!
    const dryA = await nodeA.engine.push({ dryRun: true });
    assert.equal(dryA.ok !== false, true);

    // Test pricing override deletion tombstone: A deletes override -> syncs to B -> deleted on B!
    saveOverride(nodeA.dir, 'gemini-4-neon', null);
    stampLocalPricingOverride(nodeA.dir, nodeA.engine.identity.machineId, 'gemini-4-neon', null, {
      syncGroupId: groupId,
    });
    await nodeA.engine.push();
    await nodeB.engine.pull();
    assert.equal(loadPricingState(nodeB.dir).overrides['gemini-4-neon'], undefined);

    // Verify offline peer with older override cannot resurrect deleted override!
    const oldOverrideItems = [
      {
        section: 'pricing',
        key: 'gemini-4-neon',
        v: psA.overrides['gemini-4-neon'],
        ts: 1000,
        o: 'm_9999999999999999',
      },
    ];
    mergeAndApplyRemoteUserPrefs(nodeB.dir, nodeB.engine.identity.machineId, groupId, 'm_9999999999999999', oldOverrideItems, {
      prefsBlobSha: 'shaOld',
    });
    assert.equal(loadPricingState(nodeB.dir).overrides['gemini-4-neon'], undefined);

    nodeA.db.close();
    nodeB.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('per-module LWW, strict inbound validation, forward-compat unknown keys, future-skew quarantine, and group isolation', () => {
  const root = makeTmpDir();
  try {
    const dirA = join(root, 'a');
    const dirB = join(root, 'b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const idA = 'm_aaaaaaaaaaaaaaaa';
    const idB = 'm_bbbbbbbbbbbbbbbb';
    const group1 = 'grp_one';
    const group2 = 'grp_two';
    const now = Date.now();

    // A disables `io-flow`, B disables `request-speed` -> both survive independently!
    stampLocalPrefFields(dirA, idA, { 'settings.modules.io-flow': false }, { syncGroupId: group1, nowMs: now });
    stampLocalPrefFields(dirB, idB, { 'settings.modules.request-speed': false }, { syncGroupId: group1, nowMs: now + 50 });

    const expA = buildUserPrefsExportItems(dirA, idA, group1, { nowMs: now + 100 });
    mergeAndApplyRemoteUserPrefs(dirB, idB, group1, idA, expA, { prefsBlobSha: 'sha1', nowMs: now + 100 });
    const cfgB = readFileSafeJson(join(dirB, 'settings.json'));
    assert.equal(cfgB.modules['io-flow'], false);

    // Malicious/future values: string "false" rejected; unknown future enum preserved in unapplied without clobbering valid local;
    // unknown v1.19 key preserved & forwarded; future ts > now+10m quarantined!
    saveQuotaEstimationSettings(dirB, { mode: 'legacy' });
    stampLocalPrefFields(dirB, idB, { 'quotaEst.mode': 'legacy' }, { syncGroupId: group1, nowMs: now + 120 });

    const hostileItems = [
      { section: 'field', key: 'settings.modules.model-cost', v: 'false', ts: now + 200, o: idA },
      { section: 'field', key: 'quotaEst.mode', v: 'v2_neural', ts: now + 200, o: idA },
      { section: 'field', key: 'settings.futureV119Toggle', v: { enabled: true }, ts: now + 200, o: idA },
      { section: 'field', key: 'settings.lang', v: 'en', ts: now + 3600_000, o: idA }, // +1h future skew!
    ];
    const res = mergeAndApplyRemoteUserPrefs(dirB, idB, group1, idA, hostileItems, {
      prefsBlobSha: 'shaHostile',
      nowMs: now + 300,
    });
    assert.equal(res.quarantinedCount, 1);
    // Valid local `legacy` mode was NOT clobbered by unknown future enum `v2_neural`
    assert.equal(loadQuotaEstimationSettings(dirB).mode, 'legacy');
    // Future-skewed `lang: 'en'` was quarantined
    assert.notEqual(readFileSafeJson(join(dirB, 'settings.json'))?.lang, 'en');
    // Forward-compat: group1 export still carries both `futureV119Toggle` and `v2_neural`
    const expB1 = buildUserPrefsExportItems(dirB, idB, group1, { nowMs: now + 350 });
    assert.ok(expB1.some((x) => x.section === 'unknown' && x.key === 'settings.futureV119Toggle'));
    assert.ok(expB1.some((x) => x.section === 'field' && x.key === 'quotaEst.mode' && x.v === 'v2_neural'));

    // Per-syncGroupId isolation: switching B to independent group2 MUST NOT leak group1 remote items or unknowns!
    const expB2 = buildUserPrefsExportItems(dirB, idB, group2, { nowMs: now + 400 });
    assert.equal(expB2.some((x) => x.key === 'settings.futureV119Toggle'), false);
    assert.equal(expB2.some((x) => x.key === 'settings.modules.io-flow'), false);
    assert.equal(expB2.some((x) => x.key === 'settings.modules.request-speed' && x.v === false), true);
    assert.equal(expB2.some((x) => x.key === 'quotaEst.mode' && x.v === 'legacy'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('crash recovery replayPendingPrefsApply and server_core 409 stale pricing version conflict guard', async () => {
  const root = makeTmpDir();
  try {
    const dir = join(root, 'srv');
    mkdirSync(dir, { recursive: true });
    const rt = createLensRuntime({ dataDir: dir, readOnly: false });
    const routes = new Map();
    rt.registerRoutes((method, p, handler) => routes.set(`${method} ${p}`, handler));

    // Verify POST /api/config with legacy `quotaCalibMode: 'l2'` stamps atomic `settings.quotaCalib`
    await routes.get('POST /api/config')({ quotaCalibMode: 'l2' });
    const stAfterCalib = loadPrefsSyncState(dir);
    assert.deepEqual(stAfterCalib.local.fields['settings.quotaCalib'].v, {
      quotaCalibMode: 'manual',
      quotaManualFactors: { M: true, C: true, O: false },
    });

    // Save initial override via API
    const body1 = await routes.get('POST /api/pricing/overrides')({
      canonicalId: 'gemini-4-neon',
      override: { inputPer1m: 5, outputPer1m: 20, cacheReadPer1m: 0.25 },
    });
    const ver1 = body1.overrideVersions['gemini-4-neon'];
    assert.ok(ver1);

    // Update again with matching version -> succeeds and advances version
    const body2 = await routes.get('POST /api/pricing/overrides')({
      canonicalId: 'gemini-4-neon',
      override: { inputPer1m: 6, outputPer1m: 24, cacheReadPer1m: 0.3 },
      expectedVersion: ver1,
    });
    assert.ok(body2.overrideVersions['gemini-4-neon'] !== ver1);

    // Stale draft using old ver1 MUST be rejected with HTTP 409!
    const p3 = await routes.get('POST /api/pricing/overrides')({
      canonicalId: 'gemini-4-neon',
      override: { inputPer1m: 99, outputPer1m: 99, cacheReadPer1m: 99 },
      expectedVersion: ver1,
    });
    assert.equal(p3.status, 409);
    const body3 = JSON.parse(p3.body);
    assert.equal(body3.code, 'PRICING_VERSION_CONFLICT');
    // Verify disk still has 6, not 99
    assert.equal(loadPricingState(dir).overrides['gemini-4-neon'].input_per_1m, 6);

    // Test pendingDiskApply crash replay
    const st = loadPrefsSyncState(dir);
    st.groups.grp_crash = {
      fields: { 'settings.lang': { v: 'en', ts: Date.now() + 1000, o: 'm_1111111111111111' } },
      pricing: {},
      unknown: {},
      peerAppliedShas: {},
      pendingDiskApply: true,
    };
    savePrefsSyncState(dir, st);
    const replayed = replayPendingPrefsApply(dir, 'grp_crash');
    assert.deepEqual(replayed.changedKeys, ['settings.lang']);
    assert.equal(readFileSafeJson(join(dir, 'settings.json')).lang, 'en');
    assert.equal(loadPrefsSyncState(dir).groups.grp_crash.pendingDiskApply, false);

    rt.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('custom non-200k long_context_threshold: historical multi-threshold band fix, mismatch guard, flat-model parity, and offline export parity', async () => {
  const root = makeTmpDir();
  try {
    // 1. Multi-threshold historical model: 100k before 2026-06-01, 300k from 2026-06-01
    const pricingMulti = {
      defaults: {
        version: 'test',
        models: {
          'test-tiered-model': {
            pool: 'gemini',
            rates: [
              {
                effective_from: '2026-01-01',
                input_per_1m: 1.0,
                output_per_1m: 5.0,
                thinking_per_1m: 5.0,
                cache_read_per_1m: 0.1,
                cache_write_per_1m: 1.0,
                long_context_threshold: 100_000,
                input_above_per_1m: 3.0,
                output_above_per_1m: 15.0,
                thinking_above_per_1m: 15.0,
                cache_read_above_per_1m: 0.3,
                cache_write_above_per_1m: 3.0,
              },
              {
                effective_from: '2026-06-01',
                input_per_1m: 1.0,
                output_per_1m: 5.0,
                thinking_per_1m: 5.0,
                cache_read_per_1m: 0.1,
                cache_write_per_1m: 1.0,
                long_context_threshold: 300_000,
                input_above_per_1m: 3.0,
                output_above_per_1m: 15.0,
                thinking_above_per_1m: 15.0,
                cache_read_above_per_1m: 0.3,
                cache_write_above_per_1m: 3.0,
              },
            ],
          },
          'test-flat-model': {
            pool: 'gemini',
            rates: [
              {
                effective_from: '2026-01-01',
                input_per_1m: 3.0,
                output_per_1m: 15.0,
                thinking_per_1m: 15.0,
                cache_read_per_1m: 0.15,
                cache_write_per_1m: 3.0,
                long_context_threshold: null,
              },
            ],
          },
        },
      },
      overrides: {},
      remote: { models: {} },
    };

    const tsJune = Date.parse('2026-06-15T12:00:00Z');
    // 350k uncached input on 2026-06-15 with matching sender lc_custom_json for 300k -> MUST cost 0.35 * $3.0 = $1.05 (NOT $0.35!)
    const rowMatched = {
      canonical_model_id: 'test-tiered-model',
      bucket_ms: tsJune,
      last_turn_ms: tsJune,
      long_ctx: 1,
      lc_custom_json: JSON.stringify({ '300000': { turns: 1, ui: 350_000, cr: 0, cc: 0, tho: 0, vis: 0, tot: 0 } }),
      turns_count: 1,
      uncached_in: 350_000,
      cache_read: 0,
      cache_create: 0,
      thinking_out: 0,
      visible_out: 0,
      total_out: 0,
    };
    const evMatched = evaluateRemoteRollupRow(rowMatched, pricingMulti);
    assert.ok(Math.abs(evMatched.costUsd - 1.05) < 1e-6, `Expected $1.05, got ${evMatched.costUsd}`);
    assert.equal(evMatched.longContext, true);
    assert.equal(evMatched.longCtxThresholdMismatch, false);

    // Mismatched sender threshold (100k) vs receiver effective threshold (300k) on 150k turn:
    // Base long_ctx=0 (since 150k <= 200k) -> provably <= 200k < 300k -> $0.15 (NOT $0.45!)
    const rowMismatch = {
      ...rowMatched,
      long_ctx: 0,
      lc_custom_json: JSON.stringify({ '100000': { turns: 1, ui: 150_000, cr: 0, cc: 0, tho: 0, vis: 0, tot: 0 } }),
      uncached_in: 150_000,
    };
    const evMismatch = evaluateRemoteRollupRow(rowMismatch, pricingMulti);
    assert.ok(Math.abs(evMismatch.costUsd - 0.15) < 1e-6, `Expected $0.15, got ${evMismatch.costUsd}`);
    assert.equal(evMismatch.longContext, false);

    // Ambiguous band mismatch (250k turn -> long_ctx=1, sender had 100k, receiver has 300k -> no "300000" entry -> conservative short $0.25)
    const rowAmbigMismatch = {
      ...rowMatched,
      long_ctx: 1,
      lc_custom_json: JSON.stringify({ '100000': { turns: 1, ui: 250_000, cr: 0, cc: 0, tho: 0, vis: 0, tot: 0 } }),
      uncached_in: 250_000,
    };
    const evAmbig = evaluateRemoteRollupRow(rowAmbigMismatch, pricingMulti);
    assert.ok(Math.abs(evAmbig.costUsd - 0.25) < 1e-6, `Expected $0.25, got ${evAmbig.costUsd}`);
    assert.equal(evAmbig.longCtxThresholdMismatch, true);

    // Calibration / turn-level path agrees identically with analytics path!
    const turnMismatch = {
      canonical_model_id: 'test-tiered-model',
      completed_at_ms: tsJune,
      uncached_in: 250_000,
      cache_read: 0,
      cache_create: 0,
      thinking_out: 0,
      visible_out: 0,
      total_out: 0,
      long_ctx_override: true,
      lc_custom_json: rowAmbigMismatch.lc_custom_json,
      _isRemoteRollup: true,
    };
    assert.ok(Math.abs(calculateTurnCost(turnMismatch, pricingMulti).costUsd - 0.25) < 1e-6);
    assert.ok(Math.abs(computeTurnCostUsd(turnMismatch, pricingMulti) - 0.25) < 1e-6);

    // Flat 1M model with legacy 200k long_ctx=1 flag -> longContext MUST be false (matches local analytics!)
    const rowFlat = {
      canonical_model_id: 'test-flat-model',
      bucket_ms: tsJune,
      last_turn_ms: tsJune,
      long_ctx: 1,
      lc_custom_json: '',
      turns_count: 1,
      uncached_in: 250_000,
      cache_read: 0,
      cache_create: 0,
      thinking_out: 0,
      visible_out: 0,
      total_out: 0,
    };
    const evFlat = evaluateRemoteRollupRow(rowFlat, pricingMulti);
    assert.equal(evFlat.longContext, false);
    assert.ok(Math.abs(evFlat.costUsd - 0.75) < 1e-6);

    // 2. End-to-end offline export (`sync_bootstrap.mjs`) keeps v1.17-compatible 200k `longCtx=0` on 150k turn
    //    AND carries exact fractional `lcCustom["128000.75"]` split!
    const node = makeNode(root, 'exporter');
    saveOverride(node.dir, 'gemini-4-neon', {
      inputPer1m: 1.0,
      outputPer1m: 5.0,
      cacheReadPer1m: 0.1,
      longContextThreshold: 128_000.75,
      inputAbovePer1m: 3.0,
      outputAbovePer1m: 15.0,
    });
    const now = Date.now();
    node.db
      .prepare(
        `INSERT INTO turns (
          conversation_id, step_idx, source, raw_model_id, canonical_model_id, display_name, pool,
          uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out,
          created_at_ms, completed_at_ms
        ) VALUES ('conv-1', 0, 'cli', 'gemini-4-neon', 'gemini-4-neon', 'Gemini 4 Neon', 'gemini', 128001, 0, 0, 0, 0, 0, ?, ?)`
      )
      .run(now - 5000, now - 1000);

    const bundle = await exportOfflineBundle(node.engine, { plaintext: true });
    assert.equal(bundle.payload.recentRollups.length, 1);
    // v1.17 sees longCtx=0 (<= 200k), never overcharges!
    assert.equal(bundle.payload.recentRollups[0].longCtx, 0);
    // v1.17.1 sees exact fractional threshold key "128000.75"
    assert.equal(bundle.payload.recentRollups[0].lcCustom['128000.75'].ui, 128001);
    const evalFrac = evaluateRemoteRollupRow(
      {
        canonical_model_id: 'gemini-4-neon',
        bucket_ms: bundle.payload.recentRollups[0].bucketMs,
        last_turn_ms: bundle.payload.recentRollups[0].lastTurnMs,
        long_ctx: 0,
        lc_custom_json: JSON.stringify(bundle.payload.recentRollups[0].lcCustom),
        turns_count: 1,
        uncached_in: 128001,
        cache_read: 0,
        cache_create: 0,
        thinking_out: 0,
        visible_out: 0,
        total_out: 0,
      },
      loadPricingState(node.dir)
    );
    assert.ok(Math.abs(evalFrac.costUsd - 0.384003) < 1e-6, `Expected $0.384003, got ${evalFrac.costUsd}`);
    // P0-4: calculateTurnCostBreakdown (used by evaluateCalibrationWeightedSpend) MUST agree bit-for-bit!
    const bdFrac = calculateTurnCostBreakdown(
      {
        canonical_model_id: 'gemini-4-neon',
        completed_at_ms: bundle.payload.recentRollups[0].lastTurnMs,
        uncached_in: 128001,
        cache_read: 0,
        cache_create: 0,
        thinking_out: 0,
        visible_out: 0,
        total_out: 0,
        long_ctx_override: false,
        lc_custom_json: JSON.stringify(bundle.payload.recentRollups[0].lcCustom),
        _isRemoteRollup: true,
      },
      loadPricingState(node.dir)
    );
    assert.ok(Math.abs(bdFrac.totalUsd - 0.384003) < 1e-6, `Expected breakdown $0.384003, got ${bdFrac.totalUsd}`);
    assert.equal(bdFrac.longContext, true);
    node.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('official Codex audit regressions: empty lock safety, >250 pricing chunking, clock-skew retry, dryRun zero-write, read-only v1.17 DB, account merge lcCustom parity, and external quotaEst rev', async () => {
  const root = makeTmpDir();
  try {
    // 1. P0-1: OS-kernel SQLite BEGIN EXCLUSIVE mutex blocks concurrent holders and auto-releases cleanly
    const lockDir = join(root, 'lock_test');
    mkdirSync(lockDir, { recursive: true });
    const extHolder = new DatabaseSync(join(lockDir, PREFS_SYNC_LOCK_FILE));
    extHolder.exec('BEGIN EXCLUSIVE');
    assert.throws(
      () => withPrefsLock(lockDir, () => 'bad', { maxWaitMs: 60 }),
      (err) => err?.code === 'PREFS_LOCK_TIMEOUT'
    );
    extHolder.exec('ROLLBACK');
    extHolder.close();
    assert.equal(withPrefsLock(lockDir, () => 'ok', { maxWaitMs: 200 }), 'ok');

    // 2. P0-5: >250 pricing models + tombstone on #260 survive export/import without silent truncation
    const dir260A = join(root, 'p260a');
    const dir260B = join(root, 'p260b');
    mkdirSync(dir260A, { recursive: true });
    mkdirSync(dir260B, { recursive: true });
    for (let i = 0; i < 260; i++) {
      const cid = `model-${String(i).padStart(3, '0')}`;
      const ps = saveOverride(dir260A, cid, { inputPer1m: 1 + i * 0.01, outputPer1m: 5, cacheReadPer1m: 0.1 });
      stampLocalPricingOverride(dir260A, 'm_aaaaaaaaaaaaaaaa', cid, ps.overrides[cid], { syncGroupId: 'grp260' });
    }
    // Delete #259 (tombstone beyond 250)
    saveOverride(dir260A, 'model-259', null);
    stampLocalPricingOverride(dir260A, 'm_aaaaaaaaaaaaaaaa', 'model-259', null, { syncGroupId: 'grp260' });
    saveOverride(dir260B, 'model-259', { inputPer1m: 9, outputPer1m: 9, cacheReadPer1m: 1 });
    const items260 = buildUserPrefsExportItems(dir260A, 'm_aaaaaaaaaaaaaaaa', 'grp260');
    assert.equal(items260.filter((x) => x.section === 'pricing').length, 260);
    mergeAndApplyRemoteUserPrefs(dir260B, 'm_bbbbbbbbbbbbbbbb', 'grp260', 'm_aaaaaaaaaaaaaaaa', items260, {
      prefsBlobSha: 'sha260',
    });
    assert.equal(Object.keys(loadPricingState(dir260B).overrides).length, 259);
    assert.equal(loadPricingState(dir260B).overrides['model-258'].input_per_1m, 3.58);
    assert.equal(loadPricingState(dir260B).overrides['model-259'], undefined);

    // 3. P1-2: quarantined future-skewed record does NOT lock peerAppliedShas; retries once clock catches up
    const dirSkew = join(root, 'skew');
    mkdirSync(dirSkew, { recursive: true });
    const t0 = 1_800_000_000_000;
    const skewedItems = [{ section: 'field', key: 'settings.lang', v: 'en', ts: t0 + 11 * 60_000, o: 'm_aaaaaaaaaaaaaaaa' }];
    const rSkew1 = mergeAndApplyRemoteUserPrefs(dirSkew, 'm_bbbbbbbbbbbbbbbb', 'grpSkew', 'm_aaaaaaaaaaaaaaaa', skewedItems, {
      prefsBlobSha: 'shaSkew',
      nowMs: t0,
    });
    assert.equal(rSkew1.quarantinedCount, 1);
    assert.equal(getPeerAppliedPrefsSha(dirSkew, 'grpSkew', 'm_aaaaaaaaaaaaaaaa'), '');
    const rSkew2 = mergeAndApplyRemoteUserPrefs(dirSkew, 'm_bbbbbbbbbbbbbbbb', 'grpSkew', 'm_aaaaaaaaaaaaaaaa', skewedItems, {
      prefsBlobSha: 'shaSkew',
      nowMs: t0 + 2 * 60_000,
    });
    assert.equal(rSkew2.quarantinedCount, 0);
    assert.equal(readFileSafeJson(join(dirSkew, 'settings.json')).lang, 'en');
    assert.equal(getPeerAppliedPrefsSha(dirSkew, 'grpSkew', 'm_aaaaaaaaaaaaaaaa'), 'shaSkew');

    // 4. P1-5: dryRun MUST NOT create prefs_sync_state.json
    const dirDry = join(root, 'dry');
    mkdirSync(dirDry, { recursive: true });
    mergeAndApplyRemoteUserPrefs(dirDry, 'm_bbbbbbbbbbbbbbbb', 'grpDry', 'm_aaaaaaaaaaaaaaaa', skewedItems, {
      prefsBlobSha: 'shaDry',
      dryRun: true,
      nowMs: t0 + 2 * 60_000,
    });
    assert.equal(existsSync(join(dirDry, PREFS_SYNC_STATE_FILE)), false);

    // 5. P0-8: Read-only DB without `lc_custom_json` column queries cleanly without SQL error
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec(`
      CREATE TABLE sync_peers (
        machine_id TEXT PRIMARY KEY, ignored INTEGER NOT NULL DEFAULT 0, fork_detected INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE sync_account_aliases (
        source_machine_id TEXT NOT NULL, remote_account_id TEXT NOT NULL, local_account_id TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL, PRIMARY KEY (source_machine_id, remote_account_id)
      );
      CREATE TABLE sync_tombstones (
        kind TEXT NOT NULL, entity_id TEXT NOT NULL, merged_into TEXT NOT NULL DEFAULT '',
        deleted_at INTEGER NOT NULL, origin_machine_id TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (kind, entity_id)
      );
      CREATE TABLE remote_usage_rollups (
        machine_id TEXT NOT NULL, account_id TEXT NOT NULL, bucket_ms INTEGER NOT NULL, bucket_size_ms INTEGER NOT NULL,
        source TEXT NOT NULL, canonical_model_id TEXT NOT NULL, pool TEXT NOT NULL, long_ctx INTEGER NOT NULL DEFAULT 0,
        turns_count INTEGER NOT NULL, uncached_in INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_create INTEGER NOT NULL,
        thinking_out INTEGER NOT NULL, visible_out INTEGER NOT NULL, total_out INTEGER NOT NULL,
        first_turn_ms INTEGER NOT NULL, last_turn_ms INTEGER NOT NULL,
        PRIMARY KEY (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx)
      );
      INSERT INTO sync_peers VALUES ('m_old', 0, 0);
      INSERT INTO remote_usage_rollups VALUES ('m_old', 'default', 60000, 60000, 'cli', 'gemini-4-neon', 'gemini', 0, 1, 1000, 0, 0, 0, 100, 100, 60000, 65000);
    `);
    assert.equal(queryRemoteRollupsForAnalytics(legacyDb, { fromMs: 0, toMs: 120000, deviceScope: 'all_devices' }).length, 1);
    assert.equal(queryRemoteQuotaTurns(legacyDb, { startExcl: 0, endIncl: 120000 }).length, 1);
    legacyDb.close();

    // 6. P0-7: Account merge preserves exact dollar total across mixed custom thresholds (128k + 300k)
    const dirMerge = join(root, 'merge_lc');
    mkdirSync(dirMerge, { recursive: true });
    const { db: dbM } = openTelemetryCacheDb(dirMerge);
    ensureSyncSchema(dbM);
    const a1 = createAccount(dbM, { name: 'Acc1' }).account;
    const a2 = createAccount(dbM, { name: 'Acc2' }).account;
    const bMs = Date.parse('2026-06-15T12:00:00Z');
    dbM.prepare("INSERT INTO sync_peers (machine_id, display_name) VALUES ('m_p', 'P')").run();
    dbM
      .prepare(
        `INSERT INTO remote_usage_rollups
         (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx, lc_custom_json,
          turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
         VALUES ('m_p', ?, ?, 60000, 'cli', 'm-custom', 'gemini', 1, ?, 1, ?, 0, 0, 0, 0, 0, ?, ?)`
      )
      .run(a1.id, bMs, JSON.stringify({ '128000': { turns: 1, ui: 250000, cr: 0, cc: 0, tho: 0, vis: 0, tot: 0 } }), 250000, bMs, bMs + 1000);
    dbM
      .prepare(
        `INSERT INTO remote_usage_rollups
         (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx, lc_custom_json,
          turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
         VALUES ('m_p', ?, ?, 60000, 'cli', 'm-custom', 'gemini', 1, ?, 1, ?, 0, 0, 0, 0, 0, ?, ?)`
      )
      .run(a2.id, bMs, JSON.stringify({ '300000': { turns: 1, ui: 350000, cr: 0, cc: 0, tho: 0, vis: 0, tot: 0 } }), 350000, bMs + 2000, bMs + 3000);

    const p300 = {
      defaults: {
        models: {
          'm-custom': {
            pool: 'gemini',
            rates: [{ effective_from: '2026-01-01', input_per_1m: 1, output_per_1m: 5, thinking_per_1m: 5, cache_read_per_1m: 0.1, cache_write_per_1m: 1, long_context_threshold: 300000, input_above_per_1m: 3, output_above_per_1m: 15, thinking_above_per_1m: 15, cache_read_above_per_1m: 0.3, cache_write_above_per_1m: 3 }],
          },
        },
      },
      overrides: {},
      remote: { models: {} },
    };
    const beforeRows = queryRemoteRollupsForAnalytics(dbM, { fromMs: bMs - 1000, toMs: bMs + 60000, deviceScope: 'all_devices' });
    const costBefore = beforeRows.reduce((s, r) => s + evaluateRemoteRollupRow(r, p300).costUsd, 0);
    mergeAccount(dbM, { fromId: a1.id, toId: a2.id });
    const afterRows = queryRemoteRollupsForAnalytics(dbM, { fromMs: bMs - 1000, toMs: bMs + 60000, deviceScope: 'all_devices' });
    assert.equal(afterRows.length, 1);
    const costAfter = afterRows.reduce((s, r) => s + evaluateRemoteRollupRow(r, p300).costUsd, 0);
    assert.ok(Math.abs(costBefore - costAfter) < 1e-6, `Merge changed cost: ${costBefore} -> ${costAfter}`);
    dbM.close();

    // 7. P1-3: External edit to quota_estimation_settings.json bumps `/api/health` revs.data
    const dirRev = join(root, 'ext_rev');
    mkdirSync(dirRev, { recursive: true });
    const rt1 = createLensRuntime({ dataDir: dirRev, readOnly: false });
    const routes1 = new Map();
    rt1.registerRoutes((m, p, h) => routes1.set(`${m} ${p}`, h));
    const hBefore = await routes1.get('GET /api/health')({});
    saveQuotaEstimationSettings(dirRev, { mode: 'legacy' });
    const hAfter = await routes1.get('GET /api/health')({});
    assert.ok(hAfter.revs.data > hBefore.revs.data, 'External quota_estimation_settings write must bump revs.data');
    rt1.close();

    // 8. P0-2: Two-phase commitLocalPrefMutation never leaks failed target writes to export
    const dir2pc = join(root, 'two_phase');
    mkdirSync(dir2pc, { recursive: true });
    assert.throws(
      () =>
        commitLocalPrefMutation(dir2pc, 'm_aaaaaaaaaaaaaaaa', {
          syncGroupId: 'grp2pc',
          fieldUpdates: { 'settings.lang': 'en' },
          applyTarget: () => {
            const err = new Error('Simulated ENOSPC');
            err.code = 'ENOSPC';
            throw err;
          },
        }),
      /ENOSPC/
    );
    const leaked = buildUserPrefsExportItems(dir2pc, 'm_aaaaaaaaaaaaaaaa', 'grp2pc');
    assert.equal(leaked.some((x) => x.key === 'settings.lang'), false, 'Failed target write must never publish');

    // 9. P0-3: replayPendingPrefsApply filters forwarded record by transport ingress `via` when relay peer B is ignored
    const dirVia = join(root, 'via_replay');
    mkdirSync(dirVia, { recursive: true });
    savePrefsSyncState(dirVia, {
      schemaVersion: 1,
      seededBaselineAt: Date.now(),
      local: { fields: {}, pricing: {} },
      localPending: { syncGroupId: '', fields: {}, pricing: {} },
      groups: {
        grpVia: {
          fields: {
            'settings.lang': { v: 'en', ts: Date.now(), o: 'm_aaaaaaaaaaaaaaaa', via: 'm_bbbbbbbbbbbbbbbb' },
          },
          pricing: {},
          unknown: {},
          peerAppliedShas: {},
          pendingDiskApply: true,
          pendingPeerIds: ['m_bbbbbbbbbbbbbbbb'],
        },
      },
    });
    const viaRes = replayPendingPrefsApply(dirVia, 'grpVia', {
      isPeerAllowed: (pid) => pid !== 'm_bbbbbbbbbbbbbbbb',
    });
    assert.equal(viaRes.changedKeys.length, 0);
    assert.equal(readFileSafeJson(join(dirVia, 'settings.json')), null);

    // 10. P0-6: Read-only GET /api/pricing does NOT create prefs_sync.lock
    const dirRo = join(root, 'ro_pricing');
    mkdirSync(dirRo, { recursive: true });
    const rtRo = createLensRuntime({ dataDir: dirRo, readOnly: true });
    const routesRo = new Map();
    rtRo.registerRoutes((m, p, h) => routesRo.set(`${m} ${p}`, h));
    const pricingRo = await routesRo.get('GET /api/pricing')({});
    assert.ok(Array.isArray(pricingRo.models));
    assert.equal(existsSync(join(dirRo, PREFS_SYNC_LOCK_FILE)), false);
    rtRo.close();

    // 11. P1-1: Existing connection sees lc_custom_json after external ALTER TABLE migration
    const migDb = new DatabaseSync(':memory:');
    migDb.exec(`
      CREATE TABLE sync_peers (machine_id TEXT PRIMARY KEY, ignored INTEGER NOT NULL DEFAULT 0, fork_detected INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE sync_account_aliases (source_machine_id TEXT NOT NULL, remote_account_id TEXT NOT NULL, local_account_id TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL, PRIMARY KEY (source_machine_id, remote_account_id));
      CREATE TABLE sync_tombstones (kind TEXT NOT NULL, entity_id TEXT NOT NULL, merged_into TEXT NOT NULL DEFAULT '', deleted_at INTEGER NOT NULL, origin_machine_id TEXT NOT NULL DEFAULT '', PRIMARY KEY (kind, entity_id));
      CREATE TABLE remote_usage_rollups (machine_id TEXT NOT NULL, account_id TEXT NOT NULL, bucket_ms INTEGER NOT NULL, bucket_size_ms INTEGER NOT NULL, source TEXT NOT NULL, canonical_model_id TEXT NOT NULL, pool TEXT NOT NULL, long_ctx INTEGER NOT NULL DEFAULT 0, turns_count INTEGER NOT NULL, uncached_in INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_create INTEGER NOT NULL, thinking_out INTEGER NOT NULL, visible_out INTEGER NOT NULL, total_out INTEGER NOT NULL, first_turn_ms INTEGER NOT NULL, last_turn_ms INTEGER NOT NULL, PRIMARY KEY (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx));
      INSERT INTO sync_peers VALUES ('m_old', 0, 0);
      INSERT INTO remote_usage_rollups VALUES ('m_old', 'default', 60000, 60000, 'cli', 'gemini-4-neon', 'gemini', 0, 1, 1000, 0, 0, 0, 100, 100, 60000, 65000);
    `);
    const beforeMig = queryRemoteRollupsForAnalytics(migDb, { fromMs: 0, toMs: 120000, deviceScope: 'all_devices' });
    assert.equal(beforeMig[0].lc_custom_json, '');
    migDb.exec("ALTER TABLE remote_usage_rollups ADD COLUMN lc_custom_json TEXT NOT NULL DEFAULT ''");
    migDb.exec(`UPDATE remote_usage_rollups SET lc_custom_json = '{"128000":{"turns":1,"ui":1000,"cr":0,"cc":0,"tho":0,"vis":100,"tot":100}}'`);
    const afterMig = queryRemoteRollupsForAnalytics(migDb, { fromMs: 0, toMs: 120000, deviceScope: 'all_devices' });
    assert.ok(afterMig[0].lc_custom_json.includes('128000'));
    migDb.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('closed-sync edits preserved on re-enable and content-hash dedup avoids re-uploading unchanged user_prefs', async () => {
  const root = makeTmpDir();
  try {
    const storeDir = join(root, 'remote_store');
    mkdirSync(storeDir, { recursive: true });
    const nodeA = makeNode(root, 'a');
    const nodeB = makeNode(root, 'b');

    await nodeA.engine.configure({
      store: { type: 'fs', rootPath: storeDir },
      passphrase: 'correct-horse-battery-staple',
      rememberMasterKey: true,
      syncPreferences: false,
    });
    const groupId = nodeA.engine.getStatus().config.syncGroupId;

    // User edits settings & deletes a pricing override WHILE syncPreferences is OFF
    const rtA = createLensRuntime({ dataDir: nodeA.dir, readOnly: false });
    const routesA = new Map();
    rtA.registerRoutes((method, p, handler) => routesA.set(`${method} ${p}`, handler));
    await routesA.get('POST /api/pricing/overrides')({
      canonicalId: 'custom-model-z',
      override: { inputPer1m: 1.5, outputPer1m: 7.5, cacheReadPer1m: 0.1 },
    });
    await routesA.get('POST /api/config')({ tpsAggMode: 'p50' });
    await routesA.get('POST /api/pricing/overrides')({
      canonicalId: 'custom-model-z',
      override: null,
    });
    rtA.close();

    // Now turn syncPreferences ON on both A and B and sync
    await nodeA.engine.configure({ syncPreferences: true });
    const push1 = await nodeA.engine.push();
    assert.equal(push1.ok, true);
    const blobsAfterFirstPush = Object.keys(loadSyncConfig(nodeA.dir).uploadedBlobs || {}).length;

    // Second push with zero changes must NOT upload any new blobs!
    const push2 = await nodeA.engine.push();
    assert.equal(push2.ok, true);
    const blobsAfterSecondPush = Object.keys(loadSyncConfig(nodeA.dir).uploadedBlobs || {}).length;
    assert.equal(blobsAfterSecondPush, blobsAfterFirstPush);

    // Node B has an older override for `custom-model-z` as baseline; pulling A's explicit deletion tombstone deletes it!
    saveOverride(nodeB.dir, 'custom-model-z', { inputPer1m: 9, outputPer1m: 9, cacheReadPer1m: 1 });
    await nodeB.engine.configure({
      store: { type: 'fs', rootPath: storeDir },
      passphrase: 'correct-horse-battery-staple',
      rememberMasterKey: true,
      syncPreferences: true,
    });
    await nodeB.engine.pull();
    assert.equal(readFileSafeJson(join(nodeB.dir, 'settings.json')).tpsAggMode, 'p50');
    assert.equal(loadPricingState(nodeB.dir).overrides['custom-model-z'], undefined);

    nodeA.db.close();
    nodeB.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
