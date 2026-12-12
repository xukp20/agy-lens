#!/usr/bin/env node
/**
 * AGY Lens CLI entrypoint (zero external dependencies).
 * Subcommands:
 *   agy-lens serve [options]   Start standalone web dashboard (default)
 *   agy-lens status [options]  Print compact terminal telemetry & 7d quota summary
 *   agy-lens report [options]  Export cached usage
 *   agy-lens doctor [options]  Check local cache health
 *   agy-lens --version         Print version
 *   agy-lens --help            Print help
 */
import { lstatSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  isLoopbackHost,
  parseStandaloneArgs,
  parseStrictSources,
  printStandaloneHelp,
  startStandaloneServer,
} from '../sidecars/lens_panel/standalone.mjs';
import { createLensRuntime, renderUsageReport } from '../sidecars/lens_panel/lib/server_core.mjs';
import { formatDoctorText, openReadOnlyCache, runDoctorReport } from '../sidecars/lens_panel/lib/doctor.mjs';
import { getAnalytics, openTelemetryCacheDb, resolveDataDir, runIncrementalIndex } from '../sidecars/lens_panel/lib/indexer.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import { getQuotaStatus } from '../sidecars/lens_panel/lib/quota.mjs';
import {
  addAccountSwitch,
  findAccountByIdOrName,
  listAccountsState,
  normalizeSwitchSource,
  parseSwitchAtArg,
  previewSwitchImpact,
} from '../sidecars/lens_panel/lib/accounts.mjs';
import { getRunningVersion } from '../sidecars/lens_panel/lib/updater.mjs';
import { runSyncCli, runSyncHubCli } from '../sidecars/lens_panel/lib/sync_cli.mjs';
import { runAccountCli, runConfigCli } from '../sidecars/lens_panel/lib/account_cli.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function printTopHelp() {
  process.stdout.write(`AGY Lens CLI v${getRunningVersion(PLUGIN_ROOT)} — Local-first Antigravity Telemetry

Usage:
  agy-lens [serve] [options]          Start standalone local web UI (SSH / reverse-proxy ready)
  agy-lens status [options]           Print Today/7d API-eq. cost & 7d quota summary in terminal
  agy-lens report [options]           Export cached usage as JSON, Markdown or CSV (redacted by default)
  agy-lens doctor [--deep] [--json]   Check local cache health and sync metadata
  agy-lens mcp [--data-dir <path>]    Run the read-only MCP server over stdio
  agy-lens account <subcmd> [options] Manage accounts (list, create, update, archive, merge, switch)
  agy-lens switch <account> [options] Log a manual account switch (e.g. --scope cli --at -30m)
  agy-lens config <get|set> [options] Read or update panel & auto-quota/sync preferences (--json)
  agy-lens sync <subcmd> [options]    Multi-device E2EE sync (profiles, migrate, github, webdav, s3, fs, ssh)
  agy-lens sync-hub [options]         Run built-in zero-dep self-hosted sync blob server
  agy-lens --version                  Print version
  agy-lens --help                     Show this help

Run \`agy-lens <subcommand> --help\` for detailed options (every command supports \`--json\` for AI Agent automation).
`);
}

const readOptions = {
  help: { type: 'boolean', short: 'h' },
  json: { type: 'boolean' },
  'data-dir': { type: 'string' },
};

