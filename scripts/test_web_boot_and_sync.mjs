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
import { rankRecommendedAccounts } from '../sidecars/lens_panel/lib/quota_pacing.mjs';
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
    scrollIntoView: () => {},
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

test('both contribution guides link to the design principles', () => {
  for (const guide of ['CONTRIBUTING.md', 'CONTRIBUTING.zh-CN.md']) {
    assert.match(fs.readFileSync(path.join(REPO_ROOT, guide), 'utf8'), /\]\(docs\/DESIGN-PRINCIPLES\.md\)/);
  }
});

test('weekly exhaustion vetoes even a full 5h window in each recommendation pool', () => {
  const entry = (id, weekly, short) => ({
    account: { id },
    summaries: [
      { pool: 'gemini', windowType: '7d', latestAnchor: { remainingPct: weekly } },
      { pool: '3p', windowType: '7d', cycleState: 'no_anchor_inferred', projectedRemainingPct: weekly },
      ...['gemini', '3p'].map((pool) => ({ pool, windowType: '5h', latestAnchor: { remainingPct: short } })),
    ],
  });
  const empty = entry('empty', 0, 100);
  const available = entry('available', 30, 30);
  const rec = rankRecommendedAccounts([empty, available]);
  assert.equal(rec.bestGeminiId, 'available');
  assert.equal(rec.best3pId, 'available');
  const exhausted = rankRecommendedAccounts([empty, entry('other', 0, 0)]);
  assert.equal(exhausted.bestGeminiId, '');
  assert.equal(exhausted.best3pId, '');
});

function createSwitchPickerHarness(accounts, byAccount) {
  const state = {
    query: { lang: 'en' }, config: { quotaDisplayMode: 'remaining' },
    accountsState: { accounts, activeAccounts: accounts, activeBySource: { cli: 'a', desktop: 'a' } },
    accSwitchOpen: true, accSwitchForm: { accountId: '', source: 'all', timeMode: 'now' },
    quotaData: { byAccount, recommendation: rankRecommendedAccounts(byAccount) },
  };
  const dom = { accountSwitchPopover: makeElement(), btnAccountSwitch: makeElement() };
  const ctx = vm.createContext({ window: { innerWidth: 340, innerHeight: 720 }, state, dom, isReadOnlyMode: () => false });
  for (const file of ['i18n.js', 'format.js', 'quota_ui.js']) {
    vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'modules', file), 'utf8'), ctx);
  }
  const modules = ctx.window.__AGY_LENS_MODULES__;
  const { t } = modules.i18n.createI18n({ state });
  const fmt = modules.format.createFormatHelpers({ state, t });
  const quotaUi = modules.quotaUi.createQuotaUi({ state, t, fmt });
  Object.assign(ctx, { t, quotaUi }, fmt, quotaUi);
  const app = fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8');
  vm.runInContext(app.slice(app.indexOf('function positionAccountSwitchPopover('), app.indexOf('function renderSwitchNoticeBanner(')), ctx);
  const render = () => {
    ctx.renderAccountSwitchPopover();
    const html = dom.accountSwitchPopover.innerHTML;
    assert.match(html, /role="radiogroup"/);
    const rows = html.match(/<button [^>]*data-action="set-acc-sw-target"[^>]*>[\s\S]*?<\/button>/g);
    assert.equal(rows.length, state.accountsState.activeAccounts.length);
    assert.equal(rows.filter((r) => r.includes('aria-checked="true"')).length, 1);
    return rows;
  };
  return { state, fmt, render };
}

test('switch picker rejects an expired 5h window exhausted by inferred spend', () => {
  const accounts = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  const { render } = createSwitchPickerHarness(accounts, [
    { account: accounts[0], summaries: [
      { pool: 'gemini', windowType: '7d', latestAnchor: { remainingPct: 90 } },
      {
        pool: 'gemini', windowType: '5h', latestAnchor: { remainingPct: 80 },
        cycleExpired: true, cycleInferred: true, cycleState: 'expired_inferred',
        cycleWindowStart: Date.now() - 60000, cycleSpendUsd: 2.50,
        projectedRemainingPct: null, previousCycleEstimation: { estimatedPoolUsd: 2 },
      },
    ] },
    { account: accounts[1], summaries: [
      { pool: 'gemini', windowType: '7d', latestAnchor: { remainingPct: 50 } },
      { pool: 'gemini', windowType: '5h', latestAnchor: { remainingPct: 50 } },
    ] },
  ]);
  const [a, b] = render();
  assert.match(a, /7d.*90%[\s\S]*5h.*0\.0%/);
  assert.match(a, />0%</);
  assert.doesNotMatch(a, /recommended|>Rec</);
  assert.match(b, />50%</);
  assert.match(b, />Rec</);
});

test('switch picker renders isolated quota windows, current sources and recommended radio targets', () => {
  const accounts = [
    { id: 'a', name: 'Long <work> account', externalEmail: 'work@example.com', tier: 'pro' },
    { id: 'b', name: 'Personal', tier: 'pro' },
    { id: 'c', name: 'New' },
  ];
  const now = Date.now();
  const byAccount = [
    { account: accounts[0], summaries: [
      { pool: 'gemini', windowType: '7d', latestAnchor: { remainingPct: 80, capturedAt: now }, cycleResetAt: now + 86400000 },
      { pool: 'gemini', windowType: '5h', latestAnchor: { remainingPct: 50 }, projectedRemainingPct: 12, cycleResetAt: now + 1800000 },
      { pool: '3p', windowType: '7d', latestAnchor: { remainingPct: 72 } },
      { pool: '3p', windowType: '5h', cycleState: 'no_anchor_inferred', projectedRemainingPct: 25 },
    ] },
    { account: accounts[1], summaries: [
      { pool: 'gemini', windowType: '7d', latestAnchor: { remainingPct: 90 } },
      { pool: 'gemini', windowType: '5h', latestAnchor: { remainingPct: 90 } },
      { pool: '3p', windowType: '7d', latestAnchor: { remainingPct: 0 } },
    ] },
    { account: accounts[2], summaries: [
      { pool: 'gemini', windowType: '7d', latestAnchor: null, projectedRemainingPct: null },
      { pool: '3p', windowType: '5h', latestAnchor: { remainingPct: 99 }, hierarchical: { cutoffSuppressed: true } },
    ] },
  ];
  const { state, fmt, render } = createSwitchPickerHarness(accounts, byAccount);
  const [a, b, c] = render();
  assert.match(a, /recommended.*role="radio" aria-checked="false".*data-account-id="a"/);
  assert.match(b, /recommended.*role="radio" aria-checked="true".*data-account-id="b"/);
  assert.match(b, />Rec</);
  assert.doesNotMatch(b, /Detected/);
  assert.match(a, /Long &lt;work&gt; account/);
  assert.match(a, /CLI\+IDE/);
  assert.doesNotMatch(b, /CLI|IDE/);
  assert.match(a, /work@example.com · Pro/);
  assert.match(a, /data-tip="[^"]*Quota left/);
  assert.ok(a.includes(fmt.fmtTimeShort(now + 86400000)));
  assert.match(a, /Last anchor/);
  assert.match(a, /30m/);
  assert.match(a, /7d.*80%[\s\S]*5h.*12\.0%[\s\S]*7d.*72%[\s\S]*5h.*25\.0%/);
  assert.match(a, /acc-mini-fill bad[^>]*width:12%/);
  assert.match(a, /acc-mini-fill warn[^>]*width:25%/);
  assert.match(b, />0%</);
  assert.doesNotMatch(c, /recommended|acc-mini-fill|\d%/);
  assert.match(c, /—/);

  byAccount[2].summaries = [
    { pool: 'gemini', windowType: '7d', latestAnchor: { remainingPct: 0 } },
    { pool: 'gemini', windowType: '5h', latestAnchor: { remainingPct: 100 } },
  ];
  state.accSwitchForm.detectResult = { detection: { step1: { targetAccountId: 'c' } } };
  const [, , exhausted] = render();
  assert.match(exhausted, />Detected</);
  assert.doesNotMatch(exhausted, /recommended|Recommended account|>Rec</);

  state.query.lang = 'zh-CN';
  state.config.quotaDisplayMode = 'used';
  state.quotaOverview = state.quotaData;
  state.quotaData = null;
  const [used, , detected] = render();
  assert.match(used, /已用/);
  assert.match(used, /acc-mini-fill bad[^>]*width:88%/);
  assert.match(used, />75%</);
  assert.match(used, />推荐</);
  assert.match(detected, />已识别</);
  assert.doesNotMatch(detected, /recommended|推荐/);
  state.accountsState.activeAccounts = [accounts[0]];
  state.quotaOverview = null;
  assert.doesNotMatch(render()[0], /acc-mini-fill|\d%/);
  state.quotaData = { accountId: 'a', summaries: [{
    pool: 'gemini', windowType: '7d', cycleExpired: true, cycleState: 'awaiting_activity',
    latestAnchor: { remainingPct: 4 }, officialResetAt: now - 60000,
  }] };
  const [reset] = render();
  assert.match(reset, /已重置/);
  assert.ok(reset.includes(fmt.fmtTimeShort(now - 60000)));
  assert.match(reset, />0%</);
  state.query.lang = 'en';
  state.config.quotaDisplayMode = 'remaining';
  state.quotaData.summaries = [
    { pool: 'gemini', windowType: '5h', cycleInferred: true, cycleState: 'awaiting_activity', cycleResetAt: now + 1800000 },
    { pool: '3p', windowType: '7d', latestAnchor: { remainingPct: 66 }, cycleResetAt: now + 3600000 },
  ];
  const [idle] = render();
  assert.match(idle, /acc-switch-reset [^"]*ok">↻ Reset</);
  assert.doesNotMatch(idle, /30m|↻ 1h/);
  assert.match(idle, /acc-mini-fill idle[^>]*width:100%/);
  assert.match(idle, />100%</);
  state.config.quotaDisplayMode = 'used';
  assert.match(render()[0], /acc-mini-fill idle[^>]*width:0%/);
  state.quotaData.accountId = 'b';
  assert.doesNotMatch(render()[0], /acc-mini-fill|\d%/);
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
      allowOnDemandProbe: false, // disable on-demand PTY so only stale cache exists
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
      execFileFn: async (_c, args) => {
        if (args[0] === 'login' && args[1] === '--status') return { stdout: '', stderr: 'unknown command: login' };
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 0,
            command: {
              name: 'usage',
              data: { groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-weekly', remaining_fraction: 0.8, reset_time: new Date(Date.now() + 86_400_000).toISOString() }] }] },
            },
          }),
          stderr: '',
        };
      },
      fileExistsFn: () => true,
    });
    await aq.syncNow(
      rt.cacheDb,
      { defaults: { models: {} }, overrides: {}, remote: { models: {} } },
      {
        enabled: true,
        provider: 'agy_cli',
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
      execFileFn: async (_c, args) => {
        if (args[0] === 'login' && args[1] === '--status') return { stdout: '', stderr: 'unknown command: login' };
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 0,
            command: {
              name: 'usage',
              data: { groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-weekly', remaining_fraction: 0.885, reset_time: new Date(now + 86_400_000).toISOString() }] }] },
            },
          }),
          stderr: '',
        };
      },
      fileExistsFn: () => true,
    });
    const autoCfg = { enabled: true, provider: 'agy_cli', cliPath: '/fake/agy', include5h: false, accountMode: 'timeline' };
    const pricing = { defaults: { version: 'v1', models: {} }, overrides: {}, remote: { models: {} } };
    const rCached = await aq.syncNow(rt.cacheDb, pricing, autoCfg, { trigger: 'auto' });
    assert.equal(rCached.ok, true);
    const switchesAfterCached = rt.cacheDb.prepare('SELECT * FROM account_switches').all();
    assert.equal(switchesAfterCached.length, 1, 'cached PTY snapshot must NEVER auto-switch B back to A');
    assert.equal(switchesAfterCached[0].account_id, accB.id, 'active timeline must remain on B after cached A snapshot');

    // Positive control: manual fresh PTY for B writes cleanly onto B
    rt.cacheDb.prepare('DELETE FROM quota_anchors').run();
    const rFresh = await aq.syncNow(rt.cacheDb, pricing, autoCfg, { trigger: 'manual', forceIdentityProbe: true });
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

  // 3. Official usage --json empty output, generic error with Usage: agy footer, help-only exit 0, and auth error must NOT fall back to legacy -p /usage
  const { fetchAgyUsageRaw } = await import('../sidecars/lens_panel/lib/auto_quota.mjs');
  for (const [label, fn, expectedCode] of [
    ['empty', async () => ({ stdout: '', stderr: '' }), 'empty_output'],
    ['help_only_exit0', async () => ({ stdout: 'Usage: agy [command]\n  usage  Show usage', stderr: '' }), 'cli_error'],
    ['config_err_with_usage_footer', async () => { throw Object.assign(new Error('Cannot read local configuration'), { stdout: '', stderr: 'Cannot read local configuration\nUsage: agy [command]' }); }, 'cli_error'],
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
  // Background auto-sync (`allowLegacyFallback: false`) must never invoke legacy -p /usage even on unknown command
  {
    const calls = [];
    const res = await fetchAgyUsageRaw({
      cliPath: '/fake/agy',
      platform: 'linux',
      allowLegacyFallback: false,
      fileExistsFn: () => true,
      execFileFn: async (_c, args) => {
        calls.push(args);
        throw Object.assign(new Error('unknown command usage'), { stdout: '', stderr: 'unknown command "usage"' });
      },
    });
    assert.equal(calls.length, 1, 'allowLegacyFallback:false must never invoke legacy -p /usage');
    assert.equal(res.ok, false);
  }

  // 4. Manual 5h/7d ratio aligns limitingWindow & window=5h preserves cross-window estimation; NULL row keeps index query plan
  const tmpQ = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot-quota-'));
  let rtQ = null;
  try {
    const rt = createLensRuntime({ dataDir: tmpQ, mode: 'sidecar', readOnly: false });
    rtQ = rt;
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
    const s7Pre = bothRes.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const s5Both = bothRes.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    const expected5hPoolUsd = Math.round(Number(s7Pre.estimation.estimatedPoolUsd) * 0.05 * 100) / 100;
    assert.equal(s5Both.coupling.derived5hPoolUsd, expected5hPoolUsd);
    assert.equal(s5Both.coupling.limitingWindow, '5h', 'manual ratio 0.05 (5% vs 10% remaining) must mark 5h as limitingWindow');
    const only5Res = await r.get('GET /api/quota/anchors')({ account: 'default', window: '5h' });
    assert.equal(only5Res.summaries.every((s) => s.windowType === '5h'), true);
    const s5Only = only5Res.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Only.coupling.limitingWindow, '5h', 'window=5h filter must preserve 7d cross-window coupling');
    assert.equal(s5Only.estimation.estimatedPoolUsd, s5Both.estimation.estimatedPoolUsd);

    // Reverse symmetry: window=7d must ALSO preserve cross-window estimation derived from strong 5h evidence
    rt.cacheDb.prepare(
      `INSERT INTO turns (conversation_id, source, step_idx, canonical_model_id, raw_model_id, pool, created_at_ms, completed_at_ms, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
       VALUES ('c-5h-strong', 'cli', 1, 'gemini-4-neon', 'gemini-4-neon', 'gemini', ?, ?, 2000000, 0, 0, 0, 100000, 100000)`
    ).run(now - 8_000, now - 7_500);
    await r.get('POST /api/quota/anchors')({ accountId: 'default', pool: 'gemini', windowType: '5h', remainingPct: 60, capturedAt: now - 5_000, resetAt: now + 5 * 3600_000 });
    const bothRes2 = await r.get('GET /api/quota/anchors')({ account: 'default' });
    const only7Res = await r.get('GET /api/quota/anchors')({ account: 'default', window: '7d' });
    assert.equal(only7Res.summaries.every((s) => s.windowType === '7d'), true);
    const s7Both = bothRes2.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    const s7Only = only7Res.summaries.find((s) => s.pool === 'gemini' && s.windowType === '7d');
    assert.equal(s7Only.estimation.estimatedPoolUsd, s7Both.estimation.estimatedPoolUsd, 'window=7d filter must preserve 5h->7d cross-window estimation');
    assert.notEqual(s7Only.estimation.estimatedPoolUsd, s7Pre.estimation.estimatedPoolUsd, '5h evidence must actually influence 7d estimate in this test');

    // NULL completed_at_ms row must NOT trigger full-table SCAN t
    rt.cacheDb.prepare(
      `INSERT INTO turns (conversation_id, source, step_idx, canonical_model_id, raw_model_id, pool, created_at_ms, completed_at_ms, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
       VALUES ('c-null', 'cli', 1, 'gemini-4-neon', 'gemini-4-neon', 'gemini', ?, NULL, 1000, 0, 0, 0, 0, 0)`
    ).run(now - 30 * 86_400_000);
    const planRows = rt.cacheDb
      .prepare("EXPLAIN QUERY PLAN SELECT t.completed_at_ms FROM turns t WHERE t.pool IN ('gemini','argon') AND t.completed_at_ms > ? AND t.completed_at_ms <= ? ORDER BY t.completed_at_ms ASC")
      .all(now - 3600_000, now);
    const planText = planRows.map((p) => String(p.detail || '')).join(' | ');
    assert.ok(
      planText.includes('idx_turns_completed') || planText.includes('idx_turns_pool_completed_src'),
      `non-NULL turn query must use a completed_at_ms index, got: ${planText}`
    );
    assert.ok(!planText.includes('SCAN t'), `non-NULL turn query must not full-scan t, got: ${planText}`);
    const singlePoolPlan = rt.cacheDb
      .prepare("EXPLAIN QUERY PLAN SELECT t.completed_at_ms FROM turns t WHERE t.pool = 'gemini' AND t.completed_at_ms > ? AND t.completed_at_ms <= ? ORDER BY t.completed_at_ms ASC")
      .all(now - 3600_000, now)
      .map((p) => String(p.detail || ''))
      .join(' | ');
    assert.ok(singlePoolPlan.includes('idx_turns_pool_completed_src'), `single-pool range query must use idx_turns_pool_completed_src, got: ${singlePoolPlan}`);
    assert.ok(!singlePoolPlan.includes('TEMP B-TREE'), `single-pool ordered query must not sort in TEMP B-TREE, got: ${singlePoolPlan}`);
  } finally {
    try { rtQ?.close(); } catch {}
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
    assert.equal(det.proposal.suggestedAccountId, accB.id, 'new_email must recommend unbound active account instead of skipping it');

    // Reject binding onto an already-bound account with a different email instead of silently ignoring bindEmail
    const { updateAccount: updAcc } = await import('../sidecars/lens_panel/lib/accounts.mjs');
    updAcc(rt.cacheDb, { id: 'default', externalEmail: 'other@example.com' }, now - 50_000);
    const conflictRes = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: det.proposal.id,
      accountId: 'default',
      bindEmail: 'accb@example.com',
      effectiveFromMs: now - 10_000,
    });
    assert.equal(conflictRes.status, 400, 'confirming bindEmail onto an account already bound to a different email must return 400');

    // Explicitly enable auto desktop sync mode for both-sides confirm assertion (Linux defaults to 'prompt')
    await r.get('POST /api/accounts/settings')({ desktopSyncMode: 'auto' });
    const beforeDataRev = (await r.get('GET /api/health')()).revs.data;
    const confirmRes = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: det.proposal.id,
      accountId: accB.id,
      bindEmail: 'accb@example.com',
      effectiveFromMs: now - 10_000,
    });
    assert.equal(confirmRes.ok, true);
    assert.equal(confirmRes.state.activeBySource.cli, accB.id, 'confirm defaults to switching CLI');
    assert.equal(confirmRes.state.activeBySource.desktop, accB.id, 'confirm defaults to switching Desktop as well (both sides)');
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

