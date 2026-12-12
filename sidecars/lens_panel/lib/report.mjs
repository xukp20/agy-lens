/** Read-only usage reports. Only the projected, redacted envelope leaves this module. */
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { hasAccountSchema, normalizeAccountIdFilter, UNATTRIBUTED_ACCOUNT_ID } from './accounts.mjs';
import { localDateKey, resolveTimeRange } from './indexer.mjs';
import { calculateTurnCost, resolveRate, withPricingObservations } from './pricing.mjs';
import {
  COARSE_BUCKET_MS,
  evaluateRemoteRollupRow,
  listSyncPeers,
  loadSyncAliasResolver,
  normalizeDeviceScope,
  parsePeerFromScope,
  queryRemoteRollupsForAnalytics,
} from './sync_schema.mjs';
import { loadCanonicalIndexedFilesMap, queryRawTurnsInRange, withReadSnapshot } from './turn_query.mjs';

const DIMENSIONS = ['day', 'model', 'pool', 'accountAlias', 'workspaceAlias', 'source', 'pricingSource'];
const MEASURES = [
  'turns', 'incompleteTurns', 'uncachedIn', 'cacheRead', 'cacheCreate', 'totalOut',
  'thinkingOut', 'visibleOut', 'longContextTurns', 'unpricedTurns', 'unpricedTokens',
  'estimatedUsd', 'cacheSavedUsd',
];
const UNKNOWN = '(unknown)';

// Hash resolved rates in a stable order, including historical changes. Ignore notes,
// fetch timestamps, display metadata and rates shadowed by an override.
function pricingFingerprint(state) {
  const defaults = state.defaults?.models || {};
  const remote = state.remote?.models || {};
  const ids = new Set([...Object.keys(defaults), ...Object.keys(remote), ...Object.keys(state.overrides || {})]);
  const hash = createHash('sha256');
  for (const pair of [...(state.dynamicEnumMap || [])].sort()) hash.update(JSON.stringify(pair));
  for (const id of [...ids].sort()) {
    const dates = (defaults[id]?.rates || []).map((r) => r.effective_from);
    if (remote[id]) dates.push(remote[id].effective_from || state.remote.fetchedAt);
    const times = new Set([1, ...dates.filter(Boolean).map((d) => new Date(d).getTime()).filter(Number.isFinite)]);
    let previous;
    for (const ts of [...times].sort((a, b) => a - b)) {
      const rate = resolveRate(id, ts || 1, state);
      if (!rate) continue;
      const values = JSON.stringify([
        rate.pool, rate.source, rate.input_per_1m, rate.output_per_1m, rate.thinking_per_1m,
        rate.cache_read_per_1m, rate.cache_write_per_1m, rate.long_context_threshold,
        rate.input_above_per_1m, rate.output_above_per_1m, rate.thinking_above_per_1m,
        rate.cache_read_above_per_1m, rate.cache_write_above_per_1m,
      ]);
      if (values !== previous) hash.update(JSON.stringify([id, Math.floor(ts / 86400000), values]));
      previous = values;
    }
  }
  return hash.digest('hex');
}

function safeLabel(value) {
  if (typeof value !== 'string' || !value.trim() || /[\\/]|\S@\S|[\r\n\0]/.test(value)) return '';
  return value;
}

