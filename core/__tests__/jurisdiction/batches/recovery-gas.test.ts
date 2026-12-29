import { expect, test } from 'bun:test';
import { createJAdapter } from '../../../jurisdiction/adapter';
import { projectFoundationPrice } from '../../../runtime/j-submit/gas/foundation-fee';
import {
  createEmptyBatch, initJBatch, J_BATCH_CONTRACT_LIMITS, simulateReserveSequence, type JBatch,
} from '../../../jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../runtime';
import { collectGasFacts, readGasCheck } from '../../../runtime/j-submit/gas/gas-check';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

const entityId = entity('11');
const signerId = addr('22');
const transfer = (count: number): JBatch => ({
  ...createEmptyBatch(),
  reserveToReserve: Array.from({ length: count }, () => ({ receivingEntity: entity('33'), tokenId: 1, amount: 1n })),
});
const deposit: JBatch = {
  ...createEmptyBatch(),
  externalTokenToReserve: [{
    entity: entityId, internalTokenId: 1, amount: 1n, contractAddress: addr('55'), tokenType: 0, externalTokenId: 0n,
  }],
};

const collectWithReserve = (amount: bigint, batch: JBatch, ...recoveryBatches: JBatch[]) => {
  const state = makeState(entityId, signerId, makeJurisdiction('gas', 31337, 'aa', 'bb'));
  state.reserves.set(1, amount);
  state.jBatchState = { ...initJBatch(), batch, recoveryBatches };
  const replica = { entityId, signerId, state, mempool: [], isProposer: true };
  return collectGasFacts(createEmptyEnv('recovery-gas'), replica);
};

const collect = (batch: JBatch, ...recoveryBatches: JBatch[]) => collectWithReserve(8n, batch, ...recoveryBatches);

test('only the first recovered call is quoted when there is no sent batch or unsigned draft', async () => {
  const facts = collect(createEmptyBatch(), transfer(6), transfer(6));
  expect(facts.gasUnits).toEqual([1_000_000n, 1_000_000n]);
  expect(facts.draft?.charges).toBe(1);
  expect(facts.draft?.maxFeeByToken.get(1)).toBe(2n);
  expect(facts.draft?.reserveChanges.get(1)).toBe(-6n);
  const check = await readGasCheck(facts);
  expect(check.sentFoundationFee).toBeUndefined();
  expect(check.foundationFee).toEqual({ entityId, height: 0, estimate: 'unavailable' });
  expect(collect(createEmptyBatch(), transfer(5), transfer(1)).draft?.charges).toBe(0);
  expect((await readGasCheck(collect(createEmptyBatch()))).foundationFee).toBeUndefined();
});

test('a recovered external deposit uses the signer even when the draft is empty', async () => {
  const facts = collect(createEmptyBatch(), deposit);
  expect(facts.signerPays).toBe(true);
  expect((await readGasCheck(facts)).foundationFee).toEqual({ entityId, height: 0, estimate: null });
});

test('a later draft cannot change the next payer or inherit the recovered fee', () => {
  const depositLast = collect(deposit, transfer(6));
  expect(depositLast.signerPays).toBe(false);
  expect(depositLast.draft).toBeNull();
  const depositFirst = collect(transfer(6), deposit);
  expect(depositFirst.signerPays).toBe(true);
  expect(depositFirst.draft?.charges).toBe(1);
});

test('a deadline call precedes the deposit in a mixed draft and has its own payer', () => {
  const batch = { ...deposit, revealSecrets: [{ transformer: addr('77'), secret: entity('88') }] };
  const facts = collect(batch);
  expect(facts.gasUnits).toEqual([1_000_000n, 1_000_000n]);
  expect(facts.signerPays).toBe(false);
});

const quoted = (facts: ReturnType<typeof collect>, feeAmount: bigint) => projectFoundationPrice(
  facts.draft, { feeTokenId: 1n, feeAmount, pendingTokenId: 0n, pendingAmount: 0n, effectiveAt: 0n }, 1n, facts.feeQueue,
);

