import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import type { FlowRun } from '../../core/qa/flow/evidence';

type FlowStep = FlowRun['tests'][number]['steps'][number];

const noOverflow = async (page: Page, width: number) =>
  expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

test('a published page shows every user flow and its gaps but cannot start a test', { tag: '@functional' }, async ({ page }) => {
  const problems: string[] = [];
  page.on('pageerror', error => problems.push(error.message));
  page.on('request', request => {
    if (request.method() !== 'GET' || new URL(request.url()).pathname.startsWith('/__qa/')) problems.push(request.url());
  });
  await page.goto('/qa');
  const panel = page.getByTestId('qa-panel');
  await expect(panel.locator('[data-group]')).toHaveCount(10);
  await expect(panel.locator('[data-flow="board-replace"] [data-wallet="svelte"]')).toContainText('No test yet');
  await expect(panel.locator('[data-flow="pay"] [data-wallet="react"]')).toHaveAttribute('data-status', 'never');
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await panel.locator('[data-flow="board-replace"] > a').first().click();
  await page.getByTestId('qa-flow').getByRole('link', { name: 'Svelte' }).click();
  await expect(page.getByTestId('qa-flow')).toContainText('No browser test covers this flow');
  await expect(page.getByTestId('qa-story').getByRole('listitem').first()).toContainText('The board proposes its successor');
  await expect(panel.getByRole('button')).toHaveCount(0);
  await panel.getByRole('link', { name: 'Load tests' }).click();
  await expect(page.getByTestId('qa-recordings')).toBeVisible();
  expect(problems).toEqual([]);
});

/** Two recorded runs with real pictures and a real video, in the files the recorder writes. */
async function recordEvidence(root: string, browser: Browser, site: string) {
  const directory = join(root, 'runs/pay-react-1/test-1-0');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, 'runs/create-react-1'));
  const context = await browser.newContext({
    ignoreHTTPSErrors: true, viewport: { width: 1280, height: 720 }, recordVideo: { dir: join(root, 'videos') },
  });
  const source = await context.newPage();
  await source.goto(site);
  await expect(source.locator('#network')).toBeVisible();
  await source.screenshot({ path: join(directory, 'step-1-page-1.jpg'), type: 'jpeg' });
  await source.getByRole('button', { name: /deriveDelta/ }).click();
  await expect(source.getByRole('heading', { name: 'deriveDelta Visualizer' })).toBeVisible();
  await source.screenshot({ path: join(directory, 'step-3-page-1.jpg'), type: 'jpeg' });
  const video = source.video();
  if (!video) throw new Error('QA_BROWSER_VIDEO_REQUIRED');
  await context.close();
  await video.saveAs(join(directory, 'video-1.webm'));

  const step = (title: string, startMs: number, rest: Partial<FlowStep> = {}): FlowStep => ({
    title, startMs, durationMs: 300, status: 'passed', pictures: [], machines: [], consoleErrors: [], gaps: [], error: '', ...rest,
  });
  const base = { wallet: 'react', commit: '0123456789abcdef', log: '' } as const;
  const failed: FlowRun = {
    ...base, id: 'pay-react-1', flow: 'pay', status: 'failed', startedAt: Date.now() - 3 * 60_000, durationMs: 42_000,
    dirty: true, step: 'Confirm the payment', log: 'The hub answered HTTP 503', tests: [{
      file: 'ui/tests/e2e-payment.spec.ts', hidden: false, title: 'a stranger pays', startedAt: 1, durationMs: 900, status: 'failed',
      videos: [{ file: 'test-1-0/video-1.webm', startMs: 0 }],
      steps: [
        step('Open the wallet', 0, { pictures: ['test-1-0/step-1-page-1.jpg'] }),
        step('Enter the amount', 300, {
          machines: [{ machine: 'Runtime', text: 'Committed 2 frames, 6 to 7', details: ['frame 6: 1 Entity input', 'frame 7: 1 Entity input'] }],
        }),
        step('Confirm the payment', 600, {
          status: 'failed', pictures: ['test-1-0/step-3-page-1.jpg'], error: 'Expected the receipt within 30 s',
          consoleErrors: ['Failed to load resource: 503'],
        }),
      ],
    }],
  };
  const passed: FlowRun = {
    ...base, id: 'create-react-1', flow: 'create', status: 'passed', startedAt: Date.now() - 3 * 60 * 60_000, durationMs: 9_500,
    dirty: false, step: '', tests: [{
      file: 'ui/tests/e2e-tutorial-company.spec.ts', hidden: true, title: 'a test that keeps its screen private',
      startedAt: 1, durationMs: 300, status: 'passed', videos: [], steps: [step('Type the password', 0)],
    }],
  };
  for (const run of [failed, passed]) writeFileSync(join(root, 'runs', run.id, 'run.json'), JSON.stringify(run));
  const summaries = [failed, passed].map(({ tests: _tests, log: _log, ...summary }) => summary);
  writeFileSync(join(root, 'index.json'), JSON.stringify({ runs: summaries }));
}

