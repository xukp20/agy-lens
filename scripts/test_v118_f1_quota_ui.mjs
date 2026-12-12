import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { loadPricingState } from '../sidecars/lens_panel/lib/pricing.mjs';
import { getQuotaStatus, getQuotaCalibrationDetail } from '../sidecars/lens_panel/lib/quota.mjs';

const read = (file) => readFileSync(new URL('../sidecars/lens_panel/web/' + file, import.meta.url), 'utf8');
const app = read('app.js');
const section = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)));
const now = new Date(2026, 11, 12, 10).getTime();
const hour = 3600000;

function harness(lang = 'en') {
  const requests = [];
  const state = {
    query: { lang }, config: {}, uiState: { miniModules: ['quotaDualBars'] },
    quotaData: { accountId: 'default', counts: { anchors: 51 }, summaries: [] },
    quotaDetails: {}, quotaAnchorWinFilter: 'all', quotaEstimation: { data: {} },
    quotaForm: { pool: 'gemini', windowType: '7d', resetInput: '', captureOffsetMin: 0 },
    quotaFormOpen: null, accountsState: { activeBySource: {}, accounts: [] },
    accountId: 'all', accSwitchForm: {}, viewportWidth: 310,
  };
  const ctx = vm.createContext({
    window: {}, state, URLSearchParams, isReadOnlyMode: () => false,
    Date: class extends Date { static now() { return now; } },
    renderGrid() {}, renderSettingsIfNotEditing() {}, notifyPeerTabs() {},
    rawPostJson: async () => ({}),
    getJson(path) {
      const request = { url: new URL(path, 'http://localhost'), ...Promise.withResolvers() };
      requests.push(request);
      return request.promise;
    },
  });
  for (const name of ['i18n', 'format', 'quota_ui', 'mini_ui']) {
    vm.runInContext(read('modules/' + name + '.js'), ctx);
  }
  const modules = ctx.window.__AGY_LENS_MODULES__;
  const { t } = modules.i18n.createI18n({ state });
  const fmt = modules.format.createFormatHelpers({ state, t });
  const options = { state, t, fmt, isReadOnlyMode: ctx.isReadOnlyMode, renderQuotaAutoBar: () => '', renderCustomDropdown: () => '' };
  const quotaUi = modules.quotaUi.createQuotaUi(options);
  const mini = modules.miniUi.createMiniUi(options);
  Object.assign(ctx, { t, quotaUi }, fmt);
  for (const [start, end] of [
    ['async function postJson(', 'async function patchJson('],
    ['let quotaRequestId =', 'async function fetchRequestsPage('],
    ['async function ensureQuotaOverviewByAccount(', 'async function syncSharedStateFromServer('],
    ['function updateAccountsState(', 'function renderAccountBar('],
    ['function renderAccountSwitchTarget(', 'function renderSwitchNoticeBanner('],
  ]) vm.runInContext(section(start, end), ctx);
  return { state, ctx, requests, quotaUi, mini, t };
}

function summary(status, etaRange = null) {
  return {
    pool: 'gemini', windowType: '5h', latestAnchor: { capturedAt: now, remainingPct: 55 },
    cycleWindowStart: now - hour, cycleResetAt: now + 4 * hour, evenUsePaceRatio: 2,
    estimation: { status: 'ok', estimatedPoolUsd: 60 },
    pacing: { status, limitingWindow: status === 'uncertain' ? null : '5h', etaRange },
  };
}

