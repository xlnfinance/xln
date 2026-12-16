import { expect, test } from 'bun:test';
import { assertSameSwapOperationLedger } from '../../../../scripts/operations/hlt/lanes/worker-same-ledger';
import type { HltPaymentOperationLedgerSnapshot } from '../../../../support/performance/account-delivery-trace';

const lane = (entityId: string, id: string) => ({ identity: { entityId }, hostIngress: { id } });
const pair = (loadEntityId: string, ...offerIds: string[]) => ({ hubEntityId: 'H1', loadEntityId, offerIds });
const plan = {
  hubEntityId: 'H1', rounds: 2, expectedSubmittedOffers: 6,
  lanes: [lane('A', 'left'), lane('B', 'left'), lane('C', 'right')],
  pairs: [pair('A', 'a1', 'a2'), pair('B', 'b1', 'b2'), pair('C', 'c1', 'c2')],
};

const snapshot = (
  acceptedOfferIds: string[],
  overrides: Partial<HltPaymentOperationLedgerSnapshot['swapProposals']> = {},
): HltPaymentOperationLedgerSnapshot => ({
  stages: {},
  swapProposals: {
    acceptedOfferIds, rejectedOfferIds: [], deferredOfferIds: [], rejectionCodes: {},
    repeatedObservations: 0, ...overrides,
  },
});

const left = snapshot(['a1', 'a2', 'b1', 'b2']);
const right = snapshot(['c1', 'c2']);

test('counts unique observed offers per worker across accounts and keeps retries diagnostic', () => {
  const baseline = assertSameSwapOperationLedger(plan, { left, right });
  expect(baseline).toMatchObject({ accounts: 3, hosts: 2, accepted: 6, repeatedObservations: 0 });
  expect(baseline.offersHash).toMatch(/^0x[0-9a-f]{64}$/);
  const replayed = snapshot(['c1', 'c2'], { repeatedObservations: 3 });
  expect(assertSameSwapOperationLedger(plan, { right: replayed, left }))
    .toEqual({ ...baseline, repeatedObservations: 3 });
});

test('rejects missing, unexpected or duplicate observations even at the expected cardinality', () => {
  const check = (...ids: string[]) => assertSameSwapOperationLedger(plan, { left, right: snapshot(ids) });
  expect(() => check('c1')).toThrow('HLT_SAME_LEDGER_MISSING_IDS');
  expect(() => check('c1', 'c1')).toThrow('HLT_SAME_LEDGER_UNEXPECTED_ID');
  expect(() => check('c1', 'other')).toThrow('HLT_SAME_LEDGER_UNEXPECTED_ID');
  expect(() => check('c1', 'a1')).toThrow('HLT_SAME_LEDGER_UNEXPECTED_ID');
});

test('rejects IDs moved between workers even when the global set and per-worker counts match', () => {
  expect(() => assertSameSwapOperationLedger(plan, {
    left: snapshot(['a1', 'a2', 'b1', 'c1']), right: snapshot(['b2', 'c2']),
  })).toThrow('HLT_SAME_LEDGER_UNEXPECTED_ID');
  expect(() => assertSameSwapOperationLedger(plan, { left, other: right })).toThrow('HLT_SAME_LEDGER_HOST_MISSING');
  expect(() => assertSameSwapOperationLedger(plan, { left, right, extra: snapshot([]) }))
    .toThrow('HLT_SAME_LEDGER_HOST_COUNT');
});

test('requires every offer accepted with no rejection or deferral evidence', () => {
  for (const status of [{ rejectedOfferIds: ['c2'] }, { deferredOfferIds: ['c2'] }]) {
    expect(() => assertSameSwapOperationLedger(plan, { left, right: snapshot(['c1'], status) }))
      .toThrow('PRODUCTION_SWAP_SETTLEMENT_PROPOSALS_UNACCEPTED');
  }
  expect(() => assertSameSwapOperationLedger(plan, {
    left, right: snapshot(['c1', 'c2'], { rejectionCodes: { CAPACITY: 1 } }),
  })).toThrow('HLT_SAME_LEDGER_REJECTION_CODES');
});

test('rejects plan duplicates, wrong accounts, wrong hub, and inconsistent round totals', () => {
  const check = (changes: Partial<typeof plan>) => assertSameSwapOperationLedger({ ...plan, ...changes }, { left, right });
  expect(() => check({ expectedSubmittedOffers: 5 })).toThrow('HLT_SAME_LEDGER_PLAN_SIZE');
  expect(() => check({ hubEntityId: 'H2' })).toThrow('HLT_SAME_LEDGER_ACCOUNT');
  expect(() => check({ pairs: [pair('C', 'a1', 'a2'), ...plan.pairs.slice(1)] })).toThrow('HLT_SAME_LEDGER_ACCOUNT');
  expect(() => check({ pairs: [pair('A', 'a1'), ...plan.pairs.slice(1)] })).toThrow('HLT_SAME_LEDGER_ACCOUNT');
  expect(() => check({ pairs: [pair('A', 'a1', 'c2'), ...plan.pairs.slice(1)] })).toThrow('HLT_SAME_LEDGER_PLAN_ID');
});

test('commits the owner of each accepted offer even inside a single worker', () => {
  const expected = assertSameSwapOperationLedger(plan, { left, right }).offersHash;
  const hash = (...pairs: typeof plan.pairs) => assertSameSwapOperationLedger({ ...plan, pairs }, { left, right }).offersHash;
  expect(hash(pair('A', 'a2', 'a1'), pair('B', 'b1', 'b2'), pair('C', 'c1', 'c2'))).toBe(expected);
  expect(hash(pair('A', 'a1', 'b2'), pair('B', 'b1', 'a2'), pair('C', 'c1', 'c2'))).not.toBe(expected);
});
