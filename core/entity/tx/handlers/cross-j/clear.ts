import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import { haltRuntimeFailure, rejectFailure } from "../../../../protocol/errors/failure-taxonomy";

import { deterministicEntityTimestamp } from '../../../../books/swap/cross-j/orderbook';
import {
  CROSS_J_MAX_FILL_RATIO,
  buildCrossJurisdictionPullBinding,
  crossJurisdictionLegPull,
  getCrossJurisdictionCommittedFillAmounts,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
  withCanonicalCrossJurisdictionRouteHash,
  cooperativeCrossJurisdictionSourceSpend,
} from '../../../../extensions/cross-j/index';
import { crossJurisdictionRouteEdge } from '../../../../extensions/cross-j/boundary';
import { crossJurisdictionBookOwnerRef } from '../../../../extensions/cross-j/market';
import { decodeHashLadderBinary, verifyHashLadderBinary } from '../../../../protocol/htlc/hash-ladder';
import { removeBookOrderById, removeCrossJurisdictionBookOrder } from '../../../../books/swap/cross-j';
import { prepareEntityTxState } from '../../../state-clone';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { addMessage } from '../../../frame-events';
import type {
  CrossJurisdictionOpeningRefusal,
  CrossJurisdictionSwapRoute,
} from '../../../../types/cross-jurisdiction';
import type { EntityAccountInputWork } from '../../../consensus/account/canonical-worklist';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeOverlayRecord } from '../../../../types/account';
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
  buildCrossJurisdictionFillNoticeOutput,
} from '../../j-events-htlc/cross-j-outputs';
import { isSourceRevealUnderway, queueSourceReveal } from '../../j-events-htlc';
import { queueLocalJBatchBroadcast } from '../../j-events-batch';
import { endCrossJurisdictionOpening, openingAccountWork } from './route-lifetime';
import type { AccountTxTarget } from '../account';

type CrossJurisdictionClearTx = Extract<EntityTx, { type: 'requestCrossJurisdictionClear' }>;
type CrossJurisdictionClearMaterializationTx = Extract<EntityTx, { type: 'materializeCrossJurisdictionClear' }>;

type CrossJurisdictionClearResult = {
  newState: EntityState;
  outputs: EntityInput[];
  accountTxs?: AccountTxTarget[];
  accountInputWorks?: readonly EntityAccountInputWork[];
};

const cancelOrderbookOfferIfPresent = (
  state: EntityState,
  accountId: string,
  offerId: string,
  storageChanges: RuntimeOverlayRecord[],
): boolean => removeBookOrderById(state, `${accountId}:${offerId}`, storageChanges);

type ClearContext = {
  env: EntityRuntimeContext;
  entityState: EntityState;
  newState: EntityState;
  outputs: EntityInput[];
  accountTxs: AccountTxTarget[];
  orderId: string;
  cancelRemainder: boolean;
};

