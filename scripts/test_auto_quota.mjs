import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import { addQuotaAnchor, getQuotaStatus } from '../sidecars/lens_panel/lib/quota.mjs';
import { createAccount, addAccountSwitch, saveAccountsSettings } from '../sidecars/lens_panel/lib/accounts.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';
import {
  DEFAULT_AUTO_QUOTA_CONFIG,
  sanitizeAutoQuotaConfig,
  resolveAgyCliPath,
  getInstallGuidance,
  installAgyCli,
  fetchAgyLoginStatusEmail,
  fetchAgyUsageRaw,
  parseAgyUsageOutput,
  isIdleFullBucket,
  listAutoQuotaProviders,
  evaluateAutoQuotaGate,
  applyParsedQuotaBuckets,
  createAutoQuotaManager,
  parseStatuslineIdentityPayload,
  readStatuslineBridgeSnapshot,
  getStatuslineBridgeSnippet,
  buildScriptPtyCommandArgs,
  quoteWinArg,
  buildWindowsConPtyCommandLine,
  probeIdentityOnDemand,
  getLatestIdentitySnapshot,
} from '../sidecars/lens_panel/lib/auto_quota.mjs';

function makeTempDataDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'agy-lens-aq-test-'));
}

let nextStepIdx = 1;
function insertSyntheticTurn(db, { convId = 'conv-1', completedAtMs, inputTokens = 100000, outputTokens = 20000, cacheReadTokens = 0, pool = 'gemini', model = 'gemini-4-neon', source = 'cli' }) {
  const stepIdx = nextStepIdx++;
  db.prepare(
    `INSERT INTO turns (
       conversation_id, step_idx, source, created_at_ms, completed_at_ms, ttft_ms, gen_ms,
       raw_model_id, canonical_model_id, display_name, pool,
       uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
     ) VALUES (?, ?, ?, ?, ?, 300, 900, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
  ).run(
    convId,
    stepIdx,
    source,
    completedAtMs - 1200,
    completedAtMs,
    model,
    model,
    model,
    pool,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    outputTokens
  );
}

test('sanitizeAutoQuotaConfig clamps ranges and defaults to disabled with 30m cooldown and split pool spend', () => {
  const def = sanitizeAutoQuotaConfig();
  assert.equal(def.enabled, false);
  assert.equal(def.provider, 'agy_cli');
  assert.equal(def.intervalMinutes, 30);
  assert.equal(def.minTurns, 5);
  assert.equal(def.minSpendUsd, 3.0);
  assert.equal(def.minSpendUsd3p, 0.5);
  assert.equal(def.include5h, true);
  assert.equal(def.loginWatcherEnabled, false);
  assert.equal(def.externalSnapshotEnabled, false);

  const clamped = sanitizeAutoQuotaConfig(def, {
    enabled: true,
    intervalMinutes: 1,
    minTurns: -10,
    minSpendUsd: 25000,
    minSpendUsd3p: -2,
    include5h: false,
    loginWatcherEnabled: true,
    externalSnapshotEnabled: true,
    accountMode: 'fixed',
    accountId: 'acc_123',
  });
  assert.equal(clamped.enabled, true);
  assert.equal(clamped.intervalMinutes, 5);
  assert.equal(clamped.minTurns, 0);
  assert.equal(clamped.minSpendUsd, 10000);
  assert.equal(clamped.minSpendUsd3p, 0);
  assert.equal(clamped.include5h, false);
  assert.equal(clamped.loginWatcherEnabled, true);
  assert.equal(clamped.externalSnapshotEnabled, true);
  assert.equal(clamped.accountMode, 'fixed');
  assert.equal(clamped.accountId, 'acc_123');
});

test('resolveAgyCliPath supports Linux/macOS/Windows PATH, fallback dirs, and custom path', () => {
  // 1. POSIX PATH lookup
  const linuxFiles = new Set(['/home/user/.local/bin/agy']);
  const r1 = resolveAgyCliPath({
    platform: 'linux',
    env: { PATH: '/usr/bin:/home/user/.local/bin' },
    homeDir: '/home/user',
    fileExistsFn: (p) => linuxFiles.has(p),
  });
  assert.equal(r1, '/home/user/.local/bin/agy');

  // 2. macOS fallback when GUI launches with minimal PATH
  const macFiles = new Set(['/opt/homebrew/bin/agy']);
  const r2 = resolveAgyCliPath({
    platform: 'darwin',
    env: { PATH: '/usr/bin:/bin' },
    homeDir: '/Users/alice',
    fileExistsFn: (p) => macFiles.has(p),
  });
  assert.equal(r2, '/opt/homebrew/bin/agy');

  // 3. Windows .exe/.cmd lookup with semicolon PATH and fallbacks (including %LOCALAPPDATA%\agy\bin\agy.exe)
  const winOfficialBin = new Set(['C:\\Users\\bob\\AppData\\Local\\agy\\bin\\agy.exe']);
  const r3a = resolveAgyCliPath({
    platform: 'win32',
    env: {
      PATH: 'C:\\Windows\\System32',
      LOCALAPPDATA: 'C:\\Users\\bob\\AppData\\Local',
      PATHEXT: '.EXE;.CMD;.BAT',
    },
    homeDir: 'C:\\Users\\bob',
    fileExistsFn: (p) => winOfficialBin.has(p),
  });
  assert.equal(r3a, 'C:\\Users\\bob\\AppData\\Local\\agy\\bin\\agy.exe');

  const winFiles = new Set(['C:\\Users\\bob\\AppData\\Local\\Programs\\Antigravity\\agy.exe']);
  const r3 = resolveAgyCliPath({
    platform: 'win32',
    env: {
      PATH: 'C:\\Windows\\System32',
      LOCALAPPDATA: 'C:\\Users\\bob\\AppData\\Local',
      PATHEXT: '.EXE;.CMD;.BAT',
    },
    homeDir: 'C:\\Users\\bob',
    fileExistsFn: (p) => winFiles.has(p),
  });
  assert.equal(r3, 'C:\\Users\\bob\\AppData\\Local\\Programs\\Antigravity\\agy.exe');

  // 4. Custom path takes top priority
  const r4 = resolveAgyCliPath({
    cliPath: '/custom/bin/agy',
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    fileExistsFn: (p) => p === '/custom/bin/agy',
  });
  assert.equal(r4, '/custom/bin/agy');

  // 5. OS-aware install guidance
  assert.match(getInstallGuidance('win32').command, /install\.ps1/);
  assert.equal(getInstallGuidance('win32').shellLabel, 'PowerShell');
  assert.match(getInstallGuidance('linux').command, /install\.sh/);
  assert.equal(getInstallGuidance('darwin').shellLabel, 'Terminal');
});

test('parseAgyUsageOutput parses official JSON, keyed map, tabular text, TUI text, and rejects LLM turns', () => {
  const nowMs = Date.parse('2026-11-27T08:00:00Z');

  // Layer 1: official JSON schema (observed on agy 1.5.18)
  const officialJson = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        email: 'alice@example.com',
        groups: [
          {
            id: 'gemini',
            name: 'Gemini',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.6823567, reset_time: '2026-12-03T07:39:04Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: '2026-11-27T12:30:00Z' },
            ],
          },
          {
            id: '3p',
            name: 'Claude & GPT',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.92814, reset_time: '2026-12-03T08:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: null },
            ],
          },
        ],
      },
    },
  });
  const p1 = parseAgyUsageOutput(officialJson, '', nowMs);
  assert.equal(p1.ok, true);
  assert.equal(p1.layer, 'json');
  assert.equal(p1.email, 'alice@example.com');
  assert.equal(p1.buckets.length, 4);
  const g7 = p1.buckets.find((b) => b.pool === 'gemini' && b.windowType === '7d');
  assert.equal(g7.remainingPct, 68.24);
  assert.equal(g7.precisionStep, 0.01);
  assert.equal(g7.resetAt, Date.parse('2026-12-03T07:39:04Z'));
  assert.equal(g7.resetPrecisionMs, 1000);
  const g5 = p1.buckets.find((b) => b.pool === 'gemini' && b.windowType === '5h');
  assert.equal(g5.remainingPct, 85);
  assert.equal(g5.precisionStep, 0.01);

  // Layer 1 variant: keyed quota map
  const mapJson = JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    quota: {
      'gemini-weekly': { remaining_fraction: 0.5, reset_time: '2026-12-02T08:00:00Z' },
      'claude-weekly': { remaining_pct: 91.5, reset_time: '2026-12-02T09:00:00Z' },
    },
  });
  const p2 = parseAgyUsageOutput(mapJson, '', nowMs);
  assert.equal(p2.ok, true);
  assert.equal(p2.buckets.length, 2);
  assert.equal(p2.buckets.find((b) => b.pool === '3p').remainingPct, 91.5);

  // Layer 2: response tabular fallback
  const tabularJson = JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    response: [
      'Model Group   Window   Remaining   Resets',
      'Gemini        weekly   76.7%       in 5d 23h 14m',
      'Claude/GPT    weekly   98.1%       in 5d 21h 8m',
    ].join('\n'),
  });
  const p3 = parseAgyUsageOutput(tabularJson, '', nowMs);
  assert.equal(p3.ok, true);
  assert.equal(p3.layer, 'json_response_text');
  assert.equal(p3.buckets.length, 2);
  assert.equal(p3.buckets.find((b) => b.pool === 'gemini').remainingPct, 76.7);
  assert.equal(p3.buckets.find((b) => b.pool === 'gemini').precisionStep, 0.1);

  // Layer 2: TUI block text fallback (e.g. user-copied `/usage` text)
  const tuiText = `
Models & Quota
  Account: jerry@example.com

GEMINI MODELS
  Weekly Limit Remaining
    [████████████░░░░] 76.7%
    Refreshes in 5d 23h 14m

CLAUDE AND GPT MODELS
  Weekly Limit Remaining
    [███████████████░] 98.1%
    Refreshes in 5d 21h 8m
`;
  const p4 = parseAgyUsageOutput(tuiText, '', nowMs);
  assert.equal(p4.ok, true);
  assert.equal(p4.email, 'jerry@example.com');
  assert.equal(p4.buckets.length, 2);
  assert.equal(p4.buckets.find((b) => b.pool === 'gemini').remainingPct, 76.7);
  assert.equal(p4.buckets.find((b) => b.pool === '3p').remainingPct, 98.1);

  // Safety guard: reject LLM turn if num_turns > 0
  const llmTurn = JSON.stringify({
    status: 'SUCCESS',
    num_turns: 1,
    response: 'Gemini weekly 80%',
  });
  const p5 = parseAgyUsageOutput(llmTurn, '', nowMs);
  assert.equal(p5.ok, false);
  assert.equal(p5.layer, 'rejected_turn');
});

test('fetchAgyUsageRaw retries once without ALL_PROXY on proxy EOF error', async () => {
  let calls = 0;
  const seenEnvs = [];
  const res = await fetchAgyUsageRaw({
    cliPath: '/usr/local/bin/agy',
    platform: 'linux',
    env: {
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5h://127.0.0.1:7891',
    },
    fileExistsFn: () => true,
    execFileFn: async (_cmd, _args, opts) => {
      calls += 1;
      seenEnvs.push({ all: opts.env.ALL_PROXY, https: opts.env.HTTPS_PROXY });
      if (calls === 1) {
        const err = new Error('EOF');
        err.stderr = 'Get "https://www.googleapis.com/oauth2/v2/userinfo": EOF';
        throw err;
      }
      return { stdout: '{"status":"SUCCESS","num_turns":0}', stderr: '' };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(calls, 2);
  assert.equal(seenEnvs[0].all, 'socks5h://127.0.0.1:7891');
  assert.equal(seenEnvs[1].all, undefined);
  assert.equal(seenEnvs[1].https, 'http://127.0.0.1:7890');
});

test('evaluateAutoQuotaGate enforces strict AND (cooldown + minTurns + minSpendUsd) and near-switch skip', () => {
  const dir = makeTempDataDir();
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const nowMs = Date.parse('2026-11-27T12:00:00Z');
    const lastSyncAt = nowMs - 3 * 3600_000; // 3h ago (> 2h cooldown)
    const cfg = sanitizeAutoQuotaConfig(DEFAULT_AUTO_QUOTA_CONFIG, {
      enabled: true,
      intervalMinutes: 120,
      minTurns: 20,
      minSpendUsd: 3.0,
    });

    // 1. 0 turns -> below_min_turns
    const g0 = evaluateAutoQuotaGate(db, pricing, cfg, { lastSyncAt }, nowMs);
    assert.equal(g0.eligible, false);
    assert.equal(g0.reason, 'below_min_turns');

    // 2. 20 tiny turns (< $3) -> below_min_spend
    for (let i = 0; i < 20; i++) {
      insertSyntheticTurn(db, {
        completedAtMs: lastSyncAt + (i + 1) * 60_000,
        inputTokens: 1000,
        outputTokens: 200,
      });
    }
    const g1 = evaluateAutoQuotaGate(db, pricing, cfg, { lastSyncAt }, nowMs);
    assert.equal(g1.eligible, false);
    assert.equal(g1.newTurns, 20);
    assert.equal(g1.reason, 'below_min_spend');

    // 3. Add spend pushing total >= $3 -> eligible!
    insertSyntheticTurn(db, {
      completedAtMs: nowMs - 10_000,
      inputTokens: 800000,
      outputTokens: 300000,
    });
    const g2 = evaluateAutoQuotaGate(db, pricing, cfg, { lastSyncAt }, nowMs);
    assert.equal(g2.eligible, true);
    assert.equal(g2.reason, 'eligible');
    assert.ok(g2.newSpendUsd >= 3.0);

    // 4. Inside cooldown -> blocked even with high spend
    const g3 = evaluateAutoQuotaGate(db, pricing, cfg, { lastSyncAt: nowMs - 30 * 60_000 }, nowMs);
    assert.equal(g3.eligible, false);
    assert.equal(g3.reason, 'cooldown');

    // 5. Multi-account near-switch (+/-5m) -> near_switch skip
    const acc2 = createAccount(db, { name: 'Alt' }, nowMs - 600_000);
    const acc2Id = acc2.account?.id || acc2.id;
    addAccountSwitch(db, { source: 'cli', accountId: acc2Id, effectiveFromMs: nowMs - 2 * 60_000 }, nowMs);
    const g4 = evaluateAutoQuotaGate(db, pricing, cfg, { lastSyncAt }, nowMs);
    assert.equal(g4.eligible, false);
    assert.equal(g4.reason, 'near_switch');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyParsedQuotaBuckets records 7d only by default, protects precision, deduplicates zero-delta, and preserves manual reset priority', () => {
  const dir = makeTempDataDir();
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const t0 = Date.parse('2026-11-27T08:00:00Z');
    const resetIso = Date.parse('2026-12-03T07:39:04Z');

    // Seed manual anchor with explicit 1s precision reset
    const manualReset = Date.parse('2026-12-03T07:40:00Z');
    addQuotaAnchor(
      db,
      {
        pool: 'gemini',
        windowType: '7d',
        remainingPct: 75.0,
        rawInput: '75.00',
        capturedAt: t0 - 3600_000,
        resetAt: manualReset,
        resetPrecisionMs: 1000,
        note: 'manual seed',
      },
      t0 - 3600_000
    );

    const parsed = {
      ok: true,
      email: '',
      buckets: [
        { pool: 'gemini', windowType: '7d', remainingPct: 68.24, precisionStep: 0.01, resetAt: resetIso, resetPrecisionMs: 1000 },
        { pool: 'gemini', windowType: '5h', remainingPct: 81.5, precisionStep: 0.01, resetAt: t0 + 3 * 3600_000, resetPrecisionMs: 1000 },
        { pool: '3p', windowType: '7d', remainingPct: 92.81, precisionStep: 0.01, resetAt: resetIso, resetPrecisionMs: 1000 },
      ],
    };

    // Explicit include5h=false inserts only 7d buckets
    const res1 = applyParsedQuotaBuckets(db, pricing, { enabled: true, include5h: false }, parsed, { nowMs: t0 });
    assert.equal(res1.inserted.length, 2);
    assert.ok(res1.inserted.every((x) => x.windowType === '7d'));

    // Default include5h=true records active 5h bucket but skips idle 100% 5h bucket without resetAt
    const parsedWith5h = {
      ok: true,
      email: '',
      buckets: [
        ...parsed.buckets,
        { pool: '3p', windowType: '5h', remainingPct: 100, precisionStep: 0.01, resetAt: null, resetPrecisionMs: null },
      ],
    };
    const res5h = applyParsedQuotaBuckets(db, pricing, { enabled: true }, parsedWith5h, { nowMs: t0 + 500 });
    assert.equal(res5h.inserted.length, 1);
    assert.equal(res5h.inserted[0].pool, 'gemini');
    assert.equal(res5h.inserted[0].windowType, '5h');
    assert.ok(res5h.skipped.some((s) => s.pool === '3p' && s.windowType === '5h' && s.reason === 'idle_5h_full'));

    // Check anchorSource and manual reset priority at equal precision (1000ms)
    const status = getQuotaStatus(db, pricing, {}, t0 + 1000);
    const gSum = status.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(gSum.cycleResetAt, manualReset);
    assert.equal(gSum.latestAnchor.anchorSource, 'auto_agy_cli');
    assert.equal(gSum.latestAnchor.precisionStep, 0.01);

    // Zero-delta repeat skips both buckets
    const res2 = applyParsedQuotaBuckets(db, pricing, { enabled: true, include5h: false }, parsed, { nowMs: t0 + 60_000 });
    assert.equal(res2.inserted.length, 0);
    assert.equal(res2.skipped.filter((s) => s.reason === 'unchanged').length, 2);

    // Coarse integer (1.0%) auto bucket must NOT pollute 0.01% cycle
    const coarseParsed = {
      ok: true,
      email: '',
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 64, precisionStep: 1, resetAt: resetIso, resetPrecisionMs: 60_000 }],
    };
    const res3 = applyParsedQuotaBuckets(db, pricing, { enabled: true }, coarseParsed, { nowMs: t0 + 120_000 });
    assert.equal(res3.inserted.length, 0);
    assert.equal(res3.skipped[0].reason, 'coarse_precision_guard');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP routes serve auto-quota status, probe, sync and enforce read-only guard', async () => {
  const dir = makeTempDataDir();
  const mockExec = async (_cmd, args) => {
    if (args.includes('--version')) {
      return { stdout: '1.5.18\n', stderr: '' };
    }
    return {
      stdout: JSON.stringify({
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                id: 'gemini',
                buckets: [
                  { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.7123, reset_time: new Date(Date.now() + 4 * 86400_000).toISOString() },
                ],
              },
            ],
          },
        },
      }),
      stderr: '',
    };
  };

  try {
    // 1. Writable runtime
    const rt = createLensRuntime({
      dataDir: dir,
      readOnly: false,
      autoQuotaOptions: {
        platform: 'linux',
        env: { PATH: '/usr/local/bin' },
        fileExistsFn: (p) => p === '/usr/local/bin/agy',
        execFileFn: mockExec,
      },
    });
    const routes = new Map();
    rt.registerRoutes((method, p, handler) => routes.set(`${method} ${p}`, handler));

    // Status when disabled must NOT spawn CLI probe
    const stDisabled = await routes.get('GET /api/auto-quota/status')({});
    assert.equal(stDisabled.config.enabled, false);
    assert.equal(stDisabled.cli, null);

    // Explicit probe returns CLI version
    const st = await routes.get('POST /api/auto-quota/probe')({});
    assert.equal(st.cli.installed, true);
    assert.equal(st.cli.version, '1.5.18');

    const syncRes = await routes.get('POST /api/auto-quota/sync')({});
    assert.equal(syncRes.syncResult.ok, true);
    assert.equal(syncRes.syncResult.inserted.length, 1);
    assert.equal(syncRes.syncResult.inserted[0].remainingPct, 71.23);
    assert.equal(syncRes.autoQuota.lastStatus, 'synced');
    rt.close();

    // 2. Read-only runtime blocks POST /api/auto-quota/sync and /probe with 403
    const roRt = createLensRuntime({
      dataDir: dir,
      readOnly: true,
      autoQuotaOptions: {
        platform: 'linux',
        env: { PATH: '/usr/local/bin' },
        fileExistsFn: (p) => p === '/usr/local/bin/agy',
        execFileFn: mockExec,
      },
    });
    const roRoutes = new Map();
    roRt.registerRoutes((method, p, handler) => roRoutes.set(`${method} ${p}`, handler));
    const blockedSync = await roRoutes.get('POST /api/auto-quota/sync')({});
    assert.equal(blockedSync.status, 403);
    const blockedProbe = await roRoutes.get('POST /api/auto-quota/probe')({});
    assert.equal(blockedProbe.status, 403);
    roRt.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateAutoQuotaGate isolates per-account cooldown across account switches', () => {
  const dir = makeTempDataDir();
  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const t0 = Date.UTC(2026, 10, 29, 14, 0, 0);

    const { account: accB } = createAccount(db, { name: 'Account B' }, t0 - 3600_000);
    // Switch CLI to Account B 15 minutes ago (outside +/-5m near-switch band)
    addAccountSwitch(db, { source: 'cli', accountId: accB.id, effectiveFromMs: t0 - 15 * 60_000 }, t0 - 15 * 60_000);

    // Insert enough turns & spend on Account B since the switch
    for (let i = 0; i < 6; i++) {
      insertSyntheticTurn(db, {
        convId: 'conv-acc-b',
        completedAtMs: t0 - (10 - i) * 60_000,
        inputTokens: 200000,
        outputTokens: 60000,
        model: 'gemini-4-neon',
        source: 'cli',
      });
    }

    const cfg = { enabled: true, intervalMinutes: 120, minTurns: 5, minSpendUsd: 1, accountMode: 'timeline' };

    // Account 'default' synced 10m ago — Account B must NOT inherit default's 2h cooldown
    const gateB = evaluateAutoQuotaGate(
      db,
      pricing,
      cfg,
      {
        lastSyncAt: t0 - 10 * 60_000,
        lastAccountId: 'default',
        lastSyncAtByAccount: { default: t0 - 10 * 60_000 },
      },
      t0
    );
    assert.equal(gateB.targetAccountId, accB.id);
    assert.equal(gateB.cooldownRemainingMs, 0);
    assert.equal(gateB.eligible, true);
    assert.equal(gateB.reason, 'eligible');

    // Legacy state (no lastSyncAtByAccount map, only lastSyncAt + lastAccountId='default') also isolates Account B
    const gateBLegacy = evaluateAutoQuotaGate(
      db,
      pricing,
      cfg,
      { lastSyncAt: t0 - 10 * 60_000, lastAccountId: 'default' },
      t0
    );
    assert.equal(gateBLegacy.cooldownRemainingMs, 0);
    assert.equal(gateBLegacy.eligible, true);

    // Pre-v1.10.0 legacy state with ONLY lastSyncAt (no lastAccountId at all) must NOT leak default's cooldown to Account B
    const gateBLegacyNoId = evaluateAutoQuotaGate(
      db,
      pricing,
      cfg,
      { lastSyncAt: t0 - 10 * 60_000 },
      t0
    );
    assert.equal(gateBLegacyNoId.cooldownRemainingMs, 0);
    assert.equal(gateBLegacyNoId.eligible, true);

    // Desktop-only switch near t0 must NOT shift CLI targetAccountId or trigger near_switch
    addAccountSwitch(db, { source: 'desktop', accountId: 'default', effectiveFromMs: t0 - 60_000 }, t0 - 60_000);
    const gateDesktopSwitch = evaluateAutoQuotaGate(
      db,
      pricing,
      cfg,
      { lastSyncAt: t0 - 10 * 60_000, lastAccountId: 'default' },
      t0
    );
    assert.equal(gateDesktopSwitch.targetAccountId, accB.id);
    assert.equal(gateDesktopSwitch.blockedByNearSwitch, false);
    assert.equal(gateDesktopSwitch.eligible, true);

    // Switching CLI back to 'default' (which synced 4h ago while accB synced 10m ago) uses default's own cooldown
    addAccountSwitch(db, { source: 'cli', accountId: 'default', effectiveFromMs: t0 - 8 * 60_000 }, t0 - 8 * 60_000);
    for (let i = 0; i < 6; i++) {
      insertSyntheticTurn(db, {
        convId: 'conv-back-default',
        completedAtMs: t0 - (7 - i) * 60_000,
        inputTokens: 200000,
        outputTokens: 60000,
        model: 'gemini-4-neon',
        source: 'cli',
      });
    }
    const gateBackDefault = evaluateAutoQuotaGate(
      db,
      pricing,
      cfg,
      {
        lastSyncAt: t0 - 10 * 60_000,
        lastAccountId: accB.id,
        lastSyncAtByAccount: { default: t0 - 4 * 3600_000, [accB.id]: t0 - 10 * 60_000 },
      },
      t0
    );
    assert.equal(gateBackDefault.targetAccountId, 'default');
    assert.equal(gateBackDefault.cooldownRemainingMs, 0);
    assert.equal(gateBackDefault.eligible, true);

    // Pre-v1.10.0 legacy state with ONLY lastSyncAt DOES still enforce cooldown for 'default' itself
    const gateDefaultLegacyNoId = evaluateAutoQuotaGate(
      db,
      pricing,
      cfg,
      { lastSyncAt: t0 - 10 * 60_000 },
      t0
    );
    assert.equal(gateDefaultLegacyNoId.targetAccountId, 'default');
    assert.equal(gateDefaultLegacyNoId.eligible, false);
    assert.equal(gateDefaultLegacyNoId.reason, 'cooldown');

    // Switch back to Account B for remaining assertions
    addAccountSwitch(db, { source: 'cli', accountId: accB.id, effectiveFromMs: t0 - 6 * 60_000 }, t0 - 6 * 60_000);

    // Once Account B itself syncs, Account B IS subject to its own 2h cooldown
    const gateBCooldown = evaluateAutoQuotaGate(
      db,
      pricing,
      cfg,
      {
        lastSyncAt: t0 - 10 * 60_000,
        lastAccountId: accB.id,
        lastSyncAtByAccount: { default: t0 - 30 * 60_000, [accB.id]: t0 - 10 * 60_000 },
      },
      t0
    );
    assert.equal(gateBCooldown.eligible, false);
    assert.equal(gateBCooldown.reason, 'cooldown');
    assert.ok(gateBCooldown.cooldownRemainingMs > 100 * 60_000);

    // Consecutive CLI errors still enforce global backoff across accounts
    const gateBackoff = evaluateAutoQuotaGate(
      db,
      pricing,
      cfg,
      {
        lastAttemptAt: t0 - 10 * 60_000,
        consecutiveFailures: 1,
        lastSyncAt: t0 - 10 * 60_000,
        lastAccountId: 'default',
      },
      t0
    );
    assert.equal(gateBackoff.eligible, false);
    assert.equal(gateBackoff.reason, 'backoff');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual POST /api/auto-quota/sync follows active CLI switch timeline & fixed binding instead of viewed account', async () => {
  const dir = makeTempDataDir();
  let mockRemaining = 0.8123;
  const mockExec = async (_cmd, args) => {
    if (args.includes('--version')) {
      return { stdout: '1.5.20\n', stderr: '' };
    }
    return {
      stdout: JSON.stringify({
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                id: 'gemini',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    window: 'weekly',
                    remaining_fraction: mockRemaining,
                    reset_time: new Date(Date.now() + 5 * 86400_000).toISOString(),
                  },
                ],
              },
            ],
          },
        },
      }),
      stderr: '',
    };
  };

  try {
    const rt = createLensRuntime({
      dataDir: dir,
      readOnly: false,
      autoQuotaOptions: {
        platform: 'linux',
        env: { PATH: '/usr/local/bin' },
        fileExistsFn: (p) => p === '/usr/local/bin/agy',
        execFileFn: mockExec,
      },
    });
    const routes = new Map();
    rt.registerRoutes((method, p, handler) => routes.set(`${method} ${p}`, handler));

    // Create Account B and switch CLI to Account B right now (inside +/-5m near-switch band)
    const accRes = await routes.get('POST /api/accounts')({ name: 'Account B' });
    const accBId = accRes.account.id;
    await routes.get('POST /api/accounts/switch')({
      accountId: accBId,
      source: 'cli',
      effectiveFromMs: Date.now() - 30_000,
    });
    await routes.get('POST /api/config')({
      autoQuota: { enabled: true, accountMode: 'timeline', accountId: '' },
    });

    // User is currently VIEWING 'default', clicks manual Sync Now (frontend omits accountId, passes viewAccountId='default')
    const sync1 = await routes.get('POST /api/auto-quota/sync')({
      viewAccountId: 'default',
    });
    assert.equal(sync1.syncResult.ok, true);
    assert.equal(sync1.syncResult.accountId, accBId, 'manual sync must write to active CLI account B, not viewed default');
    assert.equal(sync1.syncResult.matchedBy, 'timeline');
    assert.equal(sync1.syncResult.inserted.length, 1);
    assert.equal(sync1.autoQuota.lastAccountId, accBId);
    assert.ok(Number(sync1.autoQuota.lastSyncAtByAccount[accBId]) > 0);
    // Returned quota view stays on 'default' with zero leaked anchors
    assert.equal(sync1.quota.accountId, 'default');
    assert.equal(sync1.quota.anchors.length, 0);

    // Verify Account B actually owns the anchor
    const qB = await routes.get('GET /api/quota/anchors')({ account: accBId });
    assert.equal(qB.anchors.length, 1);
    assert.equal(qB.anchors[0].remainingPct, 81.23);

    // Fixed mode: bind CLI to 'default', view Account B -> must write to 'default'
    mockRemaining = 0.6543;
    await routes.get('POST /api/config')({
      autoQuota: { enabled: true, accountMode: 'fixed', accountId: 'default' },
    });
    const sync2 = await routes.get('POST /api/auto-quota/sync')({
      viewAccountId: accBId,
    });
    assert.equal(sync2.syncResult.ok, true);
    assert.equal(sync2.syncResult.accountId, 'default', 'fixed binding must write to default even when viewing B');
    assert.equal(sync2.syncResult.matchedBy, 'fixed');
    assert.equal(sync2.syncResult.inserted.length, 1);
    assert.ok(Number(sync2.autoQuota.lastSyncAtByAccount.default) > 0);
    assert.ok(Number(sync2.autoQuota.lastSyncAtByAccount[accBId]) > 0);

    // Merge Account B -> Account C (3-account merge): fixed binding & auto_quota_state migrate from B -> C
    const accCRes = await routes.get('POST /api/accounts')({ name: 'Account C' });
    const accCId = accCRes.account.id;
    await routes.get('POST /api/config')({
      autoQuota: { enabled: true, accountMode: 'fixed', accountId: accBId },
    });
    const syncB = await routes.get('POST /api/auto-quota/sync')({ viewAccountId: 'all' });
    assert.equal(syncB.syncResult.accountId, accBId);
    assert.equal(syncB.autoQuota.lastAccountId, accBId);

    const mergeBC = await routes.get('POST /api/accounts/merge')({
      fromId: accBId,
      toId: accCId,
      anchorAction: 'reassign',
    });
    assert.equal(mergeBC.config.config.autoQuota.accountMode, 'fixed');
    assert.equal(mergeBC.config.config.autoQuota.accountId, accCId);
    const stAfterBC = await routes.get('GET /api/auto-quota/status')({});
    assert.equal(stAfterBC.lastAccountId, accCId);
    assert.equal(stAfterBC.lastSyncAtByAccount[accBId], undefined);
    assert.ok(Number(stAfterBC.lastSyncAtByAccount[accCId]) > 0);

    // Merge Account C -> default (drops to single-account mode): fixed binding resets cleanly to timeline
    const mergeCDef = await routes.get('POST /api/accounts/merge')({
      fromId: accCId,
      toId: 'default',
      anchorAction: 'reassign',
    });
    assert.equal(mergeCDef.config.config.autoQuota.accountMode, 'timeline');
    assert.equal(mergeCDef.config.config.autoQuota.accountId, '');
    const stAfterDef = await routes.get('GET /api/auto-quota/status')({});
    assert.equal(stAfterDef.lastAccountId, 'default');
    assert.equal(stAfterDef.lastSyncAtByAccount[accCId], undefined);

    rt.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('syncNow auto near_switch does not stamp cooldown and lets concurrent manual sync proceed', async () => {
  const dir = makeTempDataDir();
  let releaseFirstFetch = null;
  let fetchCalls = 0;
  const mockExec = async (_cmd, args) => {
    if (args.includes('--version')) {
      return { stdout: '1.5.20\n', stderr: '' };
    }
    fetchCalls += 1;
    if (fetchCalls === 1) {
      await new Promise((resolve) => {
        releaseFirstFetch = resolve;
      });
    }
    return {
      stdout: JSON.stringify({
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                id: 'gemini',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    window: 'weekly',
                    remaining_fraction: 0.9125,
                    reset_time: new Date(Date.now() + 5 * 86400_000).toISOString(),
                  },
                ],
              },
            ],
          },
        },
      }),
      stderr: '',
    };
  };

  try {
    const { db } = openTelemetryCacheDb(dir);
    const pricing = loadPricingState(dir);
    const { account: accB } = createAccount(db, { name: 'Account B' }, Date.now() - 3600_000);
    const mgr = createAutoQuotaManager({
      dataDir: dir,
      readOnly: false,
      platform: 'linux',
      env: { PATH: '/usr/local/bin' },
      fileExistsFn: (p) => p === '/usr/local/bin/agy',
      execFileFn: mockExec,
    });
    const cfg = { enabled: true, accountMode: 'timeline', accountId: '' };

    // 1. Start auto sync; while fetch is in-flight, user switches CLI to accB (within +/-5m near-switch band)
    const autoPromise = mgr.syncNow(db, pricing, cfg, { trigger: 'auto' });
    await new Promise((r) => setTimeout(r, 15));
    addAccountSwitch(db, { source: 'cli', accountId: accB.id, effectiveFromMs: Date.now() - 5_000 });
    releaseFirstFetch();

    const autoRes = await autoPromise;
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.code, 'near_switch');
    assert.equal(autoRes.inserted.length, 0);
    assert.equal(autoRes.syncedAt, null);

    // Crucial: accB must NOT have been stamped with a cooldown timestamp!
    const stAfterAuto = await mgr.getStatus(db, pricing, cfg);
    assert.equal(stAfterAuto.lastSyncAt, null);
    assert.equal(stAfterAuto.lastAccountId, null);
    assert.equal(stAfterAuto.lastSyncAtByAccount[accB.id], undefined);

    // 2. Concurrent auto (hits near_switch) + manual click must still run manual sync for accB
    fetchCalls = 0;
    const pAuto = mgr.syncNow(db, pricing, cfg, { trigger: 'auto' });
    await new Promise((r) => setTimeout(r, 15));
    const pManual = mgr.syncNow(db, pricing, cfg, { trigger: 'manual' });
    releaseFirstFetch();

    const [rAuto, rManual] = await Promise.all([pAuto, pManual]);
    assert.equal(rAuto.code, 'near_switch');
    assert.equal(rManual.ok, true);
    assert.equal(rManual.code, 'synced');
    assert.equal(rManual.accountId, accB.id);
    assert.equal(rManual.inserted.length, 1);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web/app.js & web/modules define all helper functions referenced by multi-account auto-quota UI and decouple manual sync from viewed filter', () => {
  const webRoot = path.resolve(import.meta.dirname, '../sidecars/lens_panel/web');
  const appSrc = readFileSync(path.join(webRoot, 'app.js'), 'utf8');
  const fmtSrc = readFileSync(path.join(webRoot, 'modules', 'format.js'), 'utf8');
  const setSrc = readFileSync(path.join(webRoot, 'modules', 'settings_ui.js'), 'utf8');
  const combinedSrc = `${appSrc}\n${fmtSrc}\n${setSrc}`;
  const definedFns = new Set([...combinedSrc.matchAll(/\bfunction\s+([A-Za-z0-9_$]+)\s*\(/g)].map((m) => m[1]));
  assert.ok(definedFns.has('getActiveAccountsList'), 'getActiveAccountsList must be defined');
  assert.ok(definedFns.has('getAutoQuotaTargetAccountId'), 'getAutoQuotaTargetAccountId must be defined');
  assert.ok(
    definedFns.has('getAutoQuotaLastSyncAtForTarget'),
    'getAutoQuotaLastSyncAtForTarget must be defined'
  );

  // triggerAutoQuotaSync must NOT send state.accountId as accountId
  const syncStart = setSrc.indexOf('async function triggerAutoQuotaSync()');
  const syncEnd = setSrc.indexOf('function renderQuotaAutoBar()');
  assert.ok(syncStart > 0 && syncEnd > syncStart, 'triggerAutoQuotaSync bounds found');
  const syncSrc = setSrc.slice(syncStart, syncEnd);
  assert.ok(
    !/accountId\s*:/.test(syncSrc),
    'triggerAutoQuotaSync must not pass accountId override from viewed filter'
  );

  // Check helper calls across both renderQuotaAutoBar and renderSettingsAutoQuotaSection
  const barStart = syncEnd;
  const sectionEnd = setSrc.indexOf('function renderSettingsUpdateSection()');
  assert.ok(barStart > 0 && sectionEnd > barStart, 'auto-quota render bounds found');
  const sectionSrc = setSrc.slice(barStart, sectionEnd);

  const helperCalls = new Set();
  for (const line of sectionSrc.split('\n')) {
    if (/^\s*\/\//.test(line)) continue;
    for (const m of line.matchAll(
      /(?<![.\w$])((?:get|set|render|fmt|is|has|format|helpTip|poolLabel|safeColor|esc|num|t)[A-Z0-9_a-z$]*)\s*\(/g
    )) {
      helperCalls.add(m[1]);
    }
  }
  const missing = [...helperCalls].filter((fn) => !definedFns.has(fn) && fn !== 't');
  assert.deepEqual(missing, [], `undefined helpers called in auto-quota UI: ${missing.join(', ')}`);
});

test('applyParsedQuotaBuckets skips unstarted 7d 100% reading without resetAt when already awaiting_activity after official reset', async () => {
  const { addQuotaGlobalReset } = await import('../sidecars/lens_panel/lib/quota.mjs');
  const { ensureAccountSchema } = await import('../sidecars/lens_panel/lib/accounts.mjs');
  const dir = makeTempDataDir();
  try {
    const { db } = openTelemetryCacheDb(dir);
    ensureAccountSchema(db);
    const pricing = loadPricingState(dir);
    const base = Date.parse('2026-06-10T10:00:00Z');
    const resetAt = base + 5 * 86400_000;
    addQuotaAnchor(db, { pool: 'gemini', windowType: '7d', remainingPct: 45, capturedAt: base, resetAt }, base);
    addQuotaGlobalReset(db, { resetAt: base + 3600_000, pools: ['gemini'], windows: ['7d', '5h'] }, base + 3600_000);

    const res = applyParsedQuotaBuckets(
      db,
      pricing,
      { enabled: true, include5h: true },
      {
        buckets: [
          { pool: 'gemini', windowType: '7d', remainingPct: 100, precisionStep: 0.01, resetAt: null, resetPrecisionMs: null },
        ],
        email: '',
      },
      { nowMs: base + 7200_000, trigger: 'manual' }
    );
    assert.equal(res.inserted.length, 0, 'must not insert 100% 7d anchor without resetAt while awaiting first turn');
    assert.ok(res.skipped.some((s) => s.reason === 'idle_7d_full'), 'must record idle_7d_full skip reason');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C1: dual-condition 1970 idle-reset guard, 0% reset_in_seconds:0, localResetAt clock-skew, and isIdleFullBucket', () => {
  const nowMs = Date.parse('2026-12-03T08:00:00Z');
  const payload = JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    quota: {
      // 1. Idle-full with 1970 epoch sentinel -> normalized to null
      'gemini-5h': { remaining_fraction: 1, reset_time: '1970-01-01T08:00:00Z', reset_in_seconds: 0 },
      // 2. Depleted 0% with reset_in_seconds === 0 (and 1970 sentinel) -> MUST NOT be nulled!
      '3p-5h': { remaining_fraction: 0, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
      // 3. 100% with real future reset_time -> keep resetAt (dual condition requires <= 86_400_000)
      '3p-weekly': { remaining_fraction: 0.99996, reset_time: '2026-12-10T08:00:00Z' },
      // 4. Local-clock alignment with reset_in_seconds > 0 when server clock is skewed +90s
      'gemini-weekly': { remaining_fraction: 0.42, reset_time: '2026-12-08T08:01:30Z', reset_in_seconds: 5 * 86400 },
    },
  });
  const parsed = parseAgyUsageOutput(payload, '', nowMs);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.buckets.length, 4);

  const g5 = parsed.buckets.find((b) => b.pool === 'gemini' && b.windowType === '5h');
  assert.equal(g5.remainingPct, 100);
  assert.equal(g5.resetAt, null);
  assert.equal(g5.resetPrecisionMs, null);
  assert.equal(isIdleFullBucket(g5), true);

  const p5 = parsed.buckets.find((b) => b.pool === '3p' && b.windowType === '5h');
  assert.equal(p5.remainingPct, 0);
  assert.equal(p5.resetAt, nowMs);
  assert.equal(p5.localResetAt, nowMs);
  assert.equal(isIdleFullBucket(p5), false);

  const p7 = parsed.buckets.find((b) => b.pool === '3p' && b.windowType === '7d');
  assert.equal(p7.remainingPct, 100);
  assert.equal(p7.resetAt, Date.parse('2026-12-10T08:00:00Z'));
  assert.equal(isIdleFullBucket(p7), false);

  const g7 = parsed.buckets.find((b) => b.pool === 'gemini' && b.windowType === '7d');
  assert.equal(g7.localResetAt, nowMs + 5 * 86400 * 1000);
  assert.equal(g7.resetAt, nowMs + 5 * 86400 * 1000);
  assert.equal(g7.serverResetAt, Date.parse('2026-12-08T08:01:30Z'));
  assert.equal(isIdleFullBucket(g7), false);
});

test('C1: fetchAgyUsageRaw tries agy usage --json first and falls back to legacy -p /usage on older CLI', async () => {
  const seenCalls = [];
  // Case 1: primary `agy usage --json` succeeds
  const res1 = await fetchAgyUsageRaw({
    cliPath: '/usr/local/bin/agy',
    platform: 'linux',
    fileExistsFn: () => true,
    execFileFn: async (_cmd, args) => {
      seenCalls.push(args);
      return {
        stdout: JSON.stringify({
          status: 'SUCCESS',
          num_turns: 0,
          quota: {
            'gemini-weekly': { remaining_fraction: 0.75, reset_in_seconds: 86400 },
            'gemini-5h': { remaining_fraction: 0.9, reset_in_seconds: 3600 },
            '3p-weekly': { remaining_fraction: 1, reset_in_seconds: 0 },
            '3p-5h': { remaining_fraction: 1, reset_in_seconds: 0 },
          },
        }),
        stderr: '',
      };
    },
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.usedCommand, 'usage_json');
  assert.deepEqual(seenCalls[0], ['usage', '--json']);

  // Case 2: older CLI returns unknown command for `usage --json`, falls back cleanly to `-p /usage`
  const fallbackCalls = [];
  const res2 = await fetchAgyUsageRaw({
    cliPath: '/usr/local/bin/agy',
    platform: 'linux',
    fileExistsFn: () => true,
    execFileFn: async (_cmd, args) => {
      fallbackCalls.push(args);
      if (args[0] === 'usage') {
        const err = new Error('unknown command "usage" for "agy"');
        err.stderr = 'Error: unknown command "usage" for "agy"';
        throw err;
      }
      return {
        stdout: 'Gemini weekly 80% 2026-12-08T00:00:00Z',
        stderr: '',
      };
    },
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.usedCommand, 'print_usage');
  assert.equal(fallbackCalls.length, 2);
  assert.deepEqual(fallbackCalls[0], ['usage', '--json']);
  assert.deepEqual(fallbackCalls[1], ['-p', '/usage', '--output-format', 'json', '--print-timeout', '35s']);
});

test('C1: listAutoQuotaProviders exposes provider metadata, capabilities, and platform support', () => {
  const linuxProviders = listAutoQuotaProviders({ platform: 'linux' });
  assert.equal(linuxProviders.length, 2);
  const ids = linuxProviders.map((p) => p.id);
  assert.deepEqual(ids, ['agy_cli_usage', 'agy_cli_statusline_bridge']);
  for (const p of linuxProviders) {
    assert.ok(p.name && p.description && p.riskNotice);
    assert.ok(p.capabilities && p.platformSupport);
  }
  const usageProv = linuxProviders.find((p) => p.id === 'agy_cli_usage');
  assert.equal(usageProv.available, true);
  assert.equal(usageProv.capabilities.email, true);
  assert.equal(usageProv.platformSupport.win32, true);

  // Legacy saved provider 'agy_cli_statusline_probe' normalizes cleanly to default 'agy_cli'
  const migrated = sanitizeAutoQuotaConfig({ provider: 'agy_cli_statusline_probe' }, {});
  assert.equal(migrated.provider, 'agy_cli');
});

test('C3: parseStatuslineIdentityPayload validates conversation_id==="" and maps plan_tier & quota', () => {
  const nowMs = Date.parse('2026-12-03T09:00:00Z');
  const validPayload = JSON.stringify({
    conversation_id: '',
    email: '  Alice@Example.COM ',
    plan_tier: 'Google AI Ultra (5x)',
    quota: {
      'gemini-weekly': { remaining_fraction: 0.65, reset_time: '2026-12-08T07:39:18Z', reset_in_seconds: 420000 },
      'gemini-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
    },
  });
  const okRes = parseStatuslineIdentityPayload(validPayload, nowMs, { requireEmptyConversationId: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.email, 'alice@example.com');
  assert.equal(okRes.plan_tier, 'Google AI Ultra (5x)');
  assert.equal(okRes.tier, 'ultra_5x');
  assert.equal(okRes.quota.length, 2);
  assert.equal(isIdleFullBucket(okRes.quota.find((b) => b.windowType === '5h')), true);

  // Reject non-empty conversation_id in isolated probe
  const nonEmptyConv = JSON.stringify({
    conversation_id: 'conv-1234',
    email: 'alice@example.com',
    plan_tier: 'Google AI Pro',
  });
  const badRes = parseStatuslineIdentityPayload(nonEmptyConv, nowMs, { requireEmptyConversationId: true });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.code, 'invalid_conversation_id');

  // Bridge mode allows non-empty conversation_id from interactive CLI sessions
  const bridgeRes = parseStatuslineIdentityPayload(nonEmptyConv, nowMs, { requireEmptyConversationId: false });
  assert.equal(bridgeRes.ok, true);
  assert.equal(bridgeRes.tier, 'pro');
});

test('C3: probeIdentityOnDemand enforces 60s TTL cache, single-flight lock contention, stale lock recovery, and backoff recovery', async () => {
  const dir = makeTempDataDir();
  try {
    let fakeNow = Date.parse('2026-12-03T10:00:00Z');
    let ptyCalls = 0;
    let shouldFail = false;

    const ptyRunner = async () => {
      ptyCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      if (shouldFail) {
        return { ok: false, code: 'timeout', error: 'simulated probe timeout' };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          conversation_id: '',
          email: 'probe@example.com',
          plan_tier: 'Google AI Pro',
          quota: {
            'gemini-weekly': { remaining_fraction: 0.72, reset_in_seconds: 300000 },
          },
        }),
      };
    };

    const baseOpts = {
      dataDir: dir,
      cliPath: '/usr/local/bin/agy',
      platform: 'linux',
      fileExistsFn: () => true,
      nowFn: () => fakeNow,
      lockWaitMs: 0,
      ptyRunnerFn: ptyRunner,
    };

    // 1. Concurrent same-process calls collapse into single PTY execution
    const [r1, r2] = await Promise.all([
      probeIdentityOnDemand({ ...baseOpts, reason: 'manual' }),
      probeIdentityOnDemand({ ...baseOpts, reason: 's2_anomaly' }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(ptyCalls, 1);
    assert.equal(r1.email, 'probe@example.com');
    assert.equal(r1.tier, 'pro');

    // 2. Within 60s TTL -> hits cache without running PTY
    fakeNow += 30_000;
    const rCached = await probeIdentityOnDemand(baseOpts);
    assert.equal(rCached.ok, true);
    assert.equal(rCached.cached, true);
    assert.equal(ptyCalls, 1);

    // 3. force=true bypasses 60s cache
    const rForced = await probeIdentityOnDemand({ ...baseOpts, force: true });
    assert.equal(rForced.ok, true);
    assert.equal(rForced.cached, false);
    assert.equal(ptyCalls, 2);

    // 4. Cross-process active lock blocks probe; stale lock recovers automatically
    fakeNow += 70_000;
    const lockFile = path.join(dir, 'statusline_probe.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: fakeNow - 1000 }));
    const rLocked = await probeIdentityOnDemand(baseOpts);
    assert.equal(rLocked.ok, false);
    assert.equal(rLocked.code, 'probe_in_progress');

    // Stale lock (> 30s old) gets reclaimed automatically
    writeFileSync(lockFile, JSON.stringify({ pid: 999999, createdAt: fakeNow - 60_000 }));
    const rReclaimed = await probeIdentityOnDemand(baseOpts);
    assert.equal(rReclaimed.ok, true);
    assert.equal(ptyCalls, 3);

    // 5. Exponential failure backoff & automatic recovery on next success
    fakeNow += 70_000;
    shouldFail = true;
    const f1 = await probeIdentityOnDemand(baseOpts);
    assert.equal(f1.ok, false);
    assert.equal(f1.consecutiveFailures, 1);
    const rBackoff = await probeIdentityOnDemand(baseOpts);
    assert.equal(rBackoff.ok, false);
    assert.equal(rBackoff.code, 'backoff');
    assert.ok(rBackoff.retryAfterMs > 0);

    // After backoff expires, probe succeeds and resets failure counter to 0
    fakeNow = f1.backoffUntil + 1000;
    shouldFail = false;
    const recovered = await probeIdentityOnDemand(baseOpts);
    assert.equal(recovered.ok, true);
    assert.equal(ptyCalls, 5);
    const stateJson = JSON.parse(readFileSync(path.join(dir, 'statusline_probe_state.json'), 'utf8'));
    assert.equal(stateJson.consecutiveFailures, 0);
    assert.equal(stateJson.backoffUntil, 0);

    // 6. Windows ConPTY support + command-line quoting + GNU/BSD script args
    fakeNow += 120_000;
    const winRes = await probeIdentityOnDemand({ ...baseOpts, platform: 'win32', force: true });
    assert.equal(winRes.ok, true);
    assert.equal(winRes.email, 'probe@example.com');
    assert.equal(winRes.plan_tier, 'Google AI Pro');

    // Missing PowerShell on Windows degrades cleanly to no_pty_helper
    const winNoPs = await probeIdentityOnDemand({
      dataDir: dir,
      force: true,
      platform: 'win32',
      cliPath: 'C:\\Tools\\agy.exe',
      env: { SystemRoot: 'C:\\MissingWin', PATH: '' },
      fileExistsFn: (p) => p === 'C:\\Tools\\agy.exe',
      nowFn: () => fakeNow + 5000,
    });
    assert.equal(winNoPs.ok, false);
    assert.equal(winNoPs.code, 'no_pty_helper');

    assert.equal(quoteWinArg('C:\\Tools\\agy.exe'), 'C:\\Tools\\agy.exe');
    assert.equal(quoteWinArg('C:\\Program Files\\agy\\agy.exe'), '"C:\\Program Files\\agy\\agy.exe"');
    assert.equal(
      buildWindowsConPtyCommandLine({
        cliPath: 'C:\\Program Files\\agy\\agy.exe',
        settingsFile: 'C:\\Users\\Alice Smith\\Temp\\settings.json',
      }),
      '"C:\\Program Files\\agy\\agy.exe" --settings "C:\\Users\\Alice Smith\\Temp\\settings.json"'
    );
    const cmdLineBatch = buildWindowsConPtyCommandLine({
      cliPath: 'C:\\Users\\Alice Smith\\agy.cmd',
      settingsFile: 'C:\\Temp\\settings.json',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
    });
    assert.ok(cmdLineBatch.startsWith('C:\\Windows\\System32\\cmd.exe /d /s /c "'));
    assert.ok(cmdLineBatch.includes('"C:\\Users\\Alice Smith\\agy.cmd" --settings C:\\Temp\\settings.json'));

    const gnuArgs = buildScriptPtyCommandArgs({ cliPath: '/usr/bin/agy', settingsJson: '{}', isGnu: true });
    assert.ok(gnuArgs.includes('-c'));
    const bsdArgs = buildScriptPtyCommandArgs({ cliPath: '/opt/homebrew/bin/agy', settingsJson: '{}', isGnu: false });
    assert.deepEqual(bsdArgs, ['-q', '/dev/null', '/opt/homebrew/bin/agy', '--settings', '{}']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C3: readStatuslineBridgeSnapshot, getStatuslineBridgeSnippet, and getLatestIdentitySnapshot', () => {
  const dir = makeTempDataDir();
  try {
    const nowMs = Date.parse('2026-12-03T11:00:00Z');
    assert.equal(readStatuslineBridgeSnapshot(dir, { nowMs }).code, 'missing');
    assert.equal(getLatestIdentitySnapshot(dir, 600_000, nowMs), null);

    // Bridge snippet references dataDir/cli_identity.json without touching ~/.gemini/antigravity-cli/settings.json
    const snippet = getStatuslineBridgeSnippet(dir, { platform: 'linux' });
    assert.ok(snippet.targetFile.endsWith('cli_identity.json'));
    assert.ok(snippet.command.includes('cli_identity.json'));
    assert.ok(snippet.settingsSnippet.includes('statusLine'));

    // Fresh bridge file
    const bridgePath = path.join(dir, 'cli_identity.json');
    writeFileSync(
      bridgePath,
      JSON.stringify({
        conversation_id: 'active-conv-1',
        email: 'bridge@example.com',
        plan_tier: 'Google AI Ultra (20x)',
        capturedAt: nowMs - 120_000,
      })
    );
    const fresh = readStatuslineBridgeSnapshot(dir, { maxAgeMs: 600_000, nowMs });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.snapshot.email, 'bridge@example.com');
    assert.equal(fresh.snapshot.tier, 'ultra_20x');

    const latest = getLatestIdentitySnapshot(dir, 600_000, nowMs);
    assert.equal(latest.email, 'bridge@example.com');
    assert.equal(latest.source, 'agy_cli_statusline_bridge');

    // Stale bridge file (> 10 min)
    const stale = readStatuslineBridgeSnapshot(dir, { maxAgeMs: 60_000, nowMs });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'stale');
    assert.equal(getLatestIdentitySnapshot(dir, 60_000, nowMs), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C3b: statusLine PTY probe waits briefly for late-arriving plan_tier after email+quota and falls back cleanly if absent', async () => {
  if (process.platform === 'win32') return;
  const dir = makeTempDataDir();
  try {
    const shebang = process.execPath.includes(' ') ? '#!/usr/bin/env node' : `#!${process.execPath}`;
    // 1. Fake CLI that flushes email+quota first, then flushes plan_tier 300ms later (real agy CLI sequence)
    const fakeCliLateTier = path.join(dir, 'fake-agy-late-tier.mjs');
    writeFileSync(
      fakeCliLateTier,
      `${shebang}
import { execFileSync } from 'node:child_process';
const idx = process.argv.indexOf('--settings');
const settings = JSON.parse(process.argv[idx + 1]);
const hook = settings.statusLine.command;
const base = {
  email: 'late-tier@example.com',
  quota: {
    'gemini-5h': { remaining_fraction: 0.85, reset_in_seconds: 12000 },
    'gemini-weekly': { remaining_fraction: 0.95, reset_in_seconds: 250000 },
  },
};
execFileSync(hook, [], { input: JSON.stringify(base) });
setTimeout(() => {
  execFileSync(hook, [], { input: JSON.stringify({ ...base, plan_tier: 'Google AI Pro' }) });
}, 300);
setTimeout(() => process.exit(0), 6000);
`,
      { mode: 0o700 }
    );
    chmodSync(fakeCliLateTier, 0o700);

    const lateDir = path.join(dir, 'data-late');
    const resLate = await probeIdentityOnDemand({
      dataDir: lateDir,
      force: true,
      reason: 'test_late_tier',
      cliPath: fakeCliLateTier,
      timeoutMs: 8000,
      tierGraceMs: 2500,
    });
    assert.equal(resLate.ok, true);
    assert.equal(resLate.email, 'late-tier@example.com');
    assert.equal(resLate.plan_tier, 'Google AI Pro');
    assert.equal(resLate.tier, 'pro');
    assert.ok(Array.isArray(resLate.buckets) && resLate.buckets.length === 2);

    // 2. Fake CLI that emits email+quota and NEVER sends plan_tier: returns cleanly after tierGraceMs
    const fakeCliNoTier = path.join(dir, 'fake-agy-no-tier.mjs');
    writeFileSync(
      fakeCliNoTier,
      `${shebang}
import { execFileSync } from 'node:child_process';
const idx = process.argv.indexOf('--settings');
const settings = JSON.parse(process.argv[idx + 1]);
const hook = settings.statusLine.command;
execFileSync(hook, [], {
  input: JSON.stringify({
    email: 'no-tier@example.com',
    quota: {
      'gemini-5h': { remaining_fraction: 0.9, reset_in_seconds: 12000 },
    },
  }),
});
setTimeout(() => process.exit(0), 8000);
`,
      { mode: 0o700 }
    );
    chmodSync(fakeCliNoTier, 0o700);

    const noTierDir = path.join(dir, 'data-no-tier');
    const t0 = Date.now();
    const resNoTier = await probeIdentityOnDemand({
      dataDir: noTierDir,
      force: true,
      reason: 'test_no_tier_grace',
      cliPath: fakeCliNoTier,
      timeoutMs: 8000,
      tierGraceMs: 450,
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(resNoTier.ok, true);
    assert.equal(resNoTier.email, 'no-tier@example.com');
    assert.equal(resNoTier.plan_tier, '');
    assert.equal(resNoTier.tier, 'unknown');
    assert.ok(Array.isArray(resNoTier.buckets) && resNoTier.buckets.length === 1);
    assert.ok(elapsedMs < 4000, `expected quick grace-window exit (<4000ms), got ${elapsedMs}ms`);

    // 3. Respects AGY_PROBE_TIER_GRACE_S env var when tierGraceMs option is omitted
    const envGraceDir = path.join(dir, 'data-env-grace');
    const resEnvGrace = await probeIdentityOnDemand({
      dataDir: envGraceDir,
      force: true,
      reason: 'test_env_tier_grace',
      cliPath: fakeCliLateTier,
      env: { ...process.env, AGY_PROBE_TIER_GRACE_S: '0.05' },
      timeoutMs: 8000,
    });
    assert.equal(resEnvGrace.ok, true);
    assert.equal(resEnvGrace.email, 'late-tier@example.com');
    assert.equal(resEnvGrace.tier, 'unknown', 'AGY_PROBE_TIER_GRACE_S=0.05 must cut off before 300ms late tier');

    // 4. Final tier frame written right as SIGTERM arrives after grace expiry must not be discarded
    const fakeCliSigtermTier = path.join(dir, 'fake-agy-sigterm-tier.mjs');
    writeFileSync(
      fakeCliSigtermTier,
      `${shebang}
import { execFileSync } from 'node:child_process';
const idx = process.argv.indexOf('--settings');
const settings = JSON.parse(process.argv[idx + 1]);
const hook = settings.statusLine.command;
const base = {
  email: 'sigterm-tier@example.com',
  quota: { 'gemini-5h': { remaining_fraction: 0.88, reset_in_seconds: 12000 } },
};
execFileSync(hook, [], { input: JSON.stringify(base) });
process.on('SIGTERM', () => {
  try {
    execFileSync(hook, [], { input: JSON.stringify({ ...base, plan_tier: 'Google AI Pro' }) });
  } catch {}
  process.exit(0);
});
setTimeout(() => process.exit(0), 8000);
`,
      { mode: 0o700 }
    );
    chmodSync(fakeCliSigtermTier, 0o700);
    const sigtermDir = path.join(dir, 'data-sigterm-tier');
    const resSigterm = await probeIdentityOnDemand({
      dataDir: sigtermDir,
      force: true,
      reason: 'test_sigterm_tier',
      cliPath: fakeCliSigtermTier,
      timeoutMs: 8000,
      tierGraceMs: 120,
    });
    assert.equal(resSigterm.ok, true);
    assert.equal(resSigterm.plan_tier, 'Google AI Pro', 'final tier frame flushed on SIGTERM must upgrade grace-expired partial');
    assert.equal(resSigterm.tier, 'pro');

    // 5. Nested command.data.quota payload without top-level quota/email must still be preserved on exit
    const fakeCliNestedQuota = path.join(dir, 'fake-agy-nested-quota.mjs');
    writeFileSync(
      fakeCliNestedQuota,
      `${shebang}
import { execFileSync } from 'node:child_process';
const idx = process.argv.indexOf('--settings');
const settings = JSON.parse(process.argv[idx + 1]);
const hook = settings.statusLine.command;
execFileSync(hook, [], {
  input: JSON.stringify({
    command: {
      data: {
        quota: {
          'gemini-5h': { remaining_fraction: 0.77, reset_in_seconds: 9000 },
        },
      },
    },
  }),
});
process.exit(0);
`,
      { mode: 0o700 }
    );
    chmodSync(fakeCliNestedQuota, 0o700);
    const nestedDir = path.join(dir, 'data-nested-quota');
    const resNested = await probeIdentityOnDemand({
      dataDir: nestedDir,
      force: true,
      reason: 'test_nested_quota',
      cliPath: fakeCliNestedQuota,
      timeoutMs: 5000,
    });
    assert.equal(resNested.ok, true, 'nested command.data.quota payload must not return probe_empty');
    assert.equal(resNested.buckets.length, 1);
    assert.equal(resNested.buckets[0].remainingPct, 77);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('pauseAnchorWrite (pending_switch / idle_uncertain) and no_quota_buckets enforce per-account pause cooldown without polluting lastSyncAt', async () => {
  const dir = makeTempDataDir();
  const dirIdle = makeTempDataDir();
  const dirNoBuckets = makeTempDataDir();
  let rt = null;
  let dbIdle = null;
  let dbNoB = null;
  try {
    // 1. pending_switch (including B-level proposal where detection.accountId !== gate targetAccountId)
    const nowMs = Date.now();
    const oldResetMs = nowMs + 4 * 24 * 3600_000;
    const accBResetMs = nowMs + 2 * 24 * 3600_000;
    let pendingCliCalls = 0;

    rt = createLensRuntime({
      dataDir: dir,
      readOnly: false,
      autoQuotaOptions: {
        platform: 'win32',
        allowOnDemandProbe: false,
        fileExistsFn: () => true,
        execFileFn: async (_cmd, args) => {
          if (args.includes('--version')) return { stdout: '1.5.22\n', stderr: '' };
          if (args[0] === 'login') {
            const err = new Error('unknown command: login');
            err.code = 2;
            err.stderr = 'unknown command: login';
            throw err;
          }
          pendingCliCalls += 1;
          return {
            stdout: JSON.stringify({
              status: 'SUCCESS',
              num_turns: 0,
              command: {
                name: 'usage',
                data: {
                  groups: [
                    {
                      name: 'Gemini Models',
                      buckets: [
                        {
                          id: 'gemini-weekly',
                          window: 'weekly',
                          remaining_fraction: 0.75,
                          reset_time: new Date(accBResetMs).toISOString(),
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: '',
          };
        },
      },
    });
    const routes = new Map();
    rt.registerRoutes((method, p, handler) => routes.set(`${method} ${p}`, handler));

    const pricing = loadPricingState(dir);
    const { account: accB } = createAccount(rt.cacheDb, { name: 'Account B' }, nowMs - 6 * 24 * 3600_000);
    // Give default an anchor from 3h ago (outside 120m cooldown) and accB a distinct reset fingerprint
    addQuotaAnchor(
      rt.cacheDb,
      {
        accountId: 'default',
        pool: 'gemini',
        windowType: '7d',
        remainingPct: 80,
        precisionStep: 0.01,
        capturedAt: nowMs - 3 * 3600_000,
        resetAt: oldResetMs,
        resetPrecisionMs: 1000,
        anchorSource: 'auto_agy_cli',
      },
      nowMs - 3 * 3600_000
    );
    addQuotaAnchor(
      rt.cacheDb,
      {
        accountId: accB.id,
        pool: 'gemini',
        windowType: '7d',
        remainingPct: 78,
        precisionStep: 0.01,
        capturedAt: nowMs - 4 * 3600_000,
        resetAt: accBResetMs,
        resetPrecisionMs: 1000,
        anchorSource: 'auto_agy_cli',
      },
      nowMs - 4 * 3600_000
    );
    // Insert activity > 1h ago so B-level fingerprint match triggers pending_switch (detection.accountId === accB.id)
    for (let i = 0; i < 5; i++) {
      insertSyntheticTurn(rt.cacheDb, {
        convId: 'conv-pending',
        completedAtMs: nowMs - 90 * 60_000 + i * 60_000,
        inputTokens: 200000,
        outputTokens: 30000,
      });
    }

    const cfg = {
      enabled: true,
      provider: 'agy_cli',
      cliPath: 'C:\\agy.exe',
      intervalMinutes: 120,
      minTurns: 0,
      minSpendUsd: 0,
      include5h: true,
    };
    await routes.get('POST /api/config')({ autoQuota: cfg });

    // Trigger 1st background poll via GET /api/quota/anchors -> runs CLI once & creates B-level proposal
    await routes.get('GET /api/quota/anchors')({});
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(pendingCliCalls, 1, '1st poll must invoke CLI once');

    // Consecutive polls must NOT spin-loop even though detection.accountId (accB) !== gate target (default)
    await routes.get('GET /api/quota/anchors')({});
    await new Promise((r) => setTimeout(r, 50));
    await routes.get('GET /api/quota/anchors')({});
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pendingCliCalls, 1, 'subsequent polls during pending_switch must obey pause cooldown');

    const stPaused = await routes.get('GET /api/auto-quota/status')({});
    assert.equal(stPaused.lastSyncAt, null, 'pending_switch pause cooldown must NOT pollute lastSyncAt');
    assert.equal(stPaused.gate.eligible, false);
    assert.equal(stPaused.gate.reason, 'cooldown');
    assert.equal(stPaused.gate.pauseReason, 'pending_switch');
    assert.ok(stPaused.gate.cooldownRemainingMs > 100 * 60_000);
    assert.ok(stPaused.lastPausedAtByAccount?.default?.at > 0);

    // Manual sync must remain unblocked during pause cooldown
    const manualRes = await routes.get('POST /api/auto-quota/sync')({});
    assert.equal(manualRes.syncResult.code, 'pending_switch');
    assert.equal(pendingCliCalls, 2, 'manual sync must still bypass background pause cooldown');

    // Dismissing the pending proposal must immediately clear the pending_switch pause cooldown
    const dismissRes = await routes.get('POST /api/accounts/switch-proposals/dismiss')({});
    assert.equal(dismissRes.ok, true);
    assert.equal(dismissRes.decision, 'dismissed');
    const stAfterDismiss = await routes.get('GET /api/auto-quota/status')({});
    assert.equal(stAfterDismiss.gate.eligible, true, 'dismissing pending proposal must clear pause cooldown immediately');
    assert.equal(stAfterDismiss.gate.pauseReason, null);

    // Confirming a pending proposal must also clear the pending_switch pause cooldown
    await routes.get('GET /api/quota/anchors')({});
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(pendingCliCalls, 3);
    const stPausedAgain = await routes.get('GET /api/auto-quota/status')({});
    assert.equal(stPausedAgain.gate.pauseReason, 'pending_switch');
    const confirmRes = await routes.get('POST /api/accounts/switch-proposals/confirm')({
      accountId: accB.id,
      effectiveFromMs: nowMs - 10 * 60_000,
    });
    assert.equal(confirmRes.ok, true);
    assert.equal(confirmRes.decision, 'confirmed');
    const stAfterConfirm = await routes.get('GET /api/auto-quota/status')({});
    assert.equal(stAfterConfirm.lastPausedAtByAccount?.default, undefined, 'confirming proposal must clear pending_switch pause cooldown');

    // Per-account isolation & clock rollback / legacy state guards on evaluateAutoQuotaGate
    // Evaluate 3h later so the anchor freshly committed by confirm above is past normal anchor cooldown,
    // and seed 1 priced turn after the anchor so the zero-idle guard is satisfied.
    const futureEvalMs = nowMs + 3 * 3600_000;
    insertSyntheticTurn(rt.cacheDb, {
      convId: 'conv-accb-active',
      completedAtMs: futureEvalMs - 60_000,
      inputTokens: 10000,
      outputTokens: 2000,
      pool: 'gemini',
    });
    const gateLegacy = evaluateAutoQuotaGate(rt.cacheDb, pricing, cfg, {}, futureEvalMs);
    assert.equal(gateLegacy.eligible, true, 'legacy state without lastPausedAtByAccount must remain eligible');
    assert.equal(gateLegacy.pauseReason, null);

    const gateFutureSkew = evaluateAutoQuotaGate(
      rt.cacheDb,
      pricing,
      cfg,
      { lastPausedAtByAccount: { [accB.id]: { at: futureEvalMs + 24 * 3600_000, reason: 'pending_switch' } } },
      futureEvalMs
    );
    assert.equal(gateFutureSkew.eligible, true, 'corrupted future paused timestamp must not freeze auto-sync');

    const gateOtherAcc = evaluateAutoQuotaGate(
      rt.cacheDb,
      pricing,
      cfg,
      { lastPausedAtByAccount: { default: { at: futureEvalMs - 60_000, reason: 'pending_switch' } } },
      futureEvalMs
    );
    assert.equal(gateOtherAcc.targetAccountId, accB.id);
    assert.equal(gateOtherAcc.eligible, true, 'Account B must NOT inherit default pause cooldown');
    rt.close();
    rt = null;

    // 2. idle_uncertain pauseAnchorWrite must also obey pause cooldown
    ({ db: dbIdle } = openTelemetryCacheDb(dirIdle));
    const pricingIdle = loadPricingState(dirIdle);
    insertSyntheticTurn(dbIdle, {
      convId: 'conv-idle-active',
      completedAtMs: nowMs - 60_000,
      inputTokens: 10000,
      outputTokens: 2000,
      pool: 'gemini',
    });
    addQuotaAnchor(
      dbIdle,
      {
        accountId: 'default',
        pool: 'gemini',
        windowType: '7d',
        remainingPct: 62,
        precisionStep: 0.01,
        capturedAt: nowMs - 3 * 3600_000,
        resetAt: nowMs + 4 * 24 * 3600_000,
        resetPrecisionMs: 1000,
        anchorSource: 'auto_agy_cli',
      },
      nowMs - 3 * 3600_000
    );
    let idleCliCalls = 0;
    const mgrIdle = createAutoQuotaManager({
      dataDir: dirIdle,
      platform: 'win32',
      allowOnDemandProbe: false,
      fileExistsFn: () => true,
      execFileFn: async (_cmd, args) => {
        if (args?.[0] === 'login') {
          const err = new Error('unknown command: login');
          err.code = 2;
          err.stderr = 'unknown command: login';
          throw err;
        }
        idleCliCalls += 1;
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 0,
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      {
                        id: 'gemini-weekly',
                        window: 'weekly',
                        remaining_fraction: 1,
                        reset_time: '1970-01-01T00:00:00Z',
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      },
    });
    assert.equal(mgrIdle.maybeTriggerBackgroundSync(dbIdle, pricingIdle, cfg), true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(idleCliCalls, 1);
    assert.equal(mgrIdle.maybeTriggerBackgroundSync(dbIdle, pricingIdle, cfg), false, 'idle_uncertain must not spin-loop');
    const stIdle = await mgrIdle.getStatus(dbIdle, pricingIdle, cfg, { readOnly: true });
    assert.equal(stIdle.lastSyncAt, null);
    assert.equal(stIdle.gate.reason, 'cooldown');
    assert.equal(stIdle.gate.pauseReason, 'idle_uncertain');
    dbIdle.close();
    dbIdle = null;

    // 3. no_quota_buckets (e.g. 5h-only output when include5h=false) must also obey pause cooldown
    ({ db: dbNoB } = openTelemetryCacheDb(dirNoBuckets));
    const pricingNoB = loadPricingState(dirNoBuckets);
    // Align synthetic turn timestamp with the mock 5h window (3h elapsed -> 2h remaining)
    insertSyntheticTurn(dbNoB, {
      convId: 'conv-nob-active',
      completedAtMs: nowMs - 3 * 3600_000,
      inputTokens: 10000,
      outputTokens: 2000,
      pool: 'gemini',
    });
    let noBucketCliCalls = 0;
    const mgrNoB = createAutoQuotaManager({
      dataDir: dirNoBuckets,
      platform: 'win32',
      allowOnDemandProbe: false,
      fileExistsFn: () => true,
      execFileFn: async (_cmd, args) => {
        if (args?.[0] === 'login') {
          const err = new Error('unknown command: login');
          err.code = 2;
          err.stderr = 'unknown command: login';
          throw err;
        }
        noBucketCliCalls += 1;
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 0,
            quota: {
              'gemini-5h': { remaining_fraction: 0.72, reset_in_seconds: 7200 },
            },
          }),
          stderr: '',
        };
      },
    });
    const cfg7dOnly = { ...cfg, include5h: false };
    assert.equal(mgrNoB.maybeTriggerBackgroundSync(dbNoB, pricingNoB, cfg7dOnly), true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(noBucketCliCalls, 1);
    assert.equal(mgrNoB.maybeTriggerBackgroundSync(dbNoB, pricingNoB, cfg7dOnly), false, 'no_quota_buckets must not spin-loop');
    const stNoB = await mgrNoB.getStatus(dbNoB, pricingNoB, cfg7dOnly, { readOnly: true });
    assert.equal(stNoB.lastSyncAt, null, 'no_quota_buckets must still keep lastSyncAt unset');
    assert.equal(stNoB.gate.reason, 'cooldown');
    assert.equal(stNoB.gate.pauseReason, 'no_quota_buckets');

    // 4. Prior consecutiveFailures > 0 must be cleared once CLI succeeds and hits no_quota_buckets,
    //    and a subsequent successful manual sync must clear lastPausedAtByAccount, plus migrateAccountId migration.
    let failFirst = true;
    let returnFull7d = false;
    const mgrRec = createAutoQuotaManager({
      dataDir: dirNoBuckets,
      platform: 'win32',
      allowOnDemandProbe: false,
      fileExistsFn: () => true,
      execFileFn: async (_cmd, args) => {
        if (args?.[0] === 'login') {
          const err = new Error('unknown command: login');
          err.code = 2;
          err.stderr = 'unknown command: login';
          throw err;
        }
        if (failFirst) {
          failFirst = false;
          throw new Error('dial tcp timeout');
        }
        if (returnFull7d) {
          return {
            stdout: JSON.stringify({
              status: 'SUCCESS',
              num_turns: 0,
              quota: { 'gemini-weekly': { remaining_fraction: 0.66, reset_in_seconds: 86400 } },
            }),
            stderr: '',
          };
        }
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 0,
            quota: { 'gemini-5h': { remaining_fraction: 0.72, reset_in_seconds: 7200 } },
          }),
          stderr: '',
        };
      },
    });
    const errRes = await mgrRec.syncNow(dbNoB, pricingNoB, cfg7dOnly, { trigger: 'manual' });
    assert.equal(errRes.ok, false);
    const stErr = await mgrRec.getStatus(dbNoB, pricingNoB, cfg7dOnly, { readOnly: true });
    assert.equal(stErr.consecutiveFailures, 1);
    assert.equal(stErr.gate.reason, 'backoff');

    // Next manual sync succeeds at CLI level but hits no_quota_buckets -> must clear stale error/backoff
    const recRes = await mgrRec.syncNow(dbNoB, pricingNoB, cfg7dOnly, { trigger: 'manual' });
    assert.equal(recRes.code, 'no_quota_buckets');
    const stRec = await mgrRec.getStatus(dbNoB, pricingNoB, cfg7dOnly, { readOnly: true });
    assert.equal(stRec.consecutiveFailures, 0, 'successful CLI call hitting no_quota_buckets must clear stale consecutiveFailures');
    assert.equal(stRec.lastStatus, 'unchanged');
    assert.equal(stRec.gate.reason, 'cooldown');
    assert.equal(stRec.gate.pauseReason, 'no_quota_buckets');

    // migrateAccountId migrates lastPausedAtByAccount entry cleanly
    mgrRec.migrateAccountId('default', 'acc_merged_dst');
    const stMigrated = await mgrRec.getStatus(dbNoB, pricingNoB, cfg7dOnly, { readOnly: true });
    assert.equal(stMigrated.lastPausedAtByAccount?.default, undefined);
    assert.ok(stMigrated.lastPausedAtByAccount?.acc_merged_dst?.at > 0);

    // Manual sync writing real 7d bucket during pause cooldown clears pause entry for that account
    returnFull7d = true;
    const okRes = await mgrRec.syncNow(dbNoB, pricingNoB, cfg7dOnly, { trigger: 'manual' });
    assert.equal(okRes.code, 'synced');
    const stOk = await mgrRec.getStatus(dbNoB, pricingNoB, cfg7dOnly, { readOnly: true });
    assert.equal(stOk.lastPausedAtByAccount?.default, undefined);
    assert.equal(stOk.gate.pauseReason, null);
    dbNoB.close();
    dbNoB = null;
  } finally {
    try { rt?.close(); } catch {}
    try { dbIdle?.close(); } catch {}
    try { dbNoB?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(dirIdle, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(dirNoBuckets, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('installAgyCli supports one-click Windows & POSIX install, sanity checks, already-installed short-circuit, and read-only guard', async () => {
  // 1. Windows one-click install via fetch fallback + powershell.exe -File + post-install probe
  let winInstalled = false;
  const winBin = 'C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe';
  const winCalls = [];
  const winRes = await installAgyCli({
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
    fileExistsFn: (p) => winInstalled && p === winBin,
    fetchFn: async (url) => ({
      ok: true,
      status: 200,
      url,
      text: async () => '# Antigravity CLI Windows installer\nWrite-Host "Installed agy.exe"\n',
    }),
    execFileFn: async (cmd, args) => {
      winCalls.push({ cmd, args });
      if (cmd === 'curl.exe') throw new Error('curl simulated unavailable');
      if (cmd === 'powershell.exe') {
        assert.ok(args.includes('-File'), 'Windows installer must run via -File without shell interpolation');
        winInstalled = true;
        return { stdout: 'Installed agy.exe', stderr: '' };
      }
      if (cmd === winBin && args[0] === '--version') {
        return { stdout: 'agy 1.5.26', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });
  assert.equal(winRes.ok, true);
  assert.equal(winRes.code, 'installed');
  assert.equal(winRes.cli?.version, '1.5.26');
  assert.ok(winCalls.some((c) => c.cmd === 'powershell.exe'));

  // 2. Already-installed short-circuit
  const alreadyRes = await installAgyCli({
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
    fileExistsFn: (p) => p === winBin,
    execFileFn: async (cmd, args) => {
      if (cmd === winBin && args[0] === '--version') return { stdout: 'agy 1.5.26', stderr: '' };
      throw new Error(`Should not run installer when already installed: ${cmd}`);
    },
  });
  assert.equal(alreadyRes.ok, true);
  assert.equal(alreadyRes.alreadyInstalled, true);
  assert.equal(alreadyRes.code, 'already_installed');

  // 3. POSIX one-click install via curl (--max-redirs 0, --max-filesize, NO -L) + bash
  let linuxInstalled = false;
  const linuxBin = '/home/bob/.local/bin/agy';
  const linuxRes = await installAgyCli({
    platform: 'linux',
    homeDir: '/home/bob',
    env: { PATH: '/usr/bin:/bin' },
    fileExistsFn: (p) => linuxInstalled && p === linuxBin,
    execFileFn: async (cmd, args) => {
      if (cmd === 'curl') {
        assert.ok(!args.includes('-L') && !args.includes('-fsSL'), 'Primary curl path must NOT blindly follow redirects');
        assert.ok(args.includes('--max-redirs') && args[args.indexOf('--max-redirs') + 1] === '0');
        assert.ok(args.includes('--max-filesize'));
        const outIdx = args.indexOf('-o');
        assert.ok(outIdx > 0);
        writeFileSync(args[outIdx + 1], '#!/bin/bash\n# Antigravity CLI installer\necho ok\n', 'utf8');
        return { stdout: '', stderr: '' };
      }
      if (cmd === 'bash') {
        linuxInstalled = true;
        return { stdout: 'Installed agy', stderr: '' };
      }
      if (cmd === linuxBin && args[0] === '--version') {
        return { stdout: 'agy 1.5.26', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });
  assert.equal(linuxRes.ok, true);
  assert.equal(linuxRes.code, 'installed');
  assert.equal(linuxRes.cli?.version, '1.5.26');

  // 4. Rejects intermediate redirect to untrusted host on fetch path (and aborts streaming oversized body)
  const badRedirect = await installAgyCli({
    platform: 'linux',
    homeDir: '/home/bob',
    env: { PATH: '/usr/bin' },
    fileExistsFn: () => false,
    execFileFn: async () => { throw new Error('curl blocked 302'); },
    fetchFn: async () => ({
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://evil.example.com/install.sh' : '') },
    }),
  });
  assert.equal(badRedirect.ok, false);
  assert.equal(badRedirect.code, 'download_failed');

  let readerCancelled = false;
  const oversized = await installAgyCli({
    platform: 'linux',
    homeDir: '/home/bob',
    env: { PATH: '/usr/bin' },
    fileExistsFn: () => false,
    execFileFn: async () => { throw new Error('curl failed'); },
    fetchFn: async (url) => ({
      ok: true,
      status: 200,
      url,
      headers: { get: () => '' },
      body: {
        getReader: () => {
          let n = 0;
          return {
            async read() {
              n++;
              return n <= 10 ? { done: false, value: new Uint8Array(64 * 1024) } : { done: true };
            },
            async cancel() { readerCancelled = true; },
            releaseLock() {},
          };
        },
      },
    }),
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.code, 'download_failed');
  assert.equal(readerCancelled, true, 'Oversized installer stream must cancel immediately while receiving bytes');

  // 5. HTTP POST /api/auto-quota/install-cli enforces readOnly & runs full install -> re-probe -> status refresh
  const rtDir = makeTempDataDir();
  try {
    let cliInstalled = false;
    let installCalls = 0;
    const mockBin = '/home/bob/.local/bin/agy';
    const mockExec = async (cmd, args) => {
      if (cmd === 'curl') {
        installCalls++;
        const outIdx = args.indexOf('-o');
        writeFileSync(args[outIdx + 1], '#!/bin/bash\n# Antigravity CLI\necho ok\n', 'utf8');
        return { stdout: '', stderr: '' };
      }
      if (cmd === 'bash') {
        cliInstalled = true;
        return { stdout: 'Installed', stderr: '' };
      }
      if (cmd === mockBin && args[0] === '--version') return { stdout: 'agy 1.5.26', stderr: '' };
      throw new Error(`Unexpected: ${cmd}`);
    };

    const roRt = createLensRuntime({
      dataDir: rtDir,
      readOnly: true,
      autoQuotaOptions: { platform: 'linux', homeDir: '/home/bob', env: { PATH: '/usr/bin' }, fileExistsFn: () => false, execFileFn: mockExec },
    });
    const roRoutes = new Map();
    roRt.registerRoutes((m, p, h) => roRoutes.set(`${m} ${p}`, h));
    const blockedInstall = await roRoutes.get('POST /api/auto-quota/install-cli')({});
    assert.equal(blockedInstall.status, 403);
    assert.equal(installCalls, 0, 'Read-only POST /api/auto-quota/install-cli must reject before spawning subprocess');
    roRt.close();

    const rwRt = createLensRuntime({
      dataDir: rtDir,
      readOnly: false,
      autoQuotaOptions: { platform: 'linux', homeDir: '/home/bob', env: { PATH: '/usr/bin' }, fileExistsFn: (p) => cliInstalled && p === mockBin, execFileFn: mockExec },
    });
    const rwRoutes = new Map();
    rwRt.registerRoutes((m, p, h) => rwRoutes.set(`${m} ${p}`, h));
    const postRes = await rwRoutes.get('POST /api/auto-quota/install-cli')({});
    assert.equal(postRes.installResult.ok, true);
    assert.equal(postRes.autoQuota.cli.installed, true);
    assert.equal(postRes.autoQuota.cli.version, '1.5.26');
    rwRt.close();
  } finally {
    rmSync(rtDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});


test('v1.17 per-pool spend gate (Gemini $3 OR 3P $0.50), idle=0-calls guard, and >=10m new-window early trigger', () => {
  const dir = makeTempDataDir();
  const { db } = openTelemetryCacheDb(dir);
  const pricing = loadPricingState(dir);
  const nowMs = Date.now();
  try {
    // 1. Idle (0 turns) MUST remain ineligible even when minTurns=0 & minSpendUsd=0 & minSpendUsd3p=0
    const zeroCfg = { enabled: true, intervalMinutes: 30, minTurns: 0, minSpendUsd: 0, minSpendUsd3p: 0 };
    const gateIdle = evaluateAutoQuotaGate(db, pricing, zeroCfg, {}, nowMs);
    assert.equal(gateIdle.eligible, false);
    assert.equal(gateIdle.reason, 'below_min_turns');

    // 2. Pro 3P Claude spend ~$0.60 with 5 turns passes minSpendUsd3p=0.5 even though Gemini=$0 < $3
    const splitCfg = { enabled: true, intervalMinutes: 30, minTurns: 5, minSpendUsd: 3, minSpendUsd3p: 0.5 };
    for (let i = 0; i < 5; i++) {
      insertSyntheticTurn(db, {
        convId: 'conv-3p',
        completedAtMs: nowMs - (10 - i) * 60_000,
        inputTokens: 40_000,
        outputTokens: 6_000,
        pool: '3p',
        model: 'claude-sonnet-5-5',
      });
    }
    const gate3p = evaluateAutoQuotaGate(db, pricing, splitCfg, {}, nowMs);
    assert.equal(gate3p.eligible, true, '3P spend >= $0.50 should pass OR spend gate');
    assert.ok(gate3p.thirdPartySpendUsd >= 0.5);
    assert.equal(gate3p.geminiSpendUsd, 0);

    // 3. New-window >=10m early trigger using real getQuotaStatus:
    // Seed an expired 5h Gemini cycle whose reset passed 12m ago, plus a post-reset Gemini turn 2m ago.
    const resetAt = nowMs - 12 * 60_000;
    addQuotaAnchor(
      db,
      {
        accountId: 'default',
        pool: 'gemini',
        windowType: '5h',
        remainingPct: 40,
        precisionStep: 0.01,
        capturedAt: resetAt - 60 * 60_000,
        resetAt,
        resetPrecisionMs: 1000,
        anchorSource: 'auto_agy_cli',
      },
      resetAt - 60 * 60_000
    );
    const lastSyncAt = resetAt - 20 * 60_000; // 32m ago -> wait: set 15m ago so normal 30m cooldown is active!
    const lastSyncRecent = nowMs - 15 * 60_000; // inside 30m cooldown, >= 10m ago, BEFORE resetAt? resetAt is 12m ago, so lastSyncRecent < resetAt!
    assert.ok(lastSyncRecent < resetAt);

    // Before any post-reset Gemini turn: waiting_first_turn -> MUST NOT trigger early (3P turn must not wake Gemini)
    const gateBeforeTurn = evaluateAutoQuotaGate(
      db,
      pricing,
      splitCfg,
      { lastSyncAt: lastSyncRecent, lastSyncAtByAccount: { default: lastSyncRecent } },
      nowMs,
      { skipActivityWhenBlocked: true }
    );
    assert.equal(gateBeforeTurn.eligible, false, 'cross-pool 3P turn must not trigger Gemini new-window bypass');

    // Add 1 post-reset Gemini turn -> now eligible_new_window bypasses 30m cooldown!
    insertSyntheticTurn(db, {
      convId: 'conv-gem-postreset',
      completedAtMs: resetAt + 3 * 60_000,
      inputTokens: 5_000,
      outputTokens: 1_000,
      pool: 'gemini',
      model: 'gemini-4-neon',
    });
    const gateEarly = evaluateAutoQuotaGate(
      db,
      pricing,
      splitCfg,
      { lastSyncAt: lastSyncRecent, lastSyncAtByAccount: { default: lastSyncRecent } },
      nowMs,
      { skipActivityWhenBlocked: true }
    );
    assert.equal(gateEarly.eligible, true, 'post-reset same-pool turn >= 10m after sync must bypass 30m cooldown');
    assert.equal(gateEarly.reason, 'eligible_new_window');
    assert.ok(gateEarly.earlyBoundaryKey.startsWith('gemini|5h|'));

    // Repeating same boundary key must be blocked
    const gateRepeat = evaluateAutoQuotaGate(
      db,
      pricing,
      splitCfg,
      {
        lastSyncAt: lastSyncRecent,
        lastSyncAtByAccount: { default: lastSyncRecent },
        lastEarlyBoundaryAttemptByAccount: { default: gateEarly.earlyBoundaryKey },
      },
      nowMs,
      { skipActivityWhenBlocked: true }
    );
    assert.equal(gateRepeat.eligible, false, 'already-attempted early boundary must not re-fire');

    // Failure backoff must NEVER be bypassed by early-window trigger
    const gateBackoff = evaluateAutoQuotaGate(
      db,
      pricing,
      splitCfg,
      {
        lastSyncAt: lastSyncRecent,
        lastSyncAtByAccount: { default: lastSyncRecent },
        lastAttemptAt: lastSyncRecent,
        consecutiveFailures: 2,
      },
      nowMs,
      { skipActivityWhenBlocked: true }
    );
    assert.equal(gateBackoff.eligible, false);
    assert.equal(gateBackoff.reason, 'backoff');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth lock permits only fresh post-switch syncs, preserving the first anchor and detecting real races', async (t) => {
  const dir = makeTempDataDir();
  const { db } = openTelemetryCacheDb(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const pricing = loadPricingState(dir);
  const create = (name) => createAccount(db, { name, externalEmail: name + '@example.com' }).account;
  const first = create('first');
  const second = create('second');
  let target = first;
  let racing = false;
  const observed = [];
  const phases = [];
  const manager = createAutoQuotaManager({
    dataDir: dir,
    fileExistsFn: () => true,
    onSyncActivity: (phase, info) => phases.push([phase, info]),
    ptyRunnerFn: async () => {
      observed.push(db.prepare('SELECT account_id FROM account_switches ORDER BY id DESC LIMIT 1').get()?.account_id);
      if (racing) addAccountSwitch(db, { source: 'cli', accountId: first.id });
      return {
        ok: true,
        stdout: JSON.stringify({
          conversation_id: '', email: target.externalEmail,
          quota: { 'gemini-weekly': { remaining_fraction: 0.72, reset_in_seconds: 300000 } },
        }),
      };
    },
  });
  const release = await manager.acquireAuthOpLock();
  const sync = (trigger, options) => manager.syncNow(db, pricing, { cliPath: 'fake-agy' }, { trigger, ...options });
  for (const trigger of ['manual', 'watcher_event', 'auto', 'unknown']) {
    assert.equal((await sync(trigger)).code, 'auth_op_in_progress');
  }
  const wizard = await sync('login_wizard', { verifiedEmail: first.externalEmail, wizardCompletedAtMs: Date.now() });
  assert.equal(wizard.accountId, first.id);
  assert.equal(wizard.inserted.length, 1);
  const undo = db.prepare('SELECT undo_snapshot FROM account_switches WHERE account_id = ?').get(first.id);
  assert.deepEqual(JSON.parse(undo.undo_snapshot).createdAnchorIds, [wizard.inserted[0].id]);
  target = second;
  addAccountSwitch(db, { accountId: second.id, source: 'cli' });
  const switched = await sync('account_switcher', { verifiedEmail: second.externalEmail });
  assert.equal(switched.accountId, second.id);
  assert.equal(switched.inserted.length, 1);
  assert.deepEqual(observed, [first.id, second.id]);
  assert.deepEqual(db.prepare('SELECT source FROM account_switches').all().map((row) => row.source), ['cli', 'cli']);
  racing = true;
  const race = await sync('account_switcher');
  assert.equal(race.code, 'probe_switch_race');
  assert.equal(race.inserted.length, 0);
  racing = false;
  saveAccountsSettings(dir, { autoApplyEmailSwitch: false });
  const pending = await sync('login_wizard', { verifiedEmail: second.externalEmail, wizardCompletedAtMs: Date.now() });
  assert.equal(pending.code, 'pending_switch');
  assert.equal(pending.inserted.length, 0);
  assert.equal(observed.at(-1), first.id);
  assert.equal(manager.isAuthOpLocked(), true);
  release({ discardPending: true });
  assert.equal(manager.isAuthOpLocked(), false);
  assert.deepEqual(phases.at(-1), ['auth_op_end', { discardPending: true }]);
});

test('v1.19: agy login --status provides zero-PTY bracketed email, skips PTY for known tiered accounts, and discards mid-fetch switch races', async (t) => {
  const dir = makeTempDataDir();
  const { db } = openTelemetryCacheDb(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const pricing = loadPricingState(dir);
  const nowMs = Date.now();
  const knownAcc = createAccount(db, {
    name: 'KnownPro',
    externalEmail: 'known.pro@example.com',
    tier: 'pro',
  }).account;
  const resetIso = new Date(nowMs + 3 * 24 * 3600_000).toISOString();

  // 1. Direct unit check on fetchAgyLoginStatusEmail
  const okRes = await fetchAgyLoginStatusEmail({
    cliPath: '/fake/agy',
    fileExistsFn: () => true,
    execFileFn: async () => ({ stdout: 'Signed in as Known.Pro@Example.com (Google OAuth).\n', stderr: '' }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.signedIn, true);
  assert.equal(okRes.email, 'known.pro@example.com');

  const signedOutRes = await fetchAgyLoginStatusEmail({
    cliPath: '/fake/agy',
    fileExistsFn: () => true,
    execFileFn: async () => {
      const err = new Error('not signed in');
      err.code = 1;
      err.stderr = "Error: not signed in; run 'agy login' to sign in";
      throw err;
    },
  });
  assert.equal(signedOutRes.ok, true);
  assert.equal(signedOutRes.signedIn, false);

  const unsupportedRes = await fetchAgyLoginStatusEmail({
    cliPath: '/fake/agy',
    fileExistsFn: () => true,
    execFileFn: async () => {
      const err = new Error('unknown flag');
      err.code = 2;
      err.stderr = 'flag provided but not defined: -status';
      throw err;
    },
  });
  assert.equal(unsupportedRes.ok, false);
  assert.equal(unsupportedRes.code, 'unsupported');

  // 2. Bracketed login --status skips PTY for known account with tier and auto-switches cleanly without PTY
  saveAccountsSettings(dir, { autoApplyEmailSwitch: true, desktopSyncMode: 'off' });
  let ptyCalls = 0;
  let statusCalls = 0;
  let currentLoginEmail = knownAcc.externalEmail;
  let mutateMidFetch = false;

  const manager = createAutoQuotaManager({
    dataDir: dir,
    allowOnDemandProbe: true,
    fileExistsFn: () => true,
    ptyRunnerFn: async () => {
      ptyCalls += 1;
      return {
        ok: true,
        stdout: JSON.stringify({
          conversation_id: '',
          email: 'brand.new@example.com',
          plan_tier: 'Google AI Ultra (5x)',
          quota: { 'gemini-weekly': { remaining_fraction: 0.88, reset_in_seconds: 250000 } },
        }),
      };
    },
    execFileFn: async (_cmd, args) => {
      if (args[0] === 'login' && args[1] === '--status') {
        statusCalls += 1;
        return { stdout: `Signed in as ${currentLoginEmail} (Google OAuth).\n`, stderr: '' };
      }
      if (mutateMidFetch) currentLoginEmail = 'other@example.com';
      return {
        stdout: JSON.stringify({
          status: 'SUCCESS',
          num_turns: 0,
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [{ id: 'gemini-weekly', remaining_fraction: 0.65, reset_time: resetIso }],
                },
              ],
            },
          },
        }),
        stderr: '',
      };
    },
  });

  const knownSync = await manager.syncNow(
    db,
    pricing,
    { cliPath: '/fake/agy' },
    { trigger: 'watcher_event', watcherEventAtMs: nowMs }
  );
  assert.equal(knownSync.ok, true);
  assert.equal(knownSync.accountId, knownAcc.id);
  assert.equal(ptyCalls, 0, 'known account with tier must skip PTY probe');
  assert.equal(statusCalls, 2, 'must bracket usage --json with pre and post login --status');

  // 3. Mid-fetch identity change between pre and post login --status must discard buckets as probe_switch_race
  mutateMidFetch = true;
  const raceRes = await manager.syncNow(db, pricing, { cliPath: '/fake/agy' }, { trigger: 'manual' });
  assert.equal(raceRes.ok, true);
  assert.equal(raceRes.code, 'probe_switch_race');
  assert.equal(raceRes.inserted.length, 0);
  mutateMidFetch = false;

  // 4. Unknown email still falls back to PTY on-demand probe (when enabled) to capture plan_tier
  currentLoginEmail = 'brand.new@example.com';
  const newPrefill = await manager.probeAccountIdentityOnly(db, { cliPath: '/fake/agy' }, { force: true });
  assert.equal(newPrefill.ok, true);
  assert.equal(newPrefill.email, 'brand.new@example.com');
  assert.equal(newPrefill.tier, 'ultra_5x');
  assert.equal(ptyCalls, 1, 'unknown new account may run PTY probe to learn plan_tier');
});
