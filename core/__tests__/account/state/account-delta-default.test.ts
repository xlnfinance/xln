import { describe, expect, test } from 'bun:test';
import {
  ACCOUNT_DELTA_ERROR_CODES,
  AccountDeltaError,
  assertAccountDeltaCapacity,
  createDefaultDelta,
} from '../../../account/state/delta';
import { TOKENS } from '../../../config/constants';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';

describe('account delta state guards', () => {
  test('createDefaultDelta accepts valid uint16 tokenIds (including 0 and MAX_TOKEN_ID) and valid uint256 credit limits', () => {
    const zero = createDefaultDelta(0);
    expect(zero.tokenId).toBe(0);
    expect(zero.leftCreditLimit).toBe(0n);
    expect(zero.rightCreditLimit).toBe(0n);

    const max = createDefaultDelta(TOKENS.MAX_TOKEN_ID, {
      left: UINT256_MAX,
      right: 42n,
    });
    expect(max.tokenId).toBe(TOKENS.MAX_TOKEN_ID);
    expect(max.leftCreditLimit).toBe(UINT256_MAX);
    expect(max.rightCreditLimit).toBe(42n);
  });

  test('createDefaultDelta rejects invalid tokenIds including negative, NaN, float, out-of-range, Symbol, and null-proto objects', () => {
    const invalidTokenIds: unknown[] = [
      -1,
      NaN,
      Infinity,
      1.5,
      TOKENS.MAX_TOKEN_ID + 1,
      '1',
      null,
      undefined,
      Symbol('tok'),
      Object.create(null),
    ];
    for (const bad of invalidTokenIds) {
      let caught: unknown;
      try {
        createDefaultDelta(bad as number);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AccountDeltaError);
      expect((caught as AccountDeltaError).code).toBe(ACCOUNT_DELTA_ERROR_CODES.tokenInvalid);
    }
  });

  test('createDefaultDelta rejects non-object credit, null, negative, non-bigint, and > UINT256_MAX credit limits', () => {
    const invalidCredits: unknown[] = [
      null,
      [],
      '100',
      123,
      { left: -1n },
      { right: -1n },
      { left: UINT256_MAX + 1n },
      { right: UINT256_MAX + 1n },
      { left: 100 },
      { right: '100' },
      { left: null },
      { right: Symbol('c') },
      { left: Object.create(null) },
    ];
    for (const badCredit of invalidCredits) {
      let caught: unknown;
      try {
        createDefaultDelta(1, badCredit as never);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AccountDeltaError);
      expect((caught as AccountDeltaError).code).toBe(ACCOUNT_DELTA_ERROR_CODES.creditLimitInvalid);
    }
  });

  test('assertAccountDeltaCapacity throws AccountDeltaError cleanly on Symbol and null-proto rowCount/context instead of raw TypeError', () => {
    for (const badRowCount of [Symbol('rows'), Object.create(null), -1, NaN, 1.2]) {
      let caught: unknown;
      try {
        assertAccountDeltaCapacity(badRowCount as number, Object.create(null) as string);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AccountDeltaError);
      expect((caught as AccountDeltaError).code).toBe(ACCOUNT_DELTA_ERROR_CODES.rowCountInvalid);
    }
  });
});
