import type { EntityState, PaybookEntry } from './types';
import { cloneCrossJurisdictionRoute } from '../extensions/cross-j';
import { cloneIsolatedProtocolValue } from '../protocol/state/isolated-value-clone';
import {
  commitEntityAccountCandidate,
  commitEntityOrderbookCandidate,
  createEntityOrderbookCandidate,
} from './state/candidate-map';
import {
  EntityAccountCandidateMap,
  PersistentEntityAccountMap,
} from './state/persistent-account-map';
import {
  EntityCollectionCandidateMap,
} from './state/persistent-collection-map';
import type { ScheduledHook } from './scheduler/types';

const forkPaybookEntry = (entry: PaybookEntry): PaybookEntry => ({ ...entry });

const forkScheduledHook = <Hook extends ScheduledHook>(hook: Hook): Hook => ({
  ...hook,
  data: { ...hook.data },
});

/**
 * Entity frame replay already owns an isolated candidate. Standalone callers
 * get the same Account/Book overlay candidate, never a full Entity clone.
 * Propose/validate mutate this overlay; commitEntityFrameCandidateState folds
 * dirty Patricia roots into the live EntityState object.
 */
export const prepareEntityTxState = (
  state: EntityState,
  mutableFrameState = false,
): EntityState =>
  mutableFrameState ? state : createEntityFrameCandidateState(state);

/**
 * Begin the Entity-frame overlay. Rejection drops this object.
 *
 * Accounts, Books, HTLC routes and cross-j indexes can contain millions of
 * leaves, so they become dirty Patricia candidates. What remains is a shell of
 * fixed records and bounded control queues; copying it provides rollback without
 * traversing the financial graph or hiding writes behind Proxy state.
 */
export const createEntityFrameCandidateState = (
  source: EntityState,
): EntityState => {
  const {
    accounts,
    orderbookExt,
    paybook,
    crontabState,
    crossJurisdictionSwaps,
    crossJurisdictionAuthorizations,
    deferredAccountProposals,
    settlementContinuations,
    jBatchState,
    lending,
    ...boundedShell
  } = source;
  const accountBase = accounts instanceof EntityAccountCandidateMap ? accounts.snapshotCandidate() : accounts;
  if (!(accountBase instanceof PersistentEntityAccountMap)) {
    throw new Error('ENTITY_FRAME_CANDIDATE_ACCOUNTS_INVALID');
  }
  return {
    ...structuredClone(boundedShell),
    ...(jBatchState && { jBatchState: cloneIsolatedProtocolValue(jBatchState, 'ENTITY_FRAME_SHELL') }),
    ...(lending && { lending: cloneIsolatedProtocolValue(lending, 'ENTITY_FRAME_SHELL') }),
    accounts: new EntityAccountCandidateMap(accountBase),
    paybook: {
      entries: new EntityCollectionCandidateMap(paybook.entries, forkPaybookEntry, 'paybookHashlock'),
      feesEarned: paybook.feesEarned,
    },
    ...(orderbookExt && { orderbookExt: createEntityOrderbookCandidate(orderbookExt) }),
    ...(crontabState && {
      crontabState: {
        tasks: cloneIsolatedProtocolValue(crontabState.tasks, 'ENTITY_FRAME_SHELL'),
        hooks: new EntityCollectionCandidateMap<ScheduledHook>(crontabState.hooks, forkScheduledHook),
      },
    }),
    ...(deferredAccountProposals && {
      deferredAccountProposals: new EntityCollectionCandidateMap(deferredAccountProposals, value => value),
    }),
    ...(settlementContinuations && {
      settlementContinuations: new EntityCollectionCandidateMap(settlementContinuations, continuation => ({
        ...continuation,
        actions: continuation.actions.map(action => ({ ...action })),
      })),
    }),
    ...(crossJurisdictionSwaps && {
      crossJurisdictionSwaps: new EntityCollectionCandidateMap(crossJurisdictionSwaps, cloneCrossJurisdictionRoute),
    }),
    ...(crossJurisdictionAuthorizations && {
      crossJurisdictionAuthorizations:
        new EntityCollectionCandidateMap(crossJurisdictionAuthorizations, cloneCrossJurisdictionRoute),
    }),
  };
};

const sealCollection = <Value>(collection: Map<string, Value>): Map<string, Value> =>
  collection instanceof EntityCollectionCandidateMap ? collection.sealCandidate() : collection;

/** Fold the Entity overlay into this same state object. Hash stays lazy until state-root. */
export const commitEntityFrameCandidateState = (state: EntityState): EntityState => {
  state.accounts = commitEntityAccountCandidate(state.accounts);
  if (state.orderbookExt) {
    state.orderbookExt = commitEntityOrderbookCandidate(state.orderbookExt);
  }
  state.paybook.entries = sealCollection(state.paybook.entries);
  if (state.crontabState) state.crontabState.hooks = sealCollection(state.crontabState.hooks);
  if (state.deferredAccountProposals) state.deferredAccountProposals = sealCollection(state.deferredAccountProposals);
  if (state.settlementContinuations) state.settlementContinuations = sealCollection(state.settlementContinuations);
  if (state.crossJurisdictionSwaps) state.crossJurisdictionSwaps = sealCollection(state.crossJurisdictionSwaps);
  if (state.crossJurisdictionAuthorizations) {
    state.crossJurisdictionAuthorizations = sealCollection(state.crossJurisdictionAuthorizations);
  }
  return state;
};
