import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { decodeHltProbe } from '../../core/qa/hlt/probe';

test.use({ video: 'on' });

async function openRecordings(page: Page) {
  const problems: string[] = [];
  page.on('pageerror', error => problems.push(error.message));
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/qa' || pathname.startsWith('/api/qa/') || !['GET', 'HEAD'].includes(request.method())) {
      problems.push(`${request.method()} ${pathname}`);
    }
  });
  await page.goto('/qa');
  await expect(page.getByTestId('qa-recordings')).toBeVisible();
  await expect(page.getByText(/Excluded from release TPS/)).toBeVisible();
  await expect(page.getByTestId('qa-recording')).toHaveCount(0);
  return { input: page.getByTestId('qa-import'), problems };
}

test('QA opens offline and rejects damaged recordings', { tag: '@resilience' }, async ({ page }) => {
  const { input, problems } = await openRecordings(page);
  await expect(input).toHaveAttribute('type', 'file');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await input.setInputFiles({ name: 'truncated.json', mimeType: 'application/json', buffer: Buffer.from('{"version":') });
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByTestId('qa-recording')).toHaveCount(0);
  await expect(page.getByTestId('qa-detail')).toHaveCount(0);
  expect(problems).toEqual([]);
});

const directory = process.env['XLN_QA_PROBES_DIR'];
if (directory) {
  test('QA plays completed and failed HLT recordings offline', { tag: '@functional' }, async ({ page }, testInfo) => {
    const files = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => resolve(directory, entry.name));
    const records = files.map(file => decodeHltProbe(JSON.parse(readFileSync(file, 'utf8'))));
    const completed = records.find(row => row.seconds === 2 && row.result.kind === 'completed' &&
      row.result.settled === 12_000 && row.samples.length > 1);
    const failed = records.find(row => row.result.kind === 'failed' && row.result.reason === 'window-full');
    if (!completed || !failed) throw new Error('QA_PROBES_REQUIRE_COMPLETED_2S_AND_WINDOW_FULL');

    const { input, problems } = await openRecordings(page);
    await input.setInputFiles(files);
    const rows = page.getByTestId('qa-recording');
    await expect(rows).toHaveCount(records.length);
    const rowAt = (startedAt: number) => page.locator(`[data-testid="qa-recording"][data-started-at="${startedAt}"]`);
    for (const record of records) {
      await expect(rowAt(record.startedAt)).toHaveAttribute('data-status', record.result.kind);
    }
    const detail = page.getByTestId('qa-detail');
    await rowAt(completed.startedAt).click();
    await expect(detail).toContainText(/Settled swaps\s*12,000/);
    const timeline = page.getByTestId('qa-timeline');
    await expect(timeline).toHaveAttribute('type', 'range');
    await timeline.press('Home');
    await expect(timeline).toHaveValue('0');
    await expect(detail.getByText('0 matches', { exact: true })).toBeVisible();
    await timeline.press('End');
    await expect(timeline).toHaveValue(String(completed.samples.length - 1));
    await expect(detail.getByText('12,000 matches', { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('qa-completed.png'), fullPage: true });
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(detail).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: testInfo.outputPath('qa-mobile.png'), fullPage: true });
    if (desktop) await page.setViewportSize(desktop);
    await rowAt(failed.startedAt).click();
    await expect(detail).toContainText('Window full');
    await expect(detail).toContainText('No verified settlement total or rate');
    await expect(detail).not.toContainText('Avg. swaps/s');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('qa-failed.png'), fullPage: true });
    expect(problems).toEqual([]);
  });
}

const recording = process.env['XLN_QA_VIDEO'];
if (recording) {
  test('QA plays a local browser recording without uploading it', { tag: '@functional' }, async ({ page }) => {
    const { problems } = await openRecordings(page);
    await page.getByLabel('Open video').setInputFiles(resolve(recording));
    const video = page.getByTestId('qa-recordings').locator('video');
    await expect(video).toHaveAttribute('src', /^blob:/);
    await video.evaluate((element: HTMLVideoElement) => element.play());
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      element.videoWidth > 0 && element.videoHeight > 0 && element.currentTime > 0,
    )).toBe(true);
    await page.getByRole('button', { name: 'Close video' }).click();
    await expect(video).toHaveCount(0);
    expect(problems).toEqual([]);
  });
}
