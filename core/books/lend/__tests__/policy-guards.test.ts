import { describe, expect, test } from 'bun:test';
import { approvedLendingDraw, bankSavingsAdmissionError, lendingFacilityKey, lendingTermsKey } from '../policy';

const domain = { chainId: 1, depositoryAddress: '0x0000000000000000000000000000000000000001' };
const borrower = '0x' + '11'.repeat(32);
const hubEntityId = '0x' + '22'.repeat(32);

const makeFixture = () => {
  const terms = {
    ...domain,
    tokenId: 1,
    termId: '1d' as const,
    savingsInterestBps: 500,
    loanInterestBps: 800,
    loanLateMs: 60_000,
    expiresAt: 1000,
  };
  const facility = {
    borrowerEntityId: borrower,
    ...domain,
    jNonce: 0,
    tokenId: 1,
    termId: '1d' as const,
    maxPrincipal: 1000n,
    expiresAt: 1000,
  };
  const state: any = {
    entityId: hubEntityId,
    lending: {
      savings: new Map(),
      loans: new Map(),
      terms: new Map([[lendingTermsKey(terms), terms]]),
      facilities: new Map([[lendingFacilityKey(borrower, 1, '1d'), facility]]),
    },
  };
  const account: any = { state: { domain, jNonce: 0 } };
  return { state, account };
};

describe('lending policy fail-closed guards (#171)', () => {
  test('bankSavingsAdmissionError rejects NaN, Infinity, and negative clocks', () => {
    const { state, account } = makeFixture();
    const tx: any = {
      type: 'lending_fund',
      data: { hubEntityId, positionId: 'p1', tokenId: 1, termId: '1d', interestBps: 500 },
    };
    expect(bankSavingsAdmissionError(state, account, tx, 500)).toBeUndefined();
    expect(bankSavingsAdmissionError(state, account, tx, Number.NaN)).toBe('LENDING_BANK_TERMS_UNAVAILABLE');
    expect(bankSavingsAdmissionError(state, account, tx, Number.POSITIVE_INFINITY)).toBe('LENDING_BANK_TERMS_UNAVAILABLE');
    expect(bankSavingsAdmissionError(state, account, tx, -1)).toBe('LENDING_BANK_TERMS_UNAVAILABLE');
  });

  test('approvedLendingDraw rejects invalid clock, non-positive/non-bigint amount, and non-finite caps', () => {
    const { state, account } = makeFixture();
    const baseReq: any = { tokenId: 1, termId: '1d', amount: 100n, maxInterestBps: 1000, maxLateMs: 120_000 };
    expect(approvedLendingDraw(state, account, borrower, baseReq, 500).ok).toBe(true);
    expect(approvedLendingDraw(state, account, borrower, baseReq, Number.NaN).ok).toBe(false);
    expect(approvedLendingDraw(state, account, borrower, baseReq, -5).ok).toBe(false);
    expect(approvedLendingDraw(state, account, borrower, { ...baseReq, amount: 0n }, 500).ok).toBe(false);
    expect(approvedLendingDraw(state, account, borrower, { ...baseReq, amount: -10n }, 500).ok).toBe(false);
    expect(approvedLendingDraw(state, account, borrower, { ...baseReq, amount: 100 }, 500).ok).toBe(false);
    expect(approvedLendingDraw(state, account, borrower, { ...baseReq, maxInterestBps: Number.NaN }, 500).ok).toBe(false);
    expect(approvedLendingDraw(state, account, borrower, { ...baseReq, maxLateMs: Number.NaN }, 500).ok).toBe(false);
  });
});
