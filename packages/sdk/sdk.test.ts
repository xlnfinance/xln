import { describe, expect, test } from 'bun:test';
import { parseXlnInvoice } from '../../frontend/src/lib/utils/xlnInvoice';
import {
  PRICE_TICK_SCALE,
  buildHttp402Challenge,
  computeTwoSidedQuote,
  createInvoiceLink,
  createXlnClient,
  parseInvoiceLink,
  withXlnHttp402,
} from './index';

const ALICE = `0x${'11'.repeat(32)}`;

describe('@xln/sdk', () => {
  test('round-trips canonical payment invoice links and matches wallet xlnInvoice parser', () => {
    const link = createInvoiceLink({
      recipientEntityId: ALICE,
      tokenId: 1,
      amount: '25.50',
      description: 'OTC fill #42',
      jurisdictionId: 'evm-31337',
      baseUrl: 'https://xln.finance',
    });
    expect(link).toContain('https://xln.finance/ui/#pay/');
    const parsed = parseInvoiceLink(link);
    expect(parsed).toEqual({
      recipientEntityId: ALICE,
      tokenId: 1,
      amount: '25.50',
      description: 'OTC fill #42',
      jurisdictionId: 'evm-31337',
    });
    // Cross-compatibility proof: wallet's strict xlnInvoice parser accepts SDK links verbatim!
    const walletParsed = parseXlnInvoice(link);
    expect(walletParsed.targetEntityId).toBe(ALICE);
    expect(walletParsed.tokenId).toBe(1);
    expect(walletParsed.amount).toBe('25.50');
    expect(walletParsed.description).toBe('OTC fill #42');
    expect(walletParsed.jurisdictionId).toBe('evm-31337');
  });

  test('rejects invalid recipient, invalid tokenId, non-positive amount, and non-http origins', () => {
    expect(() =>
      createInvoiceLink({ recipientEntityId: '0x1234', tokenId: 1, amount: '10' }),
    ).toThrow('XLN_SDK_RECIPIENT_ENTITY_INVALID');
    expect(() =>
      createInvoiceLink({ recipientEntityId: ALICE, tokenId: 0, amount: '10' }),
    ).toThrow('XLN_SDK_TOKEN_ID_INVALID');
    expect(() =>
      createInvoiceLink({ recipientEntityId: ALICE, tokenId: 1, amount: '0' }),
    ).toThrow('XLN_SDK_AMOUNT_INVALID');
    expect(() => createXlnClient({ apiBaseUrl: 'javascript:alert(1)' })).toThrow(
      'XLN_SDK_ORIGIN_PROTOCOL_INVALID',
    );
  });

  test('builds and parses desktop xln:// deep links cleanly', () => {
    const client = createXlnClient({ apiBaseUrl: 'https://xln.finance' });
    const desktop = client.createDesktopPayLink({
      recipientEntityId: ALICE,
      tokenId: 2,
      amount: '100',
      description: 'Desktop fill',
    });
    expect(desktop).toBe(`xln://pay/${ALICE}?token=2&amount=100&desc=Desktop+fill`);
    expect(parseInvoiceLink(desktop)).toEqual({
      recipientEntityId: ALICE,
      tokenId: 2,
      amount: '100',
      description: 'Desktop fill',
    });
    expect(parseXlnInvoice(desktop).tokenId).toBe(2);
  });

  test('buildHttp402Challenge strips CR/LF, quotes, and non-ASCII from realm safely', () => {
    const challenge = buildHttp402Challenge({
      recipientEntityId: ALICE,
      tokenId: 1,
      pricePerCall: '0.01',
      realm: '\u041e\u043f\u043b\u0430\u0442\u0430"\r\nX-Injected: pwned',
    });
    const authHeader = challenge.headers['WWW-Authenticate'] ?? '';
    expect(authHeader).not.toContain('\r');
    expect(authHeader).not.toContain('\n');
    expect(authHeader).toContain('XLN realm="X-Injected: pwned"');
    // Must construct a valid Fetch Response without throwing TypeError!
    expect(new Response('ok', { status: 402, headers: challenge.headers }).status).toBe(402);
  });

  test('rejects dual-recipient xln://pay/<A>?target=<B>, duplicate params, and overlong jId identically to wallet', () => {
    const BOB = `0x${'22'.repeat(32)}`;
    const dual = `xln://pay/${ALICE}?target=${BOB}&token=1&amount=10`;
    expect(() => parseInvoiceLink(dual)).toThrow('XLN_SDK_INVOICE_DUPLICATE_FIELD:target');
    expect(() => parseXlnInvoice(dual)).toThrow('Invoice contains duplicate payment fields');
    expect(() => parseInvoiceLink(`xln://pay/${ALICE}?token=1&token=2&amount=10`)).toThrow(
      'XLN_SDK_INVOICE_DUPLICATE_FIELD:token',
    );
    expect(() =>
      createInvoiceLink({ recipientEntityId: ALICE, tokenId: 1, amount: '10', jurisdictionId: 'x'.repeat(65) }),
    ).toThrow('XLN_SDK_JURISDICTION_ID_INVALID');
    // Third-party API domain still emits canonical wallet origin parseable by xlnInvoice.ts.
    const apiClient = createXlnClient({ apiBaseUrl: 'https://api.merchant.example' });
    const merchantLink = apiClient.createInvoiceLink({ recipientEntityId: ALICE, tokenId: 1, amount: '5' });
    expect(merchantLink.startsWith('https://xln.finance/ui/#pay/')).toBe(true);
    expect(parseXlnInvoice(merchantLink).targetEntityId).toBe(ALICE);
  });

  test('withXlnHttp402 returns 402 challenge without receipt and passes verified receipt', async () => {
    const verified = new Set(['rcpt:abc123456789']);
    const guarded = withXlnHttp402(
      {
        recipientEntityId: ALICE,
        tokenId: 1,
        pricePerCall: '0.0005',
        verifyReceipt: receipt => verified.has(receipt),
      },
      () => new Response(JSON.stringify({ ok: true, answer: 42 }), { status: 200 }),
    );

    const unpaid = await guarded(new Request('https://api.example.com/v1/infer'));
    expect(unpaid.status).toBe(402);
    expect(unpaid.headers.get('WWW-Authenticate')).toContain('XLN realm="xln-api"');
    expect(unpaid.headers.get('X-XLN-Invoice')).toContain('/ui/#pay/');
    const body = (await unpaid.json()) as { error: string; amount: string; tokenId: number };
    expect(body.error).toBe('PAYMENT_REQUIRED');
    expect(body.amount).toBe('0.0005');
    expect(body.tokenId).toBe(1);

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
