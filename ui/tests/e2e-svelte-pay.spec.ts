import { expect, flowStep, test } from './test';
import { accountMoney, openSvelteWallet, requestSvelteUsdc } from './svelte-wallet';

test('Svelte pays another wallet with exact quoted debit and survives reload', { tag: '@functional' }, async ({ page, browser, baseURL }) => {
  const recipientContext = await browser.newContext({ baseURL });
  const recipient = await recipientContext.newPage();
  const errors: string[] = [];
  for (const wallet of [page, recipient]) wallet.on('pageerror', error => errors.push(error.message));
  try {
    await openSvelteWallet(page);
    await openSvelteWallet(recipient);
    await requestSvelteUsdc(page);
    await flowStep('Wait for the money.');
    await expect.poll(async () => (await accountMoney(page)).owned).toBe(100_000_000n);
    const target = await accountMoney(recipient);
    await flowStep('The payee asks for payment: a zero amount gives no link.');
    await recipient.getByRole('button', { name: 'Receive', exact: true }).click();
    const image = recipient.getByRole('img', { name: 'XLN invoice QR' });
    await image.evaluate((img: HTMLImageElement) => img.decode());
    const qr = await image.screenshot({ animations: 'disabled' });
    await recipient.getByTestId('receive-invoice-amount').fill('0');
    await expect(recipient.getByRole('button', { name: 'Copy payment link' })).toBeDisabled();
    await expect(recipient.getByRole('img', { name: 'XLN invoice QR' })).toHaveCount(0);
    await recipient.getByTestId('receive-invoice-amount').clear();
    await flowStep('Scan the QR code of the payee.');
    await page.getByRole('button', { name: 'Pay', exact: true }).click();
    await page.getByTestId('payment-amount-input').fill('32');
    await page.getByRole('button', { name: 'Scan QR code' }).click();
    const scanner = page.getByRole('dialog', { name: 'Scan invoice QR' });
    await scanner.locator('input[type=file]').setInputFiles({
      name: 'open.png', mimeType: 'image/png', buffer: qr,
    });
    await expect.poll(async () => ({
      open: await scanner.count(),
      errors: await scanner.locator('.form-error').allTextContents(),
    })).toEqual({ open: 0, errors: [] });
    await expect(page.getByTestId('payment-amount-input')).toHaveValue('');
    await flowStep('Enter 2 USDC and find a route.');
    await page.getByTestId('payment-amount-input').fill('2');
    await page.getByRole('button', { name: 'Find routes', exact: true }).click();
    const pay = page.getByRole('button', { name: 'Pay now', exact: true });
    await expect(pay).toBeEnabled();
    const quote = page.locator('[data-testid="payment-route"][data-selected="true"]');
    const debitText = await quote.getAttribute('data-sender-amount');
    if (!debitText) throw new Error('SVELTE_PAYMENT_QUOTE_MISSING');
    const debit = BigInt(debitText);
    expect(debit).toBeGreaterThanOrEqual(2_000_000n);
    await flowStep('Pay.');
    await pay.click();
    await expect.poll(async () => (await accountMoney(recipient)).owned).toBe(target.owned + 2_000_000n);
    await expect.poll(async () => (await accountMoney(page)).owned).toBe(100_000_000n - debit);
    await flowStep('Reload: the balance is the same.');
    await page.reload();
    await expect(page.getByTestId('context-current')).toBeVisible();
    await expect.poll(async () => (await accountMoney(page)).owned).toBe(100_000_000n - debit);
    expect(errors).toEqual([]);
  } finally { await recipientContext.close(); }
});
