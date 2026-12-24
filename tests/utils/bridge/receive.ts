import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { parseUnits } from 'ethers';
import { allowBrowserIssue, expect, test, type Page } from '../../global-setup.mts';

import { nativeTrade } from './native';

type Quote = {
  id: string;
  source: 'USD' | typeof nativeTrade.symbol | 'USDC';
  asset: string;
  amount: string;
  gross: string;
  price: string;
  net: string;
  routeFee: string;
  tradeFee: string;
  entityId: string;
};
type Account = {
  delivery: { entityId: string; bankDemo: boolean };
  portfolio: { symbol: string; available: string; held: string }[];
  activity: { kind: string; id: string; description: string }[];
  orders: { id: string; clientOrderId: string }[];
  fills: { orderId: string }[];
};

const minor = (value: string) => parseUnits(value, 6);
function available(account: Account, symbol: string) {
  const item = account.portfolio.find(row => row.symbol === symbol);
  if (!item) throw new Error('MISSING_DELIVERY_ASSET:' + symbol);
  return item.available;
}
async function read(page: Page, url: string) {
  const response = await page.request.get(url);
  expect(response.ok()).toBe(true);
  return response.json();
}
async function submit(page: Page, button: string, path: string) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'POST'),
    page.locator(button).click(),
  ]);
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

async function screenshot(page: Page, name: string) {
  await test.info().attach(name, {
    body: await page.screenshot({ path: test.info().outputPath(name + '.png') }),
    contentType: 'image/png',
  });
}

async function review(page: Page, source: Quote['source'], account: Account): Promise<Quote> {
  const amount =
    source === nativeTrade.symbol ? nativeTrade.amount : source === 'USDC' ? available(account, 'USDC') : '0.50';
  await page.locator('#receive-xln').click();
  await page.locator('#receive-source').selectOption(source);
  await page.locator('#receive-asset').selectOption('USDC');
  if (source === 'USDC') {
    await page.locator('#receive-max').click();
    await expect(page.locator('#receive-amount')).toHaveValue(amount);
  } else await page.locator('#receive-amount').fill(amount);
  const q: Quote = await submit(page, '#receive-quote', '/api/delivery/quote');
  expect(q).toMatchObject({
    id: expect.stringMatching(/^dv_[a-f0-9]{32}$/),
    status: 'quoted',
    entityId: account.delivery.entityId,
    source,
    asset: 'USDC',
    amount,
    ...(source === nativeTrade.symbol
      ? { price: nativeTrade.price, gross: '5', tradeFee: '0.005' }
      : { price: '1', gross: source === 'USDC' ? amount : '0.5', tradeFee: '0' }),
  });
  expect(minor(q.net)).toBeGreaterThan(0n);
  expect(minor(q.net) + minor(q.routeFee) + minor(q.tradeFee)).toBeLessThanOrEqual(minor(q.gross));
  await expect(page.locator('#receive-status')).toHaveAttribute('data-status', 'quoted');
  await expect(page.locator('#receive-net')).toHaveText(q.net + ' USDC');
  await expect(page.locator('#receive-entity')).toHaveText(q.entityId);
  await screenshot(page, 'receive-' + source + '-quote');
  return q;
}

