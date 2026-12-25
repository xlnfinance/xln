import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { CustodyStore } from '../../../custody/store';

const root = mkdtempSync(join(tmpdir(), 'xln-exchange-page-'));
let browser: Browser;
let server: ReturnType<typeof Bun.spawn>;
let origin: string;

beforeAll(async () => {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = String(probe.port);
  await probe.stop(true);
  origin = `http://127.0.0.1:${port}`;
  const env = { ...process.env, BRIDGE_MODE: 'simulation', BRIDGE_SIM_DB: join(root, 'exchange.sqlite'), CUSTODY_PORT: port,
    CUSTODY_HOST: '127.0.0.1', CUSTODY_HTTPS: '0', CUSTODY_WALLET_URL: 'http://localhost:8080/ui/' };
  const store = new CustodyStore(env.BRIDGE_SIM_DB);
  store.bindMode('simulation');
  store.close();
  server = Bun.spawn([process.execPath, new URL('../../../custody/server.ts', import.meta.url).pathname], { env, stdout: 'ignore', stderr: 'inherit' });
  for (const end = Date.now() + 20_000; ; await Bun.sleep(100)) {
    if (await fetch(`${origin}/api/markets`).then(answer => answer.ok, () => false)) break;
    if (Date.now() > end) throw new Error('The exchange did not start');
  }
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.kill();
  await server?.exited;
  rmSync(root, { recursive: true, force: true });
});

test('the exchange says Loading until its first answer, and offline only after a failed one', async () => {
  const page = await browser.newPage();
  let road: 'held' | 'broken' | 'open' = 'held';
  let release = () => {};
  const held = new Promise<void>(done => { release = done; });
  await page.route('**/api/book?*', async route => {
    if (road === 'held') await held;
    if (road === 'open') return route.continue();
    return route.fulfill({ status: 502, contentType: 'text/html', body: '<html><h1>502 Bad Gateway</h1></html>' });
  });
  const words = () => page.locator('main').innerText();
  try {
    await page.goto(origin);
    await page.locator('#pair').filter({ hasText: 'BTC' }).waitFor();
    expect(await page.locator('#liquidity').innerText()).toBe('Loading');
    for (const id of ['chart', 'asks', 'bids', 'trades']) expect(await page.locator('#' + id).innerText()).toBe('Loading');
    expect(await words()).not.toMatch(/offline|No bids|No asks|No trades/i);

    road = 'broken';
    release();
    await page.locator('#liquidity').filter({ hasText: 'Book offline' }).waitFor();
    expect(await page.locator('#load-error').innerText()).toBe('The exchange does not answer right now. This page keeps trying.');
    expect(await words()).not.toMatch(/Unexpected token|No bids|No asks|No trades/);

    road = 'open';
    await page.locator('#asks').filter({ hasText: 'No asks' }).waitFor({ timeout: 10_000 });
    expect(await page.locator('#liquidity').innerText()).toBe('No liquidity');
    expect(await page.locator('#load-error').isVisible()).toBe(false);
  } finally {
    await page.close();
  }
}, 40_000);