test('compact polling preserves standard and Mini cards with thousands of anchors and loads real calibration on demand', async (t) => {
  const { db } = openTelemetryCacheDb('', { readOnly: true, forceEphemeralMemory: true });
  t.after(() => db.close());
  const pricing = loadPricingState('/tmp/agy-lens-test-nonexistent-dir');
  const insert = db.prepare(`INSERT INTO quota_anchors
    (pool, window_type, account_id, captured_at, remaining_pct, precision_step, reset_at, reset_source, created_at)
    VALUES ('gemini','5h','default',?,?,0.1,?,'explicit',?)`);
  for (let i = 0; i < 2500; i++) {
    const reset = now + hour - Math.floor(i / 50) * 5 * hour;
    const at = reset - hour - (i % 50) * 120000;
    insert.run(at, 40 + i % 50, reset, at);
  }
  const opts = { estimationSettings: { mode: 'hierarchical' } };
  const full = getQuotaStatus(db, pricing, opts, now);
  const compact = getQuotaStatus(db, pricing, { ...opts, compact: true }, now);
  const bytes = Buffer.byteLength(JSON.stringify(compact));
  t.diagnostic(`2,500 anchors, ${bytes} bytes`);
  assert.ok(bytes < 40000);
  const { ctx, requests, state, quotaUi, mini } = harness();
  state.quotaData = full;
  const card = quotaUi.renderQuotaBudget(false).body;
  const miniCard = mini.renderMiniShell();
  const poll = ctx.fetchCompactQuota();
  assert.equal(requests[0].url.pathname, '/api/quota/anchors');
  assert.equal(requests[0].url.searchParams.get('compact'), '1');
  requests[0].resolve(compact);
  await poll;
  assert.equal(quotaUi.renderQuotaBudget(false).body, card);
  assert.equal(mini.renderMiniShell(), miniCard);
  assert.match(miniCard, /mini-quota-card/);
  const expanded = quotaUi.renderQuotaBudget(true).body;
  assert.match(expanded, /Anchor history \(2500\)/);
  assert.doesNotMatch(expanded, /id="quota-anchor-form"|class="calib-lab-body"/);
  assert.equal(requests.length, 1);
  const key = 'gemini:5h';
  const pending = ctx.loadQuotaDetail(key);
  const query = requests[1].url;
  assert.equal(query.pathname, '/api/quota/calibration');
  assert.deepEqual(Object.fromEntries(query.searchParams), { pool: 'gemini', window: '5h', account: 'default' });
  const detail = getQuotaCalibrationDetail(db, pricing, { ...opts, pool: 'gemini', windowType: '5h' }, now);
  assert.ok(detail?.subsets.base);
  requests[1].resolve(detail);
  await pending;
  assert.match(quotaUi.renderQuotaBudget(true).body, /class="calib-lab-body"/);
});

for (const lang of ['en', 'zh-CN']) {
  test(`${lang} forecast and radio descriptions use backend ranges only, including across midnight`, () => {
    const { ctx, state, t, quotaUi } = harness(lang);
    const account = { id: 'a', name: 'A' };
    for (const status of ['ahead', 'on-track', 'surplus-expiring', 'uncertain', 'exhausted']) {
      const hasEta = !['uncertain', 'exhausted'].includes(status);
      const s = summary(status, hasEta ? [now + hour, now + 15 * hour] : null);
      state.quotaData.summaries = [s];
      const pop = quotaUi.buildQuotaDetailPopoverHtml('gemini', true);
      const row = ctx.renderAccountSwitchTarget(account, [s], 'remaining', { detected: true, recommended: false });
      for (const text of [pop, row]) {
        assert.ok(text.includes(t('quotaDetail.' + status)));
        assert.equal(text.includes('12-12 11:00–12-13 01:00'), hasEta);
        assert.equal(text.includes(t('quotaDetail.limit', { win: '5h' })), status !== 'uncertain');
        if (!hasEta) assert.doesNotMatch(text, /Depletion|预计耗尽|deplete in|耗尽时间/);
      }
      assert.ok(row.includes(t('accounts.targetDetected')));
      assert.doesNotMatch(row, />Rec<|>推荐</);
      assert.ok(!quotaUi.renderQuotaBudget(false).body.includes(t('quotaDetail.' + status)));
    }
    assert.equal(quotaUi.formatPacing(summary('ahead', [now, null])).eta, '');
    assert.match(quotaUi.formatPacing(summary('ahead', [now, now + hour])).eta, /12-12 10:00–11:00/);
  });
}

test('overview honors backend pool winners, no-winner and exhaustion without frontend ranking', () => {
  const { state, quotaUi, t } = harness();
  state.accountsState.multiAccountActive = true;
  const byAccount = ['a', 'b'].map((id, i) => ({
    account: { id, name: id },
    summaries: ['7d', '5h'].map((windowType) => ({
      ...summary('uncertain'), windowType, projectedRemainingPct: i ? 25 : 90,
    })),
  }));
  const data = state.quotaData = { byAccount, recommendation: { bestGeminiId: 'b' } };
  const badge = t('accounts.bestGeminiPill');
  const cards = () => quotaUi.renderQuotaBudget(false).body.split('</button>');
  assert.ok(!cards()[0].includes(badge) && cards()[1].includes(badge));
  byAccount[1].summaries[0].projectedRemainingPct = 0;
  assert.ok(!cards().join('').includes(badge));
  byAccount[1].summaries[0].projectedRemainingPct = 25;
  data.recommendation = { bestGeminiId: '' };
  assert.ok(!cards().join('').includes(badge));
  delete data.recommendation;
  assert.equal(quotaUi.readRecommendation(data).bestGeminiId, '');
});

