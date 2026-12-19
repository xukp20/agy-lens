import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runDoctorReport } from '../sidecars/lens_panel/lib/doctor.mjs';
import { getAnalytics, openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import {
  buildDynamicEnumMap, calculateTurnCost, computeTurnCostUsd, listLongContextThresholds, listPricingModels,
  loadPricingState, normalizeModelId, resolveRate, resolveRateWithMeta, saveOverride,
} from '../sidecars/lens_panel/lib/pricing.mjs';
import { queryAggregatedSpend } from '../sidecars/lens_panel/lib/turn_query.mjs';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';

const neon = 'gemini-4-neon';
const variant = 'claude-opus-5-5-preview';
const now = Date.now() - 1000;

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-variants-'));
  const { db } = openTelemetryCacheDb(dataDir);
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const insert = db.prepare(`INSERT INTO turns
    (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, model_enum, uncached_in, pool)
    VALUES ('private@example.com', ?, 'cli', ?, ?, ?, ?, 'gemini')`);
  let i = 0;
  const add = (id, num = null, tokens = 100000) => insert.run(++i, now, id, num, tokens);
  return { db, dataDir, add, state: loadPricingState(dataDir) };
}

test('Static aliases and model enums work for old canonical IDs without hiding overrides', (t) => {
  const { state } = fixture(t);
  assert.equal(normalizeModelId('', 1535), neon);
  assert.equal(normalizeModelId('gemini-4-neon-s', 1532), 'gemini-4-neon-s');
  for (const id of ['model-1535', 'gemini-pro-orchestrator-neon']) {
    const rate = resolveRateWithMeta(id, now, state);
    assert.equal(rate.matchedBy, 'alias');
    assert.equal(rate.resolvedCanonicalId, neon);
    assert.equal(rate.autoMerged, false);
    assert.equal(rate.input_per_1m, resolveRate(neon, now, state).input_per_1m);
    state.overrides[id] = { input_per_1m: 19 };
    assert.equal(resolveRateWithMeta(id, now, state).matchedBy, 'override');
    assert.equal(resolveRate(id, now, state).input_per_1m, 19);
  }
  const neonS = resolveRateWithMeta('gemini-4-neon-s', now, state);
  assert.equal(neonS.matchedBy, 'variant_suffix');
  assert.equal(neonS.resolvedCanonicalId, neon);
  assert.equal(neonS.autoMerged, true);
  assert.equal(neonS.input_per_1m, resolveRate(neon, now, state).input_per_1m);
});

test('Only safe suffixes match the longest known base and explicit prices win', (t) => {
  const { state } = fixture(t);
  for (const id of [variant, 'gemini-4-carbon-20261212', 'gemini-4-helium-eap', neon + '-preview-2026-12-12', neon + '-rc2-a']) {
    const rate = resolveRateWithMeta(id, now, state);
    assert.equal(rate.matchedBy, 'variant_suffix');
    assert.equal(rate.autoMerged, true);
    assert.equal(rate.resolvedCanonicalId, id.split('-').slice(0, id.startsWith('claude') ? 4 : 3).join('-'));
  }
  state.overrides['gemini-4-pro'] = { input_per_1m: 7 };
  for (const id of ['gemini-4-pro-2', 'claude-sonnet-5-5-mini', ...[
    'fast', 'thinking', '128', '5-5', 'reasoning', 'flash', 'pro', 'max', 'a-', 'beta-mini', 'preview-12',
  ].map((suffix) => neon + '-' + suffix)]) {
    assert.equal(resolveRate(id, now, state), null, id);
  }
  state.remote.models[variant] = { input_per_1m: 42, output_per_1m: 23 };
  assert.equal(resolveRateWithMeta(variant, now, state).matchedBy, 'exact');
  assert.equal(resolveRateWithMeta(variant + '-beta', now, state).resolvedCanonicalId, variant);
  const opts = { enumTargetMap: new Map([[variant + '-beta', neon]]) };
  assert.equal(resolveRateWithMeta(variant + '-beta', now, state, opts).matchedBy, 'enum');
  state.overrides[variant + '-beta'] = { input_per_1m: 11 };
  assert.equal(resolveRate(variant + '-beta', now, state, opts).input_per_1m, 11);
});

test('Enum learning rejects conflicting targets and variants associated with multiple enums', (t) => {
  const { db, add, dataDir } = fixture(t);
  add(neon, 9001);
  add('new-route', 9001);
  add('another-route', 1535);
  assert.equal(buildDynamicEnumMap(db).get('new-route'), neon);
  assert.equal(loadPricingState(dataDir, db).dynamicEnumMap.get('another-route'), neon);
  add('gemini-4-carbon', 9001);
  add('another-route', 9002);
  assert.equal(buildDynamicEnumMap(db).size, 0);
});

