import { describe, expect, test } from 'bun:test';
import {
  requireCrossJurisdictionBookStatus,
  requireCrossJurisdictionSwapStatus,
} from '../../../extensions/cross-j/status';
import {
  CROSS_JURISDICTION_BOOK_STATUSES,
  CROSS_JURISDICTION_SWAP_STATUSES,
} from '../../../types/hash-coverage/cross-j-nested';

describe('cross-j status validators', () => {
  test('accepts valid catalog statuses', () => {
    expect(requireCrossJurisdictionSwapStatus(CROSS_JURISDICTION_SWAP_STATUSES[0])).toBe(
      CROSS_JURISDICTION_SWAP_STATUSES[0],
    );
    expect(requireCrossJurisdictionBookStatus(CROSS_JURISDICTION_BOOK_STATUSES[0])).toBe(
      CROSS_JURISDICTION_BOOK_STATUSES[0],
    );
  });

  test('throws domain error instead of TypeError on Symbol and null-prototype inputs', () => {
    expect(() => requireCrossJurisdictionSwapStatus(Symbol('s'))).toThrow(/CROSS_J_ROUTE_STATUS_INVALID/);
    expect(() => requireCrossJurisdictionSwapStatus(Object.create(null))).toThrow(/CROSS_J_ROUTE_STATUS_INVALID/);
    expect(() => requireCrossJurisdictionBookStatus(Symbol('b'))).toThrow(/CROSS_J_BOOK_STATUS_INVALID/);
    expect(() => requireCrossJurisdictionBookStatus(Object.create(null))).toThrow(/CROSS_J_BOOK_STATUS_INVALID/);
  });
});
