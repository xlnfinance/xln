import { expect, test } from 'bun:test';

import {
  deliveryAccepted,
  isDeliveryResult,
  requireDeliveryResult,
} from '../../../protocol/payments/delivery-result';

test('isDeliveryResult accepts valid DeliveryResult objects', () => {
  expect(isDeliveryResult(deliveryAccepted())).toBe(true);
  expect(
    isDeliveryResult({
      outcome: 'deferred',
      code: 'ROUTE_DIRECT_SESSION_NOT_READY',
      retryable: true,
      fatal: false,
      terminal: false,
    }),
  ).toBe(true);
});

test('isDeliveryResult rejects arrays with expando DeliveryResult properties', () => {
  const spoofedArray = Object.assign([], {
    outcome: 'delivered',
    code: 'DELIVERY_ACCEPTED',
    retryable: false,
    fatal: false,
    terminal: true,
  });
  expect(isDeliveryResult(spoofedArray)).toBe(false);
  expect(() => requireDeliveryResult(spoofedArray, 'TEST')).toThrow('TEST: expected DeliveryResult');
});

test('isDeliveryResult rejects empty or whitespace-only code strings', () => {
  expect(
    isDeliveryResult({
      outcome: 'delivered',
      code: '',
      retryable: false,
      fatal: false,
      terminal: true,
    }),
  ).toBe(false);
  expect(
    isDeliveryResult({
      outcome: 'failed',
      code: '   ',
      retryable: false,
      fatal: true,
      terminal: true,
    }),
  ).toBe(false);
});