test('Codex audit regressions: P0 same-sample detect, P1 email dedup/atomic create/future ts/desktop conflict/flag regex, P2 cli-only confirm notice', async () => {
  const { fetchAgyUsageRaw } = await import('../sidecars/lens_panel/lib/auto_quota.mjs');
  const { createAccount, updateAccount, saveAccountsSettings } = await import('../sidecars/lens_panel/lib/accounts.mjs');
  const { evaluateAccountSwitchDetection, resolvePendingProposal } = await import('../sidecars/lens_panel/lib/switch_detector.mjs');

  // P1-6: Unrelated flag errors (including same-line help hints like `--bad (see --json for usage)`) must NOT fall back to legacy -p /usage
  for (const badMsg of [
    'Error: unknown flag: --log-level\nUsage: agy [command]',
    'Error: unknown flag: --json-format\nUsage: agy [command]',
    'Error: unknown flag: --usage-info\nUsage: agy [command]',
    'Error: unknown flag: --bad (see --json for usage)',
  ]) {
    const calls = [];
    const res = await fetchAgyUsageRaw({
      cliPath: '/fake/agy',
      platform: 'linux',
      fileExistsFn: () => true,
      execFileFn: async (_c, args) => {
        calls.push(args);
        throw Object.assign(new Error(badMsg), {
          stdout: '',
          stderr: badMsg,
        });
      },
    });
    assert.equal(calls.length, 1, `unrelated flag diagnostic (${badMsg}) must never invoke legacy -p /usage`);
    assert.equal(res.ok, false);
  }

  // P0 (both detectAccountSwitch AND manual syncNow): NEVER splice usage --json A buckets (17%) with fresh PTY B email (83%)
  const tmpP0 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-codex-p0-'));
  try {
    const rt = createLensRuntime({ dataDir: tmpP0, mode: 'sidecar', readOnly: false });
    const now = Date.now();
    createAccount(rt.cacheDb, { name: 'Other' }, now - 60_000);
    const aq = createAutoQuotaManager({
      dataDir: tmpP0,
      readOnly: false,
      platform: 'linux',
      fileExistsFn: () => true,
      execFileFn: async () => ({
        stdout: JSON.stringify({
          quota: { 'gemini-weekly': { remaining_fraction: 0.17, reset_in_seconds: 86400 } },
        }),
        stderr: '',
      }),
      ptyRunnerFn: async () => ({
        ok: true,
        stdout: JSON.stringify({
          conversation_id: '',
          email: 'newb@example.com',
          plan_tier: 'Google AI Pro',
          quota: { 'gemini-weekly': { remaining_fraction: 0.83, reset_in_seconds: 172800 } },
        }),
      }),
    });
    const pricing = { defaults: { version: 'v1', models: {} }, overrides: {}, remote: { models: {} } };
    const detRes = await aq.detectAccountSwitch(rt.cacheDb, pricing, { enabled: true, cliPath: '/fake/agy' }, { forceProbe: true });
    assert.equal(detRes.proposal?.email, 'newb@example.com');
    const b7 = detRes.proposal?.observedBuckets?.find((b) => b.pool === 'gemini' && b.windowType === '7d');
    assert.equal(b7?.remainingPct, 83, 'detectAccountSwitch must take buckets from the SAME PTY sample (83%), never splice 17% from usage --json');

    // Also test manual syncNow with provider='agy_cli' (not usePtyPrimary): manual identity probe must replace buckets atomically
    fs.rmSync(path.join(tmpP0, 'pending_switch_proposal.json'), { force: true });
    const syncRes = await aq.syncNow(
      rt.cacheDb,
      pricing,
      { enabled: true, provider: 'agy_cli', cliPath: '/fake/agy', include5h: false, accountMode: 'timeline' },
      { trigger: 'manual' }
    );
    assert.equal(syncRes.pauseAnchorWrite, true);
    const sb7 = syncRes.proposal?.observedBuckets?.find((b) => b.pool === 'gemini' && b.windowType === '7d');
    assert.equal(sb7?.remainingPct, 83, 'manual syncNow must take buckets from fresh PTY probe (83%), never splice 17% from usage --json');

    // Direct write isolation: when active account B has identity-only PTY (no quota, no plan_tier) and usage --json
    // returns email-less A buckets (17%), syncNow must NOT write 17% onto B and must NOT inherit cached A plan_tier!
    fs.rmSync(path.join(tmpP0, 'pending_switch_proposal.json'), { force: true });
    fs.writeFileSync(
      path.join(tmpP0, 'statusline_probe_cache.json'),
      JSON.stringify({ email: 'old-a@example.com', plan_tier: 'Ultra 5x', capturedAt: now - 120_000 }),
      'utf8'
    );
    const accB = createAccount(rt.cacheDb, { name: 'BoundB', externalEmail: 'bound-b@example.com', tier: 'unknown' }, now - 30_000).account;
    addAccountSwitch(rt.cacheDb, { accountId: accB.id, source: 'all', effectiveFromMs: now - 20_000 }, now - 20_000);
    const aqIdOnly = createAutoQuotaManager({
      dataDir: tmpP0,
      readOnly: false,
      platform: 'linux',
      fileExistsFn: () => true,
      execFileFn: async () => ({
        stdout: JSON.stringify({
          quota: { 'gemini-weekly': { remaining_fraction: 0.17, reset_in_seconds: 86400 } },
        }),
        stderr: '',
      }),
      ptyRunnerFn: async () => ({
        ok: true,
        stdout: JSON.stringify({ conversation_id: '', email: 'bound-b@example.com', plan_tier: '' }),
      }),
    });
    const rIdOnly = await aqIdOnly.syncNow(
      rt.cacheDb,
      pricing,
      { enabled: true, provider: 'agy_cli', cliPath: '/fake/agy', include5h: false, accountMode: 'timeline' },
      { trigger: 'manual', forceIdentityProbe: true }
    );
    assert.equal(rIdOnly.code, 'no_quota_buckets');
    assert.equal(rIdOnly.inserted.length, 0, 'identity-only PTY must NOT write email-less usage --json buckets onto B');
    assert.equal(rIdOnly.syncedAt, null, 'no_quota_buckets must NOT stamp syncedAt/cooldown');
    assert.equal(rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM quota_anchors').get().n, 0);
    assert.equal(rt.cacheDb.prepare('SELECT tier FROM accounts WHERE id = ?').get(accB.id).tier, 'unknown', 'fresh probe with empty plan_tier must never inherit cached Ultra 5x');
    assert.equal((await aqIdOnly.getStatus(rt.cacheDb, pricing, { enabled: true })).lastSyncAt, null, 'lastSyncAt must stay unset when no quota buckets were written');

    // 5h-only bucket when include5h=false must also return no_quota_buckets without stamping lastSyncAt
    const aq5hOnly = createAutoQuotaManager({
      dataDir: tmpP0,
      readOnly: false,
      platform: 'linux',
      fileExistsFn: () => true,
      execFileFn: async () => ({
        stdout: JSON.stringify({
          email: 'bound-b@example.com',
          quota: { 'gemini-5h': { remaining_fraction: 0.72, reset_in_seconds: 7200 } },
        }),
        stderr: '',
      }),
      ptyRunnerFn: async () => ({
        ok: true,
        stdout: JSON.stringify({ conversation_id: '', email: 'bound-b@example.com', plan_tier: '' }),
      }),
    });
    const r5hOnly = await aq5hOnly.syncNow(
      rt.cacheDb,
      pricing,
      { enabled: true, provider: 'agy_cli', cliPath: '/fake/agy', include5h: false, accountMode: 'timeline' },
      { trigger: 'manual', forceIdentityProbe: true }
    );
    assert.equal(r5hOnly.code, 'no_quota_buckets');
    assert.equal(r5hOnly.syncedAt, null);
    assert.equal((await aq5hOnly.getStatus(rt.cacheDb, pricing, { enabled: true })).lastSyncAt, null);

    // Positive control: identity-only PTY (B) + usage --json carrying B's SAME matching email & 17% MUST write 17% to B!
    const aqSameEmail = createAutoQuotaManager({
      dataDir: tmpP0,
      readOnly: false,
      platform: 'linux',
      fileExistsFn: () => true,
      execFileFn: async () => ({
        stdout: JSON.stringify({
          email: 'bound-b@example.com',
          quota: { 'gemini-weekly': { remaining_fraction: 0.17, reset_in_seconds: 86400 } },
        }),
        stderr: '',
      }),
      ptyRunnerFn: async () => ({
        ok: true,
        stdout: JSON.stringify({ conversation_id: '', email: 'bound-b@example.com', plan_tier: '' }),
      }),
    });
    const rSameEmail = await aqSameEmail.syncNow(
      rt.cacheDb,
      pricing,
      { enabled: true, provider: 'agy_cli', cliPath: '/fake/agy', include5h: false, accountMode: 'timeline' },
      { trigger: 'manual', forceIdentityProbe: true }
    );
    assert.equal(rSameEmail.code, 'synced');
    assert.equal(rSameEmail.inserted.length, 1);
    assert.equal(rSameEmail.inserted[0].remainingPct, 17);
    rt.close();
  } finally {
    fs.rmSync(tmpP0, { recursive: true, force: true });
  }

  // P1-1, P1-4, P1-5, P2-2: switch_detector invariants
  const tmpDet = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-codex-det-'));
  try {
    const rt = createLensRuntime({ dataDir: tmpDet, mode: 'sidecar', readOnly: false });
    const r = new Map();
    rt.registerRoutes((m, p, h) => r.set(`${m} ${p}`, h));
    const pricing = { defaults: { version: 'v1', models: {} }, overrides: {}, remote: { models: {} } };
    const now = Date.now();
    const accB = createAccount(rt.cacheDb, { name: 'AccB', externalEmail: 'b@example.com' }, now - 3600_000).account;
    const sharedReset = now + 5 * 86_400_000;

    // P1-1: Two different authoritative emails with identical reset fingerprint must NOT dedup
    const p1 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmpDet,
      email: 'first@example.com',
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 24, resetAt: sharedReset }],
      nowMs: now - 10_000,
    });
    const p2 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmpDet,
      email: 'second@example.com',
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 81, resetAt: sharedReset }],
      nowMs: now - 5_000,
    });
    assert.equal(p2.action, 'pending_replaced');
    assert.equal(p2.proposal.email, 'second@example.com');
    assert.equal(p2.proposal.observedBuckets[0].remainingPct, 81);
    assert.notEqual(p2.proposal.id, p1.proposal.id);

    // P1-1b: Weaker email-less fingerprint sample must NEVER replace an existing stronger authoritative email proposal
    const pWeak = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmpDet,
      email: '',
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 79, resetAt: sharedReset }],
      nowMs: now - 4_000,
    });
    assert.equal(pWeak.proposal.id, p2.proposal.id, 'weaker email-less sample must preserve existing authoritative email proposal');
    assert.equal(pWeak.proposal.email, 'second@example.com');

    // P1-4a: Failing createAccount email mismatch AND empty-email conflict must NOT leave orphaned accounts or switches
    const countBefore = rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n;
    const swBefore = rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM account_switches').get().n;
    const badCreate = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: p2.proposal.id,
      createAccount: { name: 'WrongEmailAcc', externalEmail: 'different@example.com' },
      effectiveFromMs: now - 5_000,
    });
    assert.equal(badCreate.status, 400);
    assert.equal(rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, countBefore, 'failed confirm must leave zero orphaned accounts');

    const accTmpOwner = createAccount(rt.cacheDb, { name: 'EmailOwner', externalEmail: 'second@example.com' }, now - 4_000).account;
    const countWithOwner = rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n;
    const badEmptyCreate = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: p2.proposal.id,
      createAccount: { name: 'EmptyEmailAcc', externalEmail: '' },
      effectiveFromMs: now - 5_000,
    });
    assert.equal(badEmptyCreate.status, 400, 'createAccount with empty email must reject upfront when proposal email is already bound');
    assert.equal(rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, countWithOwner, 'empty-email create conflict must leave zero orphaned accounts');
    assert.equal(rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM account_switches').get().n, swBefore, 'empty-email create conflict must leave zero orphaned switches');
    updateAccount(rt.cacheDb, { id: accTmpOwner.id, externalEmail: '' }, now - 3_000);

    // P1-4b: Future effectiveFromMs (+1h) must be rejected even when target account is already active (no-op switch branch)
    const badFuture = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: p2.proposal.id,
      accountId: 'default',
      bindEmail: 'second@example.com',
      effectiveFromMs: now + 3600_000,
    });
    assert.equal(badFuture.status, 400, 'future timestamp +1h must be rejected even on already-active account');
    assert.equal(rt.cacheDb.prepare("SELECT external_email FROM accounts WHERE id = 'default'").get().external_email, '');

    // Dismiss p2 before testing P1-5 and P2-2
    await r.get('POST /api/accounts/switch-proposals/dismiss')({ proposalId: p2.proposal.id });

    // P1-5: Newer Desktop switch (switched to accC at -10m and back to default at -5m, so currently aligned on default)
    // vs backdated CLI turn (18m ago) must downgrade A-level all-source backdate to B-level AND put detect_time FIRST
    saveAccountsSettings(tmpDet, { desktopSyncMode: 'auto' });
    const accC = createAccount(rt.cacheDb, { name: 'AccC', externalEmail: 'c@example.com' }, now - 3600_000).account;
    addAccountSwitch(rt.cacheDb, { accountId: accC.id, source: 'desktop', effectiveFromMs: now - 10 * 60_000 }, now - 10 * 60_000);
    addAccountSwitch(rt.cacheDb, { accountId: 'default', source: 'desktop', effectiveFromMs: now - 5 * 60_000 }, now - 5 * 60_000);
    const turnK = now - 18 * 60_000;
    rt.cacheDb.prepare(
      `INSERT INTO turns (conversation_id, source, step_idx, canonical_model_id, raw_model_id, pool, created_at_ms, completed_at_ms, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out)
       VALUES ('c-p15', 'cli', 1, 'gemini-4-neon', 'gemini-4-neon', 'gemini', ?, ?, 250000, 0, 0, 0, 30000, 30000)`
    ).run(turnK, turnK);
    const detConflict = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmpDet,
      email: 'b@example.com',
      lastConfirmedAtMs: now - 40 * 60_000,
      buckets: [{ pool: 'gemini', windowType: '5h', remainingPct: 88, resetAt: turnK + 5 * 3600_000, localResetAt: turnK + 5 * 3600_000 }],
      nowMs: now,
    });
    assert.equal(detConflict.level, 'B', 'newer Desktop switch must downgrade A-level all-source backdate to B-level proposal');
    assert.equal(detConflict.action, 'pending_created');
    assert.equal(detConflict.proposal.candidates[0].kind, 'detect_time', 'conflict proposal must put detect_time FIRST so default confirm covers both CLI & Desktop');
    assert.equal(detConflict.proposal.candidates[0].ts, now);

    // P2-2: With syncDesktopAndCliTimeline=false, confirming B/C proposal writes cli switch AND returns offerDesktopSync notice
    saveAccountsSettings(tmpDet, { syncDesktopAndCliTimeline: false });
    const confCli = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: detConflict.proposal.id,
      accountId: accB.id,
      effectiveFromMs: now,
    });
    assert.equal(confCli.ok, true);
    assert.equal(confCli.switchEntry?.source, 'cli');
    assert.equal(confCli.offerDesktopSync, true);
    assert.equal(confCli.notice?.offerDesktopSync, true);
    assert.equal(confCli.state?.settings?.syncDesktopAndCliTimeline, false, 'confirm response state must preserve settings');
    const propsAfter = await r.get('GET /api/accounts/switch-proposals')({});
    assert.equal(propsAfter.notice?.switchId, confCli.switchEntry.id, 'top-bar notice must be persisted for Sync Desktop action');
    rt.close();
  } finally {
    fs.rmSync(tmpDet, { recursive: true, force: true });
  }

  // New features: email local-part <-> account name text similarity recommendation & non-mutating /api/accounts/probe-identity
  const tmpSim = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-email-sim-'));
  try {
    const rt = createLensRuntime({ dataDir: tmpSim, mode: 'sidecar', readOnly: false });
    const pricing = { defaults: { version: 'v1', models: {} }, overrides: {}, remote: { models: {} } };
    const now = Date.now();
    const { scoreEmailLocalVsAccountName } = await import('../sidecars/lens_panel/lib/switch_detector.mjs');
    assert.ok(scoreEmailLocalVsAccountName('alice.063@example.com', '063') >= 75);
    assert.ok(scoreEmailLocalVsAccountName('devuser200112@example.com', '0112') >= 75);
    assert.ok(scoreEmailLocalVsAccountName('alex.work@example.com', 'Alex') >= 85);
    assert.equal(scoreEmailLocalVsAccountName('completelyunrelated@example.com', '063'), 0);

    const acc063 = createAccount(rt.cacheDb, { name: '063' }, now - 60_000).account;
    createAccount(rt.cacheDb, { name: 'TeamAccount' }, now - 50_000);
    // Active account is 'default' (unbound), yet email local-part matches '063' -> recommends '063' via email_name_match!
    const detSim = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmpSim,
      activeAccountId: 'default',
      email: 'demo.user063@example.com',
      buckets: [],
      nowMs: now,
    });
    assert.equal(detSim.proposal.suggestedAccountId, acc063.id);
    assert.equal(detSim.proposal.suggestedReason, 'email_name_match');

    // Non-mutating probeAccountIdentityOnly suggests clean name without touching switches or pending proposals
    const aqProbe = createAutoQuotaManager({
      dataDir: tmpSim,
      readOnly: false,
      platform: 'linux',
      fileExistsFn: () => true,
      ptyRunnerFn: async () => ({
        ok: true,
        stdout: JSON.stringify({
          conversation_id: '',
          email: 'alex.dev+work@example.com',
          plan_tier: 'Google AI Pro',
        }),
      }),
    });
    const probeOnly = await aqProbe.probeAccountIdentityOnly(rt.cacheDb, { enabled: true, cliPath: '/fake/agy' }, { force: true });
    assert.equal(probeOnly.ok, true);
    assert.equal(probeOnly.email, 'alex.dev+work@example.com');
    assert.equal(probeOnly.tier, 'pro');
    assert.equal(probeOnly.suggestedName, 'Alex.dev');
    assert.equal(probeOnly.alreadyBoundAccount, null);
    assert.equal(probeOnly.cached, false);
    assert.equal(rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM account_switches').get().n, 0, 'probe-identity must never write switches');

    // Forced probe failure must return ok:false instead of silently serving stale cached identity as ok:true
    const aqProbeFail = createAutoQuotaManager({
      dataDir: tmpSim,
      readOnly: false,
      platform: 'linux',
      fileExistsFn: () => true,
      ptyRunnerFn: async () => ({ ok: false, code: 'timeout', error: 'probe failed' }),
    });
    const probeFailed = await aqProbeFail.probeAccountIdentityOnly(rt.cacheDb, { enabled: true, cliPath: '/fake/agy' }, { force: true });
    assert.equal(probeFailed.ok, false, 'forced probe failure must return ok:false instead of stale cache');
    assert.equal(probeFailed.email, '');

    // Windows platform probe without PowerShell helper returns explicit pty_unavailable even when cached identity exists,
    // and succeeds cleanly when ConPTY runner is available.
    const aqProbeWinNoPs = createAutoQuotaManager({
      dataDir: tmpSim,
      readOnly: false,
      platform: 'win32',
      env: { SystemRoot: 'C:\\MissingWin', PATH: '' },
      fileExistsFn: (p) => p === 'agy.exe',
    });
    const probeWinNoPs = await aqProbeWinNoPs.probeAccountIdentityOnly(rt.cacheDb, { enabled: true, cliPath: 'agy.exe' }, { force: true });
    assert.equal(probeWinNoPs.ok, false);
    assert.equal(probeWinNoPs.code, 'pty_unavailable');

    const aqProbeWinOk = createAutoQuotaManager({
      dataDir: tmpSim,
      readOnly: false,
      platform: 'win32',
      fileExistsFn: () => true,
      ptyRunnerFn: async () => ({
        ok: true,
        stdout: JSON.stringify({
          conversation_id: '',
          email: 'win-conpty@example.com',
          plan_tier: 'Google AI Pro',
          quota: { 'gemini-weekly': { remaining_fraction: 0.77, reset_in_seconds: 360000 } },
        }),
      }),
    });
    const probeWinOk = await aqProbeWinOk.probeAccountIdentityOnly(rt.cacheDb, { enabled: true, cliPath: 'agy.exe' }, { force: true });
    assert.equal(probeWinOk.ok, true);
    assert.equal(probeWinOk.email, 'win-conpty@example.com');
    assert.equal(probeWinOk.tier, 'pro');
    rt.close();
  } finally {
    fs.rmSync(tmpSim, { recursive: true, force: true });
  }
});