test('SQL long-context bands and per-turn pricing agree for aliases, enum matches and safe suffixes', (t) => {
  const { db, add, dataDir } = fixture(t);
  saveOverride(dataDir, neon, { inputPer1m: 2, longContextThreshold: 100000, inputAbovePer1m: 9 });
  const ids = [neon, 'gemini-4-neon-s', 'model-1535', 'new-route', neon + '-preview'];
  for (const id of ids) {
    add(id, [neon, 'new-route'].includes(id) ? 9001 : null);
    add(id, null, 300000);
  }
  const state = loadPricingState(dataDir, db);
  const thresholds = listLongContextThresholds(state);
  for (const id of ids) assert.deepEqual(thresholds.get(id), [100000]);
  const { spendUsd } = queryAggregatedSpend(db, state, { startExcl: now - 1, endIncl: now });
  let total = 0;
  for (const row of db.prepare('SELECT * FROM turns').iterate()) {
    const cost = calculateTurnCost(row, state);
    assert.equal(cost.costUsd, computeTurnCostUsd(row, state));
    total += cost.costUsd;
  }
  assert.ok(Math.abs(spendUsd - total) < 1e-9);
  assert.ok(Math.abs(total - 14.5) < 1e-9);
});

test('Analytics notices, doctor and editable pricing rows follow live coverage and overrides', (t) => {
  const { db, add, state, dataDir } = fixture(t);
  add(neon, 9001);
  add('new-route', 9001);
  add('new-route', 9001);
  add(variant);
  add('gemini-4-neon-s');
  add('model-1535');
  const doctor = () => runDoctorReport({ cacheDb: db, dataDir, pricingState: loadPricingState(dataDir) });
  assert.equal(doctor().index.unpricedRatio, 0);
  assert.ok(!doctor().issues.some((r) => r.code === 'unpriced_turns'));
  add('unknown-price');
  assert.equal(doctor().index.unpricedRatio, 1 / 7);
  assert.doesNotMatch(JSON.stringify(doctor()), /private|example.com|new-route|unknown-price|agy-variants/);
  const { modelCost } = getAnalytics(db, state, { modules: new Set(['model-cost']) });
  assert.equal(modelCost.unpricedTurns, 1);
  assert.deepEqual(modelCost.pricingNotices.unpriced, [{ canonicalId: 'unknown-price', turns: 1 }]);
  assert.deepEqual(
    modelCost.pricingNotices.autoMerged.sort((a, b) => b.turns - a.turns || a.canonicalId.localeCompare(b.canonicalId)),
    [
      { canonicalId: 'new-route', targetCanonicalId: neon, matchedBy: 'enum', turns: 2 },
      { canonicalId: variant, targetCanonicalId: 'claude-opus-5-5', matchedBy: 'variant_suffix', turns: 1 },
      { canonicalId: 'gemini-4-neon-s', targetCanonicalId: neon, matchedBy: 'variant_suffix', turns: 1 },
    ]
  );
  assert.equal(modelCost.models.find((m) => m.canonicalId === 'gemini-4-neon-s').inheritedFrom, neon);
  const rows = listPricingModels(loadPricingState(dataDir, db)).models;
  assert.equal(rows.find((r) => r.canonicalId === 'new-route').matchedCanonicalId, neon);
  assert.equal(rows.find((r) => r.canonicalId === variant).autoMerged, true);
  assert.equal(rows.find((r) => r.canonicalId === 'unknown-price').unpriced, true);
});

test('HTTP pricing override removes a dynamic notice without reindexing', async (t) => {
  const { dataDir, add } = fixture(t);
  add(variant);
  const server = await startStandaloneServer({ port: 0, dataDir });
  try {
    const api = async (route, data) => (await fetch(new URL('/api/' + route, server.url),
      data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })).json();
    const row = (result) => result.models.find((m) => m.canonicalId === variant);
    const analytics = async () => (await api('analytics?modules=model-cost')).modelCost;
    assert.equal(row(await api('pricing')).autoMerged, true);
    assert.equal((await analytics()).pricingNotices.autoMerged.length, 1);
    const custom = row(await api('pricing/overrides', { canonicalId: variant, override: { inputPer1m: 30 } }));
    assert.equal(custom.source, 'override');
    assert.equal(custom.autoMerged, false);
    const result = await analytics();
    assert.deepEqual(result.pricingNotices, { autoMerged: [], unpriced: [] });
    assert.equal(result.totalCostUsd, 3);
  } finally {
    await server.close();
  }
});
