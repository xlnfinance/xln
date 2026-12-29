import { expect, type Page } from '@playwright/test';

/** Page load, checkpoint and WAL restore together. */
const RESUME_MS = 30_000;

/** After a reload the wallet opens by itself with the key this device keeps. Nobody is asked for the password again. */
export async function waitForResumedWallet(page: Page, timeout = RESUME_MS): Promise<void> {
  await page.getByTestId('nav-home').locator('visible=true').first().waitFor({ state: 'visible', timeout });
  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toHaveCount(0);
}
