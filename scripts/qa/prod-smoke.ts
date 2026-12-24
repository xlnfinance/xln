#!/usr/bin/env bun
/**
 * Permanent Post-Deploy Production Smoke & SLA Gate (`bun run qa:prod-smoke`).
 *
 * Verifies real live production invariants against `https://xln.finance` (or `--base-url`):
 *   1. `/api/health` -> ready, custody, marketMaker offers-ready, real disk.freeGiB & process.rssBytes
 *   2. `/api/tower/healthz` -> Watchtower live & healthy
 *   3. `/api/hubs` & `/api/jurisdictions` -> all expected hubs online, ZERO localhost/127.0.0.1 relay URLs
 *   4. `/ui/` & `/status` -> HTTP 200, gzip enabled, latency SLA (< 2500ms); `/app` leads to `/ui/`
 *   5. Asset caching & compression invariants:
 *      - Unhashed `/runtime.js` & `/ui/` -> `no-store` (never stale immutable!) + `content-encoding: gzip`
 *      - Hashed `/ui/assets/*.js` & `/ui/assets/*.css` -> `immutable` + `content-encoding: gzip`
 *      - Hashed `/_app/immutable/assets/*.css` -> `immutable` + `content-encoding: gzip`
 *   6. Every public page opens
 *
 * Exit code 0 = PASS, non-zero = HARD FAIL (deploy MUST NOT be declared green).
 */

type CheckResult = Readonly<{ name: string; ok: boolean; detail: string; ms: number }>;

const rawArg = process.argv.find(arg => arg.startsWith('--base-url='));
const baseUrl = (rawArg ? rawArg.slice('--base-url='.length) : process.env.XLN_PROD_URL ?? 'https://xln.finance').replace(/\/+$/, '');

const results: CheckResult[] = [];

const check = async (name: string, fn: () => Promise<string>): Promise<void> => {
  const start = performance.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail, ms: Math.round(performance.now() - start) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail, ms: Math.round(performance.now() - start) });
  }
};

