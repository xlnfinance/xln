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
 * HTLC timeout and bank-savings boundary inputs before entering `applyAccountInput`.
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
  const effectiveTime = Math.max(entityState.timestamp, incomingProposal.frame.timestamp);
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
    const savingsError = bankSavingsAdmissionError(entityState, account, tx, effectiveTime);
    if (savingsError) return savingsError;
  }
  return undefined;
};
