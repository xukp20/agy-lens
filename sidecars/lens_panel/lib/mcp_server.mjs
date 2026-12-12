/** Opt-in MCP over stdio. Read handles are scoped to each call, with no dashboard or sync runtime. */
import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listAccountsState } from './accounts.mjs';
import { computeCacheObservatory } from './cache_observatory.mjs';
import { openReadOnlyCache, runDoctorReport } from './doctor.mjs';
import {
  getAnalytics, isDiskCacheReadyForSources, openTelemetryCacheDb,
  parseLocalDateRange, resolveDataDir, resolveTimeRange,
} from './indexer.mjs';
import { loadPricingState } from './pricing.mjs';
import { getQuotaStatus } from './quota.mjs';
import { buildUsageReport, formatReportMarkdown } from './report.mjs';
import { DEFAULT_CONFIG, deepMergeConfig } from './server_core.mjs';
import { getRunningVersion } from './updater.mjs';

const VERSIONS = ['2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'agy-lens', version: getRunningVersion(join(import.meta.dirname, '../../..')) };
const MAX_BYTES = 64 * 1024;
const MAX_INPUT_FRAME_BYTES = 256 * 1024;
const UNREADY = 'Telemetry cache unavailable or not indexed. Open AGY Lens or run indexing first, then retry.';
const RANGES = ['today', '5h', '7d', '30d', '90d', 'all'];
const GROUPS = ['day', 'model', 'pool', 'accountAlias', 'workspaceAlias', 'source', 'pricingSource'];
const GROUP_LIST = new RegExp('^(' + GROUPS.join('|') + ')(, *(' + GROUPS.join('|') + ')){0,6}$');
const SCOPE = /^(local_only|all_devices|peer:[a-zA-Z0-9_-]{3,48})$/;
const DATE = /^(?:\d{1,16}|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?)$/;
const bound = {
  description: 'Inclusive local date or Unix milliseconds',
  oneOf: [
    { type: 'integer', minimum: 0, maximum: 8640000000000000 },
    { type: 'string', maxLength: 19, pattern: DATE.source },
  ],
};
const limit = (maximum) => ({ type: 'integer', minimum: 1, maximum });
const tool = (name, description, properties) => ({
  name, description, inputSchema: { type: 'object', properties, additionalProperties: false },
});
const TOOLS = [
  tool('get_usage_summary', 'Usage and USD estimates with report-local aliases. Defaults to 7d by model. Use custom for date bounds.', {
    range: { type: 'string', enum: [...RANGES, 'custom'] },
    from: bound, to: bound,
    groupBy: {
      oneOf: [
        { type: 'array', minItems: 1, maxItems: GROUPS.length, uniqueItems: true, items: { type: 'string', enum: GROUPS } },
        { type: 'string', maxLength: 100, pattern: GROUP_LIST.source },
      ],
    },
    deviceScope: { type: 'string', pattern: SCOPE.source, maxLength: 53 },
    format: { type: 'string', enum: ['json', 'markdown'] },
    limit: limit(64),
  }),
  tool('get_quota_status', 'Account aliases, 5h and 7d quota, pacing and recommendations. Times are Unix ms.', {
    limit: limit(24),
  }),
  tool('get_cache_observatory', 'Local prompt cache hit rates and waste by model and idle gap. Defaults to 7d.', {
    range: { type: 'string', enum: RANGES }, limit: limit(16),
  }),
  tool('get_doctor_report', 'Redacted local cache diagnostics. Set deep for SQLite quick_check.', {
    deep: { type: 'boolean' },
  }),
];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseBound(value, edge) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    if (!DATE.test(value)) return NaN;
    value = /^\d+$/.test(value) ? Number(value) : parseLocalDateRange(value)?.[edge];
  }
  return Number.isSafeInteger(value) && value >= 0 && value <= bound.oneOf[0].maximum ? value : NaN;
}

