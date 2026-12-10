import { expect, test, type WebSocket } from '@playwright/test';

test('Ledger opens a signed hub account and starts a payment', { tag: '@functional' }, async ({ page }) => {
  const liveRelays = new Set<WebSocket>();
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/relay') return;
    socket.once('framereceived', () => liveRelays.add(socket));
    socket.once('close', () => liveRelays.delete(socket));
  });

  await page.goto('/ui2/');
  await expect(page.getByRole('heading', { name: 'Open your wallet' })).toBeVisible();
  await page.getByRole('button', { name: 'Create Demo Runtime' }).click();

  const capacity = page.getByRole('region', { name: 'Payment capacity' });
  await expect(capacity.getByText(/^\$[\d,]+\.\d{2}$/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('region', { name: 'Transaction journal' })).toBeVisible();

  await expect.poll(() => liveRelays.size, { message: 'The wallet must receive data on its live relay', timeout: 15_000 })
    .toBeGreaterThan(0);
  await page.getByRole('link', { name: 'Accounts', exact: true }).click();
  const hub = page.getByTestId('manage-account-row').filter({ has: page.getByText('hub', { exact: true }) }).first();
  // A fresh demo's bilateral Account frame advances only after the hub answers.
  await expect(hub, 'The new demo and its hub must commit an opening Account frame')
    .toContainText(/· [1-9][\d,]* frames · open/, { timeout: 30_000 });

  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await capacity.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page).toHaveURL(/\/ui2\/pay$/);
  await expect(page.getByTestId('pay-to')).toBeEditable();

  await page.goto('/ui2/settings#networks');
  const networks = page.getByTestId('settings-networks');
  await expect(networks.locator('summary').first()).toBeFocused();
  const rows = networks.locator('details[data-chain-id]');
  await expect(rows.first()).toBeVisible();
  for (const row of await rows.all()) {
    await expect(row).toHaveJSProperty('open', true);
    await expect(row.getByText(/^RPC /)).toBeVisible();
  }
});
