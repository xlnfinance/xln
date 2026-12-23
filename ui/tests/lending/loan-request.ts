import { flowStep } from '../../../tests/utils/flow/recorder.mts';
import { expect, type Page } from '@playwright/test';

/** Signs the reviewed loan; the receipt opens once the request left the wallet. */
export async function confirmLoan(page: Page): Promise<void> {
  await page.getByTestId('lend-submit').click();
  await expect(page.getByTestId('loan-total')).toBeVisible();
  await expect(page.getByTestId('loan-due')).toBeVisible();
  await page.getByTestId('loan-confirm').click();
}

/** `rate` is the highest percent per term the borrower accepts. */
export async function submitLoanRequest(page: Page, termLabel: string, rate: string): Promise<void> {
  await flowStep(`Ask the bank for a loan at ${rate} percent.`);
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-lend').click();
  await page.getByTestId('lend-side-borrow').click();
  await page.getByRole('button', { name: termLabel, exact: true }).click();
  await page.getByTestId('lend-amount').fill('1');
  await page.getByTestId('lend-rate').fill(rate);
  const receive = page.getByTestId('receive-spectrum');
  // Fresh hub accounts open with the 50,000-USD multi-asset default credit line,
  // so a 1 USDC loan only opens ReceiveCapacity when a caller lowered credit first.
  if (await receive.isVisible()) {
    await expect(page.getByTestId('receive-spectrum-slider')).toHaveValue('100');
    await receive.getByRole('checkbox').uncheck();
    await page.getByTestId('receive-spectrum-confirm').click();
  }
  await expect(page.getByTestId('lend-submit')).toBeEnabled();
  await confirmLoan(page);
  await page.getByTestId('loan-done').click();
}
