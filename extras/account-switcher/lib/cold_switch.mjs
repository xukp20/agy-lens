import { fork, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { check, errorCode, inspect, lock, SwitchError, uuidRE } from './fs_safe.mjs';
import { email, refreshTokenOf, vault } from './vault.mjs';
import { powershell } from './native.mjs';
import { receipt, transact } from './transaction.mjs';

function linuxProcesses() {
  const list = [];
  const boot = Date.now() - parseFloat(readFileSync('/proc/uptime', 'utf8')) * 1000;
  for (const dir of readdirSync('/proc')) {
    if (!/^\d+$/.test(dir)) continue;
    const path = '/proc/' + dir;
    try {
      if (statSync(path).uid !== process.getuid()) continue;
      const comm = readFileSync(path + '/comm', 'utf8').trim();
      if (comm !== 'agy' && !comm.startsWith('language_server')) continue;
      const exe = readlinkSync(path + '/exe').replace(/ \(deleted\)$/, '');
      const args = readFileSync(path + '/cmdline', 'utf8').split('\0');
      let name;
      if (basename(exe) === 'agy') {
        name = args[1] === 'server' ? 'server' : 'agy';
      } else if (/^language_server(?:_linux[\w-]*)?$/.test(basename(exe)) &&
        (/antigravity|jetski/i.test(exe) || args.some(arg => /^--(?:app|ide)_name=(?:antigravity|jetski)$/i.test(arg)))) {
        name = 'language_server';
      } else continue;
      const stat = readFileSync(path + '/stat', 'utf8');
      // Linux /proc stat field 22 is expressed in USER_HZ (100 on x86_64 and arm64).
      const startedAtMs = boot + Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) * 10;
      list.push({ name, pid: Number(dir), startedAtMs: Math.round(startedAtMs) });
    } catch (e) {
      if (!['ENOENT', 'ESRCH'].includes(e.code)) throw e;
    }
  }
  return list;
}

function desktopProcesses(p) {
  const mac = p.platform === 'darwin';
  const result = mac
    ? spawnSync('/bin/ps', ['-U', String(process.getuid()), '-o', 'pid=,comm='], { encoding: 'utf8' })
    : spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      'Get-Process | ForEach-Object { "$($_.Id) $($_.ProcessName)" }'], { encoding: 'utf8', windowsHide: true });
  check(result.status === 0, 'SCAN_FAILED');
  const list = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+) (.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    const cmd = basename(m[2].trim());
    const name = /^Antigravity(?: Helper.*)?$/i.test(cmd) || /Antigravity\.app\//.test(m[2])
      ? 'Antigravity' : /^language_server/i.test(cmd) ? 'language_server' : /^agy$/i.test(cmd) ? 'agy' : null;
    if (name) list.push({ pid, name });
  }
  return list;
}

export async function waitGone(scan, { timeout = 15000, now = Date.now, sleep = delay } = {}) {
  const end = now() + timeout;
  for (;;) {
    const live = scan();
    if (!live.length) return;
    if (now() >= end) throw new SwitchError('EXIT_TIMEOUT', live);
    await sleep(Math.min(200, end - now()));
  }
}

function refuse(live) {
  if (live.length) throw new SwitchError('ACTIVE_PROCESSES', live);
}

