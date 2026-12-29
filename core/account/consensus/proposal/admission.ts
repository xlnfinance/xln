import type { AccountReplica, AccountTx } from '../../../types/account';
import { safeStringify } from '../../../protocol/serialization';
import { createStructuredLogger } from '../../../support/logger';
import { MAX_ACCOUNT_FRAME_TXS } from '../frame/hash';
import type { ProposeAccountFrameRejected } from '../types';
import { proposeAccountFrameRejected } from '../result';
import { getSignedSettlementWorkspaceTxError } from '../../tx/handlers/settlement/transition';

const accountLog = createStructuredLogger('account');

/** Only an end frees its lock. A cross-chain close has a half in the sibling Account that must not go alone. */
const isEnd = (tx: AccountTx): boolean => tx.type === 'htlc_resolve' || tx.type === 'cross_pull_close';

/**
 * A frame holds no more than its limit. What a signed settlement freezes leaves room for the claim or the submission that
 * ends the freeze, and ends go before other work.
 */
const fitProposalWindow = (account: AccountReplica, txs: readonly AccountTx[]): AccountTx[] => {
  if (txs.length <= MAX_ACCOUNT_FRAME_TXS) return [...txs];
  const movable = txs.filter(tx => getSignedSettlementWorkspaceTxError(account, tx) === undefined);
  let room = MAX_ACCOUNT_FRAME_TXS - movable.filter(isEnd).length;
  return movable.filter(tx => isEnd(tx) || room-- > 0).slice(0, MAX_ACCOUNT_FRAME_TXS);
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
  return fitProposalWindow(account, source);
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
