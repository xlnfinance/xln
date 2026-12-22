import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import { haltRuntimeFailure, rejectFailure } from "../../../../protocol/errors/failure-taxonomy";

import { deterministicEntityTimestamp } from '../../../../books/swap/cross-j/orderbook';
import {
  CROSS_J_MAX_FILL_RATIO,
  buildCrossJurisdictionCloseProof,
  cloneCrossJurisdictionRoute,
  getCrossJurisdictionCommittedFillAmounts,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
  withCanonicalCrossJurisdictionRouteHash,
  cloneCrossJurisdictionCloseProof,
  cooperativeCrossJurisdictionSourceSpend,
} from '../../../../extensions/cross-j/index';
import { decodeHashLadderBinary, verifyHashLadderBinary } from '../../../../protocol/htlc/hash-ladder';
import { removeBookOrderById } from '../../../../books/swap/cross-j';
import { prepareEntityTxState } from '../../../state-clone';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { addMessage } from '../../../frame-events';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import { findAccountKey, normalizeEntityRef } from '../../account-key';
import {
  accountHasCrossPullCloseQueued,
  findCrossJurisdictionOfferRoute,
} from '../../j-events-htlc/cross-jurisdiction-helpers';
import { crossJSourceClaimAt } from '../../../../extensions/cross-j/deadlines';
import {
  awaitsCrossJurisdictionBookRemoval,
  buildCrossJurisdictionBookRemovalOutput,
  pushCrossJurisdictionEntityOutput,
} from '../../j-events-htlc/cross-j-outputs';
import { queueHashLadderRevealRegistration } from '../../j-events-htlc';
import { queueLocalJBatchBroadcast } from '../../j-events-batch';
import type { AccountTxTarget } from '../account';

type CrossJurisdictionClearTx = Extract<EntityTx, { type: 'requestCrossJurisdictionClear' }>;
type CrossJurisdictionClearMaterializationTx = Extract<EntityTx, { type: 'materializeCrossJurisdictionClear' }>;

type CrossJurisdictionClearResult = {
  newState: EntityState;
  outputs: EntityInput[];
  accountTxs?: AccountTxTarget[];
};


const cancelOrderbookOfferIfPresent = (
  state: EntityState,
  accountId: string,
  offerId: string,
  storageChanges: RuntimeOverlayRecord[],
): boolean => removeBookOrderById(state, `${accountId}:${offerId}`, storageChanges);

