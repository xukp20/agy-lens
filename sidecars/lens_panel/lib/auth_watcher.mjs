/**
 * Metadata-only cross-OS login / account-switch event watcher & external snapshot monitor.
 *
 * Hard privacy invariants:
 * - NEVER opens, reads, hashes, or logs host credential, OAuth token, daemon JSON, or pbtxt contents.
 * - ONLY calls `lstatSync` (existence, mtimeMs, size) and `readdirSync` (filenames).
 * - The ONLY JSON payloads read are AGY Lens's own user-configured bridge/snapshot files
 *   inside `dataDir` (`cli_identity.json`, `external_quota.json`).
 *
 * Anti-noise & stability invariants:
 * - `5s` lightweight stat poll + `6s` debounce (> poll interval so adjacent ticks coalesce).
 * - `30s` minimum trigger spacing; retains pending change during cooldown.
 * - Self-trigger suppression (`suppressFor(4s)`) around AGY Lens's own CLI sync/probe/wizard runs,
 *   automatically re-baselining watched metadata when suppression clears.
 * - Per-source circuit breaker: >= 6 no-change triggers in 1h auto-mutes that source for 6h.
 */
import { lstatSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EXTERNAL_SNAPSHOT_FILENAME,
  readExternalQuotaSnapshot,
  readStatuslineBridgeSnapshot,
} from './auto_quota.mjs';

const DAEMON_FILE_RE = /^(?:hub|ls)_[A-Za-z0-9_-]+\.json$/;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_DEBOUNCE_MS = 6_000;
const DEFAULT_EVENT_COOLDOWN_MS = 30_000;
const DEFAULT_SELF_SUPPRESS_MS = 4_000;
const CIRCUIT_BREAKER_WINDOW_MS = 60 * 60_000;
const CIRCUIT_BREAKER_MAX_NO_CHANGE = 6;
const CIRCUIT_BREAKER_MUTE_MS = 6 * 60 * 60_000;

/**
 * Build the list of platform-appropriate metadata targets (strictly zero credential content reads).
 */
