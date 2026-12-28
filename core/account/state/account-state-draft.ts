/**
 * Account aggregate draft: one overlay per growing Patricia collection.
 * The replica shell is bounded; collection values remain structural shares.
 * Human-audit importance: 100/100 — Account handlers mutate only this view.
 */
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import type { AccountReplica, AccountState } from '../../types/account';
import {
  beginAccountCollectionOverlay,
  discardAccountCollectionOverlay,
  isAccountCollectionDraft,
  prepareAccountCollectionOverlay,
  type AccountCollectionDraft,
} from './account-overlay-map';
import { ACCOUNT_STATE_COLLECTIONS, forkAccountReplicaShell } from './account-replica-shell';
import {
  PersistentAccountStateMap,
  type AccountStateCollection,
  type AccountStateMapNamespace,
} from './persistent-state-map';

type DraftOf<Collection> = Collection extends AccountStateCollection<infer K, infer V> ? AccountCollectionDraft<K, V> : never;
type Drafts<Source, Name extends keyof Source> = Omit<Source, Name> & { [N in Name]-?: DraftOf<NonNullable<Source[N]>> };
type Rebalance = AccountReplica['shadow']['rebalance'];

export type AccountDraftState = Drafts<AccountState, (typeof ACCOUNT_STATE_COLLECTIONS)[number]>;

export type AccountDraftReplica = Omit<Drafts<AccountReplica, 'pendingWithdrawals'>, 'state' | 'shadow'> & {
  state: AccountDraftState;
  shadow: Omit<AccountReplica['shadow'], 'rebalance'> & {
    rebalance: Drafts<Rebalance, 'policy' | 'submittedAtByToken'>;
  };
};

/** An Account that never used one of these has no such field, and its draft must not add an empty one. */
const OPTIONAL_COLLECTIONS = ['pulls', 'subcontracts', 'lendingIntents', 'rebalanceFeePolicies'] as const;
type OptionalCollection = (typeof OPTIONAL_COLLECTIONS)[number];

export type AccountStateDraftOwner = Readonly<{
  draft: AccountDraftReplica;
  absent: ReadonlySet<OptionalCollection>;
}>;

const draftOf = <K extends number | string, V>(
  source: AccountStateCollection<K, V> | undefined,
  namespace: AccountStateMapNamespace,
): AccountCollectionDraft<K, V> => {
  if (source === undefined) {
    if (OPTIONAL_COLLECTIONS.some(name => name === namespace)) {
      return beginAccountCollectionOverlay(PersistentAccountStateMap.empty<K, V>(namespace));
    }
    throw haltRuntimeFailure('ACCOUNT_STATE_COLLECTION_MISSING', `ACCOUNT_STATE_COLLECTION_MISSING:${namespace}`);
  }
  if (!(source instanceof PersistentAccountStateMap)) {
    throw new Error(`ACCOUNT_STATE_COLLECTION_NOT_PERSISTENT:${namespace}`);
  }
  return beginAccountCollectionOverlay(source);
};

export const beginAccountStateDraft = (base: AccountReplica): AccountStateDraftOwner => {
  const { state, shadow: { rebalance } } = base;
  const collections = {
    deltas: draftOf(state.deltas, 'deltas'),
    locks: draftOf(state.locks, 'locks'),
    swapOffers: draftOf(state.swapOffers, 'swapOffers'),
    pulls: draftOf(state.pulls, 'pulls'),
    subcontracts: draftOf(state.subcontracts, 'subcontracts'),
    lendingIntents: draftOf(state.lendingIntents, 'lendingIntents'),
    requestedRebalance: draftOf(state.requestedRebalance, 'requestedRebalance'),
    requestedRebalanceFeeState: draftOf(state.requestedRebalanceFeeState, 'requestedRebalanceFeeState'),
    pendingJClaims: draftOf(state.pendingJClaims, 'pendingJClaims'),
    rebalanceFeePolicies: draftOf(state.rebalanceFeePolicies, 'rebalanceFeePolicies'),
  };
  const pendingWithdrawals = draftOf(base.pendingWithdrawals, 'pendingWithdrawals');
  const policy = draftOf(rebalance.policy, 'rebalanceShadowPolicy');
  const submittedAtByToken = draftOf(rebalance.submittedAtByToken, 'rebalanceShadowSubmitted');
  const shell = forkAccountReplicaShell(base);
  return {
    draft: {
      ...shell,
      state: { ...shell.state, ...collections },
      pendingWithdrawals,
      shadow: { ...shell.shadow, rebalance: { ...shell.shadow.rebalance, policy, submittedAtByToken } },
    },
    absent: new Set(OPTIONAL_COLLECTIONS.filter(name => state[name] === undefined)),
  };
};

export const prepareAccountStateDraft = ({ draft, absent }: AccountStateDraftOwner): AccountReplica => {
  const { pulls, subcontracts, lendingIntents, rebalanceFeePolicies, ...required } = draft.state;
  const optional = {
    pulls: prepareAccountCollectionOverlay(pulls),
    subcontracts: prepareAccountCollectionOverlay(subcontracts),
    lendingIntents: prepareAccountCollectionOverlay(lendingIntents),
    rebalanceFeePolicies: prepareAccountCollectionOverlay(rebalanceFeePolicies),
  };
  const state: AccountState = {
    ...required,
    deltas: prepareAccountCollectionOverlay(required.deltas),
    locks: prepareAccountCollectionOverlay(required.locks),
    swapOffers: prepareAccountCollectionOverlay(required.swapOffers),
    requestedRebalance: prepareAccountCollectionOverlay(required.requestedRebalance),
    requestedRebalanceFeeState: prepareAccountCollectionOverlay(required.requestedRebalanceFeeState),
    pendingJClaims: prepareAccountCollectionOverlay(required.pendingJClaims),
    ...optional,
  };
  for (const name of absent) if (optional[name].size === 0) delete state[name];
  const { rebalance } = draft.shadow;
  return {
    ...draft,
    state,
    pendingWithdrawals: prepareAccountCollectionOverlay(draft.pendingWithdrawals),
    shadow: {
      ...draft.shadow,
      rebalance: {
        ...rebalance,
        policy: prepareAccountCollectionOverlay(rebalance.policy),
        submittedAtByToken: prepareAccountCollectionOverlay(rebalance.submittedAtByToken),
      },
    },
  };
};

export const discardAccountStateDraft = ({ draft }: AccountStateDraftOwner): void => {
  for (const name of ACCOUNT_STATE_COLLECTIONS) discardAccountCollectionOverlay(draft.state[name]);
  discardAccountCollectionOverlay(draft.pendingWithdrawals);
  discardAccountCollectionOverlay(draft.shadow.rebalance.policy);
  discardAccountCollectionOverlay(draft.shadow.rebalance.submittedAtByToken);
};

export const isAccountDraftReplica = (account: AccountReplica): account is AccountDraftReplica =>
  isAccountCollectionDraft(account.state.deltas);
