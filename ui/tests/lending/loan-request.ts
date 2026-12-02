import { expect, type Page } from '@playwright/test';

export async function submitLoanRequest(page: Page, termLabel: string, rate: string): Promise<void> {
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-lend').click();
  await page.getByTestId('lend-side-borrow').click();
  await page.getByRole('button', { name: termLabel, exact: true }).click();
  await page.getByTestId('lend-amount').fill('1');
  await page.getByTestId('lend-rate').fill(rate);
  const receive = page.getByTestId('receive-spectrum');
  // Fresh hub accounts open with the 10,000-token default credit line (ea03272dd),
  // so a 1 USDC loan only opens ReceiveCapacity when a caller lowered credit first.
  if (await receive.isVisible()) {
    await expect(page.getByTestId('receive-spectrum-slider')).toHaveValue('100');
    await receive.getByRole('checkbox').uncheck();
    await page.getByTestId('receive-spectrum-confirm').click();
  }
  await expect(page.getByTestId('lend-submit')).toBeEnabled();
  await page.getByTestId('lend-submit').click();
}
