import { expect, flowStep, test } from './test';
import { localBridgeOrigin, scanBridgeQr } from './bridge';
import { readCommittedPayment, readUsdcAccount } from './payment-evidence';
import { enterStack, readWalletCheckpoint } from './stack';

test('Shop QR settles one wallet payment and credits the same custody order', { tag: '@functional' }, async ({ page, context }) => {
  test.setTimeout(45_000);
  const origin = localBridgeOrigin();
  const { entityId } = await enterStack(page);
  await flowStep('Get 100 test USDC.');
  await page.getByTestId('home-faucet').click();
  await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 15_000 });
  await page.getByTestId('home-pay').click();

  await flowStep('Choose two coffees in the shop and check out.');
  const shop = await context.newPage();
  await shop.goto(origin + '/shop/');
  await shop.locator('[data-product="latte"]').click();
  await shop.locator('#plus').click();
  await expect(shop.locator('#total')).toHaveText('4.00 USDC');
  const [checkout] = await Promise.all([
    shop.waitForResponse(response => response.url() === origin + '/api/shop/checkout' && response.request().method() === 'POST'),
    shop.locator('#checkout').click(),
  ]);
  expect(checkout.ok()).toBe(true);
  const order: unknown = await checkout.json();
  if (!order || typeof order !== 'object' || !('id' in order) || typeof order.id !== 'string') throw new Error('Missing shop order ID');
  expect(order).toMatchObject({ id: expect.stringMatching(/^inv_[a-f0-9]{32}$/), status: 'pending', amount: '4', asset: 'USDC' });
  await expect(shop.locator('#payment-status')).toHaveAttribute('data-status', 'pending');
  await flowStep('Scan the QR code of the order.');
  await scanBridgeQr(page, shop.locator('#qr'));
  await expect(page.getByTestId('pay-invoice-banner')).toContainText('Daybreak Coffee · 2 × Oat latte');
  await expect(page.getByTestId('pay-note')).toHaveValue('Daybreak Coffee · 2 × Oat latte · ' + order.id + ' | uid:usr_daybreak_local');
  await expect(page.getByTestId('pay-amount')).toHaveValue('4');
  await expect(page.getByTestId('pay-amount')).not.toBeEditable();
  const quote = page.getByTestId('pay-quote');
  await expect(quote).toHaveAttribute('data-recipient-amount', '4000000', { timeout: 10_000 });
  const ceiling = await quote.getAttribute('data-sender-amount');
  if (!ceiling) throw new Error('Missing sender quote');
  const fromHeight = (await readWalletCheckpoint(page)).frame.height;
  await flowStep('Pay and read the receipt.');
  await page.getByTestId('pay-submit').click();
  await expect(page.getByTestId('payment-notification')).toContainText('Paid', { timeout: 15_000 });
  await page.getByTestId('receipt-open').click();
  await expect(page.getByTestId('receipt-title')).toContainText(order.id);
  const payment = await readCommittedPayment(page, entityId, fromHeight);
  expect(payment.amount).toBe('4000000');
  expect(BigInt(payment.senderAmount)).toBe(4_000_000n + BigInt(payment.fee));
  expect(BigInt(payment.senderAmount)).toBeLessThanOrEqual(BigInt(ceiling));
  await expect(page.getByTestId('payment-receipt').getByTitle(payment.hashlock)).toBeVisible();
  expect((await readUsdcAccount(page, entityId)).owned).toBe(String(100_000_000n - BigInt(payment.senderAmount)));

  await shop.bringToFront();
  await flowStep('The shop says the order is paid.');
  await expect(shop.locator('#payment-status')).toHaveAttribute('data-status', 'paid', { timeout: 10_000 });
  await expect(shop.locator('#receipt-id')).toHaveText(order.id);
  await expect(shop.locator('#receipt-total')).toHaveText('4.00 USDC');
  const receipt = await shop.request.get(origin + '/api/shop/orders?id=' + order.id);
  expect(receipt.ok()).toBe(true);
  expect(await receipt.json()).toMatchObject({ ...order, status: 'paid' });
});
