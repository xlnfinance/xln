import { describe, expect, test } from 'bun:test';
import { isDeliveryResult, requireDeliveryResult } from '../delivery-result';

describe('isDeliveryResult guards (#163)', () => {
  test('rejects arrays with expando properties and blank code strings', () => {
    const valid = { outcome: 'delivered', code: 'DELIVERY_ACCEPTED', retryable: false, fatal: false, terminal: true };
    expect(isDeliveryResult(valid)).toBe(true);

    const arr: any = [];
    Object.assign(arr, valid);
    expect(isDeliveryResult(arr)).toBe(false);
    expect(() => requireDeliveryResult(arr, 'TEST')).toThrow('TEST: expected DeliveryResult');

    expect(isDeliveryResult({ ...valid, code: '' })).toBe(false);
    expect(isDeliveryResult({ ...valid, code: '   ' })).toBe(false);
  });
});
