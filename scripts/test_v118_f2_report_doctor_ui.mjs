import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';

const workspace = '/private/A & B/项目 #1';

async function panel(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-f2-'));
  const { db } = openTelemetryCacheDb(dataDir);
  db.exec(`
    INSERT INTO indexed_files (db_path, conversation_id, source, db_mtime_ms, db_size,
      wal_mtime_ms, wal_size, workspace, indexed_at)
      VALUES ('/private/cache', 'conv', 'cli', 0, 0, 0, 0, '${workspace}', 1000);
    INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, pool)
      VALUES ('conv', 1, 'cli', 2000, 'gemini-4-neon', 'gemini');
  `);
  db.close();
  const server = await startStandaloneServer({ port: 0, readOnly: true, dataDir });
  t.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const requests = [];
  const downloads = [];
  const copies = [];
  const listeners = {};
  const controls = { format: {}, groupBy: {}, redact: {}, targetPath: { value: '' } };
  const saved = { hidden: true }, target = { hidden: true }, path = {};
  const events = new Map();
  const status = { classList: { add() {}, remove() {} } };
  const popover = {
    style: {}, setAttribute() {}, offsetHeight: 180, offsetWidth: 286,
    hidePopover() { listeners.beforetoggle({ newState: 'closed' }); },
    addEventListener(type, fn) { listeners[type] = fn; },
    querySelector(selector) {
      if (selector === '.report-saved') return saved;
      if (selector === '.report-target') return target;
      if (selector === '.report-path') return path;
      if (selector === '[role="status"]') return status;
      return controls[selector.match(/name="(\w+)"/)[1]];
    },
    querySelectorAll() { return Object.values(controls); },
  };
  const settings = { addEventListener(type, fn) { listeners.settings = fn; } };
  const nodes = {
    'settings-body': settings,
    'report-trigger': { setAttribute() {}, getBoundingClientRect: () => ({ right: 260, top: 170, bottom: 200 }) },
  };
  const document = {
    documentElement: { lang: 'en' },
    body: { appendChild(node) { nodes[node.id] = node; } },
    createElement: () => popover,
    getElementById: (id) => nodes[id],
  };
  const window = {
    innerWidth: 310, innerHeight: 600,
    addEventListener(type, fn, options) { events.set(type, { fn, options }); },
    removeEventListener(type, fn) { if (events.get(type)?.fn === fn) events.delete(type); },
    __AGY_LENS_API_TRANSPORT__(path, opts) {
      requests.push([opts.method, path]);
      return fetch(new URL(path, server.url), opts);
    },
  };
  class MutationObserver {
    constructor(callback) { listeners.mount = callback; }
    observe(target, opts) {
      assert.equal(target, settings);
      assert.equal(opts.childList, true);
      assert.ok(!opts.subtree);
    }
  }
  for (const file of ['i18n', 'format', 'api_client', 'analytics_ui', 'doctor_ui']) {
    const res = await fetch(new URL('/modules/' + file + '.js', server.url));
    assert.equal(res.status, 200);
    runInNewContext(await res.text(), { window, document, MutationObserver, URLSearchParams });
  }
  const M = window.__AGY_LENS_MODULES__;
  M.format.downloadTextBlob = (...args) => Boolean(downloads.push(args));
  M.format.copyTextToClipboard = async (text) => Boolean(copies.push(text));
  const state = {
    runtime: { readOnly: true }, config: { sources: { desktop: false, cli: true } },
    query: { lang: 'en' }, rangeKey: 'custom', customFrom: '1000', customTo: '3000',
    accountId: 'default', workspaceFilter: workspace, deviceScope: 'local_only',
    modelView: 'workspaces', analytics: { modelCost: {} },
  };
  const { t: translate } = M.i18n.createI18n({ state });
  const ui = M.analyticsUi.createAnalyticsUi({
    state, t: translate, isReadOnlyMode: () => true,
    fmt: M.format.createFormatHelpers({ state, t: translate }),
  });
  function open() {
    listeners.beforetoggle({ newState: 'open' });
    listeners.toggle();
    const html = popover.innerHTML;
    const selected = [...html.matchAll(/<option value="(\w+)" selected>/g)].map((m) => m[1]);
    [controls.format.value, controls.groupBy.value] = selected;
    controls.redact.checked = /name="redact" checked/.test(html);
    return html;
  }
  function mount(lang) {
    document.documentElement.lang = lang;
    const slot = nodes['settings-doctor-slot'] = {};
    listeners.mount();
    return slot;
  }
  const report = (action) => listeners.click({ target: { closest: () => ({ dataset: { report: action } }) } });
  const doctor = (action) => listeners.settings({ target: { closest: () => ({ dataset: { doctor: action } }) } });
  const transport = (fn) => { window.__AGY_LENS_API_TRANSPORT__ = fn; };
  return { window, events, nodes, popover, saved, target, path, transport, state, M, ui, requests, downloads, copies, controls, status, open, report, mount, doctor };
}

