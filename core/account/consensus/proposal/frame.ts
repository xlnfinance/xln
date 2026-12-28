import type { AccountFrame, AccountReplica, AccountTx } from '../../../types/account';
import { computeFrameHash } from '../frame/hash';
import { cloneIsolatedAccountTx } from '../../../protocol/state/account-input-clone';

/**
 * The next frame of this Account. Its txs come decoded from our own mempool: the Account mempool limit
 * bounds their size, and the Entity wire fit bounds the frame.
 */
export const buildProposalFrame = (
  account: AccountReplica,
  validTxs: readonly AccountTx[],
  timestamp: number,
  jHeight: number,
  accountStateRoot: string,
): AccountFrame => {
  const frame: AccountFrame = {
    height: account.currentHeight + 1,
    timestamp,
    jHeight,
    accountTxs: validTxs.map(cloneIsolatedAccountTx),
    prevFrameHash: account.currentHeight === 0
      ? 'genesis'
      : account.currentFrame.stateHash,
    accountStateRoot,
    stateHash: '',
  };
  frame.stateHash = computeFrameHash(frame);
  return frame;
};
