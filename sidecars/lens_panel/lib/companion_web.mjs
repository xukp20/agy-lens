/**
 * Loopback-only (127.0.0.1) Companion Web Server & Discovery File Manager.
 *
 * Reuses the exact same `server_core.mjs` route closures as the active Sidecar
 * runtime (single SQLite writer, zero WAL lock contention) and writes an atomic
 * `dataDir/companion_server.json` discovery file for pop-out / v1.16 MCP proxy.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname as osHostname } from 'node:os';
import { join, resolve } from 'node:path';
import { writeJsonAtomic } from './pricing.mjs';

export const COMPANION_SETTINGS_FILENAME = 'companion_web_settings.json';
export const COMPANION_DISCOVERY_FILENAME = 'companion_server.json';
export const DEFAULT_COMPANION_PORT = 19415;
export const MAX_PORT_RETRIES = 20;
const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const HOSTNAME_RE = /^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export const DEFAULT_COMPANION_SETTINGS = Object.freeze({
  enabled: false,
  port: DEFAULT_COMPANION_PORT,
  readOnly: true,
});

function parseHostnameFromHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\r\n\s/@\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const hostPart = trimmed.slice(0, closeIdx + 1).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    return HOSTNAME_RE.test(hostPart) ? hostPart : null;
  }
  const colonIdx = trimmed.indexOf(':');
  const hostPart = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).toLowerCase();
  const portPart = colonIdx === -1 ? '' : trimmed.slice(colonIdx + 1);
  if (portPart && !/^\d{1,5}$/.test(portPart)) return null;
  return HOSTNAME_RE.test(hostPart) ? hostPart : null;
}

function readBodyLimited(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        settled = true;
        const err = new Error(`Request body exceeds ${limitBytes} bytes`);
        err.statusCode = 413;
        rejectPromise(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks).toString('utf-8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
  });
}

function buildCompanionPreloadJs() {
  const varsDark = {
    '--background': '#18191c',
    '--card': '#202227',
    '--secondary': '#2a2d34',
    '--muted': '#24262c',
    '--foreground': '#eceef2',
    '--secondary-foreground': '#c8ccd4',
    '--muted-foreground': '#8f96a3',
    '--border': 'rgba(255,255,255,0.09)',
    '--card-border': 'rgba(255,255,255,0.11)',
    '--primary': '#5b9cf6',
    '--primary-foreground': '#ffffff',
    '--error': '#e05d5d',
  };
  const varsLight = {
    '--background': '#f7f7f8',
    '--card': '#ffffff',
    '--secondary': '#e6e7e9',
    '--muted': '#eff0f1',
    '--foreground': '#1d1f21',
    '--secondary-foreground': '#3d4348',
    '--muted-foreground': '#5d676f',
    '--border': 'rgba(0,0,0,0.08)',
    '--card-border': 'rgba(0,0,0,0.10)',
    '--primary': '#1a73e8',
    '--primary-foreground': '#ffffff',
    '--error': '#cb3d3d',
  };

  return `(function () {
  var VARS = {
    dark: ${JSON.stringify(varsDark)},
    light: ${JSON.stringify(varsLight)}
  };
  function detectInitialTheme() {
    try {
      var qp = new URLSearchParams(window.location.search).get('theme');
      if (qp === 'dark' || qp === 'light') return qp;
    } catch (_) {}
    try {
      var saved = window.localStorage.getItem('agy-lens-theme');
      if (saved === 'dark' || saved === 'light') return saved;
    } catch (_) {}
    try {
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
      }
    } catch (_) {}
    return 'light';
  }
  function applyTheme(mode, persist) {
    var m = mode === 'dark' ? 'dark' : 'light';
    var vars = VARS[m];
    var root = document.documentElement;
    for (var k in vars) {
      if (Object.prototype.hasOwnProperty.call(vars, k)) {
        root.style.setProperty(k, vars[k]);
      }
    }
    root.dataset.theme = m;
    if (persist) {
      try { window.localStorage.setItem('agy-lens-theme', m); } catch (_) {}
    }
    return m;
  }
  window.__AGY_LENS_COMPANION__ = true;
  window.__AGY_LENS_SET_THEME__ = function (mode, persist) { return applyTheme(mode, persist !== false); };
  applyTheme(detectInitialTheme(), false);
})();
`;
}

function sanitizePort(raw, fallback = DEFAULT_COMPANION_PORT) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const r = Math.round(n);
  if (r === 0) return 0;
  return Math.max(1024, Math.min(65535, r));
}

export function sanitizeCompanionSettings(raw, base = DEFAULT_COMPANION_SETTINGS) {
  const safeBase = {
    enabled: Boolean(base?.enabled),
    port: sanitizePort(base?.port, DEFAULT_COMPANION_PORT),
    readOnly: base?.readOnly === undefined ? true : Boolean(base.readOnly),
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return safeBase;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : safeBase.enabled,
    port: sanitizePort(raw.port, safeBase.port),
    readOnly: typeof raw.readOnly === 'boolean' ? raw.readOnly : safeBase.readOnly,
  };
}

export function loadCompanionSettings(dataDir) {
  const filePath = join(resolve(dataDir), COMPANION_SETTINGS_FILENAME);
  try {
    if (!existsSync(filePath)) return { ...DEFAULT_COMPANION_SETTINGS };
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return sanitizeCompanionSettings(parsed, DEFAULT_COMPANION_SETTINGS);
  } catch {
    return { ...DEFAULT_COMPANION_SETTINGS };
  }
}

export function saveCompanionSettings(dataDir, patch) {
  const current = loadCompanionSettings(dataDir);
  const next = sanitizeCompanionSettings(patch, current);
  const filePath = join(resolve(dataDir), COMPANION_SETTINGS_FILENAME);
  writeJsonAtomic(filePath, next, true);
  return next;
}

export function detectRemoteHostInfo({
  env = process.env,
  hostnameOverride = null,
  platform = process.platform,
} = {}) {
  const host = String(hostnameOverride || osHostname() || 'localhost').trim() || 'localhost';
  const isHeadlessLinux =
    platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.AGY_LENS_LOCAL_DESKTOP;
  const isRemoteHost = Boolean(
    env.SSH_CONNECTION ||
      env.SSH_CLIENT ||
      env.SSH_TTY ||
      env.REMOTE_CONTAINERS ||
      env.CODESPACES ||
      env.VSCODE_IPC_HOOK_CLI ||
      env.ANTIGRAVITY_SSH_CONNECTION ||
      isHeadlessLinux
  );
  return { isRemoteHost, hostname: host };
}

function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'",
    ...extra,
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(
    status,
    securityHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    })
  );
  res.end(JSON.stringify(obj));
}

function compileRouteTable(registerRoutes) {
  const routeMap = new Map();
  const paramRoutes = [];
  registerRoutes((method, path, handler) => {
    const upper = method.toUpperCase();
    if (path.includes('/:')) {
      const paramNames = [];
      const regexSrc = path
        .split('/')
        .map((seg) => {
          if (seg.startsWith(':')) {
            paramNames.push(seg.slice(1));
            return '([^/]+)';
          }
          return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        })
        .join('/');
      paramRoutes.push({
        method: upper,
        regex: new RegExp(`^${regexSrc}$`),
        paramNames,
        handler,
      });
    } else {
      routeMap.set(`${upper} ${path}`, handler);
    }
  });
  const preloadBody = buildCompanionPreloadJs();
  routeMap.set('GET /preload.js', () => ({
    status: 200,
    contentType: 'application/javascript; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
    body: preloadBody,
  }));
  return { routeMap, paramRoutes };
}

function listenOnLoopback(server, port) {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export function createCompanionWebManager({
  dataDir,
  registerRoutes = null,
  runtimeReadOnly = false,
  canServe = false,
  env = process.env,
  hostnameOverride = null,
} = {}) {
  const resolvedDir = resolve(dataDir);
  const discoveryFile = join(resolvedDir, COMPANION_DISCOVERY_FILENAME);

  let server = null;
  let running = false;
  let actualPort = null;
  let startedBasePort = null;
  let startedAt = null;
  let lastError = '';
  let effectiveReadOnly = true;
  let routesCache = null;

  function writeDiscoveryFile() {
    if (!running || actualPort == null) return;
    const payload = {
      pid: process.pid,
      host: '127.0.0.1',
      port: actualPort,
      readOnly: effectiveReadOnly,
      url: `http://127.0.0.1:${actualPort}/`,
      miniUrl: `http://127.0.0.1:${actualPort}/?mode=mini`,
      startedAt,
    };
    writeJsonAtomic(discoveryFile, payload, true);
  }

  function removeDiscoveryFileSync() {
    try {
      if (!existsSync(discoveryFile)) return;
      try {
        const parsed = JSON.parse(readFileSync(discoveryFile, 'utf-8'));
        if (parsed && parsed.pid != null && Number(parsed.pid) !== process.pid) {
          return;
        }
      } catch {
        // corrupt file; safe to remove
      }
      rmSync(discoveryFile, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }

  function buildHttpServer() {
    if (!routesCache) {
      routesCache = compileRouteTable(registerRoutes);
    }
    const { routeMap, paramRoutes } = routesCache;

    const srv = createServer(async (req, res) => {
      try {
        const method = (req.method || 'GET').toUpperCase();

        // 1. Strict loopback Host validation (DNS rebinding protection).
        const directHostname = parseHostnameFromHostHeader(req.headers.host);
        if (!directHostname) {
          return sendJson(res, 400, { error: 'Invalid Host header' });
        }
        if (!LOOPBACK_HOSTS.has(directHostname)) {
          return sendJson(res, 403, { error: `Forbidden Host: ${directHostname}` });
        }

        // 2. Parse URL.
        let url;
        try {
          url = new URL(req.url || '/', 'http://127.0.0.1');
        } catch {
          return sendJson(res, 400, { error: 'Invalid request URL' });
        }
        const routePath = url.pathname;

        // 3. Enforce companion read-only mode uniformly on all non-GET/HEAD routes.
        if (effectiveReadOnly && method !== 'GET' && method !== 'HEAD') {
          return sendJson(res, 403, { error: 'Read-only mode: write operations are disabled' });
        }

        // 4. CSRF / Origin protection on state-changing requests (compare full normalized origin: scheme + host + port).
        if (method !== 'GET' && method !== 'HEAD') {
          const origin = req.headers.origin;
          if (origin !== undefined) {
            if (origin === 'null') {
              return sendJson(res, 403, { error: 'Forbidden cross-origin request (Origin: null)' });
            }
            let parsedOrigin;
            let expectedOrigin;
            try {
              parsedOrigin = new URL(origin);
              expectedOrigin = new URL(`http://${String(req.headers.host || '').trim()}`).origin;
            } catch {
              return sendJson(res, 403, { error: 'Invalid Origin header' });
            }
            const originHost = parseHostnameFromHostHeader(parsedOrigin.host);
            if (
              parsedOrigin.protocol !== 'http:' ||
              !originHost ||
              !LOOPBACK_HOSTS.has(originHost) ||
              parsedOrigin.origin !== expectedOrigin
            ) {
              return sendJson(res, 403, { error: `Forbidden cross-origin request (${parsedOrigin.origin || 'invalid'})` });
            }
          }
          const sfs = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
          if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
            return sendJson(res, 403, { error: `Forbidden cross-site request (Sec-Fetch-Site: ${sfs})` });
          }
        }

        // 5. Dispatch to shared server_core routes.
        const lookupMethod = method === 'HEAD' ? 'GET' : method;
        let handler = routeMap.get(`${lookupMethod} ${routePath}`);
        const pathParams = {};
        if (!handler) {
          for (const pr of paramRoutes) {
            if (pr.method !== lookupMethod) continue;
            const m = routePath.match(pr.regex);
            if (m) {
              handler = pr.handler;
              for (let i = 0; i < pr.paramNames.length; i++) {
                pathParams[pr.paramNames[i]] = decodeURIComponent(m[i + 1]);
              }
              break;
            }
          }
        }
        if (!handler) {
          return sendJson(res, 404, { error: 'Not found' });
        }

        if (routePath === '/api/cli-login/submit-code' && url.searchParams.has('code')) {
          return sendJson(res, 400, { error: 'Authorization code must be sent in POST JSON body, not URL query' });
        }
        const data = { ...pathParams };
        for (const [k, v] of url.searchParams.entries()) {
          if (routePath === '/api/cli-login/submit-code' && k === 'code') continue;
          data[k] = v;
        }
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
          const rawBody = await readBodyLimited(req, MAX_BODY_BYTES);
          if (rawBody.trim()) {
            let parsed;
            try {
              parsed = JSON.parse(rawBody);
            } catch {
              return sendJson(res, 400, { error: 'Invalid JSON request body' });
            }
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              for (const [k, v] of Object.entries(parsed)) {
                if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
                data[k] = v;
              }
            }
          }
        }

        let result = await handler(data, {
          req,
          res,
          method,
          routePath,
          companion: true,
          readOnly: Boolean(effectiveReadOnly),
        });
        if (result && typeof result === 'object' && result.contentType && result.body !== undefined) {
          const hdrs = securityHeaders({
            'Content-Type': result.contentType,
            ...(routePath.startsWith('/api/') ? { 'Cache-Control': 'no-store' } : {}),
            ...(result.headers || {}),
          });
          res.writeHead(result.status || 200, hdrs);
          return res.end(method === 'HEAD' ? undefined : result.body);
        }

        // Reflect effective companion readOnly state on /api/config & /api/health
        if (effectiveReadOnly && result && typeof result === 'object') {
          if (routePath === '/api/config' && result.runtime && typeof result.runtime === 'object') {
            result = {
              ...result,
              runtime: { ...result.runtime, readOnly: true },
            };
          } else if (routePath === '/api/health') {
            result = {
              ...result,
              readOnly: true,
            };
          }
        }

        res.writeHead(
          200,
          securityHeaders({
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          })
        );
        return res.end(method === 'HEAD' ? undefined : JSON.stringify(result ?? {}));
      } catch (err) {
        const code = Number(err?.statusCode) || 500;
        if (!res.headersSent) {
          sendJson(res, code, { error: err?.message || 'Internal server error' });
        }
      }
    });

    srv.requestTimeout = REQUEST_TIMEOUT_MS;
    srv.headersTimeout = 15_000;
    return srv;
  }

  let lifecycleChain = Promise.resolve();
  function enqueueLifecycle(fn) {
    const next = lifecycleChain.then(fn, fn);
    lifecycleChain = next.catch(() => {});
    return next;
  }

  function closeServerAsync(activeServer, deferOnRes = null) {
    if (!activeServer) return Promise.resolve();
    const doClose = () =>
      new Promise((resolveClose) => {
        try {
          activeServer.close(() => resolveClose());
          activeServer.closeIdleConnections?.();
        } catch {
          resolveClose();
        }
      });
    if (deferOnRes && !deferOnRes.writableEnded) {
      return new Promise((resolveDone) => {
        let triggered = false;
        const trigger = () => {
          if (triggered) return;
          triggered = true;
          void doClose().finally(resolveDone);
        };
        deferOnRes.once('finish', () => setImmediate(trigger));
        deferOnRes.once('close', () => setImmediate(trigger));
        const fallback = setTimeout(trigger, 2000);
        fallback.unref?.();
      });
    }
    return doClose();
  }

  function detachActiveServer() {
    removeDiscoveryFileSync();
    const active = server;
    server = null;
    running = false;
    actualPort = null;
    startedBasePort = null;
    startedAt = null;
    return active;
  }

  function stopInternal({ deferOnRes = null } = {}) {
    const active = detachActiveServer();
    // Stop accepting new connections immediately; drain active connections outside lifecycleChain
    // so an overlapping external stop() and in-flight POST /api/companion-web can never deadlock.
    const closingPromise = active ? closeServerAsync(active, deferOnRes) : Promise.resolve();
    return { status: getStatus(), closingPromise };
  }

  async function startInternal(settingsOverride = null, { deferCloseOnRes = null } = {}) {
    if (!canServe || typeof registerRoutes !== 'function') {
      return { status: getStatus(), closingPromise: Promise.resolve() };
    }
    const settings = settingsOverride || loadCompanionSettings(resolvedDir);
    if (!settings.enabled || runtimeReadOnly) {
      return stopInternal({ deferOnRes: deferCloseOnRes });
    }

    const desiredReadOnly = Boolean(settings.readOnly || runtimeReadOnly);
    let previousServerToClose = null;
    if (running && server) {
      // Already running on same requested port (or ephemeral / auto-retried base port): update readOnly live without dropping sockets.
      if (settings.port === 0 || settings.port === actualPort || settings.port === startedBasePort) {
        if (effectiveReadOnly !== desiredReadOnly) {
          effectiveReadOnly = desiredReadOnly;
          writeDiscoveryFile();
        }
        return { status: getStatus(), closingPromise: Promise.resolve() };
      }
      previousServerToClose = detachActiveServer();
      if (previousServerToClose && !(deferCloseOnRes && !deferCloseOnRes.writableEnded)) {
        // Initiate close immediately so old port stops accepting before binding new port.
        void closeServerAsync(previousServerToClose, null);
        previousServerToClose = null;
      }
    }

    lastError = '';
    effectiveReadOnly = desiredReadOnly;
    const basePort = settings.port === 0 ? 0 : sanitizePort(settings.port, DEFAULT_COMPANION_PORT);
    const maxAttempts = basePort === 0 ? 1 : MAX_PORT_RETRIES + 1;

    let boundServer = null;
    let boundPort = null;
    let lastErr = null;

    for (let offset = 0; offset < maxAttempts; offset++) {
      const candidatePort = basePort === 0 ? 0 : basePort + offset;
      if (candidatePort > 65535) break;
      const candidateServer = buildHttpServer();
      try {
        await listenOnLoopback(candidateServer, candidatePort);
        const addr = candidateServer.address();
        boundServer = candidateServer;
        boundPort = typeof addr === 'object' && addr ? addr.port : candidatePort;
        break;
      } catch (err) {
        lastErr = err;
        try {
          candidateServer.close();
        } catch {
          // ignore
        }
        if (err?.code !== 'EADDRINUSE') {
          break;
        }
      }
    }

    const closingPromise = previousServerToClose
      ? closeServerAsync(previousServerToClose, deferCloseOnRes)
      : Promise.resolve();

    if (!boundServer) {
      lastError = lastErr?.message || 'Failed to start companion server';
      running = false;
      actualPort = null;
      startedAt = null;
      removeDiscoveryFileSync();
      return { status: getStatus(), closingPromise };
    }

    server = boundServer;
    actualPort = boundPort;
    startedBasePort = basePort;
    running = true;
    startedAt = Date.now();
    lastError = '';
    writeDiscoveryFile();
    return { status: getStatus(), closingPromise };
  }

  async function start(settingsOverride = null) {
    const res = await enqueueLifecycle(() => startInternal(settingsOverride));
    return res.status;
  }

  async function stop() {
    const res = await enqueueLifecycle(() => stopInternal());
    // Drain active HTTP connections AFTER releasing lifecycleChain so in-flight handlers finish cleanly.
    await res.closingPromise;
    return res.status;
  }

  function stopSync() {
    const active = detachActiveServer();
    if (active) {
      try {
        active.close();
        active.closeIdleConnections?.();
      } catch {
        // ignore
      }
    }
  }

  async function applySettings(patch, ctx = null) {
    const deferOnRes = ctx?.companion && ctx?.res ? ctx.res : null;
    const res = await enqueueLifecycle(async () => {
      const next = saveCompanionSettings(resolvedDir, patch || {});
      if (canServe && typeof registerRoutes === 'function') {
        if (next.enabled && !runtimeReadOnly) {
          return startInternal(next, { deferCloseOnRes: deferOnRes });
        }
        return stopInternal({ deferOnRes });
      }
      return { status: getStatus(), closingPromise: Promise.resolve() };
    });
    if (!deferOnRes) {
      await res.closingPromise;
    }
    return res.status;
  }

  function getStatus() {
    const settings = loadCompanionSettings(resolvedDir);
    const { isRemoteHost, hostname } = detectRemoteHostInfo({ env, hostnameOverride });
    const displayPort = running && actualPort != null ? actualPort : settings.port || DEFAULT_COMPANION_PORT;
    const url = running && actualPort != null ? `http://127.0.0.1:${actualPort}/` : null;
    const miniUrl = running && actualPort != null ? `http://127.0.0.1:${actualPort}/?mode=mini` : null;
    const sshTunnelCommand = `ssh -N -L 127.0.0.1:${displayPort}:127.0.0.1:${displayPort} ${hostname}`;
    return {
      config: settings,
      enabled: settings.enabled,
      configuredPort: settings.port,
      running,
      host: '127.0.0.1',
      port: displayPort,
      url,
      miniUrl,
      readOnly: running ? effectiveReadOnly : settings.readOnly,
      isRemoteHost,
      hostname,
      sshTunnelCommand,
      startedAt,
      lastError,
      canManageServer: Boolean(canServe),
    };
  }

  return {
    getStatus,
    applySettings,
    start,
    stop,
    stopSync,
    discoveryFile,
  };
}