test('dot round-3 regressions: confirm email/effective-time guards, proposal sample refresh + stale check, and diverged Desktop protection', async () => {
  const { createAccount, addAccountSwitch, listAccountsState } = await import('../sidecars/lens_panel/lib/accounts.mjs');
  const { evaluateAccountSwitchDetection } = await import('../sidecars/lens_panel/lib/switch_detector.mjs');
  const pricing = { defaults: { version: 'v1', models: {} }, overrides: {}, remote: { models: {} } };
  const makeRoutes = (rt) => {
    const map = new Map();
    rt.registerRoutes((m, p, h) => map.set(`${m} ${p}`, h));
    return map;
  };

  // 1) Confirm email mismatch guard (bindEmail: "") + tier guard
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot3-email-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp1, mode: 'sidecar', readOnly: false });
    const r = makeRoutes(rt);
    const now = Date.now();
    const accBob = createAccount(rt.cacheDb, { name: 'Bob', externalEmail: 'bob@example.com', tier: 'unknown' }, now - 3600_000).account;
    const accUnbound = createAccount(rt.cacheDb, { name: 'Unbound', tier: 'unknown' }, now - 3500_000).account;

    const pCarol = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp1,
      email: 'carol@example.com',
      planTier: 'Google AI Ultra (5x)',
      observedAtMs: now - 5_000,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 17.4, resetAt: now + 3 * 86400_000, localResetAt: now + 3 * 86400_000 }],
      nowMs: now,
    });
    assert.equal(pCarol.action, 'pending_created');

    // Confirm targeting Bob with bindEmail: "" must allow switch without binding, NEVER write Carol's 17.4% or Ultra tier to Bob
    const resBob = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: pCarol.proposal.id,
      expectedObservedAt: pCarol.proposal.observedAt,
      accountId: accBob.id,
      bindEmail: '',
      effectiveFromMs: now - 10_000,
    });
    assert.equal(resBob.ok, true);
    assert.equal(resBob.quotaSync?.skipped, true);
    assert.equal(resBob.quotaSync?.reason, 'email_mismatch');
    const bobAnchors = rt.cacheDb.prepare('SELECT * FROM quota_anchors WHERE account_id = ?').all(accBob.id);
    assert.equal(bobAnchors.length, 0, 'Carol 17.4% must NOT be written into Bob when bindEmail is empty');
    const bobRow = rt.cacheDb.prepare('SELECT external_email, tier FROM accounts WHERE id = ?').get(accBob.id);
    assert.equal(bobRow.external_email, 'bob@example.com');
    assert.equal(bobRow.tier, 'unknown', 'Carol planTier must NOT be auto-applied onto Bob');

    // Also verify bindEmail: "" targeting an unbound account does NOT commit Carol's quota either
    const pCarol2 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp1,
      email: 'carol@example.com',
      observedAtMs: now - 2_000,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 17.4, resetAt: now + 3 * 86400_000, localResetAt: now + 3 * 86400_000 }],
      nowMs: now,
    });
    const resUnbound = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: pCarol2.proposal.id,
      accountId: accUnbound.id,
      bindEmail: '',
      effectiveFromMs: now - 5_000,
    });
    assert.equal(resUnbound.ok, true);
    assert.equal(resUnbound.quotaSync?.reason, 'email_mismatch');
    assert.equal(rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM quota_anchors WHERE account_id = ?').get(accUnbound.id).n, 0);
    rt.close();
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
  }

  // 2) Dedup refreshes observedBuckets/observedAt atomically on identical identity, blocks email-less overwrite, and enforces expectedObservedAt
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot3-dedup-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp2, mode: 'sidecar', readOnly: false });
    const r = makeRoutes(rt);
    const now = Date.now();
    createAccount(rt.cacheDb, { name: 'Alice', externalEmail: 'alice@example.com' }, now - 3600_000);
    // Give default account a distinct active 7d anchor so an email-less poll at Carol's resetAt triggers fingerprint mismatch (pending_deduped)
    await r.get('POST /api/quota/anchors')({
      accountId: 'default',
      pool: 'gemini',
      windowType: '7d',
      remainingPct: 80,
      resetAt: now + 1 * 86400_000,
      capturedAtMs: now - 3600_000,
    });
    const t0 = now - 30_000;
    const t1 = now - 5_000;
    const resetAt = now + 4 * 86400_000;

    const d1 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp2,
      email: 'carol@example.com',
      observedAtMs: t0,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 91, resetAt, localResetAt: resetAt }],
      nowMs: t0,
    });
    assert.equal(d1.action, 'pending_created');
    const origId = d1.proposal.id;
    assert.equal(d1.proposal.observedBuckets[0].remainingPct, 91);
    assert.equal(d1.proposal.observedAt, t0);

    // Same email, same resetAt, 25s later with 64% -> keeps proposal.id and updates full sample atomically
    const d2 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp2,
      email: 'carol@example.com',
      observedAtMs: t1,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 64, resetAt, localResetAt: resetAt }],
      nowMs: t1,
    });
    assert.equal(d2.action, 'pending_deduped');
    assert.equal(d2.proposal.id, origId, 'proposal ID must be preserved on same-identity sample refresh');
    assert.equal(d2.proposal.observedBuckets[0].remainingPct, 64, 'dedup must refresh stale 91% to fresh 64%');
    assert.equal(d2.proposal.observedAt, t1);

    // Email-less sample with same fingerprint must NOT overwrite email-verified 64% sample
    const d3 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp2,
      email: '',
      observedAtMs: now - 1_000,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 50, resetAt, localResetAt: resetAt }],
      nowMs: now - 1_000,
    });
    assert.equal(d3.action, 'pending_deduped');
    assert.equal(d3.proposal.observedBuckets[0].remainingPct, 64, 'email-less sample must not overwrite email-verified sample');
    assert.equal(d3.proposal.observedAt, t1);

    // Stale confirmer holding old observedAt=t0 must be rejected with 400
    const staleConfirm = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: origId,
      expectedObservedAt: t0,
      createAccount: { name: 'Carol', externalEmail: 'carol@example.com' },
      effectiveFromMs: t0,
    });
    assert.equal(staleConfirm.status, 400, 'confirming with stale expectedObservedAt must return 400');

    // Fresh confirmer holding expectedObservedAt=t1 succeeds and writes 64% (NOT 91%)
    const freshConfirm = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: origId,
      expectedObservedAt: t1,
      createAccount: { name: 'Carol', externalEmail: 'carol@example.com' },
      effectiveFromMs: t0,
    });
    assert.equal(freshConfirm.ok, true);
    const carolAnchors = rt.cacheDb.prepare('SELECT remaining_pct, captured_at FROM quota_anchors WHERE account_id = ?').all(freshConfirm.accountId);
    assert.equal(carolAnchors.length, 1);
    assert.equal(carolAnchors[0].remaining_pct, 64);
    assert.equal(carolAnchors[0].captured_at, t1);
    rt.close();
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }

  // 3) Future effectiveFromMs (+2m) must NOT prematurely write pre-switch quota anchor
  const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot3-future-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp3, mode: 'sidecar', readOnly: false });
    const r = makeRoutes(rt);
    const now = Date.now();
    createAccount(rt.cacheDb, { name: 'Alice', externalEmail: 'alice@example.com' }, now - 3600_000);
    const pFut = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp3,
      email: 'future@example.com',
      observedAtMs: now - 5_000,
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 72, resetAt: now + 5 * 86400_000, localResetAt: now + 5 * 86400_000 }],
      nowMs: now,
    });
    const resFut = await r.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: pFut.proposal.id,
      expectedObservedAt: pFut.proposal.observedAt,
      createAccount: { name: 'FutureAcc', externalEmail: 'future@example.com' },
      effectiveFromMs: now + 120_000,
    });
    assert.equal(resFut.ok, true);
    assert.equal(resFut.quotaSync?.skipped, true);
    assert.equal(resFut.quotaSync?.reason, 'sample_before_effective');
    assert.equal(
      rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM quota_anchors WHERE account_id = ?').get(resFut.accountId).n,
      0,
      'future effectiveFromMs must NOT write pre-switch quota anchor'
    );
    rt.close();
  } finally {
    fs.rmSync(tmp3, { recursive: true, force: true });
  }

  // 4) Diverged Desktop (CLI=A, Desktop=C, no accounts_settings.json) must preserve Desktop=C on CLI switch to B,
  //    while aligned Desktop (CLI=A, Desktop=A) continues switching both timelines by default.
  const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot3-diverge-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp4, mode: 'sidecar', readOnly: false });
    const now = Date.now();
    const accA = createAccount(rt.cacheDb, { name: 'AccA', externalEmail: 'a@example.com' }, now - 7200_000).account;
    const accB = createAccount(rt.cacheDb, { name: 'AccB', externalEmail: 'b@example.com' }, now - 7100_000).account;
    const accC = createAccount(rt.cacheDb, { name: 'AccC', externalEmail: 'c@example.com' }, now - 7000_000).account;
    // Set up legacy split state: CLI=A, Desktop=C (no accounts_settings.json saved)
    addAccountSwitch(rt.cacheDb, { accountId: accA.id, source: 'cli', effectiveFromMs: now - 3600_000 }, now - 3600_000);
    addAccountSwitch(rt.cacheDb, { accountId: accC.id, source: 'desktop', effectiveFromMs: now - 3500_000 }, now - 3500_000);

    const detDiv = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp4,
      email: 'b@example.com',
      lastConfirmedAtMs: now - 2 * 60_000,
      buckets: [],
      nowMs: now,
    });
    assert.equal(detDiv.action, 'auto_applied');
    assert.equal(detDiv.switchEntry?.source, 'cli', 'diverged Desktop=C must NOT be silently overwritten to B');
    assert.equal(detDiv.offerDesktopSync, true, 'must offer one-click Sync Desktop notice');
    const stAfterDiv = listAccountsState(rt.cacheDb, now);
    assert.equal(stAfterDiv.activeBySource.cli, accB.id);
    assert.equal(stAfterDiv.activeBySource.desktop, accC.id, 'Desktop must stay on C');

    // Also verify B/C proposal confirm without explicit source defaults to 'cli' when timelines are diverged (CLI=B, Desktop=C)
    const r4 = makeRoutes(rt);
    const detDivProp = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp4,
      email: 'a@example.com',
      lastConfirmedAtMs: now - 20 * 60_000,
      buckets: [],
      nowMs: now + 500,
    });
    assert.equal(detDivProp.action, 'pending_created');
    const confDivProp = await r4.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: detDivProp.proposal.id,
      accountId: accA.id,
      effectiveFromMs: now + 500,
    });
    assert.equal(confDivProp.ok, true);
    assert.equal(confDivProp.switchEntry?.source, 'cli', 'proposal confirm on diverged timelines must default to cli');
    assert.equal(confDivProp.state.activeBySource.desktop, accC.id, 'Desktop must still stay on C');

    // Now re-align both sides to accB -> with desktopSyncMode='auto', next switch to accA switches BOTH timelines ('all')
    const { saveAccountsSettings: saveAccSet4 } = await import('../sidecars/lens_panel/lib/accounts.mjs');
    saveAccSet4(tmp4, { desktopSyncMode: 'auto' });
    addAccountSwitch(rt.cacheDb, { accountId: accB.id, source: 'all', effectiveFromMs: now + 1000 }, now + 1000);
    const detAligned = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp4,
      email: 'a@example.com',
      lastConfirmedAtMs: now + 2000,
      buckets: [],
      nowMs: now + 60_000,
    });
    assert.equal(detAligned.action, 'auto_applied');
    assert.equal(detAligned.switchEntry?.source, 'all', 'aligned CLI=B & Desktop=B must switch both sides by default');
    const stAfterAligned = listAccountsState(rt.cacheDb, now + 60_000);
    assert.equal(stAfterAligned.activeBySource.cli, accA.id);
    assert.equal(stAfterAligned.activeBySource.desktop, accA.id);
    rt.close();
  } finally {
    fs.rmSync(tmp4, { recursive: true, force: true });
  }
});