test('Cost export uses the read-only report API with active filters and safe defaults for all formats', async (t) => {
  const p = await panel(t);
  assert.match(p.ui.renderModelCost(false).badges, /data-stop-card[\s\S]+popovertarget="report-export".*>Export</);
  const html = p.open();
  for (const key of ['model', 'day', 'pool', 'workspaceAlias', 'accountAlias']) {
    assert.ok(html.includes(`value="${key}"`));
  }
  assert.equal(p.controls.format.value, 'md');
  assert.equal(p.controls.groupBy.value, 'workspaceAlias');
  assert.equal(p.controls.redact.checked, true);
  assert.equal(p.requests.length, 0);
  for (const [format, mime, prefix] of [
    ['md', 'text/markdown', /^# Usage report/],
    ['csv', 'text/csv', /^fromMs,toMs/],
    ['json', 'application/json', /^\{/],
  ]) {
    p.controls.format.value = format;
    await p.report('download');
    assert.match(p.status.textContent, /agy-lens report/);
    await p.report('copy');
    const [filename, content, type] = p.downloads.at(-1);
    assert.equal(filename, 'agy-lens-report.' + format);
    assert.equal(type, mime + '; charset=utf-8');
    for (const text of [content, p.copies.at(-1)]) {
      assert.match(text, prefix);
      assert.match(text, /Project /);
      assert.doesNotMatch(text, /private|项目/);
    }
    for (const [method, path] of p.requests.slice(-2)) {
      assert.equal(method, 'GET');
      const url = new URL(path, 'http://localhost');
      assert.equal(url.pathname, '/api/report');
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        format, groupBy: 'workspaceAlias', redact: '1', range: 'custom', from: '1000', to: '3000',
        sources: 'cli', deviceScope: 'local_only', accountId: 'default', workspace,
      });
    }
  }
  assert.equal(p.requests.length, 6);
  assert.equal(JSON.parse(p.copies.at(-1)).totals.turns, 1);
  p.controls.redact.checked = false;
  await p.report('copy');
  assert.match(p.requests.at(-1)[1], /redact=0/);
  assert.equal(JSON.parse(p.copies.at(-1)).rows[0].workspaceAlias, '项目 #1');
  p.state.modelView = 'models';
  p.open();
  assert.equal(p.controls.redact.checked, true);
  assert.equal(p.controls.groupBy.value, 'model');
});

test('Cost export handles incompatible remote filters, empty sources and helper failures inline', async (t) => {
  const p = await panel(t);
  p.open();
  p.state.deviceScope = 'peer:remote';
  p.state.rangeKey = '30d';
  await p.report('download');
  assert.match(p.status.textContent, /workspace filter requires local_only/);
  assert.match(p.requests[0][1], /deviceScope=peer%3Aremote/);
  assert.doesNotMatch(p.requests[0][1], /[?&](from|to)=/);
  assert.equal(p.downloads.length, 0);
  assert.equal(p.controls.format.disabled, false);
  p.state.config.sources.cli = false;
  await p.report('copy');
  assert.equal(p.requests.length, 1);
  assert.equal(p.copies.length, 0);
  p.state.config.sources.desktop = true;
  p.state.workspaceFilter = '';
  p.state.deviceScope = 'local_only';
  p.M.format.copyTextToClipboard = async () => false;
  await p.report('copy');
  assert.equal(p.status.textContent, 'Copy failed');
  p.M.format.downloadTextBlob = () => false;
  await p.report('download');
  assert.equal(p.status.textContent, 'Download failed');
});

test('Doctor mounts collapsed, fetches on demand, survives language and slot changes and copies redacted JSON', async (t) => {
  const p = await panel(t);
  let slot = p.mount('en');
  assert.match(slot.innerHTML, /aria-expanded="false"/);
  assert.equal(p.requests.length, 0);
  await p.doctor('toggle');
  assert.match(slot.innerHTML, /aria-expanded="true"/);
  assert.match(slot.innerHTML, /Desktop .*CLI/s);
  assert.match(slot.innerHTML, /SQLite.*KiB.*WAL.*Peers.*Stale.*Fork/s);
  slot = p.mount('zh-CN');
  assert.match(slot.innerHTML, /诊断.*索引.*运行检查.*深度检查.*复制 JSON/s);
  assert.equal(p.requests.length, 1);
  await p.doctor('deep');
  assert.match(slot.innerHTML, /完整性/);
  await p.doctor('copy');
  const snapshot = JSON.parse(p.copies[0]);
  assert.equal(snapshot.storage.quickCheck, 'ok');
  assert.doesNotMatch(p.copies[0], /private|项目|@/);
  await p.doctor('run');
  assert.doesNotMatch(slot.innerHTML, /完整性/);
  await p.doctor('toggle');
  assert.deepEqual(p.requests, [['GET', '/api/doctor'], ['GET', '/api/doctor?deep=1'], ['GET', '/api/doctor']]);
});