const requestClearThroughSourceAccount = (
  context: ClearContext,
  route: CrossJurisdictionSwapRoute,
): CrossJurisdictionClearResult | undefined => {
  const { env, newState, outputs, accountTxs, orderId, cancelRemainder } = context;
  const sourceHubId = normalizeEntityRef(route.source.counterpartyEntityId);
  if (normalizeEntityRef(newState.entityId) === sourceHubId) return undefined;

  const sourceUserId = normalizeEntityRef(route.source.entityId);
  if (normalizeEntityRef(newState.entityId) !== sourceUserId) {
    throw rejectFailure("CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED", `CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED:${orderId}:${newState.entityId}:${sourceUserId}`);
  }
  if (route.status === 'clearing') {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: close already queued`);
    return { newState, outputs, accountTxs };
  }
  if (route.status === 'intent' || route.status === 'target_prepared') {
    throw rejectFailure('CROSS_J_CLEAR_INTENT_UNMATERIALIZED', `CROSS_J_CLEAR_INTENT_UNMATERIALIZED:${orderId}`);
  }
  const sourceAccountId = findAccountKey(newState, sourceHubId);
  const sourceAccount = sourceAccountId ? newState.accounts.get(sourceAccountId) : undefined;
  if (!sourceAccountId || !sourceAccount || !liveSourceOrderRoute(newState, sourceAccountId, orderId)) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: no live source pull`);
    return { newState, outputs, accountTxs };
  }
  if (!cancelRemainder && getCrossJurisdictionCommittedFillAmounts(route).fillRatio <= 0) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: no pending fill`);
    return { newState, outputs, accountTxs };
  }
  const alreadyQueued = [
    ...(sourceAccount.pendingFrame?.accountTxs ?? []),
    ...sourceAccount.mempool,
    ...(env.accountAuthorityEntityStage?.stagedAccountTxs(sourceAccountId) ?? []),
  ].some(tx => tx.type === 'swap_cancel_request' && tx.data.offerId === orderId);
  if (alreadyQueued) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: cancel already queued`);
    return { newState, outputs, accountTxs };
  }

  // The user cannot address the remote hub diagonally. Committing this request
  // through the bilateral Account lets the source hub close the exact offer.
  accountTxs.push({
    accountId: sourceAccountId,
    tx: { type: 'swap_cancel_request', data: { offerId: orderId } },
  });
  const requestedAt = deterministicEntityTimestamp(newState, env);
  transitionCrossJurisdictionRouteStatus(route, 'clear_requested', requestedAt);
  newState.crossJurisdictionSwaps?.set(orderId, route);
  addMessage(newState, `🌉 Cross-j clear ${orderId} queued through source Account`);
  return { newState, outputs, accountTxs };
};

const requestPureCancel = (
  context: ClearContext,
  route: CrossJurisdictionSwapRoute,
  accountId: string | null,
): CrossJurisdictionClearResult => {
  const { env, newState, outputs, accountTxs, orderId, cancelRemainder } = context;
  const account = accountId ? newState.accounts.get(accountId) : undefined;
  // An inactive or disputed source Account cannot process off-chain `cross_pull_close`;
  // defer here and let the L1 dispute settle the pull instead of queuing a dead tx.
  if (account && (account.status ?? 'active') !== 'active') {
    addMessage(newState, `🌉 Cross-j clear ${orderId} deferred: source Account ${accountId?.slice(-4) ?? ''} is not active`);
    return { newState, outputs, accountTxs };
  }
  if (!cancelRemainder) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: no pending fill`);
    return { newState, outputs, accountTxs };
  }
  const sourcePull = route.sourcePull;
  if (!accountId || !sourcePull || !account?.state.pulls?.has(sourcePull.pullId)) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} waiting for the source close`);
    return { newState, outputs, accountTxs };
  }
  accountTxs.push(...queuePairedClose(env, newState, outputs, route, accountId, '0x'));
  addMessage(newState, `🌉 Cross-j clear ${orderId} queued atomic Hub pure-cancel close`);
  return { newState, outputs, accountTxs };
};

