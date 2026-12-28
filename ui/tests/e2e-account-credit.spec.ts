import { openAccount } from './open-account';
import { expect, flowStep, test, type Page } from './test';
import { enterStack, firstHubChoices, readWalletCheckpoint, reopenStack } from './stack';
import { completeWalletSetup } from './wallet-ui';

async function openFirstAccount(page: Page) {
  await openAccount(page.getByTestId('account-row').first());
  await expect(page.getByTestId('account-status')).toHaveText('Open');
  await expect(page.getByTestId('manage-tab-limits')).toBeEnabled();
}

test(
  'account limit, zero asset cap and fee threshold persist without erasing an existing debt',
  { tag: '@functional' },
  async ({ page }) => {
    // Isolated stack. requireMarketMaker: true for a live WETH book.
    test.setTimeout(90_000);
    const wallet = await enterStack(page);
    // Wait for the signed opening credit, not merely a visible local account.
    await expect.poll(async () => {
      const { accounts, entityId } = await readWalletCheckpoint(page);
      const account = accounts[0];
      if (!account) return null;
      if (!account.balances.length) return [account.height, account.pending, account.mempool];
      const left = entityId.toLowerCase() === account.leftEntity.toLowerCase();
      return account.balances.map(row => [row.tokenId, left ? row.rightCreditLimit : row.leftCreditLimit]);
    }, { timeout: 12_000 }).toEqual([[1, '50000000000'], [2, expect.stringMatching(/^[1-9][0-9]*$/)], [3, '50000000000']]);
    await flowStep('Get 100 test USDC.');
    await page.getByTestId('home-faucet').click();
    await expect(page.getByTestId('test-money-status')).toContainText('100 USDC received', { timeout: 30_000 });
    await flowStep('Open the Account and read its limits.');
    await openFirstAccount(page);
    const wethRail = page.getByTestId('asset-ruler-WETH');
    await expect(wethRail).toHaveAccessibleName(/receive (?:≤ )?\$[1-9]/);
    const settings = page.getByRole('button', { name: 'Scale and credit lines' });
    await flowStep('Show the limits per asset and as one sum.');
    await settings.click();
    await page.getByRole('button', { name: 'Per asset', exact: true }).click();
    await expect(wethRail).toHaveAccessibleName(/receive (?:[1-9][\d,.]*|0\.0*[1-9]\d*)/);
    await page.getByRole('button', { name: 'Shared USD', exact: true }).click();
    await expect(wethRail).toHaveAccessibleName(/receive (?:≤ )?\$[1-9]/);
    await settings.click();
    const edit = page.getByTestId('manage-tab-limits');
    const usage = page.getByTestId('account-credit-usage');
    const form = page.getByTestId('account-credit-form');
    const usd = form.getByLabel('Account limit in USD');
    const fee = form.getByLabel('Fee below percent');
    const weth = form.getByLabel('WETH limit');
    const save = form.getByRole('button', { name: 'Save limits' });
    await flowStep('Set the limit to 75 USD, refuse WETH and set a fee limit.');
    await edit.click();
    await expect(usd).toHaveValue('50000');
    await expect(fee).toHaveValue('0.5');
    // The share of the hub alone takes 0.01%, so nothing fits under that limit.
    const start = form.getByTestId('credit-auto-start');
    await expect(start).toContainText('500.00 USDC');
    await fee.fill('0.01');
    await expect(start).toContainText(/It never asks for .*USDC/);
    await usd.fill('75');
    await fee.fill('0.25');
    await form.locator('summary').click();
    await weth.fill('0');
    await expect(save).toBeEnabled();
    await save.click();
    await expect(form).toHaveCount(0);
    await expect(usage).toContainText('$100 / $75');
    await expect(usage).toContainText('no new debt');
    await expect(wethRail).not.toHaveAccessibleName(/receive/);
    await expect(page.getByTestId('account-exposure')).toContainText('$100.00');
    await expect(page.getByRole('button', { name: 'Pay', exact: true })).toBeEnabled();
    await flowStep('Reload the page.');
    await page.reload();
    await reopenStack(page, wallet);
    await flowStep('Check that the limits are kept.');
    await openFirstAccount(page);
    await expect(usage).toContainText('$100 / $75');
    await edit.click();
    await expect(usd).toHaveValue('75');
    await expect(fee).toHaveValue('0.25');
    await form.locator('summary').click();
    await expect(weth).toHaveValue('0');
    await flowStep('Restore the usual limit.');
    await weth.fill('');
    await usd.fill('50000');
    await save.click();
    await expect(usage).toContainText('$100 / $50,000');
    await expect(usage).not.toContainText('no new debt');
    await expect(wethRail).toHaveAccessibleName(/receive (?:≤ )?\$[1-9]/);
    await flowStep('A new credit line counts only when the hub signed it.');
    const inspector = page.getByTestId('extend-credit-inspector');
    const extend = inspector.getByTestId('extend-credit-submit');
    await page.getByTestId('account-extend-credit').click();
    await inspector.getByRole('button', { name: '$1,000', exact: true }).click();
    await expect(inspector.locator('input')).toHaveValue('1000');
    await inspector.locator('input').fill('150');
    await extend.click();
    await expect(page.getByText('Credit limit set to 150.00 USDC')).toBeVisible();
    const { accounts, entityId } = await readWalletCheckpoint(page);
    const row = accounts[0]?.balances.find(balance => balance.tokenId === 1);
    expect(entityId.toLowerCase() === accounts[0]?.leftEntity.toLowerCase() ? row?.rightCreditLimit : row?.leftCreditLimit).toBe('150000000');
    await flowStep('A line above the limit for all tokens raises both, and says so before it is sent.');
    await page.getByTestId('account-extend-credit').click();
    await inspector.locator('input').fill('50100');
    const together = inspector.getByTestId('credit-over-together');
    await expect(together).toContainText('from $50,000 to $50,100');
    await expect(together.getByRole('checkbox')).toBeChecked();
    await extend.click();
    await expect(page.getByText('Credit limit set to 50,100.00 USDC')).toBeVisible();
    await expect(usage).toContainText('$100 / $50,100');
    await flowStep('A line above the own cap is explained before it is sent.');
    await edit.click();
    await form.locator('summary').click();
    await form.getByLabel('USDC limit').fill('200');
    await save.click();
    await expect(form).toHaveCount(0);
    await page.getByTestId('account-extend-credit').click();
    // The line is 50,100 now: a smaller one lowers it, which the cap allows.
    await inspector.locator('input').fill('201');
    await expect(extend).toBeEnabled();
    await inspector.locator('input').fill('50101');
    await expect(inspector.getByTestId('credit-over-cap')).toContainText('is 200.00 USDC');
    await expect(extend).toBeDisabled();
  },
);

