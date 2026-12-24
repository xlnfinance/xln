import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, type BrowserContext, type Page } from '@playwright/test';
import { ACTIVE_TAB_WEB_LOCK_NAME } from '../../frontend/src/lib/utils/control/activeTabLock';
import { packExtension } from '../../scripts/native/extension';

const ROOT = resolve(import.meta.dirname, '../..');

/** The package that `bun run native:extension` makes, with the site of this stand in place of the public one. */
export function buildForStand(site: string): { folder: string; profile: string; remove: () => void } {
  execFileSync('bun', ['run', 'native:extension'], { cwd: ROOT, stdio: 'inherit' });
  const root = mkdtempSync(join(tmpdir(), 'xln-extension-e2e-'));
  const folder = join(root, 'xln');
  packExtension({ shell: join(ROOT, 'native/extension'), wallet: join(ROOT, 'native/dist/extension-wallet'), out: folder, site });
  return { folder, profile: join(root, 'profile'), remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** A start of Chrome with the folder loaded as in developer mode. */
export async function startChrome(profile: string, folder: string): Promise<BrowserContext> {
  return await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: process.env['HEADED'] !== 'true',
    viewport: { width: 1280, height: 860 },
    args: [`--disable-extensions-except=${folder}`, `--load-extension=${folder}`],
  });
}

/** Playwright opens no page for the hidden one, so its console is read from Chrome itself. */
export async function followHiddenPage(browser: BrowserContext, lines: string[]): Promise<void> {
  const session = await browser.browser()!.newBrowserCDPSession();
  const find = async () => (await session.send('Target.getTargets')).targetInfos.find(target => target.url.includes('&hidden'));
  await expect.poll(find).toBeDefined();
  const { sessionId } = await session.send('Target.attachToTarget', { targetId: (await find())!.targetId, flatten: false });
  session.on('Target.receivedMessageFromTarget', ({ message }) => {
    const { method, params } = JSON.parse(message);
    if (method === 'Runtime.exceptionThrown') lines.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && /error|warning/.test(params.type))
      lines.push(params.args.map((arg: { value?: unknown; description?: string }) => arg.description ?? String(arg.value)).join(' '));
  });
  await session.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: 1, method: 'Runtime.enable' }) });
}

type Shell = {
  chrome: {
    action: { getBadgeText: (details: object) => Promise<string> };
    runtime: { getContexts: (filter: object) => Promise<{ contextType: string }[]> };
  };
};

const worker = async (browser: BrowserContext) => browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');

export const badge = async (browser: BrowserContext): Promise<string> =>
  (await worker(browser)).evaluate(() => (globalThis as unknown as Shell).chrome.action.getBadgeText({}));

export const contexts = async (browser: BrowserContext): Promise<string[]> =>
  (await worker(browser)).evaluate(async () =>
    (await (globalThis as unknown as Shell).chrome.runtime.getContexts({})).map(context => context.contextType));

/** Whether any page of the extension runs the wallet now. */
export const runsWallet = async (browser: BrowserContext): Promise<boolean> =>
  (await worker(browser)).evaluate(async name =>
    Boolean((await navigator.locks.query()).held?.some(lock => lock.name === name)), ACTIVE_TAB_WEB_LOCK_NAME);

/** Opens the page of the panel in a tab as wide as the panel, or the full tab. */
export async function openWallet(browser: BrowserContext, origin: string, panel = false): Promise<Page> {
  const page = await browser.newPage();
  // Chrome names a refused script or connection only here.
  page.on('console', message => {
    if (/Content Security Policy|blocked by CORS/i.test(message.text())) refused.push(message.text());
  });
  if (panel) await page.setViewportSize({ width: 400, height: 860 });
  await page.goto(`${origin}/ui/index.html${panel ? '?panel' : ''}`);
  return page;
}

export const refused: string[] = [];

export async function expectBalance(page: Page, usdc: number): Promise<void> {
  await expect.poll(async () => {
    const text = (await page.getByTestId('token-net-USDC').textContent()) ?? '';
    return Number(text.replace(/[^0-9.]/g, ''));
  }, { timeout: 60_000 }).toBe(usdc);
}