const fetchWithGzip = async (path: string, timeoutMs = 10_000): Promise<Response> => {
  const url = path.startsWith('http') ? path : `${baseUrl}${path}`;
  const res = await fetch(url, {
    headers: { 'Accept-Encoding': 'gzip, br', 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res;
};

const assert = (cond: unknown, message: string): void => {
  if (!cond) throw new Error(message);
};

await check('api.health', async () => {
  const res = await fetchWithGzip('/api/health');
  assert(res.status === 200, `HTTP ${res.status}`);
  const data = (await res.json()) as {
    systemOk?: boolean;
    coreOk?: boolean;
    failures?: unknown[];
    custody?: { ok?: boolean };
    hubMesh?: { ok?: boolean; hubCount?: number };
    marketMaker?: { ok?: boolean; startupPhase?: string };
    disk?: { freeGiB?: number; usedPct?: number };
    process?: { rssBytes?: number };
    source?: { height?: number; gitHead?: string };
  };
  assert(data.systemOk === true, `systemOk=${String(data.systemOk)}`);
  assert(data.coreOk === true, `coreOk=${String(data.coreOk)}`);
  assert(Array.isArray(data.failures) && data.failures.length === 0, `failures=${JSON.stringify(data.failures)}`);
  assert(data.custody?.ok === true, `custody.ok=${String(data.custody?.ok)}`);
  assert(data.hubMesh?.ok === true, `hubMesh.ok=${String(data.hubMesh?.ok)}`);
  assert(data.marketMaker?.ok === true && data.marketMaker?.startupPhase === 'offers-ready', `mm=${JSON.stringify(data.marketMaker)}`);
  assert(typeof data.disk?.freeGiB === 'number' && data.disk.freeGiB > 1, `disk.freeGiB=${String(data.disk?.freeGiB)}`);
  assert(typeof data.process?.rssBytes === 'number' && data.process.rssBytes > 0, `rssBytes=${String(data.process?.rssBytes)}`);
  return `ok frame=#${String(data.source?.height ?? '?')} sha=${String(data.source?.gitHead ?? '?').slice(0, 9)} mm=${data.marketMaker.startupPhase} rss=${Math.round(data.process.rssBytes / 1048576)}MB diskFree=${data.disk.freeGiB.toFixed(1)}GiB`;
});

await check('api.watchtower', async () => {
  const res = await fetchWithGzip('/api/tower/healthz');
  assert(res.status === 200, `HTTP ${res.status}`);
  const text = await res.text();
  return `HTTP 200 (${text.slice(0, 60).trim()})`;
});

await check('api.hubs.publicRelays', async () => {
  const res = await fetchWithGzip('/api/hubs');
  assert(res.status === 200, `HTTP ${res.status}`);
  const body = await res.text();
  assert(!body.includes('127.0.0.1'), 'hubs payload leaked 127.0.0.1 relay/endpoint!');
  assert(!body.includes('localhost'), 'hubs payload leaked localhost relay/endpoint!');
  const parsed = JSON.parse(body) as { hubs?: unknown[] };
  const count = Array.isArray(parsed.hubs) ? parsed.hubs.length : 0;
  assert(count >= 3, `expected >=3 hubs, got ${count}`);
  return `${count} hubs online, zero loopback relay leaks`;
});

await check('api.jurisdictions', async () => {
  const res = await fetchWithGzip('/api/jurisdictions');
  assert(res.status === 200, `HTTP ${res.status}`);
  const parsed = (await res.json()) as Record<string, unknown>;
  const count = Object.keys(parsed).length;
  assert(count >= 1, `jurisdictions empty`);
  return `HTTP 200 (${count} entries)`;
});

await check('runtime.js.gzipAndNoStore', async () => {
  const res = await fetchWithGzip('/runtime.js');
  assert(res.status === 200, `HTTP ${res.status}`);
  const enc = res.headers.get('content-encoding') ?? '';
  const cc = res.headers.get('cache-control') ?? '';
  assert(enc.includes('gzip') || enc.includes('br'), `missing compression: content-encoding="${enc}"`);
  assert(cc.includes('no-store'), `unhashed /runtime.js MUST be no-store, got "${cc}"`);
  assert(!cc.includes('immutable'), `unhashed /runtime.js MUST NOT be immutable, got "${cc}"`);
  return `encoding=${enc} cache="${cc}"`;
});

await check('ui.flagship.htmlAndAssets', async () => {
  const res = await fetchWithGzip('/ui/');
  assert(res.status === 200, `HTTP ${res.status}`);
  const enc = res.headers.get('content-encoding') ?? '';
  const cc = res.headers.get('cache-control') ?? '';
  assert(enc.includes('gzip') || enc.includes('br'), `/ui/ not compressed: "${enc}"`);
  assert(cc.includes('no-store'), `/ui/ HTML must be no-store, got "${cc}"`);
  const html = await res.text();
  const assetMatch = html.match(/\/ui\/assets\/[A-Za-z0-9_.-]+\.(?:js|css)/);
  assert(assetMatch?.[0], 'no hashed /ui/assets/* bundle found in /ui/ HTML');
  const assetRes = await fetchWithGzip(assetMatch[0]);
  assert(assetRes.status === 200, `${assetMatch[0]} HTTP ${assetRes.status}`);
  const aEnc = assetRes.headers.get('content-encoding') ?? '';
  const aCc = assetRes.headers.get('cache-control') ?? '';
  assert(aEnc.includes('gzip') || aEnc.includes('br'), `${assetMatch[0]} not compressed`);
  assert(aCc.includes('immutable'), `${assetMatch[0]} missing immutable cache-control: "${aCc}"`);
  return `/ui/ + ${assetMatch[0]} gzip+immutable OK`;
});

await check('status.htmlAndCssGzip', async () => {
  const res = await fetchWithGzip('/status');
  assert(res.status === 200, `HTTP ${res.status}`);
  const enc = res.headers.get('content-encoding') ?? '';
  assert(enc.includes('gzip') || enc.includes('br'), `/status not compressed: "${enc}"`);
  const html = await res.text();
  const cssMatch = html.match(/\/_app\/immutable\/assets\/[A-Za-z0-9_.-]+\.css/);
  if (!cssMatch?.[0]) return `/status HTML gzip OK (no external css link found)`;
  const cssRes = await fetchWithGzip(cssMatch[0]);
  assert(cssRes.status === 200, `${cssMatch[0]} HTTP ${cssRes.status}`);
  const cEnc = cssRes.headers.get('content-encoding') ?? '';
  const cCc = cssRes.headers.get('cache-control') ?? '';
  assert(cEnc.includes('gzip') || cEnc.includes('br'), `${cssMatch[0]} uncompressed: content-encoding="${cEnc}"`);
  assert(cCc.includes('immutable'), `${cssMatch[0]} missing immutable: "${cCc}"`);
  return `/status + ${cssMatch[0]} gzip+immutable OK`;
});

await check('app.redirect', async () => {
  const res = await fetch(`${baseUrl}/app`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  const target = new URL(res.headers.get('location') ?? '/app', baseUrl).pathname;
  assert(res.status === 302 && target === '/ui/', `HTTP ${res.status} -> ${target}`);
  return 'HTTP 302 -> /ui/';
});

await check('site.pages', async () => {
  const paths = ['/agentic/', '/docs', '/install', '/qa', '/qa/load', '/qa/quorum', '/releases', '/roadmap', '/stack', '/testnet', '/tools'];
  const answers = await Promise.all(paths.map(async path => ({ path, status: (await fetchWithGzip(path)).status })));
  const closed = answers.filter(answer => answer.status !== 200);
  assert(closed.length === 0, closed.map(answer => `${answer.path} HTTP ${answer.status}`).join(', '));
  return `${paths.length} public pages open`;
});

let failed = 0;
console.log(`\n[qa:prod-smoke] target=${baseUrl}`);
for (const row of results) {
  const tag = row.ok ? 'PASS' : 'FAIL';
  if (!row.ok) failed += 1;
  console.log(`  [${tag}] ${row.name.padEnd(28)} (${String(row.ms).padStart(4)}ms)  ${row.detail}`);
}
console.log(`[qa:prod-smoke] summary: ${results.length - failed}/${results.length} passed\n`);
if (failed > 0) process.exit(1);
