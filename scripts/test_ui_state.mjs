import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  DEFAULT_UI_STATE,
  VALID_MINI_MODULES,
  closeUiState,
  flushUiState,
  getUiState,
  patchUiState,
} from '../sidecars/lens_panel/lib/ui_state.mjs';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import {
  WEB_MODULE_FILES,
  computeWebAssetSignature,
  createLensRuntime,
  injectAssetCacheBust,
} from '../sidecars/lens_panel/lib/server_core.mjs';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';
import { detectRemoteHostInfo } from '../sidecars/lens_panel/lib/companion_web.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');
const WEB_DIR = join(ROOT_DIR, 'sidecars', 'lens_panel', 'web');

function rawHttp({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-json response
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function insertTurn(
  db,
  {
    conv = 'aaaaaaaa-1111-2222-3333-444444444444',
    step = 1,
    source = 'cli',
    createdMs,
    completedMs,
    ttftMs = 1500,
    genMs = 2000,
    model = 'gemini-4-neon',
    pool = 'gemini',
    uncached = 10_000,
    cacheRead = 90_000,
    think = 100,
    vis = 300,
  }
) {
  db.prepare(
    `INSERT OR REPLACE INTO turns (
       conversation_id, step_idx, source, created_at_ms, first_token_at_ms, completed_at_ms,
       ttft_ms, gen_ms, raw_model_id, canonical_model_id, display_name, pool,
       provider_request_id, uncached_in, cache_read, cache_create, thinking_out, visible_out, total_out
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'req-1', ?, ?, 0, ?, ?, ?)`
  ).run(
    conv,
    step,
    source,
    createdMs,
    createdMs + ttftMs,
    completedMs,
    ttftMs,
    genMs,
    model,
    model,
    model,
    pool,
    uncached,
    cacheRead,
    think,
    vis,
    think + vis
  );
}

test('C9 ui_state.mjs: persistence, clamping, debounced & atomic flush, and strict rejection of conversationId', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-lens-uistate-'));
  try {
    // Seed corrupted/legacy disk file with forbidden conversation keys
    writeFileSync(
      join(dataDir, 'ui_state.json'),
      JSON.stringify({
        viewMode: 'mini',
        autoMiniBelowPx: 999,
        selectedConversationId: 'forbidden-conv-1',
        conversationId: 'forbidden-conv-2',
        miniModules: ['accountHeader', 'unknownMod', 'accountHeader', 'todaySpend'],
        unknownExtra: 'drop-me',
      }),
      'utf-8'
    );

    const loaded = getUiState(dataDir);
    assert.equal(loaded.viewMode, 'mini');
    assert.equal(loaded.autoMiniBelowPx, 480, 'autoMiniBelowPx must clamp to <= 480');
    assert.deepEqual(loaded.miniModules, ['accountHeader', 'todaySpend']);
    assert.equal('selectedConversationId' in loaded, false);
    assert.equal('conversationId' in loaded, false);
    assert.equal('unknownExtra' in loaded, false);

    // Patch with clamping below min + forbidden keys + prototype pollution attempt
    const patched = patchUiState(
      dataDir,
      {
        viewMode: 'standard',
        autoMiniEnabled: false,
        autoMiniBelowPx: 120,
        activeTab: 'speed',
        analyticsRange: '90d',
        selectedAccountFilter: 'acc_1234',
        collapsedSections: { 'live-context': true, 'settings:accounts': false, 'settings:login-switch': true, __proto__: true },
        selectedConversationId: 'conv-secret',
        conversationId: 'conv-secret-2',
      },
      { debounceMs: 80 }
    );

    assert.equal(patched.viewMode, 'standard');
    assert.equal(patched.autoMiniEnabled, false);
    assert.equal(patched.autoMiniBelowPx, 200, 'autoMiniBelowPx must clamp to >= 200');
    assert.equal(patched.activeTab, 'speed');
    assert.equal(patched.analyticsRange, '30d');
    assert.equal(patched.selectedAccountFilter, 'acc_1234');
    assert.deepEqual(patched.collapsedSections, {
      'live-context': true, 'settings:accounts': false, 'settings:login-switch': true,
    });
    assert.equal('selectedConversationId' in patched, false);
    assert.equal('conversationId' in patched, false);

    // Synchronous flush writes atomically and keeps file < 1 KB
    const flushed = flushUiState(dataDir);
    assert.equal(flushed, true);
    const rawDisk = readFileSync(join(dataDir, 'ui_state.json'), 'utf-8');
    assert.ok(Buffer.byteLength(rawDisk, 'utf-8') < 1024, 'ui_state.json must stay under 1 KB');
    assert.equal(rawDisk.includes('selectedConversationId'), false);
    assert.equal(rawDisk.includes('conversationId'), false);
    assert.equal(rawDisk.includes('conv-secret'), false);

    // Reload from disk in fresh cache state
    closeUiState(dataDir);
    const reloaded = getUiState(dataDir);
    assert.deepEqual(reloaded, patched);
  } finally {
    closeUiState(dataDir);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('C9 HTTP routes: /api/ui-state, /api/mini-summary, /api/companion-web and --read-only 403 guards', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-lens-c9-http-'));
  const { db } = openTelemetryCacheDb(dataDir);
  const now = Date.now();
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const t1 = Math.max(startOfToday + 1000, now - 10 * 60 * 1000);
  const t2 = Math.max(t1 + 4000, now - 5 * 60 * 1000);
  const convId = 'bbbbbbbb-1111-2222-3333-444444444444';
  // Insert 2 turns within both last 5h and today: turn 1 high hit, turn 2 boundary cut (truncation)
  insertTurn(db, {
    conv: convId,
    step: 1,
    createdMs: t1,
    completedMs: t1 + 2500,
    ttftMs: 1000,
    genMs: 1000,
    uncached: 10_000,
    cacheRead: 90_000, // 90%
    think: 100,
    vis: 100, // 200 out
  });
  insertTurn(db, {
    conv: convId,
    step: 2,
    createdMs: t2,
    completedMs: t2 + 3500,
    ttftMs: 2000,
    genMs: 1500,
    uncached: 80_000,
    cacheRead: 20_000, // 20% and cache_read in [5k, 28k] after 90% -> boundary_cut!
    think: 100,
    vis: 200, // 300 out
  });
  db.close();

  const srv = await startStandaloneServer({ host: '127.0.0.1', port: 0, dataDir });
  const roSrv = await startStandaloneServer({ host: '127.0.0.1', port: 0, readOnly: true, dataDir });
  try {
    // 1. GET/PATCH/POST /api/ui-state
    const g0 = await rawHttp({ port: srv.port, path: '/api/ui-state' });
    assert.equal(g0.status, 200);
    assert.equal(g0.json.viewMode, DEFAULT_UI_STATE.viewMode);

    const p1 = await rawHttp({
      port: srv.port,
      method: 'PATCH',
      path: '/api/ui-state',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        viewMode: 'mini',
        autoMiniBelowPx: 280,
        miniModules: [...VALID_MINI_MODULES],
        selectedConversationId: 'never-save-this',
      }),
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.viewMode, 'mini');
    assert.equal(p1.json.autoMiniBelowPx, 280);
    assert.equal('selectedConversationId' in p1.json, false);

    const p2 = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/api/ui-state',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeTab: 'matrix', conversationId: 'also-never-save' }),
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.json.activeTab, 'matrix');
    assert.equal('conversationId' in p2.json, false);

    // 2. GET /api/mini-summary
    const ms = await rawHttp({ port: srv.port, path: '/api/mini-summary?account=all' });
    assert.equal(ms.status, 200);
    assert.equal(ms.json.recent5h.turns, 2);
    assert.equal(ms.json.recent5h.truncations, 1);
    assert.ok(Math.abs(ms.json.recent5h.cacheHitRatio - 0.55) < 0.01);
    assert.equal(ms.json.recent5h.avgTtftMs, 1500);
    // 500 total_out over 2500ms = 200 tok/s
    assert.equal(ms.json.recent5h.decodeTps, 200);
    assert.ok(ms.json.recent5h.costUsd > 0);
    assert.equal(ms.json.today.turns, 2);
    assert.ok(ms.json.today.costUsd > 0);

    // 3. GET/POST /api/companion-web
    const cw0 = await rawHttp({ port: srv.port, path: '/api/companion-web' });
    assert.equal(cw0.status, 200);
    assert.equal(cw0.json.enabled, false);
    assert.equal(cw0.json.port, 19415);
    assert.equal(cw0.json.readOnly, true);

    // 4. --read-only 403 uniform blocking on new write routes
    for (const reqSpec of [
      { method: 'PATCH', path: '/api/ui-state' },
      { method: 'POST', path: '/api/ui-state' },
      { method: 'POST', path: '/api/companion-web' },
    ]) {
      const r = await rawHttp({
        port: roSrv.port,
        method: reqSpec.method,
        path: reqSpec.path,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ viewMode: 'mini', enabled: true }),
      });
      assert.equal(r.status, 403, `${reqSpec.method} ${reqSpec.path} must return 403 in --read-only`);
    }
  } finally {
    await srv.close();
    await roSrv.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('C9 Companion 127.0.0.1 server: live start/serve ?mode=mini, discovery file, port retry, DNS rebinding & readOnly guard', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-lens-companion-'));
  // Occupy a port to verify +1..+20 auto-retry
  const blocker = createServer((_req, res) => res.end('busy'));
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const occupiedPort = blocker.address().port;

  const runtime = createLensRuntime({
    pluginRoot: ROOT_DIR,
    dataDir,
    mode: 'sidecar',
    readOnly: false,
    companionOptions: {
      env: { SSH_CONNECTION: '10.0.0.2 5555 10.0.0.1 22' },
      hostnameOverride: 'remote-dev-box',
    },
  });

  const routeMap = new Map();
  runtime.registerRoutes((method, path, handler) => {
    routeMap.set(`${method.toUpperCase()} ${path}`, handler);
  });

  try {
    // 1. Remote host detection & SSH tunnel command
    const st0 = routeMap.get('GET /api/companion-web')();
    assert.equal(st0.running, false);
    assert.equal(st0.isRemoteHost, true);
    assert.equal(st0.hostname, 'remote-dev-box');
    assert.match(st0.sshTunnelCommand, /^ssh -N -L 127\.0\.0\.1:19415:127\.0\.0\.1:19415 remote-dev-box$/);

    // 2. Start companion on occupiedPort -> must auto-retry to occupiedPort + 1 (or nearby)
    const st1 = await routeMap.get('POST /api/companion-web')({
      enabled: true,
      port: occupiedPort,
      readOnly: true,
    });
    assert.equal(st1.running, true);
    assert.equal(st1.host, '127.0.0.1');
    assert.ok(st1.port > occupiedPort && st1.port <= occupiedPort + 20, `expected port retry above ${occupiedPort}, got ${st1.port}`);
    assert.equal(st1.readOnly, true);
    assert.equal(st1.miniUrl, `http://127.0.0.1:${st1.port}/?mode=mini`);

    // 3. Discovery file exists and matches live server
    const discPath = join(dataDir, 'companion_server.json');
    assert.equal(existsSync(discPath), true);
    const disc = JSON.parse(readFileSync(discPath, 'utf-8'));
    assert.equal(disc.pid, process.pid);
    assert.equal(disc.host, '127.0.0.1');
    assert.equal(disc.port, st1.port);
    assert.equal(disc.readOnly, true);
    assert.equal(disc.miniUrl, st1.miniUrl);

    // 4. Companion serves ?mode=mini HTML + preload.js + registered web modules
    const htmlRes = await rawHttp({ port: st1.port, path: '/?mode=mini' });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text, /\.\/modules\/api_client\.js\?v=[0-9a-f]{12}/);
    assert.match(htmlRes.text, /\.\/modules\/mini_ui\.js\?v=[0-9a-f]{12}/);

    const preloadRes = await rawHttp({ port: st1.port, path: '/preload.js' });
    assert.equal(preloadRes.status, 200);
    assert.match(preloadRes.text, /__AGY_LENS_COMPANION__/);

    const cfgRes = await rawHttp({ port: st1.port, path: '/api/config' });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json.runtime.readOnly, true, 'companion /api/config must reflect companion readOnly=true');

    // 5. Companion rejects DNS rebinding Host & enforces readOnly on writes
    const evilHost = await rawHttp({
      port: st1.port,
      path: '/api/health',
      headers: { Host: `evil.rebind:${st1.port}` },
    });
    assert.equal(evilHost.status, 403);

    const roWrite = await rawHttp({
      port: st1.port,
      method: 'PATCH',
      path: '/api/ui-state',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ viewMode: 'mini' }),
    });
    assert.equal(roWrite.status, 403);

    // 6. Switching companion readOnly=false allows loopback writes while keeping Origin CSRF protection
    const st2 = await routeMap.get('POST /api/companion-web')({ readOnly: false });
    assert.equal(st2.readOnly, false);
    const rwWrite = await rawHttp({
      port: st1.port,
      method: 'PATCH',
      path: '/api/ui-state',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ viewMode: 'mini' }),
    });
    assert.equal(rwWrite.status, 200);
    assert.equal(rwWrite.json.viewMode, 'mini');

    const csrfBlock = await rawHttp({
      port: st1.port,
      method: 'POST',
      path: '/api/ui-state',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ viewMode: 'standard' }),
    });
    assert.equal(csrfBlock.status, 403);

    // 7. Stopping / closing cleans up companion_server.json
    runtime.close();
    assert.equal(existsSync(discPath), false, 'runtime.close() must delete companion_server.json');
  } finally {
    runtime.close();
    await new Promise((r) => blocker.close(() => r()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('C9 UI: WEB_MODULE_FILES, cache-bust, ZH/EN i18n parity, CSP, api_client & mini_ui render smoke test', () => {
  // 1. WEB_MODULE_FILES & index.html script tag parity + cache-busting
  assert.ok(WEB_MODULE_FILES.includes('api_client.js'));
  assert.ok(WEB_MODULE_FILES.includes('mini_ui.js'));
  const indexHtml = readFileSync(join(WEB_DIR, 'index.html'), 'utf-8');
  assert.match(indexHtml, /src="\.\/modules\/api_client\.js"/);
  assert.match(indexHtml, /src="\.\/modules\/mini_ui\.js"/);
  const sig = computeWebAssetSignature(WEB_DIR);
  const busted = injectAssetCacheBust(indexHtml, sig);
  assert.ok(busted.includes(`./modules/api_client.js?v=${sig}`));
  assert.ok(busted.includes(`./modules/mini_ui.js?v=${sig}`));

  // 2. Load frontend modules in VM & check ZH/EN i18n parity + CSP
  const i18nSrc = readFileSync(join(WEB_DIR, 'modules', 'i18n.js'), 'utf-8');
  const fmtSrc = readFileSync(join(WEB_DIR, 'modules', 'format.js'), 'utf-8');
  const apiSrc = readFileSync(join(WEB_DIR, 'modules', 'api_client.js'), 'utf-8');
  const miniSrc = readFileSync(join(WEB_DIR, 'modules', 'mini_ui.js'), 'utf-8');
  const setSrc = readFileSync(join(WEB_DIR, 'modules', 'settings_ui.js'), 'utf-8');
  const appSrc = readFileSync(join(WEB_DIR, 'app.js'), 'utf-8');
  const cssSrc = readFileSync(join(WEB_DIR, 'styles.css'), 'utf-8');

  for (const [name, src] of [
    ['api_client.js', apiSrc],
    ['mini_ui.js', miniSrc],
    ['settings_ui.js', setSrc],
    ['app.js', appSrc],
    ['i18n.js', i18nSrc],
  ]) {
    assert.equal(/\bonclick\s*=/i.test(src), false, `${name} must not contain inline onclick=`);
    assert.equal(/\beval\s*\(/.test(src), false, `${name} must not contain eval()`);
  }

  for (const endpoint of ['/api/ui-state', '/api/mini-summary', '/api/companion-web']) {
    assert.ok(appSrc.includes(endpoint), `app.js must wire ${endpoint}`);
  }
  for (const cls of ['.mini-shell', '.mini-ring-svg', '.mini-q-row', '.mini-capsule', '.popout-url-row']) {
    assert.ok(cssSrc.includes(cls), `styles.css must define ${cls}`);
  }

  const ctx = {
    window: { __AGY_LENS_MODULES__: {} },
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Intl,
    encodeURIComponent,
  };
  vm.createContext(ctx);
  vm.runInContext(i18nSrc, ctx);
  vm.runInContext(fmtSrc, ctx);
  vm.runInContext(apiSrc, ctx);
  vm.runInContext(miniSrc, ctx);

  const { I18N, createI18n } = ctx.window.__AGY_LENS_MODULES__.i18n;
  const { createFormatHelpers } = ctx.window.__AGY_LENS_MODULES__.format;
  const { createApiClient } = ctx.window.__AGY_LENS_MODULES__.apiClient;
  const { createMiniUi } = ctx.window.__AGY_LENS_MODULES__.miniUi;

  function collectKeys(obj, prefix = '') {
    const keys = [];
    for (const [k, v] of Object.entries(obj)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        keys.push(...collectKeys(v, p));
      } else {
        keys.push(p);
      }
    }
    return keys;
  }
  const zhKeys = new Set(collectKeys(I18N['zh-CN']));
  const enKeys = new Set(collectKeys(I18N.en));
  for (const k of zhKeys) assert.ok(enKeys.has(k), `en missing i18n key: ${k}`);
  for (const k of enKeys) assert.ok(zhKeys.has(k), `zh-CN missing i18n key: ${k}`);

  // 3. Pluggable api_client transport hook test
  let capturedCall = null;
  const client = createApiClient({
    transport: async (path, opts) => {
      capturedCall = { path, opts };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  client.patchJson('/api/ui-state', { viewMode: 'mini' });
  assert.equal(capturedCall.path, '/api/ui-state');
  assert.equal(capturedCall.opts.method, 'PATCH');

  // 4. Mini UI render smoke test in both zh-CN & en with all 7 modules + customize popover
  for (const lang of ['zh-CN', 'en']) {
    const nowMs = Date.now();
    const state = {
      query: { lang },
      refreshing: false,
      miniCustomizeOpen: true,
      config: { lang, quotaDisplayMode: 'remaining' },
      runtime: { readOnly: false },
      accountId: 'acc_work',
      accountsState: {
        accounts: [{ id: 'acc_work', name: 'Work Pro', color: '#4eb88e', tier: 'pro', archivedAt: null }],
        activeAccounts: [{ id: 'acc_work', name: 'Work Pro', color: '#4eb88e', tier: 'pro', archivedAt: null }],
        multiAccountActive: false,
      },
      uiState: {
        viewMode: 'mini',
        autoMiniEnabled: true,
        autoMiniBelowPx: 320,
        miniModules: [...VALID_MINI_MODULES],
      },
      session: {
        found: true,
        liveContext: {
          modelId: 'claude-sonnet-4-5',
          displayName: 'Claude Sonnet 4.5',
          contextUsed: 84_000,
          compactLimit: 200_000,
          ratio: 0.42,
          lastTurnDurationMs: 2400,
          lastTurnHitRatio: 0.91,
          lastTurnCold: false,
          truncations: 0,
          lastReplyAtMs: nowMs - 30_000,
        },
      },
      quotaData: {
        summaries: [
          {
            pool: 'gemini',
            windowType: '7d',
            projectedRemainingPct: 82,
            cycleResetAt: nowMs + 3 * 86400 * 1000,
            cycleSpendUsd: 12.5,
            limitingWindow: '7d',
          },
          {
            pool: 'gemini',
            windowType: '5h',
            projectedRemainingPct: 68,
            cycleResetAt: nowMs + 2 * 3600 * 1000,
            cycleSpendUsd: 4.1,
          },
          {
            pool: '3p',
            windowType: '7d',
            projectedRemainingPct: 24,
            cycleResetAt: nowMs + 4 * 86400 * 1000,
            cycleSpendUsd: 5.2,
            limitingWindow: '5h',
          },
          {
            pool: '3p',
            windowType: '5h',
            projectedRemainingPct: 14,
            cycleResetAt: nowMs + 90 * 60 * 1000,
            cycleSpendUsd: 2.3,
          },
        ],
      },
      miniSummary: {
        recent5h: {
          turns: 38,
          cacheHitRatio: 0.86,
          truncations: 1,
          costUsd: 4.2,
          avgTtftMs: 1800,
          decodeTps: 64.2,
        },
        today: {
          turns: 95,
          costUsd: 12.4,
        },
      },
    };

    const { t } = createI18n({ state, normalizeLang: (x) => x });
    const fmt = createFormatHelpers({ state, DEFAULT_CONFIG: state.config, t });
    const miniUi = createMiniUi({ state, t, isReadOnlyMode: () => false, fmt });
    const html = miniUi.renderMiniShell();

    // 36px clockwise SVG ring starting at 12 o'clock
    assert.ok(html.includes('viewBox="0 0 36 36"'));
    assert.ok(html.includes('transform="rotate(-90 18 18)"'));
    assert.ok(html.includes('>42%</text>'));
    assert.ok(html.includes('84.0k') || html.includes('84k'));
    assert.ok(html.includes('200.0k') || html.includes('200k'));
    assert.ok(html.includes('Hit 91%'));
    assert.ok(html.includes('截断 0') || html.includes('Cuts 0'));
    assert.equal(html.includes('✂'), false, 'mini_ui must not use jarring scissor emoji');

    // Dual bars + bottleneck + tooltips (and zero double native title+data-tip overlap!)
    assert.ok(html.includes('data-pool="gemini"'));
    assert.ok(html.includes('data-pool="3p"'));
    assert.ok(html.includes('mini-q-win mono">7d<'));
    assert.ok(html.includes('mini-q-win mono">5h<'));
    assert.ok(html.includes('is-bottleneck'));
    assert.ok(html.includes('data-tip="'));
    assert.equal(
      /data-tip="[^"]*"[^>]*\btitle="/.test(html) || /\btitle="[^"]*"[^>]*data-tip="/.test(html),
      false,
      'mini_ui elements with custom data-tip must not also carry native title= (prevents double tooltips)'
    );

    // Mini switch proposal alert bar surfaces inside mini-shell
    state.switchProposals = { proposal: { id: 'p1', level: 'C', kind: 'new_email', email: 'new@example.com' } };
    const alertHtml = miniUi.renderMiniShell();
    assert.ok(alertHtml.includes('mini-alert-bar is-warn'));
    assert.ok(alertHtml.includes('new@example.com'));
    state.switchProposals = {};

    // Headless Linux auto-detects remote host for SSH tunnel hint
    const headlessRemote = detectRemoteHostInfo({ env: {}, platform: 'linux', hostnameOverride: 'gpu-box' });
    assert.equal(headlessRemote.isRemoteHost, true);
    const localDesktopLinux = detectRemoteHostInfo({ env: { DISPLAY: ':0' }, platform: 'linux', hostnameOverride: 'workstation' });
    assert.equal(localDesktopLinux.isRemoteHost, false);

    // Harmonized unified stats card (5h cache/cuts, usage+tokens, speed, today)
    assert.ok(html.includes('mini-stats-card'));
    assert.ok(html.includes('86%'));
    assert.ok(html.includes('38'));
    assert.ok(html.includes('$4.20'));
    assert.ok(html.includes('1.80s'));
    assert.ok(html.includes('64.2 t/s'));
    assert.ok(html.includes('$12.40'));

    // Rail Mode temporarily disabled while host sidebar enforces minimum width
    state.uiState.viewMode = 'rail';
    assert.equal(miniUi.isRailLayout(), false);
    const railFallbackHtml = miniUi.renderMiniShell();
    assert.ok(railFallbackHtml.includes('mini-shell-inner'));
    assert.ok(!railFallbackHtml.includes('mini-shell-inner is-rail'));
    assert.ok(railFallbackHtml.includes('mini-q-name'));
    state.uiState.viewMode = 'mini';

    // Customize popover checkboxes for all 7 modules
    for (const modId of VALID_MINI_MODULES) {
      assert.ok(html.includes(`data-mini-mod="${modId}"`), `missing customize checkbox for ${modId}`);
    }

    // Fallback bar when accountHeader is unchecked
    state.uiState.miniModules = ['liveContextRing'];
    const fallbackHtml = miniUi.renderMiniShell();
    assert.ok(fallbackHtml.includes('mini-fallback-bar'));
    assert.ok(fallbackHtml.includes('data-action="mini-expand"'));
  }
});

test('wide two-column layout ui_state clamping, observatory axis label collision guard, and CSS invariants', () => {
  // 1. Default values & legacy ui_state.json compatibility + clamping [640, 1600]
  assert.equal(DEFAULT_UI_STATE.autoTwoColEnabled, true);
  assert.equal(DEFAULT_UI_STATE.autoTwoColAbovePx, 680);

  const dataDir = mkdtempSync(join(tmpdir(), 'agy-lens-twocol-'));
  try {
    // Legacy file without autoTwoCol* fields falls back to defaults
    writeFileSync(join(dataDir, 'ui_state.json'), JSON.stringify({ themeMode: 'dark' }), 'utf-8');
    const legacy = getUiState(dataDir);
    assert.equal(legacy.autoTwoColEnabled, true);
    assert.equal(legacy.autoTwoColAbovePx, 680);

    // Clamp below min (520 -> 640) & disable two-col
    const low = patchUiState(
      dataDir,
      { autoTwoColEnabled: false, autoTwoColAbovePx: 520 },
      { debounceMs: 50 }
    );
    assert.equal(low.autoTwoColEnabled, false);
    assert.equal(low.autoTwoColAbovePx, 640);

    // Clamp above max (2400 -> 1600) & re-enable
    const high = patchUiState(
      dataDir,
      { autoTwoColEnabled: true, autoTwoColAbovePx: 2400 },
      { debounceMs: 50 }
    );
    assert.equal(high.autoTwoColEnabled, true);
    assert.equal(high.autoTwoColAbovePx, 1600);

    // Pure theme PATCH omitting autoTwoCol* preserves custom threshold
    const themeOnly = patchUiState(dataDir, { themeMode: 'light' }, { debounceMs: 50 });
    assert.equal(themeOnly.themeMode, 'light');
    assert.equal(themeOnly.autoTwoColAbovePx, 1600);
    assert.equal(themeOnly.autoTwoColEnabled, true);

    // Invalid / blank / array threshold inputs must preserve prior value instead of coercing to 640 or 900
    for (const badVal of ['', '   ', [], [900], {}, true, false, null, 'abc']) {
      const res = patchUiState(dataDir, { autoTwoColAbovePx: badVal }, { debounceMs: 50 });
      assert.equal(
        res.autoTwoColAbovePx,
        1600,
        `invalid autoTwoColAbovePx (${JSON.stringify(badVal)}) must preserve 1600`
      );
    }

    flushUiState(dataDir);
    closeUiState(dataDir);
    const reloaded = getUiState(dataDir);
    assert.equal(reloaded.autoTwoColEnabled, true);
    assert.equal(reloaded.autoTwoColAbovePx, 1600);
    const rawSize = readFileSync(join(dataDir, 'ui_state.json')).length;
    assert.ok(rawSize < 1024, `ui_state.json should stay < 1KB, got ${rawSize}`);
  } finally {
    closeUiState(dataDir);
    rmSync(dataDir, { recursive: true, force: true });
  }

  // 2. Observatory X-axis label collision guard at W=740
  const obsCtx = { window: {} };
  vm.createContext(obsCtx);
  vm.runInContext(readFileSync(join(WEB_DIR, 'modules', 'observatory.js'), 'utf-8'), obsCtx);
  const { selectNonOverlappingAxisLabels } = obsCtx.window.__AGY_LENS_MODULES__.observatory;
  assert.equal(typeof selectNonOverlappingAxisLabels, 'function');

  // Counterexample A: 13 custom hourly buckets at W=740 (plotW=682, step=56.83px, label ~75px)
  const longBuckets = [
    '<10h55m',
    '10h55m-11h55m',
    '11h55m-12h55m',
    '12h55m-13h55m',
    '13h55m-14h55m',
    '14h55m-15h55m',
    '15h55m-16h55m',
    '16h55m-17h55m',
    '17h55m-18h55m',
    '18h55m-19h55m',
    '19h55m-20h55m',
    '20h55m-21h55m',
    '>21h55m',
  ];
  const cmpItems = longBuckets.map((bk, idx) => {
    const x = 34 + (idx / (longBuckets.length - 1)) * 682;
    const isLast = idx === longBuckets.length - 1;
    const isFirst = idx === 0;
    return {
      idx,
      x: isLast ? Math.min(736, x + 6) : isFirst ? Math.max(32, x - 4) : x,
      anchor: isLast ? 'end' : isFirst ? 'start' : 'middle',
      text: bk,
    };
  });
  const cmpKept = selectNonOverlappingAxisLabels(cmpItems, 6);
  assert.ok(cmpKept.has(0) && cmpKept.has(longBuckets.length - 1), 'first and last labels must be kept');
  const cmpMiddleCount = [...cmpKept].filter((i) => i > 0 && i < longBuckets.length - 1).length;
  assert.ok(cmpMiddleCount >= 4, `expected multiple intermediate compare labels to fit at 740px, got ${cmpMiddleCount}`);
  const cmpIntervals = cmpItems
    .filter((it) => cmpKept.has(it.idx))
    .map((it) => {
      const w = Math.max(14, it.text.length * 5.8);
      return it.anchor === 'start'
        ? [it.x, it.x + w]
        : it.anchor === 'end'
          ? [it.x - w, it.x]
          : [it.x - w / 2, it.x + w / 2];
    })
    .sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < cmpIntervals.length; i++) {
    assert.ok(
      cmpIntervals[i][0] >= cmpIntervals[i - 1][1] + 5.9,
      `compare axis labels overlap: ${JSON.stringify(cmpIntervals[i - 1])} vs ${JSON.stringify(cmpIntervals[i])}`
    );
  }

  // Counterexample B: 10 x 5h timeline slices at W=740 (MM-DD HH:mm with end-anchored last label)
  const tlItems = Array.from({ length: 10 }, (_, idx) => {
    const cx = 34 + idx * (684 / 10) + 684 / 20;
    const isLast = idx === 9;
    const isFirst = idx === 0;
    return {
      idx,
      x: isLast ? Math.min(736, cx + 10) : isFirst ? Math.max(34, cx - 10) : cx,
      anchor: isLast ? 'end' : isFirst ? 'start' : 'middle',
      text: `12-0${idx + 1} 05:00`.slice(0, 11),
    };
  });
  const tlKept = selectNonOverlappingAxisLabels(tlItems, 6);
  assert.ok(tlKept.has(9), 'last timeline label must be kept');
  assert.equal(tlKept.has(8), false, 'penultimate 5h label colliding with end-anchored last label must be skipped');
  const tlMiddleCount = [...tlKept].filter((i) => i > 0 && i < 9).length;
  assert.ok(tlMiddleCount >= 3, `expected intermediate timeline labels to be retained at 740px, got ${tlMiddleCount}`);

  // Single-point & colliding first/last boundary cases
  const singleKept = selectNonOverlappingAxisLabels([{ idx: 0, x: 100, anchor: 'middle', text: 'only' }], 6);
  assert.deepEqual([...singleKept], [0]);
  const collideEnds = selectNonOverlappingAxisLabels(
    [
      { idx: 0, x: 40, anchor: 'start', text: '12-01 05:00' },
      { idx: 1, x: 80, anchor: 'end', text: '12-01 10:00' },
    ],
    6
  );
  assert.deepEqual([...collideEnds], [1], 'when first and last collide, last label must win');

  // 3. CSS invariants: decoupled from @media (min-width: 680px), .app unbounded, single-col capped at 860px
  const css = readFileSync(join(WEB_DIR, 'styles.css'), 'utf-8');
  assert.equal(
    /@media \(min-width: 680px\)\s*\{[\s\S]*?\.modules-grid\s*\{[^}]*repeat\(2/.test(css),
    false,
    '@media (min-width: 680px) must not hardcode .modules-grid to 2 columns'
  );
  assert.equal(
    /\.app(?:\.[a-z-]+)*\s*\{[^}]*max-width:/m.test(css),
    false,
    '.app element itself must never set max-width (preserves ResizeObserver clientWidth)'
  );
  assert.match(css, /\.app\.is-single-col-layout\s+\.main[\s\S]*?max-width:\s*860px;/);
});

test('CSS invariant: full-width dropdown wrap does not stretch vertically inside column .field', () => {
  const css = readFileSync(join(WEB_DIR, 'styles.css'), 'utf-8');
  const wrapRule = css.match(/(?:^|\n)\.req-dd-wrap\.full\s*\{([^}]*)\}/);
  assert.ok(wrapRule, 'styles.css must define .req-dd-wrap.full');
  assert.match(wrapRule[1], /flex:\s*none;/, '.req-dd-wrap.full must use flex: none so column-flex parents do not stretch its height');
  assert.doesNotMatch(wrapRule[1], /flex:\s*\d+\s+\d+\s+\d+px/, '.req-dd-wrap.full must not set a pixel flex-basis globally');
  assert.match(
    css,
    /\.field\s*>\s*\.req-dd-wrap\.full\s*>\s*\.req-dd-trigger\s*\{[^}]*height:\s*28px;/,
    'dropdown trigger inside .field should match the 28px input height'
  );
});