test('dot round-4 regressions: createAccount tier guard, delayed probe sample timestamps, and proposal revision concurrency', async () => {
  const { createLensRuntime } = await import('../sidecars/lens_panel/lib/server_core.mjs');
  const { createAccount, addAccountSwitch, resolveActiveAccountAt } = await import(
    '../sidecars/lens_panel/lib/accounts.mjs'
  );
  const { evaluateAccountSwitchDetection } = await import('../sidecars/lens_panel/lib/switch_detector.mjs');
  const { loadPricingState } = await import('../sidecars/lens_panel/lib/pricing.mjs');
  const { addQuotaAnchor } = await import('../sidecars/lens_panel/lib/quota.mjs');
  const { createAutoQuotaManager } = await import('../sidecars/lens_panel/lib/auto_quota.mjs');

  const makeRoutes = (runtime) => {
    const routes = new Map();
    runtime.registerRoutes((method, pathPattern, handler) => {
      routes.set(`${method} ${pathPattern}`, handler);
    });
    return routes;
  };

  // 1) Create-account mode with bindEmail="" and mismatched email must NOT inherit proposal's Ultra 20x tier
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot4-tier-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp1, mode: 'sidecar', readOnly: false });
    const routes = makeRoutes(rt);
    const pricing = loadPricingState(tmp1);
    const now = Date.now();
    const accAlice = createAccount(rt.cacheDb, { name: 'Alice', externalEmail: 'alice@example.com' }, now - 3600_000).account;
    addAccountSwitch(rt.cacheDb, { accountId: accAlice.id, source: 'all', effectiveFromMs: now - 3500_000 }, now - 3500_000);

    // 1a) Carol's Ultra 20x proposal -> create Dave with different email & bindEmail="" & no explicit tier
    const det1 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp1,
      email: 'carol@example.com',
      planTier: 'Ultra 20x',
      buckets: [
        { pool: 'gemini', windowType: '7d', remainingPct: 42.5, precisionStep: 0.01, resetAt: now + 5 * 86400_000 },
      ],
      observedAtMs: now - 10_000,
      nowMs: now,
    });
    assert.equal(det1.action, 'pending_created');
    assert.equal(det1.proposal.suggestedTier, 'ultra_20x');

    const confDave = await routes.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: det1.proposal.id,
      expectedRevision: det1.proposal.revision,
      bindEmail: '',
      createAccount: { name: 'Dave', externalEmail: 'dave@example.com' },
      effectiveFromMs: now - 5_000,
    });
    assert.equal(confDave.ok, true);
    assert.equal(confDave.createdAccount.externalEmail, 'dave@example.com');
    assert.equal(confDave.createdAccount.tier, 'unknown', 'mismatched createAccount must NOT inherit Carol ultra_20x tier');
    assert.equal(confDave.createdAccount.tierSource, 'manual');
    assert.equal(confDave.quotaSync?.skipped, true);
    assert.equal(confDave.quotaSync?.reason, 'email_mismatch');
    const daveAnchors = rt.cacheDb.prepare('SELECT * FROM quota_anchors WHERE account_id = ?').all(confDave.accountId);
    assert.equal(daveAnchors.length, 0);

    // 1b) Explicit tier on mismatched createAccount is respected, while quota is still blocked
    const det2 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp1,
      email: 'carol@example.com',
      planTier: 'Ultra 20x',
      buckets: [
        { pool: 'gemini', windowType: '7d', remainingPct: 41.0, precisionStep: 0.01, resetAt: now + 5 * 86400_000 },
      ],
      observedAtMs: now - 4_000,
      nowMs: now,
    });
    const confEve = await routes.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: det2.proposal.id,
      expectedRevision: det2.proposal.revision,
      bindEmail: '',
      createAccount: { name: 'Eve', externalEmail: 'eve@example.com', tier: 'pro' },
      effectiveFromMs: now - 3_000,
    });
    assert.equal(confEve.ok, true);
    assert.equal(confEve.createdAccount.tier, 'pro', 'explicit user tier must be preserved');
    assert.equal(confEve.createdAccount.tierSource, 'manual');
    assert.equal(confEve.quotaSync?.reason, 'email_mismatch');

    // 1c) Matching Carol email in createAccount still inherits Ultra 20x and commits quota
    const det3 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp1,
      email: 'carol@example.com',
      planTier: 'Ultra 20x',
      buckets: [
        { pool: 'gemini', windowType: '7d', remainingPct: 40.25, precisionStep: 0.01, resetAt: now + 5 * 86400_000 },
      ],
      observedAtMs: now - 2_000,
      nowMs: now,
    });
    const confCarol = await routes.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: det3.proposal.id,
      expectedRevision: det3.proposal.revision,
      createAccount: { name: 'Carol' },
      effectiveFromMs: now - 2_000,
    });
    assert.equal(confCarol.ok, true);
    assert.equal(confCarol.createdAccount.externalEmail, 'carol@example.com');
    assert.equal(confCarol.createdAccount.tier, 'ultra_20x');
    assert.equal(confCarol.createdAccount.tierSource, 'auto_plan_tier');
    assert.equal(confCarol.quotaSync?.inserted?.length, 1);
    rt.close();
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
  }

  // 2) Delayed PTY probe must stamp switch & quota anchor at actual sample time, NOT probe start time
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot4-delay-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp2, mode: 'sidecar', readOnly: false });
    const pricing = loadPricingState(tmp2);
    const tBase = Date.now();
    const accA = createAccount(rt.cacheDb, { name: 'AccA', externalEmail: 'a@example.com' }, tBase - 3600_000).account;
    const accB = createAccount(rt.cacheDb, { name: 'AccB', externalEmail: 'b@example.com' }, tBase - 3500_000).account;
    addAccountSwitch(rt.cacheDb, { accountId: accA.id, source: 'all', effectiveFromMs: tBase - 3000_000 }, tBase - 3000_000);
    // Recent anchor on A (30s ago) so A-level fast-path auto-switch triggers cleanly
    addQuotaAnchor(
      rt.cacheDb,
      {
        accountId: accA.id,
        pool: 'gemini',
        windowType: '7d',
        remainingPct: 80.0,
        precisionStep: 0.01,
        capturedAt: tBase - 30_000,
        resetAt: tBase + 6 * 86400_000,
      },
      tBase - 30_000
    );

    let probeReturnedAt = 0;
    const mgr = createAutoQuotaManager({
      dataDir: tmp2,
      platform: 'linux',
      fileExistsFn: (p) => String(p).endsWith('/agy'),
      execFileFn: async () => {
        throw new Error('should_not_exec');
      },
      ptyRunnerFn: async () => {
        await new Promise((r) => setTimeout(r, 260));
        probeReturnedAt = Date.now();
        return {
          ok: true,
          payload: {
            conversation_id: '',
            email: 'b@example.com',
            plan_tier: 'Google AI Pro',
            quota: {
              'gemini-weekly': {
                remaining_fraction: 0.7777,
                reset_in_seconds: 4 * 86400,
              },
            },
          },
        };
      },
    });

    const syncStartedAt = Date.now();
    const syncRes = await mgr.syncNow(
      rt.cacheDb,
      pricing,
      { enabled: true, provider: 'agy_cli', cliPath: '/usr/bin/agy', include5h: true },
      { trigger: 'manual', forceIdentityProbe: true }
    );
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.status, 'synced');
    assert.equal(syncRes.accountId, accB.id);
    assert.ok(probeReturnedAt >= syncStartedAt + 240, 'sanity check: mock PTY waited >=240ms');

    const bSwitch = rt.cacheDb
      .prepare('SELECT effective_from_ms FROM account_switches WHERE account_id = ? ORDER BY effective_from_ms DESC LIMIT 1')
      .get(accB.id);
    const bAnchor = rt.cacheDb
      .prepare('SELECT captured_at, remaining_pct FROM quota_anchors WHERE account_id = ? ORDER BY captured_at DESC LIMIT 1')
      .get(accB.id);

    assert.ok(bSwitch, 'auto-switch row for B must exist');
    assert.ok(bAnchor, 'quota anchor row for B must exist');
    assert.ok(
      Number(bSwitch.effective_from_ms) >= probeReturnedAt - 15,
      `switch effective_from_ms (${bSwitch.effective_from_ms}) must be at sample time (~${probeReturnedAt}), NOT probe start (${syncStartedAt})`
    );
    assert.ok(
      Number(bAnchor.captured_at) >= probeReturnedAt - 15,
      `anchor captured_at (${bAnchor.captured_at}) must be at sample time (~${probeReturnedAt}), NOT probe start (${syncStartedAt})`
    );
    // Mid-probe gap timestamp must STILL belong to A, not retroactively reassigned to B
    const midProbeAt = syncStartedAt + 120;
    assert.equal(
      resolveActiveAccountAt(rt.cacheDb, { source: 'cli', atMs: midProbeAt }).accountId,
      accA.id,
      'timestamp during probe wait must remain attributed to A'
    );
    assert.equal(
      resolveActiveAccountAt(rt.cacheDb, { source: 'cli', atMs: Number(bSwitch.effective_from_ms) }).accountId,
      accB.id,
      'timestamp at sample capture must belong to B'
    );
    rt.close();
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }

  // 3) Same-observedAt proposal content update (91% -> 64%) must bump revision and reject stale expectedRevision
  const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot4-rev-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp3, mode: 'sidecar', readOnly: false });
    const routes = makeRoutes(rt);
    const pricing = loadPricingState(tmp3);
    const now = Date.now();
    const accAlice = createAccount(rt.cacheDb, { name: 'Alice', externalEmail: 'alice@example.com' }, now - 3600_000).account;
    addAccountSwitch(rt.cacheDb, { accountId: accAlice.id, source: 'all', effectiveFromMs: now - 3500_000 }, now - 3500_000);

    const tSame = now - 5_000;
    const resetSame = now + 5 * 86400_000;
    const d1 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp3,
      email: 'carol@example.com',
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 91.0, precisionStep: 0.01, resetAt: resetSame }],
      observedAtMs: tSame,
      nowMs: now - 2_000,
    });
    assert.equal(d1.action, 'pending_created');
    assert.equal(d1.proposal.revision, 1);

    const d2 = evaluateAccountSwitchDetection(rt.cacheDb, pricing, {
      dataDir: tmp3,
      email: 'carol@example.com',
      buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 64.0, precisionStep: 0.01, resetAt: resetSame }],
      observedAtMs: tSame,
      nowMs: now - 1_000,
    });
    assert.equal(d2.action, 'pending_deduped');
    assert.equal(d2.proposal.id, d1.proposal.id);
    assert.equal(d2.proposal.observedAt, tSame);
    assert.equal(d2.proposal.revision, 2, 'content update at identical observedAt must increment revision');
    assert.equal(d2.proposal.observedBuckets[0].remainingPct, 64.0);

    // Stale confirm carrying revision=1 (even with matching observedAt=tSame!) MUST return 400
    const staleRevRes = await routes.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: d1.proposal.id,
      expectedRevision: 1,
      expectedObservedAt: tSame,
      createAccount: { name: 'Carol' },
      effectiveFromMs: tSame,
    });
    assert.equal(staleRevRes.status, 400);
    const staleRevBody = typeof staleRevRes.body === 'string' ? JSON.parse(staleRevRes.body) : staleRevRes.body;
    assert.match(String(staleRevBody?.error || ''), /updated with a newer sample/i);

    // Fresh confirm with revision=2 succeeds and writes 64%
    const freshRevRes = await routes.get('POST /api/accounts/switch-proposals/confirm')({
      proposalId: d2.proposal.id,
      expectedRevision: 2,
      expectedObservedAt: tSame,
      createAccount: { name: 'Carol' },
      effectiveFromMs: tSame,
    });
    assert.equal(freshRevRes.ok, true);
    assert.equal(freshRevRes.quotaSync?.inserted?.length, 1);
    assert.equal(freshRevRes.quotaSync.inserted[0].remainingPct, 64.0);
    rt.close();
  } finally {
    fs.rmSync(tmp3, { recursive: true, force: true });
  }
});

