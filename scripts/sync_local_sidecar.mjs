#!/usr/bin/env node
/**
 * Local dev helper: sync the AGY Lens dev repo into the installed Antigravity
 * plugin directory, validate it, and cleanly restart the live `boot.mjs` sidecar.
 *
 * Usage:
 *   node scripts/sync_local_sidecar.mjs                 # ff-only git pull + validate + restart
 *   node scripts/sync_local_sidecar.mjs --working-tree  # also copy uncommitted sidecars/bin/manifest files
 *   node scripts/sync_local_sidecar.mjs --no-restart    # sync & validate only
 *   node scripts/sync_local_sidecar.mjs --status        # inspect installed commit, assetSig & live PID
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeWebAssetSignature, WEB_MODULE_FILES } from '../sidecars/lens_panel/lib/server_core.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE = resolve(__dirname, '..');
const DEFAULT_TARGET = join(homedir(), '.gemini', 'config', 'plugins', 'agy-lens');
const DEFAULT_LOG_FILE = join(
  homedir(),
  '.gemini',
  'antigravity',
  'sidecar_data',
  'agy-lens',
  'lens_panel',
  'logs',
  'sidecar.log'
);

function parseArgs(argv) {
  const opts = {
    source: DEFAULT_SOURCE,
    target: DEFAULT_TARGET,
    workingTree: false,
    restart: true,
    statusOnly: false,
    branch: 'main',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--working-tree') opts.workingTree = true;
    else if (a === '--no-restart') opts.restart = false;
    else if (a === '--status') opts.statusOnly = true;
    else if (a === '--source' || a === '--target' || a === '--branch') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error(`Missing value for ${a}`);
      if (a === '--source') opts.source = resolve(val);
      else if (a === '--target') opts.target = resolve(val);
      else opts.branch = val;
    } else if (a === '-h' || a === '--help') {
      console.log(
        [
          'Usage: node scripts/sync_local_sidecar.mjs [options]',
          '',
          'Options:',
          '  --working-tree   Overlay uncommitted sidecars/, bin/, plugin.json, package.json',
          '  --no-restart     Sync and validate without restarting boot.mjs',
          '  --status         Show installed commit, assetSig, and running sidecar PID',
          '  --source <dir>   Source dev repo (default: current repo root)',
          '  --target <dir>   Installed plugin dir (default: ~/.gemini/config/plugins/agy-lens)',
          '  --branch <name>  Git branch to ff-only pull (default: main)',
        ].join('\n')
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

function runCmd(cmd, args, { cwd, allowFail = false } = {}) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    const stderr = (err.stderr || '').toString().trim();
    const stdout = (err.stdout || '').toString().trim();
    throw new Error(`${cmd} ${args.join(' ')} failed:\n${stderr || stdout || err.message}`);
  }
}

function findSidecarBootPids(sidecarDir, logPath = DEFAULT_LOG_FILE) {
  const expectedCwd = resolve(sidecarDir);
  const pids = new Set();

  if (process.platform === 'win32') {
    const logInfo = readLatestSidecarLogEntry(logPath);
    const portMatch = String(logInfo?.listenAddr || '').match(/:(\d+)$/);
    const portNum = portMatch ? Number(portMatch[1]) : 0;
    const psScript = [
      '$out = New-Object System.Collections.Generic.HashSet[int]',
      portNum > 0
        ? `Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort ${portNum} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" -ErrorAction SilentlyContinue; if ($p -and $p.CommandLine -match 'boot\\.mjs') { [void]$out.Add([int]$p.ProcessId) } }`
        : '',
      `Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'cmd.exe' -and $_.CommandLine -match 'sidecar_sdk[/\\\\]register_loader\\.js' -and $_.CommandLine -match 'boot\\.mjs' } | ForEach-Object { [void]$out.Add([int]$_.ProcessId) }`,
      '$out | Sort-Object | ForEach-Object { Write-Output $_ }',
    ]
      .filter(Boolean)
      .join('; ');
    const out = runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { allowFail: true });
    if (out) {
      for (const line of out.split(/\r?\n/)) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
      }
    }
    return [...pids].sort((a, b) => a - b);
  }

  if (existsSync('/proc')) {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === process.pid) continue;
      try {
        const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
        if (!cmdline.includes('boot.mjs')) continue;
        const cwd = readlinkSync(`/proc/${pid}/cwd`);
        if (resolve(cwd) === expectedCwd) {
          pids.add(pid);
        }
      } catch {
        // process exited or inaccessible
      }
    }
    return [...pids].sort((a, b) => a - b);
  }

  // macOS / BSD fallback: pgrep + lsof cwd verification
  const pgrepOut = runCmd('pgrep', ['-f', 'boot\\.mjs'], { allowFail: true });
  if (pgrepOut) {
    for (const line of pgrepOut.split(/\r?\n/)) {
      const pid = Number(line.trim());
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      const lsofOut = runCmd('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { allowFail: true });
      const cwdLine = (lsofOut || '').split(/\r?\n/).find((l) => l.startsWith('n'));
      if (cwdLine && resolve(cwdLine.slice(1)) === expectedCwd) {
        pids.add(pid);
      }
    }
  }
  return [...pids].sort((a, b) => a - b);
}

function readLatestSidecarLogEntry(logPath) {
  try {
    if (!existsSync(logPath)) return null;
    const lines = readFileSync(logPath, 'utf-8').trim().split('\n');
    let startedAt = '';
    let listenAddr = '';
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
      const line = lines[i];
      if (!listenAddr) {
        const m = line.match(/listening on (127\.0\.0\.1:\d+)/);
        if (m) listenAddr = m[1];
      }
      if (!startedAt) {
        const m = line.match(/started at ([^\s=]+)/);
        if (m) startedAt = m[1];
      }
      if (startedAt && listenAddr) break;
    }
    return { startedAt, listenAddr };
  } catch {
    return null;
  }
}

function syntaxCheckRepo(repoDir) {
  const files = [
    'bin/agy-lens.mjs',
    'sidecars/lens_panel/boot.mjs',
    'sidecars/lens_panel/main.mjs',
    'sidecars/lens_panel/standalone.mjs',
    'sidecars/lens_panel/web/app.js',
    ...WEB_MODULE_FILES.map((f) => `sidecars/lens_panel/web/modules/${f}`),
  ];
  const libDir = join(repoDir, 'sidecars/lens_panel/lib');
  if (existsSync(libDir)) {
    for (const f of readdirSync(libDir)) {
      if (f.endsWith('.mjs')) files.push(`sidecars/lens_panel/lib/${f}`);
    }
  }
  for (const rel of files) {
    const full = join(repoDir, rel);
    if (existsSync(full)) {
      runCmd(process.execPath, ['--check', full]);
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targetSidecarDir = join(opts.target, 'sidecars', 'lens_panel');
  const targetWebDir = join(targetSidecarDir, 'web');

  if (!existsSync(opts.target)) {
    throw new Error(`Installed plugin directory not found: ${opts.target}`);
  }

  const srcHead = runCmd('git', ['-C', opts.source, 'rev-parse', '--short', 'HEAD'], { allowFail: true }) || '?';
  const srcDirty = runCmd('git', ['-C', opts.source, 'status', '--porcelain'], { allowFail: true }) || '';

  if (opts.statusOnly) {
    const dstHead = runCmd('git', ['-C', opts.target, 'rev-parse', '--short', 'HEAD'], { allowFail: true }) || '?';
    const pids = findSidecarBootPids(targetSidecarDir);
    const sig = computeWebAssetSignature(targetWebDir);
    const logInfo = readLatestSidecarLogEntry(DEFAULT_LOG_FILE);
    console.log(`Source repo : ${opts.source} (${srcHead}${srcDirty ? ', dirty' : ''})`);
    console.log(`Installed   : ${opts.target} (${dstHead})`);
    console.log(`Web assetSig: ${sig}`);
    console.log(`Live PID(s) : ${pids.length ? pids.join(', ') : '(not running)'}`);
    if (logInfo?.listenAddr) {
      console.log(`Last listen : ${logInfo.listenAddr} (started ${logInfo.startedAt || '?'})`);
    }
    return;
  }

  // 1. Fast syntax verification on source repo
  syntaxCheckRepo(opts.source);

  // 2. Sync into installed plugin directory (skip copy/pull when editing directly in target dir)
  const prevSig = computeWebAssetSignature(targetWebDir);
  const sameDir = resolve(opts.source).toLowerCase() === resolve(opts.target).toLowerCase();
  if (sameDir) {
    console.log(`[sync] Source and installed target are the same directory (${opts.target}); skipping copy/pull.`);
  } else if (opts.workingTree) {
    for (const rel of ['sidecars', 'bin', 'assets/logo.svg', 'plugin.json', 'package.json']) {
      const from = join(opts.source, rel);
      const to = join(opts.target, rel);
      if (existsSync(from)) {
        cpSync(from, to, { recursive: true, force: true });
      }
    }
    console.log(`[sync] Overlaid working-tree files from ${opts.source} -> ${opts.target}`);
  } else {
    if (srcDirty) {
      console.warn('[sync] Warning: source repo has uncommitted changes (pass --working-tree to overlay them).');
    }
    runCmd('git', ['-C', opts.target, 'pull', '--ff-only', opts.source, opts.branch]);
    console.log(`[sync] Fast-forwarded ${opts.target} to ${opts.source} (${srcHead})`);
  }

  const dstHead = runCmd('git', ['-C', opts.target, 'rev-parse', '--short', 'HEAD'], { allowFail: true }) || '?';
  const nextSig = computeWebAssetSignature(targetWebDir, { bypassCache: true });

  // 3. Validate installed plugin manifest & layout
  try {
    execFileSync('agy', ['plugin', 'validate', '--strict', opts.target], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    console.log('[validate] agy plugin validate --strict passed');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      console.warn('[validate] Skipped (`agy` CLI not found in PATH)');
    } else {
      const msg = (err.stderr || err.stdout || err.message || '').toString().trim();
      throw new Error(`agy plugin validate --strict failed:\n${msg}`);
    }
  }

  // 4. Restart live boot.mjs sidecar and wait for respawn
  const oldPids = findSidecarBootPids(targetSidecarDir);
  let newPids = oldPids;
  if (opts.restart && oldPids.length > 0) {
    for (const pid of oldPids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already exited
      }
    }
    const oldSet = new Set(oldPids);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(250);
      const cur = findSidecarBootPids(targetSidecarDir);
      const respawned = cur.filter((p) => !oldSet.has(p));
      if (respawned.length > 0) {
        newPids = cur;
        break;
      }
      newPids = cur;
    }
    // Brief settle for sidecar.log listen line
    await sleep(350);
  }

  const logInfo = readLatestSidecarLogEntry(DEFAULT_LOG_FILE);
  console.log('');
  console.log(`Installed HEAD : ${dstHead}${opts.workingTree ? ' (+working-tree)' : ''}`);
  console.log(`Web assetSig   : ${prevSig} -> ${nextSig}`);
  if (!opts.restart) {
    console.log(`Sidecar PID    : ${oldPids.join(', ') || '(not running)'} (restart skipped)`);
  } else if (oldPids.length === 0) {
    console.log('Sidecar PID    : (not running; will start on next panel open)');
  } else {
    console.log(`Sidecar PID    : ${oldPids.join(', ')} -> ${newPids.join(', ') || '(waiting to start)'}`);
  }
  if (logInfo?.listenAddr) {
    console.log(`Listening      : ${logInfo.listenAddr} (started ${logInfo.startedAt || '?'})`);
  }
  console.log(
    'Tip: Click Refresh (auto-reloads on assetSig change) or Shift+Click Refresh / Ctrl+R once inside the panel.'
  );
}

main().catch((err) => {
  console.error(`[sync_local_sidecar] ${err.message}`);
  process.exit(1);
});