test('Doctor shows severity, escapes unknown issues and recovers from transport errors', async (t) => {
  const p = await panel(t);
  const slot = p.mount('en');
  await p.doctor('toggle');
  await p.doctor('copy');
  const snapshot = JSON.parse(p.copies[0]);
  snapshot.sync = { peerCount: 4, staleCount: 2, forkDetected: true };
  snapshot.issues = [{ code: 'sync_fork', severity: 'error' }, { code: 'other', detail: '<unsafe>' }];
  snapshot.severity = 'error';
  p.transport(async () => Response.json(snapshot));
  await p.doctor('run');
  assert.match(slot.innerHTML, /pill bad">Error.*Peers 4.*Stale 2.*Fork · Yes.*history fork.*&lt;unsafe&gt;/s);
  p.transport(async () => Response.error());
  await p.doctor('run');
  assert.match(slot.innerHTML, /Could not load diagnostics/);
  p.transport(async () => Response.json({ ...snapshot, severity: 'ok', issues: [] }));
  await p.doctor('run');
  assert.match(slot.innerHTML, /pill ok">OK/);
  assert.doesNotMatch(slot.innerHTML, /doctor-issues/);
});

test('Report follows replaced triggers, flips as it grows and detaches listeners off screen', async (t) => {
  const p = await panel(t);
  p.open();
  assert.equal(p.events.get('scroll').options.capture, true);
  assert.equal(p.events.get('scroll').options.passive, true);
  assert.equal(p.popover.style.top, '205px');
  const rect = { top: 350, bottom: 380, right: 320 };
  p.nodes['report-trigger'] = { setAttribute() {}, getBoundingClientRect: () => rect };
  p.events.get('scroll').fn();
  assert.equal(p.popover.style.top, '385px');
  p.popover.offsetHeight = 300;
  p.events.get('resize').fn();
  assert.equal(p.popover.style.top, '45px');
  rect.top = 601;
  p.events.get('scroll').fn();
  assert.equal(p.events.size, 0);
  rect.top = 350;
  p.open();
  delete p.nodes['report-trigger'];
  p.events.get('resize').fn();
  assert.equal(p.events.size, 0);
});

test('Writable report saves filters, handles cancel and headless separately and downloads the saved file', async (t) => {
  const p = await panel(t);
  p.state.runtime.readOnly = false;
  p.window.top = {};
  const calls = [];
  const fileName = 'report.md', filePath = '/tmp/' + fileName;
  p.transport(async (url, opts) => {
    const data = opts.body && JSON.parse(opts.body);
    calls.push([url, data]);
    if (url.includes('download?')) return new Response('saved text', { headers: { 'content-type': 'text/markdown' } });
    if (url.endsWith('/open')) return Response.json({ ok: false, headless: true });
    if (url.endsWith('/save-as') && !data.targetPath) return Response.json({ ok: false, cancelled: true });
    return Response.json({ ok: true, fileName, filePath: data.targetPath || filePath });
  });
  p.open();
  await p.report('download');
  assert.equal(calls[0][0], '/api/report/export');
  assert.equal(calls[0][1].workspace, workspace);
  assert.equal(calls[0][1].format, 'md');
  assert.equal(p.path.textContent, filePath);
  assert.equal(p.saved.hidden, false);
  await p.report('copyPath');
  assert.deepEqual(p.copies, [filePath]);
  await p.report('saveAs');
  assert.deepEqual(calls.at(-1)[1], { sourceFileName: fileName, suggestedName: fileName });
  assert.equal(p.status.textContent, 'Cancelled');
  assert.equal(p.target.hidden, true);
  await p.report('open');
  assert.equal(p.target.hidden, false);
  p.controls.targetPath.value = '/tmp/out.md';
  await p.report('savePath');
  assert.deepEqual(calls.at(-1)[1], { sourceFileName: fileName, targetPath: '/tmp/out.md' });
  assert.match(p.status.textContent, /out.md/);
  await p.report('browser');
  assert.equal(calls.at(-1)[0], '/api/sync/exports/download?fileName=report.md');
  assert.deepEqual(p.downloads[0], [fileName, 'saved text', 'text/markdown']);
  assert.match(p.status.textContent, /embedded sidebar/);
});
