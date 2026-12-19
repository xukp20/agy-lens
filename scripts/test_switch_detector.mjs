import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import { addQuotaAnchor, addQuotaGlobalReset, getQuotaStatus } from '../sidecars/lens_panel/lib/quota.mjs';
import {
  DEFAULT_ACCOUNT_ID,
  addAccountSwitch,
  createAccount,
  ensureAccountSchema,
  listAccountsState,
  recordSwitchUndoAnchors,
  saveAccountsSettings,
  undoAccountSwitch,
  updateAccount,
} from '../sidecars/lens_panel/lib/accounts.mjs';
import { createAutoQuotaManager } from '../sidecars/lens_panel/lib/auto_quota.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';
import {
  PENDING_PROPOSAL_FILENAME,
  PENDING_PROPOSAL_TTL_MS,
  computeAdaptiveToleranceMs,
  evaluateAccountSwitchDetection,
  evaluateStep1,
  evaluateStep2,
  getPendingProposal,
  loadDetectorState,
  resolvePendingProposal,
} from '../sidecars/lens_panel/lib/switch_detector.mjs';

const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 86400_000;

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'agy-lens-sw-test-'));
}

let nextStep = 1;
function insertCliTurn(db, { convId = 'conv-sw-1', tsMs, pool = 'gemini', model = 'gemini-4-neon', uncachedIn = 100_000, out = 20_000 }) {
  db.prepare(
    `INSERT INTO turns (
       conversation_id, step_idx, source, created_at_ms, completed_at_ms, ttft_ms, gen_ms,
       raw_model_id, canonical_model_id, display_name, pool,
       uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
     ) VALUES (?, ?, 'cli', ?, ?, 200, 800, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`
  ).run(convId, nextStep++, tsMs - 1000, tsMs, model, model, model, pool, uncachedIn, out, out);
}

