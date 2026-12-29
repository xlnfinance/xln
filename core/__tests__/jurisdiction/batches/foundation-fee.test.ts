import { expect, test } from 'bun:test';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { createEmptyBatch, initJBatch, J_BATCH_CONTRACT_LIMITS, type JBatch } from '../../../jurisdiction/machine/batch';
import { createJAdapter } from '../../../jurisdiction/adapter';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { readGasCheck } from '../../../runtime/j-submit/gas/gas-check';
import {
  estimateFoundationFee, foundationDraft, foundationQueue, projectFoundationPrice, readFoundationFee,
} from '../../../runtime/j-submit/gas/foundation-fee';

type Projection = ReturnType<typeof foundationDraft>;
const gasFor = (draft: Projection, adapter?: JAdapter, sentDraft: Projection = null) =>
  readGasCheck({
    adapter, signerId: '0x' + '11'.repeat(20), leads: true, signerPays: true, gasUnits: [], wires: null,
    draft, sentDraft, draftIdentity: null, sentIdentity: null,
    failure: null, deadline: null, failedReveals: [], awaitedEnds: [],
  });

const entity = (id: number) => '0x' + id.toString(16).padStart(64, '0');
const first = entity(1);
const payer = entity(2);
const transfer = () => ({ receivingEntity: first, tokenId: 1, amount: 50_000n });
const deposit = () => ({
  entity: payer, contractAddress: '0x' + '33'.repeat(20), tokenType: 0,
  externalTokenId: 0n, internalTokenId: 1, amount: 10_000n,
});
const foundationChargeCount = (entityId: string, batch: JBatch) => foundationDraft({
  entityId, height: 3, reserves: new Map([[1, 1_000_000n]]), jBatchState: { ...initJBatch(), batch },
})?.charges ?? 0;
const draftWithTransfers = (count: number) => ({
  ...createEmptyBatch(), reserveToReserve: Array.from({ length: count }, transfer),
});

for (const [rows, fees] of [[0, 0], [1, 0], [5, 0], [6, 1], [7, 1], [12, 1]] as const) {
  test(`one broadcast with ${rows} paid rows incurs ${fees} Foundation fees`, () => {
    const batch = draftWithTransfers(rows);
    expect(foundationChargeCount(payer, batch)).toBe(fees);
    expect(foundationChargeCount(first, batch)).toBe(0);
  });
}

test('deposits, withdrawals and a separate deadline broadcast leave five paid rows free', () => {
  const batch = createEmptyBatch();
  batch.reserveToExternalToken.push({ receivingEntity: first, tokenId: 1, amount: 10n });
  expect(foundationChargeCount(payer, batch)).toBe(0);
  batch.externalTokenToReserve.push(deposit());
  batch.revealSecrets = Array.from({ length: 6 }, (_, index) => ({
    transformer: '0x' + '44'.repeat(20), secret: entity(100 + index),
  }));
  expect(foundationChargeCount(payer, batch)).toBe(0);
  batch.reserveToReserve = Array.from({ length: 5 }, transfer);
  expect(foundationChargeCount(payer, batch)).toBe(0);
  batch.reserveToReserve.push(transfer());
  expect(foundationChargeCount(payer, batch)).toBe(1);
});

test('four paid families share the threshold and each collateral or settlement row counts once', () => {
  const batch = draftWithTransfers(2);
  batch.reserveToCollateral.push({
    receivingEntity: payer, tokenId: 1,
    pairs: Array.from({ length: 6 }, (_, index) => ({ entity: entity(10 + index), amount: 1n })),
  });
  batch.collateralToReserve.push({ counterparty: entity(3), tokenId: 1, amount: 1n, nonce: 1, sig: '0x1234' });
  batch.settlements.push({
    leftEntity: payer, rightEntity: entity(4), nonce: 1, sig: '0x1234', forgiveDebts: [],
    diffs: [1, 2].map(tokenId => ({ tokenId, leftDiff: -1n, rightDiff: 1n, collateralDiff: 0n, ondeltaDiff: 0n })),
  });
  expect(foundationChargeCount(payer, batch)).toBe(0);
  batch.reserveToReserve.push(transfer());
  expect(foundationChargeCount(payer, batch)).toBe(1);
  expect(foundationChargeCount(first, batch)).toBe(0);
});

