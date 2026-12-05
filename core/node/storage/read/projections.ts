import { toEntityId, toSignerId } from '../../../protocol/identity';
import type { AccountReplica } from '../../../types/account';
import type { EntityReplica, EntityState } from '../../../entity/types';
import { encodeBuffer } from '../codec/codec';

import type { StorageAccountDoc, StorageEntityCoreDoc, StorageReplicaMeta } from '../types';
import {
  withDefinedProperty,
} from './entity-core-boundary';
import { pruneFinalizedValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { cloneCrossJurisdictionRoute } from '../../../extensions/cross-j';
import type { CrontabState } from '../../../entity/scheduler/types';
import { cloneEntityBftQC } from '../../../entity/consensus/leader/bft-votes';

/**
 * Exclude uncommitted future-board jPrefixRound attestations (e.g. from a
 * mempool-only boardHandover) so storage reopen validates only against
 * committed `state.config.validators`.
 */
export const projectCommittedJPrefixRound = (
  round: EntityReplica['jPrefixRound'],
  state: EntityState,
): EntityReplica['jPrefixRound'] => {
  if (!round) return undefined;
  const validators = new Set(state.config.validators.map(v => v.trim().toLowerCase()));
  for (const signer of round.attestations.keys()) {
    if (!validators.has(signer.trim().toLowerCase())) return undefined;
  }
  return round;
};

export {
  hydrateAccountDocFromStorage,
  hydrateEntityStateFromStorage,
} from './hydration';

/** Storage codecs accept boundary-native maps, never live overlay containers. */
const projectStorageMap = <Key, Value>(source: ReadonlyMap<Key, Value>): Map<Key, Value> =>
  new Map(source.entries());

const projectCrossJurisdictionRoutes = (
  source: ReadonlyMap<string, import('../../../types/cross-jurisdiction').CrossJurisdictionSwapRoute>,
): Map<string, import('../../../types/cross-jurisdiction').CrossJurisdictionSwapRoute> =>
  new Map([...source].map(([orderId, route]) => [orderId, cloneCrossJurisdictionRoute(route)]));

export type EntityStorageTreeField =
  | 'deferredAccountProposals'
  | 'settlementContinuations'
  | 'crossJurisdictionSwaps'
  | 'crossJurisdictionAuthorizations'
  | 'crossJurisdictionBookAdmissions';

type StorageCrontabScalarState = Pick<CrontabState, 'tasks'>;

export type StorageEntityScalarDoc = Omit<
  StorageEntityCoreDoc,
  EntityStorageTreeField | 'crontabState' | 'paybook'
> & {
  crontabState?: StorageCrontabScalarState;
  paybook: Pick<EntityState['paybook'], 'feesEarned'>;
};

/**
 * Static Entity envelope only. Growing collections are the authoritative RAM
 * Patricia roots and are projected separately by the storage graph codec.
 */
export const projectEntityScalarDoc = (state: EntityState): StorageEntityScalarDoc => ({
  entityId: state.entityId,
  height: state.height,
  timestamp: state.timestamp,
  nonces: state.nonces,
  ...withDefinedProperty('entityCommandNonces', state.entityCommandNonces),
  ...withDefinedProperty('pendingSelfContinuations', state.pendingSelfContinuations),
  proposals: state.proposals,
  config: state.config,
  entityEncryptionPublicKey: state.entityEncryptionPublicKey,
  reserves: state.reserves,
  ...withDefinedProperty('externalWallet', state.externalWallet),
  lastFinalizedJHeight: state.lastFinalizedJHeight,
  ...withDefinedProperty('jHistoryFinality', state.jHistoryFinality),
  ...withDefinedProperty('certifiedBoardState', state.certifiedBoardState),
  profile: state.profile,
  paybook: { feesEarned: state.paybook.feesEarned },
  ...withDefinedProperty('prevFrameHash', state.prevFrameHash),
  ...withDefinedProperty('leaderState', state.leaderState),
  ...withDefinedProperty(
    'crontabState',
    state.crontabState ? { tasks: state.crontabState.tasks } : undefined,
  ),
  ...withDefinedProperty('jBatchState', state.jBatchState),
  ...withDefinedProperty('entityRegistryActionState', state.entityRegistryActionState),
  ...withDefinedProperty('outDebtsByToken', state.outDebtsByToken),
  ...withDefinedProperty('inDebtsByToken', state.inDebtsByToken),
  ...withDefinedProperty('swapTradingPairs', state.swapTradingPairs),
  ...withDefinedProperty('hubRebalanceConfig', state.hubRebalanceConfig),
  ...withDefinedProperty('orderbookHubProfile', state.orderbookExt?.hubProfile),
  ...withDefinedProperty(
    'orderbookReferrals',
    state.orderbookExt && projectStorageMap(state.orderbookExt.referrals),
  ),
  ...withDefinedProperty(
    'orderbookPairDimensions',
    state.orderbookExt && projectStorageMap(state.orderbookExt.pairDimensions),
  ),
  ...withDefinedProperty('lending', state.lending),
});

export const projectEntityCoreDoc = (
  state: EntityState,
): StorageEntityCoreDoc => {
  const { crontabState: _storageCrontabState, ...scalar } = projectEntityScalarDoc(state);
  return {
    ...scalar,
    ...withDefinedProperty(
      'crontabState',
      state.crontabState && {
        tasks: projectStorageMap(state.crontabState.tasks),
        // Portable recovery cannot serialize private Patricia fields. Flatten
        // this one cold boundary; hydration rebuilds the canonical live root.
        hooks: projectStorageMap(state.crontabState.hooks),
      },
    ),
    paybook: {
      entries: projectStorageMap(state.paybook.entries),
      feesEarned: state.paybook.feesEarned,
    },
    ...withDefinedProperty(
      'deferredAccountProposals',
      state.deferredAccountProposals && projectStorageMap(state.deferredAccountProposals),
    ),
    ...withDefinedProperty(
      'settlementContinuations',
      state.settlementContinuations && projectStorageMap(state.settlementContinuations),
    ),
    ...withDefinedProperty(
      'crossJurisdictionSwaps',
      state.crossJurisdictionSwaps && projectCrossJurisdictionRoutes(state.crossJurisdictionSwaps),
    ),
    ...withDefinedProperty(
      'crossJurisdictionAuthorizations',
      state.crossJurisdictionAuthorizations && projectCrossJurisdictionRoutes(state.crossJurisdictionAuthorizations),
    ),
    ...withDefinedProperty(
      'crossJurisdictionBookAdmissions',
      state.crossJurisdictionBookAdmissions && projectStorageMap(state.crossJurisdictionBookAdmissions),
    ),
  };
};

export type EntityReplicaCoreViewDoc = StorageEntityCoreDoc & {
  signerId: string;
  isProposer: boolean;
};

/**
 * Live adapter view for one validator replica. This is deliberately separate
 * from projectEntityCoreDoc so validator-local identity can never enter the
 * shared storage document. Private encryption material is never projected.
 */
export const projectEntityReplicaCoreView = (
  state: EntityState,
  replica: Pick<EntityReplica, 'signerId' | 'isProposer'>,
): EntityReplicaCoreViewDoc => ({
  ...projectEntityCoreDoc(state),
  signerId: toSignerId(replica.signerId.toLowerCase()),
  isProposer: replica.isProposer,
});

type ReplicaMetaProjectionOptions = {
  certifiedFrameHead?: EntityReplica['certifiedFrameHead'];
};

const buildReplicaMetaProjection = (
  replica: EntityReplica,
  state: EntityState,
  options?: ReplicaMetaProjectionOptions,
): StorageReplicaMeta => ({
  entityId: toEntityId(replica.entityId),
  signerId: toSignerId(replica.signerId.toLowerCase()),
  isProposer: replica.isProposer,
  ...withDefinedProperty('position', replica.position),
  ...withDefinedProperty(
    'certifiedFrameHead',
    options ? options.certifiedFrameHead : replica.certifiedFrameHead,
  ),
  ...withDefinedProperty('hankoWitness', replica.hankoWitness),
  ...withDefinedProperty('leaderVotes', replica.leaderVotes),
  ...withDefinedProperty('pendingLeaderCertificate', replica.pendingLeaderCertificate),
  ...withDefinedProperty('lastConsensusProgressAt', replica.lastConsensusProgressAt),
  ...withDefinedProperty(
    'jHistory',
    pruneFinalizedValidatorJHistory(replica.jHistory, state.lastFinalizedJHeight),
  ),
  ...withDefinedProperty('jPrefixRound', projectCommittedJPrefixRound(replica.jPrefixRound, state)),
  ...withDefinedProperty('jSubmitState', replica.jSubmitState),
  ...withDefinedProperty('entityRegistryActionSubmitState', replica.entityRegistryActionSubmitState),
  ...withDefinedProperty(
    'lockedQC',
    replica.lockedQC && replica.lockedQC.height > state.height ? cloneEntityBftQC(replica.lockedQC) : undefined,
  ),
  ...withDefinedProperty(
    'bftVotedViews',
    replica.bftVotedViews && replica.bftVotedViews.height > state.height ? replica.bftVotedViews : undefined,
  ),
});

export const projectReplicaMeta = (
  replica: EntityReplica,
  options?: ReplicaMetaProjectionOptions,
): StorageReplicaMeta => buildReplicaMetaProjection(
  replica,
  // Entity committed state is persistent: frame candidates write overlays and
  // publication replaces the root instead of mutating this value. The encoder
  // below consumes this view synchronously, so copying the unbounded Entity
  // graph would add no isolation and would make checkpoint cost O(Entity).
  replica.state,
  options,
);

/**
 * Encode the authoritative replica metadata synchronously from its persistent
 * field view. encodeBuffer canonicalizes into an
 * isolated tree before returning, so live references cannot escape this call.
 */
export const encodeReplicaMeta = (
  replica: EntityReplica,
  options?: ReplicaMetaProjectionOptions,
): Buffer => encodeBuffer(buildReplicaMetaProjection(
  replica,
  replica.state,
  options,
), { omitSymbolKeys: true });

export const projectAccountDoc = (account: AccountReplica): StorageAccountDoc => account;

/** Portable bundle projection only; live checkpoints persist exact Patricia nodes. */
export const projectPortableAccountDoc = (account: AccountReplica): Record<string, unknown> => ({
  ...account,
  state: {
    ...account.state,
    deltas: projectStorageMap(account.state.deltas),
    locks: projectStorageMap(account.state.locks),
    swapOffers: projectStorageMap(account.state.swapOffers),
    ...(account.state.pulls ? { pulls: projectStorageMap(account.state.pulls) } : {}),
    ...(account.state.subcontracts ? { subcontracts: projectStorageMap(account.state.subcontracts) } : {}),
    ...(account.state.lendingIntents ? { lendingIntents: projectStorageMap(account.state.lendingIntents) } : {}),
    requestedRebalance: projectStorageMap(account.state.requestedRebalance),
    requestedRebalanceFeeState: projectStorageMap(account.state.requestedRebalanceFeeState),
    ...(account.state.rebalanceFeePolicies
      ? { rebalanceFeePolicies: projectStorageMap(account.state.rebalanceFeePolicies) }
      : {}),
  },
  pendingWithdrawals: projectStorageMap(account.pendingWithdrawals),
  shadow: {
    ...account.shadow,
    rebalance: {
      ...account.shadow.rebalance,
      policy: projectStorageMap(account.shadow.rebalance.policy),
      submittedAtByToken: projectStorageMap(account.shadow.rebalance.submittedAtByToken),
    },
  },
});
