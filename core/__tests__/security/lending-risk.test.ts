import { describe, expect, test } from 'bun:test';
import {
  lendingRiskAdmissionError,
  type LendingRisk,
} from '../../account/validation/lending-risk';

const makeRisk = (overrides: Record<string, unknown> = {}) => ({
  left: 50n,
  right: 0n,
  leftLimit: 100n,
  rightLimit: 100n,
  leftCouponCapacity: 50n,
  rightCouponCapacity: 100n,
  ...overrides,
});

describe('lending risk admission validation hardening', () => {
  test('accepts exposure within limit and rejects exposure above limit', () => {
    const before = new Map([[1, makeRisk({ left: 50n })]]) as unknown as LendingRisk;
    const okAfter = new Map([[1, makeRisk({ left: 100n })]]) as unknown as LendingRisk;
    const overAfter = new Map([[1, makeRisk({ left: 150n })]]) as unknown as LendingRisk;
    expect(lendingRiskAdmissionError(before, okAfter)).toBeUndefined();
    expect(lendingRiskAdmissionError(before, overAfter)).toContain('LENDING_CREDIT_EXPOSURE_EXCEEDED');
  });

  test('fails closed instead of bypassing exposure check on non-bigint risk or limit', () => {
    const before = new Map([[1, makeRisk()]]) as unknown as LendingRisk;
    const undefinedRisk = new Map([[1, makeRisk({ left: undefined })]]) as unknown as LendingRisk;
    const negativeLimit = new Map([[1, makeRisk({ leftLimit: -1n })]]) as unknown as LendingRisk;
    expect(lendingRiskAdmissionError(before, undefinedRisk)).toContain('LENDING_RISK_INVALID');
    expect(lendingRiskAdmissionError(before, negativeLimit)).toContain('LENDING_RISK_INVALID');
  });

  test('fails closed on non-Map before/after arguments', () => {
    const valid = new Map() as unknown as LendingRisk;
    expect(lendingRiskAdmissionError(null as unknown as LendingRisk, valid)).toContain('LENDING_RISK_MAP_INVALID');
    expect(lendingRiskAdmissionError(valid, {} as unknown as LendingRisk)).toContain('LENDING_RISK_MAP_INVALID');
  });

  test('fails closed on invalid uint16 tokenId or null risk entry', () => {
    const before = new Map() as unknown as LendingRisk;
    const badToken = new Map([[-1, makeRisk()]]) as unknown as LendingRisk;
    const nullEntry = new Map([[1, null]]) as unknown as LendingRisk;
    expect(lendingRiskAdmissionError(before, badToken)).toContain('LENDING_RISK_TOKEN_INVALID');
    expect(lendingRiskAdmissionError(before, nullEntry)).toContain('LENDING_RISK_INVALID');
  });
});