test('dot round-5 regressions: archived/missing fixed sync target pauses safely and PTY partial read keeps write timestamp', async () => {
  const { createLensRuntime } = await import('../sidecars/lens_panel/lib/server_core.mjs');
  const { createAccount, addAccountSwitch, updateAccount } = await import('../sidecars/lens_panel/lib/accounts.mjs');
  const { loadPricingState } = await import('../sidecars/lens_panel/lib/pricing.mjs');
  const {
    createAutoQuotaManager,
    evaluateAutoQuotaGate,
    applyParsedQuotaBuckets,
    probeIdentityOnDemand,
  } = await import('../sidecars/lens_panel/lib/auto_quota.mjs');

  // 1) Archived & missing fixed sync target must pause sync (never write to archived B and never silently fall back to A)
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot5-fixed-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp1, mode: 'sidecar', readOnly: false });
    const pricing = loadPricingState(tmp1);
    const now = Date.now();
    const accA = createAccount(rt.cacheDb, { name: 'AccA', externalEmail: 'a@example.com' }, now - 3600_000).account;
    const accB = createAccount(rt.cacheDb, { name: 'AccB', externalEmail: 'b@example.com' }, now - 3500_000).account;
    addAccountSwitch(rt.cacheDb, { accountId: accA.id, source: 'all', effectiveFromMs: now - 3000_000 }, now - 3000_000);
    updateAccount(rt.cacheDb, { id: accB.id, archived: true }, now - 60_000);

    const fixedArchivedCfg = {
      enabled: true,
      provider: 'agy_cli',
      cliPath: '/usr/bin/agy',
      include5h: true,
      intervalMinutes: 15,
      minTurns: 0,
      minSpendUsd: 0,
      accountMode: 'fixed',
      accountId: accB.id,
    };

    const gateArch = evaluateAutoQuotaGate(rt.cacheDb, pricing, fixedArchivedCfg, {}, now);
    assert.equal(gateArch.eligible, false);
    assert.equal(gateArch.reason, 'fixed_account_archived');
    assert.equal(gateArch.blockedByFixedAccount, 'fixed_account_archived');

    let cliCalls = 0;
    const mgr = createAutoQuotaManager({
      dataDir: tmp1,
      platform: 'linux',
      fileExistsFn: (p) => String(p).endsWith('/agy'),
      execFileFn: async () => {
        cliCalls += 1;
        return {
          stdout: JSON.stringify({
            email: 'a@example.com',
            quota: { 'gemini-weekly': { remaining_fraction: 0.22, reset_in_seconds: 86400 } },
          }),
          stderr: '',
        };
      },
      ptyRunnerFn: async () => {
        cliCalls += 1;
        return { ok: false, code: 'should_not_run' };
      },
    });

    assert.equal(mgr.maybeTriggerBackgroundSync(rt.cacheDb, pricing, fixedArchivedCfg), false);
    const autoRes = await mgr.syncNow(rt.cacheDb, pricing, fixedArchivedCfg, { trigger: 'auto' });
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.code, 'fixed_account_archived');
    assert.equal(autoRes.pauseAnchorWrite, true);
    assert.equal(autoRes.inserted.length, 0);

    const manualRes = await mgr.syncNow(rt.cacheDb, pricing, fixedArchivedCfg, { trigger: 'manual' });
    assert.equal(manualRes.ok, true);
    assert.equal(manualRes.code, 'fixed_account_archived');
    assert.equal(manualRes.pauseAnchorWrite, true);
    assert.equal(manualRes.inserted.length, 0);
    assert.equal(cliCalls, 0, 'paused archived fixed target must not even spawn CLI/PTY');

    // Direct applyParsedQuotaBuckets call (e.g. if B was archived while a probe was in flight) must also refuse
    const directRes = applyParsedQuotaBuckets(
      rt.cacheDb,
      pricing,
      fixedArchivedCfg,
      {
        email: 'a@example.com',
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 22.0, precisionStep: 0.01, resetAt: now + 86400_000 }],
      },
      { nowMs: now, trigger: 'auto' }
    );
    assert.equal(directRes.skippedByFixedAccount, 'fixed_account_archived');
    assert.equal(directRes.inserted.length, 0);

    // Zero anchors in DB for both B and A
    const allAnchors = rt.cacheDb.prepare('SELECT * FROM quota_anchors').all();
    assert.equal(allAnchors.length, 0, 'must neither write to archived B nor silently fall back to A');

    // Missing/deleted fixed target must also pause with fixed_account_missing
    const fixedMissingCfg = { ...fixedArchivedCfg, accountId: 'acc_does_not_exist' };
    const gateMissing = evaluateAutoQuotaGate(rt.cacheDb, pricing, fixedMissingCfg, {}, now);
    assert.equal(gateMissing.eligible, false);
    assert.equal(gateMissing.reason, 'fixed_account_missing');
    const missingRes = await mgr.syncNow(rt.cacheDb, pricing, fixedMissingCfg, { trigger: 'auto' });
    assert.equal(missingRes.code, 'fixed_account_missing');
    assert.equal(missingRes.inserted.length, 0);

    // 1b) Timeline mode pointing to archived B + email-less 22% reading MUST also pause (never write to archived B)
    // Simulate real user flow: CLI timeline was on active B, then user archived B.
    updateAccount(rt.cacheDb, { id: accB.id, archived: false }, now - 130_000);
    addAccountSwitch(rt.cacheDb, { accountId: accB.id, source: 'cli', effectiveFromMs: now - 120_000 }, now - 120_000);
    updateAccount(rt.cacheDb, { id: accB.id, archived: true }, now - 60_000);
    const timelineCfg = {
      ...fixedArchivedCfg,
      accountMode: 'timeline',
      accountId: '',
    };
    const gateTimelineArch = evaluateAutoQuotaGate(rt.cacheDb, pricing, timelineCfg, {}, now);
    assert.equal(gateTimelineArch.eligible, false);
    assert.equal(gateTimelineArch.reason, 'target_account_archived');
    assert.equal(gateTimelineArch.blockedByInactiveAccount, 'target_account_archived');

    let timelineCliCalls = 0;
    const timelineMgr = createAutoQuotaManager({
      dataDir: tmp1,
      platform: 'linux',
      allowOnDemandProbe: false,
      fileExistsFn: (p) => String(p).endsWith('/agy'),
      execFileFn: async () => {
        timelineCliCalls += 1;
        return {
          stdout: JSON.stringify({
            quota: { 'gemini-weekly': { remaining_fraction: 0.22, reset_in_seconds: 86400 } },
          }),
          stderr: '',
        };
      },
    });
    // Background auto-sync in timeline mode must pause pre-flight without even spawning CLI
    const tlAutoRes = await timelineMgr.syncNow(rt.cacheDb, pricing, timelineCfg, { trigger: 'auto' });
    assert.equal(tlAutoRes.code, 'target_account_archived');
    assert.equal(tlAutoRes.pauseAnchorWrite, true);
    assert.equal(tlAutoRes.inserted.length, 0);
    assert.equal(timelineCliCalls, 0);

    // Manual "Sync Now" in timeline mode with email-less 22% reading must be blocked at final write check
    const tlManualRes = await timelineMgr.syncNow(rt.cacheDb, pricing, timelineCfg, { trigger: 'manual' });
    assert.equal(tlManualRes.ok, true);
    assert.equal(tlManualRes.code, 'target_account_archived');
    assert.equal(tlManualRes.pauseAnchorWrite, true);
    assert.equal(tlManualRes.inserted.length, 0);

    // 1c) Explicit API accountId=archived B (or missing) must pause pre-flight & at final write choke point
    const preExplicitCalls = timelineCliCalls;
    const explicitArchRes = await timelineMgr.syncNow(rt.cacheDb, pricing, timelineCfg, {
      trigger: 'manual',
      accountId: accB.id,
    });
    assert.equal(explicitArchRes.code, 'target_account_archived');
    assert.equal(explicitArchRes.pauseAnchorWrite, true);
    assert.equal(explicitArchRes.inserted.length, 0);
    assert.equal(timelineCliCalls, preExplicitCalls, 'explicit archived accountId must pause before spawning CLI');

    const explicitMissingRes = await timelineMgr.syncNow(rt.cacheDb, pricing, timelineCfg, {
      trigger: 'manual',
      accountId: 'acc_does_not_exist',
    });
    assert.equal(explicitMissingRes.code, 'target_account_missing');
    assert.equal(explicitMissingRes.inserted.length, 0);
    assert.equal(timelineCliCalls, preExplicitCalls);

    const directForceRes = applyParsedQuotaBuckets(
      rt.cacheDb,
      pricing,
      timelineCfg,
      {
        email: '',
        buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 22.0, precisionStep: 0.01, resetAt: now + 86400_000 }],
      },
      { nowMs: now, trigger: 'manual', forceAccountId: accB.id }
    );
    assert.equal(directForceRes.skippedByInactiveAccount, 'target_account_archived');
    assert.equal(directForceRes.inserted.length, 0);

    assert.equal(
      rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM quota_anchors').get().n,
      0,
      'zero quota anchors may be written across fixed, timeline, and explicit archived paths'
    );

    // 1d) Manual timeline sync carrying active A's fresh email recovers cleanly (switches to A, writes to A, never B)
    const recoveryMgr = createAutoQuotaManager({
      dataDir: tmp1,
      platform: 'linux',
      allowOnDemandProbe: false,
      fileExistsFn: (p) => String(p).endsWith('/agy'),
      execFileFn: async () => ({
        stdout: JSON.stringify({
          email: 'a@example.com',
          quota: { 'gemini-weekly': { remaining_fraction: 0.77, reset_in_seconds: 86400 } },
        }),
        stderr: '',
      }),
    });
    const recRes = await recoveryMgr.syncNow(rt.cacheDb, pricing, timelineCfg, { trigger: 'manual' });
    assert.equal(recRes.ok, true);
    assert.equal(recRes.code, 'synced');
    assert.equal(recRes.accountId, accA.id);
    assert.equal(recRes.inserted.length, 1);
    assert.equal(
      rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM quota_anchors WHERE account_id = ?').get(accA.id).n,
      1,
      'active A must receive the recovered anchor'
    );
    assert.equal(
      rt.cacheDb.prepare('SELECT COUNT(*) AS n FROM quota_anchors WHERE account_id = ?').get(accB.id).n,
      0,
      'archived B must still have zero anchors after recovery to A'
    );
    rt.close();
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
  }

  // 2) Real POSIX PTY partial snapshot (quota present, email absent): polling unchanged file must NOT advance capturedAt
  if (process.platform !== 'win32') {
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-dot5-pty-'));
    try {
      const markerPath = path.join(tmp2, 'written_at.txt');
      const mockCli = path.join(tmp2, 'mock-agy');
      fs.writeFileSync(
        mockCli,
        `#!/usr/bin/env node
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const idx = process.argv.indexOf('--settings');
const settings = idx >= 0 ? JSON.parse(process.argv[idx + 1]) : {};
const cmd = settings?.statusLine?.command;
if (cmd) {
  const payload = JSON.stringify({
    conversation_id: '',
    quota: { 'gemini-weekly': { remaining_fraction: 0.55, reset_in_seconds: 86400 } },
  });
  execSync(cmd, { input: payload, stdio: ['pipe', 'ignore', 'ignore'] });
  fs.writeFileSync(${JSON.stringify(markerPath)}, String(Date.now()));
}
// Stay alive ~1.1s without writing again so the PTY poller reads the unchanged partial file >10 times
setTimeout(() => process.exit(0), 1100);
`,
        { mode: 0o755 }
      );

      const probeRes = await probeIdentityOnDemand({
        dataDir: tmp2,
        force: true,
        reason: 'dot5_partial_ts_test',
        cliPath: mockCli,
        timeoutMs: 4000,
      });
      assert.equal(probeRes.ok, true, `real POSIX PTY probe failed: ${probeRes.error || probeRes.code}`);
      assert.equal(probeRes.quota.length, 1);
      assert.equal(probeRes.quota[0].remainingPct, 55);

      const writtenAt = Number(fs.readFileSync(markerPath, 'utf8').trim());
      assert.ok(Number.isFinite(writtenAt) && writtenAt > 0);
      const driftMs = Math.abs(Number(probeRes.capturedAt) - writtenAt);
      assert.ok(
        driftMs < 350,
        `partial PTY capturedAt (${probeRes.capturedAt}) drifted ${driftMs}ms from actual write time (${writtenAt}); poll loop must not refresh timestamp on unchanged file`
      );
      const expectedResetAt = writtenAt + 86400_000;
      const resetDriftMs = Math.abs(Number(probeRes.quota[0].resetAt) - expectedResetAt);
      assert.ok(
        resetDriftMs < 1500,
        `resetAt (${probeRes.quota[0].resetAt}) drifted ${resetDriftMs}ms from writtenAt + 86400s (${expectedResetAt})`
      );
    } finally {
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  }
});

