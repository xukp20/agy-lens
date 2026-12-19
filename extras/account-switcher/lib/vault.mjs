import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { check, inspect, json, writeJson, SwitchError, uuidRE } from './fs_safe.mjs';
import { security, windows } from './native.mjs';

const service = 'agy-account-switcher';
export const protection = p => ({ linux: 'file_0600', darwin: 'keychain_aes_256_gcm',
  win32: 'dpapi_aes_256_gcm' })[p.platform];

function aad(id, purpose) {
  return Buffer.from(JSON.stringify([service, 1, purpose, id]));
}

export function seal(data, key, id, purpose) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(id, purpose));
  const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  return { version: 1, id, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'),
    data: body.toString('base64') };
}

export function unseal(box, key, id, purpose) {
  try {
    const iv = Buffer.from(box.iv, 'base64');
    check(box.version === 1 && box.id === id && iv.length === 12, 'INVALID_BOX');
    const cipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(aad(id, purpose));
    cipher.setAuthTag(Buffer.from(box.tag, 'base64'));
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(box.data, 'base64')), cipher.final()]));
  } catch {
    throw new SwitchError('AUTHENTICATION_FAILED');
  }
}

function master(p, create) {
  const meta = json(p.key);
  const id = meta?.id || randomUUID();
  check(uuidRE.test(id), 'BAD_KEY_ID');
  let key;
  if (!meta) {
    check(create && !inspect(p.body) && !inspect(p.journal), 'KEY_MISSING');
    key = randomBytes(32);
    if (p.platform === 'darwin') {
      security('set', service, id, key.toString('base64'), p.run);
      writeJson(p.key, { id });
    } else {
      const wrapped = windows('protect', '', key, p.run);
      check(wrapped?.length, 'KEY_MISSING');
      writeJson(p.key, { id, wrapped: wrapped.toString('base64') });
    }
  } else if (p.platform === 'darwin') {
    key = Buffer.from(security('get', service, id, undefined, p.run) || '', 'base64');
  } else {
    key = windows('unprotect', '', Buffer.from(meta.wrapped, 'base64'), p.run);
  }
  check(key?.length === 32, 'KEY_MISSING');
  return { key, id };
}

export function deleteMaster(p) {
  const meta = json(p.key);
  if (meta && p.platform === 'darwin') security('delete', service, meta.id, undefined, p.run);
}

export function loadSecret(p, path, purpose) {
  const box = json(path);
  if (box === null || p.platform === 'linux') return box;
  const { key, id } = master(p, false);
  return unseal(box, key, id, purpose);
}

export function saveSecret(p, path, purpose, data) {
  if (p.platform === 'linux') return writeJson(path, data);
  const { key, id } = master(p, true);
  writeJson(path, seal(data, key, id, purpose));
}

export function claims(token) {
  try {
    return JSON.parse(Buffer.from(token.id_token.split('.')[1], 'base64url')) || {};
  } catch {
    return {};
  }
}

export function email(token) {
  const value = token.id_token_email || claims(token).email;
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[^@\s]+@[^@\s]+$/.test(normalized) ? normalized : '';
}

export function refreshTokenOf(cred) {
  const raw = typeof cred?.token?.refresh_token === 'string'
    ? cred.token.refresh_token
    : typeof cred?.refresh_token === 'string'
      ? cred.refresh_token
      : '';
  return raw.trim();
}

function match(entries, token) {
  const sub = claims(token).sub;
  const rt = refreshTokenOf(token);
  const addr = email(token);
  return (sub && entries.find(e => claims(e.token).sub === sub)) ||
    (rt && entries.find(e => refreshTokenOf(e.token) === rt)) ||
    (addr && entries.find(e => email(e.token) === addr));
}

export function masked(address) {
  if (!address) return '';
  return address[0] + '***@' + address.split('@')[1];
}

export function summary(e) {
  return { slotId: e.slotId, label: e.label, email: email(e.token), autoCaptured: e.autoCaptured };
}

export function list(p) {
  return (json(p.index) || []).map(({ slotId, label, email, autoCaptured }) =>
    ({ slotId, label, email, autoCaptured }));
}

export function vault(p) {
  const entries = loadSecret(p, p.body, 'vault') ?? [];
  function persist() {
    saveSecret(p, p.body, 'vault', entries);
    writeJson(p.index, entries.map(summary));
  }
  function get(slotId) {
    const entry = entries.find(e => e.slotId === slotId);
    check(entry, 'SLOT_NOT_FOUND');
    return entry;
  }
  function capture(token, { label, variant, auto = false } = {}) {
    check(Boolean(refreshTokenOf(token)), 'INVALID_CREDENTIAL');
    const copy = { ...token };
    delete copy.writer_id;
    let entry = match(entries, copy);
    if (!entry) {
      entry = { slotId: randomUUID(), autoCaptured: auto };
      entries.push(entry);
    }
    // A size-limited Credential Manager copy must never erase the full ID token.
    if (p.platform === 'win32' && !copy.id_token && entry.token?.id_token) copy.id_token = entry.token.id_token;
    entry.token = copy;
    if (variant) entry.variant = variant;
    if (label !== undefined) entry.label = label;
    if (!auto) entry.autoCaptured = false;
    persist();
    return entry;
  }
  return {
    get, capture,
    remove(slotId) {
      entries.splice(entries.indexOf(get(slotId)), 1);
      persist();
    },
  };
}