const page = (id, nextCursor = null) => ({
  items: [{ id, pool: 'gemini', windowType: '5h', capturedAt: now, remainingPct: 50 }],
  totalCount: 51, nextCursor, hasMore: Boolean(nextCursor),
});

function pickerHarness() {
  const { ctx, state, requests } = harness();
  const accounts = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  state.accountsState = { accounts, activeAccounts: accounts, multiAccountActive: true, activeBySource: { cli: 'b' } };
  const classes = new Set(['hidden']);
  const pop = {
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    querySelector() { return null; },
  };
  ctx.dom = { accountSwitchPopover: pop };
  ctx.positionAccountSwitchPopover = () => {};
  const entry = (account, remainingPct) => ({
    account, summaries: [{ pool: 'gemini', windowType: '7d', latestAnchor: { remainingPct } }],
  });
  return { ctx, state, requests, accounts, pop, entry };
}

test('the switch picker retires a 40% recommendation when an account poll reports 0%', async () => {
  const { ctx, state, requests, accounts, pop, entry } = pickerHarness();
  const initial = {
    dataRev: 1, byAccount: [entry(accounts[0], 40), entry(accounts[1], 20)],
    recommendation: { bestGeminiId: 'a' },
  };
  const first = ctx.fetchCompactQuota();
  requests[0].resolve(initial);
  await first;
  const stale = ctx.ensureQuotaOverviewByAccount({ force: true });
  state.accountId = 'a';
  const poll = ctx.fetchCompactQuota();
  assert.equal(requests[2].url.searchParams.get('account'), 'a');
  const exhausted = entry(accounts[0], 0);
  requests[2].resolve({ accountId: 'a', dataRev: 2, summaries: exhausted.summaries });
  await poll;
  requests[1].resolve(initial);
  await stale;
  state.accSwitchOpen = true;
  ctx.renderAccountSwitchPopover();
  const rowA = () => pop.innerHTML.match(/<button [^>]*data-account-id="a"[^>]*>[\s\S]*?<\/button>/)[0];
  assert.doesNotMatch(rowA(), /recommended|40%/);
  assert.match(rowA(), />0%</);
  assert.equal(requests[3].url.searchParams.get('account'), 'all');
  requests[3].resolve({
    dataRev: 2, byAccount: [exhausted, entry(accounts[1], 20)], recommendation: { bestGeminiId: 'b' },
  });
  await state.quotaOverviewInflight;
  assert.doesNotMatch(rowA(), /recommended|40%/);
  assert.match(pop.innerHTML, /recommended[^>]*data-account-id="b"/);
});

test('reopening the picker refreshes B when only B exhausted its quota while viewing A', async () => {
  const { ctx, state, requests, accounts, pop, entry } = pickerHarness();
  state.accountsState.activeBySource.cli = 'a';
  state.accountId = 'a';
  const a = entry(accounts[0], 20);
  const initial = { dataRev: 1, byAccount: [a, entry(accounts[1], 40)], recommendation: { bestGeminiId: 'b' } };
  const pollA = async (dataRev) => {
    const poll = ctx.fetchCompactQuota();
    requests.shift().resolve({ accountId: 'a', dataRev, summaries: a.summaries });
    await poll;
  };
  await pollA(1);
  state.quotaOverview = initial;
  state.accSwitchOpen = true;
  ctx.renderAccountSwitchPopover();
  assert.doesNotMatch(pop.innerHTML, />Rec</);
  requests.shift().resolve(initial);
  await state.quotaOverviewInflight;
  assert.match(pop.innerHTML, /recommended[^>]*data-account-id="b"/);
  state.accSwitchOpen = false;
  ctx.renderAccountSwitchPopover();

  await pollA(2);
  assert.equal(state.quotaOverview, null);
  state.accSwitchOpen = true;
  ctx.renderAccountSwitchPopover();
  assert.doesNotMatch(pop.innerHTML, />Rec<|40%/);
  const fresh = requests.shift();
  assert.equal(fresh.url.searchParams.get('account'), 'all');
  fresh.resolve({ dataRev: 2, byAccount: [a, entry(accounts[1], 0)], recommendation: { bestGeminiId: 'a' } });
  await state.quotaOverviewInflight;
  assert.match(pop.innerHTML, /recommended[^>]*data-account-id="a"/);
  assert.doesNotMatch(pop.innerHTML, /recommended[^>]*data-account-id="b"|40%/);
  assert.equal(requests.length, 0);
});