for (const [head, tail, fees] of [[5, 1, 0], [6, 1, 1], [1, 6, 1], [6, 6, 2]] as const) {
  test(`broadcasts of ${head} then ${tail} paid rows incur ${fees} Foundation fees`, () => {
    const batch = draftWithTransfers(head + tail);
    // Deposits execute first and take up slots without contributing to the fee threshold.
    const free = J_BATCH_CONTRACT_LIMITS.maxTotalOps - head;
    batch.externalTokenToReserve = Array.from({ length: free }, deposit);
    const initial = nextBroadcast({ batch }, 1_000, false)!;
    expect(initial.selected.externalTokenToReserve).toHaveLength(free);
    expect(initial.selected.reserveToReserve).toHaveLength(head);
    const next = nextBroadcast({ batch: initial.draft, recoveryBatches: initial.recoveryBatches }, 1_001, true)!;
    expect(next.selected.reserveToReserve).toHaveLength(tail);
    expect(nextBroadcast({ batch: next.draft, recoveryBatches: next.recoveryBatches }, 1_002, true)).toBeUndefined();
    expect(foundationChargeCount(payer, batch)).toBe(fees);
    expect(foundationChargeCount(first, batch)).toBe(0);
  });
}

test('a fee activates on block time, keeping reserve deltas in their own tokens', () => {
  const draft = {
    entityId: payer, height: 3, charges: 1, reserveChanges: new Map([[1, -100_000n]]),
    maxFeeByToken: new Map([[1, 9_999n], [2, 11n]]),
  };
  const config = { feeTokenId: 1n, feeAmount: 10_000n, pendingTokenId: 2n, pendingAmount: 11n, effectiveAt: 500n };
  expect(estimateFoundationFee(draft, config, 499n)?.insufficient).toBe(true);
  expect(estimateFoundationFee(draft, config, 499n)?.upcoming?.insufficient).toBe(false);
  expect(estimateFoundationFee(draft, config, 500n)?.insufficient).toBe(false);
  expect(estimateFoundationFee(draft, config, 499n)?.changes).toEqual([{ tokenId: 1, delta: -110_000n }]);
  expect(estimateFoundationFee(draft, config, 500n)?.changes).toEqual([
    { tokenId: 1, delta: -100_000n }, { tokenId: 2, delta: -11n },
  ]);
  expect(estimateFoundationFee(draft, { ...config, pendingAmount: 0n }, 500n)).toBeNull();
  const activating = { ...config, feeTokenId: 0n, feeAmount: 0n };
  expect(estimateFoundationFee(draft, activating, 499n)).toMatchObject({
    amount: 0n, upcoming: { tokenId: 2, amount: 11n, effectiveAtMs: 500_000 },
  });
  expect(estimateFoundationFee(draft, activating, 500n)?.upcoming).toBeUndefined();
  expect(draft.reserveChanges.get(1)).toBe(-100_000n);
});

test('the wallet reads the threshold and the initial zero fee from the deployed Depository', async () => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
  try {
    expect(await adapter.depository.MIN_BATCH_FEE_OPS()).toBe(6n);
    expect((await adapter.depository.batchFeeConfig()).feeAmount).toBe(0n);
    for (const rows of [5, 6]) {
      const draft = foundationDraft({
        entityId: payer, height: 3, reserves: new Map([[1, 300_000n]]),
        jBatchState: { ...initJBatch(), batch: draftWithTransfers(rows) },
      })!;
      expect(draft.charges).toBe(rows === 6 ? 1 : 0);
      expect(await readFoundationFee(adapter, draft)).toBeNull();
    }
  } finally {
    await adapter.close();
  }
});

