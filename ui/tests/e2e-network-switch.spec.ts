import { expect, flowStep, test, type Page } from './test';
import { enterStack } from './stack';
import { fundThroughAssets, openMove, readRoutes } from './move-wallet';
import { LOCAL_PASSWORD, readWalletIdentity } from './wallet-ui';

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
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(banner(page)).toHaveAttribute('data-value', other, { timeout: 60_000 });
  expect((await readWalletIdentity(page)).entityId).toBe(there.entityId);
  await chooseNetwork(page, first);
  expect(await readRoutes(page)).toMatchObject({ reserve: '100000000', batch: { draftOperations: 1, sent: false } });
});
