import { parseUnits } from 'ethers';
import { expect, test, type Page } from '../../global-setup.mts';
import { fundUsdc, nativeTrade, type Payee } from './native';
import { allowAddress } from './wallet';

const { symbol, amount, price } = nativeTrade;
const market = symbol + '-USDC';
const fee = symbol === 'BTC' ? '0.0000001' : '0.00005';
const net = symbol === 'BTC' ? '0.0000899' : '0.04895';

async function snapshot(page: Page, base: string) {
  const response = await page.request.get(base + '/api/me');
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function sellInventory(maker: Page, base: string) {
  await maker.bringToFront();
  await expect(maker.locator('[data-asset="' + symbol + '"] .token-balance')).toHaveAttribute(
    'data-available',
    amount,
    { timeout: 20000 },
  );
  await maker.locator('#sell').click();
  await maker.locator('#limit-mode').click();
  await maker.locator('#price').fill(price);
  await maker.locator('#post-only').check();
  await maker.locator('#quantity').fill(amount);
  await maker.locator('#review-order').click();
  await maker.locator('#confirm-order').click();
  await expect(maker.locator('#order-dialog')).toBeHidden();
  expect((await snapshot(maker, base)).orders).toContainEqual(
    expect.objectContaining({
      market,
      amount,
      price,
      remaining: amount,
      side: 'sell',
      status: 'open',
      postOnly: true,
    }),
  );
}

async function capture(page: Page, state: string) {
  await test
    .info()
    .attach('payout-' + symbol + '-' + state, {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    });
}
async function submit(page: Page, selector: string, path: string) {
  const [res] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'POST'),
    page.locator(selector).click(),
  ]);
  expect(res.ok(), await res.text()).toBe(true);
  return res.json();
}

export async function payOutToChain(
  wallet: Page,
  page: Page,
  base: string,
  maker: Page,
  payee: Payee,
  capacity: () => Promise<string>,
) {
  const before = BigInt(await capacity());
  await sellInventory(maker, base);
  await page.bringToFront();
  await expect(page.locator('#asks')).toContainText(symbol === 'BTC' ? '50,000' : '100', { timeout: 20000 });
  await page.locator('#send-chain').click();
  await page.locator('#payout-symbol').selectOption(symbol);
  await page.locator('#payout-amount').fill(amount);
  await page.locator('#payout-address').fill(payee.destination);
  await expect(page.locator('#payout-quote')).toBeDisabled();
  await page.locator('#payout-deposit').click();
  await expect(page.locator('#deposit-asset')).toHaveValue('1');
  const { debit } = await fundUsdc(wallet, page, base, '5');
  await expect.poll(async () => before - BigInt(await capacity()), { timeout: 20000 }).toBe(debit);
  await page.locator('#payout-return').click();
  await expect(page.locator('#payout-address')).toHaveValue(payee.destination);
  await expect(page.locator('#payout-amount')).toHaveValue(amount);
  const quoted = submit(page, '#payout-quote', '/api/payout/quote');
  await allowAddress(wallet, page, payee.destination);
  const q = await quoted;
  expect(q).toMatchObject({
    symbol,
    address: payee.destination,
    amount,
    price,
    fee,
    cost: '5',
    maxCost: '5',
    net,
    status: 'quoted',
  });
  const status = page.locator('#payout-status');
  await expect(status).toHaveAttribute('data-status', 'quoted');
  await expect(page.locator('#payout-target')).toHaveText(payee.destination);
  await expect(page.locator('#payout-net')).toHaveText(net + ' ' + symbol);
  await expect(page.locator('#payout-cost')).toHaveText('5 USDC');
  // The purchase pays both fees, and the review names each of them once.
  expect(parseUnits(net, 9) + parseUnits(fee, 9) + parseUnits(q.networkFee, 9)).toBe(parseUnits(amount, 9));
  await expect(page.locator('#payout-review dt').filter({ hasText: 'Network fee' })).toHaveCount(1);
  await expect(page.locator('#payout-network-fee')).toHaveText(q.networkFee + ' ' + symbol);
  await capture(page, 'quote');
  const reserved = await submit(page, '#payout-confirm', '/api/payout');
  expect(reserved).toMatchObject({
    id: q.id,
    status: 'reserved',
    spent: '5',
    net,
    transferId: expect.stringMatching(/^tr_/),
    orderId: expect.any(String),
  });
  await expect(status).toHaveAttribute('data-status', /^(reserved|sent)$/);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(status).toHaveAttribute('data-status', 'finalized', { timeout: 90000 });
  await expect(page.locator('#payout-id')).toHaveText(q.id);
  await expect(page.locator('#payout-target')).toHaveText(payee.destination);
  const txId = (await page.locator('#payout-tx').innerText()).trim();
  expect(txId).toMatch(symbol === 'BTC' ? /^[0-9a-f]{64}$/ : /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
  await capture(page, 'finalized');
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  // An immediate capture after a desktop-to-mobile resize can include the
  // previous compositor frame below the old viewport.
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(page.locator('#payout-done')).toBeInViewport({ ratio: 1 });
  await expect.poll(() => page.locator('#payout-dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await capture(page, 'mobile');
  if (size) await page.setViewportSize(size);
  const replay = await page.request.post(base + '/api/payout', {
    headers: { origin: new URL(base).origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    data: { id: q.id },
  });
  expect(replay.ok()).toBe(true);
  const result = await replay.json();
  expect(result).toEqual({ ...reserved, status: 'finalized', txId });
  const state = await snapshot(page, base);
  expect(state.orders.filter((r: { clientOrderId: string }) => r.clientOrderId === q.id)).toEqual([
    expect.objectContaining({
      id: reserved.orderId,
      market,
      side: 'buy',
      status: 'filled',
      amount,
      remaining: '0',
    }),
  ]);
  expect(state.fills.filter((f: { orderId: string }) => f.orderId === reserved.orderId)).toEqual([
    expect.objectContaining({ side: 'buy', market, amount, fee, feeAsset: symbol, quoteAmount: '5' }),
  ]);
  expect(state.transfers.filter((t: { direction: string }) => t.direction === 'withdrawal')).toEqual([
    expect.objectContaining({
      id: reserved.transferId,
      symbol,
      txId,
      amount: net,
      status: 'finalized',
      address: payee.destination,
    }),
  ]);
  for (const asset of ['USDC', symbol])
    expect(state.portfolio).toContainEqual(expect.objectContaining({ symbol: asset, held: '0', available: '0' }));
  const receipt = await payee.receipt();
  expect(receipt).toMatchObject({ txId, destination: payee.destination, amount: net, submissions: 1 });
  expect(receipt.confirmations).toBeGreaterThanOrEqual(
    symbol === 'SOL' ? 1 : payee.destination.startsWith('btc-e2e-') ? 2 : 6,
  );
  const after = BigInt(await capacity());
  expect(before - after).toBe(debit);
  await test
    .info()
    .attach('outbound-' + symbol, {
      body: JSON.stringify({
        beforeMinor: String(before),
        afterMinor: String(after),
        walletDebitMinor: String(debit),
        depositMinor: '5000000',
        result,
        receipt,
      }),
      contentType: 'application/json',
    });
  await page.locator('#payout-done').click();
}