function aliases(prefix, labelFor) {
  const names = new Map();
  const used = new Set([UNKNOWN, 'Unattributed', 'Other']);
  return (key) => {
    if (!key || key === UNKNOWN) return UNKNOWN;
    if (names.has(key)) return names.get(key);
    const base = safeLabel(labelFor?.(key)) || `${prefix} #${names.size + 1}`;
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base} (${i})`;
    names.set(key, name);
    used.add(name);
    return name;
  };
}

function emptyMeasures() {
  return Object.fromEntries(MEASURES.map((key) => [key, 0]));
}

function sumRows(rows) {
  const total = emptyMeasures();
  for (const row of rows) {
    for (const key of MEASURES) total[key] += row[key] ?? 0;
  }
  if (total.turns && total.unpricedTurns === total.turns) total.estimatedUsd = null;
  return total;
}

function addUsage(row, t, cost, remote) {
  const count = remote ? t.turns_count : 1;
  const input = t.uncached_in ?? 0;
  const read = t.cache_read ?? 0;
  const create = t.cache_create ?? 0;
  const output = t.total_out ?? 0;
  const thinking = t.thinking_out ?? 0;
  row.turns += count;
  if (!remote && t.completed_at_ms == null) row.incompleteTurns++;
  row.uncachedIn += input;
  row.cacheRead += read;
  row.cacheCreate += create;
  row.totalOut += output;
  row.thinkingOut += thinking;
  row.visibleOut += t.visible_out ?? Math.max(0, output - thinking);
  row.longContextTurns += remote ? cost.longContextTurns : Number(cost.longContext);
  if (cost.unpriced) {
    row.unpricedTurns += count;
    row.unpricedTokens += input + read + create + output;
    if (row.unpricedTurns === row.turns) row.estimatedUsd = null;
  } else {
    row.estimatedUsd = (row.estimatedUsd ?? 0) + cost.costUsd;
    row.cacheSavedUsd += cost.cacheSavedUsd;
  }
}

/** Inclusive millisecond bounds, local calendar days, UTC effective pricing dates. */
export function buildUsageReport(cacheDb, pricingState, opts = {}) {
  const {
    nowMs = Date.now(), range = '7d', workspace = '', includeLabels = false,
    totalsOnly = false, maxRows = 500, groupBy = ['model'], sources = ['desktop', 'cli'],
  } = opts;
  if (!Array.isArray(groupBy) || groupBy.some((key) => !DIMENSIONS.includes(key))) {
    throw new RangeError('Invalid report groupBy dimension');
  }
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new RangeError('Invalid maxRows');
  const dimensions = totalsOnly ? [] : [...new Set(groupBy)];
  const activeSources = [...new Set(sources.filter((s) => s === 'cli' || s === 'desktop'))];
  const deviceScope = opts.deviceScope === 'peers_only'
    ? 'peers_only' : normalizeDeviceScope(opts.deviceScope ?? 'local_only', null);
  if (!deviceScope) throw new RangeError('Invalid deviceScope');
  const peer = parsePeerFromScope(deviceScope);
  const includeRemote = deviceScope !== 'local_only';
  if (workspace && includeRemote) throw new RangeError('A workspace filter requires local_only scope');
  const accountId = normalizeAccountIdFilter(opts.accountId);
  const bounds = resolveTimeRange(range, null, null, nowMs);
  const fromMs = opts.fromMs ?? (opts.toMs == null ? bounds.fromMs : 0);
  const toMs = opts.toMs ?? bounds.toMs;
  if (![fromMs, toMs, nowMs].every(Number.isSafeInteger) || fromMs > toMs) {
    throw new RangeError('Invalid report time range');
  }
  const snapshot = structuredClone(pricingState);
  // Model identifiers are data, never inherited properties such as "constructor".
  for (const models of [snapshot.overrides, snapshot.defaults?.models, snapshot.remote?.models]) {
    if (models) Object.setPrototypeOf(models, null);
  }
  return withReadSnapshot(cacheDb, () => {
    const pricing = withPricingObservations(snapshot, cacheDb);
    const indexAsOf = cacheDb.prepare("SELECT 1 FROM sqlite_master WHERE name = 'indexed_files'").get()
      ? cacheDb.prepare('SELECT MAX(indexed_at) AS ts FROM indexed_files').get().ts
      : null;
    const warnings = [];
    const groups = new Map();
    const costs = [];
    const names = new Map();
    if (includeLabels === true && dimensions.includes('accountAlias') && hasAccountSchema(cacheDb)) {
      for (const { id, name } of cacheDb.prepare('SELECT id, name FROM accounts').all()) {
        if (name !== id) names.set(id, name);
      }
    }
    const accountAlias = aliases('Account', (id) => names.get(id));
    const workspaceAlias = aliases('Project', includeLabels === true ? (path) => win32.basename(path) : null);

    function collect(t, cost, account, project, remote) {
      const ts = remote ? t.bucket_ms : t.completed_at_ms ?? t.created_at_ms;
      const values = groupValues(t, cost, ts, account, project);
      const key = JSON.stringify(values);
      let row = groups.get(key);
      if (!row) {
        row = { ...values, ...emptyMeasures() };
        groups.set(key, row);
      }
      addUsage(row, t, cost, remote);
      if (!includeRemote && !cost.unpriced) costs.push(cost.costUsd);
    }

    function groupValues(t, cost, ts, account, project) {
      const values = {};
      for (const key of dimensions) {
        switch (key) {
          case 'day': values.day = localDateKey(ts); break;
          case 'model': values.model = safeLabel(t.canonical_model_id) || 'unknown'; break;
          case 'pool': values.pool = cost.pool === 'argon' ? 'gemini' : safeLabel(cost.pool) || UNKNOWN; break;
          case 'accountAlias':
            values.accountAlias = account === UNATTRIBUTED_ACCOUNT_ID ? 'Unattributed' : accountAlias(account);
            break;
          case 'workspaceAlias': values.workspaceAlias = workspaceAlias(project); break;
          case 'source': values.source = t.source; break;
          case 'pricingSource': values.pricingSource = cost.unpriced ? 'unpriced' : cost.pricingSource; break;
        }
      }
      return values;
    }

    // The raw helper treats [] as unrestricted. Never enter either query with no enabled sources.
    if (activeSources.length && !peer && deviceScope !== 'peers_only') {
      const files = workspace || dimensions.includes('workspaceAlias') ? loadCanonicalIndexedFilesMap(cacheDb) : null;
      const turns = queryRawTurnsInRange(cacheDb, {
        startExcl: Math.max(0, fromMs - 1), endIncl: toMs, allowedSources: activeSources,
        accountId, includeNullCompleted: true, enrichAccount: true,
      });
      for (const t of turns) {
        if (accountId !== 'all' && t.resolved_acc !== accountId) continue;
        const project = files?.get(`${t.source}:${t.conversation_id}`)?.workspace;
        if (workspace && workspace !== project) continue;
        collect(t, calculateTurnCost(t, pricing), t.resolved_acc, project, false);
      }
    }

    let remoteTurns = 0;
    if (activeSources.length && includeRemote) {
      const peers = listSyncPeers(cacheDb, { nowMs, includeIgnored: false });
      if (peers.some((p) => (!peer || p.machineId === peer) && !p.forkDetected && p.stale)) {
        warnings.push('Some sync peers are stale. Remote usage may be incomplete.');
      }
      const resolver = loadSyncAliasResolver(cacheDb);
      const rollups = queryRemoteRollupsForAnalytics(cacheDb, {
        fromMs, toMs, sources: activeSources, accountId, deviceScope,
      });
      let partialHour = false;
      let mismatch = false;
      for (const r of rollups) {
        const cost = evaluateRemoteRollupRow(r, pricing);
        // The bucket evaluator returns a default source even for overridden rates.
        cost.pricingSource = resolveRate(r.canonical_model_id || 'unknown', r.bucket_ms || 1, pricing)?.source;
        mismatch ||= cost.longCtxThresholdMismatch;
        partialHour ||= r.first_turn_ms < fromMs || r.last_turn_ms > toMs ||
          (r.bucket_size_ms === COARSE_BUCKET_MS &&
            (r.bucket_ms < fromMs || r.bucket_ms + r.bucket_size_ms - 1 > toMs));
        collect(r, cost, resolver.resolveAccountId(r.machine_id, r.account_id), '', true);
        remoteTurns += r.turns_count;
      }
      if (partialHour) warnings.push('Partial-hour edges include whole overlapping remote buckets.');
      if (mismatch) warnings.push('Some remote long-context thresholds differ. Short rates were used.');
      if (remoteTurns) warnings.push('Request cost concentration is unavailable for remote rollups.');
    }

    let rows = [...groups.values()];
    if (rows.length > maxRows) {
      rows.sort((a, b) => b.estimatedUsd - a.estimatedUsd || b.turns - a.turns);
      const other = sumRows(rows.splice(maxRows - 1));
      rows.push({ ...Object.fromEntries(dimensions.map((key) => [key, 'Other'])), ...other });
      warnings.push('Additional groups are combined in Other to respect the row limit.');
    }
    const totals = sumRows(rows);
    const coverage = {
      localTurns: totals.turns - remoteTurns, remoteTurns,
      pricedTurns: totals.turns - totals.unpricedTurns, unpricedTurns: totals.unpricedTurns,
      unpricedTokens: totals.unpricedTokens,
    };
    const report = {
      schemaVersion: 1, generatedAt: nowMs, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      fromMs, toMs, sources: activeSources, deviceScope: peer ? 'peer' : deviceScope,
      groupBy: dimensions, indexAsOf, pricingVersion: safeLabel(pricing.defaults?.version) || null,
      pricingFingerprint: pricingFingerprint(pricing), currency: 'USD', coverage, warnings, totals,
      rows: totalsOnly ? [] : rows,
    };
    if (costs.length >= 100 && totals.estimatedUsd > 0) {
      costs.sort((a, b) => b - a);
      const top = costs.slice(0, Math.ceil(costs.length / 100)).reduce((sum, cost) => sum + cost, 0);
      report.concentration = { sampleSize: costs.length, top1PctCostShare: top / totals.estimatedUsd };
    }
    return report;
  });
}

export function formatReportJson(report) {
  return JSON.stringify(report, null, 2);
}

function csvCell(value) {
  let s = String(value ?? '');
  if (typeof value === 'string' && /^\s*[=+@-]/u.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

export function formatReportCsv(report) {
  const meta = ['fromMs', 'toMs', 'timeZone', 'deviceScope', 'sources', 'currency'];
  const columns = [...report.groupBy, ...MEASURES];
  const prefix = meta.map((k) => k === 'sources' ? report.sources.join(',') : report[k]);
  const rows = report.rows.length || report.groupBy.length ? report.rows : [report.totals];
  const lines = [[...meta, ...columns], ...rows.map((r) => [...prefix, ...columns.map((k) => r[k])])];
  return lines.map((line) => line.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function markdownCell(value) {
  return String(value ?? '—').replace(/[\r\n]+/g, ' ').replace(/[\\`*_{}[\]()<>#+!|~&]/g, '\\$&');
}

