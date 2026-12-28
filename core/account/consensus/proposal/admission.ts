import type { AccountReplica, AccountTx } from '../../../types/account';
import { safeStringify } from '../../../protocol/serialization';
import { createStructuredLogger } from '../../../support/logger';
import { MAX_ACCOUNT_FRAME_TXS } from '../frame/hash';
import { MEMPOOL_LIMIT } from '../constants';
import type { ProposeAccountFrameRejected } from '../types';
import { proposeAccountFrameRejected } from '../result';

const accountLog = createStructuredLogger('account');

export const selectProposalWindow = (
  account: AccountReplica,
  selected: readonly AccountTx[] | undefined,
): AccountTx[] => {
  const source = selected ?? account.mempool;
  if (source.length === 0) throw new Error('ACCOUNT_PROPOSAL_SELECTION_EMPTY');
  if (source.length > MAX_ACCOUNT_FRAME_TXS) {
    throw new Error(`ACCOUNT_PROPOSAL_SELECTION_TOO_LARGE:${source.length}`);
  }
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
  return [...source];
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
  if (account.mempool.length > MEMPOOL_LIMIT) {
    accountLog.warn('proposal.mempool_overflow', {
      mempool: account.mempool.length,
      limit: MEMPOOL_LIMIT,
    });
    return proposeAccountFrameRejected(`Mempool overflow: ${account.mempool.length} > ${MEMPOOL_LIMIT}`);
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
