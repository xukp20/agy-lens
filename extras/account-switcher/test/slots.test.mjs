import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { slots, verified, windowsCopy } from '../lib/slots.mjs';
import { prefix, security } from '../lib/native.mjs';
import { vault } from '../lib/vault.mjs';
import { transact } from '../lib/transaction.mjs';
import { jwt, macMock, request, sandbox, token } from './helpers.mjs';

const raw = value => Buffer.from(JSON.stringify(value));

test('Linux C/S routing with no bus, explicit and runtime bus, forced file, D independent', t => {
  const p = sandbox(t);
  const io = slots(p);
  for (const bus of ['none', 'address', 'runtime']) {
    if (bus === 'address') p.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=mock';
    if (bus === 'runtime') {
      delete p.env.DBUS_SESSION_BUS_ADDRESS;
      writeFileSync(join(p.home, 'bus'), '');
    }
    for (const forced of [true, false]) {
      p.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = String(forced);
      for (const C of [true, false]) for (const S of [true, false]) {
        io.access('C', C ? Buffer.alloc(0) : null);
        io.access('S', S ? Buffer.from('1') : null);
        io.access('D', S ? Buffer.from('1') : null);
        const active = slots(p).active;
        assert.equal(active('cli').name, (bus === 'none' || forced ? C : S) ? 'cliUnified' : 'cli');
        assert.equal(active('hub').name, S ? 'hubUnified' : 'hub');
      }
    }
  }
});

test('unified maintains C and conditional S, legacy clears them, cli leaves Hub alone', t => {
  for (const bus of [true, false]) for (const existing of [true, false]) {
    const p = sandbox(t);
    if (bus) p.env.DBUS_SESSION_BUS_ADDRESS = 'mock';
    const io = slots(p);
    if (existing) io.access('S', Buffer.from('original'));
    io.access('hubUnified', raw(token('hub')));
    const apply = variant => {
      for (const { name, bytes } of io.plan({ token: token('a'), variant }, 'cli')) io.access(name, bytes);
    };
    apply('unified');
    assert.ok(io.access('C'));
    assert.equal(!!io.access('S'), bus || existing);
    apply('legacy');
    assert.equal(io.access('C'), null);
    assert.equal(io.access('S'), null);
    assert.equal(io.access('D'), null);
    assert.deepEqual(JSON.parse(io.access('hubUnified')), token('hub'));
  }
});

test('cli+hub preserves only the local writer_id and sets D', t => {
  for (const old of [undefined, 'local']) {
    const p = sandbox(t);
    const io = slots(p);
    io.access('hubUnified', raw(token('old', { writer_id: old })));
    const r = transact(p, request(p, 'cli+hub'));
    assert.equal(r.status, 'committed');
    assert.ok(io.access('D'));
    assert.equal(io.active('hub').token.writer_id, old);
    assert.equal(io.active('cli').token.writer_id, undefined);
  }
});

test('verify ignores volatile fields but requires refresh token and matching email', () => {
  assert.ok(verified(raw(token('a')), raw(token('a', { access_token: 'changed', id_token_email: 'A@example.test' }))));
  assert.ok(!verified(raw(token('a')), raw(token('a', { id_token_email: 'b@example.test' }))));
  assert.ok(!verified(raw({}), raw({})));
});

test('Windows counts UTF-8 bytes and shrinks only the derived copy', () => {
  const full = token('a', { id_token: jwt('x'.repeat(3000), 'User@Example.Test'), id_token_email: '' });
  const copy = windowsCopy(full);
  assert.equal(copy.id_token, undefined);
  assert.equal(copy.id_token_email, 'user@example.test');
  assert.ok(full.id_token);
  assert.throws(() => windowsCopy(token('a', { extra: '中'.repeat(900) })), /CREDENTIAL_TOO_LARGE/);
  const exact = { x: 'x'.repeat(2552) };
  assert.deepEqual(windowsCopy(exact), exact);
  assert.throws(() => windowsCopy({ x: exact.x + 'x' }), /CREDENTIAL_TOO_LARGE/);
});

test('PowerShell mock receives DPAPI and raw Credential Manager data only via stdin', t => {
  const p = sandbox(t, 'win32');
  let credential;
  p.run = (exe, args, { input }) => {
    assert.match(exe, /WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    const { action, target, data } = JSON.parse(input);
    assert.doesNotMatch(args.join(' '), /secret-|gemini:/);
    if (data) assert.ok(!args.join(' ').includes(data));
    if (['protect', 'unprotect'].includes(action)) {
      return { status: 0, stdout: Buffer.from(data, 'base64').reverse().toString('base64') };
    }
    if (target === 'gemini:antigravity' && action === 'get') return { status: 0, stdout: '-' };
    assert.equal(target, 'gemini:antigravity-unified');
    if (action === 'set') credential = data;
    return { status: 0, stdout: credential || '-' };
  };
  const req = request(p, 'desktop');
  const full = token('target', { id_token: jwt('x'.repeat(3000)) });
  vault(p).capture(full);
  const io = slots(p);
  io.access('scopeFile', Buffer.from('old'));
  assert.equal(transact(p, req).status, 'committed');
  assert.equal(io.access('scopeFile'), null);
  assert.deepEqual(JSON.parse(Buffer.from(credential, 'base64')), token('target'));
  vault(p).capture(io.active('keychain').token);
  assert.deepEqual(vault(p).get(req.slotId).token, full);
});

test('macOS security stdin, encoding, existing standalone slots and user scope cleanup', t => {
  const p = sandbox(t, 'darwin');
  const items = macMock(p);
  const io = slots(p);
  io.access('hub', raw(token('old')));
  io.access('scopeFile', Buffer.from('old'));
  assert.equal(transact(p, request(p, 'desktop')).status, 'committed');
  assert.equal(items.get('gemini:antigravity-unified'), prefix + raw(token('target')).toString('base64'));
  assert.deepEqual(io.active('keychain').token, token('target'));
  assert.deepEqual(JSON.parse(io.access('hub')), token('target'));
  assert.equal(io.access('hubUnified'), null);
  assert.equal(io.access('scopeFile'), null);
  assert.throws(() => security('set', 'x', 'a', 'a'.repeat(4096), p.run), /KEYCHAIN_TOO_LARGE/);
});

test('macOS active(keychain) falls back to jetski-standalone-oauth-token files when Keychain is empty', t => {
  const p = sandbox(t, 'darwin');
  macMock(p);
  const io = slots(p);
  assert.equal(io.active('keychain').token, null);

  io.access('hub', raw(token('legacy-mac')));
  const foundLegacy = io.active('keychain');
  assert.equal(foundLegacy.name, 'hub');
  assert.equal(foundLegacy.variant, 'legacy');
  assert.deepEqual(foundLegacy.token, token('legacy-mac'));

  io.access('hubUnified', raw(token('unified-mac')));
  io.access('D', Buffer.from('1'));
  const foundUnified = io.active('keychain');
  assert.equal(foundUnified.name, 'hubUnified');
  assert.equal(foundUnified.variant, 'unified');
  assert.deepEqual(foundUnified.token, token('unified-mac'));
});
