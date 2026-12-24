import { flowStep } from '../flow/recorder.mts';
import { createRequire } from 'node:module';
import { test, expect, type Page } from '../../global-setup.mts';
import { parseXlnInvoice } from '../../../frontend/src/lib/utils/xlnInvoice';
import { formatSettlementDuration } from '../../../ui/src/runtime/financial/payment-receipt-view';

type Order = { id: string; amount: string; asset: string; invoice: string; walletUrl: string; status: string };
type Raster = { width: number; height: number; data: Uint8Array };
const desktop = { width: 1440, height: 960 };
const mobile = { width: 390, height: 844 };
const total = '4.00 USDC';

async function capture(page: Page, name: string, fullPage = false) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(
      Array.from(document.images)
        .filter(img => img.currentSrc && img.clientWidth)
        .map(img => img.decode()),
    );
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await test.info().attach(name, {
    body: await page.screenshot({ fullPage, animations: 'disabled' }),
    contentType: 'image/png',
  });
}

async function decodeShopQr(page: Page): Promise<string> {
  const qr = page.locator('#qr');
  await expect(qr).toBeVisible();
  await qr.evaluate(async element => (element as HTMLImageElement).decode());
  // Use the wallet's installed QR reader against actual pixels. Small screens
  // may downsample dense SVG modules, so also try the same image at 2x.
  const ui = createRequire(process.cwd() + '/ui/package.json');
  const jsQR = ui('jsqr') as (rgba: Uint8ClampedArray, width: number, height: number) => { data: string } | null;
  const { PNG } = ui('pngjs') as { PNG: { sync: { read(buffer: Buffer): Raster } } };
  const decode = (png: Buffer) => {
    const { data, width, height } = PNG.sync.read(png);
    return jsQR(new Uint8ClampedArray(data), width, height)?.data;
  };
  const rendered = decode(await qr.screenshot({ animations: 'disabled' }));
  if (rendered) return rendered;
  const raster = await qr.evaluate(element => {
    const canvas = document.createElement('canvas');
    canvas.height = canvas.width = 704;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, 704, 704);
    ctx.drawImage(element as HTMLImageElement, 32, 32, 640, 640);
    return canvas.toDataURL('image/png').split(',')[1]!;
  });
  const data = decode(Buffer.from(raster, 'base64'));
  if (!data) throw new Error('The XLN wallet QR reader could not decode the storefront image');
  return data;
}

async function orderTwoLattes(shop: Page) {
  await expect(shop.locator('#shop')).toBeVisible();
  await shop.locator('[data-product="latte"]').click();
  await shop.locator('#plus').click();
  await expect(shop.locator('#quantity')).toHaveText('2');
  await expect(shop.locator('#total')).toHaveText(total);
  await capture(shop, 'shop-menu-desktop', true);
  await shop.setViewportSize(mobile);
  await capture(shop, 'shop-menu-mobile-390');
  await shop.setViewportSize(desktop);
  const [response] = await Promise.all([
    shop.waitForResponse(r => new URL(r.url()).pathname === '/api/shop/checkout' && r.request().method() === 'POST'),
    shop.locator('#checkout').click(),
  ]);
  expect(response.ok()).toBe(true);
  const order = (await response.json()) as Order;
  expect(order).toMatchObject({
    id: expect.stringMatching(/^inv_[a-f0-9]{32}$/),
    amount: '4',
    asset: 'USDC',
    status: 'pending',
  });
  await expect(shop.locator('#payment-item')).toHaveText('2 × Oat latte');
  await expect(shop.locator('#payment-amount')).toHaveText(total);
  await expect(shop.locator('#payment-status')).toHaveAttribute('data-status', 'pending');
  await expect(shop.locator('#wallet-link')).toHaveAttribute('href', order.walletUrl);
  const payload = await decodeShopQr(shop);
  expect(payload).toBe(order.walletUrl);
  await capture(shop, 'shop-qr-desktop');
  await shop.locator('#show-invoice').click();
  await expect(shop.locator('#invoice')).toHaveText(order.invoice);

  // A restored tab must continue the existing order without another checkout.
  await shop.setViewportSize(mobile);
  await shop.reload({ waitUntil: 'domcontentloaded' });
  await expect(shop.locator('#checkout-dialog')).toBeVisible();
  await expect(shop.locator('#payment-status')).toHaveAttribute('data-status', 'pending');
  await expect(shop.locator('#wallet-link')).toHaveAttribute('href', payload);
  expect(await decodeShopQr(shop)).toBe(payload);
  await capture(shop, 'shop-qr-mobile-390');
  return { order, payload };
}