const requestFilledRouteReveal = (
  context: ClearContext,
  route: CrossJurisdictionSwapRoute,
  accountId: string | null,
  ratio: number,
): CrossJurisdictionClearResult => {
  const { env, entityState, newState, outputs, accountTxs, orderId } = context;
  const account = accountId ? newState.accounts.get(accountId) : undefined;
  if (!accountId || !account) {
    addMessage(newState, `❌ Cross-j clear ${orderId} blocked: no source account with ${route.source.entityId}`);
    return { newState, outputs, accountTxs };
  }
  const sourcePull = route.sourcePull;
  const canRegisterOnChainReveal =
    account.status === 'disputed'
    && Boolean(account.activeDispute)
    && Boolean(sourcePull)
    && !isSourceRevealUnderway(newState, route)
    && !isCrossJSourceRevealLate(account, Math.floor(Number(newState.timestamp) / 1000));
  if ((account.status ?? 'active') !== 'active' && !canRegisterOnChainReveal) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} deferred: source Account ${accountId.slice(-4)} is not active`);
    return { newState, outputs, accountTxs };
  }
  if (!sourcePull || !account.state.pulls?.has(sourcePull.pullId)) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: source pull already closed`);
    return { newState, outputs, accountTxs };
  }
  if (accountHasCrossPullCloseQueued(account, sourcePull.pullId)) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: source pull close already queued`);
    return { newState, outputs, accountTxs };
  }

  const requestedAt = deterministicEntityTimestamp(newState, env);
  transitionCrossJurisdictionRouteStatus(route, 'clear_requested', requestedAt);
  newState.crossJurisdictionSwaps?.set(orderId, route);
  const firstValidator = entityState.config.validators[0];
  if (firstValidator) outputs.push({ entityId: newState.entityId, signerId: firstValidator, entityTxs: [] });
  addMessage(newState, `🌉 Cross-j clear ${orderId} awaiting proposer reveal ratio=${ratio}/${CROSS_J_MAX_FILL_RATIO}`);
  return { newState, outputs, accountTxs };
};

/**
 * The order did not open in the other Entity of this side, which knows it already. A Hub then sends its own half alone,
 * so that the wallet refuses it, the person sees the reason and the Account is free again.
 */
const endOpeningOfSibling = (
  state: EntityState,
  orderId: string,
  reason: CrossJurisdictionOpeningRefusal,
  storageChanges: RuntimeOverlayRecord[],
): CrossJurisdictionClearResult => {
  endCrossJurisdictionOpening(state, orderId, reason, undefined, storageChanges);
  const existing = state.crossJurisdictionSwaps?.get(orderId);
  const outputs: EntityInput[] = [];
  const accountTxs: AccountTxTarget[] = [];
  // Handle pair-breaking wallet race: sibling refused the opening after this Hub already committed its Pull.
  if (existing && existing.openingRefusal === undefined && !isCrossJurisdictionTerminalStatus(existing.status)) {
    const edge = crossJurisdictionRouteEdge(existing, state.entityId);
    if (edge?.isHub) {
      const routes = state.crossJurisdictionSwaps!;
      const writable = getEntityCollectionValueForWrite(routes, orderId);
      if (writable) {
        removeCrossJurisdictionBookOrder(state, writable, storageChanges);
        const leg: 'source' | 'target' =
          normalizeEntityRef(state.entityId) === normalizeEntityRef(writable.source.counterpartyEntityId)
            ? 'source'
            : 'target';
        const { fillRatio } = getCrossJurisdictionCommittedFillAmounts(writable);
        const hasFill = (writable.fillSeq ?? 0) > 0 || fillRatio > 0;
        if (hasFill || writable.status === 'clear_requested' || writable.status === 'clearing') {
          // Never cancel or zero-close a filled or already-clearing route on either leg.
          // If the Source Account is already disputed inside its reveal window, wait for any
          // remote Target book-owner removal before transitioning to clear_requested so
          // on-chain queueSourceReveal never discloses a non-final ratio while the book trades.
          if (leg === 'source' && hasFill && (writable.status === 'resting' || writable.status === 'partially_filled')) {
            const sourceAccountId = findAccountKey(state, edge.partner);
            const sourceAccount = sourceAccountId ? state.accounts.get(sourceAccountId) : undefined;
            const canRevealOnChain =
              fillRatio > 0
              && sourceAccount?.status === 'disputed'
              && Boolean(sourceAccount.activeDispute)
              && Boolean(writable.sourcePull && sourceAccount.state.pulls?.has(writable.sourcePull.pullId))
              && !isSourceRevealUnderway(state, writable)
              && !isCrossJSourceRevealLate(sourceAccount, Math.floor(Number(state.timestamp) / 1000));
            if (canRevealOnChain) {
              if (awaitsCrossJurisdictionBookRemoval(state.entityId, writable)) {
                outputs.push(buildCrossJurisdictionBookRemovalOutput(writable));
              } else {
                transitionCrossJurisdictionRouteStatus(writable, 'clear_requested', state.timestamp);
                const firstValidator = state.config.validators[0];
                if (firstValidator) outputs.push({ entityId: state.entityId, signerId: firstValidator, entityTxs: [] });
              }
            }
          }
          addMessage(state, `🌉 Cross-j opening refusal ${orderId}: preserved ${leg} leg state (${writable.status})`);
        } else {
          transitionCrossJurisdictionRouteStatus(writable, 'cancelled', state.timestamp);
          writable.openingRefusal = reason;
          const accountId = findAccountKey(state, edge.partner);
          const account = accountId ? state.accounts.get(accountId) : undefined;
          const pull = crossJurisdictionLegPull(writable, leg);
          if (
            accountId
            && account
            && (account.status ?? 'active') === 'active'
            && pull
            && account.state.pulls?.has(pull.pullId)
            && !accountHasCrossPullCloseQueued(account, pull.pullId)
          ) {
            accountTxs.push({
              accountId,
              tx: {
                type: 'cross_pull_close',
                data: {
                  pullId: pull.pullId,
                  crossJurisdiction: buildCrossJurisdictionPullBinding(writable, leg),
                  binary: '0x',
                },
              },
            });
          }
          if (leg === 'target' && crossJurisdictionBookOwnerRef(writable) === normalizeEntityRef(state.entityId)) {
            outputs.push(buildCrossJurisdictionFillNoticeOutput(writable, true));
          }
          addMessage(state, `🌉 Cross-j opening refusal ${orderId}: cancelled committed ${leg} leg (${reason})`);
        }
      }
    }
  }
  const route = state.crossJurisdictionSwaps?.get(orderId);
  const work = route?.openingRefusal === undefined ? undefined : openingAccountWork(state, route);
  return {
    newState: state,
    outputs,
    ...(accountTxs.length > 0 ? { accountTxs } : {}),
    ...(work ? { accountInputWorks: [work] } : {}),
  };
};

export const handleRequestCrossJurisdictionClearEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: CrossJurisdictionClearTx,
  storageChanges: RuntimeOverlayRecord[] = [],
  mutableFrameState = false,
  authorizedRuntimeOutput?: boolean,
): CrossJurisdictionClearResult => {
  const { orderId, cancelRemainder = false, openingRefusal } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  if (openingRefusal !== undefined) {
    if (authorizedRuntimeOutput !== true) {
      throw rejectFailure(
        'CROSS_J_OPENING_REFUSAL_RUNTIME_OUTPUT_REQUIRED',
        `CROSS_J_OPENING_REFUSAL_RUNTIME_OUTPUT_REQUIRED:${orderId}`,
      );
    }
    return endOpeningOfSibling(newState, orderId, openingRefusal, storageChanges);
  }
  const outputs: EntityInput[] = [];
  const accountTxs: AccountTxTarget[] = [];
  const routes = newState.crossJurisdictionSwaps;
  let route = routes
    ? getEntityCollectionValueForWrite(routes, orderId)
    : undefined;
  // The command names an order: an unknown one is refused alone.
  if (!routes || !route) {
    throw rejectFailure('CROSS_J_CLEAR_ROUTE_MISSING', `CROSS_J_CLEAR_ROUTE_MISSING:${orderId}`);
  }
  if (isCrossJurisdictionTerminalStatus(route.status)) {
    // A repeated cancel after the close: nothing left to decide.
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: route ${route.status}`);
    return { newState, outputs, accountTxs };
  }

  const context = { env, entityState, newState, outputs, accountTxs, orderId, cancelRemainder };
  const sourceUserResult = requestClearThroughSourceAccount(context, route);
  if (sourceUserResult) return sourceUserResult;

  const canonicalRoute: CrossJurisdictionSwapRoute = withCanonicalCrossJurisdictionRouteHash(route);
  if (!canonicalRoute.sourcePull || !canonicalRoute.targetPull) {
    // Only an open order can be cancelled: an intent has no Pulls and locks no money. Any later status without pulls
    // is corrupted committed state and stays fatal.
    if (canonicalRoute.status === 'intent') {
      throw rejectFailure('CROSS_J_CLEAR_INTENT_UNMATERIALIZED', `CROSS_J_CLEAR_INTENT_UNMATERIALIZED:${orderId}`);
    }
    throw haltRuntimeFailure("CROSS_J_CLEAR_CORRUPT_ROUTE", `CROSS_J_CLEAR_CORRUPT_ROUTE: order=${orderId} pull commitments missing`);
  }

  if (canonicalRoute.status === 'clearing') {
    // The paired close is already queued; a later cancel or fill notice has
    // nothing left to decide.
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: close already queued`);
    return { newState, outputs, accountTxs };
  }
  const committedFill = getCrossJurisdictionCommittedFillAmounts(canonicalRoute);
  const ratio = committedFill.fillRatio;
  const accountId = findAccountKey(newState, canonicalRoute.source.entityId);
  if (
    accountId
    && (cancelRemainder || ratio > 0)
    && liveSourceOrderRoute(newState, accountId, orderId)
    && awaitsCrossJurisdictionBookRemoval(newState.entityId, canonicalRoute)
  ) {
    outputs.push(buildCrossJurisdictionBookRemovalOutput(canonicalRoute));
    addMessage(newState, `🌉 Cross-j clear ${orderId} waits for the book to remove the order`);
    return { newState, outputs, accountTxs };
  }
  // Only a still-resting local book row has to leave before the reveal.
  if (accountId && cancelOrderbookOfferIfPresent(newState, accountId, orderId, storageChanges)) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} removed live book order`);
  }
  if (ratio <= 0) return requestPureCancel(context, canonicalRoute, accountId);
  return requestFilledRouteReveal(context, canonicalRoute, accountId, ratio);
};

