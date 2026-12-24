import { accountInputProposal } from '../../account/consensus/flush';
import { bankSavingsAdmissionError } from '../../books/lend/policy';
import { inboundPaymentTimeoutError } from '../../books/pay/lifecycle';
import type { EntityState } from '../types';
import type { AccountInput, AccountReplica, HtlcLock } from '../../types/account';

/**
 * Single pure pre-rejection gate for inbound Account proposals.
 *
 * Shared between inline Account consensus (`input-phases.ts`) and worker-stage
 * execution (`execution-stage.ts`) so both execution paths reject the exact same
 * HTLC timeout inputs before entering `applyAccountInput`.
 */
export const getInboundAccountProposalPreRejectError = (
  entityState: EntityState,
  account: AccountReplica,
  input: AccountInput,
  locks: ReadonlyMap<string, HtlcLock> = account.state.locks,
  currentHeight: number = account.currentHeight,
  bookIntentSlot?: Parameters<typeof inboundPaymentTimeoutError>[3],
): string | undefined => {
  const incomingProposal = accountInputProposal(input);
  if (!incomingProposal || incomingProposal.frame.height <= currentHeight) return undefined;
  const proposerIsLeft = input.fromEntityId.toLowerCase() === account.state.leftEntity.toLowerCase();
  for (const tx of incomingProposal.frame.accountTxs) {
    if (tx.type === 'htlc_resolve' && tx.data.outcome === 'error') {
      const lock = locks.get(tx.data.lockId);
      if (lock && lock.senderIsLeft === proposerIsLeft) {
        const timeoutError = inboundPaymentTimeoutError(
          entityState,
          input.fromEntityId,
          lock.hashlock,
          bookIntentSlot,
        );
        if (timeoutError) return timeoutError;
      }
    }
  }
  return undefined;
};

/**
 * The savings deposits of one Entity frame that this bank never countersigns, with the reason.
 *
 * The saver signed the deposit and cannot take it back alone. Thrown away, it would stay pending and block every other
 * payment of that Account, so Account consensus answers it like a late frame: the bank signs the unchanged state above it.
 *
 * All are judged in order on the state from before the frame, because Account workers and Rust run every input before
 * the other work of the frame. Terms that change in this frame count from the next one.
 */
export const refusedSavingsDeposits = (
  entityState: EntityState,
  inputs: readonly AccountInput[],
): ReadonlyMap<AccountInput, string> => {
  const refused = new Map<AccountInput, string>();
  const opened = new Set<string>();
  for (const input of inputs) {
    const frame = accountInputProposal(input)?.frame;
    if (!frame?.accountTxs.some(tx => tx.type === 'lending_fund')) continue;
    // An Account that opens in this frame holds no money yet, so its own rules already reject a deposit.
    const account = entityState.accounts.get(input.fromEntityId.toLowerCase());
    if (!account || frame.height <= account.currentHeight) continue;
    const effectiveTime = Math.max(entityState.timestamp, frame.timestamp);
    for (const tx of frame.accountTxs) {
      if (tx.type !== 'lending_fund' || tx.data.hubEntityId !== entityState.entityId) continue;
      const reason = opened.has(tx.data.positionId)
        ? 'LENDING_POSITION_ALREADY_EXISTS'
        : bankSavingsAdmissionError(entityState, account, tx, effectiveTime);
      if (reason) {
        refused.set(input, reason);
        break;
      }
      opened.add(tx.data.positionId);
    }
  }
  return refused;
};
