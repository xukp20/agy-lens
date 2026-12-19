import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { atomic, check, inspect, read, remove } from './fs_safe.mjs';
import { email, refreshTokenOf } from './vault.mjs';
import { nativeSlot } from './native.mjs';

export function windowsCopy(token) {
  const copy = { ...token };
  if (Buffer.byteLength(JSON.stringify(copy)) > 2560) {
    if (!copy.id_token_email && email(copy)) copy.id_token_email = email(copy);
    delete copy.id_token;
  }
  check(Buffer.byteLength(JSON.stringify(copy)) <= 2560, 'CREDENTIAL_TOO_LARGE');
  return copy;
}

export function slotPaths(p) {
  const cli = join(p.gemini, 'antigravity-cli', 'antigravity-oauth-token');
  const hub = join(p.gemini, 'jetski-standalone-oauth-token');
  return {
    cli, cliUnified: cli + '-unified', C: cli + '-unified-session',
    hub, hubUnified: hub + '-unified', D: hub + '-unified-session',
    S: join(p.gemini, 'antigravity-unified-session'), scopeFile: p.scopeFile,
  };
}

const accounts = { keychain: 'antigravity', keychainUnified: 'antigravity-unified' };
export const isToken = name => /^(cli|hub|keychain)(Unified)?$/.test(name);
export const variantOf = name => name.endsWith('Unified') ? 'unified' : 'legacy';
const encode = value => Buffer.from(JSON.stringify(value));

export function slots(p) {
  const files = slotPaths(p);
  const linux = p.platform === 'linux';
  const bus = linux && !!(p.env.DBUS_SESSION_BUS_ADDRESS ||
    existsSync(join(p.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid(), 'bus')));
  const cliMarker = bus && p.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== 'true' ? 'S' : 'C';

  function access(name, bytes) {
    if (Object.hasOwn(accounts, name)) {
      check(!linux, 'INVALID_SLOT');
      return nativeSlot(p, accounts[name], bytes);
    }
    check(Object.hasOwn(files, name), 'INVALID_SLOT');
    const path = files[name];
    if (bytes === undefined) return read(path, false);
    if (bytes === null) return remove(path);
    atomic(path, bytes, { strict: false });
  }

  function active(kind) {
    if (!linux && kind === 'keychain') {
      const unifiedFlag = !!inspect(files.S);
      const primaryName = unifiedFlag ? 'keychainUnified' : 'keychain';
      let raw = access(primaryName);
      if (raw) return { name: primaryName, variant: variantOf(primaryName), raw, token: JSON.parse(raw) };
      const altName = unifiedFlag ? 'keychain' : 'keychainUnified';
      raw = access(altName);
      if (raw) return { name: altName, variant: variantOf(altName), raw, token: JSON.parse(raw) };
      // Official Desktop/LS fallback files (`jetski-standalone-oauth-token(-unified)`).
      const fileOrder = (unifiedFlag || !!inspect(files.D)) ? ['hubUnified', 'hub'] : ['hub', 'hubUnified'];
      for (const fname of fileOrder) {
        raw = access(fname);
        if (raw) return { name: fname, variant: variantOf(fname), raw, token: JSON.parse(raw) };
      }
      return { name: primaryName, variant: variantOf(primaryName), raw: null, token: null };
    }
    const marker = { cli: cliMarker, hub: 'D', keychain: 'S' }[kind];
    const unified = !!inspect(files[marker]);
    const name = kind + (unified ? 'Unified' : '');
    const raw = access(name);
    return { name, variant: variantOf(name), raw, token: raw && JSON.parse(raw) };
  }

  function plan(entry, scope, { hot = false } = {}) {
    const changes = [];
    const unified = entry.variant !== 'legacy';
    const token = entry.token;
    function put(name, bytes) {
      const before = access(name);
      if (!hot && name.startsWith('hub') && before) {
        const old = JSON.parse(before);
        if (Object.hasOwn(old, 'writer_id')) bytes = encode({ ...token, writer_id: old.writer_id });
      }
      changes.push({ name, before, bytes });
    }
    function mark(name, enabled) {
      const old = access(name);
      changes.push({ name, before: old, bytes: enabled ? old ?? Buffer.from('1') : null });
    }
    if (linux) {
      put(unified ? 'cliUnified' : 'cli', encode(token));
      mark('C', unified);
      if (bus || inspect(files.S)) mark('S', unified);
      if (scope === 'cli+hub') {
        put('hubUnified', encode(token));
        mark('D', true);
      }
    } else {
      put(unified ? 'keychainUnified' : 'keychain', encode(p.platform === 'win32' ? windowsCopy(token) : token));
      mark('S', unified);
      for (const name of ['hub', 'hubUnified']) {
        if (inspect(files[name])) put(name, encode(token));
      }
      put('scopeFile', null);
    }
    return changes;
  }
  return { access, active, plan };
}

export function verified(actual, expected) {
  if (actual === null || expected === null) return actual === expected;
  const a = JSON.parse(actual);
  const b = JSON.parse(expected);
  const rtA = refreshTokenOf(a);
  return !!rtA && rtA === refreshTokenOf(b) && email(a) === email(b);
}