/** The command names a step of the order: a late, repeated or wrong one is refused alone. */
const validateClearMaterialization = (
  state: EntityState,
  entityTx: CrossJurisdictionClearMaterializationTx,
): Readonly<{
  accountId: string;
  fillRatio: number;
}> => {
  const { orderId, binary } = entityTx.data;
  const expectedProposer = normalizeEntityRef(state.config.validators[0] || '');
  const claimedProposer = normalizeEntityRef(entityTx.data.proposerSignerId);
  if (!expectedProposer || claimedProposer !== expectedProposer) {
    throw new MalformedEntityFrameInputError('materializeCrossJurisdictionClear', `CROSS_J_CLEAR_MATERIALIZE_PROPOSER_INVALID:${claimedProposer || 'missing'}:${expectedProposer || 'missing'}`);
  }
  const storedRoute = state.crossJurisdictionSwaps?.get(orderId);
  if (!storedRoute) throw rejectFailure('CROSS_J_CLEAR_ROUTE_MISSING', `CROSS_J_CLEAR_ROUTE_MISSING:${orderId}`);
  if (storedRoute.status !== 'clear_requested') {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_INTENT_MISSING", `CROSS_J_CLEAR_MATERIALIZE_INTENT_MISSING:${orderId}`);
  }
  const route = withCanonicalCrossJurisdictionRouteHash(storedRoute);
  if (!route.sourcePull || !route.targetPull) {
    throw haltRuntimeFailure("CROSS_J_CLEAR_MATERIALIZE_PULLS_MISSING", `CROSS_J_CLEAR_MATERIALIZE_PULLS_MISSING:${orderId}`);
  }
  if (normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(state.entityId)) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_SOURCE_HUB_MISMATCH", `CROSS_J_CLEAR_MATERIALIZE_SOURCE_HUB_MISMATCH:${orderId}`);
  }
  const { fillRatio } = getCrossJurisdictionCommittedFillAmounts(route);
  if (fillRatio <= 0) throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_FILL_MISSING", `CROSS_J_CLEAR_MATERIALIZE_FILL_MISSING:${orderId}`);
  let decodedRatio: number;
  try {
    decodedRatio = verifyHashLadderBinary(route.sourcePull, binary).fillRatio;
  } catch (error) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_BINARY_INVALID", `CROSS_J_CLEAR_MATERIALIZE_BINARY_INVALID:${orderId}:` +
        `${error instanceof Error ? error.message : String(error)}`);
  }
  if (decodedRatio !== fillRatio) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_RATIO_MISMATCH", `CROSS_J_CLEAR_MATERIALIZE_RATIO_MISMATCH:${orderId}:${decodedRatio}:${fillRatio}`);
  }
  const accountId = findAccountKey(state, route.source.entityId);
  const account = accountId ? state.accounts.get(accountId) : undefined;
  if (!accountId || !account?.state.pulls?.has(route.sourcePull.pullId)) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_SOURCE_PULL_MISSING", `CROSS_J_CLEAR_MATERIALIZE_SOURCE_PULL_MISSING:${orderId}`);
  }
  if (
    account.status === 'dispute_preparing'
    || (
      account.status === 'disputed'
      && Boolean(account.activeDispute)
      && isCrossJSourceRevealLate(account, Math.floor(Number(state.timestamp) / 1000))
    )
  ) {
    throw rejectFailure(
      'CROSS_J_CLEAR_MATERIALIZE_ACCOUNT_NOT_REVEALABLE',
      `CROSS_J_CLEAR_MATERIALIZE_ACCOUNT_NOT_REVEALABLE:${orderId}:${account.status}`,
    );
  }
  if (accountHasCrossPullCloseQueued(account, route.sourcePull.pullId)) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_ALREADY_QUEUED", `CROSS_J_CLEAR_MATERIALIZE_ALREADY_QUEUED:${orderId}`);
  }
  return { accountId, fillRatio };
};

