import type { AccountReplica, AccountTx } from '../../types/account';
import { getNextSettlementNonce } from '../../protocol/settlement/operations';

/**
 * Our queued Hankos for the still unsigned workspace whose number a committed frame has passed.
 *
 * RIGHT that loses a tie gets its Hanko back into the queue, but the winning frame has moved the
 * number on. The signed Hanko is never changed: it leaves the queue, and the same workspace is
 * signed again. Left beside the new one, it would be proposed after that one had committed.
 */
export const staleSettlementHankos = (account: AccountReplica): Array<{ tx: AccountTx; nonce: number }> => {
  const workspace = account.state.settlementWorkspace;
  if (!workspace || workspace.nonceAtSign !== undefined || account.pendingFrame) return [];
  const workspaceHash = workspace.workspaceHash.toLowerCase();
  const expectedNonce = getNextSettlementNonce(account);
  return account.mempool.flatMap(tx =>
    tx.type === 'settle_transition'
    && tx.data.kind === 'hanko'
    && tx.data.revision === workspace.revision
    && tx.data.workspaceHash.toLowerCase() === workspaceHash
    && tx.data.settlementNonce !== expectedNonce
      ? [{ tx, nonce: tx.data.settlementNonce }]
      : []);
};

export const dropStaleSettlementHankos = (account: AccountReplica): void => {
  const stale = new Set(staleSettlementHankos(account).map(({ tx }) => tx));
  if (stale.size > 0) account.mempool = account.mempool.filter(tx => !stale.has(tx));
};