export function buildWatchedTargets({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  dataDir = '',
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const geminiDir = pathMod.join(homeDir, '.gemini');
  const agyDir = pathMod.join(geminiDir, 'antigravity');
  const cliDir = pathMod.join(geminiDir, 'antigravity-cli');
  const daemonDir = pathMod.join(agyDir, 'daemon');
  const targets = [];

  // Antigravity Desktop App 2.0 user-scope marker (strictly statSync mtime+size only; NEVER read).
  // App 2.0 keeps its Hub process running across sign-out/sign-in, so this file is the primary
  // zero-noise login/account-switch signal on macOS/Windows (and Linux Desktop GUI when present).
  let appCredentialScopePath = '';
  if (platform === 'darwin') {
    appCredentialScopePath = pathMod.join(
      homeDir,
      'Library',
      'Application Support',
      'Antigravity',
      'credential-user-scope'
    );
  } else if (platform === 'win32') {
    const appDataDir =
      (env && typeof env.APPDATA === 'string' && env.APPDATA.trim()) ||
      pathMod.join(homeDir, 'AppData', 'Roaming');
    appCredentialScopePath = pathMod.join(appDataDir, 'Antigravity', 'credential-user-scope');
  } else {
    const xdgConfigDir =
      (env && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) ||
      pathMod.join(homeDir, '.config');
    appCredentialScopePath = pathMod.join(xdgConfigDir, 'Antigravity', 'credential-user-scope');
  }
  targets.push({
    id: 'app_credential_scope_meta',
    kind: 'file_stat',
    strength: 'strong',
    path: appCredentialScopePath,
  });

  if (platform !== 'win32' && platform !== 'darwin') {
    // Linux / headless POSIX: CLI stores OAuth state in file-backed path when keyring is absent
    for (const [id, dir, name] of [
      ['cli', cliDir, 'antigravity-oauth-token'],
      ['standalone', geminiDir, 'jetski-standalone-oauth-token'],
    ]) {
      const token = pathMod.join(dir, name);
      targets.push(
        { id: `${id}_oauth_meta`, kind: 'file_stat', strength: 'strong', path: token },
        { id: `${id}_oauth_unified_meta`, kind: 'file_stat', strength: 'strong', path: `${token}-unified` },
        { id: `${id}_unified_session`, kind: 'file_stat', mode: 'file_exists', strength: 'strong', path: `${token}-unified-session` }
      );
    }
    targets.push({
      id: 'antigravity_unified_session',
      kind: 'file_stat',
      mode: 'file_exists',
      strength: 'strong',
      path: pathMod.join(geminiDir, 'antigravity-unified-session'),
    });
  }

  // Cross-OS App 2.0 Hub / headless LS descriptor filename set (ignores .lease/.keeper/.host/.lock)
  targets.push({
    id: 'daemon_descriptors',
    kind: 'dir_names',
    strength: 'strong',
    path: daemonDir,
    pattern: DAEMON_FILE_RE,
  });

  if (platform === 'darwin' || platform === 'win32') {
    // Desktop state pbtxt (weak metadata hint; protected by circuit breaker)
    targets.push({
      id: 'app_state_pbtxt',
      kind: 'file_stat',
      strength: 'weak',
      path: pathMod.join(agyDir, 'antigravity_state.pbtxt'),
    });
    targets.push({
      id: 'cli_state_pbtxt',
      kind: 'file_stat',
      strength: 'weak',
      path: pathMod.join(cliDir, 'jetski_state.pbtxt'),
    });
  }

  if (dataDir) {
    // AGY Lens's own passive statusLine bridge file: compare normalized email+tier (not capturedAt mtime)
    targets.push({
      id: 'cli_identity_bridge',
      kind: 'identity_bridge',
      strength: 'strong',
      path: pathMod.join(dataDir, 'cli_identity.json'),
    });
  }

  return targets;
}

function sampleTargetSignature(target, { dataDir = '', nowMs = Date.now() } = {}) {
  try {
    if (target.mode === 'file_exists' || target.kind === 'file_exists') {
      const present = lstatSync(target.path).isFile();
      return { ok: true, sig: present ? 'present' : 'absent', present };
    }
    if (target.kind === 'file_stat') {
      const st = lstatSync(target.path);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
        return { ok: true, sig: 'absent' };
      }
      return { ok: true, sig: `f:${Math.round(st.mtimeMs)}:${st.size}` };
    }
    if (target.kind === 'dir_names') {
      const names = readdirSync(target.path)
        .filter((n) => (target.pattern ? target.pattern.test(n) : true))
        .sort();
      return { ok: true, sig: `d:${names.join(',')}` };
    }
    if (target.kind === 'identity_bridge') {
      const res = readStatuslineBridgeSnapshot(dataDir, { maxAgeMs: 24 * 3600_000, nowMs });
      if (!res.ok || !res.snapshot) {
        return { ok: true, sig: 'id:none' };
      }
      const em = String(res.snapshot.email || '').trim().toLowerCase();
      const pt = String(res.snapshot.plan_tier || '').trim().toLowerCase();
      return { ok: true, sig: `id:${em}|${pt}` };
    }
    return { ok: true, sig: 'unknown' };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: true, sig: 'absent' };
    }
    // Transient stat/read error: preserve prior baseline rather than emitting false delta
    return { ok: false, sig: null };
  }
}

function sampleExternalSnapshotSig(dataDir, nowMs) {
  if (!dataDir) return { ok: true, sig: 'absent' };
  const filePath = path.join(dataDir, EXTERNAL_SNAPSHOT_FILENAME);
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: true, sig: `ext_invalid:non_regular` };
    }
    const meta = `${Math.round(lst.mtimeMs)}:${lst.size}`;
    const res = readExternalQuotaSnapshot(dataDir, { nowMs });
    if (!res.ok || !res.snapshot) {
      return { ok: true, sig: `ext_invalid:${meta}` };
    }
    return {
      ok: true,
      sig: `ext:${res.snapshot.source}|${res.snapshot.instanceId}|${res.snapshot.observedAtMs}`,
      valid: true,
    };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, sig: 'absent' };
    return { ok: false, sig: null };
  }
}

