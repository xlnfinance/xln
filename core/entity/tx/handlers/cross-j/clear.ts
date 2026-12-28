import { halt, refuse } from '../../processing/failures';
import { noteOnly, requireDefaultProposer, wakeLocalProposer } from '../../processing/results';
import { deterministicEntityTimestamp } from '../../../../books/swap/cross-j/orderbook';
import {
  CROSS_J_MAX_FILL_RATIO,
  buildCrossJurisdictionPullBinding,
  getCrossJurisdictionCommittedFillAmounts,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
  withCanonicalCrossJurisdictionRouteHash,
  cooperativeCrossJurisdictionSourceSpend,
} from '../../../../extensions/cross-j/index';
import { decodeHashLadderBinary, verifyHashLadderBinary } from '../../../../protocol/htlc/hash-ladder';
import { removeBookOrderById } from '../../../../books/swap/cross-j';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { addMessage } from '../../../frame-events';
import type {
  CrossJurisdictionOpeningRefusal,
  CrossJurisdictionSwapRoute,
} from '../../../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { findAccountKey, normalizeEntityRef } from '../../account-key';
import {
  accountHasCrossPullCloseQueued,
  liveSourceOrderRoute,
} from '../../j-events-htlc/cross-jurisdiction-helpers';
import { isCrossJSourceRevealLate } from '../../../../extensions/cross-j/deadlines';
import {
  awaitsCrossJurisdictionBookRemoval,
  buildCrossJurisdictionBookRemovalOutput,
  buildCrossJurisdictionEntityOutput,
} from '../../j-events-htlc/cross-j-outputs';
import { isSourceRevealUnderway, queueSourceReveal } from '../../j-events-htlc';
import { queueLocalJBatchBroadcast } from '../../j-events-batch';
import { endCrossJurisdictionOpening, openingAccountWork } from './route-lifetime';
import type { EntityTxHandler, EntityTxOf, EntityTxReducerResult } from '../../apply';

type ClearRequest = {
  env: EntityRuntimeContext;
  newState: EntityState;
  route: CrossJurisdictionSwapRoute;
  orderId: string;
  cancelRemainder: boolean;
};

/** Every refusal of a clear is an answer to the person who asked: the history says why nothing moved. */
const ignoreClear = (state: EntityState, orderId: string, reason: string): EntityTxReducerResult =>
  noteOnly(state, `🌉 Cross-j clear ${orderId} ${reason}`);

const markClearRequested = ({ env, newState, route, orderId }: ClearRequest): void => {
  transitionCrossJurisdictionRouteStatus(route, 'clear_requested', deterministicEntityTimestamp(newState, env));
  newState.crossJurisdictionSwaps?.set(orderId, route);
};

const requestClearThroughSourceAccount = (request: ClearRequest, sourceHubId: string): EntityTxReducerResult => {
  const { newState, route, orderId, cancelRemainder } = request;
  const sourceUserId = normalizeEntityRef(route.source.entityId);
  if (normalizeEntityRef(newState.entityId) !== sourceUserId) {
    throw halt('CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED', orderId, newState.entityId, sourceUserId);
  }
  const accountId = findAccountKey(newState, sourceHubId);
  if (!accountId || !liveSourceOrderRoute(newState, accountId, orderId)) {
    return ignoreClear(newState, orderId, 'ignored: no live source pull');
  }
  if (!cancelRemainder && getCrossJurisdictionCommittedFillAmounts(route).fillRatio <= 0) {
    return ignoreClear(newState, orderId, 'ignored: no pending fill');
  }

  // The user cannot address the remote hub diagonally. Committing this request
  // through the bilateral Account lets the source hub close the exact offer.
  markClearRequested(request);
  return {
    ...ignoreClear(newState, orderId, 'queued through source Account'),
    accountTxs: [{ accountId, tx: { type: 'swap_cancel_request', data: { offerId: orderId } } }],
  };
};