test('six signed transfers and one free draft share the reserve, never the fee threshold', () => {
  const facts = collect(transfer(1), transfer(6));
  expect(quoted(facts, 2n)).toMatchObject({
    estimate: null, unit: { tokenId: 1, amount: 2n },
    queue: { tokenId: 1, signedAmount: 2n, draftAmount: 0n, covered: false },
  });
  expect(quoted(facts, 1n).queue).toEqual({ tokenId: 1, signedAmount: 1n, draftAmount: 0n, covered: true });
  expect(facts.draft?.blocked).toBeUndefined();
  expect(collect(transfer(1), transfer(5)).feeQueue).toBeUndefined();
});

test('a free later deposit cannot fund a signed fee, and an earlier one can cover the draft', () => {
  const later = quoted(collect(deposit, transfer(6)), 3n);
  expect(later).toMatchObject({ estimate: null, queue: { signedAmount: 3n, draftAmount: 0n, covered: false } });
  const earlier = quoted(collect(transfer(6), deposit), 3n);
  expect(earlier).toMatchObject({ queue: { signedAmount: 0n, draftAmount: 3n, covered: true } });
});

test('each recovered contract call counts once and its fees stay out of the draft quote', () => {
  const funds = { ...deposit, externalTokenToReserve: deposit.externalTokenToReserve.map(row => ({ ...row, amount: 60n })) };
  const facts = collect(transfer(6), funds, transfer(J_BATCH_CONTRACT_LIMITS.maxTotalOps + 6));
  expect(quoted(facts, 2n)).toMatchObject({
    estimate: { amount: 2n, insufficient: false },
    queue: { signedAmount: 4n, draftAmount: 2n, covered: true },
  });
  expect(quoted(facts, 3n).queue?.covered).toBe(false);
  expect(quoted(collect(transfer(3), transfer(6)), 1n).queue?.covered).toBeNull();
});

test('a debt-free payer can repay a settlement shortfall inside one call but not in the next', () => {
  const settlement = (leftEntity: string, rightEntity: string, leftDiff: bigint): JBatch['settlements'][number] => ({
    leftEntity, rightEntity, nonce: 1, sig: '[redacted]', forgiveDebts: [],
    diffs: [{ tokenId: 1, leftDiff, rightDiff: -leftDiff, collateralDiff: 0n, ondeltaDiff: 0n }],
  });
  const debit = settlement(entityId, entity('22'), -90n);
  const credit = settlement(entity('01'), entityId, -50n);
  const others = ['44', '55', '66', '77'].map(peer => settlement(entityId, entity(peer), 0n));
  const together = { ...createEmptyBatch(), settlements: [debit, credit, ...others] };
  const facts = collectWithReserve(100n, together, transfer(6));
  expect(quoted(facts, 10n)).toMatchObject({
    estimate: { amount: 10n, insufficient: false },
    queue: { tokenId: 1, signedAmount: 10n, draftAmount: 10n, covered: true },
  });
  expect(quoted(facts, 27n).queue?.covered).toBe(true);
  expect(quoted(facts, 28n).queue?.covered).toBe(false);

  // The first call leaves 100 - 6 - 10. A debit of 90 opens a deficit of 6 until the credit of 50.
  const afterFirst = new Map([[1, 84n]]);
  const repaid = simulateReserveSequence(entityId, afterFirst, [together], undefined);
  expect(repaid.issues).toEqual([]);
  expect(repaid.reservesByToken.get(1)).toBe(44n);

  const early = { ...createEmptyBatch(), settlements: [debit] };
  const later = { ...createEmptyBatch(), settlements: [credit, ...others] };
  const split = collectWithReserve(100n, later, transfer(6), early);
  expect(quoted(split, 10n).queue).toMatchObject({ signedAmount: 10n, draftAmount: 0n, covered: false });
  expect(quoted(split, 4n).queue?.covered).toBe(true);
  expect(simulateReserveSequence(entityId, afterFirst, [early, later], undefined).issues)
    .toMatchObject([{ opType: 'settlement', unrepaidDeficit: 6n }]);
});

test('the live zero-rate schedule is read for a signed fee even with one draft row', async () => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
  try {
    const result = await readGasCheck({ ...collect(transfer(1), transfer(6)), adapter });
    expect(result.foundationFee).toMatchObject({
      estimate: null, queue: { signedAmount: 0n, draftAmount: 0n, covered: true },
    });
  } finally {
    await adapter.close();
  }
});