test('round-6 regressions: hierarchical 5h 100% real-time projection and two-connection atomic archive guard', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createLensRuntime } = await import('../sidecars/lens_panel/lib/server_core.mjs');
  const { createAccount, addAccountSwitch, updateAccount } = await import('../sidecars/lens_panel/lib/accounts.mjs');
  const { loadPricingState } = await import('../sidecars/lens_panel/lib/pricing.mjs');
  const { addQuotaAnchor, getQuotaStatus } = await import('../sidecars/lens_panel/lib/quota.mjs');
  const { applyParsedQuotaBuckets } = await import('../sidecars/lens_panel/lib/auto_quota.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lens-r6-'));
  try {
    const rt = createLensRuntime({ dataDir: tmp, mode: 'sidecar', readOnly: false });
    const pricing = loadPricingState(tmp);
    const now = Date.now();
    const HOUR = 3600_000;

    // 1) Hierarchical 5h single-anchor at 100% must project downward as user spends (never freeze at 100%)
    const accA = createAccount(rt.cacheDb, { name: 'FreshPro', tier: 'pro', externalEmail: 'fresh@example.com' }, now - 10 * HOUR).account;
    const accB = createAccount(rt.cacheDb, { name: 'RaceAcc', tier: 'pro', externalEmail: 'race@example.com' }, now - 10 * HOUR).account;
    addAccountSwitch(rt.cacheDb, { accountId: accA.id, source: 'all', effectiveFromMs: now - 2 * HOUR }, now - 2 * HOUR);

    // Align 5h at 100% right after switching (single anchor, 5h reset in 4h)
    addQuotaAnchor(
      rt.cacheDb,
      {
        accountId: accA.id,
        pool: 'gemini',
        windowType: '5h',
        remainingPct: 100,
        capturedAt: now - HOUR,
        resetAt: now + 4 * HOUR,
      },
      now
    );

    // Before any spend, 5h stays exact 100% (projectedRemainingPct null)
    const beforeStatus = getQuotaStatus(rt.cacheDb, pricing, { accountId: accA.id, dataDir: tmp }, now);
    const s5Before = beforeStatus.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(s5Before && s5Before.estimation?.estimatedPoolUsd > 0, 'hierarchical prior should provide 5h poolUsd');
    assert.equal(s5Before.projectedRemainingPct, null, 'zero spend since 100% anchor keeps exact anchor reading');

    // Now simulate ongoing usage on FreshPro without any further quota sync
    rt.cacheDb
      .prepare(
        `INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, pool, uncached_in, visible_out)
         VALUES ('conv-r6-1', 1, 'cli', ?, 'gemini-4-neon', 'gemini', 2000000, 100000)`
      )
      .run(now - 30 * 60_000);

    const afterStatus = getQuotaStatus(rt.cacheDb, pricing, { accountId: accA.id, dataDir: tmp }, now);
    const s5After = afterStatus.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.ok(s5After.spendSinceLastUsd > 0, 'turn spend after 100% alignment must accumulate');
    assert.ok(
      s5After.projectedRemainingPct != null && s5After.projectedRemainingPct < 100,
      `5h must project below 100% after spending $${s5After.spendSinceLastUsd.toFixed(2)}, got ${s5After.projectedRemainingPct}`
    );
    const expectedProj = Math.round(
      Math.max(0, Math.min(100, 100 - (s5After.spendSinceLastUsd / s5After.estimation.estimatedPoolUsd) * 100)) * 100
    ) / 100;
    assert.equal(s5After.projectedRemainingPct, expectedProj);
    assert.ok(
      s5After.estimation.impliedRemainingUsd < s5After.estimation.estimatedPoolUsd,
      'impliedRemainingUsd must reflect projectedRemainingPct rather than frozen 100%'
    );
    assert.ok(s5After.evenUsePaceRatio != null && s5After.evenUsePaceRatio > 0, 'evenUsePaceRatio should update from projectedRemainingPct');

    // 1b) Expired 5h cycle rollover (expired_inferred) in Hierarchical mode must also project below 100%
    const accRoll = createAccount(rt.cacheDb, { name: 'RolloverPro', tier: 'pro' }, now - 24 * HOUR).account;
    addAccountSwitch(rt.cacheDb, { accountId: accRoll.id, source: 'all', effectiveFromMs: now - 25 * 60_000 }, now - 25 * 60_000);
    addQuotaAnchor(
      rt.cacheDb,
      {
        accountId: accRoll.id,
        pool: 'gemini',
        windowType: '5h',
        remainingPct: 60,
        capturedAt: now - 12 * HOUR,
        resetAt: now - 8 * HOUR,
      },
      now
    );
    rt.cacheDb
      .prepare(
        `INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, pool, uncached_in, visible_out)
         VALUES ('conv-r6-roll', 1, 'cli', ?, 'gemini-4-neon', 'gemini', 2000000, 100000)`
      )
      .run(now - 20 * 60_000);
    const rollStatus = getQuotaStatus(rt.cacheDb, pricing, { accountId: accRoll.id, dataDir: tmp }, now);
    const s5Roll = rollStatus.summaries.find((s) => s.pool === 'gemini' && s.windowType === '5h');
    assert.equal(s5Roll.cycleExpired, true);
    assert.equal(s5Roll.cycleState, 'expired_inferred');
    assert.ok(
      s5Roll.projectedRemainingPct != null && s5Roll.projectedRemainingPct < 100,
      `expired_inferred 5h must project below 100% using hierarchical poolUsd, got ${s5Roll.projectedRemainingPct}`
    );

    // 2) Two-connection SQLite concurrent archive race:
    //    Connection 2 archives accB AFTER Connection 1 passes initial pre-check & getQuotaStatus,
    //    right before the final write transaction / atomic INSERT. Zero anchors may be written to accB.
    const dbFile = rt.cacheDbPath || path.join(tmp, 'telemetry_cache.db');
    const conn2 = new DatabaseSync(dbFile);
    try {
      // 2a) Race between applyParsedQuotaBuckets pre-check/getQuotaStatus and BEGIN IMMEDIATE
      const origExec = rt.cacheDb.exec.bind(rt.cacheDb);
      let racedOnce = false;
      rt.cacheDb.exec = (sql) => {
        if (!racedOnce && String(sql).trim().toUpperCase() === 'BEGIN IMMEDIATE') {
          racedOnce = true;
          updateAccount(conn2, { id: accB.id, archived: true }, now);
        }
        return origExec(sql);
      };
      try {
        const raceRes = applyParsedQuotaBuckets(
          rt.cacheDb,
          pricing,
          { enabled: true, include5h: true, accountMode: 'timeline' },
          {
            email: '',
            buckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 22, precisionStep: 0.01, resetAt: now + 86400_000 }],
          },
          { nowMs: now, trigger: 'manual', forceAccountId: accB.id }
        );
        assert.equal(racedOnce, true, 'test hook must trigger concurrent archive on conn2 before BEGIN IMMEDIATE');
        assert.equal(raceRes.skippedByInactiveAccount, 'target_account_archived');
        assert.equal(raceRes.inserted.length, 0);
      } finally {
        rt.cacheDb.exec = origExec;
      }
      assert.equal(
        conn2.prepare('SELECT COUNT(*) AS n FROM quota_anchors WHERE account_id = ?').get(accB.id).n,
        0,
        'concurrent archive before write transaction must leave zero anchors on archived accB'
      );

      // 2b) Direct atomic SQL guard on addQuotaAnchor({ requireActiveAccount: true }) even without outer tx
      updateAccount(conn2, { id: accB.id, archived: false }, now);
      updateAccount(conn2, { id: accB.id, archived: true }, now);
      assert.throws(
        () =>
          addQuotaAnchor(
            rt.cacheDb,
            {
              accountId: accB.id,
              pool: 'gemini',
              windowType: '7d',
              remainingPct: 22,
              capturedAt: now,
              requireActiveAccount: true,
            },
            now
          ),
        (err) => err && err.code === 'ACCOUNT_ARCHIVED'
      );
      assert.equal(
        conn2.prepare('SELECT COUNT(*) AS n FROM quota_anchors WHERE account_id = ?').get(accB.id).n,
        0,
        'atomic INSERT ... SELECT ... WHERE EXISTS must write zero anchors when archived on conn2'
      );
    } finally {
      conn2.close();
    }

    rt.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createWebHarness() {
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

  return async function bootHarness({
    width = 720,
    clientWidth = null,
    readOnly = false,
    search = '',
    lang = 'zh-CN',
    initialUiState = {},
    expanded = { 'live-context': true, 'cache-diagnostics': true, 'calendar-trends': true },
    onPatchUiState = null,
    onAnalytics = null,
    onPricing = null,
    onRequests = null,
    deviceScope = null,
  } = {}) {
    const effClientW = clientWidth ?? width;
    const root = makeElement('html');
    const body = makeElement('body');
    const byId = new Map();
    const elListeners = new Map();
    for (const id of ids) {
      const el = makeElement('div', id);
      el.clientWidth = effClientW;
      const map = new Map();
      elListeners.set(id, map);
      el.addEventListener = (ev, fn) => {
        if (!map.has(ev)) map.set(ev, []);
        map.get(ev).push(fn);
      };
      byId.set(id, el);
    }

    const winListeners = new Map();
    const intervalCallbacks = [];
    let uiPatchCount = 0;
    let lastUiPatch = null;
    let remoteUiRev = 1;
    let remoteUiState = {
      viewMode: 'standard',
      themeMode: 'auto',
      miniStatsScope: '5h',
      autoMiniEnabled: true,
      autoMiniBelowPx: 310,
      autoExpandEnabled: true,
      autoExpandAbovePx: 320,
      autoTwoColEnabled: true,
      autoTwoColAbovePx: 680,
      autoRailBelowPx: 210,
      miniModules: ['accountHeader', 'liveContextRing', 'cacheChart', 'quotaDualBars', 'recent5hHealth'],
      activeTab: 'overview',
      analyticsRange: '7d',
      selectedAccountFilter: 'all',
      collapsedSections: {},
      ...initialUiState,
    };

    const ctx = {
      console,
      setTimeout: (fn) => {
        return setTimeout(fn, 5);
      },
      clearTimeout,
      setInterval: (fn, ms) => {
        intervalCallbacks.push({ fn, ms });
        return intervalCallbacks.length;
      },
      clearInterval: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      URL,
      URLSearchParams,
      Map,
      Set,
      WeakMap,
      Date,
      Math,
      JSON,
      Number,
      String,
      Boolean,
      Array,
      Object,
      RegExp,
      Error,
      Promise,
      Intl,
      structuredClone,
      innerWidth: width,
      innerHeight: 900,
      devicePixelRatio: 2,
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: { search, href: `http://127.0.0.1:19415/${search}`, pathname: '/', reload: () => {} },
      matchMedia: (q) => ({
        matches: q.includes('min-width: 680px') ? ctx.innerWidth >= 680 : false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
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
        if (!winListeners.has(ev)) winListeners.set(ev, []);
        winListeners.get(ev).push(fn);
      },
      removeEventListener: () => {},
      fetch: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        let payload = {};
        if (u.includes('/api/ui-state')) {
          if (method === 'PATCH') {
            uiPatchCount += 1;
            const patch = JSON.parse(opts.body || '{}');
            lastUiPatch = patch;
            if (typeof onPatchUiState === 'function') {
              payload = await onPatchUiState(patch, () => {
                remoteUiState = { ...remoteUiState, ...patch };
                remoteUiRev += 1;
                return { ...remoteUiState };
              });
              if (payload && payload.__httpStatus && payload.__httpStatus >= 400) {
                const st = payload.__httpStatus;
                const errBody = { error: payload.error || `HTTP ${st}` };
                return { ok: false, status: st, json: async () => errBody, text: async () => JSON.stringify(errBody) };
              }
            } else {
              remoteUiState = { ...remoteUiState, ...patch };
              remoteUiRev += 1;
              payload = { ...remoteUiState };
            }
          } else {
            payload = { ...remoteUiState };
          }
        } else if (u.includes('/api/config')) {
          payload = {
            config: {
              lang,
              modules: {
                'live-context': true,
                'cache-diagnostics': true,
                'io-flow': true,
                'model-cost': true,
                'calendar-trends': true,
                'cache-observatory': true,
                'request-speed': true,
                'quota-budget': true,
              },
              moduleOrder: [
                'live-context',
                'cache-diagnostics',
                'io-flow',
                'model-cost',
                'calendar-trends',
                'cache-observatory',
                'request-speed',
                'quota-budget',
              ],
              expanded,
              sources: { desktop: true, cli: true },
              refreshSec: 30,
              defaultRange: '7d',
            },
            runtime: { readOnly, standalone: true },
            revs: { config: 1, uiState: remoteUiRev, accounts: 1, data: 1 },
            bootId: 'boot-layout-1',
            assetSig: 'sig-layout-1',
          };
        } else if (u.includes('/api/accounts')) {
          payload = {
            multiAccountActive: false,
            accounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }],
            activeAccounts: [{ id: 'default', name: 'Default', color: '#4c8bf5', archivedAt: null }],
            activeBySource: { cli: 'default', desktop: 'default' },
          };
        } else if (u.includes('/api/session')) {
          payload = {
            found: true,
            conversationId: 'conv-1',
            liveContext: { currentContextTokens: 40000, contextLimit: 200000, turns: 2 },
            cacheDiagnostics: {
              turns: [
                { stepIdx: 1, createdAtMs: Date.now() - 60000, cacheRead: 30000, uncachedIn: 5000, hitRatio: 0.85 },
                { stepIdx: 2, createdAtMs: Date.now() - 10000, cacheRead: 35000, uncachedIn: 4000, hitRatio: 0.9 },
              ],
              overallHitRatio: 0.88,
            },
            ioFlow: { totalTokens: 74000, cacheRead: 65000, uncachedIn: 9000, thinkingOut: 500, visibleOut: 1200, costUsd: 0.1 },
          };
        } else if (u.includes('/api/pricing') && onPricing) {
          payload = onPricing();
        } else if (u.includes('/api/requests') && onRequests) {
          payload = onRequests(new URL(u, ctx.location.href).searchParams);
        } else if (u.includes('/api/analytics')) {
          payload = onAnalytics ? onAnalytics(new URL(u, ctx.location.href).searchParams) : {
            calendarTrends: {
              days: [{ date: '2026-12-04', costUsd: 1.5, totalTokens: 50000, turns: 10 }],
              streakDays: 1,
            },
          };
        } else if (u.includes('/api/health')) {
          payload = {
            ok: true,
            assetSig: 'sig-layout-1',
            bootId: 'boot-layout-1',
            revs: { config: 1, uiState: remoteUiRev, accounts: 1, data: 1 },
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
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      navigator: { language: lang, clipboard: { writeText: async () => {} } },
    };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.globalThis = ctx;

    vm.createContext(ctx);
    for (const name of moduleFiles) {
      vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'modules', name), 'utf8'), ctx, { filename: name });
    }
    if (deviceScope) {
      ctx.__AGY_LENS_MODULES__.createSyncUi = ({ state }) => {
        state.deviceScope = deviceScope;
        return null;
      };
    }
    vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
    await new Promise((r) => setTimeout(r, 40));

    const appEl = byId.get('app');
    const gridEl = byId.get('modules-grid');
    const fireResize = (w, cW = null) => {
      ctx.innerWidth = w;
      appEl.clientWidth = cW ?? w;
      for (const fn of winListeners.get('resize') || []) fn();
    };
    const fireSettingsChange = (action, props) => {
      const target = {
        dataset: { action },
        closest: () => null,
        ...props,
      };
      for (const fn of elListeners.get('settings-body')?.get('change') || []) {
        fn({ target });
      }
    };
    const fireSettingsClick = (action) => {
      const actionEl = { dataset: { action } };
      const target = {
        dataset: { action },
        closest: (sel) => (sel === '[data-action]' ? actionEl : null),
      };
      for (const fn of elListeners.get('settings-body')?.get('click') || []) {
        fn({ target, stopPropagation: () => {} });
      }
    };
    const fireGridFocusOut = () => {
      for (const fn of elListeners.get('modules-grid')?.get('focusout') || []) {
        fn({ target: body });
      }
    };
    const triggerHeartbeatSync = async () => {
      const hb = intervalCallbacks.find((x) => x.ms === 5000);
      assert.ok(hb, '5s heartbeat interval must be registered');
      hb.fn();
      await new Promise((r) => setTimeout(r, 40));
    };

    return {
      ctx,
      root,
      body,
      appEl,
      gridEl,
      async click(id, dataset = {}) {
        const target = { dataset, closest: (sel) => sel === '[data-action]' ? target : null };
        for (const fn of elListeners.get(id).get('click')) {
          await fn({ target, stopPropagation() {} });
        }
        await new Promise((resolve) => setImmediate(resolve));
      },
      globalBannerEl: byId.get('global-banner'),
      settingsBodyEl: byId.get('settings-body'),
      fireResize,
      fireSettingsChange,
      fireSettingsClick,
      fireGridFocusOut,
      triggerHeartbeatSync,
      getUiPatchCount: () => uiPatchCount,
      getLastUiPatch: () => lastUiPatch,
      getRemoteUiState: () => ({ ...remoteUiState }),
      bumpRemoteUiState: (patch) => {
        remoteUiState = { ...remoteUiState, ...patch };
        remoteUiRev += 1;
      },
    };
  };
}