test('C4 Step 1: S1 email match, new_email, S2 dual/single/unknown fingerprints, and unified adaptive tolerance', () => {
  const dir = makeTempDir();
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const nowMs = Date.parse('2026-12-03T12:00:00Z');

    const { account: accB } = createAccount(
      db,
      { name: 'Work Pro', externalEmail: 'work@example.com', tier: 'unknown' },
      nowMs - 10 * DAY
    );
    const { account: accC } = createAccount(
      db,
      { name: 'Backup Ultra', externalEmail: 'backup@example.com', tier: 'ultra_5x' },
      nowMs - 10 * DAY
    );

    // Seed active cycles on Default (A), B, and C
    const resetA_g = nowMs + 4 * DAY;
    const resetA_3p = nowMs + 5 * DAY;
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 60, capturedAt: nowMs - 2 * HOUR, resetAt: resetA_g }, nowMs);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: '3p', windowType: '7d', remainingPct: 80, capturedAt: nowMs - 2 * HOUR, resetAt: resetA_3p }, nowMs);

    const resetB_g = nowMs + 2 * DAY;
    const resetB_3p = nowMs + 3 * DAY;
    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 70, capturedAt: nowMs - 6 * HOUR, resetAt: resetB_g }, nowMs);
    addQuotaAnchor(db, { accountId: accB.id, pool: '3p', windowType: '7d', remainingPct: 90, capturedAt: nowMs - 6 * HOUR, resetAt: resetB_3p }, nowMs);

    const resetC_g = nowMs + 6 * DAY;
    addQuotaAnchor(db, { accountId: accC.id, pool: 'gemini', windowType: '7d', remainingPct: 50, capturedAt: nowMs - 6 * HOUR, resetAt: resetC_g }, nowMs);

    // Unified tolerance formula checks: clamp(max(60s, 3 * jitter), 60s, 300s)
    assert.equal(computeAdaptiveToleranceMs(0), 60_000);
    assert.equal(computeAdaptiveToleranceMs(50_000), 150_000);
    assert.equal(computeAdaptiveToleranceMs(150_000), 300_000);

    // S1: email_match to B
    const s1Match = evaluateStep1(db, pricing, {
      activeAccountId: DEFAULT_ACCOUNT_ID,
      email: 'WORK@example.com',
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 68, resetAt: resetB_g }],
      nowMs,
    });
    assert.equal(s1Match.kind, 'email_match');
    assert.equal(s1Match.targetAccountId, accB.id);
    assert.equal(s1Match.origin, 'auto_email');
    assert.equal(s1Match.confidence, 'exact');

    // S1: new_email
    const s1New = evaluateStep1(db, pricing, {
      activeAccountId: DEFAULT_ACCOUNT_ID,
      email: 'fresh@example.com',
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 95, resetAt: nowMs + 6.9 * DAY }],
      nowMs,
    });
    assert.equal(s1New.kind, 'new_email');
    assert.equal(s1New.targetAccountId, null);

    // S2: dual 7d fingerprint match -> fingerprint_high (using unified 150s tolerance from 50s jitter)
    const s2Dual = evaluateStep1(db, pricing, {
      activeAccountId: DEFAULT_ACCOUNT_ID,
      observedJitterMs: 50_000,
      buckets: [
        { pool: 'gemini', windowType: '7d', remainingPct: 68, resetAt: resetB_g + 120_000 },
        { pool: '3p', windowType: '7d', remainingPct: 89, resetAt: resetB_3p - 120_000 },
      ],
      nowMs,
    });
    assert.equal(s2Dual.tolMs, 150_000);
    assert.equal(s2Dual.kind, 'fingerprint_high');
    assert.equal(s2Dual.targetAccountId, accB.id);
    assert.equal(s2Dual.confidence, 'high');

    // S2: single 7d unique match -> fingerprint_medium
    const s2Single = evaluateStep1(db, pricing, {
      activeAccountId: DEFAULT_ACCOUNT_ID,
      buckets: [
        { pool: 'gemini', windowType: '7d', remainingPct: 45, resetAt: resetC_g + 20_000 },
        { pool: '3p', windowType: '5h', remainingPct: 100, resetAt: null }, // idle-full excluded!
      ],
      nowMs,
    });
    assert.equal(s2Single.kind, 'fingerprint_medium');
    assert.equal(s2Single.targetAccountId, accC.id);
    assert.equal(s2Single.confidence, 'medium');

    // S2: jump with no match -> anomaly_unknown (C-level)
    const s2Unknown = evaluateStep1(db, pricing, {
      activeAccountId: DEFAULT_ACCOUNT_ID,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 92, resetAt: nowMs + 1.5 * DAY }],
      nowMs,
    });
    assert.equal(s2Unknown.kind, 'anomaly_unknown');
    assert.equal(s2Unknown.shouldProbeIdentity, true);

    // Unified tolerance: 120s shift on A when observedJitterMs=50s (tolMs=150s) does NOT false-jump
    const noFalseJump = evaluateStep1(db, pricing, {
      activeAccountId: DEFAULT_ACCOUNT_ID,
      observedJitterMs: 50_000,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 58, resetAt: resetA_g + 120_000 }],
      nowMs,
    });
    assert.equal(noFalseJump.kind, 'same_account');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C4 IDLE_UNCERTAIN: global reset emits zero false C-level alerts and accepts next non-idle cycle as A', () => {
  const dir = makeTempDir();
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const nowMs = Date.parse('2026-12-03T12:00:00Z');
    createAccount(db, { name: 'Alt', externalEmail: 'alt@example.com' }, nowMs - 5 * DAY);

    // Active account 'default' has unexpired 7d cycle at 40%
    addQuotaAnchor(
      db,
      { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 40, capturedAt: nowMs - HOUR, resetAt: nowMs + 3 * DAY },
      nowMs
    );

    // Official global reset arrives as idle-full (100% + resetAt: null) with no email
    const d1 = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: [
        { pool: 'gemini', windowType: '7d', remainingPct: 100, resetAt: null },
        { pool: 'gemini', windowType: '5h', remainingPct: 100, resetAt: null },
      ],
      nowMs,
    });
    assert.equal(d1.action, 'idle_uncertain');
    assert.equal(d1.level, 'none');
    assert.equal(d1.shouldProbeIdentity, true);
    assert.equal(d1.proposal, null, 'must NOT emit false C-level pending proposal on global reset');
    assert.equal(loadDetectorState(dir).state, 'IDLE_UNCERTAIN');

    // Next poll: user starts a new turn on the SAME account A after global reset -> new resetAt matches no other account -> accepted as A!
    const d2 = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 98.5, resetAt: nowMs + 7 * DAY }],
      nowMs: nowMs + 10 * MIN,
    });
    assert.equal(d2.action, 'accepted_idle_reset_as_current');
    assert.equal(d2.accountId, DEFAULT_ACCOUNT_ID);
    assert.equal(d2.level, 'none');
    assert.equal(d2.proposal, null);
    assert.equal(loadDetectorState(dir).state, 'NORMAL');

    // Now test IDLE_UNCERTAIN where another account B's fingerprint DOES match on the next non-idle cycle -> detects B!
    const accB = listAccountsState(db, nowMs + 20 * MIN).accounts.find((a) => a.name === 'Alt');
    const resetB = nowMs + 4 * DAY;
    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 75, capturedAt: nowMs - 2 * HOUR, resetAt: resetB }, nowMs + 20 * MIN);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 60, capturedAt: nowMs + 10 * MIN, resetAt: nowMs + 7 * DAY }, nowMs + 20 * MIN);

    const d3 = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 100, resetAt: null }],
      nowMs: nowMs + 30 * MIN,
    });
    assert.equal(d3.action, 'idle_uncertain');

    const d4 = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 72, resetAt: resetB }],
      nowMs: nowMs + 35 * MIN,
    });
    assert.equal(d4.level, 'C');
    assert.equal(d4.proposal.suggestedAccountId, accB.id);
    assert.ok(Array.isArray(d4.proposal.observedBuckets) && d4.proposal.observedBuckets.length === 1);
    assert.equal(d4.proposal.observedBuckets[0].remainingPct, 72);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C4 Step 2 & Step 3: <=30m local-clock 5h inference auto-applies CLI-only with lossless undo; >30m downgrades to B-level 2-candidate proposal', () => {
  const dir = makeTempDir();
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const tLo = Date.parse('2026-12-03T10:00:00Z');
    saveAccountsSettings(dir, { syncDesktopAndCliTimeline: true });

    const { account: accB } = createAccount(
      db,
      { name: 'Pro B', externalEmail: 'b@example.com', tier: 'unknown' },
      tLo - 10 * DAY
    );
    // Anchor on default at tLo
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 70, capturedAt: tLo, resetAt: tLo + 4 * DAY }, tLo);

    // Case 1: 5h first-turn inference within <= 30m -> inferred_high -> A-level auto-apply (`source='all'` by default when syncDesktopAndCliTimeline=true)
    const tDetect1 = tLo + 40 * MIN;
    const turnK1 = tDetect1 - 18 * MIN; // 18m ago (<= 30m cap)
    insertCliTurn(db, { convId: 'conv-inf-1', tsMs: turnK1, pool: 'gemini', uncachedIn: 250_000, out: 30_000 });

    const resA = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      email: 'b@example.com',
      planTier: 'Google AI Pro',
      lastConfirmedAtMs: tLo,
      buckets: [
        {
          pool: 'gemini',
          windowType: '5h',
          remainingPct: 88.5,
          resetAt: turnK1 + 5 * HOUR,
          localResetAt: turnK1 + 5 * HOUR,
        },
      ],
      nowMs: tDetect1,
    });
    assert.equal(resA.level, 'A');
    assert.equal(resA.action, 'auto_applied');
    assert.equal(resA.step2.timeConfidence, 'inferred_high');
    assert.equal(resA.step2.tSwitch, turnK1);
    assert.equal(resA.switchEntry.source, 'all', 'A-level auto-switch defaults to both Desktop+CLI when syncDesktopAndCliTimeline=true');
    assert.equal(resA.switchEntry.origin, 'auto_email');
    assert.equal(resA.switchEntry.confidence, 'exact');
    assert.equal(resA.offerDesktopSync, false);

    const stAfterA = listAccountsState(db, tDetect1);
    assert.equal(stAfterA.activeBySource.cli, accB.id);
    assert.equal(stAfterA.activeBySource.desktop, accB.id);
    assert.equal(stAfterA.accounts.find((a) => a.id === accB.id).tier, 'pro');

    // Lossless undo rolls back BOTH cli & desktop timelines AND restores tier='unknown'
    const undoRes = undoAccountSwitch(db, resA.switchEntry.id, tDetect1 + 1000);
    assert.equal(undoRes.undone, true);
    assert.equal(undoRes.restoredAccountTier, true);
    assert.equal(undoRes.state.activeBySource.cli, DEFAULT_ACCOUNT_ID);
    assert.equal(undoRes.state.activeBySource.desktop, DEFAULT_ACCOUNT_ID);
    assert.equal(undoRes.state.accounts.find((a) => a.id === accB.id).tier, 'unknown');

    // Explicit opt-out: syncDesktopAndCliTimeline=false keeps A-level CLI-only and sets offerDesktopSync=true
    saveAccountsSettings(dir, { syncDesktopAndCliTimeline: false });
    const resACliOnly = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      email: 'b@example.com',
      planTier: 'Google AI Pro',
      lastConfirmedAtMs: tLo,
      buckets: [
        {
          pool: 'gemini',
          windowType: '5h',
          remainingPct: 88.5,
          resetAt: turnK1 + 5 * HOUR,
          localResetAt: turnK1 + 5 * HOUR,
        },
      ],
      nowMs: tDetect1 + 2000,
    });
    assert.equal(resACliOnly.switchEntry.source, 'cli');
    assert.equal(resACliOnly.offerDesktopSync, true);
    assert.equal(listAccountsState(db, tDetect1 + 2000).activeBySource.desktop, DEFAULT_ACCOUNT_ID);
    undoAccountSwitch(db, resACliOnly.switchEntry.id, tDetect1 + 3000);

    // Explicit `off` mode: keeps A-level CLI-only AND suppresses offerDesktopSync banner
    saveAccountsSettings(dir, { desktopSyncMode: 'off' });
    const resACliOff = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      email: 'b@example.com',
      planTier: 'Google AI Pro',
      lastConfirmedAtMs: tLo,
      buckets: [
        {
          pool: 'gemini',
          windowType: '5h',
          remainingPct: 88.5,
          resetAt: turnK1 + 5 * HOUR,
          localResetAt: turnK1 + 5 * HOUR,
        },
      ],
      nowMs: tDetect1 + 3500,
    });
    assert.equal(resACliOff.switchEntry.source, 'cli');
    assert.equal(resACliOff.offerDesktopSync, false);
    assert.equal(resACliOff.notice?.offerDesktopSync, false);
    undoAccountSwitch(db, resACliOff.switchEntry.id, tDetect1 + 3800);
    saveAccountsSettings(dir, { syncDesktopAndCliTimeline: true });

    // Case 2: 5h first turn > 30m ago (45m ago) -> safety cap downgrades to B-level ambiguous with 2 crisp candidates!
    const tDetect2 = tLo + 60 * MIN;
    const turnK2 = tDetect2 - 45 * MIN;
    insertCliTurn(db, { convId: 'conv-inf-2', tsMs: turnK2, pool: 'gemini', uncachedIn: 250_000, out: 30_000 });

    const resB = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      email: 'b@example.com',
      planTier: 'Google AI Pro',
      lastConfirmedAtMs: tLo,
      buckets: [
        {
          pool: 'gemini',
          windowType: '5h',
          remainingPct: 82.0,
          resetAt: turnK2 + 5 * HOUR,
          localResetAt: turnK2 + 5 * HOUR,
        },
      ],
      nowMs: tDetect2,
    });
    assert.equal(resB.level, 'B');
    assert.equal(resB.action, 'pending_created');
    assert.equal(resB.pauseAnchorWrite, true);
    assert.equal(resB.step2.timeConfidence, 'ambiguous');
    assert.equal(resB.step2.downgradedOver30m, true);
    assert.equal(resB.proposal.candidates.length, 2);
    assert.equal(resB.proposal.candidates[0].ts, turnK2);
    assert.equal(resB.proposal.candidates[1].ts, tDetect2);

    // Case 3: Fast-path <= 5m -> exact at tDetect -> A-level
    resolvePendingProposal(db, dir, { decision: 'dismiss' }, tDetect2 + 100);
    const tDetect3 = tDetect2 + 3 * MIN;
    const s2Fast = evaluateStep2(db, pricing, {
      step1: { kind: 'email_match', targetAccountId: accB.id, nonIdleBuckets: [], tolMs: 60_000 },
      lastConfirmedAtMs: tDetect2,
      nowMs: tDetect3,
    });
    assert.equal(s2Fast.timeConfidence, 'exact');
    assert.equal(s2Fast.tSwitch, tDetect3);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C4 Pending Queue & pauseAnchorWrite: singleton dedup, stronger replacement, 24h TTL expiry, and auto_quota guard', async () => {
  const dir = makeTempDir();
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const base = Date.now();

    const { account: accB } = createAccount(db, { name: 'B', externalEmail: 'b@example.com' }, base - 5 * DAY);
    addQuotaAnchor(db, { accountId: DEFAULT_ACCOUNT_ID, pool: 'gemini', windowType: '7d', remainingPct: 60, capturedAt: base - 2 * HOUR, resetAt: base + 4 * DAY }, base);

    // 1. C-level unknown jump creates singleton pending proposal
    const cBuckets = [{ pool: 'gemini', windowType: '7d', remainingPct: 85, resetAt: base + 2 * DAY }];
    const p1 = evaluateAccountSwitchDetection(db, pricing, { dataDir: dir, buckets: cBuckets, nowMs: base });
    assert.equal(p1.level, 'C');
    assert.equal(p1.action, 'pending_created');
    assert.equal(p1.pauseAnchorWrite, true);

    // 2. Identical reading does NOT spam / replace
    const p2 = evaluateAccountSwitchDetection(db, pricing, { dataDir: dir, buckets: cBuckets, nowMs: base + 5 * MIN });
    assert.equal(p2.action, 'pending_deduped');
    assert.equal(p2.proposal.id, p1.proposal.id);

    // 3. Stronger evidence (new_email) replaces singleton proposal (still C-level since unbound email)
    const p3 = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      email: 'newuser@example.com',
      planTier: 'Google AI Ultra (5x)',
      buckets: cBuckets,
      nowMs: base + 6 * MIN,
    });
    assert.equal(p3.level, 'C');
    assert.equal(p3.action, 'pending_replaced');
    assert.equal(p3.proposal.email, 'newuser@example.com');
    assert.equal(p3.proposal.suggestedTier, 'ultra_5x');

    // P1 #5: Stale proposalId confirm must reject without mutating timeline
    assert.throws(
      () => resolvePendingProposal(db, dir, { decision: 'confirm', proposalId: p1.proposal.id, accountId: accB.id }, base + 6 * MIN),
      /expired or been superseded/i
    );
    // P1 #4: Conflicting bindEmail must fail BEFORE writing switch (zero partial commits!)
    const switchesBeforeErr = listAccountsState(db, base + 6 * MIN).switches.length;
    const { account: accC } = createAccount(db, { name: 'C' }, base - 4 * DAY);
    assert.throws(
      () =>
        resolvePendingProposal(
          db,
          dir,
          { decision: 'confirm', proposalId: p3.proposal.id, accountId: accC.id, bindEmail: 'b@example.com' },
          base + 6 * MIN
        ),
      /already bound/i
    );
    assert.equal(listAccountsState(db, base + 6 * MIN).switches.length, switchesBeforeErr);

    // 4. 24h TTL auto-expiry
    assert.ok(getPendingProposal(dir, base + 6 * MIN + PENDING_PROPOSAL_TTL_MS - 1000));
    assert.equal(getPendingProposal(dir, base + 6 * MIN + PENDING_PROPOSAL_TTL_MS + 1000), null);
    assert.equal(existsSync(path.join(dir, PENDING_PROPOSAL_FILENAME)), false);

    // 5. Integration with auto_quota syncNow:
    //    When S2 jump happens, syncNow triggers on-demand PTY probe; if still C-level/B-level pending,
    //    pauseAnchorWrite prevents writing contaminated quota_anchors to Default!
    const anchorsBefore = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID }).anchors.length;
    let probeInvoked = 0;
    const mgr = createAutoQuotaManager({
      dataDir: dir,
      platform: 'linux',
      env: { PATH: '/usr/local/bin' },
      fileExistsFn: (p) => p === '/usr/local/bin/agy',
      execFileFn: async () => ({
        stdout: JSON.stringify({
          status: 'SUCCESS',
          num_turns: 0,
          quota: {
            'gemini-weekly': { remaining_fraction: 0.91, reset_in_seconds: 172800 },
          },
        }),
        stderr: '',
      }),
      ptyRunnerFn: async () => {
        probeInvoked += 1;
        return {
          ok: true,
          stdout: JSON.stringify({
            conversation_id: '',
            email: 'unregistered@example.com',
            plan_tier: 'Google AI Pro',
          }),
        };
      },
    });

    const syncRes = await mgr.syncNow(db, pricing, { enabled: true }, { trigger: 'auto' });
    assert.equal(probeInvoked, 1, 'S2 anomaly must trigger on-demand PTY probe when permitted');
    assert.equal(syncRes.code, 'pending_switch');
    assert.equal(syncRes.pauseAnchorWrite, true);
    assert.equal(syncRes.inserted.length, 0);
    assert.equal(syncRes.proposal.email, 'unregistered@example.com');
    const anchorsAfter = getQuotaStatus(db, pricing, { accountId: DEFAULT_ACCOUNT_ID }).anchors.length;
    assert.equal(anchorsAfter, anchorsBefore, 'pauseAnchorWrite must prevent contaminating quota_anchors');

    // Confirm creating new account from proposal email + tier prefill
    const confirmed = resolvePendingProposal(db, dir, {
      decision: 'confirm',
      createAccount: {
        name: 'New Pro',
        externalEmail: 'unregistered@example.com',
        tier: 'pro',
      },
      effectiveFromMs: Date.now(),
    });
    assert.equal(confirmed.resolved, true);
    assert.equal(confirmed.createdAccount.externalEmail, 'unregistered@example.com');
    assert.equal(confirmed.state.activeBySource.cli, confirmed.createdAccount.id);
    assert.equal(getPendingProposal(dir), null);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C4 HTTP routes: switch-proposals, confirm, dismiss, detect, and quota/auto/providers', async () => {
  const dir = makeTempDir();
  try {
    const rt = createLensRuntime({
      dataDir: dir,
      readOnly: false,
      autoQuotaOptions: {
        platform: 'linux',
        env: { PATH: '/usr/local/bin' },
        fileExistsFn: (p) => p === '/usr/local/bin/agy',
        execFileFn: async (_cmd, args) => {
          if (args.includes('--version')) return { stdout: '1.5.23\n', stderr: '' };
          return {
            stdout: JSON.stringify({
              status: 'SUCCESS',
              num_turns: 0,
              quota: {
                'gemini-weekly': { remaining_fraction: 0.65, reset_in_seconds: 345600 },
              },
            }),
            stderr: '',
          };
        },
        ptyRunnerFn: async () => ({
          ok: true,
          stdout: JSON.stringify({
            conversation_id: '',
            email: 'detected@example.com',
            plan_tier: 'Google AI Ultra (20x)',
          }),
        }),
      },
    });
    const routes = new Map();
    rt.registerRoutes((method, p, handler) => routes.set(`${method} ${p}`, handler));

    // Create second account so multiAccountActive=true and new_email creates a B-level proposal
    await routes.get('POST /api/accounts')({ name: 'Second' });

    const provRes = await routes.get('GET /api/quota/auto/providers')({});
    assert.equal(provRes.providers.length, 2);
    assert.ok(provRes.bridgeSnippet.command.includes('cli_identity.json'));

    const detRes = await routes.get('POST /api/accounts/detect')({});
    assert.equal(detRes.ok, true);
    assert.equal(detRes.probeOk, true);
    assert.equal(detRes.proposal.email, 'detected@example.com');
    assert.equal(detRes.proposal.suggestedTier, 'ultra_20x');

    const propsRes = await routes.get('GET /api/accounts/switch-proposals')({});
    assert.equal(propsRes.proposal.email, 'detected@example.com');
    assert.equal(propsRes.latestIdentity.email, 'detected@example.com');

    const dismissRes = await routes.get('POST /api/accounts/switch-proposals/dismiss')({});
    assert.equal(dismissRes.resolved, true);
    assert.equal(dismissRes.decision, 'dismissed');
    assert.equal((await routes.get('GET /api/accounts/switch-proposals')({})).proposal, null);

    // Re-detect and confirm into a new account
    await routes.get('POST /api/accounts/detect')({ force: true });
    const confirmRes = await routes.get('POST /api/accounts/switch-proposals/confirm')({
      createAccount: { name: 'Ultra 20x', externalEmail: 'detected@example.com', tier: 'ultra_20x' },
      effectiveFromMs: Date.now(),
    });
    assert.equal(confirmRes.resolved, true);
    assert.equal(confirmRes.state.activeBySource.cli, confirmRes.createdAccount.id);

    rt.close();

    // Read-only guard on C4 POST endpoints
    const roRt = createLensRuntime({ dataDir: dir, readOnly: true });
    const roRoutes = new Map();
    roRt.registerRoutes((method, p, handler) => roRoutes.set(`${method} ${p}`, handler));
    for (const p of [
      'POST /api/accounts/switch-proposals/confirm',
      'POST /api/accounts/switch-proposals/dismiss',
      'POST /api/accounts/detect',
    ]) {
      const blocked = await roRoutes.get(p)({});
      assert.equal(blocked.status, 403, `Expected 403 in read-only mode for ${p}`);
    }
    roRt.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C5 UI: bilingual ZH/EN i18n key parity, DOM IDs, CSP compliance, and M1 helper/API wiring', () => {
  const webRoot = path.resolve(import.meta.dirname, '../sidecars/lens_panel/web');
  const htmlSrc = readFileSync(path.join(webRoot, 'index.html'), 'utf8');
  const i18nSrc = readFileSync(path.join(webRoot, 'modules', 'i18n.js'), 'utf8');
  const appSrc = readFileSync(path.join(webRoot, 'app.js'), 'utf8');
  const setSrc = readFileSync(path.join(webRoot, 'modules', 'settings_ui.js'), 'utf8');
  const fmtSrc = readFileSync(path.join(webRoot, 'modules', 'format.js'), 'utf8');

  // 1. Load I18N dictionary in a sandboxed VM and verify full zh-CN <-> en key parity
  const sandbox = { window: {} };
  vm.runInNewContext(i18nSrc, sandbox);
  const { I18N } = sandbox.window.__AGY_LENS_MODULES__.i18n;
  assert.ok(I18N && I18N['zh-CN'] && I18N.en, 'I18N zh-CN and en dictionaries exist');

  function collectLeafKeys(obj, prefix = '') {
    const keys = [];
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        keys.push(...collectLeafKeys(v, next));
      } else {
        keys.push(next);
      }
    }
    return keys.sort();
  }

  const zhKeys = collectLeafKeys(I18N['zh-CN']);
  const enKeys = collectLeafKeys(I18N.en);
  assert.deepEqual(
    zhKeys.filter((k) => !enKeys.includes(k)),
    [],
    'Every zh-CN i18n key must exist in en'
  );
  assert.deepEqual(
    enKeys.filter((k) => !zhKeys.includes(k)),
    [],
    'Every en i18n key must exist in zh-CN'
  );

  // Check every static t('...') key referenced in app.js & settings_ui.js exists in both zh-CN and en
  const zhKeySet = new Set(zhKeys);
  const enKeySet = new Set(enKeys);
  for (const src of [appSrc, setSrc]) {
    for (const m of src.matchAll(/\bt\(\s*'([A-Za-z0-9_.-]+)'/g)) {
      const key = m[1];
      assert.ok(zhKeySet.has(key), `Missing zh-CN i18n key: ${key}`);
      assert.ok(enKeySet.has(key), `Missing en i18n key: ${key}`);
    }
  }

  // 2. Verify C5 DOM IDs exist in both index.html and app.js
  for (const domId of [
    'switch-notice-banner',
    'switch-proposal-banner',
    'switch-proposal-backdrop',
    'switch-proposal-modal',
  ]) {
    assert.ok(htmlSrc.includes(`id="${domId}"`), `index.html missing #${domId}`);
    assert.ok(appSrc.includes(domId), `app.js missing #${domId}`);
  }

  // 3. CSP compliance: no inline onclick or eval in edited UI scripts
  for (const [name, src] of [
    ['app.js', appSrc],
    ['settings_ui.js', setSrc],
    ['i18n.js', i18nSrc],
  ]) {
    assert.equal(/\bonclick\s*=/i.test(src), false, `${name} must not contain inline onclick`);
    assert.equal(/\beval\s*\(/.test(src), false, `${name} must not contain eval()`);
  }

  // 4. Verify all helper functions referenced in settings_ui.js & proposal UI are defined
  const combined = `${appSrc}\n${fmtSrc}\n${setSrc}`;
  const definedFns = new Set(
    [...combined.matchAll(/\bfunction\s+([A-Za-z0-9_$]+)\s*\(/g)].map((m) => m[1])
  );
  for (const fn of [
    'getAccountTierLabel',
    'getAccountTierTone',
    'getAccountTierOptions',
    'formatProviderCapBadges',
    'formatProviderPlatformBadge',
    'renderAutoQuotaProvidersBlock',
    'getRecentUnboundIdentity',
    'fetchAutoQuotaProviders',
    'fetchSwitchProposals',
    'renderSwitchNoticeBanner',
    'renderSwitchProposalBanner',
    'renderSwitchBanners',
    'renderSwitchProposalModal',
    'openProposalModal',
    'closeProposalModal',
    'formatDetectStep1Reason',
  ]) {
    assert.ok(definedFns.has(fn), `Expected helper function ${fn} to be defined`);
  }

  // 5. Verify C5 API endpoint wiring
  for (const endpoint of [
    '/api/accounts/settings',
    '/api/quota/auto/providers',
    '/api/accounts/detect',
    '/api/accounts/switch-proposals',
    '/api/accounts/switch-proposals/confirm',
    '/api/accounts/switch-proposals/dismiss',
    '/api/accounts/switch/undo',
    '/api/accounts/switch/sync-desktop',
    '/api/accounts/switch-notice/dismiss',
  ]) {
    assert.ok(
      appSrc.includes(endpoint) || setSrc.includes(endpoint),
      `Expected UI to wire ${endpoint}`
    );
  }
});


test('v1.17 split auto-apply switches (email vs strict dual-7d fingerprint), global-reset guard, lossless anchor undo, and onboarding set-union merge', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-v117-sw-'));
  const nowMs = Date.now();
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    ensureAccountSchema(db, nowMs);
    updateAccount(db, { id: 'default', name: 'AccA', externalEmail: 'a@example.com' }, nowMs);
    const { account: accB } = createAccount(db, { name: 'AccB', externalEmail: 'b@example.com' }, nowMs);

    const gemResetA = nowMs + 5 * 86400_000;
    const tpResetA = nowMs + 4 * 86400_000;
    const gemResetB = nowMs + 2 * 86400_000;
    const tpResetB = nowMs + 3 * 86400_000;

    // Seed active 7d cycles for A and B
    addQuotaAnchor(db, { accountId: 'default', pool: 'gemini', windowType: '7d', remainingPct: 60, capturedAt: nowMs - 2 * 60_000, resetAt: gemResetA }, nowMs - 2 * 60_000);
    addQuotaAnchor(db, { accountId: 'default', pool: '3p', windowType: '7d', remainingPct: 70, capturedAt: nowMs - 2 * 60_000, resetAt: tpResetA }, nowMs - 2 * 60_000);
    addQuotaAnchor(db, { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 80, capturedAt: nowMs - 30 * 60_000, resetAt: gemResetB }, nowMs - 30 * 60_000);
    addQuotaAnchor(db, { accountId: accB.id, pool: '3p', windowType: '7d', remainingPct: 85, capturedAt: nowMs - 30 * 60_000, resetAt: tpResetB }, nowMs - 30 * 60_000);

    const dualBucketsB = [
      { pool: 'gemini', windowType: '7d', remainingPct: 78, resetAt: gemResetB, precisionStep: 0.01 },
      { pool: '3p', windowType: '7d', remainingPct: 82, resetAt: tpResetB, precisionStep: 0.01 },
    ];

    // 1. Default settings: autoApplyFingerprintSwitch === false -> dual 7d fingerprint creates proposal, NOT auto-switch
    const detDefault = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: dualBucketsB,
      email: '',
      nowMs,
    });
    assert.equal(detDefault.level, 'B');
    assert.equal(detDefault.pauseAnchorWrite, true);

    // 2. Disable autoApplyEmailSwitch -> even email_match creates proposal!
    saveAccountsSettings(dir, { autoApplyEmailSwitch: false, autoApplyFingerprintSwitch: false });
    const detEmailOff = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: dualBucketsB,
      email: 'b@example.com',
      nowMs,
    });
    assert.equal(detEmailOff.level, 'B');
    assert.equal(detEmailOff.pauseAnchorWrite, true);

    // 3. Enable autoApplyFingerprintSwitch -> blocked if existing pending proposal carries an email
    saveAccountsSettings(dir, { autoApplyEmailSwitch: true, autoApplyFingerprintSwitch: true });
    const detBlockedByEmailProp = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: dualBucketsB,
      email: '',
      nowMs,
    });
    assert.equal(detBlockedByEmailProp.pauseAnchorWrite, true, 'fingerprint_high must not clobber stronger email proposal');

    // Clear proposal and add a recent official global reset -> fingerprint auto-apply MUST be blocked!
    resolvePendingProposal(db, dir, { decision: 'dismiss' }, nowMs);
    addQuotaGlobalReset(db, { resetAt: nowMs - 5 * 60_000, pools: ['gemini', '3p'], note: 'global' }, nowMs);
    const detBlockedByGlobalReset = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: dualBucketsB,
      email: '',
      nowMs,
    });
    assert.equal(detBlockedByGlobalReset.pauseAnchorWrite, true, 'fingerprint_high must not auto-apply near official global reset');

    // Remove global reset & clear proposal -> now strict unique non-degenerate dual-7d auto-applies cleanly!
    db.prepare('DELETE FROM quota_global_resets').run();
    resolvePendingProposal(db, dir, { decision: 'dismiss' }, nowMs);
    const detFpAuto = evaluateAccountSwitchDetection(db, pricing, {
      dataDir: dir,
      buckets: dualBucketsB,
      email: '',
      nowMs,
    });
    assert.equal(detFpAuto.level, 'A');
    assert.equal(detFpAuto.action, 'auto_applied');
    assert.equal(detFpAuto.accountId, accB.id);
    assert.equal(detFpAuto.notice?.basis, 'fingerprint_high');

    // 4. Lossless undo removes BOTH the switch AND recorded auto-created quota anchors
    const autoAnchorId = addQuotaAnchor(
      db,
      { accountId: accB.id, pool: 'gemini', windowType: '7d', remainingPct: 78, capturedAt: nowMs, resetAt: gemResetB, anchorSource: 'auto_agy_cli' },
      nowMs
    );
    assert.equal(recordSwitchUndoAnchors(db, detFpAuto.switchEntry.id, [autoAnchorId]), true);
    const undoRes = undoAccountSwitch(db, detFpAuto.switchEntry.id, nowMs + 1000);
    assert.equal(undoRes.undone, true);
    assert.deepEqual(undoRes.removedAnchorIds, [autoAnchorId]);
    assert.equal(db.prepare('SELECT 1 FROM quota_anchors WHERE id = ?').get(autoAnchorId), undefined);
    db.close();

    // 5. Onboarding seenOnboardingFeatures server-side set-union merge
    const rt = createLensRuntime({ dataDir: dir, pluginRoot: path.resolve('.'), isStandalone: true });
    try {
      const cfg1 = rt.saveConfig({ seenOnboardingFeatures: ['auto_quota_alignment'] });
      assert.deepEqual(cfg1.seenOnboardingFeatures, ['auto_quota_alignment']);
      // Stale tab sends only another ID -> union preserves both!
      const cfg2 = rt.saveConfig({ seenOnboardingFeatures: ['cloud_sync', 'local_account_switcher', 'invalid_id_ignored'] });
      assert.deepEqual(cfg2.seenOnboardingFeatures.sort(), ['auto_quota_alignment', 'cloud_sync', 'local_account_switcher']);
    } finally {
      rt.close();
    }

    // 6. Auto-switch notice dismissal persists across restarts/sessions and clears on sync-desktop / undo
    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'agy-notice-dismiss-'));
    try {
      const rt2 = createLensRuntime({ dataDir: dir2, pluginRoot: path.resolve('.'), isStandalone: true });
      const routes2 = new Map();
      rt2.registerRoutes((m, p, h) => routes2.set(`${m} ${p}`, h));
      try {
        // Create second account & trigger an auto-switch notice (cli-only via prompt mode)
        await routes2.get('POST /api/accounts/settings')({ desktopSyncMode: 'prompt', autoApplyEmailSwitch: true });
        await routes2.get('POST /api/accounts/update')({ id: 'default', name: 'AccA', externalEmail: 'a@example.com' });
        await routes2.get('POST /api/accounts')({ name: 'AccB', externalEmail: 'b@example.com' });
        const { db: db2 } = openTelemetryCacheDb(dir2);
        const pricing2 = loadPricingState(dir2);
        const detN1 = evaluateAccountSwitchDetection(db2, pricing2, {
          dataDir: dir2,
          buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 80, resetAt: nowMs + 5 * 86400_000 }],
          email: 'b@example.com',
          wizardCompletedAtMs: nowMs,
          nowMs,
        });
        db2.close();
        assert.equal(detN1.level, 'A');
        assert.ok(detN1.notice?.switchId > 0);

        // Wrong switchId must NOT clear the active notice
        const wrongDismiss = await routes2.get('POST /api/accounts/switch-notice/dismiss')({
          switchId: detN1.notice.switchId + 999,
        });
        assert.equal(wrongDismiss.cleared, false);
        assert.equal((await routes2.get('GET /api/accounts/switch-proposals')({})).notice?.switchId, detN1.notice.switchId);

        // Exact switchId dismiss clears persistently on disk
        const okDismiss = await routes2.get('POST /api/accounts/switch-notice/dismiss')({
          switchId: detN1.notice.switchId,
        });
        assert.equal(okDismiss.cleared, true);
        assert.equal((await routes2.get('GET /api/accounts/switch-proposals')({})).notice, null);

        // Another auto-switch notice -> sync-desktop must also clear it persistently
        const { db: db3 } = openTelemetryCacheDb(dir2);
        const detN2 = evaluateAccountSwitchDetection(db3, pricing2, {
          dataDir: dir2,
          buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 75, resetAt: nowMs + 5 * 86400_000 }],
          email: 'a@example.com',
          wizardCompletedAtMs: nowMs + 60_000,
          nowMs: nowMs + 60_000,
        });
        db3.close();
        assert.equal(detN2.level, 'A');
        assert.equal((await routes2.get('GET /api/accounts/switch-proposals')({})).notice?.switchId, detN2.notice.switchId);
        await routes2.get('POST /api/accounts/switch/sync-desktop')({ switchId: detN2.notice.switchId });
        assert.equal((await routes2.get('GET /api/accounts/switch-proposals')({})).notice, null);

        // 7. watcherEventAtMs auto-applies cleanly even across >5m idle gap, and creating a new proposal clears any stale prior notice
        const { db: db4 } = openTelemetryCacheDb(dir2);
        const detWatch = evaluateAccountSwitchDetection(db4, pricing2, {
          dataDir: dir2,
          buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 70, resetAt: nowMs + 5 * 86400_000 }],
          email: 'b@example.com',
          watcherEventAtMs: nowMs + 12 * 60_000,
          nowMs: nowMs + 12 * 60_000 + 8_000,
        });
        assert.equal(detWatch.level, 'A');
        assert.equal(detWatch.step2.method, 'watcher_event');
        assert.equal(detWatch.notice?.method, 'watcher_event');
        assert.equal((await routes2.get('GET /api/accounts/switch-proposals')({})).notice?.switchId, detWatch.notice.switchId);

        // Now trigger a new B/C proposal (e.g. new unknown email) -> stale prior notice MUST be cleared!
        const detNewProp = evaluateAccountSwitchDetection(db4, pricing2, {
          dataDir: dir2,
          buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 60, resetAt: nowMs + 6 * 86400_000 }],
          email: 'brandnew@example.com',
          nowMs: nowMs + 15 * 60_000,
        });
        db4.close();
        assert.equal(detNewProp.level, 'C');
        assert.equal(detNewProp.notice, null);
        const afterProp = await routes2.get('GET /api/accounts/switch-proposals')({});
        assert.ok(afterProp.proposal?.id);
        assert.equal(afterProp.notice, null, 'new proposal must clear stale prior auto-switch notice');

        // Verify read-only guard on switch-notice/dismiss
        const roRt = createLensRuntime({ dataDir: dir2, pluginRoot: path.resolve('.'), isStandalone: true, readOnly: true });
        const roRoutes = new Map();
        roRt.registerRoutes((m, p, h) => roRoutes.set(`${m} ${p}`, h));
        try {
          const roRes = await roRoutes.get('POST /api/accounts/switch-notice/dismiss')({ switchId: 1 });
          assert.equal(roRes.status, 403);
        } finally {
          roRt.close();
        }
      } finally {
        rt2.close();
      }
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