function parseArguments(tool, args) {
  const props = tool.inputSchema.properties;
  if (!isObject(args) || Object.keys(args).some((k) => !Object.hasOwn(props, k))) return null;
  const { range, deviceScope, format, deep } = args;
  const rows = args.limit === undefined ? props.limit?.maximum : args.limit;
  if (props.limit && (!Number.isInteger(rows) || rows < 1 || rows > props.limit.maximum)) return null;
  if (range !== undefined && !props.range.enum.includes(range)) return null;
  if (deep !== undefined && typeof deep !== 'boolean') return null;
  if (format !== undefined && !props.format.enum.includes(format)) return null;
  if (deviceScope !== undefined && (typeof deviceScope !== 'string' || !SCOPE.test(deviceScope))) return null;
  let { groupBy } = args;
  if (typeof groupBy === 'string') {
    if (groupBy.length > 100 || !GROUP_LIST.test(groupBy)) return null;
    groupBy = groupBy.split(/, */);
  }
  if (groupBy !== undefined && (!Array.isArray(groupBy) || !groupBy.length || groupBy.length > GROUPS.length ||
      groupBy.some((g) => !GROUPS.includes(g)) || new Set(groupBy).size !== groupBy.length)) return null;
  const fromMs = parseBound(args.from, 'start');
  const toMs = parseBound(args.to, 'end');
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || (fromMs ?? 0) > (toMs ?? Date.now())) return null;
  if (fromMs !== undefined || toMs !== undefined) {
    if (range !== undefined && range !== 'custom') return null;
  } else if (range === 'custom') return null;
  return { range, fromMs, toMs, groupBy, deviceScope, format, deep, limit: rows };
}