async function authorizePayment(wallet: Page, order: Order, payload: string, entityId: string) {
  const link = new URL(payload);
  expect(link.origin).toBe(new URL(wallet.url()).origin);
  expect(link.pathname).toBe('/ui/');
  expect(link.hash).toBe('#pay/' + encodeURIComponent(order.invoice));
  const invoice = parseXlnInvoice(payload);
  expect(invoice).toMatchObject({
    targetEntityId: entityId,
    tokenId: 1,
    amount: '4',
    description: 'Daybreak Coffee · 2 × Oat latte · ' + order.id,
    recipientUserId: expect.stringMatching(/^usr_[a-z0-9_]+$/),
  });
  await wallet.bringToFront();
  await wallet.evaluate(hash => {
    window.location.hash = hash;
  }, link.hash);
  await expect(wallet.getByTestId('pay-invoice-banner')).toBeVisible({ timeout: 15_000 });
  await expect(wallet.getByTestId('pay-resolved-entity')).toHaveText(entityId);
  await expect(wallet.getByTestId('pay-amount')).toHaveValue(order.amount);
  await expect(wallet.getByTestId('pay-amount')).not.toBeEditable();
  await expect(wallet.getByTestId('pay-note')).toHaveValue(invoice.description + ' | uid:' + invoice.recipientUserId);
  await expect(wallet.getByTestId('pay-note')).toBeDisabled();
  // The earlier USDC deposit to this merchant recorded a real settlement.
  await expect(wallet.getByTestId('pay-route-auto')).toHaveText('Auto · Fastest measured', { timeout: 30_000 });
  const quote = wallet.getByTestId('pay-quote');
  await expect(quote).toHaveAttribute('data-recipient-amount', '4000000');
  await expect(quote).toHaveAttribute('data-latency-ms', /^[1-9]\d*$/);
  await expect(quote).toHaveAttribute('data-latency-samples', /^[1-9]\d*$/);
  const timing = wallet.locator('[data-testid="pay-route-options"] [aria-pressed="true"]').getByTestId('pay-route-timing');
  const latency = Number(await quote.getAttribute('data-latency-ms'));
  const samples = await quote.getAttribute('data-latency-samples');
  await expect(timing).toBeVisible();
  await expect(timing).toHaveText(`Median ${formatSettlementDuration(latency)}`);
  await expect(timing).toHaveAttribute('title', `Last 24 hours · ${samples} settled`);
  expect((await quote.getAttribute('data-route-path'))?.split(',').at(-1)).toBe(entityId);
  const debit = BigInt((await quote.getAttribute('data-sender-amount'))!);
  const fee = BigInt((await quote.getAttribute('data-fee-amount'))!);
  expect(debit).toBe(4_000_000n + fee);
  const submit = wallet.getByTestId('pay-submit');
  await expect(submit).toBeEnabled({ timeout: 15_000 });
  await expect(wallet.getByTestId('pay-invoice-banner')).toContainText('Daybreak Coffee · 2 × Oat latte');
  const dismiss = wallet.getByRole('button', { name: 'Dismiss payment notification' });
  if (await dismiss.isVisible()) await dismiss.click();
  await capture(wallet, 'shop-wallet-confirmation', true);
  await submit.click();
  await expect(submit).toBeHidden({ timeout: 20_000 });
}

export async function payShop(walletPage: Page, custodyPage: Page, custodyBaseUrl: string) {
  await flowStep('Pay a shop order by QR code.');
  const dashboard = await custodyPage.request.get(new URL('/api/me', custodyBaseUrl).href);
  expect(dashboard.ok()).toBe(true);
  const { custody } = await dashboard.json();
  const shop = await custodyPage.context().newPage();
  let created = 0;
  shop.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/shop/checkout') created++;
  });
  try {
    await shop.setViewportSize(desktop);
    await shop.goto(new URL('/shop/', custodyBaseUrl).href, { waitUntil: 'domcontentloaded' });
    const { network } = await (await shop.request.get(new URL('/api/shop', custodyBaseUrl).href)).json();
    expect(network).toBeTruthy();
    await expect(shop.locator('header [data-network]')).toHaveText(network);
    const { order, payload } = await orderTwoLattes(shop);
    const draft = await shop.evaluate(() => sessionStorage.getItem('daybreak.pending'));
    expect(draft).toBeTruthy();
    await authorizePayment(walletPage, order, payload, custody.entityId);
    await shop.bringToFront();
    await expect(shop.locator('#payment-status')).toHaveAttribute('data-status', 'paid', { timeout: 45_000 });
    await expect(shop.locator('#receipt')).toBeVisible();
    await expect(shop.locator('#receipt-item')).toHaveText('2 × Oat latte');
    await expect(shop.locator('#receipt-total')).toHaveText(total);
    await expect(shop.locator('#receipt-id')).toHaveText(order.id);
    await expect(shop.locator('#receipt [data-network]')).toHaveText(network);
    await expect(shop.locator('#qr')).toBeHidden();
    await capture(shop, 'shop-receipt-mobile-390');
    await shop.setViewportSize(desktop);
    await capture(shop, 'shop-receipt-desktop');
    await shop.reload({ waitUntil: 'domcontentloaded' });
    await expect(shop.locator('#checkout')).toHaveText('Pay with xln');
    await expect(shop.locator('#checkout-dialog')).toBeHidden();
    const receipt = await shop.request.get(new URL('/api/shop/orders?id=' + order.id, custodyBaseUrl).href);
    expect(receipt.ok()).toBe(true);
    expect(await receipt.json()).toMatchObject({ ...order, status: 'paid' });
    // Restore the original checkout with an out-of-date response once. The
    // next poll must discover the real committed receipt without a new POST.
    await shop.evaluate(saved => sessionStorage.setItem('daybreak.pending', saved), draft!);
    const lookup = '**/api/shop/orders?id=' + order.id;
    await shop.route(lookup, route => route.fulfill({ json: { ...order, status: 'expired' } }), { times: 1 });
    await shop.reload({ waitUntil: 'domcontentloaded' });
    await expect(shop.locator('#expired-id')).toHaveText(order.id);
    await expect(shop.locator('#instructions')).toBeHidden();
    await expect(shop.locator('#retry-payment')).toBeHidden();
    await expect(shop.locator('#receipt-id')).toHaveText(order.id, { timeout: 15000 });
    await expect(shop.locator('#payment-status')).toHaveAttribute('data-status', 'paid');
    expect(created).toBe(1);
  } finally {
    await shop.close();
    await custodyPage.bringToFront();
  }
}
