import type { AccountReplica } from '../../../../../types/account';
import { PersistentAccountStateMap } from '../../../../../account/state/persistent-state-map';
import { EMPTY_ACCOUNT_STATE_ROOT } from '../../../../../account/commitment/state-root';
import { isLeftEntity } from '../../../../id';

/** The Account before its first frame, equal on both sides but for the owner and what each side keeps for itself. */
export const createGenesisAccount = (
  entityId: string,
  counterpartyId: string,
  terms: Pick<AccountReplica['state'], 'domain' | 'watchSeed' | 'disputeConfig'>,
  publicPinned = false,
): AccountReplica => {
  const isLeft = isLeftEntity(entityId, counterpartyId);
  return {
    state: {
      leftEntity: isLeft ? entityId : counterpartyId,
      rightEntity: isLeft ? counterpartyId : entityId,
      domain: terms.domain,
      watchSeed: terms.watchSeed,
      deltas: PersistentAccountStateMap.empty('deltas'),
      locks: PersistentAccountStateMap.empty('locks'),
      swapOffers: PersistentAccountStateMap.empty('swapOffers'),
      pulls: PersistentAccountStateMap.empty('pulls'),
      pendingJClaims: PersistentAccountStateMap.empty('pendingJClaims'),
      lastFinalizedJHeight: 0,
      disputeConfig: terms.disputeConfig,
      jNonce: 0,
      requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
      requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
    },
    status: 'active',
    ...(publicPinned ? { publicPinned: true } : {}),
    mempool: [],
    currentFrame: {
      height: 0,
      timestamp: 0,
      jHeight: 0,
      accountTxs: [],
      prevFrameHash: '',
      accountStateRoot: EMPTY_ACCOUNT_STATE_ROOT,
      stateHash: '',
    },
    currentHeight: 0,
    rollbackCount: 0,
    proofHeader: { fromEntity: entityId, toEntity: counterpartyId, nextProofNonce: 1 },
    pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
    shadow: {
      rebalance: {
        policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'),
        submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
      },
    },
  };
};