const requestPureCancel = (request: ClearRequest, accountId: string | null): EntityTxReducerResult => {
  const { env, newState, route, orderId, cancelRemainder } = request;
  const account = accountId ? newState.accounts.get(accountId) : undefined;
  // An inactive or disputed source Account cannot process off-chain `cross_pull_close`;
  // defer here and let the L1 dispute settle the pull instead of queuing a dead tx.
  if (account && (account.status ?? 'active') !== 'active') {
    return ignoreClear(newState, orderId, `deferred: source Account ${accountId?.slice(-4) ?? ''} is not active`);
  }
  if (!cancelRemainder) return ignoreClear(newState, orderId, 'ignored: no pending fill');
  if (!accountId || !route.sourcePull || !account?.state.pulls?.has(route.sourcePull.pullId)) {
    return ignoreClear(newState, orderId, 'waiting for the source close');
  }
  const close = queuePairedClose(env, newState, route, accountId, '0x');
  addMessage(newState, `🌉 Cross-j clear ${orderId} queued atomic Hub pure-cancel close`);
  return close;
};

const requestFilledRouteReveal = (
  request: ClearRequest,
  accountId: string | null,
  ratio: number,
): EntityTxReducerResult => {
  const { newState, route, orderId } = request;
  const account = accountId ? newState.accounts.get(accountId) : undefined;
  if (!accountId || !account) {
    return noteOnly(newState, `❌ Cross-j clear ${orderId} blocked: no source account with ${route.source.entityId}`);
  }
  const { sourcePull } = route;
  const canRegisterOnChainReveal =
    account.status === 'disputed'
    && Boolean(account.activeDispute)
    && Boolean(sourcePull)
    && !isSourceRevealUnderway(newState, route)
    && !isCrossJSourceRevealLate(account, Math.floor(Number(newState.timestamp) / 1000));
  if ((account.status ?? 'active') !== 'active' && !canRegisterOnChainReveal) {
    return ignoreClear(newState, orderId, `deferred: source Account ${accountId.slice(-4)} is not active`);
  }
  if (!sourcePull || !account.state.pulls?.has(sourcePull.pullId)) {
    return ignoreClear(newState, orderId, 'ignored: source pull already closed');
  }
  if (accountHasCrossPullCloseQueued(account, sourcePull.pullId)) {
    return ignoreClear(newState, orderId, 'ignored: source pull close already queued');
  }
  markClearRequested(request);
  addMessage(newState, `🌉 Cross-j clear ${orderId} awaiting proposer reveal ratio=${ratio}/${CROSS_J_MAX_FILL_RATIO}`);
  return { newState, outputs: wakeLocalProposer(newState), accountTxs: [] };
};

/**
 * The order did not open in the other Entity of this side, which knows it already. A Hub then sends its own half alone,
 * so that the wallet refuses it, the person sees the reason and the Account is free again.
 */
const endOpeningOfSibling = (
  newState: EntityState,
  orderId: string,
  reason: CrossJurisdictionOpeningRefusal,
): EntityTxReducerResult => {
  endCrossJurisdictionOpening(newState, orderId, reason);
  const route = newState.crossJurisdictionSwaps?.get(orderId);
  const work = route?.openingRefusal === undefined ? undefined : openingAccountWork(newState, route);
  return { newState, outputs: [], accountTxs: [], ...(work ? { accountInputWorks: [work] } : {}) };
};

