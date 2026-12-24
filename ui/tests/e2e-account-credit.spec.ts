import { openAccount } from './open-account';
import { expect, flowStep, test, type Page } from './test';
import { enterStack, readWalletCheckpoint, reopenStack } from './stack';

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
