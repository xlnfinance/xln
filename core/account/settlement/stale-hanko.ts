import type { AccountReplica, AccountTx } from '../../types/account';
import { getNextSettlementNonce } from '../../protocol/settlement/operations';

export type StaleSettlementHanko = { tx: AccountTx; nonce: number; matchesWorkspace: boolean };

/**
 * Our queued Hankos that can no longer apply cleanly against the current settlement state.
 *
 * - Workspace missing, or Hanko targets a different revision/workspaceHash: orphaned Hanko.
 *   Drop it from the queue without re-signing so a losing RIGHT never poisons its Runtime.
 * - Workspace already signed (`nonceAtSign !== undefined`): keep the matching Hanko at the
 *   pinned `nonceAtSign`, and drop any mismatched Hanko without re-signing.
 * - Workspace still unsigned and revision/workspaceHash match, only settlementNonce moved on:
 *   drop the stale Hanko and re-sign the same workspace once with the next nonce.
 */
export const staleSettlementHankos = (account: AccountReplica): StaleSettlementHanko[] => {
  if (account.pendingFrame) return [];
  const workspace = account.state.settlementWorkspace;
  const workspaceHash = workspace?.workspaceHash.toLowerCase();
  const pinnedNonce = workspace?.nonceAtSign !== undefined ? workspace.nonceAtSign : undefined;
  const expectedNonce = workspace ? (pinnedNonce ?? getNextSettlementNonce(account)) : undefined;
  return account.mempool.flatMap(tx => {
    if (tx.type !== 'settle_transition' || tx.data.kind !== 'hanko') return [];
    const sameWorkspace = Boolean(
      workspace
      && tx.data.revision === workspace.revision
      && tx.data.workspaceHash.toLowerCase() === workspaceHash,
    );
    if (sameWorkspace && tx.data.settlementNonce === expectedNonce) return [];
    return [{
      tx,
      nonce: tx.data.settlementNonce,
      matchesWorkspace: sameWorkspace && pinnedNonce === undefined,
    }];
  });
};

export const dropStaleSettlementHankos = (account: AccountReplica): void => {
  const stale = new Set(staleSettlementHankos(account).map(({ tx }) => tx));
  if (stale.size > 0) account.mempool = account.mempool.filter(tx => !stale.has(tx));
};