const bootHarness = createWebHarness();

test('wide two-column threshold, single-column adaptation, calendar fit, and read-only override survival', async () => {
  // A. Writable mode: default 680px two-col, custom 1000px threshold, single-col SVG & calendar fit
  const h = await bootHarness({ width: 720, lang: 'en' });
  assert.equal(h.appEl.classList.contains('is-two-col-layout'), true, '720px >= 680px should boot two-col');
  assert.equal(h.gridEl.classList.contains('is-wide-cols'), true);

  // Shrink to 660px -> single-col wide tier 1 (SVG W=620)
  h.fireResize(660);
  assert.equal(h.appEl.classList.contains('is-single-col-layout'), true);
  assert.equal(h.appEl.classList.contains('is-single-wide'), true);
  assert.equal(h.gridEl.classList.contains('is-wide-cols'), false);
  assert.ok(h.gridEl.innerHTML.includes('viewBox="0 0 620 128"'), 'tier 1 single-col should render 620px cache chart');

  // Raise threshold to 1000px, widen to 780px -> stays single-col, English calendar heatmap fits <= 728px
  h.fireSettingsChange('set-auto-two-col-px', { value: '1000' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.getLastUiPatch()?.autoTwoColAbovePx, 1000);
  h.fireResize(780);
  assert.equal(h.appEl.classList.contains('is-single-col-layout'), true, '780px < 1000px threshold must stay single-col');
  const hmMatch780 = h.gridEl.innerHTML.match(/class="hm-svg" width="(\d+)"/);
  assert.ok(hmMatch780, 'expanded calendar heatmap must render');
  assert.ok(Number(hmMatch780[1]) <= 728, `780px English heatmap svgW (${hmMatch780[1]}) must fit within 728px inner width`);

  // Widen to 860px -> tier 2 (SVG W=740) and full 52-week heatmap <= 808px
  h.fireResize(860);
  assert.ok(h.gridEl.innerHTML.includes('viewBox="0 0 740 128"'), 'tier 2 single-col should render 740px cache chart');
  const hmMatch860 = h.gridEl.innerHTML.match(/class="hm-svg" width="(\d+)"/);
  assert.ok(hmMatch860 && Number(hmMatch860[1]) <= 808 && Number(hmMatch860[1]) >= 740, `860px heatmap should render 52 weeks cleanly, got ${hmMatch860?.[1]}`);

  // Widen across 1000px -> two-col + ultra-wide
  h.fireResize(1050);
  assert.equal(h.appEl.classList.contains('is-two-col-layout'), true);
  assert.equal(h.appEl.classList.contains('is-two-col-ultra-wide'), true);
  assert.equal(h.gridEl.classList.contains('is-wide-cols'), true);

  // Disable two-col -> stays single-col even at 1400px
  h.fireSettingsChange('set-auto-two-col-enabled', { checked: false });
  h.fireResize(1400);
  assert.equal(h.appEl.classList.contains('is-single-col-layout'), true);
  assert.equal(h.gridEl.classList.contains('is-wide-cols'), false);

  // B. Read-only mode: local toggle & threshold work with 0 PATCH and survive real 5s heartbeat sync
  const ro = await bootHarness({ width: 900, readOnly: true });
  assert.equal(ro.appEl.classList.contains('is-two-col-layout'), true);
  ro.fireSettingsChange('set-auto-two-col-px', { value: '1100' });
  assert.equal(ro.appEl.classList.contains('is-single-col-layout'), true, 'read-only local threshold must apply immediately');
  assert.equal(ro.getUiPatchCount(), 0, 'read-only mode must never emit PATCH /api/ui-state');
  ro.bumpRemoteUiState({ themeMode: 'dark', autoTwoColEnabled: true, autoTwoColAbovePx: 680 });
  await ro.triggerHeartbeatSync();
  assert.equal(ro.root.dataset.theme, 'dark', 'heartbeat sync must actually apply remote themeMode');
  assert.equal(
    ro.appEl.classList.contains('is-single-col-layout'),
    true,
    'remote ui_state heartbeat must not clobber read-only local threshold override'
  );
  assert.equal(ro.getUiPatchCount(), 0);

  // C. ?layout=single query override forces single-col at 1200px with 0 PATCH
  const qs = await bootHarness({ width: 1200, search: '?layout=single' });
  assert.equal(qs.appEl.classList.contains('is-single-col-layout'), true);
  assert.equal(qs.gridEl.classList.contains('is-wide-cols'), false);
  assert.equal(qs.getUiPatchCount(), 0);

  // D. ?only=calendar-trends single active module uses full single-col layout at 900px
  const onlyOne = await bootHarness({ width: 900, search: '?only=calendar-trends' });
  assert.equal(onlyOne.appEl.classList.contains('is-single-col-layout'), true);
  assert.equal(onlyOne.appEl.classList.contains('is-single-wide'), true);
  assert.equal(onlyOne.gridEl.classList.contains('is-wide-cols'), false);

  // E. Sol audit #1 & R2 #1: resizing across threshold while editing defers relayout,
  //    does NOT swallow in-grid pointer click or Tab focus inside grid, and flushes once focus leaves grid
  const ed = await bootHarness({ width: 720 });
  assert.equal(ed.gridEl.classList.contains('is-wide-cols'), true);
  const inGridBtn = { tagName: 'BUTTON', closest: () => null };
  ed.gridEl.contains = (node) => node === inGridBtn;
  ed.ctx.document.activeElement = { closest: (sel) => (sel === '[data-obs-gap-input="1"]' ? {} : null) };
  ed.fireResize(660);
  assert.equal(ed.gridEl.classList.contains('is-wide-cols'), true, 'grid must not rebuild while editing gap input');
  // Tab to an in-grid button (e.g. "Add") must keep relayout deferred even across subsequent resize
  ed.ctx.document.activeElement = inGridBtn;
  ed.fireGridFocusOut();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(ed.gridEl.classList.contains('is-wide-cols'), true, 'moving focus to in-grid button must not wipe button before click');
  ed.fireResize(659);
  assert.equal(ed.gridEl.classList.contains('is-wide-cols'), true, 'subsequent 1px resize while focus is on in-grid button must not drop focus');
  // Leaving the grid completely flushes the deferred single-col relayout
  ed.ctx.document.activeElement = ed.body;
  ed.fireGridFocusOut();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(ed.gridEl.classList.contains('is-wide-cols'), false, 'grid must apply deferred single-col relayout after focus leaves grid');

  // F. Sol audit #2 & R2 test gap: serialized UI PATCH preserves newer pending threshold immediately
  //    when first slow response lands (even while second PATCH is still pending in-flight)
  let releaseFirstPatch = null;
  let releaseSecondPatch = null;
  let patchSeq = 0;
  const ser = await bootHarness({
    width: 900,
    onPatchUiState: async (patch, apply) => {
      patchSeq += 1;
      const mySeq = patchSeq;
      if (mySeq === 1) {
        await new Promise((resolve) => {
          releaseFirstPatch = resolve;
        });
      } else if (mySeq === 2) {
        await new Promise((resolve) => {
          releaseSecondPatch = resolve;
        });
      }
      return apply();
    },
  });
  ser.fireSettingsChange('set-auto-two-col-px', { value: '1000' });
  await new Promise((r) => setTimeout(r, 20)); // first PATCH now in-flight
  assert.equal(patchSeq, 1);
  ser.fireSettingsChange('set-auto-two-col-px', { value: '800' });
  await new Promise((r) => setTimeout(r, 20)); // second PATCH must stay queued while first is in-flight
  assert.equal(patchSeq, 1, 'second PATCH must wait for first in-flight PATCH');
  releaseFirstPatch();
  await new Promise((r) => setTimeout(r, 20)); // first PATCH landed (1000), second PATCH (800) now in-flight
  assert.equal(patchSeq, 2);
  ser.fireResize(899);
  assert.equal(
    ser.appEl.classList.contains('is-two-col-layout'),
    true,
    'when first PATCH (1000) lands while second PATCH (800) is still pending, layout must stay on newer 800px threshold'
  );
  releaseSecondPatch();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(ser.getRemoteUiState().autoTwoColAbovePx, 800);
  ser.fireResize(898);
  assert.equal(ser.appEl.classList.contains('is-two-col-layout'), true, 'newer 800px threshold must hold after both PATCHes settle');

  // G. Sol audit #3: classic scrollbar at innerWidth=680, clientWidth=670 accounts for 36px @media(min-width:680px) padding
  const sb = await bootHarness({ width: 680, clientWidth: 670, lang: 'en', search: '?layout=single' });
  const hmMatch680 = sb.gridEl.innerHTML.match(/class="hm-svg" width="(\d+)"/);
  assert.ok(hmMatch680, 'calendar heatmap must render at 680px with scrollbar');
  assert.ok(
    Number(hmMatch680[1]) <= 618,
    `680px scrollbar English heatmap svgW (${hmMatch680[1]}) must fit within 670 - 36 - 16 = 618px`
  );

  // H. dot P2: 503 on PATCH /api/ui-state retries with backoff (auto-recovering transient lock contention),
  //    and surfaces an explicit unsaved notice + manual Retry action when retries exhaust.
  let transientAttempts = 0;
  const r503 = await bootHarness({
    width: 900,
    onPatchUiState: async (patch, apply) => {
      transientAttempts += 1;
      if (transientAttempts === 1) {
        return { __httpStatus: 503, error: 'ui_state lock busy' };
      }
      return apply();
    },
  });
  assert.equal(r503.appEl.classList.contains('is-two-col-layout'), true);
  r503.fireSettingsChange('set-auto-two-col-px', { value: '1001' });
  assert.equal(r503.appEl.classList.contains('is-two-col-layout'), false, 'layout switches to single-column immediately at 900px');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(transientAttempts, 2, 'single transient 503 must trigger automatic retry');
  assert.equal(r503.getRemoteUiState().autoTwoColAbovePx, 1001, 'transient 503 retry must persist 1001 to server');
  assert.equal(r503.globalBannerEl.classList.contains('hidden'), true, 'no unsaved error banner after retry succeeds');

  let persistAttempts = 0;
  let allowSave = false;
  const fail503 = await bootHarness({
    width: 900,
    onPatchUiState: async (patch, apply) => {
      persistAttempts += 1;
      if (!allowSave) {
        return { __httpStatus: 503, error: 'ui_state lock busy' };
      }
      return apply();
    },
  });
  // Open settings drawer so inline unsaved banner renders too
  for (const fn of fail503.ctx.document.getElementById('btn-settings').__listeners?.get('click') || []) fn();
  fail503.fireSettingsChange('set-auto-two-col-px', { value: '1001' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(persistAttempts, 4, 'must make 1 initial attempt + 3 bounded retries before surfacing failure');
  assert.equal(fail503.getRemoteUiState().autoTwoColAbovePx, 680, 'server still holds 680 while failing');
  assert.equal(fail503.globalBannerEl.classList.contains('hidden'), false, 'global banner must surface unsaved error instead of silent loss');
  assert.ok(
    fail503.globalBannerEl.textContent.includes('未保存') || fail503.globalBannerEl.textContent.includes('not saved'),
    `global banner must tell user layout settings were not saved, got: ${fail503.globalBannerEl.textContent}`
  );
  // Manual retry after server recovers persists 1001 and clears the banner
  allowSave = true;
  fail503.fireSettingsClick('retry-ui-state-save');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fail503.getRemoteUiState().autoTwoColAbovePx, 1001, 'manual retry must persist pending 1001 threshold');
  assert.equal(fail503.globalBannerEl.classList.contains('hidden'), true, 'global banner must clear once manual retry succeeds');
});

test('workspace display decodes file URI segments once and preserves native paths and roots', () => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'modules', 'format.js'), 'utf8'), ctx);
  const { baseName, workspaceParent } = ctx.window.__AGY_LENS_MODULES__.format.createFormatHelpers({});
  for (const [path, name, parent] of [
    ['file:///home/alice/My%20Work/%E6%B5%8B%E8%AF%95%201/', '测试 1', '~/My Work'],
    ['file:///tmp/%E6%B5%8B%E8%AF%95/bad%ZZ', 'bad%ZZ', '/tmp/测试'],
    ['file:///tmp/bad%/ok%2520', 'ok%20', '/tmp/bad%'],
    ['file:///tmp/a%2Fb', 'a/b', '/tmp'],
    ['/tmp/literal%20space', 'literal%20space', '/tmp'],
    ['file:///', '/', ''],
    ['file:///C%3A/', 'C:', ''],
    ['C:\\', 'C:', ''],
    ['file:///D:/My%20Project', 'My Project', 'D:'],
    ['file://host/team%20share/Repo%201', 'Repo 1', '//host/team share'],
    ['\\\\host\\share\\Repo\\', 'Repo', '//host/share'],
  ]) {
    assert.equal(baseName(path), name, path);
    assert.equal(workspaceParent(path), parent, path);
  }
});

