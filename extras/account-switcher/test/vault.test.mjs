import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { scryptSync } from 'node:crypto';
import { json, lock, writeJson } from '../lib/fs_safe.mjs';
import { paths, risks, source } from '../lib/paths.mjs';
import { list, seal, unseal, vault } from '../lib/vault.mjs';
import { jwt, macMock, sandbox, token } from './helpers.mjs';

test('private index has non-secret metadata only, vault drops writer_id and preserves unknown fields', t => {
  const p = sandbox(t);
  const entry = vault(p).capture(token('A', { writer_id: 'old', extra: 12 }), { auto: true });
  assert.equal(entry.autoCaptured, true);
  assert.deepEqual(json(p.body)[0].token, token('A', { extra: 12 }));
  assert.equal(list(p)[0].email, 'a@example.test');
  assert.doesNotMatch(readFileSync(p.index, 'utf8'), /secret|token|writer_id/);
  assert.equal(statSync(p.vault).mode & 0o777, 0o700);
  for (const file of [p.index, p.body]) assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('identity precedence is sub, refresh token, then normalized email', t => {
  const p = sandbox(t);
  const v = vault(p);
  const a = v.capture(token('a', { id_token: jwt('A') }));
  const b = v.capture(token('b'));
  const c = v.capture(token('c'));
  assert.equal(v.capture(token('b', { id_token: jwt('A'), id_token_email: 'c@example.test' })), a);
  assert.equal(v.capture(token('c', { id_token_email: 'b@example.test' })), c);
  assert.equal(v.capture(token('fresh', { id_token_email: ' B@EXAMPLE.TEST ' })), b);
  assert.throws(() => v.capture(token('b', { refresh_token: '' })), /INVALID_CREDENTIAL/);
});

test('scrypt-derived test key, fresh IV, tag and AAD binding reject tampering', () => {
  const key = scryptSync('synthetic', 'salt', 32);
  const box = seal(token('a'), key, 'id', 'vault');
  assert.deepEqual(unseal(box, key, 'id', 'vault'), token('a'));
  assert.equal(Buffer.from(box.iv, 'base64').length, 12);
  assert.equal(Buffer.from(box.tag, 'base64').length, 16);
  assert.notEqual(seal(token('a'), key, 'id', 'vault').iv, box.iv);
  for (const patch of [{ tag: '' }, { data: 'AA==' }, { version: 2 }, { id: 'other' }]) {
    assert.throws(() => unseal({ ...box, ...patch }, key, 'id', 'vault'), /AUTHENTICATION_FAILED/);
  }
  assert.throws(() => unseal(box, key, 'id', 'journal'), /AUTHENTICATION_FAILED/);
});

test('macOS master is independent and encrypted vault round trips', t => {
  const p = sandbox(t, 'darwin');
  const items = macMock(p);
  const entry = vault(p).capture(token('a'));
  assert.equal(items.size, 1);
  assert.doesNotMatch(readFileSync(p.body, 'utf8'), /secret/);
  assert.deepEqual(vault(p).get(entry.slotId).token, token('a'));
  items.clear();
  assert.throws(() => vault(p), /KEY_MISSING/);
});

test('symlink ancestors, links and insecure vault permissions are refused', t => {
  const p = sandbox(t);
  mkdirSync(p.root, { mode: 0o700 });
  symlinkSync(p.home, p.vault);
  assert.throws(() => vault(p), /UNSAFE_LINK/);
  const q = sandbox(t);
  vault(q).capture(token('a'));
  chmodSync(q.body, 0o644);
  assert.throws(() => vault(q), /UNSAFE_PERMISSIONS/);
  const r = sandbox(t);
  mkdirSync(r.vault, { recursive: true, mode: 0o700 });
  symlinkSync(join(r.home, 'missing'), r.body);
  assert.throws(() => vault(r), /UNSAFE_LINK/);
});

test('path exclusions and multi-user warning', t => {
  const p = sandbox(t);
  const data = join(p.home, 'custom-data');
  for (const dir of [p.gemini, data, source]) {
    assert.throws(() => paths({ home: p.home, env: { AGY_SWITCHER_HOME: join(dir, 'state'),
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: data } }), /UNSAFE_LOCATION/);
  }
  mkdirSync(p.root);
  chmodSync(p.root, 0o777);
  assert.equal(risks(p).multiUserWarning, true);
  assert.throws(() => lock(p), /UNSAFE_PERMISSIONS/);
});

test('foreign locks are preserved, only dead local owners may be reaped', t => {
  const p = sandbox(t);
  const old = { hostname: 'other-host', pid: 2147483647, startedAtMs: 1, txId: 'old' };
  writeJson(p.lock, old);
  assert.throws(() => lock(p), /BUSY/);
  assert.deepEqual(json(p.lock), old);
  writeJson(p.lock, { ...old, hostname: hostname() });
  const release = lock(p);
  assert.equal(json(p.lock).pid, process.pid);
  assert.throws(() => lock(p), /BUSY/);
  release();
  assert.equal(json(p.lock), null);
});