export const handleRequestCrossJurisdictionClearEntityTx: EntityTxHandler<'requestCrossJurisdictionClear'> = (
  newState,
  { data: { orderId, cancelRemainder = false, openingRefusal } },
  env,
  { storageChanges },
) => {
  if (openingRefusal !== undefined) return endOpeningOfSibling(newState, orderId, openingRefusal);
  const routes = newState.crossJurisdictionSwaps;
  const stored = routes && getEntityCollectionValueForWrite(routes, orderId);
  // The command names an order: an unknown one is refused alone.
  if (!stored) throw refuse('CROSS_J_CLEAR_ROUTE_MISSING', orderId);
  // A repeated cancel after the close: nothing left to decide.
  if (isCrossJurisdictionTerminalStatus(stored.status)) {
    return ignoreClear(newState, orderId, `ignored: route ${stored.status}`);
  }
  const sourceHubId = normalizeEntityRef(stored.source.counterpartyEntityId);
  if (normalizeEntityRef(newState.entityId) !== sourceHubId) {
    return requestClearThroughSourceAccount({ env, newState, route: stored, orderId, cancelRemainder }, sourceHubId);
  }

  const route = withCanonicalCrossJurisdictionRouteHash(stored);
  if (!route.sourcePull || !route.targetPull) {
    // Only an open order can be cancelled: an intent has no Pulls and locks no money. Any later status without pulls
    // is corrupted committed state and stays fatal.
    if (route.status === 'intent') throw refuse('CROSS_J_CLEAR_INTENT_UNMATERIALIZED', orderId);
    throw halt('CROSS_J_CLEAR_CORRUPT_ROUTE', ` order=${orderId} pull commitments missing`);
  }
  // The paired close is already queued; a later cancel or fill notice has
  // nothing left to decide.
  if (route.status === 'clearing') return ignoreClear(newState, orderId, 'ignored: close already queued');
  const { fillRatio } = getCrossJurisdictionCommittedFillAmounts(route);
  const accountId = findAccountKey(newState, route.source.entityId);
  if (
    accountId
    && (cancelRemainder || fillRatio > 0)
    && liveSourceOrderRoute(newState, accountId, orderId)
    && awaitsCrossJurisdictionBookRemoval(newState.entityId, route)
  ) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} waits for the book to remove the order`);
    return { newState, outputs: [buildCrossJurisdictionBookRemovalOutput(route)], accountTxs: [] };
  }
  // Only a still-resting local book row has to leave before the reveal.
  if (accountId && removeBookOrderById(newState, `${accountId}:${orderId}`, storageChanges)) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} removed live book order`);
  }
  const request = { env, newState, route, orderId, cancelRemainder };
  return fillRatio <= 0
    ? requestPureCancel(request, accountId)
    : requestFilledRouteReveal(request, accountId, fillRatio);
};

/** The command names a step of the order: a late, repeated or wrong one is refused alone. */
const validateClearMaterialization = (
  state: EntityState,
  type: string,
  { orderId, binary, proposerSignerId }: EntityTxOf<'materializeCrossJurisdictionClear'>['data'],
): { accountId: string; fillRatio: number } => {
  requireDefaultProposer(state, type, 'CROSS_J_CLEAR_MATERIALIZE_PROPOSER_INVALID', proposerSignerId);
  const storedRoute = state.crossJurisdictionSwaps?.get(orderId);
  if (!storedRoute) throw refuse('CROSS_J_CLEAR_ROUTE_MISSING', orderId);
  if (storedRoute.status !== 'clear_requested') throw refuse('CROSS_J_CLEAR_MATERIALIZE_INTENT_MISSING', orderId);
  const route = withCanonicalCrossJurisdictionRouteHash(storedRoute);
  if (!route.sourcePull || !route.targetPull) {
    throw halt('CROSS_J_CLEAR_MATERIALIZE_PULLS_MISSING', orderId);
  }
  if (normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(state.entityId)) {
    throw refuse('CROSS_J_CLEAR_MATERIALIZE_SOURCE_HUB_MISMATCH', orderId);
  }
  const { fillRatio } = getCrossJurisdictionCommittedFillAmounts(route);
  if (fillRatio <= 0) throw refuse('CROSS_J_CLEAR_MATERIALIZE_FILL_MISSING', orderId);
  let decodedRatio: number;
  try {
    decodedRatio = verifyHashLadderBinary(route.sourcePull, binary).fillRatio;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw refuse('CROSS_J_CLEAR_MATERIALIZE_BINARY_INVALID', orderId, detail);
  }
  if (decodedRatio !== fillRatio) {
    throw refuse('CROSS_J_CLEAR_MATERIALIZE_RATIO_MISMATCH', orderId, decodedRatio, fillRatio);
  }
  const accountId = findAccountKey(state, route.source.entityId);
  const account = accountId ? state.accounts.get(accountId) : undefined;
  if (!accountId || !account?.state.pulls?.has(route.sourcePull.pullId)) {
    throw refuse('CROSS_J_CLEAR_MATERIALIZE_SOURCE_PULL_MISSING', orderId);
  }
  if (accountHasCrossPullCloseQueued(account, route.sourcePull.pullId)) {
    throw refuse('CROSS_J_CLEAR_MATERIALIZE_ALREADY_QUEUED', orderId);
  }
  return { accountId, fillRatio };
};

