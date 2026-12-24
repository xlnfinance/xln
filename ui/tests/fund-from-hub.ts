import { flowStep } from '../../tests/utils/flow/recorder.mts';
import type { Page, expect as PlaywrightExpect } from '@playwright/test';
import { choose, openSection } from './wallet-ui';
type Expect = typeof PlaywrightExpect;

export async function fundFromHubUi(
  page: Page,
  expect: Expect,
  amount = '100',
  token: 'USDC' | 'WETH' = 'USDC',
): Promise<void> {
  await flowStep(`Get ${amount} test ${token} from the hub.`);
  await openSection(page, 'assets');
  await choose(page.getByTestId('faucet-token'), new RegExp(`^${token}\\b`));
  await page.getByTestId('faucet-amount').fill(amount);
  // The signed multi-asset opening must cover this payment without a limit increase.
  await expect(page.getByTestId('faucet-offchain')).toBeEnabled({ timeout: 15_000 });
  const [response] = await Promise.all([
    page.waitForResponse(
      response => new URL(response.url()).pathname === '/api/faucet/offchain' && response.request().method() === 'POST',
    ),
    page.getByTestId('faucet-offchain').click(),
  ]);
  expect(response.ok(), `Faucet admission failed: ${response.status()} ${await response.text()}`).toBe(true);
  await expect(page.getByTestId('faucet-status')).toContainText('Payment requested.');
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  // The sum of every token stands behind the balance, in a line that is closed.
  await expect(page.getByTestId(`token-net-${token}`)).toBeAttached({ timeout: 90_000 });
}
