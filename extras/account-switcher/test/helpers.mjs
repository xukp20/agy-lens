import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { paths, source } from '../lib/paths.mjs';
import { vault } from '../lib/vault.mjs';

export function sandbox(t, platform = 'linux') {
  const home = mkdtempSync(join(tmpdir(), 'agy-test-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const env = { HOME: home, USERPROFILE: home, PATH: home, XDG_RUNTIME_DIR: home,
    AGY_SWITCHER_HOME: join(home, 'state') };
  const p = paths({ home, platform, env });
  p.run = () => assert.fail('unexpected native call');
  return p;
}

export function token(name, extra = {}) {
  return { refresh_token: 'secret-refresh-' + name, access_token: 'secret-access-' + name,
    id_token_email: name + '@example.test', ...extra };
}

export function jwt(sub, email) {
  return 'header.' + Buffer.from(JSON.stringify({ sub, email })).toString('base64url') + '.signature';
}

export function request(p, scope = 'cli', variant = 'unified') {
  const { slotId } = vault(p).capture(token('target'), { variant });
  return { slotId, txId: randomUUID(), scope };
}

export const cli = join(source, 'bin', 'agy-switcher.mjs');

export function command(p, args, expected = 0, file = cli) {
  assert.equal(process.platform, 'linux');
  const r = spawnSync(process.execPath, [file, ...args, '--json'], { cwd: p.home, env: p.env, encoding: 'utf8' });
  assert.doesNotMatch(r.stdout + r.stderr, /secret-|refresh_token|access_token|id_token|writer_id|signature/);
  assert.equal(r.stderr, '');
  assert.equal(r.status, expected, r.stdout);
  return JSON.parse(r.stdout);
}

export function macMock(p) {
  const items = new Map();
  p.run = (exe, args, { input }) => {
    assert.equal(exe, '/usr/bin/security');
    assert.deepEqual(args, ['-i']);
    const key = input.match(/-s (\S+) -a (\S+)/).slice(1).join(':');
    if (input.startsWith('add')) items.set(key, input.match(/-w (\S+)/)[1]);
    else if (input.startsWith('delete')) items.delete(key);
    else if (!items.has(key)) return { status: 44 };
    return { status: 0, stdout: items.get(key) || '' };
  };
  return items;
}