test('data revisions replace open switch pages after same-count external edits', async () => {
  const { ctx, state, requests } = harness();
  state.syncedRevs = { data: 1, accounts: 1, config: 0, uiState: 0 };
  state.settingsOpen = true;
  state.popout = {};
  state.pricing = {};
  state.quotaPriors = {};
  ctx.fetchCompanionStatus = async () => {};
  state.quotaData.dataRev = 1;
  state.accountsState.totalSwitchesCount = 51;
  const old = { id: 51, note: 'old', effectiveFromMs: now };
  state.quotaDetails.switches = { items: [old], totalCount: 51, nextCursor: '170000:51' };
  const pending = ctx.loadQuotaDetail('switches', true);
  const stale = requests.shift();
  await ctx.reconcileServerRevs({ ...state.syncedRevs, data: 2 }, { deferDataRev: true });
  const fresh = requests.shift();
  assert.ok(fresh, 'a data-only revision must reload the open switches page');
  assert.equal(fresh.url.pathname, '/api/accounts/switches');
  assert.equal(fresh.url.searchParams.has('cursor'), false);
  const edited = { ...old, note: 'edited', effectiveFromMs: now - hour };
  fresh.resolve({ items: [edited], totalCount: 51 });
  await fresh.promise;
  stale.resolve(page(1));
  await pending;
  assert.deepEqual(Array.from(state.quotaDetails.switches.items), [edited]);
  for (const dataRev of [2, 3]) {
    const poll = ctx.fetchCompactQuota();
    requests.shift().resolve({ ...state.quotaData, dataRev });
    await poll;
    assert.equal(requests.length, dataRev === 2 ? 0 : 1);
  }
  const rendered = Promise.withResolvers();
  ctx.renderSettingsIfNotEditing = rendered.resolve;
  requests.shift().resolve({ items: [old], totalCount: 51 });
  await rendered.promise;
  assert.equal(state.quotaDetails.switches.items[0].note, 'old');
});

test('health invalidates open quota details before compact polling catches up', async () => {
  const { ctx, state, requests } = harness();
  state.syncedRevs = { data: 1, accounts: 0, config: 0, uiState: 0 };
  state.popout = {};
  state.pricing = {};
  state.quotaData.dataRev = 1;
  state.quotaOverview = { dataRev: 1, byAccount: [] };
  state.quotaDetails.anchors = page(1);
  state.quotaDetails['gemini:5h'] = { detail: { activeSubset: 'M' } };
  await ctx.reconcileServerRevs({ ...state.syncedRevs, data: 2 }, { deferDataRev: true });
  assert.equal(state.quotaOverview, null);
  assert.equal(state.quotaDetails.anchors.loading, true);
  assert.equal(state.quotaDetails['gemini:5h'].detail, undefined);
  const poll = ctx.fetchCompactQuota();
  requests[2].resolve({ ...state.quotaData, dataRev: 2 });
  await poll;
  assert.equal(requests.length, 3);
  requests[0].resolve(page(2));
  requests[1].resolve({ activeSubset: 'C' });
  await Promise.all(requests.map((r) => r.promise));
  assert.equal(state.quotaDetails.anchors.items[0].id, 2);
  assert.equal(state.quotaDetails['gemini:5h'].detail.activeSubset, 'C');
});