const closeProofMatches = (
  left: CrossJurisdictionClearMaterializationTx['data']['proof'],
  right: CrossJurisdictionClearMaterializationTx['data']['proof'],
): boolean => left.orderId === right.orderId &&
  left.routeHash.toLowerCase() === right.routeHash.toLowerCase() &&
  left.sourcePullId === right.sourcePullId &&
  left.targetPullId === right.targetPullId &&
  left.fillRatio === right.fillRatio &&
  left.cumulativeSourceAmount === right.cumulativeSourceAmount &&
  left.cumulativeTargetAmount === right.cumulativeTargetAmount &&
  left.binaryHash.toLowerCase() === right.binaryHash.toLowerCase() &&
  left.closeMode === right.closeMode;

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
    throw haltRuntimeFailure("CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED", `CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED:${orderId}:${newState.entityId}:${sourceUserId}`);
  }
  const sourceAccountId = findAccountKey(newState, sourceHubId);
  const sourceAccount = sourceAccountId ? newState.accounts.get(sourceAccountId) : undefined;
  const sourceOffer = sourceAccount?.state.swapOffers?.get(orderId);
  if (!sourceAccountId || !sourceAccount || !sourceOffer?.crossJurisdiction) {
    throw haltRuntimeFailure("CROSS_J_CLEAR_SOURCE_OFFER_MISSING", `CROSS_J_CLEAR_SOURCE_OFFER_MISSING:${orderId}:${newState.entityId}:${sourceHubId}`);
  }
  if (!cancelRemainder && getCrossJurisdictionCommittedFillAmounts(route).fillRatio <= 0) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: no pending fill`);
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
  const { env, entityState, newState, outputs, accountTxs, orderId, cancelRemainder } = context;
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
  const proof = buildCrossJurisdictionCloseProof(route, '0x');
  const sourcePull = route.sourcePull;
  if (!accountId || !sourcePull || !account?.state.pulls?.has(sourcePull.pullId)) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} waiting for source close proof`);
    return { newState, outputs, accountTxs };
  }
  const targetPull = route.targetPull;
  if (!targetPull) {
    throw new Error(`CROSS_J_CLEAR_TARGET_PULL_MISSING:${orderId}`);
  }
  accountTxs.push({
    accountId,
    tx: { type: 'cross_pull_close', data: { pullId: sourcePull.pullId, binary: '0x', proof } },
  });
  const requestedAt = deterministicEntityTimestamp(newState, env);
  const targetCommandRoute = cloneCrossJurisdictionRoute(route);
  targetCommandRoute.sourceCloseProof = cloneCrossJurisdictionCloseProof(proof);
  transitionCrossJurisdictionRouteStatus(targetCommandRoute, 'clearing', requestedAt);
  pushCrossJurisdictionEntityOutput(
    outputs,
    route.target.entityId,
    [{
      type: 'crossPullClose',
      data: {
        counterpartyEntityId: route.target.counterpartyEntityId,
        pullId: targetPull.pullId,
        binary: '0x',
        proof,
        route: targetCommandRoute,
        description: `Cross-j ${orderId} paired pure-cancel target close`,
      },
    }],
    route.targetHubSignerId,
  );
  route.sourceCloseProof = cloneCrossJurisdictionCloseProof(proof);
  transitionCrossJurisdictionRouteStatus(route, 'clearing', requestedAt);
  newState.crossJurisdictionSwaps?.set(orderId, route);
  const firstValidator = entityState.config.validators[0];
  if (firstValidator) outputs.push({ entityId: newState.entityId, signerId: firstValidator, entityTxs: [] });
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
    && route.sourceRegistryRecord === undefined
    && !route.pendingSourceRegistryReveal
    && Math.floor(Number(newState.timestamp) / 1000) <= Number(sourcePull?.deadline ?? 0);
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

export const handleRequestCrossJurisdictionClearEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: CrossJurisdictionClearTx,
  storageChanges: RuntimeOverlayRecord[] = [],
  mutableFrameState = false,
): CrossJurisdictionClearResult => {
  const { orderId, cancelRemainder = false } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const accountTxs: AccountTxTarget[] = [];
  const routes = newState.crossJurisdictionSwaps;
  let route = routes
    ? getEntityCollectionValueForWrite(routes, orderId)
    : undefined;
  // A remote requestCrossJurisdictionClear may name an orderId this hub never
  // stored (authorization accepts a supplied route); local sweeps visit only
  // stored routes. A typed reject, never a hub halt.
  if (!routes || !route) {
    throw rejectFailure('CROSS_J_CLEAR_ROUTE_MISSING', `CROSS_J_CLEAR_ROUTE_MISSING:${orderId}`);
  }
  if (isCrossJurisdictionTerminalStatus(route.status)) {
    // A replayed cancel or a late sweep after the close: nothing left to decide.
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: route ${route.status}`);
    return { newState, outputs, accountTxs };
  }

  const offerRoute = findCrossJurisdictionOfferRoute(newState, orderId);
  if (offerRoute) {
    // The Account offer carries the opening-time route snapshot; the Entity
    // mirror carries the live progress. They must name the same route, but the
    // snapshot never overrides live status or fill.
    const offerHash = (withCanonicalCrossJurisdictionRouteHash(offerRoute.route).routeHash || '').toLowerCase();
    if (offerHash !== (route.routeHash || '').toLowerCase()) {
      throw haltRuntimeFailure("CROSS_J_CLEAR_ROUTE_HASH_MISMATCH", `CROSS_J_CLEAR_ROUTE_HASH_MISMATCH:${orderId}`);
    }
  }

  const context = { env, entityState, newState, outputs, accountTxs, orderId, cancelRemainder };
  const sourceUserResult = requestClearThroughSourceAccount(context, route);
  if (sourceUserResult) return sourceUserResult;

  const canonicalRoute: CrossJurisdictionSwapRoute = withCanonicalCrossJurisdictionRouteHash(route);
  if (!canonicalRoute.sourcePull || !canonicalRoute.targetPull) {
    // An unmaterialized intent has nothing on the book to clear; a user's
    // cancel of it is a typed reject. Any later status without pulls is
    // corrupted committed state and stays fatal.
    if (canonicalRoute.status === 'intent') {
      throw rejectFailure('CROSS_J_CLEAR_INTENT_UNMATERIALIZED', `CROSS_J_CLEAR_INTENT_UNMATERIALIZED:${orderId}`);
    }
    throw haltRuntimeFailure("CROSS_J_CLEAR_CORRUPT_ROUTE", `CROSS_J_CLEAR_CORRUPT_ROUTE: order=${orderId} pull commitments missing`);
  }

  if (canonicalRoute.status === 'clearing') {
    // The paired close is already queued; a later cancel or removal ACK has
    // nothing left to decide.
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: close already queued`);
    return { newState, outputs, accountTxs };
  }
  const committedFill = getCrossJurisdictionCommittedFillAmounts(canonicalRoute);
  const ratio = committedFill.fillRatio;
  const accountId = findAccountKey(newState, canonicalRoute.source.entityId);
  const sourceAccount = accountId ? newState.accounts.get(accountId) : undefined;
  if (
    accountId
    && (cancelRemainder || ratio > 0)
    && sourceAccount?.state.swapOffers.has(orderId)
    && awaitsCrossJurisdictionBookRemoval(newState.entityId, canonicalRoute)
  ) {
    outputs.push(buildCrossJurisdictionBookRemovalOutput(canonicalRoute, 'clear_request', accountId));
    addMessage(newState, `🌉 Cross-j clear ${orderId} waits for the book to remove the order`);
    return { newState, outputs, accountTxs };
  }
  // The user-side Account offer stays open until the pull close deletes it;
  // only a still-resting local book row has to leave before the reveal.
  if (accountId && cancelOrderbookOfferIfPresent(newState, accountId, orderId, storageChanges)) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} removed live book order`);
  }
  // A cancel without a fill pays nobody, so it has no deadline.
  if (ratio <= 0) return requestPureCancel(context, canonicalRoute, accountId);
  // From here only a dispute settles the source pull. A target close without its source leg never leaves the
  // outbox and would freeze the target Account, so neither leg is queued.
  if (
    (!sourceAccount || (sourceAccount.status ?? 'active') === 'active')
    && deterministicEntityTimestamp(newState, env) >= crossJSourceClaimAt(canonicalRoute.sourcePull.deadline)
  ) {
    addMessage(newState, `🌉 Cross-j clear ${orderId} ignored: the fill is claimed on the source chain`);
    return { newState, outputs, accountTxs };
  }
  return requestFilledRouteReveal(context, canonicalRoute, accountId, ratio);
};

/** The command names a step of the order: a late, repeated or wrong one is refused alone. */
const validateClearMaterialization = (
  state: EntityState,
  entityTx: CrossJurisdictionClearMaterializationTx,
): Readonly<{
  route: CrossJurisdictionSwapRoute;
  accountId: string;
  fillRatio: number;
  proof: CrossJurisdictionClearMaterializationTx['data']['proof'];
}> => {
  const { orderId, binary, proof } = entityTx.data;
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
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_PULLS_MISSING", `CROSS_J_CLEAR_MATERIALIZE_PULLS_MISSING:${orderId}`);
  }
  if (normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(state.entityId)) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_SOURCE_HUB_MISMATCH", `CROSS_J_CLEAR_MATERIALIZE_SOURCE_HUB_MISMATCH:${orderId}`);
  }
  const { fillRatio } = getCrossJurisdictionCommittedFillAmounts(route);
  if (fillRatio <= 0) throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_FILL_MISSING", `CROSS_J_CLEAR_MATERIALIZE_FILL_MISSING:${orderId}`);
  let decodedRatio: number;
  try {
    decodedRatio = verifyHashLadderBinary({
      fullHash: route.sourcePull.fullHash,
      partialRoot: route.sourcePull.partialRoot,
    }, binary).fillRatio;
  } catch (error) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_BINARY_INVALID", `CROSS_J_CLEAR_MATERIALIZE_BINARY_INVALID:${orderId}:` +
        `${error instanceof Error ? error.message : String(error)}`);
  }
  if (decodedRatio !== fillRatio) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_RATIO_MISMATCH", `CROSS_J_CLEAR_MATERIALIZE_RATIO_MISMATCH:${orderId}:${decodedRatio}:${fillRatio}`);
  }
  const expectedProof = buildCrossJurisdictionCloseProof(route, binary);
  if (!closeProofMatches(proof, expectedProof)) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_PROOF_MISMATCH", `CROSS_J_CLEAR_MATERIALIZE_PROOF_MISMATCH:${orderId}`);
  }
  const accountId = findAccountKey(state, route.source.entityId);
  const account = accountId ? state.accounts.get(accountId) : undefined;
  if (!accountId || !account?.state.pulls?.has(route.sourcePull.pullId)) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_SOURCE_PULL_MISSING", `CROSS_J_CLEAR_MATERIALIZE_SOURCE_PULL_MISSING:${orderId}`);
  }
  if (accountHasCrossPullCloseQueued(account, route.sourcePull.pullId)) {
    throw rejectFailure("CROSS_J_CLEAR_MATERIALIZE_ALREADY_QUEUED", `CROSS_J_CLEAR_MATERIALIZE_ALREADY_QUEUED:${orderId}`);
  }
  return { route, accountId, fillRatio, proof: expectedProof };
};

const buildSourceCloseAccountTxs = (
  route: CrossJurisdictionSwapRoute,
  accountId: string,
  binary: string,
  proof: CrossJurisdictionClearMaterializationTx['data']['proof'],
): AccountTxTarget[] => {
  const sourcePull = route.sourcePull;
  if (!sourcePull) throw haltRuntimeFailure("CROSS_J_CLEAR_SOURCE_PULL_MISSING", `CROSS_J_CLEAR_SOURCE_PULL_MISSING:${route.orderId}`);
  const executionAmount = cooperativeCrossJurisdictionSourceSpend(route, proof.cumulativeSourceAmount);
  return [{
    accountId,
    tx: {
      type: 'cross_pull_close',
      data: { pullId: sourcePull.pullId, binary, proof,
        ...(executionAmount !== undefined ? { executionAmount } : {}),
      },
    },
  }];
};

/**
 * Apply only proposer-authored public reveal bytes. The private ladder seed is
 * deliberately absent from deterministic replay; every validator verifies the
 * exact binary and proof against the already-committed source pull hashes.
 */
const handleInactiveSourceAccountClear = (
  newState: EntityState,
  entityTx: CrossJurisdictionClearMaterializationTx,
  outputs: EntityInput[],
): CrossJurisdictionClearResult | null => {
  const { orderId, binary } = entityTx.data;
  const storedBefore = newState.crossJurisdictionSwaps?.get(orderId);
  if (!storedBefore || storedBefore.status !== 'clear_requested') return null;
  const sourceAccountId = findAccountKey(newState, storedBefore.source.entityId);
  const sourceAccount = sourceAccountId ? newState.accounts.get(sourceAccountId) : undefined;
  if (!sourceAccount || (sourceAccount.status ?? 'active') === 'active') return null;
  const { route: validatedRoute, accountId: validatedAccountId } = validateClearMaterialization(newState, entityTx);
  if (
    sourceAccount.status === 'disputed'
    && sourceAccount.activeDispute
    && storedBefore.sourcePull
    && storedBefore.sourceRegistryRecord === undefined
    && !storedBefore.pendingSourceRegistryReveal
    && Math.floor(Number(newState.timestamp) / 1000) <= Number(storedBefore.sourcePull.deadline)
  ) {
    if (validatedRoute.sourcePull) {
      const queued = queueHashLadderRevealRegistration(
        newState,
        validatedAccountId,
        validatedRoute.sourcePull,
        decodeHashLadderBinary(binary),
        false,
      );
      if (queued === 'queued') queueLocalJBatchBroadcast(newState, outputs);
      addMessage(
        newState,
        `🌉 Cross-j clear ${orderId} queued on-chain source reveal (${queued}) for disputed Account ${validatedAccountId.slice(-4)}`,
      );
      return { newState, outputs, accountTxs: [] };
    }
  }
  addMessage(
    newState,
    `🌉 Cross-j clear ${orderId} deferred: source Account ${sourceAccountId?.slice(-4) ?? ''} is not active`,
  );
  return { newState, outputs, accountTxs: [] };
};

export const handleMaterializeCrossJurisdictionClearEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: CrossJurisdictionClearMaterializationTx,
  mutableFrameState = false,
): CrossJurisdictionClearResult => {
  const { orderId, binary } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const inactiveResult = handleInactiveSourceAccountClear(newState, entityTx, outputs);
  if (inactiveResult) return inactiveResult;
  const { route: validatedRoute, accountId, fillRatio, proof } = validateClearMaterialization(newState, entityTx);
  const routes = newState.crossJurisdictionSwaps;
  const route = routes
    ? getEntityCollectionValueForWrite(routes, orderId)
    : undefined;
  if (!routes || !route) {
    throw haltRuntimeFailure(
      'CROSS_J_CLEAR_MATERIALIZE_ROUTE_FORK_MISSING',
      `CROSS_J_CLEAR_MATERIALIZE_ROUTE_FORK_MISSING:${orderId}`,
    );
  }
  if (validatedRoute.routeHash && route.routeHash !== validatedRoute.routeHash) {
    throw haltRuntimeFailure(
      'CROSS_J_CLEAR_MATERIALIZE_ROUTE_FORK_MISMATCH',
      `CROSS_J_CLEAR_MATERIALIZE_ROUTE_FORK_MISMATCH:${orderId}`,
    );
  }
  const accountTxs = buildSourceCloseAccountTxs(route, accountId, binary, proof);
  const targetPull = route.targetPull;
  if (!targetPull) throw haltRuntimeFailure("CROSS_J_CLEAR_TARGET_PULL_MISSING", `CROSS_J_CLEAR_TARGET_PULL_MISSING:${orderId}`);
  const targetCommandRoute = cloneCrossJurisdictionRoute(route);
  targetCommandRoute.sourceCloseProof = cloneCrossJurisdictionCloseProof(proof);
  transitionCrossJurisdictionRouteStatus(
    targetCommandRoute,
    'clearing',
    deterministicEntityTimestamp(newState, env),
  );
  pushCrossJurisdictionEntityOutput(
    outputs,
    route.target.entityId,
    [{
      type: 'crossPullClose',
      data: {
        counterpartyEntityId: route.target.counterpartyEntityId,
        pullId: targetPull.pullId,
        binary,
        proof,
        route: targetCommandRoute,
        description: `Cross-j ${route.orderId} paired target close ${fillRatio}/${CROSS_J_MAX_FILL_RATIO}`,
      },
    }],
    route.targetHubSignerId,
  );
  route.sourceCloseProof = cloneCrossJurisdictionCloseProof(proof);
  transitionCrossJurisdictionRouteStatus(route, 'clearing', deterministicEntityTimestamp(newState, env));
  routes.set(orderId, route);
  const firstValidator = entityState.config.validators[0];
  if (firstValidator) outputs.push({ entityId: newState.entityId, signerId: firstValidator, entityTxs: [] });
  addMessage(
    newState,
    `🌉 Cross-j clear ${orderId} queued atomic Hub source+target close ratio=${fillRatio}/${CROSS_J_MAX_FILL_RATIO}`,
  );
  return { newState, outputs, accountTxs };
};
