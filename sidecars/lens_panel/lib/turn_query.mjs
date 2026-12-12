/**
 * Shared high-performance SQLite turn query primitives for AGY Lens.
 *
 * Responsibilities:
 * - Account-interval span clipping + conversation override disjoint set algebra
 *   (eliminating O(N*K) `LEFT JOIN account_intervals` range joins).
 * - Two-partition `completed_at_ms` range queries (eliminating `COALESCE` full scans)
 *   with explicit per-caller `includeNullCompleted` semantics.
 * - Zero-contention WAL read snapshots (`BEGIN DEFERRED ... COMMIT`) so multi-statement
 *   split reads observe one atomic snapshot across concurrent connections.
 * - Per-DB cached prepared statements, column metadata inspection for minimal legacy DBs,
 *   canonical `indexed_files` resolution, and in-memory `resolved_acc` enrichment.
 */
import {
  DEFAULT_ACCOUNT_ID,
  UNATTRIBUTED_ACCOUNT_ID,
  buildTurnAccountSql,
  hasAccountSchema,
  normalizeAccountIdFilter,
} from './accounts.mjs';
import { buildPricingBucketSql, evaluatePricingBucketRow, withPricingObservations } from './pricing.mjs';

const KNOWN_SOURCES = ['cli', 'desktop'];
const MAX_CACHED_STMTS = 128;
const MAX_INLINE_OVERRIDE_IDS = 200;
export const MAX_INLINE_PAGINATION_SPANS = 200;

const _stmtCacheByDb = new WeakMap();
const _turnsMetaByDb = new WeakMap();

