import { expect, flowStep, test, type Page } from './test';
import { enterStack } from './stack';
import { fundThroughAssets, openMove, readRoutes } from './move-wallet';
import { readWalletIdentity } from './wallet-ui';

const banner = (page: Page) => page.getByTestId('jurisdiction-banner');
const rows = (page: Page) => page.getByTestId('network-option');

async function chooseNetwork(page: Page, name: string): Promise<void> {
  await flowStep(`Choose ${name} in the list of networks.`);
  await banner(page).click();
  await rows(page).and(page.locator(`[data-value="${name}"]`)).click();
  await expect(banner(page)).toHaveAttribute('data-value', name, { timeout: 45_000 });
}

test('choosing a network shows the wallet there and leaves money, a form and the batch where they were', { tag: '@functional' }, async ({ page }, info) => {
  test.setTimeout(150_000);
  // The other networks have no wallet yet: the first press in the list opens it.
  const home = await enterStack(page, undefined, { firstNetworkOnly: true });
  const first = (await banner(page).getAttribute('data-value'))!;
  await fundThroughAssets(page, 'reserve', expect);
  await openMove(page, 'reserve', 'external');
  await page.getByTestId('move-amount').fill('10');
  await page.getByTestId('move-external-recipient').fill('0x00000000000000000000000000000000000a11ce');
  await page.getByTestId('move-draft').click();
  await page.getByTestId('withdraw-confirm').click();
  await expect.poll(async () => (await readRoutes(page)).batch.draftOperations).toBe(1);

  await flowStep('Fill in half a payment.');
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-pay').click();
  await page.getByTestId('pay-to').fill('nobody-yet');
  await page.getByTestId('pay-amount').fill('12.34');

  await banner(page).click();
  await expect(rows(page).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath('networks.png'), animations: 'disabled' });
  const open = rows(page).and(page.locator(':not([aria-disabled])'));
  const names = await open.evaluateAll(found => found.map(row => (row as HTMLElement).dataset['value']!));
  const other = names.find(name => name !== first)!;
  await expect(rows(page).and(page.locator(`[data-value="${other}"]`))).toContainText('No wallet here yet');
  // A network that does not run yet is named and cannot be pressed.
  const closed = rows(page).and(page.locator('[aria-disabled]'));
  if (await closed.count()) {
    await expect(closed.first()).toContainText('Not open yet');
    await closed.first().click({ force: true });
    await expect(banner(page)).toHaveAttribute('data-value', first);
  }
  await page.getByTestId('jurisdiction-stack').click();
  await expect(page.getByTestId('jurisdiction-chain')).toHaveText(/^\d+$/);
  await expect(page.getByTestId('web-security-banner')).toBeVisible();
  await page.keyboard.press('Escape');

  await chooseNetwork(page, other);
  const there = await readWalletIdentity(page);
  expect(there.entityId).not.toBe(home.entityId);
  await expect(page.getByTestId('home-total')).toHaveText('$0.00', { timeout: 20_000 });
  expect(await readRoutes(page)).toMatchObject({ reserve: '0', batch: { draftOperations: 0, sent: false } });
  await page.screenshot({ path: info.outputPath('other-network.png'), animations: 'disabled' });
  await page.getByTestId('home-pay').click();
  await expect(page.getByTestId('pay-amount')).toHaveValue('');
  await expect(page.getByTestId('pay-to')).toHaveValue('');

  await chooseNetwork(page, first);
  await expect(page).toHaveURL(/\/pay$/);
  await expect(page.getByTestId('pay-amount')).toHaveValue('12.34');
  await expect(page.getByTestId('pay-to')).toHaveValue('nobody-yet');
  expect(await readRoutes(page)).toMatchObject({ reserve: '100000000', batch: { draftOperations: 1, sent: false } });

  await chooseNetwork(page, other);
  await flowStep('Reload the page.');
  await page.reload();
  await expect(banner(page)).toHaveAttribute('data-value', other, { timeout: 60_000 });
  expect((await readWalletIdentity(page)).entityId).toBe(there.entityId);
  await chooseNetwork(page, first);
  expect(await readRoutes(page)).toMatchObject({ reserve: '100000000', batch: { draftOperations: 1, sent: false } });
});

test('Jurisdictions shows the live gas price and opens a shared network for review without connecting it', { tag: '@functional' }, async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 960 });
  await enterStack(page, undefined, { firstNetworkOnly: true });
  await flowStep('Read the saved block, scan progress and gas price on the running EVM network.');
  await page.getByTestId('nav-jurisdictions').locator('visible=true').first().click();
  const view = page.getByTestId('jurisdictions-page');
  await expect(view).toBeVisible();
  const networks = view.getByTestId('jurisdiction-row');
  const evm = networks.filter({ hasText: /\d[\d.,]*\s*gwei/i }).first();
  await expect(evm).toBeVisible({ timeout: 30_000 });
  for (const label of ['Saved block', 'Last scan advance', 'Gas price']) await expect(evm).toContainText(label);
  const originalCount = await networks.count();

  await flowStep('Share the contract addresses and leave the local RPC out of the link.');
  await view.locator('summary').filter({ hasText: /^Add a network$/ }).click();
  const fields = {
    name: 'review-network',
    chainId: '845321',
    ticker: 'TST',
    blockTimeMs: '3000',
    deploymentBlock: '42',
    'contract-depository': '0x' + '11'.repeat(20),
    'contract-entityRegistry': '0x' + '22'.repeat(20),
    'contract-account': '0x' + '33'.repeat(20),
    'contract-clauseEvaluator': '0x' + '44'.repeat(20),
  };
  const input = (key: string) => view.getByTestId(`network-${key}`);
  for (const [key, value] of Object.entries(fields)) await input(key).fill(value);
  await input('rpc').fill('https://wallet-rpc.invalid/rpc');
  await view.getByTestId('network-copy-link').click();
  const shared = view.getByTestId('network-share-url');
  await expect(shared).toHaveValue(/#network=/);
  await expect(shared).not.toBeEditable();
  const link = new URL(await shared.inputValue());
  expect(link.origin).toBe(new URL(page.url()).origin);
  expect(link.pathname).toBe(new URL(page.url()).pathname);
  expect(link.href).not.toContain('wallet-rpc.invalid');
  expect(new URLSearchParams(link.hash.slice(1)).has('rpc')).toBe(false);

  await flowStep('Review the catalog issue draft without opening GitHub.');
  await view.getByTestId('network-propose').click();
  const proposal = view.getByRole('link', { name: 'Open draft on GitHub' });
  const issue = new URL((await proposal.getAttribute('href'))!);
  expect(issue.origin + issue.pathname).toBe('https://github.com/xlnfinance/xln/issues/new');
  expect(issue.searchParams.get('body')).toContain(fields['contract-depository']);
  expect(issue.href).not.toContain('wallet-rpc.invalid');

  await flowStep('Reload the wallet, then open the link and review the proposal before connecting.');
  await page.reload();
  await expect(view).toBeVisible({ timeout: 60_000 });
  await page.goto(link.href);
  await expect(input('name')).toBeVisible({ timeout: 60_000 });
  for (const [key, value] of Object.entries(fields)) await expect(input(key)).toHaveValue(value);
  await expect(input('rpc')).toHaveValue('');
  await expect(view.getByTestId('network-connect')).toBeVisible();
  await expect(networks).toHaveCount(originalCount);
  await expect(networks.filter({ hasText: fields.name })).toHaveCount(0);
});
