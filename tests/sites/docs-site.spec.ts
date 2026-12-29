import { expect, test, devices, type BrowserContext, type Page } from '../global-setup.mts';

type FailureEntry = {
  url: string;
  error: string;
};

function trackSameOriginFailures(page: Page, failures: FailureEntry[]): void {
  page.on('requestfailed', request => {
    const url = request.url();
    if (!url.startsWith('http')) return;
    failures.push({
      url,
      error: request.failure()?.errorText || 'request failed',
    });
  });

  page.on('response', response => {
    const url = response.url();
    if (!url.startsWith('http')) return;
    if (response.status() < 400) return;
    failures.push({
      url,
      error: `HTTP ${response.status()}`,
    });
  });
}

async function assertNoDocsFailures(failures: FailureEntry[]): Promise<void> {
  const relevant = failures.filter(
    entry =>
      entry.url.includes('/docs') ||
      entry.url.includes('/docs-catalog/') ||
      entry.url.includes('/img/') ||
      entry.url.includes('/api/jurisdictions'),
  );
  expect(relevant, 'docs route should not produce failed requests').toEqual([]);
}

test.describe('Docs site', () => {
  test('main site exposes llms context as static text', { tag: '@functional' }, async ({ page }) => {
    const response = await page.request.get('/llms.txt');
    expect(response?.ok(), '/llms.txt should be served as a real static asset').toBe(true);
    expect(response?.headers()['content-type'] || '').toContain('text/plain');

    const body = await response.text();
    expect(body.includes('# XLN: Bilateral Settlement With Provable Credit')).toBe(true);
    expect(body.includes('//jurisdictions/solidity/Depository.sol')).toBe(true);
    expect(body.includes('//core/runtime.ts')).toBe(true);
    expect(body.includes('<!doctype html>')).toBe(false);
  });

  test('main site exposes a working docs surface', { tag: '@functional' }, async ({ page }, testInfo) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    await expect(page.getByRole('link', { name: /^docs$/i })).toBeVisible();

    const failures: FailureEntry[] = [];
    trackSameOriginFailures(page, failures);

    await page.goto('/docs', { waitUntil: 'networkidle' });

    await page.waitForURL(/\/docs(?:\?|$)/);
    await expect(page.getByRole('heading', { name: 'xln documentation' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Markdown' })).toBeVisible();

    const search = page.getByTestId('docs-search');
    await search.fill('payment');
    await expect(page.getByTestId('doc-link-implementation-payment-spec')).toBeVisible();
    await page.getByTestId('doc-link-implementation-payment-spec').click();
    await page.waitForURL(/doc=implementation%2Fpayment-spec/);
    await expect(page.locator('.doc-title')).toHaveText('Payment and HTLC flow');

    await search.fill('');
    const statusLink = page.getByTestId('doc-link-status').first();
    await expect(statusLink).toBeVisible();
    await statusLink.click();
    await page.waitForURL(/doc=status/);
    await expect(page.locator('.doc-title')).toHaveText('XLN Status');

    await expect(page.getByRole('link', { name: 'Markdown' })).toHaveAttribute('href', '/docs-catalog/status.md');

    await page.screenshot({ path: testInfo.outputPath('docs-desktop.png'), fullPage: true });
    await assertNoDocsFailures(failures);
  });

  test('a repeated glossary link restores the filtered term and keyboard focus', { tag: '@functional' }, async ({ page }) => {
    await page.goto('/docs?doc=glossary#jurisdiction');
    const target = page.locator('#jurisdiction .term-name');
    await expect(target).toBeFocused();
    const search = page.getByTestId('glossary-search');
    await search.fill('blockchain');
    await expect(page.locator('.term-name').first()).toHaveText('Jurisdiction');
    await search.fill('DAO');
    await expect(page.locator('.term-name').first()).toHaveText('Entity');
    await search.fill('payment channels');
    await expect(page.locator('.term-name').first()).toHaveText('Account');
    await search.fill('no-matching-term');
    await expect(target).toHaveCount(0);
    await page.locator('.glossary-lead a[href="#jurisdiction"]').click();
    await expect(search).toHaveValue('');
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    await search.fill('no-matching-term');
    const fromTable = page.getByTestId('docs-article').locator('a[href="#jurisdiction"]').first();
    await fromTable.press('Enter');
    await expect(target).toBeFocused();
    await page.getByRole('link', { name: 'Reference tables', exact: true }).press('Enter');
    await expect(page.getByTestId('docs-article').locator('h2').first()).toBeFocused();
    await page.goBack();
    await expect(target).toBeFocused();
  });

  test('mobile docs navigation stays usable', { tag: '@functional' }, async ({ browser }, testInfo) => {
    const context: BrowserContext = await browser.newContext({
      ...devices['iPhone 15 Pro'],
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();
    const failures: FailureEntry[] = [];
    trackSameOriginFailures(page, failures);

    await page.goto('/docs?doc=core%2Fqa', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('docs-nav-toggle')).toBeVisible();
    await expect(page.locator('.doc-title')).toHaveText('Questions and answers');
    await expect(page.locator('.markdown-body')).toContainText('51%');
    await expect(page.locator('.markdown-body')).toContainText('By 2050');

    await page.getByTestId('docs-nav-toggle').click();
    await expect(page.locator('.docs-sidebar.open')).toBeVisible();
    await expect(page.getByTestId('doc-link-core-invariant')).toBeVisible();
    await page.getByTestId('doc-link-core-invariant').click();
    await page.waitForURL(/doc=core%2Finvariant/);
    await expect(page.locator('.doc-title')).toHaveText('RCPAN invariant');

    await page.screenshot({ path: testInfo.outputPath('docs-mobile.png'), fullPage: true });
    await assertNoDocsFailures(failures);
    await context.close();
  });

  test('a link to a section opens there, and an unknown document says so', { tag: '@functional' }, async ({ page }) => {
    await page.goto('/docs?doc=core%2Fuft#3-comparison-with-prior-designs', { waitUntil: 'networkidle' });
    await expect(page.locator('[id="3-comparison-with-prior-designs"]')).toBeInViewport();

    await page.goto('/docs?doc=no-such-page', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('docs-unknown')).toContainText('no-such-page');
    await expect(page.locator('.doc-title')).toHaveText('xln documentation');
  });

  test('a modified click opens a document in a new tab, and the search shows its focus', { tag: '@functional' }, async ({ page, context }) => {
    await page.goto('/docs?doc=core%2Fqa', { waitUntil: 'networkidle' });
    const before = page.url();
    const opened = context.waitForEvent('page');
    await page.locator('.markdown-body a[data-doc-link="1"]').first().click({ modifiers: ['ControlOrMeta'] });
    await (await opened).close();
    expect(page.url()).toBe(before);

    await page.getByTestId('docs-search').focus();
    await expect(page.locator('.search-field')).toHaveCSS('outline-style', 'solid');
  });
});
