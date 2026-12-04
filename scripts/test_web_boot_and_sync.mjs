import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { createLensRuntime, WEB_MODULE_FILES, injectAssetCacheBust } from '../sidecars/lens_panel/lib/server_core.mjs';
import {
  DEFAULT_AUTO_EXPAND_ABOVE_PX,
  DEFAULT_AUTO_MINI_BELOW_PX,
  closeUiState,
  getUiState,
  patchUiState,
  flushUiState,
} from '../sidecars/lens_panel/lib/ui_state.mjs';
import { calibrateQuotaCycle } from '../sidecars/lens_panel/lib/quota_calibrator.mjs';
import { resolveRate } from '../sidecars/lens_panel/lib/pricing.mjs';
import { createAutoQuotaManager, buildScriptPtyCommandArgs } from '../sidecars/lens_panel/lib/auto_quota.mjs';
import { addAccountSwitch, updateAccountSwitch, listAccountsState } from '../sidecars/lens_panel/lib/accounts.mjs';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(REPO_ROOT, 'sidecars', 'lens_panel', 'web');

function makeElement(tag = 'div', id = '') {
  const attrs = {};
  const classes = new Set();
  const styleMap = {};
  const style = new Proxy(styleMap, {
    get(t, k) {
      if (k === 'setProperty') return (p, v) => { t[p] = String(v); };
      if (k === 'getPropertyValue') return (p) => t[p] || '';
      if (k === 'removeProperty') return (p) => { delete t[p]; };
      return t[k] || '';
    },
    set(t, k, v) {
      t[k] = v;
      return true;
    },
  });
  return {
    tagName: tag.toUpperCase(),
    id,
    dataset: {},
    style,
    attrs,
    clientWidth: 420,
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, f) =>
        f === undefined
          ? classes.has(c)
            ? classes.delete(c)
            : classes.add(c)
          : f
            ? classes.add(c)
            : classes.delete(c),
      contains: (c) => classes.has(c),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    setAttribute: (k, v) => { attrs[k] = String(v); },
    getAttribute: (k) => attrs[k] ?? null,
    removeAttribute: (k) => { delete attrs[k]; },
    appendChild: () => {},
    remove: () => {},
    querySelector: () => makeElement(),
    querySelectorAll: () => [],
    closest: () => null,
    focus: () => {},
    blur: () => {},
    getBoundingClientRect: () => ({ width: 420, height: 800, top: 0, left: 0, right: 420, bottom: 800 }),
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    hidden: false,
  };
}

test('auto-mini default thresholds are 310px collapse and 320px expand', () => {
  assert.equal(DEFAULT_AUTO_MINI_BELOW_PX, 310);
  assert.equal(DEFAULT_AUTO_EXPAND_ABOVE_PX, 320);
});

test('web UI modules + app.js boot cleanly across dark/light/reload/standalone scenarios', () => {
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const moduleFiles = [
    'i18n.js',
    'format.js',
    'api_client.js',
    'observatory.js',
    'quota_ui.js',
    'analytics_ui.js',
    'mini_ui.js',
    'settings_ui.js',
  ];

  const scenarios = [
    { name: 'host-dark', hostBg: '#141517', expectedTheme: 'dark' },
    { name: 'host-light', hostBg: '#fafafa', expectedTheme: 'light' },
    {
      name: 'reload-no-bg-cached-dark',
      hostBg: '',
      cachedHost: { vars: { '--background': '#141517' }, theme: 'dark' },
      expectedTheme: 'dark',
    },
    {
      name: 'reload-user-override-dark',
      hostBg: '#fafafa',
      userThemeMode: 'dark',
      expectedTheme: 'dark',
    },
    { name: 'standalone', hostBg: '', standalone: true, expectedTheme: 'light' },
  ];

  for (const sc of scenarios) {
    const root = makeElement('html');
    if (sc.hostBg) root.style.setProperty('--background', sc.hostBg);
    const body = makeElement('body');
    const byId = new Map();
    for (const id of ids) byId.set(id, makeElement('div', id));

    const sStore = new Map();
    if (sc.cachedHost) {
      sStore.set('agy-lens-host-theme-cache-v1', JSON.stringify(sc.cachedHost));
    }
    const lStore = new Map();
    if (sc.userThemeMode) {
      lStore.set('agy-lens-theme-mode-v1', sc.userThemeMode);
    }

    const ctx = {
      console,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      URL,
      URLSearchParams,
      Map,
      Set,
      WeakMap,
      Promise,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      RegExp,
      Error,
      structuredClone,
      navigator: { clipboard: { writeText: async () => {} }, language: 'zh-CN' },
      location: { search: '', href: 'http://127.0.0.1:45497/', pathname: '/', reload: () => {} },
      innerWidth: 420,
      innerHeight: 800,
      devicePixelRatio: 2,
      sessionStorage: {
        getItem: (k) => sStore.get(k) ?? null,
        setItem: (k, v) => sStore.set(k, String(v)),
        removeItem: (k) => sStore.delete(k),
      },
      localStorage: {
        getItem: (k) => lStore.get(k) ?? null,
        setItem: (k, v) => lStore.set(k, String(v)),
        removeItem: (k) => lStore.delete(k),
      },
      matchMedia: () => ({ matches: sc.expectedTheme === 'dark', addEventListener: () => {} }),
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      getComputedStyle: () => ({
        color:
          root.style.getPropertyValue('--background') === '#141517'
            ? 'rgb(20, 21, 23)'
            : 'rgb(250, 250, 250)',
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' }),
      document: {
        documentElement: root,
        body,
        visibilityState: 'visible',
        hidden: false,
        activeElement: body,
        getElementById: (id) => byId.get(id) || null,
        createElement: (tag) => makeElement(tag),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.globalThis = ctx;
    if (sc.standalone) {
      ctx.__AGY_LENS_STANDALONE__ = true;
      ctx.__AGY_LENS_SET_THEME__ = (t) => {
        root.dataset.theme = t;
      };
    }

    vm.createContext(ctx);
    for (const mod of moduleFiles) {
      vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'modules', mod), 'utf8'), ctx, { filename: mod });
    }
    assert.doesNotThrow(() => {
      vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
    }, `scenario ${sc.name} threw during app.js startup`);
    assert.equal(root.dataset.theme, sc.expectedTheme, `scenario ${sc.name} theme mismatch`);
  }
});

test('server_core exposes domain revision vector in /api/health and /api/config for cross-session sync', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-revs-'));
  const rt = createLensRuntime({ dataDir: tmpDir, mode: 'sidecar', readOnly: false });
  const routes = new Map();
  rt.registerRoutes((method, routePath, handler) => {
    routes.set(`${method} ${routePath}`, handler);
  });

  try {
    const h0 = await routes.get('GET /api/health')({});
    assert.deepEqual(h0.revs, { config: 0, uiState: 0, accounts: 0, data: 0 });

    const cfg0 = await routes.get('GET /api/config')({});
    assert.deepEqual(cfg0.revs, { config: 0, uiState: 0, accounts: 0, data: 0 });

    // UI state patch bumps ONLY uiState (never data/accounts/config)
    await routes.get('PATCH /api/ui-state')({ themeMode: 'dark', autoMiniBelowPx: 310 });
    const h1 = await routes.get('GET /api/health')({});
    assert.deepEqual(h1.revs, { config: 0, uiState: 1, accounts: 0, data: 0 });

    // Config save bumps config
    await routes.get('POST /api/config')({ refreshSec: 60 });
    const h2 = await routes.get('GET /api/health')({});
    assert.equal(h2.revs.config, 1);
    assert.equal(h2.revs.uiState, 1);

    // Account creation bumps accounts + data
    await routes.get('POST /api/accounts')({ name: 'Alt', color: '#4eb88e' });
    const h3 = await routes.get('GET /api/health')({});
    assert.equal(h3.revs.accounts, 1);
    assert.ok(h3.revs.data >= 1);
    assert.equal(typeof h0.bootId, 'string');
    assert.ok(h0.bootId.length > 0);
    assert.equal(cfg0.bootId, h0.bootId);

    // Bidirectional mirroring keeps settings.json and ui_state.json aligned (zero split-brain)
    await routes.get('POST /api/config')({
      defaultAccountId: 'default',
      defaultRange: '30d',
      expanded: { 'live-context': false },
    });
    const uiAfterCfg = await routes.get('GET /api/ui-state')({});
    assert.equal(uiAfterCfg.selectedAccountFilter, 'default');
    assert.equal(uiAfterCfg.analyticsRange, '30d');
    assert.equal(uiAfterCfg.collapsedSections['live-context'], true);

    await routes.get('PATCH /api/ui-state')({
      selectedAccountFilter: 'all',
      analyticsRange: 'today',
      collapsedSections: { 'live-context': false },
    });
    const cfgAfterUi = await routes.get('GET /api/config')({});
    assert.equal(cfgAfterUi.config.defaultAccountId, 'all');
    assert.equal(cfgAfterUi.config.defaultRange, 'today');
    assert.equal(cfgAfterUi.config.expanded['live-context'], true);
  } finally {
    rt.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server_core generates a fresh bootId across restarts and web client auto-reloads on stale assetSig', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-bootid-'));
  const rt1 = createLensRuntime({ dataDir: tmpDir, mode: 'sidecar', readOnly: false });
  const r1 = new Map();
  rt1.registerRoutes((m, p, h) => r1.set(`${m} ${p}`, h));
  const h1 = await r1.get('GET /api/health')({});
  rt1.close();

  const rt2 = createLensRuntime({ dataDir: tmpDir, mode: 'sidecar', readOnly: false });
  const r2 = new Map();
  rt2.registerRoutes((m, p, h) => r2.set(`${m} ${p}`, h));
  const h2 = await r2.get('GET /api/health')({});
  rt2.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  assert.ok(h1.bootId && h2.bootId);
  assert.notEqual(h1.bootId, h2.bootId, 'restarted sidecar must publish a distinct bootId');

  // Verify web client auto-reloads stale assets on visibilitychange & reconciles uiState without clobbering account filter
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const moduleFiles = [
    'i18n.js',
    'format.js',
    'api_client.js',
    'observatory.js',
    'quota_ui.js',
    'analytics_ui.js',
    'mini_ui.js',
    'settings_ui.js',
  ];

  const root = makeElement('html');
  root.style.setProperty('--background', '#141517');
  const body = makeElement('body');
  const byId = new Map();
  for (const id of ids) byId.set(id, makeElement('div', id));

  let reloadCalls = 0;
  let healthAssetSig = 'sig-v1';
  const docListeners = new Map();
  const sStore = new Map();
  const lStore = new Map();

  const ctx = {
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    structuredClone,
    __AGY_LENS_ASSET_SIG__: 'sig-v1',
    navigator: { clipboard: { writeText: async () => {} }, language: 'zh-CN' },
    location: {
      search: '',
      href: 'http://127.0.0.1:45497/',
      pathname: '/',
      reload: () => {
        reloadCalls += 1;
      },
    },
    innerWidth: 420,
    innerHeight: 800,
    devicePixelRatio: 2,
    sessionStorage: {
      getItem: (k) => sStore.get(k) ?? null,
      setItem: (k, v) => sStore.set(k, String(v)),
      removeItem: (k) => sStore.delete(k),
    },
    localStorage: {
      getItem: (k) => lStore.get(k) ?? null,
      setItem: (k, v) => lStore.set(k, String(v)),
      removeItem: (k) => lStore.delete(k),
    },
    matchMedia: () => ({ matches: true, addEventListener: () => {} }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ color: 'rgb(20, 21, 23)' }),
    addEventListener: () => {},
    removeEventListener: () => {},
    fetch: async (rawUrl) => {
      const u = String(rawUrl || '');
      let payload = {};
      if (u.includes('/api/config')) {
        payload = {
          version: '1.15.1',
          bootId: 'boot-1',
          revs: { config: 0, uiState: 0, accounts: 0, data: 0 },
          config: { defaultAccountId: 'acc_old', defaultRange: '7d' },
        };
      } else if (u.includes('/api/ui-state')) {
        payload = {
          viewMode: 'standard',
          themeMode: 'dark',
          selectedAccountFilter: 'all',
          analyticsRange: 'today',
        };
      } else if (u.includes('/api/accounts')) {
        payload = {
          multiAccountActive: true,
          accounts: [
            { id: 'default', name: 'Main', color: '#4c8bf5', archivedAt: null },
            { id: 'acc_old', name: 'Old', color: '#4eb88e', archivedAt: null },
          ],
          activeAccounts: [
            { id: 'default', name: 'Main', color: '#4c8bf5', archivedAt: null },
            { id: 'acc_old', name: 'Old', color: '#4eb88e', archivedAt: null },
          ],
          activeBySource: { cli: 'default', desktop: 'default' },
        };
      } else if (u.includes('/api/health')) {
        payload = {
          ok: true,
          assetSig: healthAssetSig,
          bootId: 'boot-1',
          revs: { config: 0, uiState: 0, accounts: 0, data: 0 },
        };
      }
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    },
    document: {
      documentElement: root,
      body,
      visibilityState: 'visible',
      hidden: false,
      activeElement: body,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeElement(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
      removeEventListener: () => {},
    },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;

  vm.createContext(ctx);
  for (const mod of moduleFiles) {
    vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'modules', mod), 'utf8'), ctx, { filename: mod });
  }
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });

  // Wait for async boot() to finish
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reloadCalls, 0, 'matching assetSig should not trigger reload');
  // Account filter label must reflect ui_state.json ('all'), NOT stale settings.json ('acc_old')
  assert.notEqual(byId.get('account-filter-label').textContent, 'Old');

  // Now simulate server assets changing while this session was open in background, then user switches back
  healthAssetSig = 'sig-v2';
  for (const fn of docListeners.get('visibilitychange') || []) {
    fn();
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reloadCalls, 1, 'stale session must auto-reload immediately on visibilitychange');
});