test('a hub invitation stays a review until confirmed and is refused on another network', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(120_000);
  await flowStep('Start without an Account and use a live hub on the home network.');
  const [hubId] = await firstHubChoices(page);
  if (!hubId) throw new Error('No hub offered on the home network');
  await page.locator('[data-testid="setup-hub"][aria-selected="true"]').click();
  await page.getByTestId('setup-hubs-done').click();
  expect(await completeWalletSetup(page, { keepHubs: true })).toEqual([]);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 45_000 });
  const home = await readWalletCheckpoint(page);
  expect(home.accounts).toEqual([]);

  const response = await page.request.get('/api/hubs');
  expect(response.ok()).toBe(true);
  const { hubs } = await response.json() as {
    hubs: Array<{ entityId: string; metadata: { jurisdiction?: { chainId: number; depositoryAddress: string } } }>;
  };
  const chain = hubs.find(hub => hub.entityId.toLowerCase() === hubId)?.metadata.jurisdiction;
  if (!chain?.chainId || !chain.depositoryAddress) throw new Error('This hub has no published chain and Depository');
  const jId = `stack:${chain.chainId}:${chain.depositoryAddress.toLowerCase()}`;
  const invitation = new URL(page.url());
  invitation.hash = 'invite/' + encodeURIComponent(hubId + '?' + new URLSearchParams({ jId }));

  await flowStep('Review the exact hub and cancel without opening an Account.');
  await page.goto(invitation.href);
  const sheet = page.getByRole('dialog', { name: 'Open account', exact: true });
  await expect(sheet.getByTestId('open-account-invitation')).toContainText(hubId, { timeout: 30_000 });
  await expect(page).toHaveURL(/\/manage#invite\//);
  await expect(sheet.getByTestId('open-account-choice')).toHaveCount(0);
  await expect(sheet.getByTestId('open-account-submit')).toBeEnabled({ timeout: 45_000 });
  expect(await readWalletCheckpoint(page)).toMatchObject({ entityId: home.entityId, accounts: [] });
  await sheet.getByTestId('sheet-close').click();
  await expect(page).toHaveURL(/\/manage$/);
  await expect(page.getByTestId('manage-accounts-count')).toHaveText('0');

  await flowStep('Choose another network and try the same link again.');
  const banner = page.getByTestId('jurisdiction-banner');
  const first = await banner.getAttribute('data-value');
  if (!first) throw new Error('Home network unavailable');
  await banner.click();
  const other = page.locator('[data-testid="network-option"][aria-selected="false"]:not([aria-disabled])').first();
  const second = await other.getAttribute('data-value');
  if (!second || second === first) throw new Error('Second network unavailable');
  await other.click();
  await expect(banner).toHaveAttribute('data-value', second, { timeout: 30_000 });
  await expect(page.getByTestId('manage-accounts-count')).toHaveText('0');
  const there = await readWalletCheckpoint(page);
  expect(there.entityId).not.toBe(home.entityId);
  expect(there.accounts).toEqual([]);
  await page.evaluate(hash => { window.location.hash = hash; }, invitation.hash);
  const refusal = page.getByRole('dialog', { name: 'Account invitation' });
  await expect(refusal.getByRole('alert')).toContainText('another network');
  await expect(page.getByTestId('open-account-submit')).toHaveCount(0);
  await refusal.getByTestId('sheet-close').click();
  expect(await readWalletCheckpoint(page)).toMatchObject({ entityId: there.entityId, accounts: [] });

  await banner.click();
  await page.locator(`[data-testid="network-option"][data-value="${first}"]`).click();
  await expect(banner).toHaveAttribute('data-value', first, { timeout: 30_000 });
  await expect(page.getByTestId('manage-accounts-count')).toHaveText('0');
  expect(await readWalletCheckpoint(page)).toMatchObject({ entityId: home.entityId, accounts: [] });
});
