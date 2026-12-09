import { describe, expect, test } from 'bun:test';

import { formatTokenAmount, parseTokenAmount } from '../../account/financial-utils';

describe('account/financial-utils runtime guards', () => {
  test('formats and parses valid token amounts accurately', () => {
    expect(formatTokenAmount(1, 1_500_000n)).toContain('1.5');
    expect(parseTokenAmount(1, '1.5')).toBe(1_500_000n);
    expect(parseTokenAmount(1, ' 2.25 ')).toBe(2_250_000n);
  });

  test('formatTokenAmount fails closed on null, undefined, and non-bigint runtime values', () => {
    expect(() => formatTokenAmount(1, null)).toThrow('TOKEN_AMOUNT_MISSING:1');
    expect(() => formatTokenAmount(1, undefined)).toThrow('TOKEN_AMOUNT_MISSING:1');
    for (const bad of [123, Number.NaN, '100', {}, []]) {
      expect(() => formatTokenAmount(1, bad as unknown as bigint)).toThrow('TOKEN_AMOUNT_INVALID:1');
    }
  });

  test('parseTokenAmount fails closed on non-string and empty/whitespace amounts', () => {
    for (const bad of ['', '   ', null, undefined, 10, {}]) {
      expect(() => parseTokenAmount(1, bad as unknown as string)).toThrow('TOKEN_AMOUNT_INVALID:1');
    }
  });
});