/**
 * Close both legs with one ladder opening: the Source leg on our own Account, the Target leg through the Target Hub.
 * Both proposals leave in one Runtime frame, and the user commits the two closes together or neither.
 */
const queuePairedClose = (
  env: EntityRuntimeContext,
  state: EntityState,
  outputs: EntityInput[],
  route: CrossJurisdictionSwapRoute,
  accountId: string,
  binary: string,
): AccountTxTarget[] => {
  const { sourcePull } = route;
  if (!sourcePull) {
    throw haltRuntimeFailure('CROSS_J_CLEAR_PULLS_MISSING', `CROSS_J_CLEAR_PULLS_MISSING:${route.orderId}`);
  }
  transitionCrossJurisdictionRouteStatus(route, 'clearing', deterministicEntityTimestamp(state, env));
  state.crossJurisdictionSwaps?.set(route.orderId, route);
  outputs.push(buildCrossJurisdictionEntityOutput(route.target.entityId, route.targetHubSignerId, [{
    type: 'crossPullClose',
    data: { orderId: route.orderId, binary },
  }]));
  const signerId = state.config.validators[0];
  if (signerId) outputs.push({ entityId: state.entityId, signerId, entityTxs: [] });
  const committed = getCrossJurisdictionCommittedFillAmounts(route);
  const executionAmount = cooperativeCrossJurisdictionSourceSpend(
    route,
    committed.filledSourceAmount,
    committed.filledTargetAmount,
  );
  return [{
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
  }];
};

