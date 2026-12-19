import { readdirSync, rmdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { external, source, within } from './paths.mjs';
import { atomic, check, ensureDir, inspect, json, read, remove, sha256, writeJson } from './fs_safe.mjs';
import { deleteMaster } from './vault.mjs';
import pkg from '../package.json' with { type: 'json' };

export const version = pkg.version;
const files = ['package.json', ...['bin', 'lib'].flatMap(dir =>
  readdirSync(join(source, dir)).filter(name => name.endsWith('.mjs')).map(name => dir + '/' + name))];

function targetPath(p, path) {
  const dest = resolve(path);
  if (dest !== source) external(p, dest);
  else check(inspect(join(dest, 'manifest.json')), 'UNSAFE_TARGET');
  check(!within(dest, p.root) && !within(p.vault, dest) && !within(p.receipts, dest) &&
    (dest === source || !within(dest, source)), 'UNSAFE_TARGET');
  return dest;
}

export function installation(p) {
  const state = json(p.state);
  const target = targetPath(p, state?.target || p.runtime);
  const manifest = json(join(target, 'manifest.json'));
  const installed = manifest?.name === pkg.name;
  return { installed, enabled: installed && state?.enabled === true, target };
}

export function install(p, target) {
  const current = installation(p);
  const dest = targetPath(p, target || current.target);
  check(!current.installed || dest === current.target, 'UNINSTALL_FIRST');
  check(dest !== source, 'SOURCE_IS_TARGET');
  ensureDir(dest);
  check(current.installed || !readdirSync(dest).length, 'TARGET_NOT_EMPTY');
  const manifest = { name: pkg.name, version, files: [] };
  for (const path of files) {
    const bytes = read(join(source, path), false);
    const output = join(dest, path);
    atomic(output, bytes, { mode: path.startsWith('bin/') ? 0o700 : 0o600 });
    const hash = sha256(bytes);
    check(sha256(read(output)) === hash, 'COPY_FAILED');
    manifest.files.push({ path, sha256: hash });
  }
  writeJson(join(dest, 'manifest.json'), manifest);
  writeJson(p.state, { enabled: true, target: dest });
  return { installed: true, enabled: true, version, target: dest };
}

export function uninstall(p) {
  const { target, installed } = installation(p);
  if (installed) {
    const manifest = join(target, 'manifest.json');
    const entries = json(manifest).files;
    for (const { path } of entries) {
      check(files.includes(path), 'INVALID_MANIFEST');
      inspect(join(target, path));
    }
    for (const { path } of entries) remove(join(target, path));
    remove(manifest);
    for (const dir of [join(target, 'bin'), join(target, 'lib'), target]) {
      if (inspect(dir) && !readdirSync(dir).length) rmdirSync(dir);
    }
  }
  writeJson(p.state, { enabled: false });
  return { installed: false, enabled: false };
}

export function purge(p) {
  if (inspect(p.vault)) {
    ensureDir(p.vault);
    const names = readdirSync(p.vault);
    for (const name of names) {
      check(/^(?:key|index|vault)\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(name), 'UNKNOWN_VAULT_FILE');
      check(inspect(join(p.vault, name)).isFile(), 'UNSAFE_FILE');
    }
    deleteMaster(p);
    for (const name of names) remove(join(p.vault, name));
    rmdirSync(p.vault);
  }
  return { purged: true };
}
