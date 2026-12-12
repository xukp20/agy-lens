import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  decodeIndexedSourceBits,
  getIndexStatus,
  INDEX_READY_BIT_CLI,
  INDEX_READY_BIT_DESKTOP,
} from './indexer.mjs';
import { PEER_STALE_THRESHOLD_MS } from './sync_schema.mjs';

const TABLES = ['turns', 'indexed_files', 'quota_anchors', 'quota_global_resets', 'accounts', 'account_switches'];
const MAX_PEERS = 32;
const LARGE_WAL_BYTES = 64 * 1024 * 1024;

function backupStats(dataDir) {
  if (!dataDir) return {};
  const root = join(dataDir, 'sync_backups');
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return { backupCount: 0, backupBytes: 0 };
  if (!stat.isDirectory()) return {};
  let backupCount = 0;
  let backupBytes = 0;
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dir === root) backupCount++;
        pending.push(path);
      } else if (dir !== root && entry.isFile()) {
        backupBytes += lstatSync(path).size;
      }
    }
  }
  return { backupCount, backupBytes };
}

export function openReadOnlyCache(path, wal = lstatSync(path + '-wal', { throwIfNoEntry: false })) {
  // Even a read-only SQLite open can create -wal and -shm on a closed WAL database.
  // Never use immutable mode with pending writes, since it ignores the WAL.
  if (wal && !wal.isFile()) return null;
  const walBytes = wal?.size;
  const journal = lstatSync(path + '-journal', { throwIfNoEntry: false });
  const shm = lstatSync(path + '-shm', { throwIfNoEntry: false });
  if (journal?.size || (walBytes && !shm?.isFile())) return null;
  const uri = pathToFileURL(path);
  // Request read-only WAL coordination too. SQLite can reuse an existing writer's
  // shared-memory mapping when both connections are in the same process.
  uri.search = walBytes ? 'mode=ro&readonly_shm=1' : 'immutable=1';
  return new DatabaseSync(uri.href, { readOnly: true });
}

function nonnegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sourceCounts(source) {
  if (!source || typeof source !== 'object') return 'unknown';
  const result = {};
  for (const key of ['discovered', 'indexed', 'changed', 'missing', 'unreadable']) {
    result[key] = nonnegativeInteger(source[key]) ?? 'unknown';
  }
  return result;
}

function readIndex(db, pricingState, index, issue) {
  const bits = decodeIndexedSourceBits(db.prepare('PRAGMA user_version').get().user_version);
  index.ready.desktop = Boolean(bits & INDEX_READY_BIT_DESKTOP);
  index.ready.cli = Boolean(bits & INDEX_READY_BIT_CLI);
  let status = {};
  try {
    const result = getIndexStatus(db, pricingState);
    if (result && typeof result === 'object') status = result;
  } catch {
    issue('index_status_unavailable', 'warn', 'Check the index schema and retry after the next scan.');
  }
  if (status.bySource && typeof status.bySource === 'object') {
    index.bySource = {};
    for (const name of ['desktop', 'cli']) {
      const source = sourceCounts(status.bySource[name]);
      index.bySource[name] = source;
      if (source.unreadable > 0) {
        issue('source_unreadable', 'warn', `Check read permissions for ${source.unreadable} ${name} files.`);
      }
      if (source.missing > 0) {
        issue('source_missing', 'warn', `Check ${source.missing} missing ${name} files and rescan.`);
      }
    }
  }
  index.lastScanAt = nonnegativeInteger(status.lastScanAt);
  index.lastIndexedChangeAt = nonnegativeInteger(
    'lastIndexedChangeAt' in status ? status.lastIndexedChangeAt : status.lastIndexedAt
  );
  index.oldestTurnAt = nonnegativeInteger(status.oldestTurnAt);
  index.newestTurnAt = nonnegativeInteger(status.newestTurnAt);
  index.nullCompletedTurns = nonnegativeInteger(status.nullCompletedTurns);
  const ratio = status.unpricedRatio;
  if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) index.unpricedRatio = ratio;

  if (!('oldestTurnAt' in status && 'newestTurnAt' in status && 'nullCompletedTurns' in status)) {
    const range = db.prepare(`
      SELECT (SELECT MIN(completed_at_ms) FROM turns) AS oldest,
             (SELECT MAX(completed_at_ms) FROM turns) AS newest,
             (SELECT COUNT(*) FROM turns WHERE completed_at_ms IS NULL) AS incomplete
    `).get();
    index.oldestTurnAt ??= nonnegativeInteger(range.oldest);
    index.newestTurnAt ??= nonnegativeInteger(range.newest);
    index.nullCompletedTurns ??= nonnegativeInteger(range.incomplete);
  }
  if (index.unpricedRatio > 0) {
    issue('unpriced_turns', 'warn', 'Check model pricing for turns missing cost estimates.');
  }
}