/**
 * Apply only proposer-authored public reveal bytes. The private ladder seed is
 * deliberately absent from deterministic replay; every validator verifies the
 * exact binary against the already-committed source pull hashes.
 */
export const handleMaterializeCrossJurisdictionClearEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: CrossJurisdictionClearMaterializationTx,
  mutableFrameState = false,
): CrossJurisdictionClearResult => {
  const { orderId, binary } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const { accountId, fillRatio } = validateClearMaterialization(newState, entityTx);
  const account = newState.accounts.get(accountId);
  // Only a chain can use the reveal of an Account that is no longer active.
  if (account && (account.status ?? 'active') !== 'active') {
    const accountTail = accountId.slice(-4);
    if (account.status === 'disputed' && account.activeDispute) {
      const queued = queueSourceReveal(newState, orderId, decodeHashLadderBinary(binary));
      if (queued === 'queued') queueLocalJBatchBroadcast(newState, outputs);
      addMessage(newState, `🌉 Cross-j clear ${orderId} on-chain source reveal ${queued} for disputed Account ${accountTail}`);
    } else {
      addMessage(newState, `🌉 Cross-j clear ${orderId} deferred: source Account ${accountTail} is not active`);
    }
    return { newState, outputs, accountTxs: [] };
  }
  const routes = newState.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, orderId);
  if (!route) {
    throw haltRuntimeFailure(
      'CROSS_J_CLEAR_MATERIALIZE_ROUTE_FORK_MISSING',
      `CROSS_J_CLEAR_MATERIALIZE_ROUTE_FORK_MISSING:${orderId}`,
    );
  }
  const accountTxs = queuePairedClose(env, newState, outputs, route, accountId, binary);
  addMessage(
    newState,
    `🌉 Cross-j clear ${orderId} queued atomic Hub source+target close ratio=${fillRatio}/${CROSS_J_MAX_FILL_RATIO}`,
  );
  return { newState, outputs, accountTxs };
};
