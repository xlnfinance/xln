import { expect, test } from 'bun:test';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { createEmptyBatch, initJBatch, J_BATCH_CONTRACT_LIMITS, type JBatch } from '../../../jurisdiction/machine/batch';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { estimateFoundationFee, foundationDraft, readFoundationFee } from '../../../runtime/j-submit/gas/foundation-fee';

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
  expect(estimateFoundationFee(draft, config, 500n)?.insufficient).toBe(false);
  expect(estimateFoundationFee(draft, config, 499n)?.changes).toEqual([{ tokenId: 1, delta: -110_000n }]);
  expect(estimateFoundationFee(draft, config, 500n)?.changes).toEqual([
    { tokenId: 1, delta: -100_000n }, { tokenId: 2, delta: -11n },
  ]);
  expect(estimateFoundationFee(draft, { ...config, pendingAmount: 0n }, 500n)).toBeNull();
  expect(draft.reserveChanges.get(1)).toBe(-100_000n);
});

test('a fee quote requires the matching contract policy and pins configuration to the same block', async () => {
  const draft = {
    entityId: payer, height: 3, charges: 0, reserveChanges: new Map<number, bigint>(),
    maxFeeByToken: new Map([[1, 20n]]),
  };
  const calls: number[] = [];
  let threshold = 5n;
  const adapter = {
    provider: { getBlock: async () => ({ timestamp: 500, number: 47 }) },
    depository: {
      MIN_BATCH_FEE_OPS: async ({ blockTag }: { blockTag: number }) => { calls.push(blockTag); return threshold; },
      batchFeeConfig: async ({ blockTag }: { blockTag: number }) => {
        calls.push(blockTag);
        return { feeTokenId: 1n, feeAmount: 10n, pendingTokenId: 0n, pendingAmount: 0n, effectiveAt: 0n };
      },
    },
  } as unknown as JAdapter;
  expect(await readFoundationFee(adapter, draft)).toBe('unavailable');
  threshold = 6n;
  expect(await readFoundationFee(adapter, draft)).toBeNull();
  expect(calls).toEqual([47, 47]);
  expect(await readFoundationFee(adapter, { ...draft, charges: 1 })).toMatchObject({ tokenId: 1, amount: 10n });
  expect(calls).toEqual([47, 47, 47, 47]);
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