function runReport(args) {
  const { values } = parseArgs({ args, options: {
    ...readOptions,
    format: { type: 'string' },
    range: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    'group-by': { type: 'string' },
    account: { type: 'string' },
    workspace: { type: 'string' },
    'device-scope': { type: 'string' },
    'no-redact': { type: 'boolean' },
    out: { type: 'string' },
  } });
  if (values.help) {
    process.stdout.write(`Usage: agy-lens report [--format json|md|csv] [--json] [--out <path>] [--data-dir <path>]
  --range today|5h|7d|30d|90d|all|custom  Default 7d
  --from <date|ms> --to <date|ms>        Inclusive local dates or Unix milliseconds
  --group-by <list>                      Comma-separated day, model, pool, accountAlias,
                                         workspaceAlias, source, pricingSource
  --account <id|name> --workspace <path>  Workspace requires local_only
  --device-scope local_only|all_devices|peer:<id>
  --no-redact                            Include safe account names and workspace basenames
  --json                                 Alias for --format json (default)
`);
    return;
  }
  const dataDir = values['data-dir'] || resolveDataDir({ create: false });
  const path = resolve(dataDir, 'telemetry_cache.db');
  const file = lstatSync(path, { throwIfNoEntry: false });
  const db = file
    ? file.isFile() && openReadOnlyCache(path)
    : openTelemetryCacheDb(dataDir, { readOnly: true, forceEphemeralMemory: true }).db;
  if (!db) throw new Error('Cache unavailable for a read-only report');
  try {
    let accountId = 'all';
    if (values.account && values.account.toLowerCase() !== 'all') {
      const account = findAccountByIdOrName(db, values.account);
      if (!account) throw new Error(`Account "${values.account}" not found`);
      accountId = account.id;
    }
    const { body } = renderUsageReport(db, loadPricingState(dataDir), {
      format: values.json ? 'json' : values.format,
      range: values.range,
      from: values.from,
      to: values.to,
      groupBy: values['group-by'],
      accountId,
      workspace: values.workspace,
      deviceScope: values['device-scope'],
      redact: values['no-redact'] ? '0' : '1',
    });
    if (values.out) writeFileSync(values.out, body);
    else process.stdout.write(body.endsWith('\n') ? body : body + '\n');
  } finally {
    db.close();
  }
}

function runDoctor(args) {
  const { values } = parseArgs({ args, options: { ...readOptions, deep: { type: 'boolean' } } });
  if (values.help) {
    process.stdout.write('Usage: agy-lens doctor [--deep] [--json] [--data-dir <path>]\n  --deep  Run SQLite quick_check\n');
    return;
  }
  const dataDir = values['data-dir'] || resolveDataDir({ create: false });
  // Let doctor open the on-disk cache read-only so a missing cache stays diagnosable.
  const report = runDoctorReport({ dataDir, pricingState: loadPricingState(dataDir), deepCheck: values.deep });
  process.stdout.write((values.json ? JSON.stringify(report, null, 2) : formatDoctorText(report)) + '\n');
}

function parseStatusArgs(argv) {
  const opts = { json: false, sources: null, dataDir: null, account: 'all', help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--account') opts.account = next();
    else if (a.startsWith('--account=')) opts.account = a.slice(10);
    else if (a === '--sources') {
      opts.sources = parseStrictSources(next());
    } else if (a.startsWith('--sources=')) {
      opts.sources = parseStrictSources(a.slice(10));
    } else if (a === '--data-dir') opts.dataDir = next();
    else if (a.startsWith('--data-dir=')) opts.dataDir = a.slice(11);
    else throw new Error(`Unknown option for status: ${a}`);
  }
  return opts;
}

function parseSwitchArgs(argv) {
  const opts = {
    target: '',
    scope: 'all',
    at: 'now',
    note: '',
    dryRun: false,
    json: false,
    dataDir: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--scope' || a === '--source') opts.scope = normalizeSwitchSource(next());
    else if (a.startsWith('--scope=')) opts.scope = normalizeSwitchSource(a.slice(8));
    else if (a.startsWith('--source=')) opts.scope = normalizeSwitchSource(a.slice(9));
    else if (a === '--at') opts.at = next();
    else if (a.startsWith('--at=')) opts.at = a.slice(5);
    else if (a === '--note') opts.note = next();
    else if (a.startsWith('--note=')) opts.note = a.slice(7);
    else if (a === '--data-dir') opts.dataDir = next();
    else if (a.startsWith('--data-dir=')) opts.dataDir = a.slice(11);
    else if (!a.startsWith('-') && !opts.target) opts.target = a;
    else throw new Error(`Unknown option for switch: ${a}`);
  }
  return opts;
}

