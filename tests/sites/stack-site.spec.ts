import { devices, expect, test, type Page } from '../global-setup.mts';

type BrowserIssue = Readonly<{ type: string; text: string }>;

function trackBrowserIssues(page: Page): BrowserIssue[] {
  const issues: BrowserIssue[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      issues.push({ type: `console:${message.type()}`, text: message.text() });
    }
  });
  page.on('pageerror', (error) => issues.push({ type: 'pageerror', text: error.message }));
  page.on('requestfailed', (request) => issues.push({ type: 'requestfailed', text: `${request.url()} ${request.failure()?.errorText ?? ''}` }));
  page.on('response', (response) => {
    if (response.status() >= 400) issues.push({ type: `http:${response.status()}`, text: response.url() });
  });
  return issues;
}

async function loadStack(page: Page, theme: 'dark' | 'light'): Promise<BrowserIssue[]> {
  const issues = trackBrowserIssues(page);
  await page.addInitScript((selectedTheme) => {
    localStorage.setItem('xln-settings', JSON.stringify({ theme: selectedTheme }));
  }, theme);
  await page.goto('/stack', { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: 'Every contract, every function, what it costs.' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  return issues;
}

async function assertNoOverflow(page: Page): Promise<void> {
  const dimensions = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
  expect(dimensions.document, 'page must not overflow horizontally').toBeLessThanOrEqual(dimensions.viewport);
}

const gasNumber = async (page: Page, testId: string): Promise<number> => {
  const text = (await page.getByTestId(testId).innerText()).trim();
  expect(text, `${testId} must be a formatted whole number`).toMatch(/^\d{1,3}(,\d{3})*$/);
  return Number(text.replaceAll(',', ''));
};

test.describe('Contract stack page', () => {
  test('lists the stack and shows measured gas for Depository.processBatch', { tag: '@functional' }, async ({ page }) => {
    const issues = await loadStack(page, 'dark');
    for (const unit of ['Court', 'HankoVerifier', 'EntityRegistry', 'ClauseEvaluator', 'DepositoryOps', 'HashLadderRegistry', 'Depository']) {
      await expect(page.getByTestId(`stack-unit-${unit}`)).toBeVisible();
    }
    await expect(page.getByTestId('stack-provenance')).toContainText('Ethereum measurements');

    await page.getByTestId('stack-search').fill('processBatch');
    const row = page.locator('[data-testid="stack-function"][data-function^="Depository.processBatch("]');
    await expect(row).toHaveCount(1);
    const median = (await row.getByTestId('stack-function-median').innerText()).trim();
    expect(median).toMatch(/^\d{1,3}(,\d{3})+$/);
    await expect(row.locator('a.signature')).toHaveAttribute(
      'href', /^https:\/\/github\.com\/xlnfinance\/xln\/blob\/[0-9a-f]{40}\/jurisdictions\/solidity\/Depository\.sol#L\d+$/);

    // A library runs inside its caller's transaction, so it must say so instead of showing a number.
    await page.getByTestId('stack-search').fill('');
    await page.getByTestId('stack-filter-contract').selectOption('Court');
    await expect(page.getByTestId('stack-function').first()).toContainText('not measured');
    await expect(page.getByTestId('stack-function-median')).toHaveCount(0);
    expect(issues).toEqual([]);
  });

  test('the builder predicts more gas for a larger batch and rejects bad input', { tag: '@functional' }, async ({ page }) => {
    const issues = await loadStack(page, 'light');
    const builder = page.getByTestId('stack-builder');
    await builder.scrollIntoViewIfNeeded();
    const transfers = page.getByTestId('builder-count-r2rExisting');

    await transfers.fill('1');
    const one = await gasNumber(page, 'builder-gas');
    await transfers.fill('8');
    const eight = await gasNumber(page, 'builder-gas');
    expect(eight).toBeGreaterThan(one);
    await expect(page.getByTestId('builder-cap-share')).toHaveText(/^\d+\.\d{2}%$/);
    await expect(page.getByTestId('builder-basis')).toContainText('largest error');

    await page.getByTestId('builder-gas-price').fill('2');
    await page.getByTestId('builder-native-price').fill('3000');
    await expect(page.getByTestId('builder-fee')).toHaveText(/^0\.\d+ ETH · \$\d/);

    await transfers.fill('abc');
    await expect(page.getByTestId('builder-errors')).toContainText('whole number');
    await expect(page.getByTestId('builder-gas')).toHaveText('—');
    await expect(builder).not.toContainText('NaN');

    // The contract's own batch limit, not the model, refuses an oversized batch.
    await transfers.fill('100000');
    await expect(page.getByTestId('builder-errors')).toContainText('The contract rejects this batch');

    await transfers.fill('2');
    await page.getByTestId('builder-add').click();
    await page.getByTestId('builder-add').click();
    const single = await gasNumber(page, 'builder-gas');
    await expect(page.getByTestId('builder-plan-gas')).toHaveText(`${(single * 2).toLocaleString('en-US')} gas`);

    await page.getByTestId('builder-chain').selectOption('tron');
    await expect(page.getByTestId('builder-gas')).toHaveText('Not measured on this chain');
    await expect(page.getByTestId('builder-fee')).toHaveCount(0);
    expect(issues).toEqual([]);
  });

  test('fits a phone without horizontal overflow', { tag: '@functional' }, async ({ browser }) => {
    const context = await browser.newContext({ ...devices['iPhone 15 Pro'], ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const issues = await loadStack(page, 'dark');
    await assertNoOverflow(page);
    await page.getByTestId('stack-builder').scrollIntoViewIfNeeded();
    await page.getByTestId('builder-count-settlements').fill('2');
    await expect(page.getByTestId('builder-gas')).toHaveText(/^\d{1,3}(,\d{3})+$/);
    await assertNoOverflow(page);
    expect(issues).toEqual([]);
    await context.close();
  });
});