export function getCachedStmt(db, sql) {
  let map = _stmtCacheByDb.get(db);
  if (!map) {
    map = new Map();
    _stmtCacheByDb.set(db, map);
  }
  let stmt = map.get(sql);
  if (stmt) return stmt;
  stmt = db.prepare(sql);
  if (map.size >= MAX_CACHED_STMTS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(sql, stmt);
  return stmt;
}

/**
 * Inspect `turns` columns once per DB instance (supports minimal legacy test fixtures
 * lacking `created_at_ms`, `visible_out`, or `thinking_out`).
 */
export function getTurnsTableMeta(db) {
  if (!db) {
    return {
      cols: new Set(),
      hasCreatedAt: false,
      hasVisibleOut: false,
      hasThinkingOut: false,
      hasSource: false,
      hasPool: false,
      quotaPlainCols: '*',
      quotaAliasedCols: 't.*',
    };
  }
  const cached = _turnsMetaByDb.get(db);
  if (cached) return cached;
  const rows = db.prepare('PRAGMA table_info(turns)').all();
  const cols = new Set(rows.map((c) => c.name));
  const wantedQuotaCols = [
    'conversation_id',
    'source',
    'canonical_model_id',
    'raw_model_id',
    'pool',
    'created_at_ms',
    'completed_at_ms',
    'uncached_in',
    'cache_read',
    'cache_create',
    'thinking_out',
    'visible_out',
    'total_out',
  ].filter((c) => cols.has(c));
  const meta = {
    cols,
    hasCreatedAt: cols.has('created_at_ms'),
    hasVisibleOut: cols.has('visible_out'),
    hasThinkingOut: cols.has('thinking_out'),
    hasSource: cols.has('source'),
    hasPool: cols.has('pool'),
    quotaPlainCols: wantedQuotaCols.length > 0 ? wantedQuotaCols.join(', ') : '*',
    quotaAliasedCols:
      wantedQuotaCols.length > 0 ? wantedQuotaCols.map((c) => `t.${c}`).join(', ') : 't.*',
  };
  if (cols.size > 0) {
    _turnsMetaByDb.set(db, meta);
  }
  return meta;
}

/**
 * Execute `fn()` inside a lightweight WAL read-only snapshot (`BEGIN DEFERRED ... COMMIT`)
 * when not already inside a transaction. Never acquires a write lock and works on `{ readOnly: true }`.
 */
export function withReadSnapshot(db, fn) {
  if (!db || db.isTransaction) {
    return fn();
  }
  let started = false;
  try {
    db.exec('BEGIN DEFERRED');
    started = true;
  } catch {
    // Fallback if caller/driver disallows nested or deferred begin.
    return fn();
  }
  try {
    const res = fn();
    if (started && db.isTransaction) {
      db.exec('COMMIT');
    }
    return res;
  } catch (err) {
    if (started && db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }
}

export function dbHasNullCompletedAtTurns(db) {
  if (!db) return false;
  try {
    return Boolean(
      getCachedStmt(db, 'SELECT 1 FROM turns WHERE completed_at_ms IS NULL LIMIT 1').get()
    );
  } catch {
    return true;
  }
}

export function dbHasLegacyArgonPool(db) {
  if (!db) return false;
  const meta = getTurnsTableMeta(db);
  if (!meta.hasPool) return false;
  try {
    return Boolean(getCachedStmt(db, "SELECT 1 FROM turns WHERE pool = 'argon' LIMIT 1").get());
  } catch {
    return true;
  }
}

function dbHasUnknownTurnSource(db) {
  const meta = getTurnsTableMeta(db);
  if (!meta.hasSource) return false;
  try {
    // 3 O(log N) covering-index seeks on idx_turns_source_completed(source, completed_at_ms)
    if (getCachedStmt(db, "SELECT 1 FROM turns WHERE source < 'cli' LIMIT 1").get()) return true;
    if (
      getCachedStmt(
        db,
        "SELECT 1 FROM turns WHERE source > 'cli' AND source < 'desktop' LIMIT 1"
      ).get()
    ) {
      return true;
    }
    if (getCachedStmt(db, "SELECT 1 FROM turns WHERE source > 'desktop' LIMIT 1").get()) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Load lightweight account attribution metadata once inside a read snapshot.
 */
export function loadAccountQueryContext(db) {
  if (!db || !hasAccountSchema(db)) {
    return {
      hasAcc: false,
      intervalsBySource: new Map(),
      overridesMap: new Map(),
      overrideConvIdsByAcc: new Map(),
      hasOverrides: false,
      hasUnknownSource: false,
    };
  }
  const intervals = getCachedStmt(
    db,
    'SELECT source, from_ms, to_ms, account_id FROM account_intervals ORDER BY source ASC, from_ms ASC'
  ).all();
  const intervalsBySource = new Map();
  for (const iv of intervals) {
    const src = String(iv.source || '');
    let list = intervalsBySource.get(src);
    if (!list) {
      list = [];
      intervalsBySource.set(src, list);
    }
    list.push({
      source: src,
      from_ms: Number(iv.from_ms),
      to_ms: Number(iv.to_ms),
      account_id: String(iv.account_id || DEFAULT_ACCOUNT_ID),
    });
  }

  const overrides = getCachedStmt(
    db,
    'SELECT conversation_id, account_id FROM conversation_account_overrides'
  ).all();
  const overridesMap = new Map();
  const overrideConvIdsByAcc = new Map();
  for (const ov of overrides) {
    const cid = String(ov.conversation_id || '');
    const acc = String(ov.account_id || DEFAULT_ACCOUNT_ID);
    if (!cid) continue;
    overridesMap.set(cid, acc);
    let list = overrideConvIdsByAcc.get(acc);
    if (!list) {
      list = [];
      overrideConvIdsByAcc.set(acc, list);
    }
    list.push(cid);
  }

  return {
    hasAcc: true,
    intervalsBySource,
    overridesMap,
    overrideConvIdsByAcc,
    hasOverrides: overridesMap.size > 0,
    hasUnknownSource: dbHasUnknownTurnSource(db),
  };
}

/**
 * Pure function: intersect half-open integer-ms account intervals `[from_ms, to_ms)` with
 * query range `(startExcl, endIncl]` (or `[startIncl, endIncl]` by passing `startIncl - 1`).
 * Enforces `ts > 0` for interval attribution (rows with `ts <= 0` and no override are `'unattributed'`).
 */
function normalizeUniqueSources(allowedSources) {
  if (!Array.isArray(allowedSources) || allowedSources.length === 0) return null;
  const uniq = [...new Set(allowedSources.filter((s) => typeof s === 'string' && s.length > 0))];
  return uniq.length > 0 ? uniq : null;
}

export function clipAccountSpans(
  accCtx,
  accountId,
  startExcl,
  endIncl,
  allowedSources = KNOWN_SOURCES
) {
  const out = [];
  if (!accCtx?.hasAcc || endIncl <= startExcl) return out;
  const target = normalizeAccountIdFilter(accountId);
  const sources = normalizeUniqueSources(allowedSources) || KNOWN_SOURCES;
  for (const src of sources) {
    const list = accCtx.intervalsBySource.get(src);
    if (!list || list.length === 0) continue;
    for (const iv of list) {
      if (target !== 'all' && iv.account_id !== target) continue;
      // Integer ms: ts >= iv.from_ms && ts < iv.to_ms && ts > 0  <=>  ts > max(iv.from_ms - 1, 0) && ts <= iv.to_ms - 1
      const loExcl = Math.max(startExcl, iv.from_ms - 1, 0);
      const hiIncl = Math.min(endIncl, iv.to_ms - 1);
      if (hiIncl > loExcl) {
        out.push({ source: src, loExcl, hiIncl, accountId: iv.account_id });
      }
    }
  }
  return out;
}

export function mergeIdenticalSpans(spans) {
  if (!Array.isArray(spans) || spans.length <= 1) {
    return (spans || []).map((sp) => ({
      sources: [sp.source],
      loExcl: sp.loExcl,
      hiIncl: sp.hiIncl,
      accountId: sp.accountId,
    }));
  }
  const byRange = new Map();
  const out = [];
  for (const sp of spans) {
    const key = `${sp.loExcl}:${sp.hiIncl}`;
    let entry = byRange.get(key);
    if (!entry) {
      entry = { sources: [sp.source], loExcl: sp.loExcl, hiIncl: sp.hiIncl, accountId: sp.accountId };
      byRange.set(key, entry);
      out.push(entry);
    } else if (!entry.sources.includes(sp.source)) {
      entry.sources.push(sp.source);
    }
  }
  return out;
}

/**
 * Pure function: resolve a single turn's accountId in memory identically to `buildTurnAccountSql`.
 */
export function resolveTurnAccountInMemory(turn, accCtx) {
  if (!accCtx?.hasAcc || !turn) return DEFAULT_ACCOUNT_ID;
  const cid = turn.conversation_id;
  if (cid && accCtx.overridesMap.has(cid)) {
    return accCtx.overridesMap.get(cid);
  }
  const ts = Number(turn.completed_at_ms ?? turn.created_at_ms ?? 0);
  if (!(ts > 0)) return UNATTRIBUTED_ACCOUNT_ID;
  const list = accCtx.intervalsBySource.get(turn.source);
  if (!list || list.length === 0) return DEFAULT_ACCOUNT_ID;
  // Binary search for the unique interval with from_ms <= ts < to_ms
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const iv = list[mid];
    if (ts < iv.from_ms) {
      hi = mid - 1;
    } else if (ts >= iv.to_ms) {
      lo = mid + 1;
    } else {
      return iv.account_id;
    }
  }
  return DEFAULT_ACCOUNT_ID;
}

/**
 * Load canonical `(source, conversation_id) -> { conversation_id, source, title, workspace }` map
 * matching `CANONICAL_INDEXED_FILES_SQL` (`ORDER BY last_activity_ms DESC, indexed_at DESC, db_path DESC`).
 */
export function loadCanonicalIndexedFilesMap(db, conversationIds = null) {
  const map = new Map();
  if (!db) return map;
  try {
    if (Array.isArray(conversationIds)) {
      const uniqueIds = [...new Set(conversationIds.filter((id) => typeof id === 'string' && id.length > 0))];
      if (uniqueIds.length === 0) return map;
      for (let i = 0; i < uniqueIds.length; i += 200) {
        const chunk = uniqueIds.slice(i, i + 200);
        const ph = chunk.map(() => '?').join(', ');
        // Sort ASC so later rows overwrite earlier ones, leaving the exact DESC winner per (source, conversation_id).
        const rows = getCachedStmt(
          db,
          `SELECT conversation_id, source, title, workspace
           FROM indexed_files
           WHERE conversation_id IN (${ph})
           ORDER BY COALESCE(last_activity_ms, 0) ASC, COALESCE(indexed_at, 0) ASC, db_path ASC`
        ).all(...chunk);
        for (const r of rows) {
          const key = `${r.source || ''}:${r.conversation_id || ''}`;
          map.set(key, {
            conversation_id: r.conversation_id || '',
            source: r.source || '',
            title: r.title || '',
            workspace: r.workspace || '',
          });
        }
      }
      return map;
    }
    // Sort ASC so later rows overwrite earlier ones, leaving the exact DESC winner per (source, conversation_id).
    const rows = getCachedStmt(
      db,
      `SELECT conversation_id, source, title, workspace
       FROM indexed_files
       ORDER BY COALESCE(last_activity_ms, 0) ASC, COALESCE(indexed_at, 0) ASC, db_path ASC`
    ).all();
    for (const r of rows) {
      const key = `${r.source || ''}:${r.conversation_id || ''}`;
      map.set(key, {
        conversation_id: r.conversation_id || '',
        source: r.source || '',
        title: r.title || '',
        workspace: r.workspace || '',
      });
    }
  } catch {
    // Minimal test DBs may omit indexed_files.
  }
  return map;
}

function resolveSqlPools(pool, hasLegacyArgon) {
  if (!pool) return null;
  if (pool === 'gemini' || pool === 'argon') {
    return hasLegacyArgon ? ['gemini', 'argon'] : ['gemini'];
  }
  return [pool];
}

function buildFloorDivSql(tsExpr, divisorMs) {
  return `(CASE WHEN (${tsExpr}) >= 0 THEN CAST((${tsExpr}) / ${divisorMs} AS INTEGER) ELSE CAST(((${tsExpr}) - ${divisorMs - 1}) / ${divisorMs} AS INTEGER) END)`;
}

function shouldFallbackToAccountJoin(accCtx, accountId, allowedSources) {
  if (!accCtx?.hasAcc) return false;
  const target = normalizeAccountIdFilter(accountId);
  if (target === 'all') return false;
  if (target === UNATTRIBUTED_ACCOUNT_ID) return true;
  if (target === DEFAULT_ACCOUNT_ID && accCtx.hasUnknownSource) {
    // If allowedSources restricts strictly to cli/desktop, unknown sources are already excluded.
    if (!allowedSources || allowedSources.length === 0) return true;
  }
  return false;
}

/**
 * Query SQL-aggregated spend / bucket rows over `(startExcl, endIncl]`.
 *
 * When `bucketDivisorMs === 86_400_000` (default): returns `{ spendUsd, turnsCount, buckets }`
 * with `modelSpendMap` updated if provided. `includeIoStats` adds raw token totals,
 * latency sums/counts, completion bounds and long-context flags to each bucket.
 * When `bucketDivisorMs !== 86_400_000` (e.g. `900_000` for calendarTrends):
 * each bucket row also carries `time_bucket` and `day_bucket` so callers can map time buckets
 * accurately while pricing by exact UTC day.
 */
export function queryAggregatedSpend(
  db,
  pricingState,
  {
    accCtx = null,
    pool = null,
    accountId = 'all',
    startExcl,
    endIncl,
    allowedSources = null,
    includeNullCompleted = false,
    hasNullCompleted = null,
    hasLegacyArgon = null,
    modelSpendMap = null,
    includeRawTokens = false,
    includeIoStats = false,
    bucketDivisorMs = 86_400_000,
    allowedConvPairs = null,
  } = {}
) {
  if (!db || endIncl <= startExcl) {
    return { spendUsd: 0, turnsCount: 0, buckets: [] };
  }

  return withReadSnapshot(db, () => {
    const uniqSources = normalizeUniqueSources(allowedSources);
    const tableMeta = getTurnsTableMeta(db);
    const resolvedAccCtx = accCtx || loadAccountQueryContext(db);
    const target = normalizeAccountIdFilter(accountId);
    const useAcc = resolvedAccCtx.hasAcc && target !== 'all';
    const hasNull =
      includeNullCompleted && tableMeta.hasCreatedAt
        ? hasNullCompleted !== null
          ? Boolean(hasNullCompleted)
          : dbHasNullCompletedAtTurns(db)
        : false;
    const hasArgon =
      pool === 'gemini' || pool === 'argon'
        ? hasLegacyArgon !== null
          ? Boolean(hasLegacyArgon)
          : dbHasLegacyArgonPool(db)
        : false;
    const sqlPools = resolveSqlPools(pool, hasArgon);

    if (!pricingState.observedModelIds) pricingState = withPricingObservations(pricingState, db);
    const pb = buildPricingBucketSql(pricingState, {
      alias: 't',
      hasVisibleOut: tableMeta.hasVisibleOut,
      hasThinkingOut: tableMeta.hasThinkingOut,
      includeRawTokens: includeRawTokens || includeIoStats,
    });

    if (includeIoStats) {
      pb.sumColsSql += `,
        SUM(t.thinking_out) AS raw_thinking, SUM(t.visible_out) AS raw_visible,
        SUM(t.ttft_ms) FILTER (WHERE t.ttft_ms >= 0) AS ttft_sum,
        COUNT(*) FILTER (WHERE t.ttft_ms >= 0) AS ttft_count,
        SUM(t.gen_ms) FILTER (WHERE t.gen_ms >= 0) AS gen_sum,
        COUNT(*) FILTER (WHERE t.gen_ms >= 0) AS gen_count,
        MIN(t.completed_at_ms) AS first_ms, MAX(t.completed_at_ms) AS last_ms`;
    }

    const useCustomTimeBucket = bucketDivisorMs !== 86_400_000;
    const customBucketDividesDay =
      useCustomTimeBucket && bucketDivisorMs > 0 && 86_400_000 % bucketDivisorMs === 0;
    const bucketsPerDay = customBucketDividesDay ? 86_400_000 / bucketDivisorMs : 1;
    const rawRows = [];

    const runAggQuery = (tsColExpr, extraWhere, extraParams, extraJoin = '') => {
      let sql;
      if (customBucketDividesDay) {
        const tbExpr =
          startExcl >= 0
            ? `CAST(${tsColExpr} / ${bucketDivisorMs} AS INTEGER)`
            : buildFloorDivSql(tsColExpr, bucketDivisorMs);
        sql = `
          SELECT ${tbExpr} AS time_bucket,
                 ${pb.modelKeySql} AS cid,
                 ${pb.lcExprSql} AS lc_band,
                 ${pb.sumColsSql}
          FROM turns t
          ${extraJoin}
          WHERE ${extraWhere}
          GROUP BY 1, 2, 3
        `;
      } else {
        const dayExpr =
          startExcl >= 0
            ? `CAST(${tsColExpr} / 86400000 AS INTEGER)`
            : buildFloorDivSql(tsColExpr, 86_400_000);
        const timeBucketSelect = useCustomTimeBucket
          ? `${startExcl >= 0 ? `CAST(${tsColExpr} / ${bucketDivisorMs} AS INTEGER)` : buildFloorDivSql(tsColExpr, bucketDivisorMs)} AS time_bucket, `
          : '';
        const groupByCols = useCustomTimeBucket ? '1, 2, 3, 4' : '1, 2, 3';
        sql = `
          SELECT ${timeBucketSelect}${pb.modelKeySql} AS cid,
                 ${dayExpr} AS day_bucket,
                 ${pb.lcExprSql} AS lc_band,
                 ${pb.sumColsSql}
          FROM turns t
          ${extraJoin}
          WHERE ${extraWhere}
          GROUP BY ${groupByCols}
        `;
      }
      const rows = getCachedStmt(db, sql).all(...pb.lcParams, ...extraParams);
      for (const r of rows) rawRows.push(r);
    };

    const buildPoolClause = (pVal) => (pVal ? { clause: 't.pool = ?', params: [pVal] } : null);
    const poolVariants = sqlPools ? sqlPools : [null];

    // Optional workspace-filtered conversation pairs: `Set<"source:convId">`
    const buildConvChunksBySource = (srcFilter) => {
      if (!allowedConvPairs) return [null];
      const ids = [];
      for (const key of allowedConvPairs) {
        const sep = key.indexOf(':');
        const kSrc = sep !== -1 ? key.slice(0, sep) : '';
        const kCid = sep !== -1 ? key.slice(sep + 1) : key;
        if (!srcFilter || kSrc === srcFilter) ids.push(kCid);
      }
      if (ids.length === 0) return [];
      const chunks = [];
      for (let i = 0; i < ids.length; i += MAX_INLINE_OVERRIDE_IDS) {
        chunks.push(ids.slice(i, i + MAX_INLINE_OVERRIDE_IDS));
      }
      return chunks;
    };

    // Fallback path for `unattributed` or unknown sources on `default`
    const needFallback =
      useAcc && shouldFallbackToAccountJoin(resolvedAccCtx, target, uniqSources);

    if (needFallback) {
      const accSql = buildTurnAccountSql('t');
      const srcList = uniqSources
        ? uniqSources
        : allowedConvPairs
          ? [...new Set([...allowedConvPairs].map((k) => k.slice(0, k.indexOf(':'))).filter(Boolean))]
          : [null];

      for (const src of srcList) {
        const chunks = buildConvChunksBySource(src);
        for (const chunk of chunks) {
          for (const pv of poolVariants) {
            const pc = buildPoolClause(pv);
            const baseConds = [];
            const baseParams = [];
            if (pc) {
              baseConds.push(pc.clause);
              baseParams.push(...pc.params);
            }
            if (src) {
              baseConds.push('t.source = ?');
              baseParams.push(src);
            }
            if (chunk) {
              baseConds.push(`t.conversation_id IN (${chunk.map(() => '?').join(', ')})`);
              baseParams.push(...chunk);
            }
            baseConds.push(`(${accSql.exprSql}) = ?`);
            baseParams.push(target);

            runAggQuery(
              't.completed_at_ms',
              [...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND '),
              [...baseParams, startExcl, endIncl],
              accSql.joinSql
            );

            if (hasNull) {
              runAggQuery(
                'COALESCE(t.created_at_ms, 0)',
                [
                  ...baseConds,
                  't.completed_at_ms IS NULL',
                  'COALESCE(t.created_at_ms, 0) > ?',
                  'COALESCE(t.created_at_ms, 0) <= ?',
                ].join(' AND '),
                [...baseParams, startExcl, endIncl],
                accSql.joinSql
              );
            }
          }
        }
      }
    } else if (!useAcc) {
      // No account filter: direct range scan on turns.
      // When not workspace-filtered, combine uniqSources into ONE IN(...) query so SQLite aggregates
      // cli+desktop together in a single pass instead of doubling returned buckets.
      if (!allowedConvPairs && uniqSources) {
        const srcPh = uniqSources.map(() => '?').join(', ');
        for (const pv of poolVariants) {
          const pc = buildPoolClause(pv);
          const baseConds = [];
          const baseParams = [];
          if (pc) {
            baseConds.push(pc.clause);
            baseParams.push(...pc.params);
          }
          baseConds.push(`t.source IN (${srcPh})`);
          baseParams.push(...uniqSources);

          runAggQuery(
            't.completed_at_ms',
            [...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND '),
            [...baseParams, startExcl, endIncl]
          );

          if (hasNull) {
            runAggQuery(
              'COALESCE(t.created_at_ms, 0)',
              [
                ...baseConds,
                't.completed_at_ms IS NULL',
                'COALESCE(t.created_at_ms, 0) > ?',
                'COALESCE(t.created_at_ms, 0) <= ?',
              ].join(' AND '),
              [...baseParams, startExcl, endIncl]
            );
          }
        }
      } else {
        const sourcesList = uniqSources || [null];
        for (const pv of poolVariants) {
          const pc = buildPoolClause(pv);
          for (const src of sourcesList) {
            const chunks = buildConvChunksBySource(src);
            for (const chunk of chunks) {
              const baseConds = [];
              const baseParams = [];
              if (pc) {
                baseConds.push(pc.clause);
                baseParams.push(...pc.params);
              }
              if (src) {
                baseConds.push('t.source = ?');
                baseParams.push(src);
              }
              if (chunk) {
                baseConds.push(`t.conversation_id IN (${chunk.map(() => '?').join(', ')})`);
                baseParams.push(...chunk);
              }

              runAggQuery(
                't.completed_at_ms',
                [...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND '),
                [...baseParams, startExcl, endIncl]
              );

              if (hasNull) {
                runAggQuery(
                  'COALESCE(t.created_at_ms, 0)',
                  [
                    ...baseConds,
                    't.completed_at_ms IS NULL',
                    'COALESCE(t.created_at_ms, 0) > ?',
                    'COALESCE(t.created_at_ms, 0) <= ?',
                  ].join(' AND '),
                  [...baseParams, startExcl, endIncl]
                );
              }
            }
          }
        }
      }
    } else {
      // Specific account: disjoint union of Set A (clipped spans excluding all overrides) + Set B (target overrides)
      const spans = clipAccountSpans(
        resolvedAccCtx,
        target,
        startExcl,
        endIncl,
        allowedSources || KNOWN_SOURCES
      );
      const excludeOvSql = resolvedAccCtx.hasOverrides
        ? 'NOT EXISTS (SELECT 1 FROM conversation_account_overrides _cao WHERE _cao.conversation_id = t.conversation_id)'
        : null;

      // Set A: interval-attributed turns not overridden.
      // When not workspace-filtered, merge identical (loExcl, hiIncl) spans across cli/desktop into one index pass!
      if (!allowedConvPairs) {
        const mergedSpans = mergeIdenticalSpans(spans);
        for (const pv of poolVariants) {
          const pc = buildPoolClause(pv);
          for (const sp of mergedSpans) {
            const baseConds = [];
            const baseParams = [];
            if (pc) {
              baseConds.push(pc.clause);
              baseParams.push(...pc.params);
            }
            if (sp.sources.length === 1) {
              baseConds.push('t.source = ?');
              baseParams.push(sp.sources[0]);
            } else {
              baseConds.push(`t.source IN (${sp.sources.map(() => '?').join(', ')})`);
              baseParams.push(...sp.sources);
            }
            if (excludeOvSql) baseConds.push(excludeOvSql);

            runAggQuery(
              't.completed_at_ms',
              [...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND '),
              [...baseParams, sp.loExcl, sp.hiIncl]
            );

            if (hasNull) {
              runAggQuery(
                'COALESCE(t.created_at_ms, 0)',
                [
                  ...baseConds,
                  't.completed_at_ms IS NULL',
                  'COALESCE(t.created_at_ms, 0) > ?',
                  'COALESCE(t.created_at_ms, 0) <= ?',
                ].join(' AND '),
                [...baseParams, sp.loExcl, sp.hiIncl]
              );
            }
          }
        }
      } else {
        for (const pv of poolVariants) {
          const pc = buildPoolClause(pv);
          for (const sp of spans) {
            const chunks = buildConvChunksBySource(sp.source);
            for (const chunk of chunks) {
              const baseConds = [];
              const baseParams = [];
              if (pc) {
                baseConds.push(pc.clause);
                baseParams.push(...pc.params);
              }
              baseConds.push('t.source = ?');
              baseParams.push(sp.source);
              if (chunk) {
                baseConds.push(`t.conversation_id IN (${chunk.map(() => '?').join(', ')})`);
                baseParams.push(...chunk);
              }
              if (excludeOvSql) baseConds.push(excludeOvSql);

              runAggQuery(
                't.completed_at_ms',
                [...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND '),
                [...baseParams, sp.loExcl, sp.hiIncl]
              );

              if (hasNull) {
                runAggQuery(
                  'COALESCE(t.created_at_ms, 0)',
                  [
                    ...baseConds,
                    't.completed_at_ms IS NULL',
                    'COALESCE(t.created_at_ms, 0) > ?',
                    'COALESCE(t.created_at_ms, 0) <= ?',
                  ].join(' AND '),
                  [...baseParams, sp.loExcl, sp.hiIncl]
                );
              }
            }
          }
        }
      }

      // Set B: turns explicitly overridden to `target` over full (startExcl, endIncl]
      const targetOvIds = resolvedAccCtx.overrideConvIdsByAcc.get(target) || [];
      if (targetOvIds.length > 0) {
        const srcList = uniqSources || [null];
        for (const pv of poolVariants) {
          const pc = buildPoolClause(pv);
          for (const src of srcList) {
            let effOvIds = targetOvIds;
            if (allowedConvPairs) {
              effOvIds = targetOvIds.filter((cid) =>
                src
                  ? allowedConvPairs.has(`${src}:${cid}`)
                  : KNOWN_SOURCES.some((s) => allowedConvPairs.has(`${s}:${cid}`))
              );
              if (effOvIds.length === 0) continue;
            }
            // When workspace-filtered (`allowedConvPairs` set), ALWAYS chunk `effOvIds` so the
            // workspace conversation set is never dropped even if > MAX_INLINE_OVERRIDE_IDS overrides match.
            const ovChunks = [];
            if (allowedConvPairs || effOvIds.length <= MAX_INLINE_OVERRIDE_IDS) {
              for (let i = 0; i < effOvIds.length; i += MAX_INLINE_OVERRIDE_IDS) {
                ovChunks.push(effOvIds.slice(i, i + MAX_INLINE_OVERRIDE_IDS));
              }
            } else {
              ovChunks.push(null); // Use EXISTS on account_id when unfiltered and >200 overrides
            }

            for (const ovChunk of ovChunks) {
              const baseConds = [];
              const baseParams = [];
              if (pc) {
                baseConds.push(pc.clause);
                baseParams.push(...pc.params);
              }
              if (src) {
                baseConds.push('t.source = ?');
                baseParams.push(src);
              }
              if (ovChunk) {
                baseConds.push(`t.conversation_id IN (${ovChunk.map(() => '?').join(', ')})`);
                baseParams.push(...ovChunk);
              } else {
                baseConds.push(
                  'EXISTS (SELECT 1 FROM conversation_account_overrides _cao WHERE _cao.conversation_id = t.conversation_id AND _cao.account_id = ?)'
                );
                baseParams.push(target);
              }

              runAggQuery(
                't.completed_at_ms',
                [...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND '),
                [...baseParams, startExcl, endIncl]
              );

              if (hasNull) {
                runAggQuery(
                  'COALESCE(t.created_at_ms, 0)',
                  [
                    ...baseConds,
                    't.completed_at_ms IS NULL',
                    'COALESCE(t.created_at_ms, 0) > ?',
                    'COALESCE(t.created_at_ms, 0) <= ?',
                  ].join(' AND '),
                  [...baseParams, startExcl, endIncl]
                );
              }
            }
          }
        }
      }
    }

    let spendUsd = 0;
    let turnsCount = 0;
    const buckets = [];
    for (const r of rawRows) {
      if (customBucketDividesDay && r.day_bucket === undefined) {
        r.day_bucket = Math.floor(Number(r.time_bucket) / bucketsPerDay);
      }
      const cnt = Number(r.cnt || 0);
      turnsCount += cnt;
      const evalRes = evaluatePricingBucketRow(r, pricingState, pb.thresholdsByModel);
      if (!evalRes.unpriced) {
        spendUsd += evalRes.costUsd;
        if (modelSpendMap) {
          modelSpendMap.set(
            evalRes.canonicalId,
            (modelSpendMap.get(evalRes.canonicalId) || 0) + evalRes.costUsd
          );
        }
      }
      if (useCustomTimeBucket || includeRawTokens || includeIoStats) {
        r.costUsd = evalRes.unpriced ? 0 : evalRes.costUsd;
        r.unpriced = evalRes.unpriced;
        if (includeIoStats) r.longContext = evalRes.longContext;
        buckets.push(r);
      }
    }

    return { spendUsd, turnsCount, buckets };
  });
}

/**
 * Query raw turn rows over `(startExcl, endIncl]` without `LEFT JOIN account_intervals`.
 * Used for active-cycle calibration (`rawSegments` + `tailTurns`), `linkPool5hAnd7d`,
 * `queryTurnsWithWorkspace`, and rare single-bucket DST fallbacks in `calendarTrends`.
 */
export function queryRawTurnsInRange(
  db,
  {
    accCtx = null,
    pool = null,
    accountId = 'all',
    startExcl,
    endIncl,
    allowedSources = null,
    includeNullCompleted = false,
    hasNullCompleted = null,
    hasLegacyArgon = null,
    selectColsAliased = null,
    enrichAccount = false,
    allowedConvPairs = null,
  } = {}
) {
  if (!db || endIncl <= startExcl) return [];

  return withReadSnapshot(db, () => {
    const uniqSources = normalizeUniqueSources(allowedSources);
    const tableMeta = getTurnsTableMeta(db);
    const resolvedAccCtx = accCtx || loadAccountQueryContext(db);
    const target = normalizeAccountIdFilter(accountId);
    const useAcc = resolvedAccCtx.hasAcc && target !== 'all';
    const hasNull =
      includeNullCompleted && tableMeta.hasCreatedAt
        ? hasNullCompleted !== null
          ? Boolean(hasNullCompleted)
          : dbHasNullCompletedAtTurns(db)
        : false;
    const hasArgon =
      pool === 'gemini' || pool === 'argon'
        ? hasLegacyArgon !== null
          ? Boolean(hasLegacyArgon)
          : dbHasLegacyArgonPool(db)
        : false;
    const sqlPools = resolveSqlPools(pool, hasArgon);
    const colsSql = selectColsAliased || tableMeta.quotaAliasedCols;
    const rows = [];
    const pushRows = (sql, params) => {
      const batch = getCachedStmt(db, sql).all(...params);
      for (const r of batch) rows.push(r);
    };

    const poolVariants = sqlPools ? sqlPools : [null];
    const buildConvChunksBySource = (srcFilter) => {
      if (!allowedConvPairs) return [null];
      const ids = [];
      for (const key of allowedConvPairs) {
        const sep = key.indexOf(':');
        const kSrc = sep !== -1 ? key.slice(0, sep) : '';
        const kCid = sep !== -1 ? key.slice(sep + 1) : key;
        if (!srcFilter || kSrc === srcFilter) ids.push(kCid);
      }
      if (ids.length === 0) return [];
      const chunks = [];
      for (let i = 0; i < ids.length; i += MAX_INLINE_OVERRIDE_IDS) {
        chunks.push(ids.slice(i, i + MAX_INLINE_OVERRIDE_IDS));
      }
      return chunks;
    };

    const needFallback =
      useAcc && shouldFallbackToAccountJoin(resolvedAccCtx, target, uniqSources);

    if (needFallback) {
      const accSql = buildTurnAccountSql('t');
      const srcList = uniqSources
        ? uniqSources
        : allowedConvPairs
          ? [...new Set([...allowedConvPairs].map((k) => k.slice(0, k.indexOf(':'))).filter(Boolean))]
          : [null];

      for (const src of srcList) {
        const chunks = buildConvChunksBySource(src);
        for (const chunk of chunks) {
          for (const pv of poolVariants) {
            const baseConds = [];
            const baseParams = [];
            if (pv) {
              baseConds.push('t.pool = ?');
              baseParams.push(pv);
            }
            if (src) {
              baseConds.push('t.source = ?');
              baseParams.push(src);
            }
            if (chunk) {
              baseConds.push(`t.conversation_id IN (${chunk.map(() => '?').join(', ')})`);
              baseParams.push(...chunk);
            }
            baseConds.push(`(${accSql.exprSql}) = ?`);
            baseParams.push(target);
            const extraAccSelect = enrichAccount ? `, (${accSql.exprSql}) AS resolved_acc` : '';

            pushRows(
              `SELECT ${colsSql}${extraAccSelect} FROM turns t ${accSql.joinSql}
               WHERE ${[...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND ')}
               ORDER BY t.completed_at_ms ASC`,
              [...baseParams, startExcl, endIncl]
            );
            if (hasNull) {
              pushRows(
                `SELECT ${colsSql}${extraAccSelect} FROM turns t ${accSql.joinSql}
                 WHERE ${[
                   ...baseConds,
                   't.completed_at_ms IS NULL',
                   'COALESCE(t.created_at_ms, 0) > ?',
                   'COALESCE(t.created_at_ms, 0) <= ?',
                 ].join(' AND ')}
                 ORDER BY COALESCE(t.created_at_ms, 0) ASC`,
                [...baseParams, startExcl, endIncl]
              );
            }
          }
        }
      }
    } else if (!useAcc) {
      const srcList = uniqSources || [null];
      for (const pv of poolVariants) {
        for (const src of srcList) {
          const chunks = buildConvChunksBySource(src);
          for (const chunk of chunks) {
            const baseConds = [];
            const baseParams = [];
            if (pv) {
              baseConds.push('t.pool = ?');
              baseParams.push(pv);
            }
            if (src) {
              baseConds.push('t.source = ?');
              baseParams.push(src);
            }
            if (chunk) {
              baseConds.push(`t.conversation_id IN (${chunk.map(() => '?').join(', ')})`);
              baseParams.push(...chunk);
            }

            pushRows(
              `SELECT ${colsSql} FROM turns t
               WHERE ${[...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND ')}
               ORDER BY t.completed_at_ms ASC`,
              [...baseParams, startExcl, endIncl]
            );
            if (hasNull) {
              pushRows(
                `SELECT ${colsSql} FROM turns t
                 WHERE ${[
                   ...baseConds,
                   't.completed_at_ms IS NULL',
                   'COALESCE(t.created_at_ms, 0) > ?',
                   'COALESCE(t.created_at_ms, 0) <= ?',
                 ].join(' AND ')}
                 ORDER BY COALESCE(t.created_at_ms, 0) ASC`,
                [...baseParams, startExcl, endIncl]
              );
            }
          }
        }
      }
    } else {
      const spans = clipAccountSpans(
        resolvedAccCtx,
        target,
        startExcl,
        endIncl,
        allowedSources || KNOWN_SOURCES
      );
      const excludeOvSql = resolvedAccCtx.hasOverrides
        ? 'NOT EXISTS (SELECT 1 FROM conversation_account_overrides _cao WHERE _cao.conversation_id = t.conversation_id)'
        : null;

      for (const pv of poolVariants) {
        for (const sp of spans) {
          const chunks = buildConvChunksBySource(sp.source);
          for (const chunk of chunks) {
            const baseConds = [];
            const baseParams = [];
            if (pv) {
              baseConds.push('t.pool = ?');
              baseParams.push(pv);
            }
            baseConds.push('t.source = ?');
            baseParams.push(sp.source);
            if (chunk) {
              baseConds.push(`t.conversation_id IN (${chunk.map(() => '?').join(', ')})`);
              baseParams.push(...chunk);
            }
            if (excludeOvSql) baseConds.push(excludeOvSql);

            pushRows(
              `SELECT ${colsSql} FROM turns t
               WHERE ${[...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND ')}
               ORDER BY t.completed_at_ms ASC`,
              [...baseParams, sp.loExcl, sp.hiIncl]
            );
            if (hasNull) {
              pushRows(
                `SELECT ${colsSql} FROM turns t
                 WHERE ${[
                   ...baseConds,
                   't.completed_at_ms IS NULL',
                   'COALESCE(t.created_at_ms, 0) > ?',
                   'COALESCE(t.created_at_ms, 0) <= ?',
                 ].join(' AND ')}
                 ORDER BY COALESCE(t.created_at_ms, 0) ASC`,
                [...baseParams, sp.loExcl, sp.hiIncl]
              );
            }
          }
        }
      }

      const targetOvIds = resolvedAccCtx.overrideConvIdsByAcc.get(target) || [];
      if (targetOvIds.length > 0) {
        const srcList = uniqSources || [null];
        for (const pv of poolVariants) {
          for (const src of srcList) {
            let effOvIds = targetOvIds;
            if (allowedConvPairs) {
              effOvIds = targetOvIds.filter((cid) =>
                src
                  ? allowedConvPairs.has(`${src}:${cid}`)
                  : KNOWN_SOURCES.some((s) => allowedConvPairs.has(`${s}:${cid}`))
              );
              if (effOvIds.length === 0) continue;
            }
            const ovChunks = [];
            if (allowedConvPairs || effOvIds.length <= MAX_INLINE_OVERRIDE_IDS) {
              for (let i = 0; i < effOvIds.length; i += MAX_INLINE_OVERRIDE_IDS) {
                ovChunks.push(effOvIds.slice(i, i + MAX_INLINE_OVERRIDE_IDS));
              }
            } else {
              ovChunks.push(null);
            }

            for (const ovChunk of ovChunks) {
              const baseConds = [];
              const baseParams = [];
              if (pv) {
                baseConds.push('t.pool = ?');
                baseParams.push(pv);
              }
              if (src) {
                baseConds.push('t.source = ?');
                baseParams.push(src);
              }
              if (ovChunk) {
                baseConds.push(`t.conversation_id IN (${ovChunk.map(() => '?').join(', ')})`);
                baseParams.push(...ovChunk);
              } else {
                baseConds.push(
                  'EXISTS (SELECT 1 FROM conversation_account_overrides _cao WHERE _cao.conversation_id = t.conversation_id AND _cao.account_id = ?)'
                );
                baseParams.push(target);
              }

              pushRows(
                `SELECT ${colsSql} FROM turns t
                 WHERE ${[...baseConds, 't.completed_at_ms > ?', 't.completed_at_ms <= ?'].join(' AND ')}
                 ORDER BY t.completed_at_ms ASC`,
                [...baseParams, startExcl, endIncl]
              );
              if (hasNull) {
                pushRows(
                  `SELECT ${colsSql} FROM turns t
                   WHERE ${[
                     ...baseConds,
                     't.completed_at_ms IS NULL',
                     'COALESCE(t.created_at_ms, 0) > ?',
                     'COALESCE(t.created_at_ms, 0) <= ?',
                   ].join(' AND ')}
                   ORDER BY COALESCE(t.created_at_ms, 0) ASC`,
                  [...baseParams, startExcl, endIncl]
                );
              }
            }
          }
        }
      }
    }

    if (enrichAccount) {
      for (const r of rows) {
        if (r.resolved_acc === undefined) {
          r.resolved_acc = useAcc ? target : resolveTurnAccountInMemory(r, resolvedAccCtx);
        }
      }
    }

    if (rows.length > 1) {
      if (includeNullCompleted) {
        rows.sort(
          (a, b) =>
            Number(a.completed_at_ms ?? a.created_at_ms ?? 0) -
            Number(b.completed_at_ms ?? b.created_at_ms ?? 0)
        );
      } else {
        let sorted = true;
        for (let i = 1; i < rows.length; i++) {
          if (Number(rows[i].completed_at_ms || 0) < Number(rows[i - 1].completed_at_ms || 0)) {
            sorted = false;
            break;
          }
        }
        if (!sorted) {
          rows.sort((a, b) => Number(a.completed_at_ms || 0) - Number(b.completed_at_ms || 0));
        }
      }
    }
    return rows;
  });
}

/**
 * Find the earliest non-NULL `completed_at_ms` in `(startExcl, endIncl]` for `(pool, accountId)`.
 * Checks ALL overlapping source spans and target conversation overrides and takes `Math.min`,
 * never early-stopping on the first span.
 */
export function findFirstTurnTimestampAfter(
  db,
  {
    accCtx = null,
    pool,
    accountId = 'all',
    startExcl,
    endIncl,
    includeNullCompleted = false,
    hasNullCompleted = null,
    hasLegacyArgon = null,
  } = {}
) {
  if (!db || endIncl <= startExcl) return null;

  return withReadSnapshot(db, () => {
    const tableMeta = includeNullCompleted ? getTurnsTableMeta(db) : null;
    const resolvedAccCtx = accCtx || loadAccountQueryContext(db);
    const target = normalizeAccountIdFilter(accountId);
    const useAcc = resolvedAccCtx.hasAcc && target !== 'all';
    const hasNull =
      includeNullCompleted && tableMeta?.hasCreatedAt
        ? hasNullCompleted !== null
          ? Boolean(hasNullCompleted)
          : dbHasNullCompletedAtTurns(db)
        : false;
    const hasArgon =
      pool === 'gemini' || pool === 'argon'
        ? hasLegacyArgon !== null
          ? Boolean(hasLegacyArgon)
          : dbHasLegacyArgonPool(db)
        : false;
    const sqlPools = resolveSqlPools(pool, hasArgon) || [pool];

    let best = null;
    const consider = (val) => {
      if (val === null || val === undefined) return;
      const n = Number(val);
      if (Number.isFinite(n) && (best === null || n < best)) {
        best = n;
      }
    };

    if (useAcc && shouldFallbackToAccountJoin(resolvedAccCtx, target, null)) {
      const accSql = buildTurnAccountSql('t');
      for (const pv of sqlPools) {
        const row = getCachedStmt(
          db,
          `SELECT t.completed_at_ms FROM turns t ${accSql.joinSql}
           WHERE t.pool = ? AND t.completed_at_ms > ? AND t.completed_at_ms <= ? AND (${accSql.exprSql}) = ?
           ORDER BY t.completed_at_ms ASC LIMIT 1`
        ).get(pv, startExcl, endIncl, target);
        consider(row?.completed_at_ms);
        if (hasNull) {
          const upper = best !== null ? Math.min(endIncl, best - 1) : endIncl;
          if (upper > startExcl) {
            const nullRow = getCachedStmt(
              db,
              `SELECT t.created_at_ms FROM turns t ${accSql.joinSql}
               WHERE t.pool = ? AND t.completed_at_ms IS NULL AND t.created_at_ms > ? AND t.created_at_ms <= ? AND (${accSql.exprSql}) = ?
               ORDER BY t.created_at_ms ASC LIMIT 1`
            ).get(pv, startExcl, upper, target);
            consider(nullRow?.created_at_ms);
          }
        }
      }
      return best;
    }

    if (!useAcc) {
      for (const pv of sqlPools) {
        const row = getCachedStmt(
          db,
          `SELECT completed_at_ms FROM turns
           WHERE pool = ? AND completed_at_ms > ? AND completed_at_ms <= ?
           ORDER BY completed_at_ms ASC LIMIT 1`
        ).get(pv, startExcl, endIncl);
        consider(row?.completed_at_ms);
        if (hasNull) {
          const upper = best !== null ? Math.min(endIncl, best - 1) : endIncl;
          if (upper > startExcl) {
            const nullRow = getCachedStmt(
              db,
              `SELECT created_at_ms FROM turns
               WHERE pool = ? AND completed_at_ms IS NULL AND created_at_ms > ? AND created_at_ms <= ?
               ORDER BY created_at_ms ASC LIMIT 1`
            ).get(pv, startExcl, upper);
            consider(nullRow?.created_at_ms);
          }
        }
      }
      return best;
    }

    // Specific account: check ALL overlapping spans per source (early-stop only WITHIN a single source's
    // chronologically sorted spans, NEVER across different sources or before checking overrides!)
    const excludeOvSql = resolvedAccCtx.hasOverrides
      ? 'AND NOT EXISTS (SELECT 1 FROM conversation_account_overrides _cao WHERE _cao.conversation_id = t.conversation_id)'
      : '';
    for (const pv of sqlPools) {
      for (const src of KNOWN_SOURCES) {
        const spans = clipAccountSpans(resolvedAccCtx, target, startExcl, endIncl, [src]);
        for (const sp of spans) {
          // Prune spans starting at or after already-found `best`
          if (best !== null && sp.loExcl >= best) break;
          const upper = best !== null ? Math.min(sp.hiIncl, best - 1) : sp.hiIncl;
          if (upper <= sp.loExcl) continue;
          const row = getCachedStmt(
            db,
            `SELECT t.completed_at_ms FROM turns t
             WHERE t.pool = ? AND t.source = ? AND t.completed_at_ms > ? AND t.completed_at_ms <= ? ${excludeOvSql}
             ORDER BY t.completed_at_ms ASC LIMIT 1`
          ).get(pv, src, sp.loExcl, upper);
          if (row?.completed_at_ms != null) {
            consider(row.completed_at_ms);
            // Within the same source, subsequent spans are strictly later in time.
            break;
          }
        }
        if (hasNull) {
          for (const sp of spans) {
            if (best !== null && sp.loExcl >= best) break;
            const upper = best !== null ? Math.min(sp.hiIncl, best - 1) : sp.hiIncl;
            if (upper <= sp.loExcl) continue;
            const nullRow = getCachedStmt(
              db,
              `SELECT t.created_at_ms FROM turns t
               WHERE t.pool = ? AND t.source = ? AND t.completed_at_ms IS NULL AND t.created_at_ms > ? AND t.created_at_ms <= ? ${excludeOvSql}
               ORDER BY t.created_at_ms ASC LIMIT 1`
            ).get(pv, src, sp.loExcl, upper);
            if (nullRow?.created_at_ms != null) {
              consider(nullRow.created_at_ms);
              break;
            }
          }
        }
      }

      // Check Set B: target conversation overrides
      const targetOvIds = resolvedAccCtx.overrideConvIdsByAcc.get(target) || [];
      if (targetOvIds.length > 0) {
        const upper = best !== null ? Math.min(endIncl, best - 1) : endIncl;
        if (upper > startExcl) {
          if (targetOvIds.length <= MAX_INLINE_OVERRIDE_IDS) {
            const ph = targetOvIds.map(() => '?').join(', ');
            const row = getCachedStmt(
              db,
              `SELECT t.completed_at_ms FROM turns t
               WHERE t.pool = ? AND t.conversation_id IN (${ph})
                 AND t.completed_at_ms > ? AND t.completed_at_ms <= ?
               ORDER BY t.completed_at_ms ASC LIMIT 1`
            ).get(pv, ...targetOvIds, startExcl, upper);
            consider(row?.completed_at_ms);
            if (hasNull) {
              const nullUpper = best !== null ? Math.min(endIncl, best - 1) : endIncl;
              if (nullUpper > startExcl) {
                const nullRow = getCachedStmt(
                  db,
                  `SELECT t.created_at_ms FROM turns t
                   WHERE t.pool = ? AND t.conversation_id IN (${ph})
                     AND t.completed_at_ms IS NULL AND t.created_at_ms > ? AND t.created_at_ms <= ?
                   ORDER BY t.created_at_ms ASC LIMIT 1`
                ).get(pv, ...targetOvIds, startExcl, nullUpper);
                consider(nullRow?.created_at_ms);
              }
            }
          } else {
            const row = getCachedStmt(
              db,
              `SELECT t.completed_at_ms FROM turns t
               WHERE t.pool = ?
                 AND EXISTS (SELECT 1 FROM conversation_account_overrides _cao WHERE _cao.conversation_id = t.conversation_id AND _cao.account_id = ?)
                 AND t.completed_at_ms > ? AND t.completed_at_ms <= ?
               ORDER BY t.completed_at_ms ASC LIMIT 1`
            ).get(pv, target, startExcl, upper);
            consider(row?.completed_at_ms);
            if (hasNull) {
              const nullUpper = best !== null ? Math.min(endIncl, best - 1) : endIncl;
              if (nullUpper > startExcl) {
                const nullRow = getCachedStmt(
                  db,
                  `SELECT t.created_at_ms FROM turns t
                   WHERE t.pool = ?
                     AND EXISTS (SELECT 1 FROM conversation_account_overrides _cao WHERE _cao.conversation_id = t.conversation_id AND _cao.account_id = ?)
                     AND t.completed_at_ms IS NULL AND t.created_at_ms > ? AND t.created_at_ms <= ?
                   ORDER BY t.created_at_ms ASC LIMIT 1`
                ).get(pv, target, startExcl, nullUpper);
                consider(nullRow?.created_at_ms);
              }
            }
          }
        }
      }
    }

    return best;
  });
}