test('same-count edits, external resets and calibration changes refresh open history and lab', async () => {
  const { ctx, state, requests } = harness();
  const key = 'gemini:5h';
  const s = summary('uncertain');
  s.estimation.calibration = { activeSubset: 'M' };
  state.quotaData = { dataRev: 1, counts: { anchors: 51, globalResets: 0 }, summaries: [s] };
  state.quotaDetails.anchors = page(1);
  state.quotaDetails[key] = { detail: { activeSubset: 'M' } };
  for (const patch of [
    { dataRev: 2 },
    { counts: { anchors: 51, globalResets: 1 } },
    { summaries: [{ ...s, estimation: { calibration: { activeSubset: 'C' } } }] },
  ]) {
    const poll = ctx.fetchCompactQuota();
    requests.shift().resolve({ ...state.quotaData, ...patch });
    await poll;
    assert.equal(state.quotaDetails.anchors.loading, true);
    assert.equal(state.quotaDetails[key].detail, undefined);
    const history = requests.shift();
    const lab = requests.shift();
    assert.equal(history.url.searchParams.get('kind'), 'anchors');
    assert.equal(lab.url.pathname, '/api/quota/calibration');
    const fresh = page(1);
    fresh.items[0].resetAt = now + hour;
    history.resolve(fresh);
    const detail = state.quotaData.summaries[0].estimation.calibration;
    lab.resolve(detail);
    await Promise.all([history.promise, lab.promise]);
    assert.equal(state.quotaDetails.anchors.items[0].resetAt, now + hour);
    assert.equal(state.quotaDetails[key].detail, detail);
  }
  const unchanged = ctx.fetchCompactQuota();
  requests.shift().resolve(structuredClone(state.quotaData));
  await unchanged;
  assert.equal(requests.length, 0);
});

for (const key of ['anchors', 'resets', 'switches']) {
  test(`${key} replaces a loading page when polling advances from 51 to 52`, async () => {
    const { requests, state, ctx } = harness();
    state.accountsState.totalSwitchesCount = 51;
    state.quotaData.counts.globalResets = 51;
    const first = ctx.loadQuotaDetail(key);
    requests.shift().resolve(page(51, '170000:51'));
    await first;
    const pending = ctx.loadQuotaDetail(key, true);
    const stale = requests.shift();
    if (key === 'switches') {
      ctx.updateAccountsState({ ...state.accountsState, totalSwitchesCount: 52 });
    } else {
      const poll = ctx.fetchCompactQuota();
      const counts = { ...state.quotaData.counts, [key === 'anchors' ? 'anchors' : 'globalResets']: 52 };
      requests.shift().resolve({ ...state.quotaData, counts });
      await poll;
    }
    assert.equal(requests.length, 1);
    const fresh = requests.shift();
    assert.equal(fresh.url.searchParams.has('cursor'), false);
    fresh.resolve({ ...page(52), totalCount: 52 });
    await fresh.promise;
    stale.resolve(page(1));
    await pending;
    assert.equal(state.quotaDetails[key].totalCount, 52);
    assert.deepEqual(Array.from(state.quotaDetails[key].items, (item) => item.id), [52]);
  });

  test(`${key} pages seek, retry, append once, and retire stale reads after mutations`, async () => {
    const { requests, state, ctx, quotaUi } = harness();
    const load = (append) => ctx.loadQuotaDetail(key, append);
    const first = load(false);
    const { url } = requests[0];
    assert.equal(url.pathname, key === 'switches' ? '/api/accounts/switches' : '/api/quota/history');
    if (key !== 'switches') assert.equal(url.searchParams.get('kind'), key);
    assert.equal(url.searchParams.get('limit'), '50');
    assert.equal(url.searchParams.has('cursor'), false);
    requests[0].resolve(page(3, '170000:3'));
    await first;
    assert.match(quotaUi.renderDetailFooter(key), /Load more/);
    const second = load(true);
    await load(true);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url.searchParams.get('cursor'), '170000:3');
    requests[1].reject(new Error('offline'));
    await second;
    assert.match(quotaUi.renderDetailFooter(key), /Retry/);
    const retry = load(true);
    assert.equal(requests[2].url.href, requests[1].url.href);
    requests[2].resolve(page(2));
    await retry;
    assert.deepEqual(Array.from(state.quotaDetails[key].items, (item) => item.id), [3, 2]);
    assert.equal(quotaUi.renderDetailFooter(key), '');
    if (key === 'anchors') {
      const html = quotaUi.renderQuotaBudget(true).body;
      assert.match(html, /Anchor history \(51\)/);
      assert.match(html, /data-action="edit-anchor-reset" data-id="2"/);
    }
    const stale = load(false);
    const paths = {
      switches: ['/api/accounts/switch', '/api/accounts/switch/update', '/api/accounts/switch/delete', '/api/accounts/switch/undo'],
      anchors: ['/api/quota/anchors', '/api/quota/anchors/update', '/api/quota/anchors/delete'],
      resets: ['/api/quota/global-resets', '/api/quota/global-resets/delete'],
    };
    for (const path of paths[key]) {
      const before = requests.length;
      await ctx.postJson(path, {});
      assert.equal(requests[before].url.href, url.href);
      requests[before].resolve(page(1));
      await Promise.resolve();
    }
    requests[3].resolve(page(99));
    await stale;
    assert.equal(state.quotaDetails[key].items[0].id, 1);
    ctx.toggleQuotaDetail(key);
    const count = requests.length;
    await ctx.postJson(paths[key][0], {});
    assert.ok(requests.slice(count).every((r) => r.url.pathname !== url.pathname));
  });
}

