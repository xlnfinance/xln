import { describe, expect, test } from 'bun:test';

import {
  requireTrustedPaymentGateway,
  resolvePaymentDeadlineWindow,
} from '../../../protocol/payments/delivery';
import { toJHeight, toUnixMs } from '../../../protocol/units';

describe('protocol/payments/delivery', () => {
  test('resolvePaymentDeadlineWindow computes valid instant and async windows', () => {
    const instant = resolvePaymentDeadlineWindow({
      mode: 'instant',
      runtimeJHeight: toJHeight(100),
      timestamp: toUnixMs(1_700_000_000_000),
      totalHops: 2,
      blockTimeMs: 12_000,
    });
    expect(instant.baseTimelock > 1_700_000_000_000n).toBe(true);
    expect(instant.baseHeight > 100).toBe(true);

    const asyncWin = resolvePaymentDeadlineWindow({
      mode: 'async',
      runtimeJHeight: toJHeight(100),
      timestamp: toUnixMs(1_700_000_000_000),
      totalHops: 2,
      blockTimeMs: 12_000,
    });
    expect(asyncWin.baseTimelock > instant.baseTimelock).toBe(true);
  });

  test('resolvePaymentDeadlineWindow rejects invalid mode, hops, timestamp, and height', () => {
    const base = {
      mode: 'instant' as const,
      runtimeJHeight: toJHeight(10),
      timestamp: toUnixMs(1_700_000_000_000),
      totalHops: 1,
      blockTimeMs: 12_000,
    };

    expect(() => resolvePaymentDeadlineWindow({ ...base, mode: 'direct' as never })).toThrow(
      'PAYMENT_DELIVERY_MODE_INVALID',
    );
    expect(() => resolvePaymentDeadlineWindow({ ...base, mode: Symbol('m') as never })).toThrow(
      'PAYMENT_DELIVERY_MODE_INVALID',
    );
    for (const badHops of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolvePaymentDeadlineWindow({ ...base, totalHops: badHops })).toThrow(
        'PAYMENT_DEADLINE_HOPS_INVALID',
      );
    }
    for (const badTs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolvePaymentDeadlineWindow({ ...base, timestamp: badTs as never })).toThrow(
        'PAYMENT_DEADLINE_TIMESTAMP_INVALID',
      );
    }
    for (const badHeight of [-1, 1.5, Number.NaN]) {
      expect(() => resolvePaymentDeadlineWindow({ ...base, runtimeJHeight: badHeight as never })).toThrow(
        'PAYMENT_DEADLINE_HEIGHT_INVALID',
      );
    }
  });

  test('requireTrustedPaymentGateway accepts valid 3-hop route and rejects non-arrays, whitespace, and Symbols', () => {
    expect(requireTrustedPaymentGateway(['alice', 'gw1', 'bob'], 'bob', 'gw1')).toBe('gw1');

    // String of length 3 previously bypassed route.length === 3
    expect(() => requireTrustedPaymentGateway('agb' as unknown as string[], 'b', 'g')).toThrow(
      'TRUSTED_PAYMENT_GATEWAY_INVALID',
    );
    // Array-like object
    expect(() =>
      requireTrustedPaymentGateway({ length: 3, 0: 'alice', 1: 'gw1', 2: 'bob' } as unknown as string[], 'bob', 'gw1'),
    ).toThrow('TRUSTED_PAYMENT_GATEWAY_INVALID');
    // Whitespace-only gateway or source
    expect(() => requireTrustedPaymentGateway(['alice', '   ', 'bob'], 'bob', '   ')).toThrow(
      'TRUSTED_PAYMENT_GATEWAY_INVALID',
    );
    expect(() => requireTrustedPaymentGateway(['   ', 'gw1', 'bob'], 'bob', 'gw1')).toThrow(
      'TRUSTED_PAYMENT_GATEWAY_INVALID',
    );
    // Symbol / null-proto must not throw TypeError during error formatting
    expect(() =>
      requireTrustedPaymentGateway(['alice', 'gw1', 'bob'], Symbol('t') as unknown as string, Object.create(null)),
    ).toThrow('TRUSTED_PAYMENT_GATEWAY_INVALID');
  });
});