export function createAuthWatcher({
  dataDir = '',
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  eventCooldownMs = DEFAULT_EVENT_COOLDOWN_MS,
  selfSuppressMs = DEFAULT_SELF_SUPPRESS_MS,
  nowFn = () => Date.now(),
  onAuthEvent = null,
  onExternalSnapshot = null,
  customTargets = null,
  shouldSuppressExternal = null,
} = {}) {
  const targets = Array.isArray(customTargets)
    ? customTargets
    : buildWatchedTargets({ platform, homeDir, env, dataDir });

  let loginWatcherEnabled = false;
  let externalSnapshotEnabled = false;
  let timer = null;
  let debounceTimer = null;
  let cooldownRetryTimer = null;
  let suppressUntilMs = 0;
  let suppressDepth = 0;
  let baselineMap = new Map();
  let extSigBaseline = null;
  let initializedLoginBaseline = false;
  let pendingSources = new Set();
  let lastEventAt = 0;
  let lastEventKind = '';
  let lastTriggerAt = 0;
  let lastExternalAt = 0;
  let triggerInFlight = false;
  let pendingWhileInFlight = false;

  // Per-source circuit breaker state: id -> { noChangeTimestamps: number[], mutedUntil: number }
  const sourceStats = new Map();

  function getSourceStat(id) {
    let s = sourceStats.get(id);
    if (!s) {
      s = { noChangeTimestamps: [], mutedUntil: 0 };
      sourceStats.set(id, s);
    }
    return s;
  }

  function isSourceMuted(id, nowMs) {
    const s = sourceStats.get(id);
    if (!s) return false;
    if (s.mutedUntil > nowMs) return true;
    if (s.mutedUntil > 0 && s.mutedUntil <= nowMs) {
      s.mutedUntil = 0;
      s.noChangeTimestamps = [];
    }
    return false;
  }

  function recordTriggerOutcome(sourcesList, { changed = false } = {}) {
    const nowMs = nowFn();
    for (const id of sourcesList || []) {
      const s = getSourceStat(id);
      if (changed) {
        s.noChangeTimestamps = [];
        s.mutedUntil = 0;
      } else {
        s.noChangeTimestamps = s.noChangeTimestamps.filter((ts) => nowMs - ts <= CIRCUIT_BREAKER_WINDOW_MS);
        s.noChangeTimestamps.push(nowMs);
        if (s.noChangeTimestamps.length >= CIRCUIT_BREAKER_MAX_NO_CHANGE) {
          s.mutedUntil = nowMs + CIRCUIT_BREAKER_MUTE_MS;
        }
      }
    }
  }

  function discardPendingEvents() {
    clearDebounceTimers();
    pendingSources.clear();
    pendingWhileInFlight = false;
  }

  // Check again at dispatch: a disk lock may have appeared during debounce or cooldown.
  function externalGateClosed() {
    if (!shouldSuppressExternal?.()) return false;
    discardPendingEvents();
    initializedLoginBaseline = false;
    return true;
  }

  function refreshBaseline(nowMs = nowFn()) {
    if (externalGateClosed()) return;
    for (const t of targets) {
      const sample = sampleTargetSignature(t, { dataDir, nowMs });
      if (sample.ok) {
        baselineMap.set(t.id, sample.sig);
      }
    }
    initializedLoginBaseline = true;
  }

  function clearDebounceTimers() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (cooldownRetryTimer) {
      clearTimeout(cooldownRetryTimer);
      cooldownRetryTimer = null;
    }
  }

  function beginSuppression() {
    suppressDepth += 1;
    // Pause pending debounce timers while internal auth/sync work is in flight,
    // but preserve any already-observed external pendingSources so real switches aren't lost.
    clearDebounceTimers();
  }

  function endSuppression(opts = {}) {
    // Preserve numeric grace periods for existing callers.
    const { discardPending = false, graceMs = selfSuppressMs } = typeof opts === 'number' ? { graceMs: opts } : opts;
    if (discardPending) discardPendingEvents();
    suppressDepth = Math.max(0, suppressDepth - 1);
    const nowMs = nowFn();
    suppressUntilMs = Math.max(suppressUntilMs, nowMs + Math.max(0, Number(graceMs) || 0));
    refreshBaseline(nowMs);
    if (suppressDepth === 0 && pendingSources.size > 0) {
      const waitMs = Math.max(50, suppressUntilMs - nowMs + 50);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        flushAuthEvent().catch(() => {});
      }, waitMs);
      debounceTimer.unref?.();
    }
  }

  function suppressFor(ms = selfSuppressMs) {
    const nowMs = nowFn();
    suppressUntilMs = Math.max(suppressUntilMs, nowMs + Math.max(0, Number(ms) || 0));
    refreshBaseline(nowMs);
  }

  function isSuppressed(nowMs) {
    return suppressDepth > 0 || nowMs < suppressUntilMs;
  }

  async function flushAuthEvent() {
    debounceTimer = null;
    if (externalGateClosed()) return;
    const nowMs = nowFn();
    if (!loginWatcherEnabled || pendingSources.size === 0) {
      pendingSources.clear();
      return;
    }
    if (isSuppressed(nowMs)) {
      if (pendingSources.size > 0 && suppressDepth === 0) {
        const waitMs = Math.max(50, suppressUntilMs - nowMs + 50);
        if (!cooldownRetryTimer) {
          cooldownRetryTimer = setTimeout(() => {
            cooldownRetryTimer = null;
            flushAuthEvent().catch(() => {});
          }, waitMs);
          cooldownRetryTimer.unref?.();
        }
      }
      refreshBaseline(nowMs);
      return;
    }
    const sinceLastTrigger = nowMs - lastTriggerAt;
    if (lastTriggerAt > 0 && sinceLastTrigger < eventCooldownMs) {
      const waitMs = Math.max(200, eventCooldownMs - sinceLastTrigger);
      if (!cooldownRetryTimer) {
        cooldownRetryTimer = setTimeout(() => {
          cooldownRetryTimer = null;
          flushAuthEvent().catch(() => {});
        }, waitMs);
        cooldownRetryTimer.unref?.();
      }
      return;
    }
    if (triggerInFlight) {
      pendingWhileInFlight = true;
      return;
    }

    const firedSources = [...pendingSources];
    pendingSources.clear();
    lastTriggerAt = nowMs;
    lastEventKind = firedSources.join(',');
    triggerInFlight = true;
    try {
      let changed = false;
      let recordCircuit = true;
      if (typeof onAuthEvent === 'function') {
        const res = await onAuthEvent({ sources: firedSources, observedAtMs: lastEventAt || nowMs });
        if (res && typeof res === 'object') {
          if (res.ok === false) {
            recordCircuit = false;
            // Transient error (e.g. user signed out mid-switch): shorten cooldown so the upcoming sign-in fires promptly
            lastTriggerAt = Math.max(0, nowMs - Math.max(0, eventCooldownMs - 5_000));
          } else {
            changed = Boolean(
              res.changed ||
                res.detection?.level === 'A' ||
                res.detection?.proposal ||
                res.autoBoundIdentity ||
                (Array.isArray(res.inserted) && res.inserted.length > 0)
            );
          }
        }
      }
      if (recordCircuit) {
        recordTriggerOutcome(firedSources, { changed });
      }
    } catch {
      // Do not penalize circuit breaker on transient CLI/network errors
    } finally {
      triggerInFlight = false;
      // Re-baseline after handler completes so any files touched by CLI sync don't self-trigger
      suppressFor(selfSuppressMs);
      if (pendingWhileInFlight && pendingSources.size > 0) {
        pendingWhileInFlight = false;
        scheduleDebounce();
      }
    }
  }

  function scheduleDebounce() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      flushAuthEvent().catch(() => {});
    }, Math.max(50, debounceMs));
    debounceTimer.unref?.();
  }

  function pollOnce() {
    if (externalGateClosed()) return;
    const nowMs = nowFn();

    // 1. External snapshot monitoring (independent of loginWatcherEnabled)
    if (externalSnapshotEnabled && dataDir) {
      const extSample = sampleExternalSnapshotSig(dataDir, nowMs);
      if (extSample.ok) {
        const changed = extSigBaseline === null ? Boolean(extSample.valid) : extSample.sig !== extSigBaseline;
        extSigBaseline = extSample.sig;
        if (changed && extSample.valid && typeof onExternalSnapshot === 'function') {
          lastExternalAt = nowMs;
          Promise.resolve(onExternalSnapshot({ observedAtMs: nowMs })).catch(() => {});
        }
      }
    }

    // 2. Metadata-only login / switch watcher
    if (!loginWatcherEnabled) return;

    if (!initializedLoginBaseline) {
      refreshBaseline(nowMs);
      return;
    }

    if (isSuppressed(nowMs)) {
      refreshBaseline(nowMs);
      return;
    }

    let anyDelta = false;
    for (const t of targets) {
      const sample = sampleTargetSignature(t, { dataDir, nowMs });
      if (!sample.ok) continue; // preserve old baseline on transient error
      const prev = baselineMap.get(t.id);
      if (prev === undefined) {
        baselineMap.set(t.id, sample.sig);
        continue;
      }
      if (sample.sig !== prev) {
        baselineMap.set(t.id, sample.sig);
        const isRemovalOrLogout =
          (sample.sig === 'absent' && prev !== 'present') ||
          (t.kind === 'dir_names' && sample.sig === 'd:') ||
          (t.kind === 'identity_bridge' && sample.sig === 'id:none');
        if (!isRemovalOrLogout && !isSourceMuted(t.id, nowMs)) {
          pendingSources.add(t.id);
          anyDelta = true;
        }
      }
    }

    if (anyDelta) {
      lastEventAt = nowMs;
      scheduleDebounce();
    }
  }

  function ensureLoopState() {
    const shouldRun = loginWatcherEnabled || externalSnapshotEnabled;
    if (shouldRun && !timer) {
      if (loginWatcherEnabled && !initializedLoginBaseline) {
        refreshBaseline(nowFn());
      }
      if (externalSnapshotEnabled) {
        // Consume any already-present fresh external snapshot immediately on startup
        pollOnce();
      }
      timer = setInterval(() => {
        try {
          pollOnce();
        } catch {
          // ignore poll errors
        }
      }, Math.max(250, pollIntervalMs));
      timer.unref?.();
    } else if (!shouldRun && timer) {
      clearInterval(timer);
      timer = null;
      clearDebounceTimers();
      pendingSources.clear();
    }
  }

  function configure({ loginWatcher = false, externalSnapshot = false } = {}) {
    const nextLogin = Boolean(loginWatcher);
    const nextExt = Boolean(externalSnapshot);
    if (nextLogin && !loginWatcherEnabled) {
      initializedLoginBaseline = false;
      baselineMap.clear();
      pendingSources.clear();
    }
    if (!nextLogin && loginWatcherEnabled) {
      clearDebounceTimers();
      pendingSources.clear();
    }
    if (nextExt && !externalSnapshotEnabled) {
      extSigBaseline = null;
    }
    loginWatcherEnabled = nextLogin;
    externalSnapshotEnabled = nextExt;
    ensureLoopState();
  }

  function stop() {
    loginWatcherEnabled = false;
    externalSnapshotEnabled = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    clearDebounceTimers();
    pendingSources.clear();
  }

  function getStatus() {
    const nowMs = nowFn();
    const mutedSources = [];
    for (const [id, st] of sourceStats.entries()) {
      if (st.mutedUntil > nowMs) {
        mutedSources.push({ id, mutedUntil: st.mutedUntil });
      }
    }
    return {
      enabled: loginWatcherEnabled,
      externalSnapshotEnabled,
      active: Boolean(timer),
      platform,
      watchedTargets: targets.map((t) => ({
        id: t.id,
        kind: t.kind,
        ...(t.mode ? { mode: t.mode } : {}),
        strength: t.strength,
        muted: isSourceMuted(t.id, nowMs),
      })),
      mutedSources,
      suppressed: isSuppressed(nowMs) || Boolean(shouldSuppressExternal?.()),
      lastEventAt: lastEventAt || null,
      lastEventKind: lastEventKind || '',
      lastTriggerAt: lastTriggerAt || null,
      lastExternalAt: lastExternalAt || null,
    };
  }

  return {
    configure,
    pollOnce,
    flushAuthEvent,
    beginSuppression,
    endSuppression,
    suppressFor,
    stop,
    getStatus,
  };
}
