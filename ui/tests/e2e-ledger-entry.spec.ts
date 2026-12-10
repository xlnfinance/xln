import { expect, test } from '@playwright/test';

test('Ledger opens the transaction journal and starts a payment', { tag: '@functional' }, async ({ page }) => {
  await page.goto('/ui2/');
  await expect(page.getByRole('heading', { name: 'Open your wallet' })).toBeVisible();
  await page.getByRole('button', { name: 'Create Demo Runtime' }).click();

  const capacity = page.getByRole('region', { name: 'Payment capacity' });
  await expect(capacity.getByText(/^\$[\d,]+\.\d{2}$/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('region', { name: 'Transaction journal' })).toBeVisible();

  await capacity.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page).toHaveURL(/\/ui2\/pay$/);
  await expect(page.getByTestId('pay-to')).toBeEditable();
});
