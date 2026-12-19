import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { inspect, json, sha256 } from '../lib/fs_safe.mjs';
import { slots } from '../lib/slots.mjs';
import { command, sandbox, token } from './helpers.mjs';

const linux = { skip: process.platform !== 'linux' };

test('install manifest and runtime, capture, list, uninstall, confirm purge preserve official login', linux, t => {
  const p = sandbox(t);
  const io = slots(p);
  const original = Buffer.from(JSON.stringify(token('local', { writer_id: 'private' })));
  io.access('cli', original);
  const s = command(p, ['status']);
  assert.equal(s.installed, false);
  assert.equal(s.vaultProtection, 'file_0600');
  assert.equal(s.activeSlotSummary.email, 'local@example.test');
  assert.equal(command(p, ['install']).enabled, true);
  const manifest = json(join(p.runtime, 'manifest.json'));
  assert.equal(manifest.version, '1.0.0');
  for (const file of manifest.files) {
    assert.equal(sha256(readFileSync(join(p.runtime, file.path))), file.sha256);
  }
  const runtime = join(p.runtime, 'bin', 'agy-switcher.mjs');
  assert.equal(command(p, ['status'], 0, runtime).enabled, true);
  const { slot } = command(p, ['capture', '--label', 'A', '--scope', 'cli'], 0, runtime);
  assert.deepEqual(command(p, ['list']).slots, [slot]);
  assert.equal(command(p, ['uninstall'], 0, runtime).enabled, false);
  assert.ok(!inspect(p.runtime));
  assert.equal(command(p, ['status']).enabled, false);
  assert.deepEqual(command(p, ['list']).slots, [slot]);
  assert.equal(command(p, ['purge-vault'], 1).errorCode, 'CONFIRM_REQUIRED');
  assert.ok(inspect(p.body));
  assert.equal(command(p, ['purge-vault', '--confirm']).purged, true);
  assert.ok(!inspect(p.vault));
  assert.deepEqual(io.access('cli'), original);
});

test('custom runtime target and unrelated files survive safe uninstall', linux, t => {
  const p = sandbox(t);
  const dir = join(p.home, 'custom');
  assert.equal(command(p, ['install', '--target', dir]).target, dir);
  const other = join(dir, 'unrelated');
  writeFileSync(other, 'keep');
  command(p, ['uninstall']);
  assert.equal(readFileSync(other, 'utf8'), 'keep');
  assert.ok(!inspect(join(dir, 'bin')));
  assert.equal(command(p, ['install', '--target', dir], 1).errorCode, 'TARGET_NOT_EMPTY');
});

test('list only reads index and remove never alters active credential', linux, t => {
  const p = sandbox(t);
  const io = slots(p);
  io.access('cli', Buffer.from(JSON.stringify(token('current'))));
  const { slot } = command(p, ['capture']);
  const backup = readFileSync(p.body);
  writeFileSync(p.body, 'secret-invalid');
  assert.deepEqual(command(p, ['list']).slots, [slot]);
  writeFileSync(p.body, backup);
  command(p, ['remove', '--slot', slot.slotId]);
  assert.deepEqual(command(p, ['list']).slots, []);
  assert.deepEqual(io.active('cli').token, token('current'));
});

test('strict command, option, id and scope allowlists, errors never echo input', linux, t => {
  const p = sandbox(t);
  for (const args of [
    ['secret-unknown'], ['status', '--secret-option'], ['switch', '--slot', '../secret-invalid'],
    ['remove', '--slot', 'a'], ['capture', '--scope', 'secret-invalid'],
    ['switch', '--slot', randomUUID(), '--scope', 'hub'], ['switch', '--slot', randomUUID(), '--no-restart'],
    ['consume-receipt', '--tx-id', '../secret-invalid'], ['capture', '--label', 'a', '--label', 'b'],
  ]) assert.equal(command(p, args, 1).ok, false);
  slots(p).access('cli', Buffer.from('secret-malformed'));
  assert.equal(command(p, ['capture'], 1).ok, false);
});

test('CLI switches synchronously and via detached worker with an isolated empty process list', linux, async t => {
  const p = sandbox(t);
  const io = slots(p);
  const preload = join(p.home, 'mock-processes.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readdirSync;
    fs.readdirSync = (path, ...args) => path === '/proc' ? [] : read(path, ...args);
    syncBuiltinESMExports();
  `);
  p.env.NODE_OPTIONS = '--import=' + preload;
  writeFileSync(join(p.home, 'agy'), '#!/bin/sh\necho "server not running"\n', { mode: 0o700 });
  io.access('cliUnified', Buffer.from(JSON.stringify(token('first'))));
  io.access('C', Buffer.from('1'));
  const { slotId } = command(p, ['capture']).slot;
  io.access('cliUnified', Buffer.from(JSON.stringify(token('second'))));
  const args = ['switch', '--slot', slotId];
  const sync = command(p, args);
  assert.equal(sync.mode, 'sync');
  assert.equal(sync.receipt.status, 'committed');
  assert.equal(sync.receipt.email, 'first@example.test');
  assert.deepEqual(io.active('cli').token, token('first'));
  const asyncResult = command(p, [...args, '--scope', 'cli+hub']);
  assert.equal(asyncResult.accepted, true);
  const { waitGone } = await import('../lib/cold_switch.mjs');
  await waitGone(() => inspect(p.lock) ? [1] : [], { timeout: 7000 });
  assert.equal(command(p, ['status']).pendingReceiptsCount, 2);
  assert.equal(command(p, ['consume-receipt', '--tx-id', asyncResult.txId]).receipt.status, 'committed');
  assert.deepEqual(io.active('hub').token, token('first'));
  assert.equal(command(p, ['recover']).receipt, null);
});
