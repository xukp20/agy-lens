import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { statfsSync } from 'node:fs';
import { check, inspect } from './fs_safe.mjs';

export const source = dirname(import.meta.dirname);
const plugin = basename(dirname(source)) === 'extras' ? dirname(dirname(source)) : source;

export function within(dir, path) {
  const rel = relative(dir, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function external(p, path) {
  check(isAbsolute(path) && !p.excluded.some(dir => within(dir, path)) &&
    !p.dataDirs.some(dir => within(path, dir)), 'UNSAFE_LOCATION');
  for (let d = resolve(path); d !== dirname(d); d = dirname(d)) {
    check(!['.gemini', 'agy-lens'].includes(basename(d).toLowerCase()), 'UNSAFE_LOCATION');
  }
  inspect(path);
  return resolve(path);
}

export function paths({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  check(['linux', 'darwin', 'win32'].includes(platform), 'UNSUPPORTED_PLATFORM');
  const gemini = join(home, '.gemini');
  const support = join(home, 'Library', 'Application Support');
  const base = platform === 'darwin' ? support : platform === 'win32'
    ? env.LOCALAPPDATA || join(home, 'AppData', 'Local') : join(home, '.local', 'state');
  const dataDirs = [env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, env.AGY_LENS_DATA_DIR].filter(Boolean);
  const p = {
    platform, home, gemini, env, dataDirs, excluded: [gemini, plugin, ...dataDirs],
    scopeFile: join(platform === 'win32' ? env.APPDATA || join(home, 'AppData', 'Roaming') : support,
      'Antigravity', 'credential-user-scope'),
  };
  const root = external(p, env.AGY_SWITCHER_HOME || join(base, 'agy-account-switcher'));
  check(!within(root, home), 'UNSAFE_LOCATION');
  const vault = join(root, 'vault');
  return {
    ...p, root, vault, index: join(vault, 'index.json'), body: join(vault, 'vault.json'),
    key: join(vault, 'key.json'), lock: join(root, 'switch.lock'), journal: join(root, 'tx.journal'),
    receipts: join(root, 'receipts'), state: join(root, 'state.json'), runtime: join(root, 'runtime'),
  };
}

export function risks(p) {
  let dir = p.root;
  while (!inspect(dir)) dir = dirname(dir);
  let sharedFsWarning = /^\\\\/.test(dir);
  try {
    const type = statfsSync(dir).type >>> 0;
    sharedFsWarning ||= [0x6969, 0xc36400, 0xff534d42, 0xfe534d42].includes(type);
  } catch {
    sharedFsWarning = true;
  }
  let multiUserWarning = false;
  if (p.platform !== 'win32') {
    for (let d = dir; d !== dirname(d); d = dirname(d)) {
      const stat = inspect(d);
      multiUserWarning ||= !!((stat.mode & 0o022) && !(stat.mode & 0o1000)) ||
        ![0, process.getuid()].includes(stat.uid) || (d === p.root && !!(stat.mode & 0o077));
    }
  }
  return { sharedFsWarning, multiUserWarning };
}