export function formatReportMarkdown(report) {
  const { totals, coverage, concentration } = report;
  // Keep the table lossless. Limit display precision only in the headline.
  const usd = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
  const estimate = totals.estimatedUsd == null ? 'Unpriced' : `USD ${usd.format(totals.estimatedUsd)} estimated`;
  const lines = [
    '# Usage report', '',
    `**${totals.turns} turns** · **${estimate}** · USD ${usd.format(totals.cacheSavedUsd)} saved by caching`,
    '',
    `${new Date(report.fromMs).toISOString()} – ${new Date(report.toMs).toISOString()} · ${markdownCell(report.timeZone)} · ${markdownCell(report.deviceScope)} · ${report.sources.join(', ') || 'no sources'}`,
    '',
    `Pricing coverage is ${coverage.pricedTurns} of ${totals.turns} turns. Estimates exclude ${totals.unpricedTurns} unpriced turns (${totals.unpricedTokens} tokens). ${totals.incompleteTurns} turns are incomplete.`,
  ];
  if (concentration) {
    lines.push('', `Top 1% of ${concentration.sampleSize} priced requests account for ${(concentration.top1PctCostShare * 100).toFixed(2)}% of estimated cost.`);
  }
  for (const warning of report.warnings) lines.push('', `- ${markdownCell(warning)}`);
  const columns = [...report.groupBy, ...MEASURES];
  const line = (values) => '| ' + values.map(markdownCell).join(' | ') + ' |';
  lines.push('', line(columns), line(columns.map(() => '---')));
  for (const row of report.rows) lines.push(line(columns.map((key) => row[key])));
  if (!report.rows.length || report.groupBy.length) {
    lines.push(line([...report.groupBy.map((_, i) => i ? '' : 'Total'), ...MEASURES.map((key) => totals[key])]));
  }
  return lines.join('\n') + '\n';
}