test('a later collateral release cannot pay a fee owed in an earlier call', () => {
  const batch = draftWithTransfers(6);
  batch.externalTokenToReserve = Array.from({ length: J_BATCH_CONTRACT_LIMITS.maxTotalOps - 6 }, deposit);
  batch.collateralToReserve.push({ counterparty: entity(3), tokenId: 2, amount: 100n, nonce: 1, sig: '0x1234' });
  const quote = (initial: bigint) => {
    const draft = foundationDraft({
      entityId: payer, height: 3, reserves: new Map([[1, 300_000n], [2, initial]]),
      jBatchState: { ...initJBatch(), batch },
    })!;
    const config = { feeTokenId: 2n, feeAmount: 10n, pendingTokenId: 0n, pendingAmount: 0n, effectiveAt: 0n };
    return estimateFoundationFee(draft, config, 500n);
  };
  expect(quote(9n)).toMatchObject({ amount: 10n, insufficient: true });
  expect(quote(10n)).toMatchObject({ amount: 10n, insufficient: false });
});

test('a collateral release can repay a transfer after a fee only within the same call', () => {
  const transfers = draftWithTransfers(6);
  transfers.externalTokenToReserve = Array.from({ length: J_BATCH_CONTRACT_LIMITS.maxTotalOps - 6 }, deposit);
  transfers.reserveToReserve.push({ receivingEntity: first, tokenId: 2, amount: 95n });
  const release = createEmptyBatch();
  release.collateralToReserve.push({ counterparty: entity(3), tokenId: 2, amount: 100n, nonce: 1, sig: '[redacted]' });
  const state = { entityId: payer, height: 3, reserves: new Map([[1, 300_000n], [2, 100n]]) };
  const config = { feeTokenId: 2n, feeAmount: 10n, pendingTokenId: 0n, pendingAmount: 0n, effectiveAt: 0n };

  // Call one leaves 90 in token 2. Call two repays the 5 shortfall and leaves 95.
  const together = foundationDraft(state, { ...transfers, collateralToReserve: release.collateralToReserve })!;
  expect(together.charges).toBe(1);
  expect(together.maxFeeByToken.get(2)).toBe(100n);
  const estimate = estimateFoundationFee(together, config, 500n);
  expect(estimate).toMatchObject({ amount: 10n, insufficient: false });
  expect(estimate?.changes).toContainEqual({ tokenId: 2, delta: -5n });

  // Sign the two transfer calls separately from the release. Call three is too late.
  const { selected, recoveryBatches } = nextBroadcast({ batch: transfers }, 1_000, false)!;
  expect(selected.reserveToReserve).toHaveLength(6);
  expect(recoveryBatches).toHaveLength(1);
  expect(recoveryBatches[0]?.reserveToReserve).toHaveLength(1);
  const split = {
    ...state, jBatchState: { ...initJBatch(), batch: release, recoveryBatches: [selected, ...recoveryBatches] },
  };
  const queue = foundationQueue(split);
  expect(queue?.maxFeeByToken?.get(2)).toBe(5n);
  const draft = foundationDraft(split);
  const quote = (feeAmount: bigint) => projectFoundationPrice(draft, { ...config, feeAmount }, 500n, queue);
  expect(quote(10n).queue).toMatchObject({ signedAmount: 10n, draftAmount: 0n, covered: false });
  expect(quote(5n).queue?.covered).toBe(true);
});