test('workspace filter keeps the exact file URI while displaying decoded text', async () => {
  const workspace = 'file:///tmp/My%20Work/%E6%B5%8B%E8%AF%95%20%26%20%3C1%3E';
  let filter;
  const { gridEl, click, ctx } = await bootHarness({
    search: '?only=model-cost&expand=all',
    onAnalytics: (params) => {
      filter = params.get('workspace');
      return { modelCost: { models: [{ canonicalId: 'test' }], workspaces: [{ workspace }] } };
    },
  });
  await click('modules-grid', { action: 'set-model-view', view: 'workspaces' });
  assert.match(gridEl.innerHTML, /测试 &amp; &lt;1&gt;/);
  assert.match(gridEl.innerHTML, /\/tmp\/My Work/);
  const raw = gridEl.innerHTML.match(/data-workspace="([^"]+)"/)[1];
  assert.equal(raw, workspace);
  await click('modules-grid', { action: 'toggle-workspace', workspace: raw });
  assert.equal(filter, workspace);
  assert.match(ctx.document.getElementById('workspace-filter').innerHTML, /测试 &amp; &lt;1&gt;/);
});

test('workspace rows sort independently, compact paths, and share local workspace spend', async () => {
  const workspaces = [
    { workspace: 'C:\\Users\\alice\\Documents\\projects\\win-repo\\', costUsd: 2, turns: 20, totalTokens: 3000 },
    { workspace: '(unknown)', costUsd: 1, turns: 4, totalTokens: 9000 },
    { workspace: '/cephfs/xukangping/dev/agent-tools/agy-lens', costUsd: 7, turns: 3, totalTokens: 5000 },
  ];
  const { gridEl, click } = await bootHarness({
    width: 340, lang: 'en', search: '?only=model-cost&expand=all',
    onAnalytics: () => ({ modelCost: { models: [{ canonicalId: 'test' }], totalCostUsd: 20, workspaces } }),
  });
  const gridClick = (dataset) => click('modules-grid', dataset);
  await gridClick({ action: 'set-model-sort', sort: 'cache' });
  await gridClick({ action: 'set-model-view', view: 'workspaces' });
  const names = () => [...gridEl.innerHTML.matchAll(/class="workspace-name truncate">([^<]+)/g)].map((m) => m[1]);
  assert.deepEqual(names(), ['agy-lens', 'win-repo', 'Unknown workspace']);
  assert.match(gridEl.innerHTML, /data-sort="cost" aria-pressed="true"/);
  assert.match(gridEl.innerHTML, /width:70\.0%/);
  assert.match(gridEl.innerHTML, /…\/dev\/agent-tools/);
  assert.match(gridEl.innerHTML, /~\/Documents\/projects/);
  assert.match(gridEl.innerHTML, /20 turns · 3\.0k tok/);
  assert.doesNotMatch(gridEl.innerHTML, /data-sort="cache"|data-workspace="\(unknown\)"/);
  await gridClick({ action: 'set-workspace-sort', sort: 'turns' });
  assert.deepEqual(names(), ['win-repo', 'Unknown workspace', 'agy-lens']);
  await gridClick({ action: 'set-workspace-sort', sort: 'tokens' });
  assert.deepEqual(names(), ['Unknown workspace', 'agy-lens', 'win-repo']);
  await gridClick({ action: 'set-workspace-sort', sort: 'cost' });
  assert.equal(names()[0], 'agy-lens');
  await gridClick({ action: 'set-model-view', view: 'sessions' });
  assert.match(gridEl.innerHTML, /sort-btn active" data-action="set-model-sort" data-sort="cache"/);
});

test('workspace filter sends the exact path, stays visible across views, and clears from row or header', async () => {
  const workspace = 'C:\\Users\\alice\\projects\\测试 & #1+';
  const requests = [];
  const { gridEl, click, ctx } = await bootHarness({
    search: '?only=model-cost&expand=all',
    onAnalytics: (params) => {
      requests.push(params);
      const filtered = params.has('workspace');
      return {
        syncMeta: { remoteExcludedByWorkspace: filtered },
        modelCost: {
          models: [{ canonicalId: 'test' }],
          workspaces: filtered ? [{ workspace }] : [{ workspace }, { workspace: '(unknown)' }],
          topSessions: [{ conversationId: 'conv-1', workspace }],
        },
      };
    },
  });
  const chip = ctx.document.getElementById('workspace-filter');
  const toggle = () => click('modules-grid', { action: 'toggle-workspace', workspace });
  await click('modules-grid', { action: 'set-model-view', view: 'workspaces' });
  assert.match(gridEl.innerHTML, /未知工作区/);
  const before = requests.length;
  await click('modules-grid', { action: 'toggle-workspace', workspace: '(unknown)' });
  assert.equal(requests.length, before);
  assert.match(gridEl.innerHTML, /0\.0%/);
  assert.doesNotMatch(gridEl.innerHTML, /NaN|Infinity/);
  assert.match(gridEl.innerHTML, /data-action="toggle-workspace" data-workspace="C:\\Users\\alice\\projects\\测试 &amp; #1\+"/);
  assert.equal(requests.at(-1).has('workspace'), false);
  await toggle();
  assert.equal(requests.at(-1).get('workspace'), workspace);
  assert.match(gridEl.innerHTML, /aria-pressed="true"/);
  assert.equal(chip.title, workspace);
  assert.match(chip.innerHTML, /测试 &amp; #1\+/);
  assert.match(chip.innerHTML, /仅本机/);
  await toggle();
  assert.equal(requests.at(-1).has('workspace'), false);
  assert.ok(chip.classList.contains('hidden'));
  await toggle();
  await click('modules-grid', { action: 'set-model-view', view: 'sessions' });
  assert.match(gridEl.innerHTML, /data-action="inspect-session" data-conv-id="conv-1"/);
  assert.equal(chip.classList.contains('hidden'), false);
  await click('workspace-filter');
  assert.equal(requests.at(-1).has('workspace'), false);
  assert.ok(chip.classList.contains('hidden'));
});

test('expanded request log follows the raw analytics workspace and resets pagination on set and clear', async () => {
  const workspace = 'file:///tmp/My%20Work/测试 & #1+';
  const pages = [];
  let analyticsWorkspace;
  const { click } = await bootHarness({
    search: '?only=model-cost,request-speed&expand=all',
    onAnalytics: (params) => {
      analyticsWorkspace = params.get('workspace');
      return { requestSpeed: { totals: { requests: 60 } } };
    },
    onRequests: (params) => {
      const page = Number(params.get('page'));
      pages.push([params.get('workspace'), page]);
      return { page, total: 60, items: [] };
    },
  });
  const goToPage = (page) => click('modules-grid', { action: 'req-page-nav', page });
  await goToPage('3');
  assert.deepEqual(pages.at(-1), [null, 3]);
  await click('modules-grid', { action: 'toggle-workspace', workspace });
  assert.equal(analyticsWorkspace, workspace);
  assert.deepEqual(pages.at(-1), [analyticsWorkspace, 1]);
  await goToPage('2');
  assert.deepEqual(pages.at(-1), [workspace, 2]);
  await click('workspace-filter');
  assert.equal(analyticsWorkspace, null);
  assert.deepEqual(pages.at(-1), [null, 1]);
});

test('clearing the workspace keeps the expanded request log and analytics on peers_only', async () => {
  const analytics = [];
  const requests = [];
  const { click } = await bootHarness({
    search: '?only=model-cost,request-speed&expand=all',
    deviceScope: 'peers_only',
    onAnalytics: (params) => {
      analytics.push([params.get('deviceScope'), params.get('workspace')]);
      return { requestSpeed: { totals: { requests: 0 } } };
    },
    onRequests: (params) => {
      requests.push([params.get('deviceScope'), params.get('workspace')]);
      return { page: 1, total: 0, items: [] };
    },
  });
  await click('modules-grid', { action: 'toggle-workspace', workspace: '/project' });
  await click('workspace-filter');
  assert.deepEqual(analytics.slice(-2), [['peers_only', '/project'], ['peers_only', null]]);
  assert.deepEqual(requests.slice(-2), analytics.slice(-2));
});

test('Pricing notices open a collapsed pricing section at the right editable model', async () => {
  const canonicalId = 'gemini-4-neon-preview';
  const targetCanonicalId = 'gemini-4-neon';
  const pricingNotices = {
    autoMerged: [{ canonicalId, targetCanonicalId, matchedBy: 'variant_suffix', turns: 2 }],
    unpriced: [{ canonicalId: 'unpriced-<bad>', turns: 1 }],
  };
  const { gridEl, click, settingsBodyEl } = await bootHarness({
    search: '?only=model-cost',
    expanded: { 'model-cost': true },
    initialUiState: {
      collapsedSections: { 'settings:pricing': true },
    },
    onAnalytics: () => ({
      modelCost: {
        pricingNotices,
        models: [
          {
            canonicalId,
            displayName: 'Gemini 4 Neon (High)',
            inheritedFrom: targetCanonicalId,
            matchedBy: 'variant_suffix',
            pricingSource: 'default',
            turns: 2,
            costUsd: 0.42,
            uncachedIn: 1000,
            cacheRead: 0,
            totalOut: 500,
            cacheHitRatio: 0,
          },
        ],
      },
    }),
    onPricing: () => ({ models: [
      { canonicalId, autoMerged: true, matchedCanonicalId: targetCanonicalId, inputPer1m: 3 },
      { canonicalId: 'unpriced-<bad>', unpriced: true, source: 'unpriced' },
    ] }),
  });
  assert.match(gridEl.innerHTML, /class="pill xs outline mono model-raw-id"[^>]*>gemini-4-neon-preview</);
  assert.match(gridEl.innerHTML, /class="pill outline pricing-inherited"[^>]*>继承定价</);
  assert.match(gridEl.innerHTML, /发现新模型 gemini-4-neon-preview.*gemini-4-neon 单价计费/);
  assert.match(gridEl.innerHTML, /发现未定价新模型 unpriced-&lt;bad&gt;/);
  assert.match(gridEl.innerHTML, /自定义单价/);
  await click('modules-grid', { action: 'open-model-pricing', id: canonicalId });
  assert.match(settingsBodyEl.innerHTML, /继承 → gemini-4-neon/);
  assert.match(settingsBodyEl.innerHTML, /class="pricing-editor"[^>]+data-id="gemini-4-neon-preview"/);
});
