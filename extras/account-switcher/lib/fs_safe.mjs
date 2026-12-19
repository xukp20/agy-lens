import * as fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { hostname } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

export class SwitchError extends Error {
  constructor(code, processes = []) {
    super(code);
    this.processes = processes;
  }
}

export function check(condition, code) {
  if (!condition) throw new SwitchError(code);
}

export const errorCode = error => error instanceof SwitchError ? error.message : 'IO_ERROR';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const uuidRE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function inspect(path) {
  path = resolve(path);
  const parent = dirname(path);
  if (parent !== path) {
    const dir = inspect(parent);
    if (!dir) return;
    check(dir.isDirectory(), 'NOT_DIRECTORY');
  }
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  check(!stat?.isSymbolicLink(), 'UNSAFE_LINK');
  return stat;
}

function privateMode(stat) {
  if (process.platform !== 'win32') {
    check(stat.uid === process.getuid() && !(stat.mode & 0o077), 'UNSAFE_PERMISSIONS');
  }
}

export function ensureDir(dir, strict = true) {
  if (!inspect(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = inspect(dir);
  check(stat.isDirectory(), 'NOT_DIRECTORY');
  if (strict) privateMode(stat);
}

function regular(stat) {
  check(stat.isFile() && stat.nlink === 1, 'UNSAFE_FILE');
}

export function read(path, strict = true) {
  const existing = inspect(path);
  if (!existing) return null;
  regular(existing);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    // A concurrent rename or receipt claim may have unlinked this open inode.
    if (stat.nlink === 0) return null;
    regular(stat);
    if (strict) {
      privateMode(stat);
      privateMode(inspect(dirname(path)));
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function json(path) {
  const bytes = read(path);
  return bytes === null ? null : JSON.parse(bytes);
}

function syncDir(path) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dirname(path), 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function rename(from, to) {
  inspect(from);
  inspect(to);
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      break;
    } catch (e) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || i >= 5) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** i);
    }
  }
  syncDir(to);
}

export function remove(path) {
  const stat = inspect(path);
  if (!stat) return;
  regular(stat);
  fs.unlinkSync(path);
  syncDir(path);
}

function exclusive(path, bytes, mode = 0o600) {
  const fd = fs.openSync(path, 'wx', mode);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function atomic(path, bytes, { strict = true, mode } = {}) {
  ensureDir(dirname(path), strict);
  const previous = inspect(path);
  if (previous) {
    regular(previous);
    if (strict) privateMode(previous);
  }
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    exclusive(tmp, bytes, mode);
    rename(tmp, path);
  } finally {
    if (inspect(tmp)) remove(tmp);
  }
}

export const writeJson = (path, value) => atomic(path, JSON.stringify(value) + '\n');

function stale(owner) {
  if (owner?.hostname !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid < 1) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
}

export function lock(p, txId = randomUUID()) {
  ensureDir(p.root);
  const owner = { hostname: hostname(), pid: process.pid, startedAtMs: Date.now(), txId };
  const acquire = () => exclusive(p.lock, JSON.stringify(owner));
  try {
    acquire();
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // Serialize reapers so a second stale check cannot unlink a new owner.
    const guard = p.lock + '.reap';
    try {
      exclusive(guard, JSON.stringify(owner));
    } catch {
      throw new SwitchError('BUSY');
    }
    try {
      const old = json(p.lock);
      if (old) {
        check(stale(old), 'BUSY');
        remove(p.lock);
      }
      acquire();
    } catch {
      throw new SwitchError('BUSY');
    } finally {
      remove(guard);
    }
  }
  return () => {
    if (json(p.lock)?.txId === txId) remove(p.lock);
  };
}
