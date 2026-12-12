import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openTelemetryCacheDb } from '../sidecars/lens_panel/lib/indexer.mjs';
import { startStandaloneServer } from '../sidecars/lens_panel/standalone.mjs';

async function fixture(t, readOnly = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-report-'));
  const { db } = openTelemetryCacheDb(dataDir);
  db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<480)
    INSERT INTO turns (conversation_id, step_idx, source, completed_at_ms, canonical_model_id, pool, uncached_in)
    SELECT 'conv', n, 'cli', 2000, printf('model-%0500d',n), 'gemini', 10 FROM seq`);
  db.close();
  const server = await startStandaloneServer({ dataDir, readOnly, port: 0, basePath: '/panel', token: 'test-token' });
  t.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const request = (path, body) => fetch(new URL('/panel/api/' + path, server.url), {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
  });
  const sync = (path, body) => request('sync/exports/' + path, body);
  return { request, sync, dataDir, dir: join(dataDir, 'exports') };
}

test('Authenticated report export writes large reports locally and downloads matching bytes', async (t) => {
  const { request, sync, dir } = await fixture(t);
  for (const [format, mime] of [['md', 'text/markdown'], ['csv', 'text/csv'], ['json', 'application/json']]) {
    const params = { format, groupBy: 'model', sources: 'cli', from: '1000', to: '3000' };
    const out = await (await request('report/export', params)).json();
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.format, format);
    assert.match(out.fileName, /^agy-lens-report-\d{8}-\d{6}\.(md|csv|json)$/);
    assert.equal(out.dirPath, dir);
    assert.equal(out.filePath, join(dir, out.fileName));
    const download = await sync('download?fileName=' + out.fileName);
    assert.equal(download.headers.get('content-type'), mime + '; charset=utf-8');
    const text = await download.text();
    assert.equal(text, readFileSync(out.filePath, 'utf8'));
    assert.equal(out.bytes, Buffer.byteLength(text));
    if (format === 'json') assert.ok(out.bytes > 256 * 1024, text.slice(0, 1000));
    if (process.platform !== 'win32') assert.equal(statSync(out.filePath).mode & 0o777, 0o600);
  }
  assert.equal((await request('report/export', { format: 'html' })).status, 400);
});

test('Exports preserve JSON strings, use exclusive names and reject unsafe files and directories', async (t) => {
  const { sync, dir, dataDir } = await fixture(t);
  const save = (filename, content) => sync('save', { filename, content });
  const content = ' { "n": 3 }\n';
  const first = await (await save('test.json', content)).json();
  assert.equal(first.ok, true, JSON.stringify(first));
  const next = await (await save('test.json', { n: 4 })).json();
  assert.equal(next.fileName, 'test-2.json');
  assert.equal(readFileSync(first.filePath, 'utf8'), content);
  assert.equal((await save('bad.json', '{')).status, 400);
  for (const name of ['a.md', 'b.csv', 'c.txt']) {
    assert.equal((await save(name, 'hello')).status, 200);
    const targetPath = join(dataDir, name);
    assert.equal((await sync('save-as', { sourceFileName: name, targetPath })).status, 200);
    assert.equal(readFileSync(targetPath, 'utf8'), 'hello');
  }
  const saveAs = (sourceFileName, targetPath) => sync('save-as', { sourceFileName, targetPath });
  assert.equal((await saveAs('a.md', join(dataDir, 'bad.exe'))).status, 400);
  assert.equal((await saveAs('../a.md', join(dataDir, 'a.md'))).status, 400);
  mkdirSync(join(dir, 'not-file.csv'));
  assert.equal((await save('not-file.csv', 'abc')).status, 400);
  symlinkSync(join(dataDir, 'missing'), join(dir, 'link.md'));
  assert.equal((await save('link.md', 'abc')).status, 400);
  assert.equal((await sync('download?fileName=link.md')).status, 400);
  assert.equal((await saveAs('a.md', join(dir, 'link.md'))).status, 400);
  assert.equal((await saveAs('link.md', join(dataDir, 'out.md'))).status, 400);
  assert.ok(!existsSync(join(dataDir, 'missing')));
  rmSync(dir, { recursive: true });
  symlinkSync(dataDir, dir, 'dir');
  assert.equal((await save('test.md', 'abc')).status, 400);
  assert.equal((await sync('download?fileName=a.md')).status, 400);
});

test('Read-only report export is forbidden and open never creates a directory', async (t) => {
  const { request, sync, dir } = await fixture(t, true);
  assert.equal((await request('report/export', {})).status, 403);
  assert.equal((await sync('open', {})).status, 404);
  assert.ok(!existsSync(dir));
});

test('Linux native save distinguishes cancellation, headless and invalid chosen paths', { skip: process.platform !== 'linux' }, async (t) => {
  const { sync, dataDir } = await fixture(t);
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  const save = async () => sync('save-as', { suggestedName: 'r.md', content: 'abc' });
  assert.equal((await (await save()).json()).headless, true);
  process.env.DISPLAY = ':1';
  process.env.PATH = dataDir;
  const dialog = join(dataDir, 'zenity');
  writeFileSync(dialog, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  assert.deepEqual(await (await save()).json(), { ok: false, cancelled: true });
  writeFileSync(dialog, `#!/bin/sh\necho "${dataDir}/bad.exe"\n`);
  assert.equal((await save()).status, 400);
  assert.equal((await sync('open', {})).status, 404);
});

for (const [platform, program, cancel] of [
  ['win32', 'powershell.exe', 'exit 0'],
  ['darwin', 'osascript', 'echo "User canceled. (-128)" >&2; exit 1'],
]) {
  test(`${platform} dialog adapter checks cancellation, extension and dangling links`, { skip: process.platform !== 'linux' }, async (t) => {
    const { sync, dataDir } = await fixture(t);
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    const path = process.env.PATH;
    const dialog = join(dataDir, program);
    const link = join(dataDir, 'link.csv');
    symlinkSync(join(dataDir, 'missing'), link);
    const save = (script) => {
      writeFileSync(dialog, '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
      return sync('save-as', { suggestedName: 'report.csv', content: 'abc' });
    };
    try {
      process.env.PATH = dataDir;
      Object.defineProperty(process, 'platform', { value: platform });
      assert.deepEqual(await (await save(cancel)).json(), { ok: false, cancelled: true });
      assert.equal((await save(`echo "${dataDir}/bad.exe"`)).status, 400);
      assert.equal((await save(`echo "${link}"`)).status, 400);
      assert.ok(!existsSync(join(dataDir, 'missing')));
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
      process.env.PATH = path;
    }
  });
}