test('audit regressions: P0-1 stale identity bind guard, P0-2 atomic switch update, P1-1 legacy seed, P1-3 cross-process ui_state merge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-audit-p0p1-'));
  try {
    // P1-1: Legacy settings.json only (no ui_state.json) must preserve defaultRange/defaultAccountId/expanded
    fs.writeFileSync(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        defaultRange: '30d',
        defaultAccountId: 'acc_legacy',
        expanded: { 'live-context': false, 'quota-budget': true },
      }),
      'utf8'
    );
    const rt = createLensRuntime({ dataDir: tmpDir, mode: 'sidecar', readOnly: false });
    const routes = new Map();
    rt.registerRoutes((m, p, h) => routes.set(`${m} ${p}`, h));

    const seededUi = await routes.get('GET /api/ui-state')({});
    assert.equal(seededUi.analyticsRange, '30d');
    assert.equal(seededUi.selectedAccountFilter, 'acc_legacy');
    assert.equal(seededUi.collapsedSections['live-context'], true);
    assert.equal(seededUi.collapsedSections['quota-budget'], false);

    // P1-3: External process writes ui_state.json -> runtime detects disk change and merges without clobbering
    await routes.get('PATCH /api/ui-state')({ themeMode: 'light' });
    const hBeforeExt = await routes.get('GET /api/health')({});
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(
      path.join(tmpDir, 'ui_state.json'),
      JSON.stringify({ ...seededUi, themeMode: 'dark', miniStatsScope: '5h' }),
      'utf8'
    );
    const hAfterExt = await routes.get('GET /api/health')({});
    assert.ok(hAfterExt.revs.uiState > hBeforeExt.revs.uiState, 'external ui_state.json edit must bump uiState rev');
    const uiAfterExt = await routes.get('GET /api/ui-state')({});
    assert.equal(uiAfterExt.themeMode, 'dark');
    // Patching unrelated field preserves external themeMode: 'dark'
    const uiAfterMerge = await routes.get('PATCH /api/ui-state')({ miniStatsScope: 'today' });
    assert.equal(uiAfterMerge.themeMode, 'dark');
    assert.equal(uiAfterMerge.miniStatsScope, 'today');

    // P0-2: Atomic switch update rejects future timestamp without deleting original switch
    const created = await routes.get('POST /api/accounts')({ name: 'Work', color: '#4eb88e' });
    const accId = created.account.id;
    const sw = addAccountSwitch(rt.cacheDb, { accountId: accId, source: 'cli', effectiveFromMs: Date.now() - 60_000 });
    const swId = sw.switchEntry.id;
    const badUpd = await routes.get('POST /api/accounts/switch/update')({
      id: swId,
      accountId: accId,
      source: 'cli',
      effectiveFromMs: Date.now() + 3_600_000,
    });
    assert.equal(badUpd.status, 400);
    const afterBad = listAccountsState(rt.cacheDb);
    assert.ok(afterBad.switches.some((s) => s.id === swId), 'original switch must remain intact on 400 validation failure');
    const goodUpd = updateAccountSwitch(rt.cacheDb, {
      id: swId,
      accountId: accId,
      source: 'all',
      effectiveFromMs: Date.now() - 120_000,
      note: 'adjusted',
    });
    assert.equal(goodUpd.switchEntry.id, swId);
    assert.equal(goodUpd.switchEntry.source, 'all');
    assert.equal(goodUpd.switchEntry.note, 'adjusted');

    // P0-1: Stale cached identity snapshot must NOT be auto-bound to unbound account during manual sync
    fs.writeFileSync(
      path.join(tmpDir, 'statusline_probe_cache.json'),
      JSON.stringify({
        email: 'stale-previous@example.com',
        plan_tier: 'Pro',
        capturedAt: Date.now() - 60_000,
      }),
      'utf8'
    );
    const aq = createAutoQuotaManager({
      dataDir: tmpDir,
      readOnly: false,
      platform: 'win32', // disable on-demand PTY so only stale cache exists
      execFileFn: (_cmd, _args, _opts, cb) => {
        cb(null, JSON.stringify({ groups: { gemini: { remaining_pct: 80, reset_in_seconds: 86400 } } }), '');
      },
      fileExistsFn: () => true,
    });
    await aq.syncNow(rt.cacheDb, { defaults: { models: {} }, overrides: {}, remote: { models: {} } }, {
      enabled: true,
      provider: 'agy_cli',
      cliPath: '/fake/agy',
      include5h: false,
      accountMode: 'timeline',
    }, { trigger: 'manual' });
    const accAfterSync = listAccountsState(rt.cacheDb).accounts.find((a) => a.id === accId);
    assert.equal(accAfterSync.externalEmail || '', '', 'stale cached email must never auto-bind onto active account');

    rt.close();
  } finally {
    closeUiState(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit regressions: P0-4 readOnly Companion GET isolation, P1-7 self-stop without deadlock, P2-3 strict Origin check', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-audit-comp-'));
  // Write an already-expired pending proposal file
  const propFile = path.join(tmpDir, 'pending_switch_proposal.json');
  fs.writeFileSync(
    propFile,
    JSON.stringify({ id: 'p-expired', expiresAt: Date.now() - 5000, kind: 'new_email', email: 'x@y.com' }),
    'utf8'
  );
  const rt = createLensRuntime({
    dataDir: tmpDir,
    mode: 'sidecar',
    readOnly: false,
    companionOptions: { canServe: true },
  });
  const reqHttp = (port, method, reqPath, headers = {}, body = null) =>
    new Promise((resolveReq, rejectReq) => {
      const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolveReq({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', rejectReq);
      req.setTimeout(3000, () => req.destroy(new Error('HTTP timeout (deadlock)')));
      if (body != null) req.write(body);
      req.end();
    });

  try {
    // 1. Start read-only Companion; GET /api/accounts/switch-proposals must NOT delete expired file
    await rt.stopCompanion();
    const routes = new Map();
    rt.registerRoutes((m, p, h) => routes.set(`${m} ${p}`, h));
    const stRo = await routes.get('POST /api/companion-web')({ enabled: true, port: 0, readOnly: true });
    assert.equal(stRo.running, true);
    const propRes = await reqHttp(stRo.port, 'GET', '/api/accounts/switch-proposals');
    assert.equal(propRes.status, 200);
    assert.equal(fs.existsSync(propFile), true, 'read-only Companion GET must not delete expired proposal file');

    // 2. Switch to writable Companion and verify P2-3 strict Origin port/scheme check
    const stRw = await routes.get('POST /api/companion-web')({ enabled: true, port: stRo.port, readOnly: false });
    assert.equal(stRw.readOnly, false);
    const badPort = await reqHttp(
      stRw.port,
      'PATCH',
      '/api/ui-state',
      { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${stRw.port + 1}` },
      JSON.stringify({ themeMode: 'dark' })
    );
    assert.equal(badPort.status, 403, 'different-port loopback Origin must be rejected');
    const badScheme = await reqHttp(
      stRw.port,
      'PATCH',
      '/api/ui-state',
      { 'Content-Type': 'application/json', Origin: `https://127.0.0.1:${stRw.port}` },
      JSON.stringify({ themeMode: 'dark' })
    );
    assert.equal(badScheme.status, 403, 'https Origin on plain-http Companion must be rejected');

    // 3. P1-7: Self-stop from inside writable Companion must respond 200 without deadlocking
    const selfStop = await reqHttp(
      stRw.port,
      'POST',
      '/api/companion-web',
      { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${stRw.port}` },
      JSON.stringify({ enabled: false })
    );
    assert.equal(selfStop.status, 200, 'Companion self-stop must finish HTTP response without deadlock');
    assert.equal(JSON.parse(selfStop.text).running, false);
  } finally {
    rt.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit regressions: P1-5 calibrator cache key uses real SQLite columns, P2-1 dateless remote pricing & P2-2/UI cleanup', () => {
  // P1-5: Different uncached_in / total_out on identical timestamps must NOT collide in _calibCycleCache
  const pricingState = {
    defaults: {
      version: 'test-1',
      models: {
        'gemini-4-neon': {
          pool: 'gemini',
          rates: [{ effective_from: '2025-01-01', input_per_1m: 3.0, cache_read_per_1m: 0.3, output_per_1m: 15.0 }],
        },
      },
    },
    defaultAnchors: { gemini: 'gemini-4-neon' },
    overrides: {},
    remote: { cacheVersion: 2, fetchedAt: null, models: {} },
  };
  const ts = Date.UTC(2026, 5, 1, 12, 0, 0);
  const c1 = calibrateQuotaCycle({
    pool: 'gemini',
    windowType: '7d',
    pricingState,
    rawSegments: [],
    tailTurns: [{ canonical_model_id: 'gemini-4-neon', completed_at_ms: ts, uncached_in: 1_000_000, cache_read: 0, cache_create: 0, total_out: 0 }],
    fallbackPooled: { sumC: 0, sumDeltaU: 0 },
  });
  const c2 = calibrateQuotaCycle({
    pool: 'gemini',
    windowType: '7d',
    pricingState,
    rawSegments: [],
    tailTurns: [{ canonical_model_id: 'gemini-4-neon', completed_at_ms: ts, uncached_in: 2_000_000, cache_read: 0, cache_create: 0, total_out: 0 }],
    fallbackPooled: { sumC: 0, sumDeltaU: 0 },
  });
  assert.equal(c1.activeMeta.tailRawUsd, 3);
  assert.equal(c2.activeMeta.tailRawUsd, 6, 'calibrator cache must distinguish uncached_in changes ($3 vs $6)');

  // P2-1: Dateless remote pricing resolves per UTC day without locking to first query day, and respects in-place overrides
  const legacyPricing = {
    defaults: {
      models: {
        'custom-m': {
          pool: '3p',
          rates: [{ effective_from: '2025-01-01', input_per_1m: 4.0, output_per_1m: 8.0 }],
        },
      },
    },
    overrides: {},
    remote: { cacheVersion: 1, fetchedAt: null, models: { 'custom-m': { input_per_1m: 8.0, output_per_1m: 16.0 } } },
  };
  const day1 = Date.UTC(2026, 6, 1, 10, 0, 0);
  const day2 = Date.UTC(2026, 6, 2, 10, 0, 0);
  assert.equal(resolveRate('custom-m', day1, legacyPricing).input_per_1m, 8.0);
  assert.equal(resolveRate('custom-m', day2, legacyPricing).input_per_1m, 8.0);
  legacyPricing.overrides['custom-m'] = { input_per_1m: 12.0, output_per_1m: 24.0 };
  assert.equal(resolveRate('custom-m', day2, legacyPricing).input_per_1m, 12.0);

  // P2-2 & UI cleanup: theme_boot.js in WEB_MODULE_FILES + index.html cache-bust, and Switch Account popover omits G XX%
  assert.ok(WEB_MODULE_FILES.includes('theme_boot.js'));
  const idxHtml = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  assert.ok(injectAssetCacheBust(idxHtml, 'abc123').includes('./modules/theme_boot.js?v=abc123'));
  const appSrc = fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8');
  assert.equal(appSrc.includes('acc-target-headroom'), false, 'Switch Account popover must not render G XX% headroom badge');
});

test('round-2 audit regressions: cached PTY probe bind guard, first /api/config legacy mirror, same-count rate cache key, readOnly auto-quota status', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-audit-r2-'));
  try {
    // R2-P1-1: First POST /api/config expanding 1 module on legacy settings.json preserves defaultRange/defaultAccountId/other expanded
    fs.writeFileSync(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        defaultRange: '30d',
        defaultAccountId: 'acc_keep',
        expanded: { 'live-context': false, 'quota-budget': true, 'model-cost': true },
      }),
      'utf8'
    );
    let cliExecCount = 0;
    const rt = createLensRuntime({
      dataDir: tmpDir,
      mode: 'sidecar',
      readOnly: false,
      autoQuotaOptions: {
        execFileFn: (_cmd, _args, _opts, cb) => {
          cliExecCount += 1;
          cb(null, 'agy 1.0.0', '');
        },
        fileExistsFn: () => true,
      },
    });
    const routes = new Map();
    rt.registerRoutes((m, p, h) => routes.set(`${m} ${p}`, h));

    await routes.get('POST /api/config')({ expanded: { 'model-cost': false } });
    const uiAfterFirstCfg = await routes.get('GET /api/ui-state')({});
    assert.equal(uiAfterFirstCfg.analyticsRange, '30d', 'first config mirror must preserve legacy defaultRange');
    assert.equal(uiAfterFirstCfg.selectedAccountFilter, 'acc_keep', 'first config mirror must preserve legacy defaultAccountId');
    assert.equal(uiAfterFirstCfg.collapsedSections['live-context'], true);
    assert.equal(uiAfterFirstCfg.collapsedSections['quota-budget'], false);
    assert.equal(uiAfterFirstCfg.collapsedSections['model-cost'], true);

    // R2-P1-9: Request-level readOnly GET /api/auto-quota/status must NOT exec CLI or write auto_quota_state.json
    await routes.get('POST /api/config')({ autoQuota: { enabled: true, cliPath: '/fake/agy' } });
    const aqStatePath = path.join(tmpDir, 'auto_quota_state.json');
    if (fs.existsSync(aqStatePath)) fs.rmSync(aqStatePath, { force: true });
    cliExecCount = 0;
    await routes.get('GET /api/auto-quota/status')({ forceProbe: 'true' }, { companion: true, readOnly: true });
    assert.equal(cliExecCount, 0, 'read-only Companion GET /api/auto-quota/status must not execute CLI probe');
    assert.equal(fs.existsSync(aqStatePath), false, 'read-only GET /api/auto-quota/status must not write state file');

    // R2-P0-1: 30s-old PTY cache hit (cached: true) must NOT bind old email/tier onto default account
    fs.writeFileSync(
      path.join(tmpDir, 'statusline_probe_cache.json'),
      JSON.stringify({
        schemaVersion: 1,
        capturedAt: Date.now() - 30_000,
        email: 'cached-old@example.com',
        plan_tier: 'Pro',
        quota: [{ pool: 'gemini', windowType: '7d', remainingPct: 80, resetAt: Date.now() + 86_400_000 }],
      }),
      'utf8'
    );
    let ptyCalls = 0;
    const aq = createAutoQuotaManager({
      dataDir: tmpDir,
      readOnly: false,
      platform: 'linux',
      ptyRunnerFn: async () => {
        ptyCalls += 1;
        return { ok: false, code: 'should_not_run' };
      },
      execFileFn: (_c, _a, _o, cb) => cb(new Error('should_not_exec')),
      fileExistsFn: () => true,
    });
    await aq.syncNow(
      rt.cacheDb,
      { defaults: { models: {} }, overrides: {}, remote: { models: {} } },
      {
        enabled: true,
        provider: 'agy_cli_statusline_probe',
        cliPath: '/fake/agy',
        include5h: false,
        accountMode: 'fixed',
        accountId: 'default',
      },
      { trigger: 'auto' }
    );
    assert.equal(ptyCalls, 0);
    const defAcc = listAccountsState(rt.cacheDb).accounts.find((a) => a.id === 'default');
    assert.equal(defAcc.externalEmail || '', '', 'cached PTY probe must never auto-bind email onto account');
    assert.equal(defAcc.tier || 'unknown', 'unknown', 'cached PTY probe must never auto-write tier onto account');

    // R2-P1-4: Calibrator cache distinguishes same-model-count remote pricing rate changes
    const ts = Date.UTC(2026, 6, 10, 12, 0, 0);
    const makePs = (rate) => ({
      defaults: { version: 'v1', models: {} },
      defaultAnchors: { '3p': 'm1' },
      overrides: {},
      remote: { cacheVersion: 1, fetchedAt: null, models: { m1: { input_per_1m: rate, output_per_1m: rate } } },
    });
    const turn = [{ canonical_model_id: 'm1', completed_at_ms: ts, uncached_in: 2_000_000, cache_read: 0, cache_create: 0, total_out: 0 }];
    const r8 = calibrateQuotaCycle({ pool: '3p', windowType: '7d', pricingState: makePs(8), rawSegments: [], tailTurns: turn, fallbackPooled: { sumC: 0, sumDeltaU: 0 } });
    const r12 = calibrateQuotaCycle({ pool: '3p', windowType: '7d', pricingState: makePs(12), rawSegments: [], tailTurns: turn, fallbackPooled: { sumC: 0, sumDeltaU: 0 } });
    assert.equal(r8.activeMeta.tailRawUsd, 16);
    assert.equal(r12.activeMeta.tailRawUsd, 24);

    // R3-P1-1: First POST /api/config changing defaultRange on legacy settings.json must bump revs.uiState
    const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-audit-r3-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir2, 'settings.json'),
        JSON.stringify({ defaultRange: '30d', defaultAccountId: 'all' }),
        'utf8'
      );
      const rt2 = createLensRuntime({ dataDir: tmpDir2, mode: 'sidecar', readOnly: false });
      const r2 = new Map();
      rt2.registerRoutes((m, p, h) => r2.set(`${m} ${p}`, h));
      const h0 = await r2.get('GET /api/health')({});
      await r2.get('POST /api/config')({ defaultRange: 'today' });
      const h1 = await r2.get('GET /api/health')({});
      assert.ok(h1.revs.uiState > h0.revs.uiState, 'first config mirror must bump revs.uiState for peer tabs');
      rt2.close();

      // R3-P1-2: Active lock dir prevents unlocked overwrite on timeout
      const lockDir = path.join(tmpDir2, 'ui_state.json.lock');
      fs.mkdirSync(lockDir);
      const beforeText = fs.readFileSync(path.join(tmpDir2, 'ui_state.json'), 'utf8');
      patchUiState(tmpDir2, { themeMode: 'dark' }, { debounceMs: 5000 });
      const flushedWhileLocked = flushUiState(tmpDir2);
      assert.equal(flushedWhileLocked, false, 'flushUiState must skip write when cross-process lock cannot be acquired');
      assert.equal(fs.readFileSync(path.join(tmpDir2, 'ui_state.json'), 'utf8'), beforeText);
      fs.rmdirSync(lockDir);
      const flushedAfterUnlock = flushUiState(tmpDir2);
      assert.equal(flushedAfterUnlock, true);
      assert.equal(getUiState(tmpDir2).themeMode, 'dark');
    } finally {
      closeUiState(tmpDir2);
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }

    // R3-P0-2 & R3-P1-3: GNU script pidFile wrapper + dedicated mini stale slot
    const gnuArgs = buildScriptPtyCommandArgs({
      cliPath: '/usr/bin/agy',
      settingsJson: '/tmp/s.json',
      isGnu: true,
      pidFile: '/tmp/cli.pid',
    });
    assert.ok(gnuArgs.some((a) => a.includes('/tmp/cli.pid') && a.includes('exec ')));
    const miniSrc = fs.readFileSync(path.join(WEB_DIR, 'modules', 'mini_ui.js'), 'utf8');
    assert.ok(miniSrc.includes('data-mini-stale-slot="1"'));

    rt.close();
  } finally {
    closeUiState(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('manual Mini mode auto-expands to Standard locally when widened across threshold, without writing global ui_state', async () => {
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const moduleFiles = [
    'i18n.js',
    'format.js',
    'api_client.js',
    'observatory.js',
    'quota_ui.js',
    'analytics_ui.js',
    'mini_ui.js',
    'settings_ui.js',
  ];

  const root = makeElement('html');
  const body = makeElement('body');
  const byId = new Map();
  for (const id of ids) byId.set(id, makeElement('div', id));
  const winListeners = new Map();
  let uiPatchCount = 0;

  const ctx = {
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Intl,
    structuredClone,
    __AGY_LENS_EMBEDDED__: true,
    __AGY_LENS_ASSET_SIG__: 'sig-v1',
    location: { search: '', href: 'http://127.0.0.1:9999/', pathname: '/', reload: () => {} },
    innerWidth: 290,
    innerHeight: 800,
    devicePixelRatio: 2,
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ color: 'rgb(20, 21, 23)' }),
    addEventListener: (ev, fn) => {
      const list = winListeners.get(ev) || [];
      list.push(fn);
      winListeners.set(ev, list);
    },
    removeEventListener: () => {},
    fetch: async (rawUrl, opts = {}) => {
      const u = String(rawUrl || '');
      const method = String(opts?.method || 'GET').toUpperCase();
      if (u.includes('/api/ui-state') && method === 'PATCH') {
        uiPatchCount += 1;
      }
      let payload = {};
      if (u.includes('/api/config')) {
        payload = {
          version: '1.15.1',
          bootId: 'boot-1',
          revs: { config: 0, uiState: 0, accounts: 0, data: 0 },
          config: { defaultAccountId: 'all', defaultRange: 'today' },
        };
      } else if (u.includes('/api/ui-state')) {
        payload = {
          viewMode: 'mini',
          autoMiniEnabled: true,
          autoMiniBelowPx: 310,
          autoExpandEnabled: true,
          autoExpandAbovePx: 320,
          autoRailBelowPx: 210,
        };
      } else if (u.includes('/api/accounts')) {
        payload = {
          multiAccountActive: false,
          accounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }],
          activeAccounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }],
          activeBySource: { cli: 'default', desktop: 'default' },
        };
      } else if (u.includes('/api/health')) {
        payload = { ok: true, assetSig: 'sig-v1', bootId: 'boot-1', revs: { config: 0, uiState: 0, accounts: 0, data: 0 } };
      }
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    },
    document: {
      documentElement: root,
      body,
      visibilityState: 'visible',
      hidden: false,
      activeElement: body,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeElement(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;

  vm.createContext(ctx);
  for (const name of moduleFiles) {
    const src = fs.readFileSync(path.join(WEB_DIR, 'modules', name), 'utf8');
    vm.runInContext(src, ctx, { filename: name });
  }
  const appSrc = fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8');
  vm.runInContext(appSrc, ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 40));

  const fireResize = (w) => {
    ctx.innerWidth = w;
    for (const fn of winListeners.get('resize') || []) fn();
  };

  assert.equal(root.dataset.viewMode, 'mini', 'should boot into manual Mini mode at 290px');
  fireResize(340);
  assert.equal(root.dataset.viewMode, 'standard', 'widening across 320px from manual Mini must auto-expand locally');
  assert.equal(uiPatchCount, 0, 'auto-expand on resize must not overwrite shared global ui_state');

  fireResize(300);
  assert.equal(root.dataset.viewMode, 'mini', 'shrinking back <= 310px must auto-collapse back to Mini');

  fireResize(345);
  assert.equal(root.dataset.viewMode, 'standard', 'widening >= 320px again must auto-expand to Standard');
  assert.equal(uiPatchCount, 0, 'repeated resize cycles must never emit PATCH /api/ui-state');

  // Settings account list CSS invariants: fixed aligned reset column + progressive hiding (bar -> reset -> name)
  const css = fs.readFileSync(path.join(WEB_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.acc-mini-quota\s*\{[^}]*grid-template-columns:\s*32px 32px 68px;/);
  assert.match(css, /@media \(max-width: 385px\)\s*\{[\s\S]*?\.acc-mini-bar\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /@media \(max-width: 335px\)\s*\{[\s\S]*?\.acc-mini-reset\s*\{\s*display:\s*none;\s*\}/);
});

test('overlapping collapse/expand thresholds (340/320 -> 340) and 15s stale lock reclaim guard', async () => {
  // 1. Overlapping thresholds: collapse=340, expand=320 (clamped to 340)
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const moduleFiles = [
    'i18n.js',
    'format.js',
    'api_client.js',
    'observatory.js',
    'quota_ui.js',
    'analytics_ui.js',
    'mini_ui.js',
    'settings_ui.js',
  ];
  const root = makeElement('html');
  const body = makeElement('body');
  const byId = new Map();
  for (const id of ids) byId.set(id, makeElement('div', id));
  const winListeners = new Map();
  const ctx = {
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Intl,
    structuredClone,
    __AGY_LENS_EMBEDDED__: true,
    __AGY_LENS_ASSET_SIG__: 'sig-v1',
    location: { search: '', href: 'http://127.0.0.1:9999/', pathname: '/', reload: () => {} },
    innerWidth: 339,
    innerHeight: 800,
    devicePixelRatio: 2,
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ color: 'rgb(20, 21, 23)' }),
    addEventListener: (ev, fn) => {
      const list = winListeners.get(ev) || [];
      list.push(fn);
      winListeners.set(ev, list);
    },
    removeEventListener: () => {},
    fetch: async (rawUrl) => {
      const u = String(rawUrl || '');
      let payload = {};
      if (u.includes('/api/config')) {
        payload = { version: '1.15.1', bootId: 'boot-1', revs: { config: 0, uiState: 0, accounts: 0, data: 0 }, config: { defaultAccountId: 'all', defaultRange: 'today' } };
      } else if (u.includes('/api/ui-state')) {
        payload = { viewMode: 'mini', autoMiniEnabled: true, autoMiniBelowPx: 340, autoExpandEnabled: true, autoExpandAbovePx: 320, autoRailBelowPx: 210 };
      } else if (u.includes('/api/accounts')) {
        payload = { multiAccountActive: false, accounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }], activeAccounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }], activeBySource: { cli: 'default', desktop: 'default' } };
      } else if (u.includes('/api/health')) {
        payload = { ok: true, assetSig: 'sig-v1', bootId: 'boot-1', revs: { config: 0, uiState: 0, accounts: 0, data: 0 } };
      }
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    },
    document: {
      documentElement: root,
      body,
      visibilityState: 'visible',
      hidden: false,
      activeElement: body,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeElement(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const name of moduleFiles) {
    vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'modules', name), 'utf8'), ctx, { filename: name });
  }
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 40));

  const fireResize = (w) => {
    ctx.innerWidth = w;
    for (const fn of winListeners.get('resize') || []) fn();
  };
  assert.equal(root.dataset.viewMode, 'mini');
  fireResize(340);
  assert.equal(root.dataset.viewMode, 'standard', 'growing 339 -> 340 at shared 340px boundary must expand');
  fireResize(340);
  assert.equal(root.dataset.viewMode, 'standard', 'repeated 340px resize at shared boundary must preserve Standard');
  fireResize(341);
  assert.equal(root.dataset.viewMode, 'standard');
  fireResize(340);
  assert.equal(root.dataset.viewMode, 'mini', 'shrinking 341 -> 340 at shared 340px boundary must collapse');
  fireResize(340);
  assert.equal(root.dataset.viewMode, 'mini', 'repeated 340px resize while Mini must preserve Mini');
  fireResize(341);
  assert.equal(root.dataset.viewMode, 'standard', 'growing 340 -> 341 out of shared boundary must expand');

  // 2. Stale lock reclaim threshold is 15s (8s dead lock NOT reclaimed, 20s dead lock IS reclaimed, 20s live lock NOT reclaimed)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-lock-15s-'));
  try {
    const lockDir = path.join(tmpDir, 'ui_state.json.lock');
    const ownerFile = path.join(lockDir, 'owner.json');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: 999999, token: 'dead-8s' }), 'utf8');
    const t8s = new Date(Date.now() - 8000);
    fs.utimesSync(lockDir, t8s, t8s);
    patchUiState(tmpDir, { themeMode: 'dark' }, { debounceMs: 5000 });
    assert.equal(flushUiState(tmpDir), false, '8s dead-owner lock must NOT be reclaimed before 15s threshold');

    const t20s = new Date(Date.now() - 20_000);
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token: 'live-20s' }), 'utf8');
    fs.utimesSync(lockDir, t20s, t20s);
    assert.equal(flushUiState(tmpDir), false, '20s live-owner lock must NEVER be reclaimed');

    fs.writeFileSync(ownerFile, JSON.stringify({ pid: 999999, token: 'dead-20s' }), 'utf8');
    fs.utimesSync(lockDir, t20s, t20s);
    assert.equal(flushUiState(tmpDir), true, '20s dead-owner lock must be reclaimed cleanly');
    assert.equal(getUiState(tmpDir).themeMode, 'dark');
  } finally {
    closeUiState(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('performance regressions: non-blocking ui_state lock, single-flight CLI probe, cooldown short-circuit, single refresh on visibilitychange', async () => {
  // 1. ui_state lock contention must yield immediately without blocking event loop (<50ms, not 1000ms)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-perf-lock-'));
  try {
    const lockDir = path.join(tmpDir, 'ui_state.json.lock');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live-peer' }), 'utf8');
    patchUiState(tmpDir, { themeMode: 'light' }, { debounceMs: 5000 });
    const t0 = Date.now();
    const ok = flushUiState(tmpDir);
    const elapsed = Date.now() - t0;
    assert.equal(ok, false);
    assert.ok(elapsed < 100, `active lock contention must yield immediately without blocking event loop (took ${elapsed}ms)`);
  } finally {
    closeUiState(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Concurrent cold getStatus() calls share a single in-flight CLI --version probe
  const tmpAq = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-perf-aq-'));
  try {
    const rt = createLensRuntime({ dataDir: tmpAq, mode: 'sidecar', readOnly: false });
    let probeCalls = 0;
    const aq = createAutoQuotaManager({
      dataDir: tmpAq,
      readOnly: false,
      fileExistsFn: () => true,
      execFileFn: async () => {
        probeCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { stdout: 'agy 1.2.3\n', stderr: '' };
      },
    });
    const cfg = { enabled: true, cliPath: '/fake/agy', intervalMinutes: 60, minTurns: 5, minSpendUsd: 0.5 };
    const pricing = { defaults: { version: 'v1', models: {} }, overrides: {}, remote: { models: {} } };
    const results = await Promise.all(Array.from({ length: 8 }, () => aq.getStatus(rt.cacheDb, pricing, cfg)));
    assert.equal(results.length, 8);
    assert.equal(probeCalls, 1, '8 concurrent cold getStatus calls must share a single in-flight CLI probe');
    rt.close();
  } finally {
    fs.rmSync(tmpAq, { recursive: true, force: true });
  }

  // 3. visibilitychange with bumped revs.data must trigger exactly ONE refresh cycle (no double fetch)
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const moduleFiles = [
    'i18n.js',
    'format.js',
    'api_client.js',
    'observatory.js',
    'quota_ui.js',
    'analytics_ui.js',
    'mini_ui.js',
    'settings_ui.js',
  ];
  const root = makeElement('html');
  const body = makeElement('body');
  const byId = new Map();
  for (const id of ids) byId.set(id, makeElement('div', id));
  const docListeners = new Map();
  let dataRev = 0;
  const fetchCounts = new Map();

  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Intl,
    structuredClone,
    __AGY_LENS_EMBEDDED__: true,
    __AGY_LENS_ASSET_SIG__: 'sig-v1',
    location: { search: '', href: 'http://127.0.0.1:9999/', pathname: '/', reload: () => {} },
    innerWidth: 290,
    innerHeight: 800,
    devicePixelRatio: 2,
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ color: 'rgb(20, 21, 23)' }),
    addEventListener: () => {},
    removeEventListener: () => {},
    fetch: async (rawUrl) => {
      const u = '/' + String(rawUrl || '').replace(/^https?:\/\/[^/]+/, '').replace(/^(?:\.\/|\/)+/, '').split('?')[0];
      fetchCounts.set(u, (fetchCounts.get(u) || 0) + 1);
      let payload = {};
      if (u.includes('/api/config')) {
        payload = { version: '1.15.1', bootId: 'boot-1', revs: { config: 0, uiState: 0, accounts: 0, data: dataRev }, config: { defaultAccountId: 'all', defaultRange: 'today' } };
      } else if (u.includes('/api/ui-state')) {
        payload = { viewMode: 'mini', autoMiniEnabled: true, autoMiniBelowPx: 310, autoExpandEnabled: true, autoExpandAbovePx: 320 };
      } else if (u.includes('/api/accounts/switch-proposals')) {
        payload = { proposal: null, notice: null, detectorState: 'NORMAL' };
      } else if (u.includes('/api/accounts')) {
        payload = { multiAccountActive: false, accounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }], activeAccounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }], activeBySource: { cli: 'default', desktop: 'default' } };
      } else if (u.includes('/api/health')) {
        payload = { ok: true, assetSig: 'sig-v1', bootId: 'boot-1', revs: { config: 0, uiState: 0, accounts: 0, data: dataRev } };
      } else if (u.includes('/api/mini-summary')) {
        payload = { ok: true, stats: {} };
      } else if (u.includes('/api/quota/anchors')) {
        payload = { summaries: [], multiAccountActive: false };
      } else if (u.includes('/api/session')) {
        payload = { ok: true };
      }
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    },
    document: {
      documentElement: root,
      body,
      visibilityState: 'visible',
      hidden: false,
      activeElement: body,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeElement(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => {
        const list = docListeners.get(ev) || [];
        list.push(fn);
        docListeners.set(ev, list);
      },
      removeEventListener: () => {},
    },
    navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const name of moduleFiles) {
    vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'modules', name), 'utf8'), ctx, { filename: name });
  }
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 60));

  // Clear counts after boot, bump server dataRev, trigger visibilitychange
  fetchCounts.clear();
  dataRev = 1;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(fetchCounts.get('/api/health'), 1, 'visibilitychange must send exactly one /api/health sync');
  assert.equal(fetchCounts.get('/api/mini-summary'), 1, 'visibilitychange with dataRev bump must run exactly one refresh cycle');
  assert.equal(fetchCounts.get('/api/quota/anchors'), 1, 'visibilitychange must not double-fetch /api/quota/anchors');

  // 4. Async PATCH /api/ui-state under brief 150ms peer lock: 10ms timer stays unblocked AND write survives immediate closeUiState()
  const tmpBrief = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-perf-brieflock-'));
  try {
    const rtBrief = createLensRuntime({ dataDir: tmpBrief, mode: 'sidecar', readOnly: false });
    const rBrief = new Map();
    rtBrief.registerRoutes((m, p, h) => rBrief.set(`${m} ${p}`, h));
    await rBrief.get('PATCH /api/ui-state')({ themeMode: 'light' });

    const lockDir = path.join(tmpBrief, 'ui_state.json.lock');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'brief-peer' }), 'utf8');
    setTimeout(() => {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }, 120);

    let timerLatency = -1;
    const tStart = Date.now();
    const timerP = new Promise((resolveTimer) => {
      setTimeout(() => {
        timerLatency = Date.now() - tStart;
        resolveTimer();
      }, 10);
    });
    const patched = await rBrief.get('PATCH /api/ui-state')({ themeMode: 'dark' });
    await timerP;
    rtBrief.close();

    assert.equal(patched.themeMode, 'dark');
    assert.ok(timerLatency >= 0 && timerLatency < 80, `event loop must stay unblocked during brief lock wait (10ms timer took ${timerLatency}ms)`);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpBrief, 'ui_state.json'), 'utf8'));
    assert.equal(persisted.themeMode, 'dark', 'PATCH must be durably on disk before returning so immediate shutdown never loses it');

    // Persistent lock (>600ms) must return 503 instead of falsely returning 200
    const rt503 = createLensRuntime({ dataDir: tmpBrief, mode: 'sidecar', readOnly: false });
    const r503 = new Map();
    rt503.registerRoutes((m, p, h) => r503.set(`${m} ${p}`, h));
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'stuck-peer' }), 'utf8');
    const busyRes = await r503.get('PATCH /api/ui-state')({ themeMode: 'light', analyticsRange: 'today' });
    assert.equal(busyRes.status, 503, 'PATCH /api/ui-state must return 503 if lock persists past wait budget');
    fs.rmSync(lockDir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 80));
    const afterUnlockDisk = JSON.parse(fs.readFileSync(path.join(tmpBrief, 'ui_state.json'), 'utf8'));
    assert.equal(afterUnlockDisk.themeMode, 'dark', '503-rejected PATCH must never apply later via phantom background retry');
    rt503.close();
  } finally {
    closeUiState(tmpBrief);
    fs.rmSync(tmpBrief, { recursive: true, force: true });
  }

  // 5. Auto-Quota activity cache must invalidate on same-connection in-place UPDATE turns
  const tmpUpd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-perf-inplace-'));
  try {
    const rtUpd = createLensRuntime({ dataDir: tmpUpd, mode: 'sidecar', readOnly: false });
    const now = Date.now();
    rtUpd.cacheDb.prepare(
      `INSERT INTO turns (conversation_id, source, step_idx, canonical_model_id, raw_model_id, pool, created_at_ms, completed_at_ms, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
       VALUES ('conv-upd', 'cli', 1, 'expensive-m', 'expensive-m', 'gemini', ?, ?, 1000000, 0, 0, 0, 0, 0)`
    ).run(now - 5000, now - 4000);
    const pricing = {
      defaults: {
        version: 'v1',
        models: {
          'expensive-m': {
            pool: 'gemini',
            rates: [{ effective_from: '2026-01-01', input_per_1m: 1.0, output_per_1m: 1.0, cache_read_per_1m: 0.1 }],
          },
          'cheap-m': {
            pool: 'gemini',
            rates: [{ effective_from: '2026-01-01', input_per_1m: 0.1, output_per_1m: 0.1, cache_read_per_1m: 0.01 }],
          },
        },
      },
      overrides: {},
      remote: { models: {} },
    };
    const cfg = { enabled: true, intervalMinutes: 60, minTurns: 1, minSpendUsd: 0.5 };
    const aq = createAutoQuotaManager({ dataDir: tmpUpd, readOnly: true });
    const g1 = (await aq.getStatus(rtUpd.cacheDb, pricing, cfg, { readOnly: true })).gate;
    assert.equal(g1.newTurns, 1);
    assert.equal(g1.newSpendUsd, 1);
    assert.equal(g1.eligible, true);

    // Same-connection in-place UPDATE (model backfill: row count, rowid, max_ts all unchanged!)
    rtUpd.cacheDb.prepare(`UPDATE turns SET canonical_model_id = 'cheap-m', raw_model_id = 'cheap-m' WHERE conversation_id = 'conv-upd'`).run();
    const g2 = (await aq.getStatus(rtUpd.cacheDb, pricing, cfg, { readOnly: true })).gate;
    assert.equal(g2.newSpendUsd, 0.1, 'same-connection in-place UPDATE turns must invalidate activity cache');
    assert.equal(g2.eligible, false);
    rtUpd.close();
  } finally {
    fs.rmSync(tmpUpd, { recursive: true, force: true });
  }

  // 6. bootId restart (data rev 7 -> 0) resets data cursor cleanly on first sync; subsequent heartbeat hits /api/health only
  const rootB = makeElement('html');
  const bodyB = makeElement('body');
  const byIdB = new Map();
  for (const id of ids) byIdB.set(id, makeElement('div', id));
  const intervalsB = [];
  let curBoot = 'boot-old';
  let curDataRev = 7;
  const countsB = new Map();
  const ctxB = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      intervalsB.push({ fn, ms });
      return intervalsB.length;
    },
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Intl,
    structuredClone,
    __AGY_LENS_EMBEDDED__: true,
    __AGY_LENS_ASSET_SIG__: 'sig-v1',
    location: { search: '', href: 'http://127.0.0.1:9999/', pathname: '/', reload: () => {} },
    innerWidth: 290,
    innerHeight: 800,
    devicePixelRatio: 2,
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ color: 'rgb(20, 21, 23)' }),
    addEventListener: () => {},
    removeEventListener: () => {},
    fetch: async (rawUrl) => {
      const u = '/' + String(rawUrl || '').replace(/^https?:\/\/[^/]+/, '').replace(/^(?:\.\/|\/)+/, '').split('?')[0];
      countsB.set(u, (countsB.get(u) || 0) + 1);
      let payload = {};
      if (u.includes('/api/config')) {
        payload = { version: '1.15.1', bootId: curBoot, revs: { config: 0, uiState: 0, accounts: 0, data: curDataRev }, config: { defaultAccountId: 'all', defaultRange: 'today' } };
      } else if (u.includes('/api/ui-state')) {
        payload = { viewMode: 'mini', autoMiniEnabled: true, autoMiniBelowPx: 310, autoExpandEnabled: true, autoExpandAbovePx: 320 };
      } else if (u.includes('/api/accounts/switch-proposals')) {
        payload = { proposal: null, notice: null, detectorState: 'NORMAL' };
      } else if (u.includes('/api/accounts')) {
        payload = { multiAccountActive: false, accounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }], activeAccounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }], activeBySource: { cli: 'default', desktop: 'default' } };
      } else if (u.includes('/api/health')) {
        payload = { ok: true, assetSig: 'sig-v1', bootId: curBoot, revs: { config: 0, uiState: 0, accounts: 0, data: curDataRev } };
      } else if (u.includes('/api/mini-summary')) {
        payload = { ok: true, stats: {}, dataRev: curDataRev };
      } else if (u.includes('/api/quota/anchors')) {
        payload = { summaries: [], multiAccountActive: false, dataRev: curDataRev };
      } else if (u.includes('/api/session')) {
        payload = { ok: true, dataRev: curDataRev };
      }
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    },
    document: {
      documentElement: rootB,
      body: bodyB,
      visibilityState: 'visible',
      hidden: false,
      activeElement: bodyB,
      getElementById: (id) => byIdB.get(id) || null,
      createElement: (tag) => makeElement(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
  };
  ctxB.window = ctxB;
  ctxB.self = ctxB;
  ctxB.globalThis = ctxB;
  vm.createContext(ctxB);
  for (const name of moduleFiles) {
    vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'modules', name), 'utf8'), ctxB, { filename: name });
  }
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8'), ctxB, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 60));

  const hb = intervalsB.find((x) => x.ms === 5000);
  assert.ok(hb, '5s heartbeat interval must be registered');

  // Simulate server restart: boot-old (data: 7) -> boot-new (data: 0)
  curBoot = 'boot-new';
  curDataRev = 0;
  await new Promise((r) => setTimeout(r, 400));
  countsB.clear();
  hb.fn();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(countsB.get('/api/mini-summary'), 1, 'first heartbeat after bootId restart must resync data once');

  // Next heartbeat on same boot-new (data: 0) must ONLY call /api/health (zero resync loop!)
  await new Promise((r) => setTimeout(r, 400));
  countsB.clear();
  hb.fn();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(countsB.get('/api/health'), 1, 'subsequent heartbeat must call /api/health');
  assert.equal(countsB.get('/api/mini-summary'), undefined, 'subsequent heartbeat after bootId restart must NOT re-trigger full sync');
  assert.equal(countsB.get('/api/quota/anchors'), undefined, 'subsequent heartbeat after bootId restart must NOT re-fetch quota');
});

test('dot audit regressions: cached PTY A->B isolation, cross-runtime SQLite revs, same-count override cache, manual ratio bottleneck, window=5h invariance, no-fallback auth/empty, NULL index split', async () => {
  // 1. Cached PTY from A must never write anchors onto active timeline B; fresh B probe writes cleanly
  const tmpPty = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot-pty-'));
  try {
    const rt = createLensRuntime({ dataDir: tmpPty, mode: 'sidecar', readOnly: false });
    const now = Date.now();
    const { updateAccount, createAccount } = await import('../sidecars/lens_panel/lib/accounts.mjs');
    updateAccount(rt.cacheDb, { id: 'default', name: 'A', externalEmail: 'a@example.com', tier: 'pro' }, now - 600_000);
    const accB = createAccount(rt.cacheDb, { name: 'B', externalEmail: 'b@example.com', tier: 'pro' }, now - 500_000).account;
    addAccountSwitch(rt.cacheDb, { accountId: accB.id, source: 'cli', effectiveFromMs: now - 360_000 });
    fs.writeFileSync(
      path.join(tmpPty, 'statusline_probe_cache.json'),
      JSON.stringify({
        email: 'a@example.com',
        plan_tier: 'Pro',
        quota: [{ pool: 'gemini', windowType: '7d', remainingPct: 43.21, resetAt: now + 86_400_000 }],
        capturedAt: now - 30_000,
      }),
      'utf8'
    );
    const aq = createAutoQuotaManager({
      dataDir: tmpPty,
      readOnly: false,
      platform: 'linux',
      ptyRunnerFn: async () => ({
        ok: true,
        stdout: JSON.stringify({
          conversation_id: '',
          email: 'b@example.com',
          plan_tier: 'Google AI Pro',
          quota: { 'gemini-weekly': { remaining_fraction: 0.885, reset_in_seconds: 86400 } },
        }),
      }),
      execFileFn: async () => { throw new Error('should_not_exec'); },
      fileExistsFn: () => true,
    });
    const autoCfg = { enabled: true, provider: 'agy_cli_statusline_probe', cliPath: '/fake/agy', include5h: false, accountMode: 'timeline' };
    const pricing = { defaults: { version: 'v1', models: {} }, overrides: {}, remote: { models: {} } };
    const rCached = await aq.syncNow(rt.cacheDb, pricing, autoCfg, { trigger: 'auto' });
    assert.equal(rCached.code, 'pending_switch', 'cached PTY from A on active B must pause instead of writing to B');
    const anchorsAfterCached = rt.cacheDb.prepare('SELECT * FROM quota_anchors').all();
    assert.equal(anchorsAfterCached.length, 0, 'zero anchors may be written from cached A snapshot');

    // Positive control: manual fresh PTY for B writes cleanly onto B
    const rFresh = await aq.syncNow(rt.cacheDb, pricing, autoCfg, { trigger: 'manual' });
    assert.equal(rFresh.code, 'synced');
    const anchorsAfterFresh = rt.cacheDb.prepare('SELECT account_id, remaining_pct FROM quota_anchors').all();
    assert.equal(anchorsAfterFresh.length, 1);
    assert.equal(anchorsAfterFresh[0].account_id, accB.id);
    assert.equal(anchorsAfterFresh[0].remaining_pct, 88.5);
    rt.close();
  } finally {
    fs.rmSync(tmpPty, { recursive: true, force: true });
  }

  // 2. Cross-runtime SQLite account creation bumps peer /api/health accounts & data revs + same-count pricing override invalidates cache
  const tmpCross = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot-cross-'));
  try {
    const rtA = createLensRuntime({ dataDir: tmpCross, mode: 'sidecar', readOnly: false });
    const rtB = createLensRuntime({ dataDir: tmpCross, mode: 'sidecar', readOnly: false });
    const rA = new Map();
    const rB = new Map();
    rtA.registerRoutes((m, p, h) => rA.set(`${m} ${p}`, h));
    rtB.registerRoutes((m, p, h) => rB.set(`${m} ${p}`, h));

    const hBefore = (await rA.get('GET /api/health')({})).revs;
    await rB.get('POST /api/accounts')({ name: 'Second' });
    const hAfter = (await rA.get('GET /api/health')({})).revs;
    assert.ok(hAfter.accounts > hBefore.accounts, 'peer /api/health must bump accounts rev on external DB write');
    assert.ok(hAfter.data > hBefore.data, 'peer /api/health must bump data rev on external DB write');

    // Same-count pricing override ($2 -> $8) must invalidate cached /api/analytics in peer runtime
    const now = Date.now();
    rtA.cacheDb.prepare(
      `INSERT INTO turns (conversation_id, source, step_idx, canonical_model_id, raw_model_id, pool, created_at_ms, completed_at_ms, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
       VALUES ('c-ov', 'cli', 1, 'gemini-4-neon', 'gemini-4-neon', 'gemini', ?, ?, 1000000, 0, 0, 0, 0, 0)`
    ).run(now - 5000, now - 4000);
    await rB.get('POST /api/pricing/overrides')({ canonicalId: 'gemini-4-neon', override: { input_per_1m: 2, output_per_1m: 0 } });
    const q = { range: 'custom', from: String(now - 60_000), to: String(now), sources: 'cli', modules: 'model-cost' };
    assert.equal((await rA.get('GET /api/analytics')(q)).modelCost.totalCostUsd, 2);
    await rB.get('POST /api/pricing/overrides')({ canonicalId: 'gemini-4-neon', override: { input_per_1m: 8, output_per_1m: 0 } });
    assert.equal((await rA.get('GET /api/analytics')(q)).modelCost.totalCostUsd, 8, 'same-key-count override edit must bust readCache');
    rtA.close();
    rtB.close();
  } finally {
    fs.rmSync(tmpCross, { recursive: true, force: true });
  }

  // 3. Official usage --json empty output and auth error with Usage: footer must NOT fall back to legacy -p /usage
  const { fetchAgyUsageRaw } = await import('../sidecars/lens_panel/lib/auto_quota.mjs');
  for (const [label, fn, expectedCode] of [
    ['empty', async () => ({ stdout: '', stderr: '' }), 'empty_output'],
    ['auth', async () => { throw Object.assign(new Error('not logged in'), { stdout: '', stderr: 'Usage: agy' }); }, 'not_authenticated'],
  ]) {
    const calls = [];
    const res = await fetchAgyUsageRaw({
      cliPath: '/fake/agy',
      platform: 'linux',
      fileExistsFn: () => true,
      execFileFn: async (_c, args) => {
        calls.push(args);
        return fn();
      },
    });
    assert.equal(calls.length, 1, `${label} failure must never silently invoke legacy -p /usage`);
    assert.equal(res.code, expectedCode);
  }

  // 4. Manual 5h/7d ratio aligns limitingWindow & window=5h preserves cross-window estimation; NULL row keeps index query plan
  const tmpQ = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot-quota-'));
  try {
    const rt = createLensRuntime({ dataDir: tmpQ, mode: 'sidecar', readOnly: false });
    const r = new Map();
    rt.registerRoutes((m, p, h) => r.set(`${m} ${p}`, h));
    const { updateAccount } = await import('../sidecars/lens_panel/lib/accounts.mjs');
    const { addQuotaAnchor } = await import('../sidecars/lens_panel/lib/quota.mjs');
    const now = Date.now();
    updateAccount(rt.cacheDb, { id: 'default', tier: 'pro' }, now - 1e8);
    addQuotaAnchor(rt.cacheDb, { accountId: 'default', pool: 'gemini', windowType: '7d', remainingPct: 10, capturedAt: now - 10_000, resetAt: now + 5 * 86_400_000 }, now);
    addQuotaAnchor(rt.cacheDb, { accountId: 'default', pool: 'gemini', windowType: '5h', remainingPct: 100, capturedAt: now - 10_000, resetAt: now + 5 * 3600_000 }, now);
    await r.get('POST /api/config')({ quota5hRatioByPool: { gemini: 0.05 } });
    const bothRes = await r.get('GET /api/quota/anchors')({ account: 'default' });
    const s5Both = bothRes.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Both.coupling.derived5hPoolUsd, 5);
    assert.equal(s5Both.coupling.limitingWindow, '5h', 'manual ratio 0.05 ($5 vs $10) must mark 5h as limitingWindow');
    const only5Res = await r.get('GET /api/quota/anchors')({ account: 'default', window: '5h' });
    assert.equal(only5Res.summaries.every((s) => s.windowType === '5h'), true);
    const s5Only = only5Res.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Only.coupling.limitingWindow, '5h', 'window=5h filter must preserve 7d cross-window coupling');
    assert.equal(s5Only.estimation.estimatedPoolUsd, s5Both.estimation.estimatedPoolUsd);

    // NULL completed_at_ms row must NOT trigger full-table SCAN t
    rt.cacheDb.prepare(
      `INSERT INTO turns (conversation_id, source, step_idx, canonical_model_id, raw_model_id, pool, created_at_ms, completed_at_ms, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
       VALUES ('c-null', 'cli', 1, 'gemini-4-neon', 'gemini-4-neon', 'gemini', ?, NULL, 1000, 0, 0, 0, 0, 0)`
    ).run(now - 30 * 86_400_000);
    const planRows = rt.cacheDb
      .prepare("EXPLAIN QUERY PLAN SELECT t.completed_at_ms FROM turns t WHERE t.pool IN ('gemini','argon') AND t.completed_at_ms > ? AND t.completed_at_ms <= ? ORDER BY t.completed_at_ms ASC")
      .all(now - 3600_000, now);
    assert.ok(planRows.some((p) => String(p.detail || '').includes('idx_turns_completed')), 'non-NULL turn query must always use idx_turns_completed');
    rt.close();
  } finally {
    fs.rmSync(tmpQ, { recursive: true, force: true });
  }
});

test('Mini Mode expired 7d cycle alignment, proposal confirm commits captured anchors, and stale pause msg clears', async () => {
  // 1. Mini Mode resolveMiniSummaryRem must NEVER fall back to an expired cycle's stale latestAnchor
  const miniSrc = fs.readFileSync(path.join(WEB_DIR, 'modules', 'mini_ui.js'), 'utf8');
  const fmtSrc = fs.readFileSync(path.join(WEB_DIR, 'modules', 'format.js'), 'utf8');
  const i18nSrc = fs.readFileSync(path.join(WEB_DIR, 'modules', 'i18n.js'), 'utf8');
  const miniCtx = { console, window: {}, Date, Math, Number, String, Array, Object, Set, Map };
  miniCtx.window = miniCtx;
  vm.createContext(miniCtx);
  vm.runInContext(i18nSrc, miniCtx, { filename: 'i18n.js' });
  vm.runInContext(fmtSrc, miniCtx, { filename: 'format.js' });
  vm.runInContext(miniSrc, miniCtx, { filename: 'mini_ui.js' });

  const miniState = {
    viewportWidth: 300,
    accountId: 'acc_b',
    config: { quotaDisplayMode: 'remaining' },
    uiState: { viewMode: 'mini', miniModules: ['quotaDualBars'] },
    accountsState: {
      multiAccountActive: true,
      accounts: [{ id: 'acc_b', name: 'AccB', color: '#4eb88e', archivedAt: null }],
      activeAccounts: [{ id: 'acc_b', name: 'AccB', color: '#4eb88e', archivedAt: null }],
      activeBySource: { cli: 'acc_b', desktop: 'acc_b' },
    },
    quotaData: {
      summaries: [
        {
          pool: 'gemini',
          windowType: '7d',
          cycleState: 'expired_inferred',
          cycleExpired: true,
          projectedRemainingPct: null,
          cycleResetAt: Date.now() + 6 * 86_400_000,
          latestAnchor: { remainingPct: 4.6 },
        },
        {
          pool: '3p',
          windowType: '7d',
          cycleState: 'expired_inferred',
          cycleExpired: true,
          projectedRemainingPct: null,
          cycleWindowStart: Date.now() - 3600_000,
          cycleSpendUsd: 20,
          previousCycleEstimation: { estimatedPoolUsd: 100 },
          cycleResetAt: Date.now() + 6 * 86_400_000,
          latestAnchor: { remainingPct: 3.2 },
        },
      ],
    },
  };
  const { t } = miniCtx.__AGY_LENS_MODULES__.i18n.createI18n({ state: miniState, normalizeLang: (x) => x });
  const fmt = miniCtx.__AGY_LENS_MODULES__.format.createFormatHelpers({
    state: miniState,
    DEFAULT_CONFIG: miniState.config,
    t,
  });
  const miniUi = miniCtx.__AGY_LENS_MODULES__.miniUi.createMiniUi({
    state: miniState,
    t: (k) => k,
    isReadOnlyMode: () => false,
    fmt,
  });
  const miniHtml = miniUi.renderMiniShell();
  assert.ok(!miniHtml.includes('>5%<') && !miniHtml.includes('4.6%'), 'expired 7d cycle with no prevCap must NOT render stale 4.6% anchor');
  assert.ok(miniHtml.includes('>80%<'), 'expired 7d cycle with prevCap ($100) and spend ($20) must align with Standard Mode at 80%');

  // 2. Confirming a pending switch proposal automatically commits its captured same-sample buckets & bumps revs.data
  const tmpP = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-prop-commit-'));
  try {
    const rt = createLensRuntime({ dataDir: tmpP, mode: 'sidecar', readOnly: false });
    const r = new Map();
    rt.registerRoutes((m, p, h) => r.set(`${m} ${p}`, h));
    const { createAccount } = await import('../sidecars/lens_panel/lib/accounts.mjs');
    const { evaluateAccountSwitchDetection } = await import('../sidecars/lens_panel/lib/switch_detector.mjs');
    const now = Date.now();
    const accB = createAccount(rt.cacheDb, { name: 'AccB' }, now - 60_000).account;
    const det = evaluateAccountSwitchDetection(rt.cacheDb, rt.loadPricingState ? rt.loadPricingState() : null, {
      dataDir: tmpP,
      activeAccountId: accB.id,
      email: 'accb@example.com',
      observedAtMs: now - 5_000,
      buckets: [
        { pool: 'gemini', windowType: '7d', remainingPct: 99.96, precisionStep: 0.01, resetAt: now + 6 * 86_400_000 },
        { pool: 'gemini', windowType: '5h', remainingPct: 100, precisionStep: 0.01, resetAt: now + 5 * 3600_000 },
      ],
      nowMs: now,
    });
    assert.equal(det.pauseAnchorWrite, true);
    assert.ok(det.proposal?.id, 'new unbound email in multi-account mode must create a pending proposal');
    assert.equal(det.proposal.observedAt, now - 5_000);

    const beforeDataRev = (await r.get('GET /api/health')()).revs.data;
    const confirmRes = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: det.proposal.id,
      accountId: accB.id,
      bindEmail: 'accb@example.com',
      effectiveFromMs: now - 10_000,
      source: 'all',
    });
    assert.equal(confirmRes.ok, true);
    assert.equal(confirmRes.quotaSync?.ok, true);
    assert.equal(confirmRes.quotaSync.inserted.length, 2, 'confirming proposal must commit captured quota buckets immediately');
    assert.ok((await r.get('GET /api/health')()).revs.data > beforeDataRev, 'committing proposal anchors must bump revs.data');

    const qStatus = await r.get('GET /api/quota/anchors')({ account: accB.id });
    const g7 = qStatus.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(g7?.latestAnchor?.remainingPct, 99.96, 'confirmed account must immediately reflect captured 99.96% anchor');
    assert.equal(g7?.latestAnchor?.capturedAt, now - 5_000, 'anchor capturedAt must match exact sample observedAt');
    rt.close();
  } finally {
    fs.rmSync(tmpP, { recursive: true, force: true });
  }
});
