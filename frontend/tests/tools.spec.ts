import { expect, test } from '@playwright/test';

test.use({ video: 'on' });

test('deriveDelta keeps fractional and large inputs exact and hides invalid results', { tag: '@functional' },
  async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('/tools');
    await page.getByRole('button', { name: /deriveDelta/ }).click();
    const offdelta = page.getByLabel('offdelta', { exact: true });
    const total = page.locator('.output-row').filter({ hasText: 'totalDelta' }).locator('.val');
    await offdelta.fill('-0.2500');
    await expect(offdelta).toHaveValue('-0.2500');
    await expect(total).toHaveText('-0.25');
    await offdelta.fill('9,007,199,254,740,993.000000000000000001');
    await expect(total).toHaveText('9,007,199,254,740,993.000000000000000001');
    await offdelta.fill('0.0000000000000000001');
    await expect(page.getByRole('alert')).toContainText('18 decimal places');
    await expect(total).toHaveCount(0);
    await offdelta.fill('0.000000000000000001');
    const collateral = page.getByLabel('collateral', { exact: true });
    await collateral.fill('-1');
    await expect(page.getByRole('alert')).toContainText('non-negative');
    await expect(total).toHaveCount(0);
    await collateral.fill('1');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(total).toHaveText('0.000000000000000001');
    expect(errors).toEqual([]);
  });

test('Tools keeps diagnostics out of wallet navigation on desktop and mobile', { tag: '@functional' },
  async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/')) errors.push(request.url());
    });
    await page.goto('/tools');
    const bar = page.locator('nav.topbar');
    await expect(bar.locator('.topbar-links > a')).toHaveText(['Wallet', 'Install', 'Docs', 'Tools']);
    await expect(bar.locator('a[href="/health"],a[href="/status"],a[href="/qa"]')).toHaveCount(0);
    await expect(page.locator('#network a')).toHaveCount(3);
    for (const href of ['/health', '/status', '/qa', '/qa/quorum', '/market-cap', '/app?observer=1', '/rcpan', '/releases']) {
      await expect(page.locator('.directory a[href="' + href + '"]')).toBeVisible();
    }
    await page.screenshot({ path: testInfo.outputPath('tools.png'), fullPage: true });
    await expect(bar.getByRole('button', { name: 'Language' })).toBeVisible();
    await page.getByRole('button', { name: /deriveDelta/ }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'deriveDelta Visualizer' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: /deriveDelta/ })).toBeFocused();
    await page.setViewportSize({ width: 360, height: 800 });
    await expect(bar.getByRole('link', { name: 'Tools' })).toBeInViewport();
    await page.locator('.directory a[href="/qa"]').click();
    await expect(page.getByTestId('qa-panel')).toBeVisible();
    await bar.getByRole('link', { name: 'Tools' }).click();
    await expect(page.locator('#network')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await page.screenshot({ path: testInfo.outputPath('tools-mobile.png'), fullPage: true });
    expect(errors).toEqual([]);
  });

test('Releases reads the published files and verifies the Foundation signature', { tag: '@functional' },
  async ({ page }, testInfo) => {
    await page.goto('/releases');
    await expect(page.getByText('Foundation code root verified')).toBeVisible();
    await expect(page.getByRole('link', { name: 'see what changed' })).toHaveAttribute('href', '/agentic/');
    await page.screenshot({ path: testInfo.outputPath('releases.png'), fullPage: true });
  });

test('A release document that fails leaves the versions in place and loads again on Retry', { tag: '@functional' },
  async ({ page }) => {
    await page.route('**/docs-catalog/releases/**/*.md', route => route.abort(), { times: 1 });
    await page.goto('/releases');
    await expect(page.locator('.document-error')).toBeVisible();
    await expect(page.locator('.release-index button').first()).toBeVisible();
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('.release-document .markdown-body')).not.toBeEmpty();
  });

test('Top Jurisdictions shows a failed read and tries again', { tag: '@functional' },
  async ({ page }) => {
    await page.route('**/api/market-cap?*', route => route.abort());
    await page.goto('/market-cap');
    await page.getByRole('button', { name: 'Top Jurisdictions' }).click();
    await expect(page.getByText('Live valuation is unavailable')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

test('Status turns red and marks its last values as old when the server stops answering', { tag: '@functional' },
  async ({ page, context }) => {
    await page.clock.install();
    await page.goto('/status');
    const state = page.locator('.status-top .pill');
    await expect(state).not.toHaveText('Connecting…');
    const commit = page.locator('.card code').first();
    const lastCommit = await commit.innerText();
    await context.setOffline(true);
    await page.clock.runFor(5_000);
    await expect(state).toHaveText('Unreachable');
    await expect(state).not.toHaveClass(/\bok\b/);
    await expect(page.getByRole('alert')).toContainText('The server gives no valid answer');
    await expect(page.locator('.status-main')).toHaveClass(/\bstale\b/);
    await expect(commit).toHaveText(lastCommit);
    await expect(page.locator('#desktop').getByRole('link')).toHaveAttribute('href', '/install');
    await expect(page.locator('#desktop')).not.toContainText('bun run');
  });
