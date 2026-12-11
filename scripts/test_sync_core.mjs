#!/usr/bin/env node
/**
 * Comprehensive unit + conformance test suite for AGY Lens Multi-Device Sync Core.
 * Exercises all Codex P0/P1/P2 invariants and two-machine semantics.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTelemetryCacheDb, getAnalytics } from '../sidecars/lens_panel/lib/indexer.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import {
  createAccount,
  addAccountSwitch,
  listAccountsState,
  mergeAccount,
  updateAccount,
} from '../sidecars/lens_panel/lib/accounts.mjs';
import { addQuotaAnchor, deleteQuotaAnchor, getQuotaStatus } from '../sidecars/lens_panel/lib/quota.mjs';
import {
  DEFAULT_KDF_PARAMS,
  computeMetaHeaderMac,
  decryptBlob,
  deriveMasterKey,
  encodeRecoveryKey,
  encryptBlob,
  generatePairingCode,
  generateSaltB64,
  isRecoveryKeyString,
  openPairingProfile,
  parseRecoveryKey,
  redactSecrets,
  sealPairingProfile,
  validateKdfParams,
  verifyMetaHeaderMac,
} from '../sidecars/lens_panel/lib/sync_crypto.mjs';
import { createSyncEngine, buildLocalGeneration, applyPeerGeneration } from '../sidecars/lens_panel/lib/sync_engine.mjs';
import { queryRemoteRollupsForAnalytics } from '../sidecars/lens_panel/lib/sync_schema.mjs';
import {
  exportOfflineBundle,
  exportPairingProfile,
  importOfflineBundle,
  joinWithPairingProfile,
  previewPairingProfile,
} from '../sidecars/lens_panel/lib/sync_bootstrap.mjs';
import {
  ensureSyncSchema,
  queryRemoteQuotaSpend,
  FINE_BUCKET_MS,
  COARSE_BUCKET_MS,
} from '../sidecars/lens_panel/lib/sync_schema.mjs';
import {
  SyncReadOnlyError,
  computeDestinationBinding,
  isPrivateOrMetadataHostname,
  validateImportedRemoteStore,
} from '../sidecars/lens_panel/lib/sync_store.mjs';

let passed = 0;
let failed = 0;
const tempDirs = [];

function mkTmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), `agy-sync-${prefix}-`));
  tempDirs.push(d);
  return d;
}

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err?.stack || err}`);
  }
}

function insertTurn(db, { convId, stepIdx, source = 'cli', ts, model = 'claude-sonnet-5-5', pool = '3p', uncachedIn = 1000, cacheRead = 500, totalOut = 400 }) {
  db.prepare(
    `INSERT INTO turns
     (conversation_id, step_idx, source, created_at_ms, completed_at_ms, canonical_model_id, raw_model_id, display_name, pool, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 100, ?, ?)`
  ).run(convId, stepIdx, source, ts - 500, ts, model, model, model, pool, uncachedIn, cacheRead, totalOut - 100, totalOut);
}

console.log('\n=== AGY Lens Multi-Device Sync Core & Conformance Tests ===');

await test('1. Crypto KDF envelope bounds, per-blob AEAD/AAD tamper rejection & secret redaction', async () => {
  assert.throws(() => validateKdfParams({ N: 1048576, r: 8, p: 1, dkLen: 32 }), /Invalid scrypt N/);
  assert.throws(() => validateKdfParams({ N: 16384, r: 8, p: 1, dkLen: 32 }), /Invalid scrypt N/);
  assert.deepEqual(validateKdfParams({ N: 65536, r: 8, p: 1, dkLen: 32 }), { N: 65536, r: 8, p: 1, dkLen: 32 });

  const salt = generateSaltB64();
  const mk = await deriveMasterKey('correct-horse-battery', salt, DEFAULT_KDF_PARAMS);
  assert.equal(mk.length, 32);

  const meta = {
    v: 2,
    syncGroupId: 'grp_test1',
    keyEpoch: 1,
    kdf: 'scrypt',
    kdfParams: DEFAULT_KDF_PARAMS,
    saltB64: salt,
    createdAt: Date.now(),
  };
  meta.headerMacB64 = computeMetaHeaderMac(mk, meta);
  assert.equal(verifyMetaHeaderMac(mk, meta), true);
  assert.equal(verifyMetaHeaderMac(mk, { ...meta, keyEpoch: 2 }), false);

  const aad = { syncGroupId: 'grp_test1', keyEpoch: 1, machineId: 'm_1111', kind: 'catalog', objectKey: 'machines/m_1111/blobs/x.enc' };
  const enc = encryptBlob({ hello: 'world' }, mk, salt, aad);
  const dec = decryptBlob(enc.wire, mk, salt, aad);
  assert.deepEqual(dec, { hello: 'world' });
  // Wrong AAD objectKey must fail
  assert.throws(() => decryptBlob(enc.wire, mk, salt, { ...aad, objectKey: 'machines/m_1111/blobs/y.enc' }), /authentication failed/i);

  // Pairing profile expiry & fresh salt
  const code = generatePairingCode();
  assert.equal(code.split('-').length, 6);
  const sealed = await sealPairingProfile({ store: { type: 'fs' } }, code, { ttlMinutes: 10, nowMs: 1_000_000 });
  const opened = await openPairingProfile(sealed, code, { nowMs: 1_000_000 + 60_000 });
  assert.equal(opened.store.type, 'fs');
  await assert.rejects(() => openPairingProfile(sealed, code, { nowMs: 1_000_000 + 11 * 60_000 }), /expired/i);

  // Redact secrets
  const redacted = redactSecrets('err https://user:secretpass@dav.example.com Authorization: Bearer tok123456 ghp_1234567890abcdef1234567890', ['mySuperSecret']);
  assert.ok(!redacted.includes('secretpass'));
  assert.ok(!redacted.includes('tok123456'));
  assert.ok(!redacted.includes('ghp_123456'));
});

await test('2. Two-machine sync over fs: independent active accounts, global quota inheritance, deviceScope & privacy', async () => {
  const dirA = mkTmp('mA');
  const dirB = mkTmp('mB');
  const sharedDir = mkTmp('shared-fs');
  const now = Date.now();

  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  const pricingA = loadPricingState(dirA);

  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA, appVersion: '1.16.0' });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB, appVersion: '1.16.0' });
    engA.renameMachine('Win-Desktop');
    engB.renameMachine('k8s-gpu');

    // Machine A creates Work & Personal accounts and switches locally to Personal
    const workA = createAccount(dbA, { name: 'Work', externalEmail: 'work@example.com', tier: 'ultra_5x' }, now - 3600_000).account;
    const persA = createAccount(dbA, { name: 'Personal', externalEmail: 'pers@example.com', tier: 'pro' }, now - 3500_000).account;
    addAccountSwitch(dbA, { accountId: persA.id, source: 'all', effectiveFromMs: now - 3000_000 }, now - 3000_000);
    // Machine A has turns on Personal
    insertTurn(dbA, { convId: '11111111-1111-1111-1111-111111111111', stepIdx: 1, ts: now - 600_000, pool: '3p', uncachedIn: 50000, totalOut: 10000 });

    // Configure & push from Machine A
    await engA.configure({
      enabled: true,
      store: { type: 'fs', rootPath: sharedDir, prefix: 'agy-lens' },
      passphrase: 'strong-sync-passphrase',
      rememberMasterKey: true,
    });
    const pushA = await engA.push();
    assert.equal(pushA.seq, 1);

    // Machine B joins same folder & pulls
    await engB.configure({
      enabled: true,
      store: { type: 'fs', rootPath: sharedDir, prefix: 'agy-lens' },
      passphrase: 'strong-sync-passphrase',
      rememberMasterKey: true,
    });
    const pullB = await engB.pull();
    assert.equal(pullB.peersProcessed, 1);

    // Verify B received Work & Personal accounts, while B's own local switch timeline is untouched
    const accsB = listAccountsState(dbB, now);
    assert.ok(accsB.accounts.some((a) => a.externalEmail === 'work@example.com'));
    assert.ok(accsB.accounts.some((a) => a.externalEmail === 'pers@example.com'));
    assert.equal(accsB.switches.length, 0); // local switches NEVER overwritten!

    // Machine B switches locally to Work (different active account than A!) and captures a quota anchor + turn on Work
    const workOnB = accsB.accounts.find((a) => a.externalEmail === 'work@example.com');
    addAccountSwitch(dbB, { accountId: workOnB.id, source: 'cli', effectiveFromMs: now - 1800_000 }, now - 1800_000);
    addQuotaAnchor(
      dbB,
      {
        accountId: workOnB.id,
        pool: '3p',
        windowType: '7d',
        remainingPct: 72,
        precisionStep: 1,
        capturedAt: now - 500_000,
        resetAt: now + 5 * 86_400_000,
        originMachineId: engB.identity.machineId,
      },
      now - 500_000
    );
    insertTurn(dbB, { convId: '22222222-2222-2222-2222-222222222222', stepIdx: 1, ts: now - 180_000, pool: '3p', uncachedIn: 80000, totalOut: 20000 });
    await engB.push();

    // Machine A pulls B: A is still active on Personal locally, yet seamlessly inherits Work's 72% anchor from k8s-gpu!
    const pullA = await engA.pull();
    assert.equal(pullA.peersProcessed, 1);
    assert.equal(listAccountsState(dbA, now).activeBySource.cli, persA.id); // A's active account unchanged!

    const quotaWorkOnA = getQuotaStatus(dbA, pricingA, {
      accountId: workA.id,
      dataDir: dirA,
      localMachineId: engA.identity.machineId,
    }, now);
    const sum3p = quotaWorkOnA.summaries.find((s) => s.pool === '3p' && s.windowType === '7d');
    assert.ok(sum3p?.latestAnchor, 'Machine A must inherit Work anchor from k8s-gpu');
    assert.equal(sum3p.latestAnchor.remainingPct, 72);
    assert.equal(sum3p.latestAnchor.isRemoteOrigin, true);
    assert.equal(sum3p.latestAnchor.originDisplayName, 'k8s-gpu');
    assert.ok(sum3p.syncSpendSplit.remoteCycleSpendUsd > 0, 'Remote cycle spend from k8s-gpu must be included');

    // Verify analytics deviceScope: local_only vs all_devices vs peer:<B>
    const anaLocal = getAnalytics(dbA, pricingA, { range: '7d', deviceScope: 'local_only', localMachineId: engA.identity.machineId });
    const anaAll = getAnalytics(dbA, pricingA, { range: '7d', deviceScope: 'all_devices', localMachineId: engA.identity.machineId });
    const anaPeerB = getAnalytics(dbA, pricingA, { range: '7d', deviceScope: `peer:${engB.identity.machineId}`, localMachineId: engA.identity.machineId });
    assert.ok(anaLocal.ioFlow.turns >= 1);
    assert.equal(anaAll.ioFlow.turns, anaLocal.ioFlow.turns + 1, 'all_devices must equal local + peer B turn');
    assert.equal(anaPeerB.ioFlow.turns, 1, 'peer:<B> must contain only peer B rollups');
    assert.equal(anaPeerB.modelCost.topSessions.length, 0); // raw sessions NEVER synced!

    // Verify VACUUM INTO backup exists and NEVER contains sync_credentials.json
    const backupDirs = readdirSync(join(dirA, 'sync_backups'));
    assert.ok(backupDirs.length >= 1);
    assert.equal(existsSync(join(dirA, 'sync_backups', backupDirs[0], 'sync_credentials.json')), false);
  } finally {
    dbA.close();
    dbB.close();
  }
});

await test('3. Codex P0-3: Exact contained vs boundary-straddling quota math excludes pre-anchor spend', async () => {
  const dir = mkTmp('p03');
  const { db } = openTelemetryCacheDb(dir);
  const pricing = loadPricingState(dir);
  try {
    const baseMin = Math.floor((Date.now() - 600_000) / FINE_BUCKET_MS) * FINE_BUCKET_MS;
    const anchorAt = baseMin + 30_000; // mid-minute!

    db.prepare(`INSERT INTO sync_peers (machine_id, display_name, last_contact_at) VALUES ('m_peer1', 'Peer1', ?)`).run(Date.now());
    // Bucket 1: straddles anchorAt (first_turn_ms at +10s BEFORE anchor, last_turn_ms at +45s AFTER anchor)
    db.prepare(
      `INSERT INTO remote_usage_rollups
       (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx,
        turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
       VALUES ('m_peer1', 'acc_x', ?, ?, 'cli', 'claude-sonnet-5-5', '3p', 0, 2, 100000, 0, 0, 0, 10000, 10000, ?, ?)`
    ).run(baseMin, FINE_BUCKET_MS, baseMin + 10_000, baseMin + 45_000);
    // Bucket 2: strictly contained AFTER anchorAt
    db.prepare(
      `INSERT INTO remote_usage_rollups
       (machine_id, account_id, bucket_ms, bucket_size_ms, source, canonical_model_id, pool, long_ctx,
        turns_count, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out, first_turn_ms, last_turn_ms)
       VALUES ('m_peer1', 'acc_x', ?, ?, 'cli', 'claude-sonnet-5-5', '3p', 0, 1, 20000, 0, 0, 0, 2000, 2000, ?, ?)`
    ).run(baseMin + FINE_BUCKET_MS, FINE_BUCKET_MS, baseMin + FINE_BUCKET_MS + 5_000, baseMin + FINE_BUCKET_MS + 10_000);

    const res = queryRemoteQuotaSpend(db, pricing, {
      pool: '3p',
      accountId: 'acc_x',
      startExcl: anchorAt,
      endIncl: baseMin + 2 * FINE_BUCKET_MS,
    });
    assert.equal(res.ambiguousRowCount, 1, 'Straddling bucket must be classified as ambiguous');
    assert.ok(res.ambiguousSpendUsd > res.exactSpendUsd, 'Straddling bucket cost must NOT contaminate exactSpendUsd');
    assert.equal(res.turns, 1, 'Only strictly contained bucket counts toward exact turns');
  } finally {
    db.close();
  }
});

await test('4. Codex Conformance: crash between blob & manifest, equal-seq fork & recovery, rollover, old bundle anti-rollback', async () => {
  const dirA = mkTmp('confA');
  const dirB = mkTmp('confB');
  const sharedDir = mkTmp('conf-store');
  const now = Date.now();
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);

  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });

    const acc = createAccount(dbA, { name: 'Team', externalEmail: 'team@example.com' }, now - 5000_000).account;
    addAccountSwitch(dbA, { accountId: acc.id, source: 'all', effectiveFromMs: now - 4000_000 }, now - 4000_000);
    insertTurn(dbA, { convId: '33333333-3333-3333-3333-333333333333', stepIdx: 1, ts: now - 1000_000 });

    await engA.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'pw-conformance', rememberMasterKey: true });
    await engB.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'pw-conformance', rememberMasterKey: true });

    // Push seq=1 and pull on B
    await engA.push();
    const p1 = await engB.pull();
    assert.equal(p1.results[0].seq, 1);

    // Export offline bundle at seq=1 for anti-rollback test later
    const oldBundle = await exportOfflineBundle(engA, { plaintext: true });
    oldBundle.payload.machine.seq = 1;

    // Push seq=2 on A
    insertTurn(dbA, { convId: '33333333-3333-3333-3333-333333333333', stepIdx: 2, ts: now - 500_000 });
    await engA.push();
    const p2 = await engB.pull();
    assert.equal(p2.results[0].seq, 2);

    // Conformance Case 5: Replaying old offline bundle (seq=1 < last_seq=2) MUST be rejected!
    const replayRes = await importOfflineBundle(engB, oldBundle);
    assert.equal(replayRes.rollbackRejected, true);

    // Conformance Case 1: Crash between uploading a corrupt/missing blob and manifest -> B preserves seq=2!
    const gensDir = join(sharedDir, 'machines', engA.identity.machineId, 'gens');
    const blobsDir = join(sharedDir, 'machines', engA.identity.machineId, 'blobs');
    const blobsBeforeSeq3 = new Set(readdirSync(blobsDir));
    insertTurn(dbA, { convId: '33333333-3333-3333-3333-333333333333', stepIdx: 3, ts: now - 200_000 });
    await engA.push(); // seq=3
    // Delete a newly uploaded blob referenced by seq=3 to simulate incomplete/crashed upload
    const newBlobsSeq3 = readdirSync(blobsDir).filter((f) => !blobsBeforeSeq3.has(f));
    assert.ok(newBlobsSeq3.length >= 1, 'seq=3 should upload at least one new blob');
    rmSync(join(blobsDir, newBlobsSeq3[0]));
    const p3Fail = await engB.pull();
    assert.ok(p3Fail.results[0].error, 'Pull with missing referenced blob must fail atomically');
    const peerAfterFail = dbB.prepare('SELECT last_seq FROM sync_peers WHERE machine_id = ?').get(engA.identity.machineId);
    assert.equal(peerAfterFail.last_seq, 2, 'Previous valid generation seq=2 must remain intact');

    // Conformance Case 2: Equal-seq fork on immutable gens/ -> quarantined, then recovered via reset_from_remote
    // Create a second conflicting gen file at seq=3
    const genFiles = readdirSync(gensDir).filter((f) => f.startsWith('gen-0000000003-'));
    assert.equal(genFiles.length, 1);
    writeFileSync(join(gensDir, 'gen-0000000003-deadbeef.enc'), Buffer.from('conflicting-fork'));
    const forkPull = await engB.pull();
    assert.equal(forkPull.results[0].forkDetected, true);
    const peerForked = dbB.prepare('SELECT fork_detected FROM sync_peers WHERE machine_id = ?').get(engA.identity.machineId);
    assert.equal(peerForked.fork_detected, 1);

    // Clean up fake fork, add a 4th turn so seq=4 uploads a fresh rollup blob, then recover peer via reset_from_remote!
    rmSync(join(gensDir, 'gen-0000000003-deadbeef.enc'));
    insertTurn(dbA, { convId: '33333333-3333-3333-3333-333333333333', stepIdx: 4, ts: now - 100_000 });
    await engA.push();
    const rec = await engB.managePeer(engA.identity.machineId, 'reset_from_remote');
    assert.equal(rec.ok, true);
    const peerRecovered = dbB.prepare('SELECT last_seq, fork_detected FROM sync_peers WHERE machine_id = ?').get(engA.identity.machineId);
    assert.equal(peerRecovered.fork_detected, 0);
    assert.equal(peerRecovered.last_seq, 4);
  } finally {
    dbA.close();
    dbB.close();
  }
});

await test('5. Codex P0-5/P0-7/P0-8: CRDT tombstones, pairing 2-step approval, key rotation & service-layer readOnly', async () => {
  const dirA = mkTmp('secA');
  const dirB = mkTmp('secB');
  const sharedDir = mkTmp('sec-store');
  const now = Date.now();
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);

  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });

    const acc = createAccount(dbA, { name: 'Alpha', externalEmail: 'alpha@example.com' }, now - 3000_000).account;
    const ancId = addQuotaAnchor(dbA, {
      accountId: acc.id,
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 80,
      capturedAt: now - 1000_000,
      originMachineId: engA.identity.machineId,
    }, now - 1000_000);

    await engA.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'init-pass-123', rememberMasterKey: true });
    await engA.push();

    // Pairing 2-step preview & approve-and-join on Machine B
    const exported = await exportPairingProfile(engA, dirA, { ttlMinutes: 15 });
    const preview = await previewPairingProfile(exported.profile, exported.pairingCode);
    assert.equal(preview.storeType, 'fs');
    const joined = await joinWithPairingProfile(engB, dirB, exported.profile, exported.pairingCode, {
      rememberMasterKey: true,
      approvedDestination: preview.destination,
    });
    assert.equal(joined.ok, true);
    assert.equal(dbB.prepare('SELECT COUNT(*) AS c FROM quota_anchors').get().c, 1);

    // Tombstone deletion on A propagates to B
    deleteQuotaAnchor(dbA, ancId, { originMachineId: engA.identity.machineId });
    await engA.push();
    await engB.pull();
    assert.equal(dbB.prepare('SELECT COUNT(*) AS c FROM quota_anchors').get().c, 0, 'Deleted anchor must be tombstoned on peer');

    // Key rotation bumps keyEpoch and rejects stale epoch push/pull
    const rot = await engA.rotateKey('rotated-pass-456');
    assert.equal(rot.keyEpoch, 2);
    await assert.rejects(() => engB.pull(), /changed|mismatch/i);

    // Service-layer readOnly enforcement blocks ALL mutations
    const roEng = createSyncEngine({ dataDir: dirA, cacheDb: dbA, readOnly: true });
    assert.throws(() => roEng.renameMachine('Blocked'), SyncReadOnlyError);
    await assert.rejects(() => roEng.push(), SyncReadOnlyError);
    await assert.rejects(() => roEng.pull(), SyncReadOnlyError);

    // Destination binding changes when endpoint/bucket changes
    const b1 = computeDestinationBinding({ type: 's3', endpoint: 'https://a.r2.cloudflarestorage.com', bucket: 'b1' });
    const b2 = computeDestinationBinding({ type: 's3', endpoint: 'https://evil.example.com', bucket: 'b1' });
    assert.notEqual(b1, b2);
  } finally {
    dbA.close();
    dbB.close();
  }
});

await test('6. Portable exports (SSH/offline): idempotent repeat pulls, strict monotonic timestamp, cloud-vs-portable authority, and live fork protection', async () => {
  const dirA = mkTmp('portA');
  const dirB = mkTmp('portB');
  const sharedDir = mkTmp('port-store');
  const now = Date.now();
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });

    const acc = createAccount(dbA, { name: 'PortableWork', externalEmail: 'port@example.com' }, now - 3000_000).account;
    addAccountSwitch(dbA, { accountId: acc.id, source: 'all', effectiveFromMs: now - 2500_000 }, now - 2500_000);
    insertTurn(dbA, { convId: '44444444-4444-4444-4444-444444444444', stepIdx: 1, ts: now - 1000_000 });

    // 1st portable export (localSeq=0 -> seq=1, portable=true)
    const exp1 = await exportOfflineBundle(engA, { plaintext: true });
    assert.equal(exp1.payload.machine.portable, true);
    exp1.payload.machine.generatedAt = now - 30_000;
    const apply1 = await importOfflineBundle(engB, exp1);
    assert.equal(apply1.applied, true);

    // 2nd portable export with identical DB state at a later generatedAt -> MUST be upToDate AND advance high-water mark!
    const exp2 = await exportOfflineBundle(engA, { plaintext: true });
    exp2.payload.machine.generatedAt = now - 20_000;
    const apply2 = await importOfflineBundle(engB, exp2);
    assert.equal(apply2.upToDate, true, 'Identical portable re-export must be upToDate, not fork');
    assert.ok(!apply2.forkDetected);
    const peerAfterIdem = dbB.prepare('SELECT last_generated_at FROM sync_peers WHERE machine_id = ?').get(engA.identity.machineId);
    assert.equal(peerAfterIdem.last_generated_at, now - 20_000, 'Identical portable refresh must advance last_generated_at');

    // Changed portable export with EQUAL or MISSING/ZERO timestamp MUST be rejected as rollback!
    insertTurn(dbA, { convId: '44444444-4444-4444-4444-444444444444', stepIdx: 2, ts: now - 500_000 });
    const exp3BadEq = await exportOfflineBundle(engA, { plaintext: true });
    exp3BadEq.payload.machine.generatedAt = now - 20_000; // equal -> rejected!
    assert.equal((await importOfflineBundle(engB, exp3BadEq)).rollbackRejected, true);
    const exp3BadZero = structuredClone(exp3BadEq);
    exp3BadZero.payload.machine.generatedAt = 0; // zero -> rejected!
    assert.equal((await importOfflineBundle(engB, exp3BadZero)).rollbackRejected, true);

    // Changed portable export with STRICTLY newer timestamp -> cleanly updates!
    const exp3Ok = structuredClone(exp3BadEq);
    exp3Ok.payload.machine.generatedAt = now - 10_000;
    assert.equal((await importOfflineBundle(engB, exp3Ok)).applied, true);

    // Replaying older exp1 -> rejected as rollback!
    assert.equal((await importOfflineBundle(engB, exp1)).rollbackRejected, true);

    // Live cloud push at seq=1 supersedes portable seq=1 cleanly, and subsequent portable at seq=1 CANNOT overwrite cloud!
    await engA.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'pw-port-cloud', rememberMasterKey: true });
    await engB.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'pw-port-cloud', rememberMasterKey: true });
    await engA.push(); // cloud seq=1
    const cloudPull = await engB.pull();
    assert.equal(cloudPull.results[0].applied, true);

    // Now a portable import claiming seq=1 cannot clobber the authoritative cloud manifest at seq=1!
    const expCloudConflict = structuredClone(exp3Ok);
    expCloudConflict.payload.machine.generatedAt = now - 1_000;
    assert.equal((await importOfflineBundle(engB, expCloudConflict)).rollbackRejected, true);

    // And a forged live (non-portable entry point) payload with m.portable=true at same seq MUST still trigger fork quarantine!
    const forged = structuredClone(exp3Ok.payload);
    forged.machine.portable = true;
    const forkRes = applyPeerGeneration(dbB, engB.identity, forged, { manifestSha256: 'forged-hash-at-seq1', allowPortableRefresh: false });
    assert.equal(forkRes.forkDetected, true, 'Live cloud ingestion must never honor payload m.portable to bypass fork detection');
  } finally {
    dbA.close();
    dbB.close();
  }
});

await test('7. Multi-remote profiles: save multiple, destination-bound creds isolation, active delete guard, switch & cross-remote migrate', async () => {
  const dirA = mkTmp('profA');
  const dirB = mkTmp('profB');
  const dirC = mkTmp('profC');
  const remote1 = mkTmp('prof-r1');
  const remote2 = mkTmp('prof-r2');
  const now = Date.now();
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  const { db: dbC } = openTelemetryCacheDb(dirC);

  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });
    const engC = createSyncEngine({ dataDir: dirC, cacheDb: dbC });

    // Seed accounts/anchors on A and B on Remote 1
    const accA = createAccount(dbA, { name: 'Primary', externalEmail: 'primary@example.com' }, now - 4000_000).account;
    addAccountSwitch(dbA, { accountId: accA.id, source: 'all', effectiveFromMs: now - 3500_000 }, now - 3500_000);
    insertTurn(dbA, { convId: '55555555-5555-5555-5555-555555555555', stepIdx: 1, ts: now - 1000_000 });
    addQuotaAnchor(dbA, {
      accountId: accA.id,
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 72,
      capturedAt: now - 500_000,
      originMachineId: engA.identity.machineId,
    }, now - 500_000);

    await engA.configure({
      enabled: true,
      store: { type: 'fs', preset: 'custom', rootPath: remote1 },
      passphrase: 'migrate-pass-123',
      rememberMasterKey: true,
      profileName: 'Remote One',
    });
    await engB.configure({
      enabled: true,
      store: { type: 'fs', preset: 'custom', rootPath: remote1 },
      passphrase: 'migrate-pass-123',
      rememberMasterKey: true,
    });
    await engA.push();
    await engB.pull();
    insertTurn(dbB, { convId: '66666666-6666-6666-6666-666666666666', stepIdx: 1, ts: now - 300_000 });
    await engB.push();

    // Save Remote 2 + dummy Remote 3 without changing active Remote 1
    const saved2 = await engA.saveProfile({
      name: 'Remote Two',
      store: { type: 'fs', preset: 'custom', rootPath: remote2 },
    });
    const saved3 = await engA.saveProfile({
      name: 'Dummy WebDAV',
      store: { type: 'webdav', preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/a/', prefix: 'agy' },
      storeAuth: { username: 'u@example.com', password: 'secret' },
    });
    const st1 = engA.getStatus();
    assert.equal(st1.profiles.length, 3, 'Should store 3 saved remotes');
    assert.equal(st1.profiles.filter((p) => p.isActive).length, 1, 'Only 1 remote may be active');
    const p3 = st1.profiles.find((p) => p.id === saved3.profileId);
    assert.equal(p3.hasCredentials, true, 'WebDAV profile should track saved credentials');

    // Destination change on profile 3 clears its stored credentials without touching other profiles
    await engA.saveProfile({
      id: saved3.profileId,
      name: 'Dummy WebDAV Changed',
      store: { type: 'webdav', preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/other/', prefix: 'agy' },
    });
    const p3Changed = engA.getStatus().profiles.find((p) => p.id === saved3.profileId);
    assert.equal(p3Changed.hasCredentials, false, 'Changing profile destination must clear stale credentials');

    // Cannot delete currently active profile
    const activeId = st1.config.activeProfileId;
    await assert.rejects(() => engA.deleteProfile(activeId), /active/i);

    // Can delete inactive profile 3
    await engA.deleteProfile(saved3.profileId);
    assert.equal(engA.getStatus().profiles.length, 2);

    // Migrate from Remote 1 -> Remote 2 (pulls B first, switches active, pushes to Remote 2)
    const mig = await engA.activateProfile(saved2.profileId, {
      passphrase: 'migrate-pass-123',
      rememberMasterKey: true,
      migrateFromCurrent: true,
    });
    assert.equal(mig.ok, true);
    assert.equal(mig.migrated, true);
    assert.equal(mig.pulledPeersBeforeMigrate, 1, 'Migration must pull Remote 1 peer before switching');
    assert.ok(mig.pushedSeq >= 1, 'Migration must push snapshot to Remote 2');
    assert.equal(engA.getStatus().config.activeProfileId, saved2.profileId);

    // Machine C connecting to Remote 2 receives A's migrated account & anchor cleanly!
    await engC.configure({
      enabled: true,
      store: { type: 'fs', preset: 'custom', rootPath: remote2 },
      passphrase: 'migrate-pass-123',
      rememberMasterKey: true,
    });
    const pullC = await engC.pull();
    assert.equal(pullC.peersProcessed, 1);
    assert.equal(dbC.prepare("SELECT COUNT(*) AS c FROM accounts WHERE external_email = 'primary@example.com'").get().c, 1);
    assert.equal(dbC.prepare('SELECT COUNT(*) AS c FROM quota_anchors').get().c, 1);
  } finally {
    dbA.close();
    dbB.close();
    dbC.close();
  }
});

await test('8. Default Account Plan A: placeholder auto-renames on email bind & real name always beats Default across sync', async () => {
  const dirA = mkTmp('planA-a');
  const dirB = mkTmp('planA-b');
  const sharedDir = mkTmp('planA-store');
  const now = Date.now();
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });

    // On Machine A: binding externalEmail to default while name is still "Default" auto-upgrades name to email prefix!
    const updA = updateAccount(dbA, { id: 'default', externalEmail: 'alice.chen+work@gmail.com' }, now - 50_000);
    assert.equal(updA.account.name, 'Alice.chen', 'Default placeholder should auto-upgrade to email prefix');

    // On Machine B: default has same email, but we explicitly reset its name to "Default" with a NEWER timestamp
    updateAccount(dbB, { id: 'default', name: 'Default', externalEmail: 'alice.chen+work@gmail.com' }, now - 10_000);
    assert.equal(dbB.prepare("SELECT name FROM accounts WHERE id = 'default'").get().name, 'Alice.chen', 'Passing placeholder name with email still upgrades');

    // Now test CRDT sync: simulate a pre-Plan-A Machine B whose default still has "Default" with a NEWER timestamp;
    // pulling A must replace local placeholder "Default" with A's real name "Alice.chen" despite B's newer timestamp!
    dbB
      .prepare("UPDATE accounts SET name = 'Default', field_versions_json = '', updated_at = ? WHERE id = 'default'")
      .run(now - 5_000);
    await engA.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'plana-pass-123', rememberMasterKey: true });
    await engB.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'plana-pass-123', rememberMasterKey: true });
    await engA.push();
    await engB.pull();
    assert.equal(
      dbB.prepare("SELECT name FROM accounts WHERE id = 'default'").get().name,
      'Alice.chen',
      'Real remote name must replace local placeholder Default during sync'
    );

    // Peer activeAccounts exported as canonical `acc_e_<sha256>` must resolve to local account ID in getDevicesOverview()!
    const devsOnB = engB.getDevicesOverview({ fromMs: now - 3600_000, toMs: now + 60_000 });
    const localOnB = devsOnB.devices.find((d) => d.isLocal);
    const peerAOnB = devsOnB.devices.find((d) => !d.isLocal);
    assert.ok(localOnB && peerAOnB, 'B should see local and peer A in getDevicesOverview');
    assert.ok(devsOnB.lastPullAt > 0 && localOnB.lastPullAt === devsOnB.lastPullAt, 'Local device should expose lastPullAt');
    assert.ok(peerAOnB.lastGeneratedAt > 0, 'Peer device should expose its own upload timestamp (lastGeneratedAt)');
    assert.equal(
      engB.getStatus().syncMeta.peers.find((p) => p.machineId === peerAOnB.machineId)?.lastGeneratedAt,
      peerAOnB.lastGeneratedAt,
      'syncMeta.peers must include lastGeneratedAt matching getDevicesOverview'
    );
    assert.equal(
      peerAOnB.activeAccounts.desktop,
      'default',
      'Canonical acc_e_ activeAccount from peer must resolve to local account ID (not raw acc_e_ hash)'
    );

    // Reverse check: pushing B's state never overwrites A's custom name with Default
    const status = engA.getStatus();
    assert.ok(status.localDefaults && typeof status.localDefaults.github === 'object', 'localDefaults must be exposed in status');
  } finally {
    dbA.close();
    dbB.close();
  }
});

await test('9. Live 3-OS QA regressions: zero-fork migration, merge peer retirement, offline extraPeers, dryRun push, backup dedup & peer scope guards', async () => {
  const dirA = mkTmp('qaRegA');
  const dirB = mkTmp('qaRegB');
  const dirC = mkTmp('qaRegC');
  const rem1 = mkTmp('qaReg-rem1');
  const rem2 = mkTmp('qaReg-rem2');
  const now = Date.now();
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  const { db: dbC } = openTelemetryCacheDb(dirC);

  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });
    const engC = createSyncEngine({ dataDir: dirC, cacheDb: dbC });

    const accSrc = createAccount(dbA, { name: 'MergeSrc', externalEmail: 'src@qa.test' }, now - 4000_000).account;
    const accDst = createAccount(dbA, { name: 'MergeDst', externalEmail: 'dst@qa.test' }, now - 3900_000).account;
    addAccountSwitch(dbA, { accountId: accDst.id, source: 'all', effectiveFromMs: now - 3500_000 }, now - 3500_000);
    insertTurn(dbA, { convId: '77777777-1111-2222-3333-444444444444', stepIdx: 1, ts: now - 600_000 });
    insertTurn(dbB, { convId: '88888888-1111-2222-3333-444444444444', stepIdx: 1, ts: now - 500_000 });

    // Sync A & B on Remote 1
    await engA.configure({ enabled: true, store: { type: 'fs', rootPath: rem1 }, passphrase: 'qa-reg-pass-1', rememberMasterKey: true, profileName: 'R1' });
    await engB.configure({ enabled: true, store: { type: 'fs', rootPath: rem1 }, passphrase: 'qa-reg-pass-1', rememberMasterKey: true, profileName: 'R1' });
    await engA.push();
    await engB.pull();
    await engB.push();
    await engA.pull();

    // P1-3: Manual merge on A must retire source account row on B!
    assert.ok(dbB.prepare('SELECT id FROM accounts WHERE id = ?').get(accSrc.id), 'B should initially have MergeSrc');
    mergeAccount(dbA, { fromId: accSrc.id, toId: accDst.id, anchorAction: 'reassign' }, now - 100_000);
    await engA.push();
    await engB.pull();
    assert.equal(dbB.prepare('SELECT id FROM accounts WHERE id = ?').get(accSrc.id), undefined, 'P1-3: Peer must retire merged source account');

    // P1-1: Cross-remote migration from Remote 1 -> Remote 2 MUST NOT trigger false forks!
    const prof2A = await engA.saveProfile({ name: 'R2', store: { type: 'fs', rootPath: rem2 } });
    await engA.activateProfile(prof2A.profileId, { passphrase: 'qa-reg-pass-2', rememberMasterKey: true, migrateFromCurrent: true });
    await engB.configure({ enabled: true, store: { type: 'fs', rootPath: rem2 }, passphrase: 'qa-reg-pass-2', rememberMasterKey: true, profileName: 'R2' });
    const pullBAfterMig = await engB.pull();
    assert.equal(pullBAfterMig.results.some((r) => r.forkDetected), false, 'P1-1: Migration to new remote must not trigger false fork on B');
    await engB.push();
    const pullAAfterMig = await engA.pull();
    assert.equal(pullAAfterMig.results.some((r) => r.forkDetected), false, 'P1-1: Migration to new remote must not trigger false fork on A');

    // P2-1: Read-only engine allows push({ dryRun: true })
    const roEng = createSyncEngine({ dataDir: dirA, cacheDb: dbA, readOnly: true });
    const dryPush = await roEng.push({ dryRun: true });
    assert.equal(dryPush.dryRun, true, 'P2-1: push --dry-run must succeed in readOnly mode');

    // P1-4: Offline export from A carries BOTH A's own rollup AND B's imported rollup into blank C!
    const bundle = await exportOfflineBundle(engA, { plaintext: true });
    assert.ok(Array.isArray(bundle.payload.extraPeers) && bundle.payload.extraPeers.length === 1, 'P1-4: Offline bundle should include extraPeers');
    const imp1 = await importOfflineBundle(engC, bundle);
    assert.equal(imp1.applied, true);
    const rollupMachinesOnC = dbC.prepare('SELECT DISTINCT machine_id FROM remote_usage_rollups').all().map((r) => r.machine_id);
    assert.equal(rollupMachinesOnC.length, 2, 'P1-4: Blank C must restore rollups for both A and B from single hub bundle');

    // P2-2: Immediate repeat import of identical portable bundle must NOT create a 2nd backup
    const backupsBefore = engC.getStatus().backupCount;
    const imp2 = await importOfflineBundle(engC, bundle);
    assert.equal(imp2.upToDate, true);
    assert.equal(engC.getStatus().backupCount, backupsBefore, 'P2-2: upToDate repeat import must not create redundant backup');

    // P2-3: Ignoring nonexistent peer must throw SyncNotFoundError
    await assert.rejects(() => engC.managePeer('m_ffffffffffffffff', 'ignore'), /not found/i);

    // P2-4: Direct peer:<id> analytics must respect ignored flag
    const beforeIgn = queryRemoteRollupsForAnalytics(dbC, { deviceScope: `peer:${engA.identity.machineId}` });
    assert.ok(beforeIgn.length > 0);
    await engC.managePeer(engA.identity.machineId, 'ignore');
    const afterIgn = queryRemoteRollupsForAnalytics(dbC, { deviceScope: `peer:${engA.identity.machineId}` });
    assert.equal(afterIgn.length, 0, 'P2-4: Explicit peer:<id> analytics must exclude ignored peers');
  } finally {
    dbA.close();
    dbB.close();
    dbC.close();
  }
});

await test('10. 3-layer key-loss fault tolerance: Crockford Base32 recovery key, unlock/join/rotate, and resetRemoteGroup()', async () => {
  const dirA = mkTmp('recov-a');
  const dirB = mkTmp('recov-b');
  const remoteDir = mkTmp('recov-remote');
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  try {
    createAccount(dbA, { name: 'RecoveredAcct', externalEmail: 'recov@example.com' });
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });

    // Cold init returns an Emergency Recovery Key (Crockford Base32)
    const initRes = await engA.configure({
      enabled: true,
      store: { type: 'fs', rootPath: remoteDir },
      passphrase: 'initial-pass-123',
      rememberMasterKey: false, // force locked state on new engine instance!
    });
    assert.ok(initRes.recoveryKey && isRecoveryKeyString(initRes.recoveryKey), 'Cold init must return a valid AGYRK-1 recovery key');
    assert.equal(redactSecrets(`leaked ${initRes.recoveryKey} here`).includes('AGYRK-1-'), false, 'redactSecrets must scrub recovery keys');

    // Internal newlines/whitespace/lowercase must parse cleanly (Claude P0 base32 fix!)
    const wrappedKey = `${initRes.recoveryKey.slice(0, 20)}\n  ${initRes.recoveryKey.slice(20).toLowerCase()}  `;
    assert.equal(isRecoveryKeyString(wrappedKey), true, 'Newline-wrapped lowercase recovery key must be recognized');
    const parsed = parseRecoveryKey(wrappedKey);
    assert.equal(parsed.syncGroupId, initRes.config.syncGroupId);
    assert.equal(parsed.keyEpoch, 1);

    // Tampering a single character fails HMAC tag check
    const tampered = initRes.recoveryKey.slice(0, -1) + (initRes.recoveryKey.endsWith('0') ? '1' : '0');
    assert.throws(() => parseRecoveryKey(tampered), /checksum|character/i);

    await engA.push();

    // Fresh Machine B joins existing remote group using ONLY the wrapped Recovery Key (no passphrase!)
    await engB.configure({
      enabled: true,
      store: { type: 'fs', rootPath: remoteDir },
      passphrase: wrappedKey,
      rememberMasterKey: false,
    });
    const pullB = await engB.pull();
    assert.equal(pullB.peersProcessed, 1);
    assert.equal(dbB.prepare("SELECT COUNT(*) AS c FROM accounts WHERE external_email = 'recov@example.com'").get().c, 1);

    // Locked restart of Machine A can unlock directly with wrapped Recovery Key, then rotate passphrase
    const engAReload = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    assert.equal(engAReload.getStatus().needsUnlock, true);
    await engAReload.unlock(wrappedKey);
    assert.equal(engAReload.getStatus().unlocked, true);

    const rotRes = await engAReload.rotateKey('rotated-pass-456');
    assert.equal(rotRes.keyEpoch, 2);
    assert.ok(rotRes.recoveryKey && isRecoveryKeyString(rotRes.recoveryKey));
    assert.notEqual(rotRes.recoveryKey, initRes.recoveryKey);

    // Old epoch-1 recovery key must now be rejected on epoch-2 group
    const engAReload2 = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    await assert.rejects(() => engAReload2.unlock(initRes.recoveryKey), /epoch/i);
    await engAReload2.unlock(rotRes.recoveryKey);
    assert.equal(engAReload2.getStatus().unlocked, true);

    // Ultimate fallback: resetRemoteGroup() while locked (simulating forgotten passphrase & lost recovery key)
    const engALocked = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    assert.equal(engALocked.getStatus().needsUnlock, true);
    await assert.rejects(() => engALocked.resetRemoteGroup({ newPassphrase: 'brand-new-pass-789', confirm: false }), /Confirmation/i);
    const resetRes = await engALocked.resetRemoteGroup({
      newPassphrase: 'brand-new-pass-789',
      rememberMasterKey: true,
      cleanRemote: true,
      confirm: true,
    });
    assert.equal(resetRes.ok, true);
    assert.ok(resetRes.cleanedObjects >= 1, 'Reset must clean old remote group objects');
    assert.equal(resetRes.push?.seq, 1, 'Reset must immediately push local history as seq=1');
    assert.ok(isRecoveryKeyString(resetRes.recoveryKey), 'Reset must return new recovery key');
    assert.equal(dbA.prepare("SELECT COUNT(*) AS c FROM accounts WHERE external_email = 'recov@example.com'").get().c, 1, 'Local DB must remain intact');

    // Machine B rejoins the newly reset cloud group cleanly without false fork!
    await engB.configure({
      enabled: true,
      store: { type: 'fs', rootPath: remoteDir },
      passphrase: 'brand-new-pass-789',
      rememberMasterKey: true,
    });
    const pullB2 = await engB.pull();
    assert.equal(pullB2.results.some((r) => r.forkDetected), false, 'Rejoining reset cloud group must NOT trigger false fork');
  } finally {
    dbA.close();
    dbB.close();
  }
});

await test('11. mergeAccount auto-inheritance into unbound placeholder Default without retiring peer account across sync', async () => {
  const dirWin = mkTmp('merge-inh-win');
  const dirMac = mkTmp('merge-inh-mac');
  const sharedDir = mkTmp('merge-inh-store');
  const { db: dbWin } = openTelemetryCacheDb(dirWin);
  const { db: dbMac } = openTelemetryCacheDb(dirMac);
  try {
    // Win has default bound to xu (xukangping.jerry@gmail.com)
    updateAccount(dbWin, { id: 'default', name: 'xu', externalEmail: 'xukangping.jerry@gmail.com', tier: 'pro', color: '#ec4899' });
    const engWin = createSyncEngine({ dataDir: dirWin, cacheDb: dbWin });
    const engMac = createSyncEngine({ dataDir: dirMac, cacheDb: dbMac });
    await engWin.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'merge-inh-pass', rememberMasterKey: true });
    await engMac.configure({ enabled: true, store: { type: 'fs', rootPath: sharedDir }, passphrase: 'merge-inh-pass', rememberMasterKey: true });

    await engWin.push();
    await engMac.pull();

    // Mac now has unbound `default` ("Default") + synced `xu` account
    const macXu = dbMac.prepare("SELECT * FROM accounts WHERE external_email = 'xukangping.jerry@gmail.com'").get();
    assert.ok(macXu && macXu.id !== 'default', 'Mac should have separate synced xu row before merge');

    // Merge synced xu -> Mac's unbound Default in 1 step!
    mergeAccount(dbMac, { fromId: macXu.id, toId: 'default' });
    const macDef = dbMac.prepare("SELECT * FROM accounts WHERE id = 'default'").get();
    assert.equal(macDef.name, 'xu', 'Placeholder Default must inherit source name');
    assert.equal(macDef.external_email, 'xukangping.jerry@gmail.com', 'Unbound Default must inherit source email');
    assert.equal(macDef.tier, 'pro', 'Unknown-tier Default must inherit source tier');
    assert.equal(macDef.color, '#ec4899', 'Placeholder Default must inherit source color');
    assert.equal(dbMac.prepare('SELECT COUNT(*) AS c FROM accounts').get().c, 1, 'Source duplicate row must be removed');

    // Sync Mac -> Win: must converge seamlessly without emitting destructive cross-device tombstone!
    await engMac.push();
    await engWin.pull();
    const winDef = dbWin.prepare("SELECT * FROM accounts WHERE id = 'default'").get();
    assert.equal(winDef.name, 'xu');
    assert.equal(winDef.external_email, 'xukangping.jerry@gmail.com');
  } finally {
    dbWin.close();
    dbMac.close();
  }
});

await test('12. Shared cloud remote profiles: SSRF rejection, opt-in E2EE creds, tombstones, offline secret isolation & migration follow', async () => {
  // 12a. Pure static SSRF validator must reject fs, non-HTTPS, userinfo, loopback, private IPv4/IPv6 & cloud metadata
  assert.throws(() => validateImportedRemoteStore({ type: 'fs', rootPath: '/tmp/x' }), /cannot be synced/i);
  assert.throws(() => validateImportedRemoteStore({ type: 'webdav', url: 'http://dav.example.com/dav/' }), /https/i);
  assert.throws(() => validateImportedRemoteStore({ type: 'webdav', url: 'https://user:pass@dav.example.com/dav/' }), /Embedded credentials/i);
  assert.throws(() => validateImportedRemoteStore({ type: 'http', url: 'https://127.0.0.1:4329/' }), /not publicly routable/i);
  assert.throws(() => validateImportedRemoteStore({ type: 'http', url: 'https://169.254.169.254/latest/meta-data/' }), /not publicly routable/i);
  assert.throws(() => validateImportedRemoteStore({ type: 'http', url: 'https://10.0.0.5/' }), /not publicly routable/i);
  assert.throws(() => validateImportedRemoteStore({ type: 'http', url: 'https://[::ffff:169.254.169.254]/' }), /not publicly routable/i);
  assert.equal(isPrivateOrMetadataHostname('192.168.1.10'), true);
  assert.equal(isPrivateOrMetadataHostname('dav.jianguoyun.com'), false);

  const dirA = mkTmp('shprof-a');
  const dirB = mkTmp('shprof-b');
  const remote1 = mkTmp('shprof-r1');
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });

    // Default: shareRemoteProfiles=true, shareRemoteCredentials=false!
    assert.equal(engA.getStatus().config.shareRemoteProfiles, true);
    assert.equal(engA.getStatus().config.shareRemoteCredentials, false);

    await engA.configure({ enabled: true, store: { type: 'fs', rootPath: remote1 }, passphrase: 'shared-prof-pass', rememberMasterKey: true });
    await engB.configure({ enabled: true, store: { type: 'fs', rootPath: remote1 }, passphrase: 'shared-prof-pass', rememberMasterKey: true });

    // Save cloud profiles + local fs + gh_cli on A
    const jgSaved = await engA.saveProfile({
      name: '坚果云',
      store: { type: 'webdav', preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/我的坚果云/', prefix: 'agy-lens-sync' },
      storeAuth: { username: 'user@example.com', password: 'SUPER_SECRET_DAV_PASSWORD_999' },
    });
    const ghSaved = await engA.saveProfile({
      name: 'GitHub Local',
      store: { type: 'github', preset: 'github', owner: 'xukp20', repo: 'agy-lens-sync', branch: 'agy-lens-sync', authMode: 'gh_cli' },
    });
    await engA.saveProfile({
      name: 'Win Local Drive',
      store: { type: 'fs', preset: 'gdrive', rootPath: mkTmp('shprof-winonly') },
    });

    // Offline bundle MUST NEVER contain remote_profiles or cloud storage secrets!
    const plainBundle = await exportOfflineBundle(engA, { plaintext: true });
    const bundleStr = JSON.stringify(plainBundle);
    assert.equal(bundleStr.includes('SUPER_SECRET_DAV_PASSWORD_999'), false, 'Offline export must never leak cloud credentials');
    assert.equal(bundleStr.includes('dav.jianguoyun.com'), false, 'Offline export must never include remote_profiles');

    // Push with default shareRemoteCredentials=false -> B receives cloud profile metadata WITHOUT credentials, and NEVER receives fs!
    await engA.push();
    await engB.pull();
    const stB1 = engB.getStatus();
    const bJg1 = stB1.profiles.find((p) => p.name === '坚果云');
    const bGh1 = stB1.profiles.find((p) => p.name === 'GitHub Local');
    const bFs1 = stB1.profiles.find((p) => p.name === 'Win Local Drive');
    assert.ok(bJg1, 'B must receive shared WebDAV cloud profile structure');
    assert.equal(bJg1.hasCredentials, false, 'With shareRemoteCredentials=false, B must NOT receive credentials');
    assert.ok(bGh1 && bGh1.store.authMode === 'gh_cli' && !bGh1.hasCredentials, 'B receives gh_cli repo template without tokens');
    assert.equal(bFs1, undefined, 'Local fs sync folders must NEVER sync to peers');

    // Even with shareRemoteCredentials=true on BOTH A and B, an active `fs` sync folder MUST NOT transmit cloud credentials!
    await engA.configure({ shareRemoteCredentials: true });
    await engB.configure({ shareRemoteCredentials: true });
    await engA.push();
    await engB.pull();
    const bJg2 = engB.getStatus().profiles.find((p) => p.name === '坚果云');
    assert.equal(bJg2.hasCredentials, false, 'Active local fs sync folder must never emit cloud credentials');

    // Deleting a cloud profile on A propagates deletion tombstone to B!
    await engA.deleteProfile(ghSaved.profileId);
    await engA.push();
    await engB.pull();
    assert.equal(engB.getStatus().profiles.find((p) => p.name === 'GitHub Local'), undefined, 'Deleted cloud profile must propagate to B');

    // Re-saving a deleted profile on A cleanly supersedes tombstone
    await engA.saveProfile({
      name: 'GitHub Local',
      store: { type: 'github', preset: 'github', owner: 'xukp20', repo: 'agy-lens-sync', branch: 'agy-lens-sync', authMode: 'gh_cli' },
    });
    await engA.push();
    await engB.pull();
    assert.ok(engB.getStatus().profiles.find((p) => p.name === 'GitHub Local'), 'Re-created profile must supersede older deletion tombstone');

    // Cleanup jgSaved reference check
    assert.ok(jgSaved.profileId);
  } finally {
    dbA.close();
    dbB.close();
  }
});

await test('13. Codex audit regressions: destination binding paths/%2F, gh_cli custom apiBase, recovery aliases/redaction, strict resetRemoteGroup confirm/profileId', async () => {
  // 13a. Distinct destination bindings for GitHub proxy paths and WebDAV/HTTP %2F vs /
  const bGh1 = computeDestinationBinding({ type: 'github', apiBase: 'https://proxy.example.com/gh-a', owner: 'o', repo: 'r', branch: 'b' });
  const bGh2 = computeDestinationBinding({ type: 'github', apiBase: 'https://proxy.example.com/gh-b', owner: 'o', repo: 'r', branch: 'b' });
  assert.notEqual(bGh1, bGh2, 'GitHub apiBase paths on same origin must have distinct bindings');

  const bDav1 = computeDestinationBinding({ type: 'webdav', url: 'https://dav.example.com/tenant%2Farchive/' });
  const bDav2 = computeDestinationBinding({ type: 'webdav', url: 'https://dav.example.com/tenant/archive/' });
  assert.notEqual(bDav1, bDav2, 'Encoded %2F and literal / must not collapse to same WebDAV binding');

  // 13b. Imported gh_cli with custom apiBase must be rejected
  assert.throws(
    () =>
      validateImportedRemoteStore({
        type: 'github',
        owner: 'xukp20',
        repo: 'sync',
        branch: 'main',
        authMode: 'gh_cli',
        apiBase: 'https://evil.example.com/api',
      }),
    /gh_cli.*custom apiBase|SSRF_BLOCKED/i
  );

  // 13c. Crockford alias detection & multi-line wrapped recovery key redaction
  const salt = generateSaltB64(16);
  const mk = await deriveMasterKey('alias-test-passphrase', salt, DEFAULT_KDF_PARAMS);
  const rk = encodeRecoveryKey({ masterKey: mk, saltB64: salt, syncGroupId: 'grp_alias01', keyEpoch: 1 });
  const aliased = rk.replace(/0/g, 'O').replace(/1/g, 'L').replace(/^AGYRK-L-/, 'AGYRK-1-');
  assert.equal(isRecoveryKeyString(aliased), true, 'isRecoveryKeyString must accept Crockford O/I/L aliases');
  const parsedAlias = parseRecoveryKey(aliased);
  assert.equal(parsedAlias.syncGroupId, 'grp_alias01');
  const wrapped = rk.slice(0, 28) + '\n' + rk.slice(28);
  const redacted = redactSecrets(`Leak check: ${wrapped} end`);
  assert.equal(redacted.includes(rk.slice(12, 24)), false, 'redactSecrets must scrub wrapped recovery keys');

  // 13d. resetRemoteGroup strict confirm === true & explicit unknown profileId rejection
  const dirR = mkTmp('reset-strict');
  const remoteR = mkTmp('reset-strict-rem');
  const { db: dbR } = openTelemetryCacheDb(dirR);
  try {
    const engR = createSyncEngine({ dataDir: dirR, cacheDb: dbR });
    await engR.configure({ enabled: true, store: { type: 'fs', rootPath: remoteR }, passphrase: 'old-reset-pass', rememberMasterKey: true });
    await assert.rejects(
      () => engR.resetRemoteGroup({ newPassphrase: 'new-reset-pass', confirm: 'false' }),
      /Confirmation is required/i,
      'String "false" must NOT satisfy resetRemoteGroup confirm'
    );
    await assert.rejects(
      () => engR.resetRemoteGroup({ newPassphrase: 'new-reset-pass', confirm: true, profileId: 'prof_does_not_exist' }),
      /Saved remote profile not found/i,
      'Explicit unknown profileId must NOT fall back to active store'
    );

    // 13e. Self-pairing & self-bundle idempotency: exporting a pairing profile or offline bundle and
    // importing it back on the SAME machine must preserve localSeq/autoSyncMinutes/profiles and skip self cleanly!
    await engR.configure({ enabled: true, autoSyncMinutes: 5 });
    await engR.push();
    const statusBeforeSelf = engR.getStatus();
    const seqBeforeSelfPair = statusBeforeSelf.config.localSeq;
    const profilesBeforeSelf = statusBeforeSelf.profiles.length;
    const backupsBeforeSelf = statusBeforeSelf.backupCount;
    assert.ok(seqBeforeSelfPair >= 1);
    const expPair = await exportPairingProfile(engR, dirR);
    const prevPair = await previewPairingProfile(expPair.profile, expPair.pairingCode);
    await joinWithPairingProfile(engR, dirR, expPair.profile, expPair.pairingCode, {
      approvedDestination: prevPair.destination,
      rememberMasterKey: true,
    });
    const statusAfterSelfPair = engR.getStatus();
    assert.equal(statusAfterSelfPair.config.localSeq, seqBeforeSelfPair, 'Self-pairing must preserve localSeq');
    assert.equal(statusAfterSelfPair.config.autoSyncMinutes, 5, 'Self-pairing must preserve autoSyncMinutes');
    assert.equal(statusAfterSelfPair.profiles.length, profilesBeforeSelf, 'Self-pairing must not duplicate profiles');
    const pushAfterSelfPair = await engR.push();
    assert.equal(pushAfterSelfPair.seq, seqBeforeSelfPair + 1, 'Push after self-pairing must increment seq cleanly');

    // Self-export -> self-import offline encrypted bundle & plaintext JSON
    const selfEncBundle = await exportOfflineBundle(engR, { plaintext: false, passphrase: 'one-time-self-pass' });
    const selfEncRes = await importOfflineBundle(engR, selfEncBundle, { passphrase: 'one-time-self-pass' });
    assert.equal(selfEncRes.skipped, true, 'Self encrypted bundle import must skip cleanly');
    assert.equal(selfEncRes.reason, 'self');
    assert.ok(selfEncRes.displayName, 'Self skip response must include displayName');
    const selfPlainBundle = await exportOfflineBundle(engR, { plaintext: true });
    const selfPlainRes = await importOfflineBundle(engR, selfPlainBundle);
    assert.equal(selfPlainRes.skipped, true, 'Self plaintext bundle import must skip cleanly');
    assert.equal(selfPlainRes.reason, 'self');
    assert.equal(engR.getStatus().backupCount, backupsBeforeSelf, 'Self-import must not create redundant backups');
  } finally {
    dbR.close();
  }
});

await test('14. Independent activation group split, shareMode labels & zero-fork same-group migration', async () => {
  const dirA = mkTmp('split-a');
  const dirB = mkTmp('split-b');
  const dirC = mkTmp('split-c');
  const rem1 = mkTmp('split-rem1');
  const rem2 = mkTmp('split-rem2');
  const now = Date.now();
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  const { db: dbC } = openTelemetryCacheDb(dirC);
  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB });
    const engC = createSyncEngine({ dataDir: dirC, cacheDb: dbC });

    // All 3 machines start on Remote 1 (G1)
    for (const [eng, db, cid] of [
      [engA, dbA, 'aaaa1111-1111-1111-1111-111111111111'],
      [engB, dbB, 'bbbb2222-2222-2222-2222-222222222222'],
      [engC, dbC, 'cccc3333-3333-3333-3333-333333333333'],
    ]) {
      await eng.configure({
        enabled: true,
        store: { type: 'fs', preset: 'custom', rootPath: rem1 },
        passphrase: 'split-group-pass',
        rememberMasterKey: true,
      });
      insertTurn(db, { convId: cid, stepIdx: 1, ts: now - 600_000 });
      await eng.push();
    }
    // B pushes a second generation on Remote 1 so A records B at last_seq=2
    insertTurn(dbB, { convId: 'bbbb2222-2222-2222-2222-222222222222', stepIdx: 2, ts: now - 500_000 });
    await engB.push();
    await engA.pull();
    await engB.pull();
    await engC.pull();

    const g1 = engA.getStatus().config.syncGroupId;
    assert.equal(engB.getStatus().config.syncGroupId, g1);
    assert.equal(engC.getStatus().config.syncGroupId, g1);

    // Check shareMode accuracy across fs / github gh_cli / webdav
    await engA.saveProfile({
      name: 'GH Local Auth',
      store: { type: 'github', preset: 'github', owner: 'octo', repo: 'lens-sync', branch: 'main', authMode: 'gh_cli' },
    });
    await engA.saveProfile({
      name: 'Cloud DAV',
      store: { type: 'webdav', preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/x/', prefix: 'agy' },
    });
    const stShare = engA.getStatus();
    const pFs = stShare.profiles.find((p) => p.store.type === 'fs');
    const pGh = stShare.profiles.find((p) => p.name === 'GH Local Auth');
    const pDav = stShare.profiles.find((p) => p.name === 'Cloud DAV');
    assert.equal(pFs.shareMode, 'local_path');
    assert.equal(pFs.isLocalOnly, true);
    assert.equal(pGh.shareMode, 'shared_local_auth');
    assert.equal(pGh.isLocalOnly, false);
    assert.equal(pDav.shareMode, 'shared');
    assert.equal(pDav.isLocalOnly, false);

    // Save Remote 2 on A and B, then BOTH independently activate Remote 2 (migrateFromCurrent: false, reusing remembered key!)
    const prof2A = await engA.saveProfile({ name: 'Remote 2', store: { type: 'fs', preset: 'custom', rootPath: rem2 } });
    const prof2B = await engB.saveProfile({ name: 'Remote 2', store: { type: 'fs', preset: 'custom', rootPath: rem2 } });

    const actA = await engA.activateProfile(prof2A.profileId, { migrateFromCurrent: false });
    assert.equal(actA.migrated, false);
    assert.equal(actA.migrationNoticePublished, false);
    assert.equal(actA.pushedSeq, 1, 'Independent activation must immediately push own data to new remote');
    const g2 = engA.getStatus().config.syncGroupId;
    assert.notEqual(g2, g1, 'Independent activation on empty destination must mint a fresh syncGroupId');

    // B independently activates Remote 2 without re-entering passphrase -> joins A's G2, pulls A, pushes B (seq=1)
    const actB = await engB.activateProfile(prof2B.profileId, { migrateFromCurrent: false });
    assert.equal(engB.getStatus().config.syncGroupId, g2, 'Second machine activating same remote must join G2');
    assert.equal(actB.pulledPeersOnTarget, 1, 'Second machine must pull first machine on new remote');
    assert.equal(actB.pushedSeq, 1, 'Second machine must push its own seq=1 to new remote');

    // A pulls B on Remote 2 -> must NOT trigger false fork even though B was at last_seq=2 on Remote 1!
    const pullA2 = await engA.pull();
    assert.equal(pullA2.peersProcessed, 1);
    assert.equal((pullA2.results || []).filter((r) => r.error).length, 0, 'Pulling peer that restarted at seq=1 on new remote must have zero errors');
    const peersA = engA.getStatus().peers;
    assert.equal(peersA.some((p) => p.forkDetected), false, 'Must have zero false forks after switching remotes');

    // C stays on Remote 1 (G1) untouched with no migration notice
    await engC.pull();
    assert.equal(engC.getStatus().config.syncGroupId, g1);
    assert.equal(engC.getStatus().pendingMigrationNotice, null);
  } finally {
    dbA.close();
    dbB.close();
    dbC.close();
  }
});

await test('15. Cross-device quota parity: tier_changed_at isolation, legacy self-heal & remote rollup spend/calibration alignment', async () => {
  const remoteDir = mkTmp('rem15');
  const dirA = mkTmp('node15A');
  const dirB = mkTmp('node15B');
  const { db: dbA } = openTelemetryCacheDb(dirA);
  const { db: dbB } = openTelemetryCacheDb(dirB);
  const pricing = loadPricingState(dirA);
  try {
    const engA = createSyncEngine({ dataDir: dirA, cacheDb: dbA, appVersion: '1.17.0' });
    const engB = createSyncEngine({ dataDir: dirB, cacheDb: dbB, appVersion: '1.17.0' });
    engA.renameMachine('Linux-Host');
    engB.renameMachine('Win-Host');
    const sharedPass = 'quota-parity-test-passphrase-2026';
    await engA.configure({
      enabled: true,
      store: { type: 'fs', rootPath: remoteDir, prefix: 'agy-lens' },
      passphrase: sharedPass,
      rememberMasterKey: true,
    });
    await engB.configure({
      enabled: true,
      store: { type: 'fs', rootPath: remoteDir, prefix: 'agy-lens' },
      passphrase: sharedPass,
      rememberMasterKey: true,
    });

    const now = Date.now();
    // Create shared account on A with initial unknown->pro auto_plan_tier classification
    const accA = createAccount(
      dbA,
      {
        name: 'GavorTest',
        externalEmail: 'gavor.parity@example.com',
        tier: 'unknown',
      },
      now - 24 * 3600_000
    ).account;
    addAccountSwitch(dbA, { accountId: accA.id, source: 'all', effectiveFromMs: now - 20 * 3600_000 }, now - 20 * 3600_000);

    // Record two 7d anchors and local turns on A (segment spend + post-anchor tail spend)
    const anc1At = now - 6 * 3600_000;
    const anc2At = now - 2 * 3600_000;
    const reset7d = now + 5 * 86_400_000;
    addQuotaAnchor(dbA, {
      accountId: accA.id,
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 90,
      precisionStep: 0.01,
      capturedAt: anc1At,
      resetAt: reset7d,
      anchorSource: 'auto_statusline',
    });
    // Turns strictly inside (anc1At, anc2At]
    for (let i = 0; i < 4; i++) {
      insertTurn(dbA, {
        convId: '14141414-1111-1111-1111-111111111111',
        stepIdx: i + 1,
        ts: anc1At + (i + 1) * 30 * 60_000,
        model: 'gemini-4-neon',
        pool: 'gemini',
        uncachedIn: 80_000,
        cacheRead: 20_000,
        totalOut: 15_000,
      });
    }
    addQuotaAnchor(dbA, {
      accountId: accA.id,
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 80,
      precisionStep: 0.01,
      capturedAt: anc2At,
      resetAt: reset7d,
      anchorSource: 'auto_statusline',
    });
    // Turns strictly after anc2At (in the same minute bucket, summing >200k input to also test long_ctx_override!)
    const tailBucketBase = anc2At + 60 * 60_000;
    for (let i = 0; i < 3; i++) {
      insertTurn(dbA, {
        convId: '14141414-2222-2222-2222-222222222222',
        stepIdx: i + 1,
        ts: tailBucketBase + i * 5_000,
        model: 'gemini-4-neon',
        pool: 'gemini',
        uncachedIn: 80_000, // 3 * 80k = 240k > 200k threshold, but each turn is short-context (long_ctx=0)
        cacheRead: 10_000,
        totalOut: 10_000,
      });
    }

    // Auto plan_tier classification happens AFTER anc2At (mimicking probe confirming 'pro' seconds later)
    updateAccount(dbA, { id: accA.id, tier: 'pro', tierSource: 'auto_plan_tier' }, anc2At + 15_000);
    const rowA = dbA.prepare('SELECT tier, tier_source, tier_changed_at FROM accounts WHERE id = ?').get(accA.id);
    assert.equal(rowA.tier, 'pro');
    assert.equal(rowA.tier_changed_at, null, 'Initial unknown->pro auto classification must keep tier_changed_at NULL');

    // Sync A -> B
    await engA.push();
    await engB.pull();

    const rowB = dbB.prepare('SELECT id, tier, tier_source, tier_changed_at FROM accounts WHERE external_email = ?').get('gavor.parity@example.com');
    assert.ok(rowB, 'Synced account must exist on peer B');
    assert.equal(rowB.tier, 'pro');
    assert.equal(rowB.tier_changed_at, null, 'Syncing auto_plan_tier must NOT overwrite tier_changed_at with tier.versionTs');

    // Compare quota calculations on A (local turns) vs B (remote rollups only, 0 local turns)
    const qA = getQuotaStatus(dbA, pricing, { accountId: accA.id, dataDir: dirA, nowMs: now });
    const qB = getQuotaStatus(dbB, pricing, { accountId: rowB.id, dataDir: dirB, nowMs: now });
    const sA = qA.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const sB = qB.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.ok(sA && sB, 'Both devices must produce gemini 7d summaries');
    assert.equal(Boolean(sB.hierarchical?.cutoffSuppressed), false, 'Peer B must NOT suppress synced anchor via false cutoff');
    assert.ok(sB.spendSinceLastUsd > 0, `Peer B must include remote post-anchor spend (got ${sB.spendSinceLastUsd})`);
    assert.ok(
      Math.abs(sA.spendSinceLastUsd - sB.spendSinceLastUsd) < 0.01,
      `Peer B spendSinceLastUsd (${sB.spendSinceLastUsd}) must match A (${sA.spendSinceLastUsd}) without false long-context surcharge`
    );
    assert.ok(
      sB.projectedRemainingPct != null && Math.abs(sA.projectedRemainingPct - sB.projectedRemainingPct) < 0.5,
      `Peer B projectedRemainingPct (${sB.projectedRemainingPct}) must align with A (${sA.projectedRemainingPct})`
    );
    assert.ok(
      sA.estimation?.estimatedPoolUsd > 0 &&
        sB.estimation?.estimatedPoolUsd > 0 &&
        Math.abs(sA.estimation.estimatedPoolUsd - sB.estimation.estimatedPoolUsd) / sA.estimation.estimatedPoolUsd < 0.05,
      `Peer B calibrated pool (${sB.estimation?.estimatedPoolUsd}) must match A (${sA.estimation?.estimatedPoolUsd})`
    );

    // Positive side: real manual tier upgrade (pro -> ultra_20x) MUST still propagate tier_changed_at!
    const upgradeTs = now - 10_000;
    updateAccount(dbA, { id: accA.id, tier: 'ultra_20x', tierSource: 'manual' }, upgradeTs);
    await engA.push();
    await engB.pull();
    const rowBUpgraded = dbB.prepare('SELECT tier, tier_source, tier_changed_at FROM accounts WHERE id = ?').get(rowB.id);
    assert.equal(rowBUpgraded.tier, 'ultra_20x');
    assert.equal(rowBUpgraded.tier_changed_at, upgradeTs, 'Real tier upgrade must preserve tier_changed_at across sync');

    // Authoritative legacy healing: simulate pre-fix poisoned row on B (tier_changed_at === versionTs, no explicit changedAt)
    // while author A holds the authoritative tier_changed_at = NULL at the same versionTs.
    const poisonTs = now - 5_000;
    const authorIdA = dbA.prepare('SELECT origin_machine_id FROM accounts WHERE id = ?').get(accA.id)?.origin_machine_id || '';
    const legacyAuthorFv = JSON.stringify({
      tier: { value: 'pro', source: 'auto_plan_tier', versionTs: poisonTs, versionSeq: 3, authorMachineId: authorIdA },
    });
    dbA
      .prepare("UPDATE accounts SET tier = 'pro', tier_source = 'auto_plan_tier', tier_changed_at = NULL, field_versions_json = ? WHERE id = ?")
      .run(legacyAuthorFv, accA.id);
    dbB
      .prepare("UPDATE accounts SET tier = 'pro', tier_source = 'auto_plan_tier', tier_changed_at = ?, field_versions_json = ? WHERE id = ?")
      .run(poisonTs, legacyAuthorFv, rowB.id);
    // Startup schema check must NOT heuristically wipe ambiguous legacy cutoffs
    ensureSyncSchema(dbB, { localMachineId: 'm_test_b' });
    assert.equal(
      dbB.prepare('SELECT tier_changed_at FROM accounts WHERE id = ?').get(rowB.id).tier_changed_at,
      poisonTs,
      'ensureSyncSchema must preserve ambiguous legacy tier_changed_at until author syncs'
    );
    // Author A pushes explicit changedAt: null -> peer B heals authoritatively on pull
    await engA.push();
    await engB.pull();
    const rowBHealed = dbB.prepare('SELECT tier_changed_at FROM accounts WHERE id = ?').get(rowB.id);
    assert.equal(rowBHealed.tier_changed_at, null, 'Authoritative sync from author machine must heal legacy poisoned tier_changed_at to NULL');

    // Stale alias self-heal: remote_account_id that now exists directly as a local account must not stay aliased to 'default'
    dbB
      .prepare(
        "INSERT OR REPLACE INTO sync_account_aliases (source_machine_id, remote_account_id, local_account_id, reason, updated_at) VALUES ('m_stale_peer', ?, 'default', 'email', ?)"
      )
      .run(rowB.id, now - 100_000);
    ensureSyncSchema(dbB, { localMachineId: 'm_test_b' });
    const staleLeft = dbB
      .prepare("SELECT * FROM sync_account_aliases WHERE source_machine_id = 'm_stale_peer' AND remote_account_id = ?")
      .get(rowB.id);
    assert.equal(staleLeft, undefined, 'ensureSyncSchema must clear stale alias pointing a real local account ID to default');
  } finally {
    dbA.close();
    dbB.close();
  }
});

// Cleanup
for (const d of tempDirs) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    // ignore Windows SQLite handle release timing
  }
}

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
