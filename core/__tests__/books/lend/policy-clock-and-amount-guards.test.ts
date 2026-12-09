import { describe, expect, test } from 'bun:test';
import {
  approvedLendingDraw,
  bankSavingsAdmissionError,
  lendingFacilityKey,
  lendingTermsKey,
} from '../../../books/lend/policy';

const HUB = `0x${'11'.repeat(32)}`;
const BORROWER = `0x${'22'.repeat(32)}`;
const DEPOSITORY = `0x${'aa'.repeat(20)}`;

const makeFixtures = (expiresAt: number) => {
  const domain = { chainId: 1, depositoryAddress: DEPOSITORY };
  const terms = {
    ...domain,
    tokenId: 1,
    termId: '1d' as const,
    savingsInterestBps: 10,
    loanInterestBps: 50,
    loanLateMs: 3_600_000,
    expiresAt,
  };
  const facility = {
    borrowerEntityId: BORROWER,
    ...domain,
    jNonce: 0,
    tokenId: 1,
    termId: '1d' as const,
    maxPrincipal: 1000n,
    expiresAt,
  };
  const state = {
    entityId: HUB,
    lending: {
      savings: new Map(),
      loans: new Map(),
      terms: new Map([[lendingTermsKey(terms), terms]]),
      facilities: new Map([[lendingFacilityKey(BORROWER, 1, '1d'), facility]]),
    },
  };
  const account = { state: { domain, jNonce: 0 } };
  return { state, account };
};

describe('lending policy clock, cap, and amount guards', () => {
  test('bankSavingsAdmissionError rejects non-finite or negative clock values', () => {
    const { state, account } = makeFixtures(1000);
    const tx = {
      type: 'lending_fund',
      data: { hubEntityId: HUB, positionId: 'pos-1', tokenId: 1, termId: '1d', interestBps: 10 },
    };
    expect(bankSavingsAdmissionError(state as never, account as never, tx as never, Number.NaN)).toBe(
      'LENDING_BANK_TERMS_UNAVAILABLE',
    );
    expect(bankSavingsAdmissionError(state as never, account as never, tx as never, -1)).toBe(
      'LENDING_BANK_TERMS_UNAVAILABLE',
    );
    expect(bankSavingsAdmissionError(state as never, account as never, tx as never, 500)).toBeUndefined();
  });

  test('approvedLendingDraw rejects NaN/negative clock, non-positive amounts, and NaN borrower caps', () => {
    const { state, account } = makeFixtures(1000);
    const baseReq = { tokenId: 1, termId: '1d' as const, amount: 500n, maxInterestBps: 100, maxLateMs: 7_200_000 };

    expect(approvedLendingDraw(state as never, account as never, BORROWER, baseReq, Number.NaN).ok).toBe(false);
    expect(approvedLendingDraw(state as never, account as never, BORROWER, baseReq, -1).ok).toBe(false);
    expect(approvedLendingDraw(state as never, account as never, BORROWER, { ...baseReq, amount: 0n }, 500).ok).toBe(false);
    expect(approvedLendingDraw(state as never, account as never, BORROWER, { ...baseReq, amount: -50n }, 500).ok).toBe(false);
    expect(
      approvedLendingDraw(state as never, account as never, BORROWER, { ...baseReq, maxInterestBps: Number.NaN }, 500).ok,
    ).toBe(false);
    expect(
      approvedLendingDraw(state as never, account as never, BORROWER, { ...baseReq, maxLateMs: Number.NaN }, 500).ok,
    ).toBe(false);

    const valid = approvedLendingDraw(state as never, account as never, BORROWER, baseReq, 500);
    expect(valid.ok).toBe(true);
  });
});
