/**
 * Unit & integration tests for C6: Tier Priors Registry & Hardened Read-Only GitHub Sync.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  MAX_REMOTE_BYTES,
  REMOTE_PRIORS_URL,
  getCurrentPricingVersion,
  getEffectiveTierPriors,
  getRemoteTierPriorsPath,
  getTierPriorFor,
  loadBundledTierPriors,
  resetTierPriorOverrides,
  saveTierPriorOverrides,
  syncTierPriorsFromGitHub,
  validateTierPriorsPayload,
} from '../sidecars/lens_panel/lib/quota_priors.mjs';
import { createLensRuntime } from '../sidecars/lens_panel/lib/server_core.mjs';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';

function rawHttp({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // ignore
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('C6: bundled priors match exact community defaults, keep unverified pools strictly null, and align pricingVersion', () => {
  const bundled = loadBundledTierPriors();
  const currentVer = getCurrentPricingVersion();
  assert.equal(bundled.schemaVersion, 1);
  assert.equal(bundled.pricingVersion, currentVer);

  assert.equal(bundled.tiers.pro.gemini['7d'].usd, 100);
  assert.deepEqual(bundled.tiers.pro.gemini['7d'].rangeUsd, [80, 120]);
  assert.equal(bundled.tiers.pro.gemini['7d'].logSd, 0.45);
  assert.equal(bundled.tiers.pro.gemini['5h'].usd, 25);
  assert.equal(bundled.tiers.pro.gemini.ratio7dTo5h.value, 4.0);
  assert.equal(bundled.tiers.pro['3p']['7d'].usd, 5);
  assert.equal(bundled.tiers.pro['3p']['5h'].usd, 2.5);
  assert.equal(bundled.tiers.pro['3p'].ratio7dTo5h.value, 2.0);

  assert.equal(bundled.tiers.ultra_5x.gemini['7d'].usd, 600);
  assert.equal(bundled.tiers.ultra_5x.gemini['5h'].usd, 150);
  assert.equal(bundled.tiers.ultra_5x['3p']['7d'].usd, 25);
  assert.equal(bundled.tiers.ultra_5x['3p']['5h'].usd, 12.5);

  assert.equal(bundled.tiers.ultra_20x.gemini['7d'].usd, 2400);
  assert.equal(bundled.tiers.ultra_20x.gemini['5h'].usd, 600);
  assert.equal(bundled.tiers.ultra_20x['3p']['7d'].usd, 50);
  assert.equal(bundled.tiers.ultra_20x['3p']['5h'].usd, 25);
  assert.equal(bundled.tiers.ultra_20x['3p'].ratio7dTo5h.value, 2.0);

  for (const nullTier of ['free', 'pro_trial', 'unknown', 'custom']) {
    for (const pool of ['gemini', '3p']) {
      assert.equal(bundled.tiers[nullTier][pool]['7d'], null, `${nullTier}.${pool}.7d must be null`);
      assert.equal(bundled.tiers[nullTier][pool]['5h'], null, `${nullTier}.${pool}.5h must be null`);
      assert.equal(bundled.tiers[nullTier][pool].ratio7dTo5h, null, `${nullTier}.${pool}.ratio7dTo5h must be null`);
    }
  }

  const eff = getEffectiveTierPriors(null);
  assert.equal(eff.pricingMismatch, false);
  assert.equal(eff.source, 'bundled');
});

test('C6: precedence user overrides > valid remote cache > bundled defaults and pricingMismatch detection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-priors-prec-'));
  try {
    const remotePayload = loadBundledTierPriors();
    remotePayload.updatedAt = '2026-12-04';
    remotePayload.pricingVersion = '2026-11-01'; // intentionally older -> mismatch!
    remotePayload.tiers.pro.gemini['7d'].usd = 104;
    remotePayload.tiers.pro.gemini['5h'].usd = 27;

    const syncRes = await syncTierPriorsFromGitHub(dir, {
      fetchFn: async (url, init) => {
        assert.equal(url, REMOTE_PRIORS_URL);
        assert.equal(init.redirect, 'error');
        const text = JSON.stringify(remotePayload);
        return {
          ok: true,
          status: 200,
          redirected: false,
          url: REMOTE_PRIORS_URL,
          headers: new Headers({ 'content-length': String(Buffer.byteLength(text)) }),
          arrayBuffer: async () => Buffer.from(text, 'utf-8'),
        };
      },
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.priors.source, 'remote');
    assert.equal(syncRes.priors.pricingMismatch, true);
    assert.equal(syncRes.priors.tiers.pro.gemini['7d'].usd, 104);
    assert.equal(syncRes.priors.tiers.pro.gemini['5h'].usd, 27);
    assert.equal(syncRes.priors.tiers.ultra_20x['3p']['7d'].usd, 50);

    // Override only pro.gemini.7d -> overrides remote, while pro.gemini.5h stays remote (27)
    const afterOv = saveTierPriorOverrides(dir, {
      pro: { gemini: { '7d': { usd: 118, logSd: 0.4 } } },
    });
    assert.equal(afterOv.source, 'override');
    assert.equal(afterOv.tiers.pro.gemini['7d'].usd, 118);
    assert.equal(afterOv.tiers.pro.gemini['5h'].usd, 27);
    assert.equal(afterOv.entrySources.pro.gemini['7d'], 'override');
    assert.equal(afterOv.entrySources.pro.gemini['5h'], 'remote');

    const proGem = getTierPriorFor(dir, 'pro', 'gemini');
    assert.equal(proGem['7d'].usd, 118);
    assert.equal(proGem['5h'].usd, 27);
    assert.equal(proGem.pricingMismatch, true);

    // Reset overrides -> falls back to remote cache
    const afterReset = resetTierPriorOverrides(dir);
    assert.equal(afterReset.hasOverrides, false);
    assert.equal(afterReset.source, 'remote');
    assert.equal(afterReset.tiers.pro.gemini['7d'].usd, 104);

    // Corrupt remote cache on disk -> silently falls back to bundled defaults
    writeFileSync(getRemoteTierPriorsPath(dir), '{corrupt-json', 'utf-8');
    const afterCorrupt = getEffectiveTierPriors(dir);
    assert.equal(afterCorrupt.source, 'bundled');
    assert.equal(afterCorrupt.tiers.pro.gemini['7d'].usd, 100);
    assert.equal(afterCorrupt.pricingMismatch, false);

    // No stray .tmp.* files left
    assert.equal(readdirSync(dir).some((f) => f.includes('.tmp.')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C6: hardened GitHub sync enforces no-redirect, <32KB limit, schema whitelist, prototype guard, and numeric clamping', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lens-priors-hard-'));
  try {
    // Seed a valid remote cache first so we can verify failures never clobber it
    const validBase = loadBundledTierPriors();
    validBase.tiers.pro.gemini['7d'].usd = 99;
    const seedRes = await syncTierPriorsFromGitHub(dir, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        redirected: false,
        text: async () => JSON.stringify(validBase),
      }),
    });
    assert.equal(seedRes.ok, true);
    assert.equal(getEffectiveTierPriors(dir).tiers.pro.gemini['7d'].usd, 99);

    // 1. Redirect rejection (explicit redirect response + 302 + fetch throwing on redirect)
    const redir1 = await syncTierPriorsFromGitHub(dir, {
      fetchFn: async (_url, init) => {
        assert.equal(init.redirect, 'error');
        return { ok: false, status: 302, redirected: true, type: 'opaqueredirect' };
      },
    });
    assert.equal(redir1.ok, false);
    assert.equal(redir1.code, 'redirect_rejected');
    assert.equal(getEffectiveTierPriors(dir).tiers.pro.gemini['7d'].usd, 99);

    const redirHost = await syncTierPriorsFromGitHub(dir, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        redirected: false,
        url: 'https://evil.example.com/priors.json',
        text: async () => JSON.stringify(validBase),
      }),
    });
    assert.equal(redirHost.ok, false);
    assert.equal(getEffectiveTierPriors(dir).tiers.pro.gemini['7d'].usd, 99);

    // 2. Payload size >= 32768 bytes rejection (both Content-Length and body size)
    const overHeader = await syncTierPriorsFromGitHub(dir, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(MAX_REMOTE_BYTES) }),
        text: async () => JSON.stringify(validBase),
      }),
    });
    assert.equal(overHeader.ok, false);
    assert.equal(overHeader.code, 'payload_too_large');

    const hugeValid = loadBundledTierPriors();
    hugeValid.sourceNote = 'x'.repeat(MAX_REMOTE_BYTES);
    const overBody = await syncTierPriorsFromGitHub(dir, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(hugeValid),
      }),
    });
    assert.equal(overBody.ok, false);
    assert.equal(overBody.code, 'payload_too_large');
    assert.equal(getEffectiveTierPriors(dir).tiers.pro.gemini['7d'].usd, 99);

    // 3. Schema whitelist & prototype pollution rejection
    const protoJsonText =
      '{"schemaVersion":1,"updatedAt":"2026-12-03","pricingVersion":"2026-12-03","__proto__":{"polluted":true},"tiers":{}}';
    const protoSync = await syncTierPriorsFromGitHub(dir, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => protoJsonText,
      }),
    });
    assert.equal(protoSync.ok, false);
    assert.equal(protoSync.code, 'schema_rejected');
    assert.equal(({}).polluted, undefined);

    const unknownField = loadBundledTierPriors();
    unknownField.unexpectedEvil = 'rm -rf /';
    const unknownRes = await syncTierPriorsFromGitHub(dir, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(unknownField),
      }),
    });
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.code, 'schema_rejected');

    const badNeg = loadBundledTierPriors();
    badNeg.tiers.pro.gemini['7d'].usd = -5;
    assert.equal(validateTierPriorsPayload(badNeg).ok, false);

    // 4. Numeric clamping on out-of-bounds positive values
    const clampCand = loadBundledTierPriors();
    clampCand.tiers.pro.gemini['7d'].usd = 500000; // -> clamped to 100000
    clampCand.tiers.pro.gemini['7d'].logSd = 0.01; // -> clamped to 0.1
    clampCand.tiers.pro.gemini.ratio7dTo5h.value = 99; // -> clamped to 20.0
    const clampValid = validateTierPriorsPayload(clampCand);
    assert.equal(clampValid.ok, true);
    assert.equal(clampValid.clamped, true);
    assert.equal(clampValid.data.tiers.pro.gemini['7d'].usd, 100000);
    assert.equal(clampValid.data.tiers.pro.gemini['7d'].logSd, 0.1);
    assert.equal(clampValid.data.tiers.pro.gemini.ratio7dTo5h.value, 20.0);
    assert.equal(getEffectiveTierPriors(dir).tiers.pro.gemini['7d'].usd, 99);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C6: HTTP routes /api/quota/priors* handle GET, overrides, DELETE/reset, sync, and --read-only 403', async () => {
  const dirRw = mkdtempSync(join(tmpdir(), 'agy-lens-priors-http-rw-'));
  const dirRo = mkdtempSync(join(tmpdir(), 'agy-lens-priors-http-ro-'));
  const srvRw = await startStandaloneServer({ host: '127.0.0.1', port: 0, dataDir: dirRw });
  const srvRo = await startStandaloneServer({ host: '127.0.0.1', port: 0, dataDir: dirRo, readOnly: true });

  const remoteMock = loadBundledTierPriors();
  remoteMock.tiers.pro.gemini['7d'].usd = 108;
  const runtimeSync = createLensRuntime({
    dataDir: dirRw,
    priorsSyncFetch: async () => ({
      ok: true,
      status: 200,
      redirected: false,
      text: async () => JSON.stringify(remoteMock),
    }),
  });

  try {
    const getRes = await rawHttp({ port: srvRw.port, path: '/api/quota/priors' });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.tiers.pro.gemini['7d'].usd, 100);

    const postOv = await rawHttp({
      port: srvRw.port,
      method: 'POST',
      path: '/api/quota/priors/overrides',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pro: { gemini: { '7d': { usd: 125, logSd: 0.35 } } } }),
    });
    assert.equal(postOv.status, 200);
    assert.equal(postOv.json.tiers.pro.gemini['7d'].usd, 125);
    assert.equal(postOv.json.hasOverrides, true);

    const badOv = await rawHttp({
      port: srvRw.port,
      method: 'POST',
      path: '/api/quota/priors/overrides',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unknownField: 123 }),
    });
    assert.equal(badOv.status, 400);

    const delOv = await rawHttp({
      port: srvRw.port,
      method: 'DELETE',
      path: '/api/quota/priors/overrides',
    });
    assert.equal(delOv.status, 200);
    assert.equal(delOv.json.hasOverrides, false);
    assert.equal(delOv.json.tiers.pro.gemini['7d'].usd, 100);

    // Sync via registered runtime route with mocked fetch
    let syncHandler = null;
    runtimeSync.registerRoutes((m, p, h) => {
      if (m === 'POST' && p === '/api/quota/priors/sync') syncHandler = h;
    });
    assert.ok(syncHandler);
    const syncOut = await syncHandler();
    assert.equal(syncOut.ok, true);
    assert.equal(syncOut.priors.tiers.pro.gemini['7d'].usd, 108);

    // Read-only mode blocks all write routes with 403 while allowing GET
    const roGet = await rawHttp({ port: srvRo.port, path: '/api/quota/priors' });
    assert.equal(roGet.status, 200);

    for (const [method, path] of [
      ['POST', '/api/quota/priors/overrides'],
      ['DELETE', '/api/quota/priors/overrides'],
      ['POST', '/api/quota/priors/reset'],
      ['POST', '/api/quota/priors/sync'],
    ]) {
      const r = await rawHttp({
        port: srvRo.port,
        method,
        path,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'POST' ? '{}' : null,
      });
      assert.equal(r.status, 403, `${method} ${path} must return 403 in --read-only mode`);
    }
  } finally {
    runtimeSync.close();
    await srvRw.close();
    await srvRo.close();
    rmSync(dirRw, { recursive: true, force: true });
    rmSync(dirRo, { recursive: true, force: true });
  }
});