/**
 * Close both legs with one ladder opening: the Source leg on our own Account, the Target leg through the Target Hub.
 * Both proposals leave in one Runtime frame, and the user commits the two closes together or neither.
 */
const queuePairedClose = (
  env: EntityRuntimeContext,
  newState: EntityState,
  route: CrossJurisdictionSwapRoute,
  accountId: string,
  binary: string,
): EntityTxReducerResult => {
  const { sourcePull, orderId } = route;
  if (!sourcePull) throw halt('CROSS_J_CLEAR_PULLS_MISSING', orderId);
  transitionCrossJurisdictionRouteStatus(route, 'clearing', deterministicEntityTimestamp(newState, env));
  newState.crossJurisdictionSwaps?.set(orderId, route);
  const committed = getCrossJurisdictionCommittedFillAmounts(route);
  const executionAmount = cooperativeCrossJurisdictionSourceSpend(
    route,
    committed.filledSourceAmount,
    committed.filledTargetAmount,
  );
  return {
    newState,
    outputs: [
      buildCrossJurisdictionEntityOutput(route.target.entityId, route.targetHubSignerId, [
        { type: 'crossPullClose', data: { orderId, binary } },
      ]),
      ...wakeLocalProposer(newState),
    ],
    accountTxs: [{
      accountId,
      tx: {
        type: 'cross_pull_close',
        data: {
          pullId: sourcePull.pullId,
          crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
          binary,
          ...(executionAmount !== undefined ? { executionAmount } : {}),
        },
      },
    }],
  };
};

/**
 * Apply only proposer-authored public reveal bytes. The private ladder seed is
 * deliberately absent from deterministic replay; every validator verifies the
 * exact binary against the already-committed source pull hashes.
 */
export const handleMaterializeCrossJurisdictionClearEntityTx: EntityTxHandler<'materializeCrossJurisdictionClear'> = (
  newState,
  { type, data },
  env,
) => {
  const { orderId, binary } = data;
  const { accountId, fillRatio } = validateClearMaterialization(newState, type, data);
  const account = newState.accounts.get(accountId);
  // Only a chain can use the reveal of an Account that is no longer active.
  if (account && (account.status ?? 'active') !== 'active') {
    const accountTail = accountId.slice(-4);
    if (account.status !== 'disputed' || !account.activeDispute) {
      return ignoreClear(newState, orderId, `deferred: source Account ${accountTail} is not active`);
    }
    const outputs: EntityInput[] = [];
    const queued = queueSourceReveal(newState, orderId, decodeHashLadderBinary(binary));
    if (queued === 'queued') queueLocalJBatchBroadcast(newState, outputs);
    addMessage(newState, `🌉 Cross-j clear ${orderId} on-chain source reveal ${queued} for disputed Account ${accountTail}`);
    return { newState, outputs };
  }
  const routes = newState.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, orderId);
  if (!route) throw halt('CROSS_J_CLEAR_MATERIALIZE_ROUTE_FORK_MISSING', orderId);
  const close = queuePairedClose(env, newState, route, accountId, binary);
  addMessage(
    newState,
    `🌉 Cross-j clear ${orderId} queued atomic Hub source+target close ratio=${fillRatio}/${CROSS_J_MAX_FILL_RATIO}`,
  );
  return close;
};
