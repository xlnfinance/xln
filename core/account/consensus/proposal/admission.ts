import type { AccountReplica, AccountTx } from '../../../types/account';
import { safeStringify } from '../../../protocol/serialization';
import { createStructuredLogger } from '../../../support/logger';
import { MAX_ACCOUNT_FRAME_TXS } from '../frame/hash';
import type { ProposeAccountFrameRejected } from '../types';
import { proposeAccountFrameRejected } from '../result';

const accountLog = createStructuredLogger('account');

/** A frame holds no more than its limit. The ends of open payments go into it first: only they free the locks. */
const fitProposalWindow = (txs: readonly AccountTx[]): AccountTx[] => {
  if (txs.length <= MAX_ACCOUNT_FRAME_TXS) return [...txs];
  let room = MAX_ACCOUNT_FRAME_TXS - txs.filter(tx => tx.type === 'htlc_resolve').length;
  return txs.filter(tx => tx.type === 'htlc_resolve' || room-- > 0);
};

export const selectProposalWindow = (
  account: AccountReplica,
  selected: readonly AccountTx[] | undefined,
): AccountTx[] => {
  const source = selected ?? account.mempool;
  if (source.length === 0) throw new Error('ACCOUNT_PROPOSAL_SELECTION_EMPTY');
  if (selected) {
    const remaining = new Map<string, number>();
    for (const tx of account.mempool) {
      const key = safeStringify(tx);
      remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }
    for (const tx of selected) {
      const key = safeStringify(tx);
      const count = remaining.get(key) ?? 0;
      if (count === 0) throw new Error('ACCOUNT_PROPOSAL_SELECTION_NOT_IN_MEMPOOL');
      remaining.set(key, count - 1);
    }
  }
  return fitProposalWindow(source);
};

/** Why this Account cannot propose now, or undefined when it can. */
export const rejectUnavailableProposal = (
  account: AccountReplica,
  quiet: boolean,
): ProposeAccountFrameRejected | undefined => {
  const status = account.status ?? 'active';
  if (status !== 'active') {
    return proposeAccountFrameRejected(`ACCOUNT_PROPOSAL_STATUS_FROZEN:${status}`);
  }
  if (account.mempool.length === 0) {
    accountLog.debug('proposal.empty_mempool');
    return proposeAccountFrameRejected('No transactions to propose');
  }
  if (account.pendingFrame) {
    if (!quiet) accountLog.debug('proposal.waiting_ack', {
      pendingHeight: account.pendingFrame.height,
    });
    return proposeAccountFrameRejected('Waiting for ACK on pending frame');
  }
  return undefined;
};
