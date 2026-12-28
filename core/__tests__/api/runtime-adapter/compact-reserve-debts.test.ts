import { expect, test } from 'bun:test';
import { initJBatch, simulateDraftBatchReserveAvailability } from '../../../jurisdiction/machine/batch';
import { compactEntityCoreForRemote } from '../../../node/api/runtime-adapter/read/compact-view';
import { projectEntityCoreDoc } from '../../../node/storage/read/projections';
import type { DebtEntry } from '../../../types/finance/debt';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

const debtor = entity('11');
const creditor = entity('22');

function project(count: number) {
  const state = makeState(debtor, addr('33'), makeJurisdiction('compact-debts', 31337, 'aa', 'bb'));
  state.jBatchState = initJBatch();
  state.jBatchState.batch.reserveToReserve.push({ receivingEntity: creditor, tokenId: 1, amount: 1n });
  state.reserves.set(1, BigInt(count) + 1n);
  const debts = new Map<string, DebtEntry>();
  for (let i = 0; i < count; i++) {
    const debtId = String(i);
    debts.set(debtId, {
      debtId, tokenId: 1, debtor, creditor, counterparty: creditor, direction: 'out',
      createdAmount: 1n, paidAmount: 0n, remainingAmount: 1n, createdDebtIndex: i, currentDebtIndex: i,
      status: 'open', createdAtBlock: 1, createdSeq: BigInt(i + 1), createdTxHash: entity('44'),
      lastUpdatedBlock: 1, lastUpdatedTxHash: entity('44'), lastEventType: 'DebtCreated',
    });
  }
  state.outDebtsByToken = new Map([[1, debts]]);
  const view = compactEntityCoreForRemote(projectEntityCoreDoc(state));
  const result = simulateDraftBatchReserveAvailability(
    debtor, view.reserves, view.jBatchState?.batch, new Map(view.debtTotals.outgoing), view.outDebtsByToken,
  );
  return { view, result };
}

for (const count of [20, 21, 32]) {
  test(`the remote preview clears ${count} consecutive outgoing debts before an exactly funded transfer`, () => {
    const { view, result } = project(count);
    expect(view.outDebtsByToken?.get(1)?.size).toBe(count);
    expect(view.debtTotals.outgoing.get(1)).toBe(BigInt(count));
    expect(result.issues).toEqual([]);
    expect(result.outgoingDebtByToken.size).toBe(0);
    expect(result.reservesByToken.get(1) ?? 0n).toBe(0n);
  });
}

for (const count of [33, 10_000]) {
  test(`a sample of ${count} outgoing debts stays bounded and preserves the full total`, () => {
    const { view, result } = project(count);
    expect(view.outDebtsByToken?.get(1)?.size).toBe(32);
    expect(view.debtTotals.outgoing.get(1)).toBe(BigInt(count));
    expect(result.issues[0]?.blockedByActiveDebt).toBe(true);
  });
}