const freePort = () => new Promise<number>((done, fail) => {
  const server = createServer();
  server.once('error', fail);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => typeof address === 'object' && address ? done(address.port) : fail(new Error('PORT_MISSING')));
  });
});

/** The same server `bun run qa` starts, with its own port, caches and evidence directory. */
async function startControl(frontend: string, home: string, root: string): Promise<{ origin: string; server: ChildProcess }> {
  const port = await freePort();
  let log = '';
  const server = spawn('bun', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: frontend, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, XLN_VITE_FORCE_HTTP: '1', VITE_QA_CONTROL: '1', VITE_DEV_PORT: String(port), XLN_QA_FLOWS_DIR: root,
      VITE_CACHE_DIR: join(home, 'vite'), XLN_SVELTE_KIT_OUT_DIR: `.svelte-kit-qa-${port}`,
    },
  });
  server.stdout?.on('data', chunk => { log += String(chunk); });
  server.stderr?.on('data', chunk => { log += String(chunk); });
  const origin = `http://127.0.0.1:${port}`;
  await expect.poll(async () => {
    if (server.exitCode !== null) throw new Error(`QA_SERVER_EXITED\n${log}`);
    return fetch(`${origin}/qa`).then(response => response.status, () => 0);
  }, { timeout: 90_000 }).toBe(200);
  return { origin, server };
}