function resolveAgyBin(p) {
  const exe = p.platform === 'win32' ? 'agy.exe' : 'agy';
  const dirs = [
    ...String(p.env?.PATH || '').split(delimiter).filter(Boolean),
    join(p.home, '.local', 'bin'),
    join(p.home, '.gemini', 'antigravity', 'bin'),
    join(p.home, '.antigravity', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ];
  for (const dir of dirs) {
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return exe;
}

async function prepareLinux(p, request, scan, run, signal, timing) {
  const agyBin = resolveAgyBin(p);
  const cliEnv = { ...p.env, HOME: p.home, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  const r = run(agyBin, ['server', 'status'], { encoding: 'utf8', timeout: 5000, env: cliEnv });
  const status = [r.stdout, r.stderr].join(' ');
  const stopped = /not running|no (?:shared )?server|stopped|inactive/i.test(status);
  check(!r.error && (r.status === 0 || stopped), 'SERVER_STATUS_FAILED');
  const live = scan();
  refuse(live.filter(proc => proc.name === 'agy'));
  const zero = /active[_ ]?turns?["' :=]+(?:false|0\b)|\b0 active turns?\b|no active turns?/i.test(status);
  const busy = /\bbusy\b(?!["' :=]+(?:false|0\b))|turn in progress|[1-9]\d* active turns?/i.test(status);
  if (busy || (!zero && /active[_ ]?turn/i.test(status))) {
    throw new SwitchError('ACTIVE_TURN', live.filter(proc => proc.name === 'server'));
  }
  if (live.some(proc => proc.name === 'server') || !stopped) {
    check(zero || /\bidle\b|["']busy["']\s*:\s*false/i.test(status), 'SERVER_STATE_UNKNOWN');
    const stop = run(agyBin, ['server', 'stop'], { encoding: 'utf8', timeout: 15000, env: cliEnv });
    check(stop.status === 0, 'SERVER_STOP_FAILED');
    await waitGone(() => scan().filter(proc => proc.name === 'server'), timing);
  }
  if (request.scope === 'cli+hub' && !request.hot) {
    const hubs = () => scan().filter(proc => proc.name === 'language_server');
    for (const proc of hubs()) {
      if (!hubs().some(other => other.pid === proc.pid && Math.abs(other.startedAtMs - proc.startedAtMs) < 20)) continue;
      try {
        signal(proc.pid, 'SIGTERM');
      } catch (e) {
        if (e.code !== 'ESRCH') throw e;
      }
    }
    await waitGone(hubs, timing);
  }
  refuse(scan().filter(proc => proc.name !== 'language_server' || (request.scope === 'cli+hub' && !request.hot)));
}

export function validateRequest(p, request) {
  check(uuidRE.test(request.slotId) && uuidRE.test(request.txId), 'INVALID_ID');
  check(!(request.hot && request.noRestart), 'INVALID_SCOPE');
  check(p.platform === 'linux'
    ? ['cli', 'cli+hub'].includes(request.scope) && !request.noRestart && (!request.hot || request.scope === 'cli+hub')
    : request.scope === 'desktop', 'INVALID_SCOPE');
}

export async function coldSwitch(p, request, deps = {}) {
  validateRequest(p, request);
  const release = lock(p, request.txId);
  const scan = deps.scan || (() => p.platform === 'linux' ? linuxProcesses() : desktopProcesses(p));
  const run = deps.run || spawnSync;
  const restart = p.platform === 'darwin' && !request.noRestart && !request.hot;
  try {
    check(!inspect(p.journal), 'RECOVERY_REQUIRED');
    const entry = vault(p).get(request.slotId);
    check(Boolean(refreshTokenOf(entry.token)), 'INVALID_CREDENTIAL');
    request.email = email(entry.token);
    if (deps.ready) await deps.ready();
    if (p.platform === 'linux') {
      await prepareLinux(p, request, scan, run, deps.signal || process.kill, deps.timing);
    } else if (request.hot) {
      refuse(scan().filter(proc => proc.name === 'agy'));
    } else if (restart) {
      refuse(scan().filter(proc => proc.name === 'agy'));
      const end = Date.now() + 15000;
      const quit = run('/usr/bin/osascript', ['-e', 'tell application "Antigravity" to quit'], { timeout: 15000 });
      check(quit.status === 0, 'QUIT_FAILED');
      await waitGone(scan, { timeout: Math.max(0, end - Date.now()), ...deps.timing });
    } else {
      refuse(scan());
    }
    const r = transact(p, request);
    if (r.status !== 'committed') return r;
    const finished = Date.now();
    let stale = [];
    let warning = null;
    try {
      if (request.scope === 'cli+hub' && !request.hot) {
        stale = scan().filter(proc => proc.name === 'language_server' && proc.startedAtMs <= finished);
        if (stale.length) warning = 'REPEAT_COLD_SWITCH';
      }
      if (restart && run('/usr/bin/open', ['-a', 'Antigravity'], { timeout: 15000 }).status !== 0) {
        warning = 'RESTART_FAILED';
      }
    } catch {
      warning = restart ? 'RESTART_FAILED' : 'SCAN_FAILED';
    }
    if (warning) return receipt(p, request, stale.length ? 'stale_ls' : 'committed', warning, stale);
    return r;
  } catch (e) {
    if (inspect(p.journal) || inspect(join(p.receipts, request.txId + '.json'))) throw e;
    return receipt(p, request, 'failed', errorCode(e), e instanceof SwitchError ? e.processes : []);
  } finally {
    release();
  }
}

export function launch(request) {
  return new Promise((resolve, reject) => {
    const worker = new URL('../bin/detached-worker.mjs', import.meta.url);
    const child = fork(worker, [request.txId, request.slotId, request.scope], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
    });
    const timer = setTimeout(() => fail('WORKER_TIMEOUT'), 30000);
    function finish() {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
    }
    function fail(code) {
      finish();
      reject(new SwitchError(code));
    }
    child.once('error', () => fail('WORKER_FAILED'));
    child.once('exit', () => fail('WORKER_EXIT'));
    child.once('message', msg => {
      if (!msg.ready) return fail(msg.errorCode || 'WORKER_FAILED');
      child.send('start', err => {
        if (err) return fail('WORKER_FAILED');
        finish();
        resolve({ ok: true, mode: 'detached', accepted: true, txId: request.txId });
      });
    });
  });
}
