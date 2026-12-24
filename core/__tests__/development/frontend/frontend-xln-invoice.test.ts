import { describe, expect, test } from 'bun:test';

import {
  buildWalletPayHref,
  buildXlnHandleDeepLink,
  buildXlnHandleLink,
  buildXlnInvoiceDeepLink,
  normalizeXlnHandle,
  parseXlnInvoice,
  readInvoiceAmount,
} from '../../../../frontend/src/lib/utils/xlnInvoice';

const TARGET = `0x${'ab'.repeat(32)}`;
const PAYLOAD = encodeURIComponent(`${TARGET}?token=1&amount=5&desc=Local+payment`);

describe('xln invoice URL policy', () => {
  test('only a blank receive request accepts any amount', () => {
    for (const input of ['', '  ']) expect(readInvoiceAmount(input, 6)).toEqual({ amount: 0n, error: null });
    expect(readInvoiceAmount('0.000001', 6)).toEqual({ amount: 1n, error: null });
    expect(readInvoiceAmount('1.0000001', 18).amount).toBe(1_000_000_100_000_000_000n);
    for (const input of ['0', '0.000000', '-1', '1,5', 'abc', '1.0000001', '1'.repeat(65)]) {
      expect(readInvoiceAmount(input, 6)).toEqual({ amount: null, error: expect.any(String) });
    }
    expect(readInvoiceAmount('1', undefined).amount).toBeNull();
  });

  test('a payment link never shortens the requested amount', () => {
    const amount = '1'.repeat(64);
    expect(parseXlnInvoice(buildWalletPayHref({ targetEntityId: TARGET, amount })).amount).toBe(amount);
    expect(() => buildWalletPayHref({ targetEntityId: TARGET, amount: amount + '2' })).toThrow('too long');
  });

  test('accepts HTTP only for an exact loopback host', () => {
    expect(parseXlnInvoice(`http://127.0.0.1:8080/app#pay/${PAYLOAD}`)).toMatchObject({
      targetEntityId: TARGET,
      tokenId: 1,
      amount: '5',
      description: 'Local payment',
    });
    expect(parseXlnInvoice(`http://localhost:8080/app#pay/${PAYLOAD}`).amount).toBe('5');
    expect(() => parseXlnInvoice(`http://xln.finance/app#pay/${PAYLOAD}`)).toThrow('Unsupported invoice format');
    expect(() => parseXlnInvoice(`http://127.0.0.1.evil.test/app#pay/${PAYLOAD}`)).toThrow('Unsupported invoice format');
  });

  test('round-trips canonical xln app invoice links', () => {
    const link = buildXlnInvoiceDeepLink({
      targetEntityId: TARGET,
      tokenId: 1,
      amount: '5',
      description: 'Local payment',
    });
    expect(link).toBe(`xln://pay/${TARGET}?token=1&amount=5&desc=Local+payment`);
    expect(parseXlnInvoice(link)).toMatchObject({
      source: 'app-url',
      targetEntityId: TARGET,
      tokenId: 1,
      amount: '5',
      description: 'Local payment',
    });
  });
});


test('payment links open the address the wallet is served from, and an installed app links to xln.finance', () => {
  const intent = { targetEntityId: TARGET, tokenId: 1, amount: '5' };
  for (const href of ['http://localhost:5183/receive', 'http://127.0.0.1:8081/app#accounts/receive', 'https://xln.finance/ui/', 'https://wallet.example/ui/']) {
    const link = new URL(buildWalletPayHref(intent, href));
    expect([link.origin, link.pathname]).toEqual([new URL(href).origin, new URL(href).pathname]);
    expect(decodeURIComponent(link.hash)).toBe(`#pay/${TARGET}?token=1&amount=5`);
  }
  for (const href of ['', 'capacitor://localhost/index.html']) {
    expect(buildWalletPayHref(intent, href)).toStartWith('https://xln.finance/ui/#pay/');
  }
});

test('both wallets reject conflicting description attribution when a custody user is supplied', () => {
  for (const description of ['uid:bob', 'Lunch uid:bob', 'Lunch|uid:bob', 'Lunch\tuid:bob', 'uid:bob | uid:alice']) {
    const params = new URLSearchParams({ target: TARGET, desc: description, u: 'alice' });
    expect(() => parseXlnInvoice(`xln://pay?${params}`)).toThrow('Invoice description contains custody attribution');
  }
  expect(parseXlnInvoice(`xln://pay?target=${TARGET}&desc=fluid:ok&u=alice`).recipientUserId).toBe('alice');
  expect(parseXlnInvoice(`xln://pay?target=${TARGET}&desc=uid:bob`).description).toBe('uid:bob');
});

test('custody uid is validated before whitespace normalization or truncation', () => {
  for (const uid of ['', ' alice', 'alice ', 'ali\nce', 'ali ce', 'alice|uid:bob', 'alice:bob', 'álîce', 'a'.repeat(97)]) {
    const params = new URLSearchParams({ target: TARGET, u: uid });
    expect(() => parseXlnInvoice(`xln://pay?${params}`)).toThrow();
  }
  for (const uid of ['alice', 'Alice_09-z', 'a'.repeat(96)]) {
    expect(parseXlnInvoice(`xln://pay?target=${TARGET}&u=${uid}`).recipientUserId).toBe(uid);
  }
});

test('handle payment links build without @, accept optional @, reject route words, and validate every cadence', () => {
  expect(normalizeXlnHandle('homakov')).toBe('homakov');
  expect(normalizeXlnHandle('@Homakov')).toBe('homakov');
  for (const reserved of ['app', 'home', 'pay', 'swap', 'lend', 'assets', 'settings', 'receive', 'move', '0x1234', TARGET]) {
    expect(normalizeXlnHandle(reserved)).toBeNull();
  }

  const link = buildXlnHandleLink('homakov', { amount: '20', tokenId: 1, recurringInterval: '30d' });
  expect(link).toBe('https://xln.finance/pay/homakov?token=1&amount=20&every=30d');
  expect(buildXlnHandleDeepLink('@homakov', { amount: '25', tokenId: 1 })).toBe('xln://pay/homakov?token=1&amount=25');

  expect(parseXlnInvoice(link)).toMatchObject({
    source: 'wallet-url',
    targetEntityId: '',
    targetHandle: 'homakov',
    amount: '20',
    tokenId: 1,
    recurringInterval: '30d',
  });
  expect(parseXlnInvoice('https://xln.finance/pay/@homakov?amount=25&token=1')).toMatchObject({
    targetHandle: 'homakov',
    amount: '25',
    tokenId: 1,
  });
  expect(parseXlnInvoice('xln://homakov?amount=25')).toMatchObject({
    source: 'app-url',
    targetHandle: 'homakov',
    amount: '25',
  });

  for (const bad of [
    'https://xln.finance/pay/pay?amount=5',
    'https://xln.finance/pay/homakov/extra?amount=5',
    'xln://pay/homakov/extra?amount=5',
    'https://xln.finance/pay/0x1234',
    'https://xln.finance/pay/homakov?amount=20&every=0d',
    'https://xln.finance/pay/homakov?amount=20&every=30d&every=7d',
  ]) {
    expect(() => parseXlnInvoice(bad)).toThrow();
  }
});

test('a long payment note is never cut inside an emoji', () => {
  const desc = encodeURIComponent(`${'a'.repeat(199)}\u{1F600}`);
  const parsed = parseXlnInvoice(`xln://pay/${TARGET}?token=1&amount=5&desc=${desc}`);
  expect(parsed.description).toBe('a'.repeat(199));
});