// loadConfig is private to createLensRuntime. Reuse its settings merger without starting that runtime.
function loadConfig(dataDir) {
  try {
    return deepMergeConfig(DEFAULT_CONFIG, JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')));
  } catch {
    return DEFAULT_CONFIG;
  }
}

function modelLabel(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(id) ? id : 'unknown';
}

function usage(db, pricing, sources, { range, fromMs, toMs, groupBy, deviceScope, format, limit }) {
  const report = buildUsageReport(db, pricing, {
    sources, range, fromMs, toMs, groupBy, deviceScope, maxRows: limit, redact: true, includeLabels: false,
  });
  for (const row of report.rows) {
    if ('model' in row) row.model = modelLabel(row.model);
    if ('pool' in row && !['gemini', '3p', 'Other'].includes(row.pool)) row.pool = '(unknown)';
  }
  return format === 'markdown' ? formatReportMarkdown(report) : report;
}

function quotaWindow(s) {
  const suppressed = s.hierarchical?.bootstrapRejected || s.hierarchical?.cutoffSuppressed;
  const remaining = s.cycleState === 'awaiting_activity' ? 100
    : s.cycleExpired || suppressed ? null : s.latestAnchor?.remainingPct;
  return {
    pool: s.pool, windowType: s.windowType, cycleState: s.cycleState,
    remainingPct: remaining ?? null, projectedRemainingPct: s.projectedRemainingPct ?? null,
    cycleResetAt: s.cycleResetAt ?? null, cycleSpendUsd: s.cycleSpendUsd,
    estimatedPoolUsd: s.estimation?.estimatedPoolUsd ?? null, ratioTo7d: s.coupling?.ratio ?? null,
    pacing: { status: s.pacing.status, etaRange: s.pacing.etaRange },
  };
}

function quota(db, pricing, dataDir, config, limit) {
  const { quotaAnchorsByPool, quota5hRatioByPool, quotaCalibMode, quotaManualFactors } = config;
  const status = getQuotaStatus(db, pricing, {
    dataDir, compact: true, quotaAnchorsByPool, quota5hRatioByPool, quotaCalibMode, quotaManualFactors,
  });
  const entries = status.byAccount ?? [{
    account: listAccountsState(db).activeAccounts.find((a) => a.id === status.accountId),
    summaries: status.summaries,
  }];
  const aliases = new Map(entries.map(({ account }, i) => [account?.id, `Account #${i + 1}`]));
  const byAccount = entries.slice(0, limit).map(({ account, summaries }) => ({
    accountAlias: aliases.get(account?.id), tier: account?.tier ?? 'unknown',
    summaries: summaries.map(quotaWindow),
  }));
  const byPool = {};
  for (const pool of ['gemini', '3p']) {
    if (status.byAccount == null) {
      byPool[pool] = { accountAlias: null, reason: 'single_account' };
      continue;
    }
    const { accountId, reason } = status.recommendation.byPool[pool];
    byPool[pool] = { accountAlias: aliases.get(accountId) ?? null, reason };
  }
  return {
    estimationMode: status.estimationSettings.mode, byAccount, truncated: entries.length > limit,
    recommendation: { byPool },
  };
}

function observatory(db, pricing, dataDir, liveWal, { range, sources, gapBreakpointsSec }) {
  // getAnalytics invokes the incremental scanner unless the indexer tagged its handle read-only.
  // On a closed WAL DB that opener would create sidecars. Use its exact aggregate query directly.
  if (!liveWal) {
    return computeCacheObservatory(db, pricing, { ...resolveTimeRange(range), sources, gapBreakpointsSec });
  }
  // The caller's read transaction pins the existing WAL and read-only shared memory.
  const reader = openTelemetryCacheDb(dataDir, { readOnly: true });
  try {
    if (reader.ephemeralMemory) throw new Error(UNREADY);
    return getAnalytics(reader.db, pricing, {
      range, sources, modules: new Set(['cache-observatory']), gapBreakpointsSec,
    }).cacheObservatory;
  } finally {
    reader.db.close();
  }
}

function cacheMetrics(row) {
  return {
    hits: row.hits, misses: row.misses, hitRate: row.hitRate, weightedHitRatio: row.weightedHitRatio,
    wastedTokens: row.wastedTokens, missPenaltyUsd: row.missPenaltyUsd,
  };
}

function projectObservatory({ summary, gapBuckets, matrix }, limit) {
  return {
    summary: {
      followUpTurns: summary.followUpTurns, weightedFollowUpHitRatio: summary.weightedFollowUpHitRatio,
      unexpectedFullMisses: summary.unexpectedFullMisses, wastedTokens: summary.wastedTokens,
      missPenaltyUsd: summary.missPenaltyUsd,
    },
    gapBuckets,
    matrix: matrix.slice(0, limit).map((m) => ({
      canonicalId: modelLabel(m.canonicalId), followUpTurns: m.followUpTurns, ...cacheMetrics(m),
      buckets: m.buckets.map((b) => ({ key: b.key, total: b.total, ...cacheMetrics(b) })),
    })),
    truncated: matrix.length > limit,
  };
}

function content(value, isError = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return { content: [{ type: 'text', text }], isError };
}

function callTool(name, args, dataDir) {
  let db;
  try {
    const path = join(dataDir, 'telemetry_cache.db');
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return content(UNREADY, true);
    const wal = lstatSync(path + '-wal', { throwIfNoEntry: false });
    db = openReadOnlyCache(path, wal);
    if (!db) return content(UNREADY, true);
    db.exec('BEGIN DEFERRED');
    // The dashboard's hot-attach check alone also accepts accounts/anchors without telemetry.
    const config = loadConfig(dataDir);
    const sources = ['desktop', 'cli'].filter((s) => config.sources[s]);
    const hasTurn = db.prepare('SELECT 1 FROM turns WHERE source = ? LIMIT 1');
    if (!sources.some((s) => hasTurn.get(s)) || !isDiskCacheReadyForSources(db, sources)) {
      return content(UNREADY, true);
    }
    const pricing = loadPricingState(dataDir, db);
    switch (name) {
      case 'get_usage_summary': return content(usage(db, pricing, sources, args));
      case 'get_quota_status': return content(quota(db, pricing, dataDir, config, args.limit));
      case 'get_cache_observatory': {
        const metrics = observatory(db, pricing, dataDir, wal?.size, {
          range: args.range, sources, gapBreakpointsSec: config.obsGapBreakpointsSec,
        });
        return content(projectObservatory(metrics, args.limit));
      }
      case 'get_doctor_report': {
        const { ok, severity, issues, index, storage, sync } = runDoctorReport({
          cacheDb: db, dataDir, pricingState: pricing, deepCheck: args.deep,
        });
        const { peerCount, staleCount, forkDetected, incompleteListing } = sync;
        return content({ ok, severity, issues, index, storage, sync: { peerCount, staleCount, forkDetected, incompleteListing } });
      }
    }
  } catch {
    // Driver and filesystem errors can contain paths or raw database values.
    return content(UNREADY, true);
  } finally {
    db?.close();
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function parseLine(line, dataDir) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  return handleMcpRequest(request, dataDir);
}

export function handleMcpRequest(request, dataDir = resolveDataDir({ create: false })) {
  if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return rpcError(null, -32600, 'Invalid request');
  }
  const { id, method, params = {} } = request;
  // Notifications, including notifications/initialized, never receive replies.
  if (id === undefined) return null;
  if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 1024))) {
    return rpcError(null, -32600, 'Invalid request');
  }
  const invalid = () => rpcError(id, -32602, 'Invalid params');
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  if (!isObject(params) || (params._meta !== undefined && !isObject(params._meta))) return invalid();
  switch (method) {
    case 'initialize':
      if (typeof params.protocolVersion !== 'string' || !params.protocolVersion ||
          (params.capabilities !== undefined && !isObject(params.capabilities)) ||
          (params.clientInfo !== undefined && !isObject(params.clientInfo))) return invalid();
      return reply({
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} }, serverInfo: SERVER_INFO,
      });
    case 'ping': return reply({});
    case 'tools/list':
      if (params.cursor !== undefined && typeof params.cursor !== 'string') return invalid();
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return invalid();
      const args = parseArguments(tool, params.arguments === undefined ? {} : params.arguments);
      if (!args) return reply(content('Invalid tool arguments. Check the input schema in tools/list.', true));
      const frame = reply(callTool(tool.name, args, dataDir));
      // Include JSON string escaping, the request ID and the newline in the wire limit.
      if (Buffer.byteLength(JSON.stringify(frame)) + 1 > MAX_BYTES) {
        return reply(content('Result exceeds 64 KB. Retry with a smaller limit or narrower range.', true));
      }
      return frame;
    }
    default: return rpcError(id, -32601, 'Method not found');
  }
}

async function* readFrames(input, dataDir) {
  const buffer = Buffer.allocUnsafe(MAX_INPUT_FRAME_BYTES);
  let size = 0;
  let oversized = false;
  const finish = () => oversized
    ? rpcError(null, -32600, 'Invalid request: frame too large')
    : parseLine(buffer.toString('utf8', 0, size), dataDir);

  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? chunk.length : newline;
      if (size + end - start > MAX_INPUT_FRAME_BYTES) oversized = true;
      if (!oversized) size += chunk.copy(buffer, size, start, end);
      if (newline < 0) break;
      yield finish();
      size = 0;
      oversized = false;
      start = newline + 1;
    }
  }
  if (size || oversized) yield finish();
}

export async function startMcpServer({ dataDir = resolveDataDir({ create: false }) } = {}) {
  const stop = () => process.stdin.push(null);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.on('error', stop);
  try {
    for await (const frame of readFrames(process.stdin, dataDir)) {
      if (frame && !process.stdout.write(JSON.stringify(frame) + '\n')) await once(process.stdout, 'drain');
    }
  } finally {
    process.stdin.destroy();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.stdout.off('error', stop);
  }
}
