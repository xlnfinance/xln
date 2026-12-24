import { expect, flowStep, test } from './test';
import { localBridgeOrigin, scanBridgeQr } from './bridge';
import { completeWalletSetup, readWalletIdentity } from './wallet-ui';

test('Bridge QR requires wallet consent and preserves the draft payment', { tag: '@functional' }, async ({ page, context }) => {
  test.setTimeout(45_000);
  const origin = localBridgeOrigin();
  await flowStep('Open the test wallet and start a payment.');
  await page.goto('/');
  await page.getByTestId('gate-learn').click();
  await completeWalletSetup(page);
  await page.getByTestId('home-pay').click();
  await page.getByTestId('pay-amount').fill('7');
  const { runtimeId } = await readWalletIdentity(page);

  await flowStep('Open the exchange.');
  const bridge = await context.newPage();
  await bridge.goto(origin);
  for (const decision of ['deny', 'approve']) {
    await flowStep(`Scan the sign-in code and ${decision} it.`);
    await bridge.locator('#login-button').click();
    const disclosure = 'The exchange holds your deposits.';
    await expect(bridge.locator('#login').getByText(disclosure, { exact: false })).toBeVisible();
    await scanBridgeQr(page, bridge.locator('.login-qr'));
    await expect(page.getByText(disclosure, { exact: false })).toBeVisible();
    await expect(page.getByTestId('xln-login-origin')).toHaveText(origin);
    await page.getByTestId('xln-login-' + decision).click();
    await expect(page.getByTestId('xln-login-complete')).toBeVisible();
    expect((await bridge.request.get(origin + '/api/me')).status()).toBe(401);
    if (decision === 'deny') {
      await bridge.bringToFront();
      await expect(bridge.locator('#login .error')).toHaveText('Denied in your XLN wallet.');
      await bridge.locator('#login [data-close]').click();
    } else {
      const [returned] = await Promise.all([
        context.waitForEvent('page'),
        page.getByTestId('xln-login-return').click(),
      ]);
      await expect(returned.locator('#logout-button')).toBeVisible();
      await expect(returned.locator('#deposit-panel').getByText(disclosure, { exact: false })).toBeVisible();
      await returned.close();
      await bridge.bringToFront();
      await expect(bridge.locator('#logout-button')).toBeVisible();
      expect(await (await bridge.request.get(origin + '/api/me')).json()).toMatchObject({ runtimeId });
    }
    await page.bringToFront();
    await flowStep('Return to the unfinished payment.');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByTestId('pay-amount')).toHaveValue('7');
    await expect(page.getByTestId('pay-to')).toHaveValue('');
  }
});