function readSync(db, nowMs, sync, issue) {
  const columns = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  const peers = columns('sync_peers');
  const generations = columns('sync_peer_generations');
  if (!peers.size && !generations.size) return;

  // Project only numeric health fields. Keep join keys, names, account JSON and errors out of JS.
  const columnOrZero = (cols, name) => cols.has(name) ? name : '0';
  const incomplete = (cols) => {
    if (cols.has('listing_incomplete')) return 'listing_incomplete';
    if (cols.has('incomplete_listing')) return 'incomplete_listing';
    if (cols.has('listing_complete')) return 'listing_complete = 0';
    return '0';
  };
  const key = ['machine_id', 'peer_machine_id', 'peer_id'].find((k) => generations.has(k));
  const joinPeers = key && peers.has('machine_id');
  if (generations.size && !joinPeers) {
    const flags = db.prepare(`
      SELECT MAX(${incomplete(generations)}) AS incomplete,
             MAX(${columnOrZero(generations, 'fork_detected')}) AS fork
      FROM sync_peer_generations
    `).get();
    sync.incompleteListing = Boolean(flags.incomplete);
    sync.forkDetected = Boolean(flags.fork);
  }
  if (peers.size) {
    const generationJoin = joinPeers ? `
      LEFT JOIN (
        SELECT ${key} AS peer_key, MAX(${incomplete(generations)}) AS gen_incomplete,
               MAX(${columnOrZero(generations, 'fork_detected')}) AS gen_fork
        FROM sync_peer_generations GROUP BY ${key}
      ) g ON g.peer_key = p.machine_id` : '';
    const rows = db.prepare(`
      SELECT ${columnOrZero(peers, 'last_generated_at')} AS generated,
             ${columnOrZero(peers, 'last_contact_at')} AS contact,
             ${columnOrZero(peers, 'ignored')} AS ignored,
             (${columnOrZero(peers, 'fork_detected')} OR ${joinPeers ? 'gen_fork' : '0'}) AS fork,
             (${incomplete(peers)} OR ${joinPeers ? 'gen_incomplete' : '0'}) AS incomplete
      FROM sync_peers p ${generationJoin}
      ORDER BY ignored, contact DESC`);
    for (const row of rows.iterate()) {
      const ref = nonnegativeInteger(row.generated) || nonnegativeInteger(row.contact);
      const stalenessMs = ref ? Math.max(0, nowMs - ref) : null;
      const ignored = Boolean(row.ignored);
      const stale = !ignored && (stalenessMs == null || stalenessMs > PEER_STALE_THRESHOLD_MS);
      const forkDetected = Boolean(row.fork);
      const incompleteListing = Boolean(row.incomplete);
      sync.peerCount++;
      if (stale) sync.staleCount++;
      sync.forkDetected ||= forkDetected;
      sync.incompleteListing ||= incompleteListing;
      if (sync.peers.length < MAX_PEERS) {
        sync.peers.push({
          label: `Peer #${sync.peerCount}`, stalenessMs, stale, ignored, forkDetected, incompleteListing,
        });
      }
    }
  }
  if (sync.staleCount) issue('sync_stale', 'warn', 'Check sync on stale peers for recent publications.');
  if (sync.forkDetected) issue('sync_fork', 'error', 'Resolve the peer history fork in Sync settings.');
  if (sync.incompleteListing) issue('sync_listing_incomplete', 'warn', 'Check sync store listing limits and retry sync.');
}