test('a person reads a failure, walks through its steps, and runs a flow to its end', { tag: '@functional' },
  async ({ page, browser, baseURL }, testInfo) => {
    test.setTimeout(600_000);
    const frontend = dirname(testInfo.project.testDir);
    const home = mkdtempSync(join(tmpdir(), 'xln-qa-panel-'));
    const root = join(home, 'flows');
    mkdirSync(root);
    await recordEvidence(root, browser, new URL('/tools', baseURL).href);
    const { origin, server } = await startControl(frontend, home, root);
    try {
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${origin}/qa`);
      const panel = page.getByTestId('qa-panel');
      const detail = page.getByTestId('qa-flow');
      const row = (flow: string) => panel.locator(`[data-flow="${flow}"]`);
      const opened = page.getByTestId('qa-steps').locator('[aria-expanded="true"]');

      // The failure is what the page opens with, and it leads its group.
      await expect(detail.getByRole('heading', { name: 'Pay another person' })).toBeVisible();
      await expect(panel.locator('[data-group="payments"] [data-flow]').first()).toHaveAttribute('data-flow', 'pay');
      await expect(page.getByTestId('qa-totals')).toContainText('1 failed');
      await expect(row('pay').locator('[data-wallet="react"]')).toContainText('42 s, 3 min ago');
      await expect(row('create').locator('[data-wallet="react"]')).toContainText('9.5 s, 3 h ago');
      await expect(page.getByTestId('qa-status')).toContainText('commit 012345678 with local changes');
      const facts = page.getByTestId('qa-step');
      await expect(opened).toContainText('Confirm the payment');
      await expect(facts.getByRole('alert')).toHaveText('Expected the receipt within 30 s');
      await expect(facts).toContainText('Failed to load resource: 503');
      await expect.poll(() => facts.getByRole('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1280);
      const video = page.getByTestId('qa-video').locator('video');
      await expect(video).toHaveAttribute('src', /^blob:/);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(0.6, 1);
      await noOverflow(page, 1440);
      await page.screenshot({ path: testInfo.outputPath('qa-panel.png'), fullPage: true });

      // Arrow keys walk the steps and the video follows.
      await page.keyboard.press('ArrowUp');
      await expect(opened).toContainText('Enter the amount');
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(0.3, 1);
      await facts.getByText('Committed 2 frames, 6 to 7').click();
      await expect(facts.getByText('frame 7: 1 Entity input')).toBeVisible();
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('ArrowUp');
      await expect(opened).toContainText('Open the wallet');
      await page.getByTestId('qa-steps').getByRole('button', { name: /Confirm the payment/ }).click();
      await expect(opened).toHaveCount(1);
      await detail.getByText('Log of the test network').click();
      await expect(detail).toContainText('The hub answered HTTP 503');

      await row('create').getByRole('link').first().click();
      await expect(detail).toContainText('There are no pictures, video or console text, because this test switches recording off');
      await expect(page.getByTestId('qa-steps')).toContainText('Type the password');
      await expect(detail.locator('img, video')).toHaveCount(0);

      await row('pay').getByRole('link').first().click();
      await detail.getByRole('link', { name: 'Svelte' }).click();
      await expect(page.getByTestId('qa-status')).toHaveText('Never run');
      await row('board-replace').getByRole('link').first().click();
      await detail.getByRole('link', { name: 'Svelte' }).click();
      await expect(detail).toContainText('No browser test covers this flow');
      await expect(detail.getByRole('button')).toHaveCount(0);

      // A flow from the end of the list, chosen on a scrolled page, still shows its title and what happens in it.
      const story = page.getByTestId('qa-story').getByRole('listitem');
      await row('pay').getByRole('link').first().click();
      await expect(facts.getByRole('alert')).toBeVisible();
      await page.evaluate(() => scrollTo(0, 400));
      await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(100);
      await row('custody-money').getByRole('link').first().click();
      await expect(detail.getByRole('heading', { name: 'Deposit to the exchange, trade and withdraw' })).toBeVisible();
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
      await expect(story.last()).toContainText('simulated market');
      await expect(page.getByTestId('qa-status')).toHaveText('Never run');

      // On a phone the list and the flow are two screens.
      await page.setViewportSize({ width: 390, height: 844 });
      await detail.getByRole('link', { name: 'All flows' }).click();
      await expect(detail).toBeHidden();
      await noOverflow(page, 390);
      await page.screenshot({ path: testInfo.outputPath('qa-panel-mobile.png'), fullPage: true });
      await row('pay').getByRole('link').first().click();
      await expect(facts.getByRole('alert')).toBeVisible();
      await expect(row('pay')).toBeHidden();
      await expect(story.first()).toBeInViewport();
      await noOverflow(page, 390);
      await page.screenshot({ path: testInfo.outputPath('qa-flow-mobile.png'), fullPage: true });

      // The shortest real flow, from the button to its recorded steps.
      await detail.getByRole('link', { name: 'All flows' }).click();
      await row('custody-login').getByRole('link').first().click();
      await detail.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(panel.getByRole('status')).toContainText(/Sign in to the exchange.*(Starting the test network|Waiting for another job)/s);
      const result = row('custody-login').locator('[data-wallet="react"]');
      await expect(result).toHaveAttribute('data-status', /passed|failed/, { timeout: 420_000 });
      await expect(result).toHaveAttribute('data-status', 'passed');
      await expect(panel.getByRole('status')).toHaveCount(0);
      await page.getByTestId('qa-steps').getByRole('button', { name: /Open the exchange/ }).click();
      await expect.poll(() => facts.getByRole('img').first().evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
      await page.screenshot({ path: testInfo.outputPath('qa-recorded-mobile.png'), fullPage: true });
      expect(errors).toEqual([]);
    } finally {
      const ended = new Promise(done => { server.once('close', done); });
      if (server.pid && server.exitCode === null) {
        process.kill(-server.pid, 'SIGTERM');
        await ended;
      }
      rmSync(home, { recursive: true });
      rmSync(join(frontend, `.svelte-kit-qa-${new URL(origin).port}`), { recursive: true, force: true });
    }
  });