/** Another order takes the balance between the quote and its confirmation, so the exchange refuses. */
async function keepRefusal(page: Page, base: string) {
  const post = async (path: string, data: object) => {
    const response = await page.request.post(base + path, {
      headers: { origin: base, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      data,
    });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const { order } = await post('/api/orders', {
    clientOrderId: randomUUID(),
    market: nativeTrade.symbol + '-USDC',
    side: 'sell',
    amount: nativeTrade.amount,
    price: String(Number(nativeTrade.price) * 2),
    postOnly: true,
    timeInForce: 'GTC',
  });
  const checked = page.waitForResponse(
    r => new URL(r.url()).pathname === '/api/delivery' && r.request().method() === 'GET',
  );
  // This refusal is the point of the step.
  allowBrowserIssue({ type: 'http', method: 'POST', status: 400, url: /\/api\/delivery$/ });
  allowBrowserIssue({ type: 'console', message: 'the server responded with a status of 400' });
  await page.locator('#receive-confirm').click();
  expect((await (await checked).json()).status).toBe('quoted');
  // The page has now drawn the request again. The reason is still there, and the same request can be repeated.
  await expect(page.locator('#receive-edit')).toBeVisible();
  await expect(page.locator('#receive-error')).toContainText('Your available balance does not cover this amount.');
  await expect(page.locator('#receive-confirm')).toBeVisible();
  await post('/api/cancel', { id: order.id });
  await page.locator('#receive-edit').click();
  await expect(page.locator('#receive-error')).toBeEmpty();
  await page.locator('#receive-dialog [data-close]').first().click();
}

function assertPosted(before: Account, after: Account, q: Quote, orderId: string | null) {
  const rows = after.activity.filter(item => item.id === 'wd_' + q.id);
  expect(after.activity.filter(item => item.kind === 'withdrawal')).toHaveLength(
    before.activity.filter(item => item.kind === 'withdrawal').length + 1,
  );
  const debit = minor(q.net) + minor(q.routeFee);
  expect(rows).toEqual([
    expect.objectContaining({
      id: 'wd_' + q.id,
      kind: 'withdrawal',
      status: 'finalized',
      tokenId: 1,
      counterpartyEntityId: q.entityId,
      requestedAmountMinor: String(minor(q.net)),
      feeMinor: String(minor(q.routeFee)),
      amountMinor: String(debit),
      hashlock: expect.stringMatching(/^0x[0-9a-f]{64}$/i),
    }),
  ]);
  expect(minor(available(after, 'USDC')) - minor(available(before, 'USDC'))).toBe(
    q.source === 'USDC' ? -debit : minor(q.gross) - minor(q.tradeFee) - debit,
  );
  const sells = after.orders.filter(order => order.clientOrderId === q.id);
  if (q.source === nativeTrade.symbol) {
    expect(available(before, q.source)).toBe(q.amount);
    expect(available(after, q.source)).toBe('0');
    expect(sells).toEqual([
      expect.objectContaining({
        id: orderId,
        market: q.source + '-USDC',
        side: 'sell',
        status: 'filled',
        amount: q.amount,
        remaining: '0',
      }),
    ]);
    expect(after.fills.filter(fill => fill.orderId === orderId)).toEqual([
      expect.objectContaining({
        market: q.source + '-USDC',
        side: 'sell',
        price: q.price,
        amount: q.amount,
        fee: q.tradeFee,
        feeAsset: 'USDC',
        quoteAmount: q.gross,
      }),
    ]);
  } else {
    expect(orderId).toBeNull();
    expect(sells).toHaveLength(0);
  }
}

export async function receiveInXln(
  custodyPage: Page,
  custodyBaseUrl: string,
  tempRoot: string,
  provider: string,
  capacity: () => Promise<string>,
) {
  const page = custodyPage;
  const base = new URL(custodyBaseUrl).origin;
  const me = (): Promise<Account> => read(page, base + '/api/me');
  const status = page.locator('#receive-status');
  const evidence = [];
  for (const source of [nativeTrade.symbol, 'USD', 'USDC'] as const) {
    const initial = BigInt(await capacity());
    const before = await me();
    expect(before.delivery).toMatchObject({ bankDemo: true, entityId: expect.stringMatching(/^0x[0-9a-f]{64}$/i) });
    if (source === nativeTrade.symbol) {
      await review(page, source, before);
      await keepRefusal(page, base);
    }
    const quote = await review(page, source, before);
    const { id } = quote;
    const submitted = await submit(page, '#receive-confirm', '/api/delivery');
    expect(submitted.id).toBe(id);
    await expect(page.locator('#receive-id')).toHaveText(id);
    if (source === 'USD') {
      expect(submitted.status).toBe('bank_pending');
      await expect(status).toHaveAttribute('data-status', 'bank_pending');
      const pending = await me();
      expect(pending.activity).toEqual(before.activity);
      expect(pending.portfolio).toEqual(before.portfolio);
      await screenshot(page, 'receive-USD-bank-pending');
      execFileSync(
        'bun',
        [
          'custody/bridge/settle-demo.ts',
          join(tempRoot, 'custody.sqlite'),
          id,
          provider,
          'test_' + randomUUID(),
          quote.amount,
        ],
        { timeout: 15_000 },
      );
    }
    await expect(status).toHaveAttribute('data-status', 'finalized', { timeout: 90_000 });
    await expect(page.locator('#receive-net')).toHaveText(quote.net + ' USDC');
    await screenshot(page, 'receive-' + source + '-finalized');
    const delivery = await read(page, base + '/api/delivery?id=' + encodeURIComponent(id));
    expect(delivery).toMatchObject({
      id,
      status: 'finalized',
      withdrawalId: 'wd_' + id,
      net: quote.net,
      entityId: quote.entityId,
    });
    const after = await me();
    assertPosted(before, after, quote, delivery.orderId);
    await expect.poll(async () => BigInt(await capacity()) - initial, { timeout: 20000 }).toBe(minor(quote.net));
    evidence.push({
      source,
      amount: quote.amount,
      netUSDC: quote.net,
      tradeFee: quote.tradeFee,
      routeFee: quote.routeFee,
      beforeMinor: String(initial),
      afterMinor: await capacity(),
      status: delivery.status,
      withdrawal: delivery.withdrawalId,
    });

    const replay = await page.request.post(base + '/api/delivery', {
      headers: { origin: base, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      data: { id },
    });
    expect(replay.ok()).toBe(true);
    expect(await replay.json()).toEqual(delivery);
    const repeated = await me();
    expect(repeated.activity).toEqual(after.activity);
    expect(repeated.portfolio).toEqual(after.portfolio);
    expect(repeated.orders).toEqual(after.orders);
    expect(repeated.fills).toEqual(after.fills);
    await page.locator('#receive-done').click();
    await expect(page.locator('#receive-dialog')).toBeHidden();
  }
  await test
    .info()
    .attach('wallet-delivery-balance', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
}
