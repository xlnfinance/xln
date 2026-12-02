import { describe, expect, test } from 'bun:test';
import {
  PRICE_TICK_SCALE,
  computeTwoSidedQuote,
  createInvoiceLink,
  createXlnClient,
  parseInvoiceLink,
  withXlnHttp402,
} from './index';

const ALICE = `0x${'11'.repeat(32)}`;
const HUB = `0x${'22'.repeat(32)}`;

describe('@xln/sdk', () => {
  test('round-trips canonical payment invoice links cleanly', () => {
    const link = createInvoiceLink({
      recipientEntityId: ALICE,
      tokenSymbol: 'usdc',
      amount: '25.50',
      hubEntityId: HUB,
      memo: 'OTC fill #42',
      baseUrl: 'https://xln.finance',
    });
    expect(link).toContain('https://xln.finance/ui/#pay/');
    const parsed = parseInvoiceLink(link);
    expect(parsed).toEqual({
      recipientEntityId: ALICE,
      tokenSymbol: 'USDC',
      amount: '25.50',
      hubEntityId: HUB,
      memo: 'OTC fill #42',
    });
  });

  test('rejects invalid recipient, non-positive amount, and non-http origins', () => {
    expect(() =>
      createInvoiceLink({ recipientEntityId: '0x1234', tokenSymbol: 'USDC', amount: '10' }),
    ).toThrow('XLN_SDK_RECIPIENT_ENTITY_INVALID');
    expect(() =>
      createInvoiceLink({ recipientEntityId: ALICE, tokenSymbol: 'USDC', amount: '0' }),
    ).toThrow('XLN_SDK_AMOUNT_INVALID');
    expect(() => createXlnClient({ apiBaseUrl: 'javascript:alert(1)' })).toThrow(
      'XLN_SDK_ORIGIN_PROTOCOL_INVALID',
    );
  });

  test('builds desktop xln:// deep links cleanly', () => {
    const client = createXlnClient({ apiBaseUrl: 'https://xln.finance' });
    const desktop = client.createDesktopPayLink({
      recipientEntityId: ALICE,
      tokenSymbol: 'USDT',
      amount: '100',
    });
    expect(desktop).toBe(`xln://pay/${ALICE}?token=USDT&amount=100`);
  });

  test('withXlnHttp402 returns 402 challenge without receipt and passes verified receipt', async () => {
    const verified = new Set(['rcpt:abc123456789']);
    const guarded = withXlnHttp402(
      {
        recipientEntityId: ALICE,
        tokenSymbol: 'USDC',
        pricePerCall: '0.0005',
        verifyReceipt: receipt => verified.has(receipt),
      },
      () => new Response(JSON.stringify({ ok: true, answer: 42 }), { status: 200 }),
    );

    const unpaid = await guarded(new Request('https://api.example.com/v1/infer'));
    expect(unpaid.status).toBe(402);
    expect(unpaid.headers.get('WWW-Authenticate')).toContain('XLN realm="xln-api"');
    expect(unpaid.headers.get('X-XLN-Invoice')).toContain('/ui/#pay/');
    const body = (await unpaid.json()) as { error: string; amount: string };
    expect(body.error).toBe('PAYMENT_REQUIRED');
    expect(body.amount).toBe('0.0005');

    const forged = await guarded(
      new Request('https://api.example.com/v1/infer', { headers: { 'x-xln-receipt': 'rcpt:forged999' } }),
    );
    expect(forged.status).toBe(402);

    const paid = await guarded(
      new Request('https://api.example.com/v1/infer', { headers: { 'x-xln-receipt': 'rcpt:abc123456789' } }),
    );
    expect(paid.status).toBe(200);
    expect(await paid.json()).toEqual({ ok: true, answer: 42 });
  });

  test('computeTwoSidedQuote maintains strict BigInt spread, inventory skew, and position pause', () => {
    const neutral = computeTwoSidedQuote({
      midPriceTicks: PRICE_TICK_SCALE,
      halfSpreadBps: 10n,
      maxSkewBps: 20n,
      inventoryMinor: 0n,
      maxInventoryMinor: 100_000_000n,
      quoteSizeMinor: 5_000_000n,
    });
    expect(neutral.bidPriceTicks).toBe(99_900_000n);
    expect(neutral.askPriceTicks).toBe(100_100_000n);
    expect(neutral.bidSizeMinor).toBe(5_000_000n);
    expect(neutral.askSizeMinor).toBe(5_000_000n);
    expect(neutral.skewBps).toBe(0n);

    const longCap = computeTwoSidedQuote({
      midPriceTicks: PRICE_TICK_SCALE,
      halfSpreadBps: 10n,
      maxSkewBps: 20n,
      inventoryMinor: 100_000_000n,
      maxInventoryMinor: 100_000_000n,
      quoteSizeMinor: 5_000_000n,
    });
    expect(longCap.skewBps).toBe(20n);
    expect(longCap.bidSizeMinor).toBe(0n);
    expect(longCap.askSizeMinor).toBe(5_000_000n);
    expect(longCap.askPriceTicks).toBeLessThan(neutral.askPriceTicks);
    expect(longCap.askPriceTicks).toBeGreaterThan(longCap.bidPriceTicks);
  });
});
