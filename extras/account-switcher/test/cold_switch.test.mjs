import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { coldSwitch, waitGone } from '../lib/cold_switch.mjs';
import { inspect, json } from '../lib/fs_safe.mjs';
import { slots } from '../lib/slots.mjs';
import { command, macMock, request, sandbox, token } from './helpers.mjs';

const hub = { pid: 22, name: 'language_server', startedAtMs: 1 };
const idle = () => ({ status: 0, stdout: 'not running' });
function clock() {
  let ms = 0;
  return { now: () => ms, sleep: async n => { ms += n; } };
}

test('active CLI or active turn refuses before any writes, idle server stops first', async t => {
  const p = sandbox(t);
  const scan = () => [{ pid: 5, name: 'agy' }];
  const active = await coldSwitch(p, request(p), { scan, run: idle });
  assert.equal(active.errorCode, 'ACTIVE_PROCESSES');
  assert.deepEqual(active.staleProcesses, scan());
  assert.equal(slots(p).active('cli').token, null);
  let running = true;
  const server = () => running ? [{ name: 'server', pid: 4 }] : [];
  const busy = await coldSwitch(p, request(p), {
    scan: server, run: () => ({ status: 0, stdout: 'active turns: 1' }),
  });
  assert.equal(busy.errorCode, 'ACTIVE_TURN');
  const calls = [];
  const result = await coldSwitch(p, request(p), {
    scan: server,
    run(exe, args) {
      assert.equal(exe, 'agy');
      assert.equal(slots(p).active('cli').token, null);
      calls.push(args.join(' '));
      if (args[1] === 'stop') running = false;
      return { status: 0, stdout: 'idle' };
    },
  });
  assert.equal(result.status, 'committed');
  assert.deepEqual(calls, ['server status', 'server stop']);
});

test('Hub timeout after 15s sends TERM once, never escalates, never writes', async t => {
  const p = sandbox(t);
  const signals = [];
  const timing = clock();
  const r = await coldSwitch(p, request(p, 'cli+hub'), {
    scan: () => [hub], run: idle, timing, signal: (...args) => signals.push(args),
  });
  assert.equal(timing.now(), 15000);
  assert.equal(r.errorCode, 'EXIT_TIMEOUT');
  assert.deepEqual(signals, [[22, 'SIGTERM']]);
  assert.equal(slots(p).active('cli').token, null);
});

test('unrecognized server status never triggers a stop or write', async t => {
  const p = sandbox(t);
  const r = await coldSwitch(p, request(p), {
    scan: () => [],
    run(exe, args) {
      assert.equal(args[1], 'status');
      return { status: 0, stdout: 'server running' };
    },
  });
  assert.equal(r.errorCode, 'SERVER_STATE_UNKNOWN');
  assert.equal(slots(p).active('cli').token, null);
});

test('Hub restarted during writes yields stale_ls, a later restart does not', async t => {
  for (const stale of [true, false]) {
    const p = sandbox(t);
    const io = slots(p);
    const r = await coldSwitch(p, request(p, 'cli+hub'), {
      run: idle, signal: () => assert.fail('unexpected signal'),
      scan: () => io.access('D') ? [{ ...hub, startedAtMs: stale ? 1 : Date.now() + 5000 }] : [],
    });
    assert.equal(r.status, stale ? 'stale_ls' : 'committed');
    assert.equal(r.staleProcesses.length, Number(stale));
    assert.deepEqual(json(join(p.receipts, r.txId + '.json')), r);
  }
});

test('macOS no-restart refuses live App, auto mode quits then opens after write', async t => {
  const p = sandbox(t, 'darwin');
  macMock(p);
  const app = [{ name: 'Antigravity', pid: 42 }];
  const calls = [];
  const deps = {
    scan: () => calls.length ? [] : app,
    run(exe) {
      calls.push(exe);
      if (exe === '/usr/bin/open') assert.ok(slots(p).active('keychain').token);
      return { status: 0 };
    },
  };
  const r = await coldSwitch(p, { ...request(p, 'desktop'), noRestart: true }, deps);
  assert.equal(r.errorCode, 'ACTIVE_PROCESSES');
  assert.equal(calls.length, 0);
  assert.equal((await coldSwitch(p, request(p, 'desktop'), deps)).status, 'committed');
  assert.deepEqual(calls, ['/usr/bin/osascript', '/usr/bin/open']);
});

test('real detached worker owns lock at ready and refuses a second launch', { skip: process.platform !== 'linux' }, async t => {
  const p = sandbox(t);
  const req = request(p, 'cli+hub');
  // Block preflight inside a fake agy, then fail before process enumeration or signalling.
  writeFileSync(join(p.home, 'agy'), `#!/bin/sh
while [ ! -e "$HOME/release" ]; do /bin/sleep 0.05; done
exit 2
`, { mode: 0o700 });
  const args = ['switch', '--slot', req.slotId, '--scope', req.scope];
  const first = command(p, args);
  try {
    assert.equal(first.accepted, true);
    assert.equal(first.mode, 'detached');
    assert.equal(json(p.lock).txId, first.txId);
    assert.equal(command(p, args, 1).errorCode, 'BUSY');
  } finally {
    writeFileSync(join(p.home, 'release'), '');
    await waitGone(() => inspect(p.lock) ? [1] : [], { timeout: 7000 });
  }
  const r = command(p, ['consume-receipt', '--tx-id', first.txId]).receipt;
  assert.equal(r.errorCode, 'SERVER_STATUS_FAILED');
  assert.equal(slots(p).active('cli').token, null);
});

test('hot mode writes credentials without stopping App or Hub and drops writer_id', async t => {
  // macOS hot switch keeps Antigravity running without calling osascript/open
  const pm = sandbox(t, 'darwin');
  macMock(pm);
  const ioMac = slots(pm);
  ioMac.access('hub', Buffer.from(JSON.stringify(token('old', { writer_id: 'ls-mac-1' }))));
  const macCalls = [];
  const rMac = await coldSwitch(pm, { ...request(pm, 'desktop'), hot: true }, {
    scan: () => [{ name: 'Antigravity', pid: 40 }, { name: 'language_server', pid: 41 }],
    run(exe) { macCalls.push(exe); return { status: 0 }; },
  });
  assert.equal(rMac.status, 'committed');
  assert.deepEqual(macCalls, []);
  assert.equal(JSON.parse(ioMac.access('hub')).writer_id, undefined);

  // Linux cli+hub hot switch leaves language_server running and drops writer_id
  const pl = sandbox(t);
  const ioLin = slots(pl);
  ioLin.access('hubUnified', Buffer.from(JSON.stringify(token('old', { writer_id: 'ls-lin-1' }))));
  const signals = [];
  const rLin = await coldSwitch(pl, { ...request(pl, 'cli+hub'), hot: true }, {
    scan: () => [{ name: 'language_server', pid: 55, startedAtMs: 100 }],
    run: () => ({ status: 0, stdout: 'Status: inactive', stderr: '' }),
    signal(pid, sig) { signals.push([pid, sig]); },
  });
  assert.equal(rLin.status, 'committed');
  assert.equal(rLin.warning, undefined);
  assert.deepEqual(signals, []);
  assert.equal(ioLin.active('hub').token.writer_id, undefined);
});