test('a debt in another token blocks the operation before the fee and changes no reserves', async () => {
  const debt = {
    tokenId: 2, debtId: 'd1', debtor: payer, creditor: first, counterparty: first, direction: 'out',
    createdAmount: 1n, paidAmount: 0n, remainingAmount: 1n, status: 'open',
    createdDebtIndex: 0, currentDebtIndex: 0, createdAtBlock: 1, createdSeq: 1n, createdTxHash: entity(40),
    lastUpdatedBlock: 1, lastUpdatedTxHash: entity(40), lastEventType: 'DebtCreated',
  } as const;
  const project = (count: number) => foundationDraft({
    entityId: payer, height: 11, reserves: new Map([[1, 500_000n]]),
    outDebtsByToken: new Map([[2, new Map([['d1', debt]])]]),
    jBatchState: { ...initJBatch(), batch: draftWithTransfers(count) },
  })!;
  const draft = project(6);
  const { foundationFee, sentFoundationFee } = await gasFor(draft, undefined, project(1));
  const expected = { entityId: payer, height: 11, estimate: 'unavailable', reserveIssue: 'active-debt' };
  expect(foundationFee).toEqual(expected);
  expect(sentFoundationFee).toEqual(expected);
  const config = { feeTokenId: 1n, feeAmount: 10n, pendingTokenId: 0n, pendingAmount: 0n, effectiveAt: 0n };
  expect(estimateFoundationFee(draft, config, 500n)).toMatchObject({
    blocked: 'active-debt', insufficient: false, changes: [],
  });
});

test('a future charge uses its own token and only blocks signing once active', () => {
  const draft = foundationDraft({
    entityId: payer, height: 3, reserves: new Map([[1, 500_000n], [2, 4n]]),
    jBatchState: { ...initJBatch(), batch: draftWithTransfers(6) },
  })!;
  const config = { feeTokenId: 0n, feeAmount: 0n, pendingTokenId: 2n, pendingAmount: 5n, effectiveAt: 500n };
  expect(estimateFoundationFee(draft, config, 499n)).toMatchObject({
    amount: 0n, insufficient: false,
    upcoming: { tokenId: 2, amount: 5n, effectiveAtMs: 500_000, insufficient: true },
  });
  expect(estimateFoundationFee(draft, config, 500n)).toMatchObject({ tokenId: 2, amount: 5n, insufficient: true });
});

test('a later release cannot cover an earlier transfer even with no fee or no RPC', async () => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
  try {
    for (const count of [J_BATCH_CONTRACT_LIMITS.maxTotalOps, 5]) {
      const batch = createEmptyBatch();
      batch.externalTokenToReserve = Array.from({ length: J_BATCH_CONTRACT_LIMITS.maxTotalOps - count }, deposit);
      batch.reserveToReserve = Array.from({ length: count }, (_, i) => ({
        receivingEntity: entity(i + 10), tokenId: 2, amount: 1n,
      }));
      batch.collateralToReserve.push({ counterparty: entity(3), tokenId: 2, amount: 1n, nonce: 1, sig: '0x1234' });
      const project = (amount: bigint) => foundationDraft({
        entityId: payer, height: 3, reserves: new Map([[2, amount]]), jBatchState: { ...initJBatch(), batch },
      });
      const blocked = project(BigInt(count - 1));
      expect(blocked?.charges).toBe(count === 5 ? 0 : 1);
      const local = { entityId: payer, height: 3, reserveIssue: 'reserve' };
      expect((await gasFor(blocked, adapter)).foundationFee).toEqual({ ...local, estimate: null });
      expect((await gasFor(blocked)).foundationFee).toEqual({ ...local, estimate: 'unavailable' });
      expect((await gasFor(project(BigInt(count)), adapter)).foundationFee).toEqual({
        entityId: payer, height: 3, estimate: null,
      });
    }
  } finally {
    await adapter.close();
  }
});

test('fee-exempt outflows still report local reserve issues without a network', async () => {
  const withdrawal = createEmptyBatch();
  withdrawal.reserveToExternalToken.push({ receivingEntity: first, tokenId: 1, amount: 1n });
  const transfers = draftWithTransfers(6);
  for (const op of transfers.reserveToReserve) op.receivingEntity = payer;
  for (const [entityId, batch] of [[payer, withdrawal], [first, transfers]] as const) {
    const draft = foundationDraft({ entityId, height: 3, reserves: new Map(), jBatchState: { ...initJBatch(), batch } });
    expect((await gasFor(draft)).foundationFee).toEqual({ entityId, height: 3, estimate: null, reserveIssue: 'reserve' });
  }
});