async function runSwitch(argv) {
  const opts = parseSwitchArgs(argv);
  if (opts.help || !opts.target) {
    process.stdout.write(`Usage: agy-lens switch <account-id-or-name> [options]

Options:
  --scope all|cli|desktop   Scope of switch (default: all)
  --at <time>               Effective time: now, -30m, -2h, or YYYY-MM-DD HH:mm (default: now)
  --note <text>             Optional note
  --dry-run                 Preview affected turns/conversations without writing
  --json                    Output JSON
  --data-dir <path>         Custom data directory
`);
    if (!opts.help && !opts.target) process.exitCode = 1;
    return;
  }

  const runtime = createLensRuntime({
    pluginRoot: PLUGIN_ROOT,
    dataDir: opts.dataDir,
    mode: 'standalone',
    readOnly: opts.dryRun,
  });
  try {
    const acc = findAccountByIdOrName(runtime.cacheDb, opts.target);
    if (!acc) {
      const avail = listAccountsState(runtime.cacheDb).activeAccounts.map((a) => `${a.name} (${a.id})`);
      throw new Error(`Account "${opts.target}" not found. Available: ${avail.join(', ')}`);
    }
    const nowMs = Date.now();
    const effectiveFromMs = parseSwitchAtArg(opts.at, nowMs);
    const preview = previewSwitchImpact(
      runtime.cacheDb,
      { accountId: acc.id, source: opts.scope, effectiveFromMs },
      nowMs
    );
    if (opts.dryRun) {
      if (opts.json) {
        process.stdout.write(JSON.stringify({ dryRun: true, account: acc, preview }, null, 2) + '\n');
      } else {
        process.stdout.write(
          `[dry-run] Would switch ${opts.scope} -> ${acc.name} (${acc.id}) from ${new Date(effectiveFromMs).toLocaleString()}\n`
        );
        process.stdout.write(
          `  Impact: ${preview.affectedTurns} turns across ${preview.affectedConversations} conversations\n`
        );
      }
      return;
    }

    const res = addAccountSwitch(
      runtime.cacheDb,
      { accountId: acc.id, source: opts.scope, effectiveFromMs, note: opts.note },
      nowMs
    );
    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: true, account: acc, switchEntry: res.switchEntry, preview }, null, 2) + '\n');
    } else {
      process.stdout.write(
        `Logged switch #${res.switchEntry.id}: ${opts.scope} -> ${acc.name} (${acc.id}) effective ${new Date(effectiveFromMs).toLocaleString()}\n`
      );
      if (preview.affectedTurns > 0) {
        process.stdout.write(
          `  Re-attributed: ${preview.affectedTurns} turns across ${preview.affectedConversations} conversations\n`
        );
      }
    }
  } finally {
    runtime.close();
  }
}

function fmtUsd(v) {
  const n = Number(v || 0);
  return `$${n.toFixed(2)}`;
}

