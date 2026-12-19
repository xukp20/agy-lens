import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { inspect, json, remove, sha256, writeJson } from '../lib/fs_safe.mjs';
import { consume, pending, receipt, recover, transact } from '../lib/transaction.mjs';
import { slots } from '../lib/slots.mjs';
import { list, vault } from '../lib/vault.mjs';
import { cli, request, sandbox, token } from './helpers.mjs';

const raw = value => Buffer.from(JSON.stringify(value));

function scenario(t) {
  const p = sandbox(t);
  const req = request(p);
  const io = slots(p);
  const original = raw(token('old', { writer_id: 'saved', extra: 10 }));
  io.access('cliUnified', original);
  io.access('C', Buffer.from('C'));
  return { p, req, io, original };
}

function interrupted(t, committed) {
  const s = scenario(t);
  const { p, io, req } = s;
  let journal;
  const result = transact(p, req, {
    ...io,
    access(name, bytes) {
      if (bytes !== undefined) journal ??= json(p.journal);
      return io.access(name, bytes);
    },
  });
  assert.equal(result.status, 'committed');
  assert.ok(!inspect(p.journal));
  if (!committed) remove(join(p.receipts, req.txId + '.json'));
  writeJson(p.journal, journal);
  return s;
}

test('auto-capture precedes durable backup, verification failure restores exact bytes', t => {
  const { p, io, req, original } = scenario(t);
  let written = false;
  let injected = false;
  const r = transact(p, req, {
    ...io,
    access(name, bytes) {
      if (name === 'cliUnified' && bytes !== undefined && !written) {
        const { changes } = json(p.journal);
        assert.equal(changes[0].original, original.toString('base64'));
        assert.equal(changes[0].originalHash, sha256(original));
        assert.equal(changes[0].targetHash, sha256(bytes));
        assert.ok(list(p).some(e => e.autoCaptured));
        written = true;
      } else if (name === 'cliUnified' && written && !injected && bytes === undefined) {
        injected = true;
        return raw(token('wrong'));
      }
      return io.access(name, bytes);
    },
  });
  assert.equal(r.errorCode, 'VERIFY_FAILED');
  assert.equal(r.status, 'failed');
  assert.deepEqual(io.access('cliUnified'), original);
  assert.equal(inspect(p.journal), undefined);
  assert.equal(list(p).length, 2);
  assert.doesNotMatch(JSON.stringify(r), /secret|token|writer_id/);
});

test('known active account retains its slot and renewed credential', t => {
  const { p, io, req } = scenario(t);
  const old = vault(p).capture(token('old'));
  const renewed = token('old', { refresh_token: 'renewed' });
  io.access('cliUnified', raw(renewed));
  transact(p, req);
  assert.deepEqual(vault(p).get(old.slotId).token, renewed);
  assert.equal(list(p).length, 2);
});

test('a new login between capture and planning is preserved', t => {
  const { p, io, req } = scenario(t);
  const fresh = raw(token('third'));
  assert.throws(() => transact(p, req, {
    ...io,
    plan(...args) {
      io.access('cliUnified', fresh);
      return io.plan(...args);
    },
  }), /EXTERNAL_CHANGE/);
  assert.deepEqual(io.access('cliUnified'), fresh);
  assert.ok(list(p).some(e => e.autoCaptured && e.email.startsWith('t') && e.slotId !== req.slotId));
  assert.ok(!inspect(p.journal));
});

test('journal unlink failure occurs only after the committed receipt is durable', t => {
  const { p, io, req } = scenario(t);
  const unlink = fs.unlinkSync;
  const mock = t.mock.method(fs, 'unlinkSync', path => {
    if (path === p.journal) {
      assert.equal(json(join(p.receipts, req.txId + '.json')).status, 'committed');
      throw new Error('simulated crash');
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => transact(p, req), /simulated crash/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(inspect(p.journal));
  assert.equal(recover(p).status, 'committed');
  assert.deepEqual(io.active('cli').token, token('target'));
});

test('committed crash window prevents consumption, rolls forward even after TTL', t => {
  const { p, req, io } = interrupted(t, true);
  assert.equal(consume(p, req.txId), null);
  const path = join(p.receipts, req.txId + '.json');
  writeJson(path, { ...json(path), expiresAtMs: 1 });
  assert.equal(recover(p).status, 'committed');
  assert.deepEqual(io.active('cli').token, token('target'));
  assert.equal(recover(p), null);
  assert.equal(consume(p), null);
});

test('without committed receipt recovery rolls back target hashes idempotently', t => {
  const { p, io, original } = interrupted(t, false);
  assert.equal(recover(p).status, 'failed');
  assert.deepEqual(io.access('cliUnified'), original);
  assert.equal(recover(p), null);
});

test('third-party login cancels entire rollback and is auto-captured', t => {
  const { p, io } = interrupted(t, false);
  const external = raw(token('other', { writer_id: 'external' }));
  io.access('cliUnified', external);
  const r = recover(p);
  assert.equal(r.errorCode, 'EXTERNAL_CHANGE');
  assert.deepEqual(io.access('cliUnified'), external);
  const captured = list(p).find(e => e.email.startsWith('o') && vault(p).get(e.slotId).token.refresh_token.endsWith('other'));
  assert.equal(captured.autoCaptured, true);
  assert.equal(recover(p), null);
});

test('receipt lifetime is 30 minutes and expired receipts cannot be claimed', t => {
  const p = sandbox(t);
  const req = request(p);
  const r = receipt(p, req, 'committed');
  assert.equal(r.expiresAtMs - r.switchedAtMs, 1800000);
  writeJson(join(p.receipts, req.txId + '.json'), { ...r, expiresAtMs: Date.now() - 1 });
  assert.equal(consume(p), null);
  assert.equal(pending(p).length, 0);
});

test('unexpected receipt and process fields never reach consumers', t => {
  const p = sandbox(t);
  const req = request(p);
  const r = receipt(p, req, 'failed', 'ACTIVE_PROCESSES', [{ pid: 9, name: 'agy' }]);
  const dirty = { ...r, ...token('hidden'), staleProcesses: [{ ...r.staleProcesses[0], argv: ['secret'] }] };
  writeJson(join(p.receipts, req.txId + '.json'), dirty);
  assert.deepEqual(consume(p), r);
});

test('concurrent receipt consumers have exactly one winner per txId', { skip: process.platform !== 'linux' }, async t => {
  const p = sandbox(t);
  const req = request(p);
  receipt(p, req, 'committed');
  receipt(p, { ...req, txId: randomUUID() }, 'failed');
  const run = promisify(execFile);
  const results = await Promise.all(Array.from({ length: 8 }, async () => {
    const r = await run(process.execPath, [cli, 'consume-receipt', '--tx-id', req.txId, '--json'],
      { cwd: p.home, env: p.env });
    return JSON.parse(r.stdout).receipt;
  }));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(consume(p).status, 'failed');
  assert.equal(consume(p), null);
});
