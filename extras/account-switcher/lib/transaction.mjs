import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  check, errorCode, inspect, json, lock, remove, rename, sha256, SwitchError, uuidRE, writeJson,
} from './fs_safe.mjs';
import { email, loadSecret, saveSecret, vault } from './vault.mjs';
import { isToken, slots, variantOf, verified } from './slots.mjs';

const digest = bytes => bytes === null ? null : sha256(bytes);
const ttl = 30 * 60 * 1000;

function receiptPath(p, txId) {
  check(uuidRE.test(txId), 'INVALID_TRANSACTION');
  return join(p.receipts, txId + '.json');
}

function publicReceipt(record) {
  const { txId, status, email, slotId, scope, switchedAtMs, expiresAtMs, errorCode, staleProcesses } = record;
  check(uuidRE.test(txId) && uuidRE.test(slotId) && ['committed', 'failed', 'stale_ls'].includes(status) &&
    ['cli', 'cli+hub', 'desktop'].includes(scope) && typeof email === 'string' &&
    Number.isSafeInteger(switchedAtMs) && Number.isSafeInteger(expiresAtMs) &&
    (errorCode === null || /^[A-Z_]+$/.test(errorCode)) && Array.isArray(staleProcesses), 'INVALID_RECEIPT');
  const processes = staleProcesses.map(({ name, pid, startedAtMs }) => {
    check(['agy', 'server', 'language_server', 'Antigravity'].includes(name) &&
      Number.isSafeInteger(pid) && (startedAtMs === undefined || Number.isFinite(startedAtMs)), 'INVALID_RECEIPT');
    return startedAtMs === undefined ? { name, pid } : { name, pid, startedAtMs };
  });
  return { txId, status, email, slotId, scope, switchedAtMs, expiresAtMs, errorCode, staleProcesses: processes };
}

export function receipt(p, request, status, errorCode = null, staleProcesses = []) {
  const { txId, slotId, scope, email = '' } = request;
  const switchedAtMs = Date.now();
  const result = publicReceipt({ txId, status, email, slotId, scope, switchedAtMs, expiresAtMs: switchedAtMs + ttl,
    errorCode, staleProcesses });
  writeJson(receiptPath(p, txId), result);
  return result;
}

export function pending(p, txId) {
  if (!inspect(p.receipts)) return [];
  const names = txId ? [txId] : readdirSync(p.receipts)
    .filter(n => n.endsWith('.json') && uuidRE.test(n.slice(0, -5))).map(n => n.slice(0, -5));
  const found = [];
  for (const id of names) {
    try {
      const r = json(receiptPath(p, id));
      if (r && r.txId === id && r.expiresAtMs > Date.now()) found.push(r);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return found.sort((a, b) => a.switchedAtMs - b.switchedAtMs);
}

export function consume(p, txId) {
  for (const r of pending(p, txId)) {
    // The durable receipt is also the commit decision until the journal is gone.
    if (inspect(p.journal) || inspect(p.lock)) return null;
    const path = receiptPath(p, r.txId);
    const claim = path + '.' + randomUUID() + '.claimed';
    try {
      rename(path, claim);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    try {
      const claimed = json(claim);
      if (claimed.expiresAtMs > Date.now()) return publicReceipt(claimed);
    } finally {
      remove(claim);
    }
  }
  return null;
}

function committed(p, txId) {
  const r = json(receiptPath(p, txId));
  return r?.txId === txId && ['committed', 'stale_ls'].includes(r.status) ? publicReceipt(r) : null;
}

function rollback(p, io, journal, code) {
  const { changes, request } = journal;
  const conflicts = [];
  const restore = [];
  for (const item of changes) {
    const original = item.original === null ? null : Buffer.from(item.original, 'base64');
    check(digest(original) === item.originalHash, 'BACKUP_CORRUPT');
    const bytes = io.access(item.name);
    const hash = digest(bytes);
    if (hash !== item.originalHash && hash !== item.targetHash) conflicts.push({ ...item, bytes });
    else if (hash !== item.originalHash) restore.push({ ...item, original });
  }
  if (!conflicts.length) {
    for (const { name, original, originalHash, targetHash } of restore.reverse()) {
      const bytes = io.access(name);
      if (digest(bytes) === originalHash) continue;
      if (digest(bytes) !== targetHash) {
        conflicts.push({ name, bytes });
        break;
      }
      io.access(name, original);
      check(digest(io.access(name)) === originalHash, 'RESTORE_FAILED');
    }
  }
  if (conflicts.length) {
    const store = vault(p);
    for (const { name, bytes } of conflicts) {
      if (bytes && isToken(name)) store.capture(JSON.parse(bytes), { auto: true, variant: variantOf(name) });
    }
    code = 'EXTERNAL_CHANGE';
  }
  const r = receipt(p, request, 'failed', code);
  remove(p.journal);
  return r;
}

export function recover(p) {
  const release = lock(p);
  try {
    const journal = loadSecret(p, p.journal, 'journal');
    if (!journal) return null;
    const r = committed(p, journal.request.txId);
    if (r) {
      remove(p.journal);
      return r;
    }
    return rollback(p, slots(p), journal, 'INTERRUPTED');
  } finally {
    release();
  }
}

// Caller holds the switch lock from preflight through post-write process checks.
export function transact(p, request, io = slots(p)) {
  check(!inspect(p.journal), 'RECOVERY_REQUIRED');
  const store = vault(p);
  const target = store.get(request.slotId);
  const kinds = p.platform !== 'linux' ? ['keychain'] : request.scope === 'cli+hub' ? ['hub', 'cli'] : ['cli'];
  const active = kinds.map(kind => ({ kind, ...io.active(kind) }));
  for (const { kind, token, variant } of active) {
    if (token) store.capture(token, { auto: true, variant: kind === 'hub' ? undefined : variant });
  }
  request.email = email(target.token);
  const plan = io.plan(target, request.scope, { hot: Boolean(request.hot) });
  // A new login during capture must not become an unnoticed overwrite in the plan.
  for (const { name, raw } of active) {
    const change = plan.find(item => item.name === name);
    if (change && digest(change.before) !== digest(raw)) {
      if (change.before) store.capture(JSON.parse(change.before), { auto: true, variant: variantOf(name) });
      throw new SwitchError('EXTERNAL_CHANGE');
    }
  }
  const changes = plan.map(({ name, before, bytes }) => ({
    name, original: before?.toString('base64') ?? null, originalHash: digest(before), targetHash: digest(bytes),
  }));
  const journal = { request, changes };
  saveSecret(p, p.journal, 'journal', journal);
  try {
    for (const { name, bytes, before } of plan) {
      check(digest(io.access(name)) === digest(before), 'EXTERNAL_CHANGE');
      io.access(name, bytes);
    }
    for (const { name, bytes } of plan) {
      const actual = io.access(name);
      check(isToken(name) ? verified(actual, bytes) : digest(actual) === digest(bytes), 'VERIFY_FAILED');
    }
    const r = receipt(p, request, 'committed');
    remove(p.journal);
    return r;
  } catch (e) {
    if (committed(p, request.txId)) throw e;
    return rollback(p, io, journal, errorCode(e));
  }
}