test('filter, lab and compact requests ignore stale successes and errors, even after A → B → A', async () => {
  const { state, requests, ctx, quotaUi } = harness();
  const old = ctx.loadQuotaDetail('anchors');
  state.quotaAnchorWinFilter = '7d';
  const latest = ctx.loadQuotaDetail('anchors');
  assert.equal(requests[1].url.searchParams.get('window'), '7d');
  requests[1].resolve(page(7));
  requests[0].reject(new Error('stale'));
  await Promise.all([old, latest]);
  assert.equal(state.quotaDetails.anchors.items[0].id, 7);
  assert.equal(state.quotaDetails.anchors.error, false);
  const key = 'gemini:5h';
  state.quotaData.summaries = [summary('uncertain')];
  state.quotaData.summaries[0].estimation.calibration = { activeSubset: 'M' };
  assert.match(quotaUi.renderQuotaBudget(true).body, /toggle-calib-lab"[^>]*aria-expanded="false"/);
  const prior = ctx.loadQuotaDetail(key);
  ctx.toggleQuotaDetail(key);
  const reopened = ctx.loadQuotaDetail(key);
  requests[3].resolve(null);
  requests[2].resolve({ activeSubset: 'O' });
  await Promise.all([prior, reopened]);
  assert.match(quotaUi.renderQuotaBudget(true).body, /No calibration data yet/);
  const pending = ctx.loadQuotaDetail(key);
  const a = ctx.fetchCompactQuota();
  state.accountId = 'b';
  const b = ctx.fetchCompactQuota();
  state.accountId = 'all';
  const current = ctx.fetchCompactQuota();
  requests[7].resolve({ accountId: 'all', byAccount: [], dataRev: 3 });
  requests[6].resolve({ accountId: 'b', dataRev: 2 });
  requests[5].resolve({ accountId: 'all', dataRev: 1 });
  requests[4].resolve({ activeSubset: 'O' });
  await Promise.all([pending, a, b, current]);
  assert.equal(state.quotaData.dataRev, 3);
  assert.equal(state.quotaOverview.dataRev, 3);
  assert.equal(Object.keys(state.quotaDetails).length, 0);
});

test('identity detection preserves the last quota recommendation until a switch actually happens', async () => {
  const { state, ctx, requests } = harness();
  state.accountsState.multiAccountActive = true;
  state.accountId = 'work';
  const first = ctx.ensureQuotaOverviewByAccount();
  const second = ctx.ensureQuotaOverviewByAccount({ force: true });
  const latest = { byAccount: [], recommendation: { bestGeminiId: 'personal' } };
  assert.equal(requests[0].url.searchParams.get('compact'), '1');
  assert.equal(requests[0].url.searchParams.get('account'), 'all');
  requests[1].resolve(latest);
  requests[0].resolve({ byAccount: [], recommendation: { bestGeminiId: 'work' } });
  await Promise.all([first, second]);
  assert.equal(state.quotaOverview, latest);
  ctx.rawPostJson = async () => ({ detection: { step1: { targetAccountId: 'work' } } });
  await ctx.postJson('/api/accounts/detect', {});
  assert.equal(state.quotaOverview, latest);
  await ctx.postJson('/api/accounts/switch/preview', {});
  assert.equal(state.quotaOverview, latest);
  ctx.rawPostJson = async () => ({ detection: { switchEntry: { id: 2 } } });
  await ctx.postJson('/api/accounts/detect', {});
  assert.equal(state.quotaOverview, null);
});