export function runDoctorReport({ cacheDb, dataDir, pricingState, deepCheck = false, nowMs = Date.now() }) {
  const issues = [];
  const issue = (code, severity, detail) => issues.push({ code, severity, detail });
  const index = {
    ready: { desktop: false, cli: false }, bySource: 'unknown',
    lastScanAt: null, lastIndexedChangeAt: null, oldestTurnAt: null, newestTurnAt: null,
    nullCompletedTurns: null, unpricedRatio: null,
  };
  const rows = Object.fromEntries(TABLES.map((table) => [table, null]));
  const storage = {
    rows, dbBytes: null, walBytes: null, pageCount: null, freelistCount: null, pageSize: null,
    backupCount: null, backupBytes: null,
  };
  if (deepCheck === true) storage.quickCheck = null;
  const sync = { peerCount: 0, staleCount: 0, forkDetected: false, incompleteListing: false, peers: [] };
  try {
    Object.assign(storage, backupStats(dataDir));
  } catch {
    issue('backups_unreadable', 'warn', 'Check read access to the sync backup directory.');
  }

  let db = cacheDb;
  try {
    const path = dataDir && join(dataDir, 'telemetry_cache.db');
    const file = path && lstatSync(path, { throwIfNoEntry: false });
    const wal = path && lstatSync(path + '-wal', { throwIfNoEntry: false });
    if (file?.isFile()) storage.dbBytes = file.size;
    if (path) storage.walBytes = wal?.isFile() ? wal.size : 0;
    if (storage.walBytes >= LARGE_WAL_BYTES) {
      issue('wal_large', 'warn', 'If the WAL stays large, close idle readers and check disk space.');
    }
    if (!db) {
      if (!file) {
        issue('db_missing', 'error', 'Open AGY Lens to build the telemetry cache or check the data directory.');
      } else {
        if (file.isFile()) db = openReadOnlyCache(path, wal);
        if (!db) issue('db_unavailable', 'error', 'Retry after the cache writer finishes or check cache files.');
      }
    }
    if (db) {
      storage.pageCount = db.prepare('PRAGMA page_count').get().page_count;
      storage.freelistCount = db.prepare('PRAGMA freelist_count').get().freelist_count;
      storage.pageSize = db.prepare('PRAGMA page_size').get().page_size;
      if (deepCheck === true) {
        // SQLite diagnostics can contain data from the cache. Return only a verdict.
        storage.quickCheck = db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok' ? 'ok' : 'failed';
        if (storage.quickCheck !== 'ok') {
          issue('quick_check_failed', 'error', 'Preserve a backup and check the cache for corruption.');
        }
      }
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
      for (const table of TABLES) {
        if (exists.get(table)) rows[table] = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      }
      const hasMetadata = rows.quota_anchors || rows.quota_global_resets || rows.account_switches;
      if (!rows.turns && hasMetadata) {
        issue('metadata_only', 'warn', 'Metadata only (0 turns). Check enabled sources and run a scan.');
      } else if (rows.turns == null || rows.indexed_files == null) {
        issue('index_schema_missing', 'error', 'Check the data directory and initialize the telemetry index.');
      } else if (rows.turns === 0) {
        issue('index_empty', 'warn', 'Empty index (0 turns). Check enabled sources and run a scan.');
      }
      if (rows.turns != null && rows.indexed_files != null) {
        readIndex(db, pricingState, index, issue);
      }
      try {
        readSync(db, nowMs, sync, issue);
      } catch {
        issue('sync_unavailable', 'warn', 'Check the sync metadata schema and retry.');
      }
    }
  } catch {
    issue('db_unreadable', 'error', 'Check cache permissions and database integrity.');
  } finally {
    if (db && !cacheDb) db.close();
  }
  const severity = issues.some((i) => i.severity === 'error') ? 'error' : issues.length ? 'warn' : 'ok';
  return { ok: severity === 'ok', severity, issues, index, storage, sync };
}

export function formatDoctorText({ severity, issues, index, storage, sync }) {
  const size = (n) => {
    if (n == null) return 'unknown';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${Math.round(n / 1024)} KiB`;
    return `${(n / 1048576).toFixed(1)} MiB`;
  };
  const ready = (source) => index.ready[source] ? 'ready' : 'unconfirmed';
  const lines = [`AGY Lens doctor  ${severity.toUpperCase()}`];
  if (storage.rows.turns != null) {
    const sources = `desktop ${ready('desktop')}, CLI ${ready('cli')}`;
    lines.push(`Index    ${storage.rows.turns} turns, ${storage.rows.indexed_files ?? '?'} files  ·  ${sources}`);
  }
  if (storage.dbBytes != null || storage.pageCount != null) {
    const check = storage.quickCheck ? `  ·  quick check ${storage.quickCheck}` : '';
    const backups = storage.backupCount ? `  ·  ${storage.backupCount} backups (${size(storage.backupBytes)})` : '';
    lines.push(`Storage  DB ${size(storage.dbBytes)}, WAL ${size(storage.walBytes)}${backups}${check}`);
  }
  if (sync.peerCount) lines.push(`Sync     ${sync.peerCount} peers, ${sync.staleCount} stale`);
  for (const { severity, detail } of issues) lines.push(`${severity.toUpperCase()}  ${detail}`);
  return lines.join('\n');
}
