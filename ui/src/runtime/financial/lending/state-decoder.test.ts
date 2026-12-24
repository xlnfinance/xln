import { expect, test } from 'bun:test';
import type { LendingRequest } from '@xln/core/types/finance/lending';
import { decodeLendingState } from '../lending';

const hubEntityId = `0x${'11'.repeat(32)}`;
const response = () => ({
  hubEntityId,
  requestId: null,
  requestStatus: null,
  now: 1,
  savings: [],
  loans: [],
  terms: [],
  facilities: [],
  totals: { savingsPrincipalAmount: '900719925474099312345', loanPrincipalAmount: '0', activePrincipalAmount: '0' },
});

test('current lending response preserves exact monetary units beyond Number precision', () => {
  const state = decodeLendingState(response(), { hubEntityId });
  expect(state.bankAheadMs).toBeLessThan(0);
  expect(() => decodeLendingState({ ...response(), now: undefined }, { hubEntityId })).toThrow('Invalid loan clock');
  expect(state.totals).toEqual({ savingsPrincipal: 900719925474099312345n, loanPrincipal: 0n, activePrincipal: 0n });
});

test.each([undefined, null, '', 'garbage', '-1', '1.5', '1e3', '+1', '01', 1, {}, []].map(value => ({ value })))(
  'required lending totals reject malformed or noncanonical money %j',
  ({ value }) => {
    const result = response();
    expect(() =>
      decodeLendingState({ ...result, totals: { ...result.totals, savingsPrincipalAmount: value } }, { hubEntityId }),
    ).toThrow('LENDING_MONEY_INVALID:totals.savingsPrincipalAmount');
  },
);

const pool = {
  positionId: 'lend-1111111111111111',
  hubEntityId,
  lenderEntityId: hubEntityId,
  tokenId: 1,
  principalAmount: '100',
  closeAmount: '101',
  matured: true,
  createdAt: 1,
  termMs: 3600000,
  interestBps: 100,
  termId: '1h',
  status: 'closed',
  updatedAt: 1,
};
const loan = {
  loanId: 'loan-1111111111111111',
  hubEntityId,
  borrowerEntityId: hubEntityId,
  tokenId: 1,
  principalAmount: '100',
  accruedAt: 1,
  accruedInterest: '1',
  interestRemainder: '0',
  repaymentAmount: '101',
  repaidAmount: '1',
  interestBps: 100,
  termId: '1h',
  dueAt: 3600001,
  openedAt: 1,
  termMs: 3600000,
  lateMs: 0,
  status: 'active',
};

test('all current position money remains exact; missing or negative fields cannot become zero', () => {
  const result = { ...response(), savings: [pool], loans: [loan] };
  const decoded = decodeLendingState(result, { hubEntityId });
  expect(decoded.savings[0]?.closeAmount).toBe(101n);
  expect(decoded.savings[0]?.maturesAt).toBe(3600001);
  expect(() => decodeLendingState({ ...result, savings: [{ ...pool, termMs: undefined }] }, { hubEntityId })).toThrow();
  expect(decoded.loans[0]?.repaidAmount).toBe(1n);
  for (const field of ['principalAmount', 'closeAmount']) {
    for (const value of [undefined, '-1', 'bad']) {
      expect(() => decodeLendingState({ ...result, savings: [{ ...pool, [field]: value }] }, { hubEntityId })).toThrow(
        `LENDING_MONEY_INVALID:pool.${field}`,
      );
    }
  }
  for (const field of ['principalAmount', 'accruedInterest', 'interestRemainder', 'repaymentAmount', 'repaidAmount']) {
    for (const value of [undefined, '-1', 'bad']) {
      expect(() => decodeLendingState({ ...result, loans: [{ ...loan, [field]: value }] }, { hubEntityId })).toThrow(
        `LENDING_MONEY_INVALID:loan.${field}`,
      );
    }
  }
  expect(() => decodeLendingState({ ...result, totals: undefined }, { hubEntityId })).toThrow(
    'LENDING_RECORD_INVALID:totals',
  );
});


test('committed savings and loan rates require explicit integral basis points, including explicit zero', () => {
  for (const interestBps of [undefined, null, '', '100', -1, 0.5, 10001, NaN]) {
    expect(() => decodeLendingState({ ...response(), savings: [{ ...pool, interestBps }] }, { hubEntityId })).toThrow();
    expect(() => decodeLendingState({ ...response(), loans: [{ ...loan, interestBps }] }, { hubEntityId })).toThrow();
  }
  const decoded = decodeLendingState({ ...response(), savings: [{ ...pool, interestBps: 0 }], loans: [{ ...loan, interestBps: 0 }] }, { hubEntityId });
  expect(decoded.savings[0]?.interestBps).toBe(0);
  expect(decoded.loans[0]?.interestBps).toBe(0);
});

test('a request keeps its exact amount and the answer of the bank; a malformed one is refused', () => {
  const request = {
    requestId: 'credit-1111111111111111', borrowerEntityId: `0x${'22'.repeat(32)}`, tokenId: 1, termId: 'credit',
    amount: '900719925474099312345', createdAt: 5, status: 'refused', reason: 'Too much for now',
  };
  const decode = (requests: unknown) => decodeLendingState({ ...response(), requests }, { hubEntityId }).requests;
  expect(decode([request])).toEqual([{ ...request, amount: 900719925474099312345n } as LendingRequest]);
  expect(decode(undefined)).toBeUndefined();
  expect(() => decode([{ ...request, amount: 1 }])).toThrow('LENDING_MONEY_INVALID:request.amount');
  expect(() => decode([{ ...request, reason: '' }])).toThrow('LENDING_REQUEST_REASON_INVALID');
  expect(() => decode({})).toThrow('Bank lending requests unavailable');
});
