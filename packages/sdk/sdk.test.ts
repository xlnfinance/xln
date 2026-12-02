import { describe, expect, test } from 'bun:test';
import { createInvoiceLink, createXlnClient, parseInvoiceLink } from './index';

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
});
