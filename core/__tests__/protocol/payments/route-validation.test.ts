import { expect, test } from 'bun:test';

import { requireCommittedDirectPaymentRoute } from '../../../protocol/payments/route';

test('requireCommittedDirectPaymentRoute accepts valid dense committed routes', () => {
  expect(
    requireCommittedDirectPaymentRoute({
      sourceEntityId: '0x1111',
      targetEntityId: '0x3333',
      route: ['0x1111', '0x2222', '0x3333'],
    }),
  ).toEqual(['0x1111', '0x2222', '0x3333']);
});

test('requireCommittedDirectPaymentRoute rejects sparse route arrays with holes instead of leaving undefined hops', () => {
  const sparse = new Array<string>(3);
  sparse[0] = '0x1111';
  sparse[2] = '0x3333';
  expect(() =>
    requireCommittedDirectPaymentRoute({
      sourceEntityId: '0x1111',
      targetEntityId: '0x3333',
      route: sparse,
    }),
  ).toThrow('DIRECT_PAYMENT_ROUTE_ENTRY_INVALID:1');
});

test('requireCommittedDirectPaymentRoute rejects whitespace-only hops and empty endpoints', () => {
  expect(() =>
    requireCommittedDirectPaymentRoute({
      sourceEntityId: '0x1111',
      targetEntityId: '0x3333',
      route: ['0x1111', '   ', '0x3333'],
    }),
  ).toThrow('DIRECT_PAYMENT_ROUTE_ENTRY_INVALID:1');

  expect(() =>
    requireCommittedDirectPaymentRoute({
      sourceEntityId: '',
      targetEntityId: '0x3333',
      route: ['', '0x3333'],
    }),
  ).toThrow('DIRECT_PAYMENT_ROUTE_ENTRY_INVALID:0');
});
