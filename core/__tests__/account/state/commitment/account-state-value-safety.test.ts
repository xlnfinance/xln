import { describe, expect, test } from 'bun:test';
import { encodeAccountStateValueOracle } from '../../../helpers/account-state-value-oracle';

import {
  encodeAccountStateValue,
} from '../../../../account/commitment/account-state-value';

describe('canonical account RLP state-value safety (Board 6.4)', () => {
  test('text writes agree with the independent RLP encoder across both byte and cache boundaries', () => {
    for (const size of [1, 55, 56, 64, 65, 66, 67, 255, 256, 1024]) {
      const value = ['a'.repeat(size), '\u044e'.repeat(size), '🚀'.repeat(size)];
      expect(encodeAccountStateValue(value)).toEqual(encodeAccountStateValueOracle(value));
    }
  });

  test('normalizes -0 to 0 identically across fast writer and oracle', () => {
    expect(encodeAccountStateValue(-0)).toEqual(encodeAccountStateValue(0));
    expect(encodeAccountStateValue(-0)).toEqual(encodeAccountStateValueOracle(0));
    expect(encodeAccountStateValueOracle(-0)).toEqual(encodeAccountStateValueOracle(0));
  });

  test('rejects non-integer floats, NaN, Infinity, and unsafe integers in both encoders', () => {
    const invalidNumbers = [0.5, -1.25, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, -(2 ** 53)];
    for (const value of invalidNumbers) {
      expect(() => encodeAccountStateValue(value)).toThrow('ACCOUNT_STATE_RLP_NON_SAFE_INTEGER');
      expect(() => encodeAccountStateValueOracle(value)).toThrow('ACCOUNT_STATE_RLP_NON_SAFE_INTEGER');
    }
  });

  test('rejects duplicate serialized Map sortKeys and Set entries in both encoders', () => {
    const dupMap = new Map<unknown, unknown>([
      [{ a: 1 }, 'first'],
      [{ a: 1, b: undefined }, 'second'],
    ]);
    expect(() => encodeAccountStateValue(dupMap)).toThrow('ACCOUNT_STATE_RLP_DUPLICATE_MAP_KEY');
    expect(() => encodeAccountStateValueOracle(dupMap)).toThrow('ACCOUNT_STATE_RLP_DUPLICATE_MAP_KEY');

    const dupSet = new Set<unknown>([
      { a: 1 },
      { a: 1, b: undefined },
    ]);
    expect(() => encodeAccountStateValue(dupSet)).toThrow('ACCOUNT_STATE_RLP_DUPLICATE_SET_ENTRY');
    expect(() => encodeAccountStateValueOracle(dupSet)).toThrow('ACCOUNT_STATE_RLP_DUPLICATE_SET_ENTRY');
  });
});
