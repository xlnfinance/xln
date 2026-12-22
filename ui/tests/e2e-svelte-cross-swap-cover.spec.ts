import { accountMoney, requestSvelteUsdc, selectLocalVaultPreset } from './svelte-wallet';
import { expect, test } from '@playwright/test';
import { buildTowerRequestUrl } from '../../core/node/storage/recovery/discovery/tower-http';

test('Svelte says that its watchtower covers a waiting cross-network order', { tag: '@functional' }, async ({ page }, info) => {
  test.setTimeout(90_000);
  const tower = process.env['UI_E2E_TOWER_URL'];
  if (!tower) throw new Error('UI_E2E_TOWER_URL_REQUIRED');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/app');
  await page.getByRole('button', { name: 'Create or restore a personal wallet', exact: true }).click();
  await page.locator('#name').fill(`cross-cover-${crypto.randomUUID()}`);
  await page.getByLabel('Secret passphrase', { exact: true }).fill('Disposable cross cover E2E 2026!');
  await selectLocalVaultPreset(page);
  await page.getByRole('button', { name: 'Derive wallet', exact: true }).click();
  await page.locator('summary').filter({ hasText: 'Jurisdictions, initial hub and recovery services' }).click();
  await page.getByRole('button', { name: /^Backup \+ disputer/ }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await requestSvelteUsdc(page);
  await expect.poll(async () => (await accountMoney(page)).owned, { timeout: 15_000 }).toBe(100_000_000n);

  await page.getByTestId('account-workspace-tab-swap').click();
  const network = page.getByTestId('swap-ticket-to-network');
  const tron = await network.locator('option').filter({ hasText: /\(Tron\)$/ }).getAttribute('value');
  if (!tron) throw new Error('CROSS_COVER_TARGET_MISSING');
  await network.selectOption(tron);
  await page.getByTestId('swap-ticket-to-token').selectOption('3');
  await page.getByTestId('swap-ticket-amount').fill('10');
  await expect(page.getByTestId('swap-ticket-use-market')).toBeEnabled({ timeout: 15_000 });
  await page.getByTestId('swap-ticket-use-market').click();
  // Ten percent better than the market, so the order waits in the book.
  const rate = page.getByTestId('swap-ticket-rate');
  await rate.fill((Number(await rate.inputValue()) * 1.1).toFixed(4));
  await expect.poll(async () => parseFloat(await page.getByTestId('swap-min-net-receive').innerText())).toBeGreaterThan(10.5);
  const offerUrl = buildTowerRequestUrl(tower, '/api/tower/reveal-port', page.url());
  const [answer] = await Promise.all([
    page.waitForResponse(response => response.url() === offerUrl && response.request().method() === 'PUT'),
    page.getByTestId('swap-ticket-submit').click(),
  ]);
  expect(await answer.json()).toEqual({ ok: true, orderKey: expect.stringMatching(/^0x[0-9a-f]{64}$/) });

  const order = page.getByTestId('cross-swap-order').filter({ hasText: 'Testnet → Tron' });
  await expect(order.getByTestId('cross-swap-covered')).toHaveText(
    "If you go offline, your watchtower carries the hub's proof to Tron, so the matched part still pays you there.",
  );
  await order.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('svelte-cross-order-covered.png') });
  expect(errors).toEqual([]);
});
