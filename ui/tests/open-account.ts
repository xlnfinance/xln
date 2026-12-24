import type { Locator } from '@playwright/test';

/** On Home a press on an Account opens its numbers, and the button under them leads to its page. */
export async function openAccount(row: Locator, options?: { timeout?: number }): Promise<void> {
  const press = row.locator('.vv-press').first();
  if ((await press.getAttribute('aria-expanded', options)) !== 'true') await press.click(options);
  await row.getByTestId('account-open').click(options);
}