async function runStatus(argv) {
  const opts = parseStatusArgs(argv);
  if (opts.help) {
    process.stdout.write('Usage: agy-lens status [--json] [--sources cli,desktop] [--data-dir <path>]\n');
    return;
  }
  const runtime = createLensRuntime({
    pluginRoot: PLUGIN_ROOT,
    dataDir: opts.dataDir,
    mode: 'standalone',
    readOnly: true,
    sourcesOverride: opts.sources,
  });
  try {
    const cfg = runtime.loadConfig();
    const sources = runtime.enabledSourcesList(cfg, null);
    runIncrementalIndex(runtime.cacheDb, { sources });
    const pricingState = loadPricingState(runtime.dataDir);
    let accountId = 'all';
    let accountLabel = 'all';
    if (opts.account && opts.account.toLowerCase() !== 'all') {
      const found = findAccountByIdOrName(runtime.cacheDb, opts.account);
      if (!found) {
        throw new Error(`Account "${opts.account}" not found`);
      }
      accountId = found.id;
      accountLabel = found.name;
    }
    const today = getAnalytics(runtime.cacheDb, pricingState, {
      range: 'today',
      sources,
      modules: new Set(['model-cost']),
      accountId,
    });
    const week = getAnalytics(runtime.cacheDb, pricingState, {
      range: '7d',
      sources,
      modules: new Set(['model-cost']),
      accountId,
    });
    const quota = getQuotaStatus(runtime.cacheDb, pricingState, {
      windowType: null,
      quotaAnchorsByPool: cfg.quotaAnchorsByPool || {},
      quota5hRatioByPool: cfg.quota5hRatioByPool || {},
      quotaCalibMode: cfg.quotaCalibMode || 'auto',
      quotaManualFactors: cfg.quotaManualFactors || { M: false, C: false, O: false },
      accountId,
      dataDir: runtime.dataDir,
    });

    const sumTurns = (mc) => (mc?.models || []).reduce((acc, m) => acc + Number(m.turns || 0), 0);
    const mapQuotaSummaries = (sums, win) =>
      sums
        .filter((s) => s.windowType === win)
        .map((s) => ({
          pool: s.pool,
          windowType: s.windowType,
          cycleState: s.cycleState,
          cycleExpired: s.cycleExpired,
          cycleSpendUsd: s.cycleSpendUsd,
          cycleResetAt: s.cycleResetAt ?? null,
          remainingPct: s.cycleExpired
            ? null
            : (s.projectedRemainingPct ??
                (s.cycleState === 'awaiting_activity' && s.windowType === '5h'
                  ? 100
                  : s.hierarchical?.bootstrapRejected || s.hierarchical?.cutoffSuppressed
                    ? null
                    : (s.latestAnchor?.remainingPct ?? null))),
          projectedRemainingPct: s.projectedRemainingPct ?? null,
          estimatedPoolUsd: s.cycleExpired
            ? (s.estimation?.derivedFrom7d || s.hierarchical?.poolUsd != null
                ? s.estimation?.estimatedPoolUsd
                : s.previousCycleEstimation?.estimatedPoolUsd) ?? null
            : s.estimation?.estimatedPoolUsd ?? null,
          ratioTo7d: win === '5h' ? (s.coupling?.ratio ?? null) : undefined,
          limitingWindow: s.coupling?.limitingWindow ?? null,
        }));

    const payload = {
      version: runtime.runningVersion,
      cacheSource: runtime.cacheSource,
      sources,
      accountId,
      today: {
        costUsd: today.modelCost?.totalCostUsd || 0,
        cacheSavedUsd: today.modelCost?.cacheSavedUsd || 0,
        turns: sumTurns(today.modelCost),
      },
      last7d: {
        costUsd: week.modelCost?.totalCostUsd || 0,
        cacheSavedUsd: week.modelCost?.cacheSavedUsd || 0,
        turns: sumTurns(week.modelCost),
      },
      quota7d: mapQuotaSummaries(quota.summaries, '7d'),
      quota5h: mapQuotaSummaries(quota.summaries, '5h'),
      quota7dByAccount: Array.isArray(quota.byAccount)
        ? quota.byAccount.map((entry) => ({
            accountId: entry.account.id,
            accountName: entry.account.name,
            quota7d: mapQuotaSummaries(entry.summaries, '7d'),
            quota5h: mapQuotaSummaries(entry.summaries, '5h'),
          }))
        : undefined,
    };

    if (opts.json) {
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      return;
    }

    const fmtClock = (ms) => {
      if (!ms || !Number.isFinite(ms)) return '';
      const d = new Date(ms);
      const pad = (x) => String(x).padStart(2, '0');
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const fmtPool5hTail = (q5) => {
      if (!q5 || q5.cycleState === 'no_data') return '';
      const effPct = q5.remainingPct ?? q5.projectedRemainingPct;
      const pctPart =
        effPct != null
          ? `${effPct.toFixed(1)}% left`
          : q5.cycleState === 'awaiting_activity'
            ? 'ready (100%)'
            : q5.cycleExpired
              ? `new cycle (${fmtUsd(q5.cycleSpendUsd)} spent)`
              : '—';
      const estPart = q5.estimatedPoolUsd != null ? ` · est ~${fmtUsd(q5.estimatedPoolUsd)}` : '';
      const resetPart = q5.cycleResetAt ? ` reset ${fmtClock(q5.cycleResetAt)}` : '';
      return ` | 5h: ${pctPart}${estPart}${resetPart}`;
    };
    const printPoolLines = (q7List, q5List, indent) => {
      const q5Map = new Map((q5List || []).map((x) => [x.pool, x]));
      const poolsSeen = new Set();
      for (const q of q7List || []) {
        const q5 = q5Map.get(q.pool);
        if (q.cycleState === 'no_data' && (!q5 || q5.cycleState === 'no_data')) continue;
        poolsSeen.add(q.pool);
        const eff7dPct = q.remainingPct ?? q.projectedRemainingPct;
        const pctStr = q.cycleState === 'no_data'
          ? 'no 7d snapshot'
          : eff7dPct != null
            ? `${eff7dPct.toFixed(1)}% left`
            : q.cycleExpired && q.cycleState === 'awaiting_activity'
              ? 'ready (100%)'
              : q.cycleExpired
                ? 'new cycle (no snapshot)'
                : '—';
        const estStr = q.estimatedPoolUsd != null ? ` · est ~${fmtUsd(q.estimatedPoolUsd)}` : '';
        const tail5h = fmtPool5hTail(q5);
        process.stdout.write(`${indent}7d ${q.pool.padEnd(6)}: ${pctStr} · cycle spent ${fmtUsd(q.cycleSpendUsd)}${estStr}${tail5h}\n`);
      }
      for (const q5 of q5List || []) {
        if (poolsSeen.has(q5.pool) || q5.cycleState === 'no_data') continue;
        process.stdout.write(`${indent}5h ${q5.pool.padEnd(6)}: ${fmtPool5hTail(q5).replace(/^ \| 5h: /, '')}\n`);
      }
    };

    const accSuffix = accountId !== 'all' ? ` · account=${accountLabel}` : '';
    process.stdout.write(`AGY Lens v${payload.version} (${sources.join('+') || 'none'}${accSuffix})\n`);
    process.stdout.write(
      `  Today : ${fmtUsd(payload.today.costUsd)} API-eq. (${payload.today.turns} turns, saved ${fmtUsd(payload.today.cacheSavedUsd)})\n`
    );
    process.stdout.write(
      `  7d    : ${fmtUsd(payload.last7d.costUsd)} API-eq. (${payload.last7d.turns} turns, saved ${fmtUsd(payload.last7d.cacheSavedUsd)})\n`
    );
    if (Array.isArray(payload.quota7dByAccount)) {
      for (const accEntry of payload.quota7dByAccount) {
        const hasAny =
          accEntry.quota7d.some((q) => q.cycleState !== 'no_data') ||
          accEntry.quota5h.some((q) => q.cycleState !== 'no_data');
        if (!hasAny) continue;
        process.stdout.write(`  [Account: ${accEntry.accountName}]\n`);
        printPoolLines(accEntry.quota7d, accEntry.quota5h, '    ');
      }
    } else {
      printPoolLines(payload.quota7d, payload.quota5h, '  ');
    }
  } finally {
    runtime.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const first = args[0] || '';
  if (first === '-v' || first === '--version') {
    process.stdout.write(`${getRunningVersion(PLUGIN_ROOT)}\n`);
    return;
  }
  if (first === '-h' || first === '--help' || first === 'help') {
    printTopHelp();
    return;
  }
  if (first === 'report') return runReport(args.slice(1));
  if (first === 'doctor') return runDoctor(args.slice(1));
  if (first === 'mcp') {
    try {
      const { values } = parseArgs({ args: args.slice(1), options: { 'data-dir': readOptions['data-dir'] } });
      const { startMcpServer } = await import('../sidecars/lens_panel/lib/mcp_server.mjs');
      await startMcpServer({ dataDir: values['data-dir'] });
    } catch {
      process.stderr.write('[agy-lens] MCP server failed. Usage: agy-lens mcp [--data-dir <path>]\n');
      process.exitCode = 1;
    }
    return;
  }
  if (first === 'status') {
    await runStatus(args.slice(1));
    return;
  }
  if (first === 'switch') {
    await runSwitch(args.slice(1));
    return;
  }
  if (first === 'account') {
    await runAccountCli(args.slice(1), { pluginRoot: PLUGIN_ROOT, runSwitch });
    return;
  }
  if (first === 'config') {
    await runConfigCli(args.slice(1), { pluginRoot: PLUGIN_ROOT });
    return;
  }
  if (first === 'sync') {
    await runSyncCli(args.slice(1), { pluginRoot: PLUGIN_ROOT });
    return;
  }
  if (first === 'sync-hub') {
    await runSyncHubCli(args.slice(1));
    return;
  }
  const serveArgs = first === 'serve' ? args.slice(1) : args;
  const opts = parseStandaloneArgs(serveArgs);
  if (opts.help) {
    printStandaloneHelp();
    return;
  }
  const handle = await startStandaloneServer(opts);
  process.stdout.write(`[agy-lens] v${handle.runtime.runningVersion} standalone server listening on ${handle.url}\n`);
  process.stdout.write(`[agy-lens] dataDir=${handle.runtime.dataDir} readOnly=${handle.readOnly}\n`);
  if (handle.authRequired) {
    if (handle.autoGeneratedToken) {
      process.stdout.write(`[agy-lens] auth enabled (auto-generated token)\n`);
      process.stdout.write(`[agy-lens] login URL: ${handle.url}?token=${encodeURIComponent(handle.token)}\n`);
    } else {
      process.stdout.write(`[agy-lens] auth enabled (using configured token)\n`);
    }
  } else if (isLoopbackHost(handle.host)) {
    process.stdout.write(`[agy-lens] SSH tunnel hint: ssh -L ${handle.port}:127.0.0.1:${handle.port} <user>@<host>\n`);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[agy-lens] error: ${err?.message || err}\n`);
  process.exit(1);
});
