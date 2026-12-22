/**
 * Account storage is the exact physical projection of its RAM Patricia maps.
 * Headers retain only namespace roots/counts; branch/leaf rows stay below the
 * LevelDB record budget and hydrate by relinking, never by flattening a blob.
 */
import {
  ACCOUNT_STATE_MAP_NAMESPACES,
  isPersistentAccountStateMap,
  PersistentAccountStateMap,
  type AccountStateMapKey,
  type AccountStateMapNamespace,
} from '../../../account/state/persistent-state-map';
import type { AccountReplica } from '../../../types/account';
import { ownedTreeCodec } from './radix-graph-codec';
import {
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_LEAF,
  keyLiveAccountBranch,
  keyLiveAccountLeaf,
  keyLiveAccountTreePrefix,
  parseLiveAccountBranchKey,
  parseLiveAccountLeafKey,
} from '../keys';

export const ACCOUNT_TREE_NAMESPACE_TAG = Object.freeze({
  deltas: 1,
  locks: 2,
  pulls: 3,
  swapOffers: 4,
  subcontracts: 5,
  lendingIntents: 6,
  requestedRebalance: 7,
  requestedRebalanceFeeState: 8,
  rebalanceFeePolicies: 9,
  pendingWithdrawals: 10,
  rebalanceShadowPolicy: 11,
  rebalanceShadowSubmitted: 12,
  pendingJClaims: 13,
} as const satisfies Record<AccountStateMapNamespace, number>);

type AccountTree = PersistentAccountStateMap<AccountStateMapKey, unknown>;

const accountTree = (value: unknown, namespace: AccountStateMapNamespace): AccountTree => {
  if (!isPersistentAccountStateMap(value) || value.namespace !== namespace) {
    throw new Error(`STORAGE_ACCOUNT_TREE_REQUIRED:${namespace}`);
  }
  return value;
};

export const accountTreeFromReplica = (
  account: AccountReplica,
  namespace: AccountStateMapNamespace,
): AccountTree | undefined => {
  switch (namespace) {
    case 'deltas':
      return accountTree(account.state.deltas, namespace);
    case 'locks':
      return accountTree(account.state.locks, namespace);
    case 'pulls':
      return account.state.pulls === undefined ? undefined : accountTree(account.state.pulls, namespace);
    case 'swapOffers':
      return accountTree(account.state.swapOffers, namespace);
    case 'subcontracts':
      return account.state.subcontracts === undefined ? undefined : accountTree(account.state.subcontracts, namespace);
    case 'lendingIntents':
      return account.state.lendingIntents === undefined
        ? undefined
        : accountTree(account.state.lendingIntents, namespace);
    case 'requestedRebalance':
      return accountTree(account.state.requestedRebalance, namespace);
    case 'requestedRebalanceFeeState':
      return accountTree(account.state.requestedRebalanceFeeState, namespace);
    case 'pendingJClaims':
      return accountTree(account.state.pendingJClaims, namespace);
    case 'rebalanceFeePolicies':
      return account.state.rebalanceFeePolicies === undefined
        ? undefined
        : accountTree(account.state.rebalanceFeePolicies, namespace);
    case 'pendingWithdrawals':
      return accountTree(account.pendingWithdrawals, namespace);
    case 'rebalanceShadowPolicy':
      return accountTree(account.shadow.rebalance.policy, namespace);
    case 'rebalanceShadowSubmitted':
      return accountTree(account.shadow.rebalance.submittedAtByToken, namespace);
  }
};

export const accountTreeCodec = ownedTreeCodec<
  readonly [entityId: string, counterpartyId: string], AccountStateMapNamespace, AccountStateMapKey, AccountTree
>({
  label: 'ACCOUNT',
  namespaces: ACCOUNT_STATE_MAP_NAMESPACES,
  tags: ACCOUNT_TREE_NAMESPACE_TAG,
  keys: (owner, tag) => ({
    branch: path => keyLiveAccountBranch(...owner, tag, path),
    leaf: keyBytes => keyLiveAccountLeaf(...owner, tag, keyBytes),
    branchPrefix: () => keyLiveAccountTreePrefix(KEY_LIVE_ACCOUNT_BRANCH, ...owner, tag),
    leafPrefix: () => keyLiveAccountTreePrefix(KEY_LIVE_ACCOUNT_LEAF, ...owner, tag),
  }),
  parseBranchKey: parseLiveAccountBranchKey,
  parseLeafKey: parseLiveAccountLeafKey,
  isKey: (value): value is AccountStateMapKey => typeof value === 'string' || Number.isSafeInteger(value),
  relink: (namespace, records) => PersistentAccountStateMap.fromNodeRecords(namespace, records),
});
