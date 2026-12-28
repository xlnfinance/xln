import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveStaticApp } from '../../../node/api/server/static-assets';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true }); });
const build = () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-static-gateway-')); roots.push(root);
  const observer = join(root, 'frontend'); const wallet = join(root, 'wallet');
  const ledger = join(root, 'ledger');
  mkdirSync(observer); mkdirSync(wallet); mkdirSync(ledger);
  writeFileSync(join(ledger, 'index.html'), '<h1>Ledger wallet</h1>');
  writeFileSync(join(observer, 'index.html'), '<h1>Observer landing</h1>');
  writeFileSync(join(observer, 'app.html'), '<h1>Observer app</h1>');
  writeFileSync(join(wallet, 'index.html'), '<h1>React wallet</h1>');
  writeFileSync(join(wallet, 'runtime.js'), 'export const currentRuntime = true;');
  writeFileSync(join(observer, 'account-worker.js'), 'self.onmessage = () => {};');
  return (path: string, method = 'GET', search = '') =>
    serveStaticApp(new Request('http://localhost:8080' + path + search, { method }), path, observer, wallet, ledger);
};
test('mesh uses the canonical static handler before its 404', () => {
  const source = readFileSync('core/node/orchestrator/orchestrator.ts', 'utf8');
  const route = source.indexOf('serveStaticApp(request, pathname, FRONTEND_STATIC_DIR)');
  expect(route).toBeGreaterThan(0);
  expect(source.indexOf('Unhandled mesh-control route')).toBeGreaterThan(route);
});
test('React owns prefix and deep reload while observer keeps its own pages', async () => {
  const serve = build();
  expect((await serve('/ui'))?.headers.get('location')).toBe('http://localhost:8080/ui/');
  expect(await (await serve('/ui/'))?.text()).toContain('React wallet');
  expect(await (await serve('/ui/manage/assets'))?.text()).toContain('React wallet');
  const moved = await serve('/app');
  expect([moved?.status, moved?.headers.get('location')]).toEqual([302, '/ui/']);
  for (const tool of ['?observer=1', '?locktest=1', '?demo=A', '?setup=1'])
    expect(await (await serve('/app', 'GET', tool))?.text()).toContain('Observer app');
  expect((await serve('/ui2'))?.headers.get('location')).toBe('http://localhost:8080/ui2/');
  expect(await (await serve('/ui2/activity'))?.text()).toContain('Ledger wallet');
  expect((await serve('/ui2/assets/missing.js'))?.status).toBe(404);
});
test('current runtime and Account worker retain JavaScript MIME and exact bytes', async () => {
  const serve = build();
  for (const [path, body] of [['/ui/runtime.js', 'export const currentRuntime = true;'], ['/account-worker.js', 'self.onmessage = () => {};']]) {
    const response = await serve(path);
    expect(response?.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await response?.text()).toBe(body);
    expect(await (await serve(path, 'HEAD'))?.text()).toBe('');
  }
});
test('missing current bundles fail without consulting another build or returning HTML', async () => {
  const serve = build();
  expect((await serve('/runtime.js'))?.status).toBe(503);
  expect((await serve('/ui/account-worker.js'))?.status).toBe(503);
  expect((await serve('/ui/assets/missing.js'))?.status).toBe(404);
});
test('encoded traversal cannot escape either asset owner', async () => {
  const serve = build();
  for (const path of ['/ui/%2e%2e/secret', '/%2e%2e/secret', '/ui/%5csecret', '/ui/%00'])
    expect((await serve(path))?.status).toBe(403);
  expect((await serve('/ui/%zz'))?.status).toBe(400);
  expect(await serve('/ui/', 'POST')).toBeNull();
});

test('configured current wallet build is authoritative and missing builds fail loudly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-wallet-owner-')); roots.push(root);
  writeFileSync(join(root, 'index.html'), '<h1>Current isolated React artifact</h1>');
  const previous = process.env['XLN_UI_BUILD_DIR'];
  try {
    process.env['XLN_UI_BUILD_DIR'] = root;
    const request = new Request('http://localhost:8080/ui/manage');
    const current = await serveStaticApp(request, '/ui/manage', join(root, 'observer'));
    expect(current?.status).toBe(200);
    expect(await current?.text()).toContain('Current isolated React artifact');
    process.env['XLN_UI_BUILD_DIR'] = join(root, 'missing');
    expect((await serveStaticApp(request, '/ui/manage', root))?.status).toBe(503);
  } finally {
    if (previous === undefined) delete process.env['XLN_UI_BUILD_DIR'];
    else process.env['XLN_UI_BUILD_DIR'] = previous;
  }
});
test('a deployed server hands out recorded test runs and can never start one', async () => {
  const serve = build();
  const root = mkdtempSync(join(tmpdir(), 'xln-qa-evidence-')); roots.push(root);
  mkdirSync(join(root, 'qa/flows'), { recursive: true });
  writeFileSync(join(root, 'qa/flows/index.json'), '{"runs":[]}');
  writeFileSync(join(root, 'qa/private.json'), 'secret');
  const previous = process.env['QA_EVIDENCE_ROOT'];
  process.env['QA_EVIDENCE_ROOT'] = root;
  try {
    expect(await (await serve('/qa-evidence/index.json'))?.text()).toBe('{"runs":[]}');
    expect((await serve('/qa-evidence/runs/missing/run.json'))?.status).toBe(404);
    expect((await serve('/qa-evidence/%2e%2e/private.json'))?.status).toBe(403);
    for (const path of ['/__qa/run', '/__qa/stop', '/qa-evidence/index.json']) expect(await serve(path, 'POST')).toBeNull();
  } finally {
    if (previous === undefined) delete process.env['QA_EVIDENCE_ROOT'];
    else process.env['QA_EVIDENCE_ROOT'] = previous;
  }
  const deployed = ['core/node/orchestrator/orchestrator.ts', 'core/node/api/server/index.ts', 'core/node/api/server/static-assets.ts'];
  for (const file of deployed) expect(readFileSync(file, 'utf8')).not.toContain('qa/flow/');
});

test('webp images, mp3 audio, and web manifests keep canonical MIME types', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-static-mime-')); roots.push(root);
  const files = [
    ['hero.webp', 'image/webp'],
    ['HERO.WEBP', 'image/webp'],
    ['wake.mp3', 'audio/mpeg'],
    ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  ] as const;
  for (const [name] of files) writeFileSync(join(root, name), 'x');
  for (const [name, expected] of files) {
    const response = await serveStaticApp(new Request('http://localhost:8080/' + name), '/' + name, root, root);
    expect(response?.status).toBe(200);
    expect(response?.headers.get('content-type')).toBe(expected);
  }
});

test('another origin may read the release record and the public documents, not the wallet', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-public-files-')); roots.push(root);
  mkdirSync(join(root, 'docs-catalog'));
  mkdirSync(join(root, 'recordings'));
  for (const name of ['release.json', 'docs-catalog/manifest.json', 'recordings/index.json', 'recordings/ahb.xln', 'index.html']) writeFileSync(join(root, name), '{}');
  const allowed = async (path: string) =>
    (await serveStaticApp(new Request('http://localhost:8080' + path), path, root, root))?.headers.get('access-control-allow-origin');
  expect(await allowed('/ui/release.json')).toBe('*');
  expect(await allowed('/docs-catalog/manifest.json')).toBe('*');
  expect(await allowed('/recordings/index.json')).toBe('*');
  expect(await allowed('/recordings/ahb.xln')).toBe('*');
  expect(await allowed('/ui/')).toBeNull();
});
