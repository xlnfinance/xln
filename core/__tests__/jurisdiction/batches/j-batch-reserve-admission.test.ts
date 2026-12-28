import { expect, test } from 'bun:test';
import { getReserveCandidateIssue } from '../../../entity/tx/handlers/j-batch/j-batch-reserve-admission';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { createEmptyBatch, initJBatch, J_BATCH_CONTRACT_LIMITS, type JBatch } from '../../../jurisdiction/machine/batch';
import type { DebtEntry } from '../../../types/finance/debt';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

const owner = entity('11');
const peer = entity('22');
const transfer = (tokenId: number, amount: bigint) => ({ receivingEntity: peer, tokenId, amount });
const release = { counterparty: peer, tokenId: 1, amount: 2n, nonce: 1, sig: '0x1234' };
const deposit = {
  entity: owner, internalTokenId: 1, amount: 1n, contractAddress: addr('55'), tokenType: 0, externalTokenId: 0n,
};
const setup = (...recoveryBatches: JBatch[]) => {
  const state = makeState(owner, addr('33'), makeJurisdiction('admission', 31337, 'aa', 'bb'));
  const queue = { ...initJBatch(), recoveryBatches };
  state.jBatchState = queue;
  const admit = (tokenId = 1, amount = 1n) =>
    getReserveCandidateIssue(state, { type: 'reserveToReserve', ...transfer(tokenId, amount) });
  return { state, queue, draft: queue.batch, admit };
};

test('a signed release funds the next transfer and its debt sweep, unlike a release in the same call', () => {
  const signed = createEmptyBatch();
  signed.collateralToReserve.push(release);
  const { state, queue, draft, admit } = setup(signed);
  const debt: DebtEntry = {
    debtId: 'd1', tokenId: 1, debtor: owner, creditor: peer, counterparty: peer, direction: 'out',
    createdAmount: 1n, paidAmount: 0n, remainingAmount: 1n, createdDebtIndex: 0, currentDebtIndex: 0,
    status: 'open', createdAtBlock: 1, createdSeq: 1n, createdTxHash: entity('44'),
    lastUpdatedBlock: 1, lastUpdatedTxHash: entity('44'), lastEventType: 'DebtCreated',
  };
  state.outDebtsByToken = new Map([[1, new Map([[debt.debtId, debt]])]]);
  expect(nextBroadcast(queue, 1, true)?.selected).toEqual(signed);
  expect(admit()).toBeNull();
  expect(admit(1, 2n)).toMatchObject({ debtClaimPaid: 1n, availableAfterDebt: 1n, unrepaidDeficit: 1n });
  expect(state.reserves.size).toBe(0);
  expect(debt.remainingAmount).toBe(1n);
  expect(draft).toEqual(createEmptyBatch());

  queue.recoveryBatches = [];
  draft.collateralToReserve.push(release);
  expect(admit()).toMatchObject({ blockedByActiveDebt: true });
});

test('a later external deposit cannot repay an earlier signed call, even when both would fit together', () => {
  const first = createEmptyBatch();
  first.reserveToReserve.push(transfer(2, 3n), transfer(1, 1n));
  const { state, draft, admit } = setup(first);
  draft.externalTokenToReserve.push(deposit, deposit);
  // The candidate and the first failed transfer both have index zero in their own call.
  expect(admit()).toMatchObject({ opType: 'reserveToReserve', tokenId: 2, requiredAmount: 3n });
  state.reserves.set(2, 3n);
  expect(admit()).toMatchObject({ opType: 'reserveToReserve', tokenId: 1, unrepaidDeficit: 1n });
  state.reserves.set(1, 1n);
  expect(admit(1, 2n)).toBeNull();
});

test('the draft cannot borrow across the operation limit after returning to a full queue', () => {
  const { draft, admit } = setup();
  const slots = J_BATCH_CONTRACT_LIMITS.maxTotalOps - 1;
  draft.externalTokenToReserve = Array.from({ length: slots }, () => ({ ...deposit, internalTokenId: 2 }));
  draft.collateralToReserve.push(release);
  expect(admit()).toMatchObject({ opType: 'reserveToReserve', tokenId: 1, unrepaidDeficit: 1n });
  draft.externalTokenToReserve.pop();
  expect(admit()).toBeNull();
});

test('the candidate issue takes priority within its own call, even after earlier transfers and a split', () => {
  const first = createEmptyBatch();
  first.externalTokenToReserve.push(deposit);
  first.reserveToReserve.push(transfer(1, 1n));
  const { draft, admit } = setup(first);
  draft.externalTokenToReserve = Array.from({ length: J_BATCH_CONTRACT_LIMITS.maxTotalOps - 1 }, () => deposit);
  draft.reserveToReserve.push(transfer(1, 1n), transfer(2, 4n));
  expect(admit(3, 7n)).toMatchObject({ opType: 'reserveToReserve', tokenId: 3, requiredAmount: 7n });
});

test('a collateral candidate grows the existing pair only in the draft and reports its own total', () => {
  const signed = createEmptyBatch();
  const row = (tokenId: number) => ({ receivingEntity: owner, tokenId, pairs: [{ entity: peer, amount: 1n }] });
  signed.reserveToCollateral.push(row(1));
  const { state, draft } = setup(signed);
  state.reserves.set(1, 2n);
  draft.reserveToCollateral.push(row(2), row(1));
  const issue = getReserveCandidateIssue(state, {
    type: 'reserveToCollateral', receivingEntity: owner, counterparty: peer, tokenId: 1, amount: 3n,
  });
  expect(issue).toMatchObject({ opType: 'reserveToCollateral', tokenId: 1, requiredAmount: 4n, unrepaidDeficit: 3n });
  expect(signed.reserveToCollateral).toEqual([row(1)]);
  expect(draft.reserveToCollateral).toEqual([row(2), row(1)]);
});
