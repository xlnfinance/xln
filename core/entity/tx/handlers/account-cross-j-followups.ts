import { haltRuntimeFailure, rejectFailure } from "../../../protocol/errors/failure-taxonomy";
import { getEntityLeaderState } from '../../consensus/leader';

import { findAccountKey, normalizeEntityRef } from '../account-key';
import { crossJurisdictionPullRole } from '../j-events-htlc/cross-jurisdiction-helpers';
import type { AccountTx, RuntimeOverlayRecord } from '../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityInput, EntityOutput, EntityState } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityTx } from '../../../types/entity-tx';
import {
  cloneCrossJurisdictionRoute,
  CROSS_J_MAX_FILL_RATIO,
  applyCrossJurisdictionFillProgress,
  getCrossJurisdictionCommittedProofRatio,
  getCrossJurisdictionCommittedFillAmounts,
  hashCrossJurisdictionCloseBinary,
  isCrossJurisdictionFillTerminal,
  isCrossJurisdictionRouteExpired,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
  withCrossJurisdictionCloseProofProgress,
  cloneCrossJurisdictionCloseProof,
} from '../../../extensions/cross-j/index';
import { deriveCanonicalCrossJurisdictionBookOwner } from '../../../extensions/cross-j/market';
import {
  buildCrossJurisdictionFillProgressData,
  applyCrossJurisdictionExecutionProgress,
  type CrossJurisdictionFillProgressData,
} from '../../../extensions/cross-j/fill-notice';
import {
  markCrossJurisdictionBookAdmissionClosed,
  type CrossJurisdictionFillInstruction,
} from '../../../extensions/cross-j/orderbook';
import { decodeHashLadderBinary } from '../../../protocol/htlc/hash-ladder';
import { createStructuredLogger, shortId, shortOrder } from '../../../support/logger';
import { removeCrossJurisdictionBookOrder } from '../../../books/swap/cross-j';
import { addMessage } from '../../frame-events';
import { getEntityCollectionValueForWrite, ensureEntityCollectionCandidate } from '../../state/persistent-collection-map';
import { cancelHook, scheduleHook } from '../../scheduler';
import {
  buildCrossJurisdictionEntityOutput,
  buildCrossJurisdictionFillNoticeOutput,
  crossJurisdictionRouteSignerHint,
} from '../j-events-htlc/cross-j-outputs';
import { isSourceRevealUnderway } from '../j-events-htlc';
import {
  applyCrossJurisdictionBookFillToState,
  handleAdmitCrossJurisdictionBookOrderEntityTx,
} from './cross-j/book-order';
import type { SwapOfferEvent } from './account';

const crossJFollowupLog = createStructuredLogger('crossj.followup');


const committedCrossJurisdictionRatio = (route: CrossJurisdictionSwapRoute): number =>
  getCrossJurisdictionCommittedProofRatio(route);

const assertTerminalPullReplay = (
  route: CrossJurisdictionSwapRoute,
  fillRatio: number,
  binary: string,
  suppliedProof?: Extract<AccountTx, { type: 'cross_pull_close' }>['data']['proof'],
): boolean => {
  if (!isCrossJurisdictionTerminalStatus(route.status)) return false;
  const proof = route.sourceCloseProof;
  const committed = getCrossJurisdictionCommittedFillAmounts(route);
  const binaryHash = hashCrossJurisdictionCloseBinary(binary);
  if (
    !proof ||
    fillRatio !== committed.fillRatio ||
    proof.fillRatio !== committed.fillRatio ||
    normalizeEntityRef(proof.binaryHash) !== normalizeEntityRef(binaryHash) ||
    proof.cumulativeSourceAmount !== committed.filledSourceAmount ||
    proof.cumulativeTargetAmount !== committed.filledTargetAmount
  ) {
    throw haltRuntimeFailure("CROSS_J_TERMINAL_PULL_REPLAY_MISMATCH", `CROSS_J_TERMINAL_PULL_REPLAY_MISMATCH: route=${route.orderId} ratio=${fillRatio}`);
  }
  if (
    suppliedProof &&
    (
      suppliedProof.orderId !== proof.orderId ||
      normalizeEntityRef(suppliedProof.routeHash) !== normalizeEntityRef(proof.routeHash) ||
      suppliedProof.sourcePullId !== proof.sourcePullId ||
      suppliedProof.targetPullId !== proof.targetPullId ||
      suppliedProof.closeMode !== proof.closeMode ||
      suppliedProof.fillRatio !== proof.fillRatio ||
      suppliedProof.cumulativeSourceAmount !== proof.cumulativeSourceAmount ||
      suppliedProof.cumulativeTargetAmount !== proof.cumulativeTargetAmount ||
      normalizeEntityRef(suppliedProof.binaryHash) !== normalizeEntityRef(proof.binaryHash)
    )
  ) {
    throw haltRuntimeFailure("CROSS_J_TERMINAL_PULL_PROOF_REPLAY_MISMATCH", `CROSS_J_TERMINAL_PULL_PROOF_REPLAY_MISMATCH: route=${route.orderId}`);
  }
  return true;
};

const assertCrossPullCloseAllowed = (
  route: CrossJurisdictionSwapRoute,
  fillRatio: number,
  leg: 'source' | 'target',
  hubCommitted: boolean,
  proof: Extract<AccountTx, { type: 'cross_pull_close' }>['data']['proof'],
): void => {
  // Each Account checks only its own leg of the proof. A user hears the other leg's terms from the Hub,
  // so wrong ones refuse both closes. A Hub wrote its own close, and there they are a broken invariant.
  const refuse = (code: string, detail: string): Error => hubCommitted
    ? haltRuntimeFailure(code, `${code}: ${detail}`)
    : rejectFailure(code, `${code}: ${detail}`);
  // The proof must name this route (Rust PROOF_MISMATCH).
  if (
    proof.orderId !== route.orderId ||
    normalizeEntityRef(proof.routeHash) !== normalizeEntityRef(route.routeHash || '') ||
    proof.sourcePullId !== route.sourcePull?.pullId ||
    proof.targetPullId !== route.targetPull?.pullId
  ) {
    throw refuse('CROSS_J_PULL_CLOSE_PROOF_MISMATCH', `route=${route.orderId}`);
  }
  // ONE economics rule (TS = Rust): both cumulative amounts are the proof
  // ratio projected onto the route totals, and the ratio never rolls back
  // below what this mirror already recorded.
  const ratio = BigInt(fillRatio);
  const max = BigInt(CROSS_J_MAX_FILL_RATIO);
  const project = (total: bigint): bigint => (ratio >= max ? total : (total * ratio) / max);
  if (
    proof.cumulativeSourceAmount !== project(BigInt(route.source.amount)) ||
    proof.cumulativeTargetAmount !== project(BigInt(route.target.amount))
  ) {
    throw refuse('CROSS_J_PULL_CLOSE_ECONOMICS_MISMATCH', `route=${route.orderId} ratio=${fillRatio}`);
  }
  const committedRatio = committedCrossJurisdictionRatio(route);
  if (fillRatio < committedRatio) {
    throw refuse('CROSS_J_PULL_CLOSE_ROLLBACK', `route=${route.orderId} ratio=${fillRatio} informed=${committedRatio}`);
  }
  // Only a hub mirror must already be in the clearing states: the hub authored
  // the clear. A user's mirror learns everything from the close itself.
  if (fillRatio <= 0 || !hubCommitted) return;
  const allowed = leg === 'source'
    ? route.status === 'clearing' || route.status === 'clear_requested'
    : route.status === 'resting' || route.status === 'partially_filled' ||
      route.status === 'clear_requested' || route.status === 'clearing';
  if (!allowed) {
    throw haltRuntimeFailure("CROSS_J_PULL_CLOSE_STATE_INVALID", `CROSS_J_PULL_CLOSE_STATE_INVALID: route=${route.orderId} leg=${leg} status=${route.status}`);
  }
};

export const transitionTargetLegTerminal = (
  route: CrossJurisdictionSwapRoute,
  updatedAt: number,
  fillRatio: number,
): 'settled' | 'cancelled' | 'expired' => {
  if (route.status !== 'clearing') {
    // The Hub-authored atomic Account close is the authoritative transition.
    // Either bilateral participant may still have a resting route projection
    // when that same frame commits, so materialize clearing before settlement.
    transitionCrossJurisdictionRouteStatus(route, 'clearing', updatedAt);
  }
  const terminal = fillRatio > 0
    ? 'settled'
    : isCrossJurisdictionRouteExpired(route, updatedAt)
      ? 'expired'
      : 'cancelled';
  transitionCrossJurisdictionRouteStatus(route, terminal, updatedAt);
  if (terminal === 'settled') route.settledAt = updatedAt;
  return terminal;
};

const routeBookOwnerEntityId = (route: CrossJurisdictionSwapRoute): string =>
  normalizeEntityRef(route.bookOwnerEntityId || deriveCanonicalCrossJurisdictionBookOwner(route));

const resolveLocalBookOwner = (
  newState: EntityState,
  route: CrossJurisdictionSwapRoute,
): { ownerId: string; isCurrent: boolean } => {
  const ownerId = routeBookOwnerEntityId(route);
  const currentId = normalizeEntityRef(newState.entityId);
  if (!ownerId || ownerId === currentId) {
    return { ownerId: newState.entityId, isCurrent: true };
  }
  return { ownerId, isCurrent: false };
};

const requireRouteSignerHint = (
  route: CrossJurisdictionSwapRoute,
  entityId: string,
): string => {
  const signerId = crossJurisdictionRouteSignerHint(route, entityId);
  if (!signerId) throw haltRuntimeFailure("CROSS_J_ROUTE_SIGNER_MISSING", `CROSS_J_ROUTE_SIGNER_MISSING:${route.orderId}:${entityId}`);
  return signerId;
};

const removeOrRouteCrossJurisdictionBookOrder = (
  env: EntityRuntimeContext,
  newState: EntityState,
  route: CrossJurisdictionSwapRoute,
  outputs: EntityOutput[],
  reason: string,
  storageChanges: RuntimeOverlayRecord[],
): void => {
  const owner = resolveLocalBookOwner(newState, route);
  if (owner.isCurrent) {
    removeCrossJurisdictionBookOrder(newState, route, storageChanges);
    markCrossJurisdictionBookAdmissionClosed(
      newState,
      route.source.entityId,
      route.orderId,
      Number(newState.timestamp || env.state.timestamp || 0),
      reason,
    );
    return;
  }

  outputs.push(buildCrossJurisdictionEntityOutput(owner.ownerId, requireRouteSignerHint(route, owner.ownerId), [{
      type: 'removeCrossJurisdictionBookOrder',
      data: {
        orderId: route.orderId,
        sourceEntityId: route.source.entityId,
        route,
        reason,
      },
  }]));
};

const committedPullMatchesRoute = (
  accountTx: Extract<AccountTx, { type: 'cross_pull_lock' }>,
  route: CrossJurisdictionSwapRoute,
  leg: 'source' | 'target',
): boolean => {
  const pull = leg === 'source' ? route.sourcePull : route.targetPull;
  if (!pull) return false;
  const binding = accountTx.data.crossJurisdiction;
  if (
    !binding ||
    binding.leg !== leg ||
    binding.orderId !== route.orderId ||
    (binding.routeHash || '').toLowerCase() !== (route.routeHash || '').toLowerCase()
  ) {
    return false;
  }
  return (
    accountTx.data.pullId === pull.pullId &&
    accountTx.data.tokenId === pull.tokenId &&
    accountTx.data.amount === pull.signedAmount &&
    (accountTx.data.fullHash || '').toLowerCase() === pull.fullHash.toLowerCase() &&
    accountTx.data.deadline === pull.deadline &&
    (accountTx.data.partialRoot || '').toLowerCase() === pull.partialRoot.toLowerCase()
  );
};

const admitCommittedSourcePullToBook = (
  env: EntityRuntimeContext,
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  outputs: EntityInput[],
  swapOffersCreated: SwapOfferEvent[],
  storageChanges: RuntimeOverlayRecord[],
): void => {
  addMessage(state, `🌉 Cross-j swap ${route.orderId} committed by both Account legs`);
  if (!state.crontabState) throw haltRuntimeFailure("CROSS_J_EXPIRY_CRONTAB_MISSING", `CROSS_J_EXPIRY_CRONTAB_MISSING:${route.orderId}`);
  const expired = isCrossJurisdictionRouteExpired(route, state.timestamp);
  scheduleHook(state.crontabState, {
    id: `cross-j-expiry:${route.orderId}`,
    type: 'cross_j_orderbook_sweep',
    triggerAt: expired ? state.timestamp + 1 : Number(route.expiresAt),
    data: { reason: `cross-j-expiry:${route.orderId}` },
  });
  // The user decides when its ACK arrives. A late opening never trades: the sweep cancels it.
  if (expired) return;
  const ownerId = routeBookOwnerEntityId(route);
  const admissionTx: Extract<EntityTx, { type: 'admitCrossJurisdictionBookOrder' }> = {
    type: 'admitCrossJurisdictionBookOrder',
    data: {
      route: cloneCrossJurisdictionRoute(route),
      reason: 'atomic_account_pair_committed',
    },
  };
  if (ownerId === normalizeEntityRef(state.entityId)) {
    const local = handleAdmitCrossJurisdictionBookOrderEntityTx(
      env,
      state,
      admissionTx,
      { mutableFrameState: true, storageChanges },
    );
    swapOffersCreated.push(...local.swapOffersCreated);
    return;
  }
  outputs.push(buildCrossJurisdictionEntityOutput(
    ownerId,
    requireRouteSignerHint(route, ownerId),
    [admissionTx],
  ));
};

const queueBookAdmissionOnCommittedPull = (
  env: EntityRuntimeContext,
  newState: EntityState,
  counterpartyId: string,
  accountTx: Extract<AccountTx, { type: 'cross_pull_lock' }>,
  outputs: EntityInput[],
  committedAt: number,
  swapOffersCreated: SwapOfferEvent[],
  storageChanges: RuntimeOverlayRecord[],
): boolean => {
  const { crossJurisdiction: binding, crossJurisdictionRoute: carriedRoute, pullId } = accountTx.data;
  if (!carriedRoute) {
    if (!binding) return false;
    throw haltRuntimeFailure('CROSS_J_COMMITTED_PULL_ROUTE_MISSING', `CROSS_J_COMMITTED_PULL_ROUTE_MISSING:${pullId}`);
  }
  const carried = cloneCrossJurisdictionRoute(carriedRoute);
  const routes = ensureEntityCollectionCandidate(
    newState.crossJurisdictionSwaps,
    cloneCrossJurisdictionRoute,
  );
  newState.crossJurisdictionSwaps = routes;
  const existing = routes.get(carried.orderId);
  if (existing?.routeHash && carried.routeHash && existing.routeHash.toLowerCase() !== carried.routeHash.toLowerCase()) {
    throw haltRuntimeFailure('CROSS_J_COMMITTED_PULL_ROUTE_CONFLICT', `CROSS_J_COMMITTED_PULL_ROUTE_CONFLICT:${carried.orderId}`);
  }
  const route = existing ? cloneCrossJurisdictionRoute({ ...existing, ...carried }) : carried;
  const role = crossJurisdictionPullRole(route, pullId, newState.entityId, counterpartyId);
  if (!role) {
    routes.set(route.orderId, route);
    return false;
  }
  if (!committedPullMatchesRoute(accountTx, route, role.leg)) {
    throw haltRuntimeFailure('CROSS_J_COMMITTED_PULL_ROUTE_MISMATCH',
      `CROSS_J_COMMITTED_PULL_ROUTE_MISMATCH: route=${route.orderId} leg=${role.leg} pull=${pullId}`);
  }
  if (!role.localIsHub) {
    const authorizations = newState.crossJurisdictionAuthorizations;
    const authorization = authorizations?.get(route.orderId);
    if (!authorizations || !authorization ||
        normalizeEntityRef(authorization.routeHash || '') !== normalizeEntityRef(route.routeHash || '')) {
      throw haltRuntimeFailure('CROSS_J_COMMITTED_PULL_AUTH_MISSING',
        `CROSS_J_COMMITTED_PULL_AUTH_MISSING:${route.orderId}:${normalizeEntityRef(newState.entityId)}`);
    }
    // Runtime publishes both user candidates together, consuming both authorizations atomically.
    authorizations.delete(route.orderId);
  }
  transitionCrossJurisdictionRouteStatus(route, 'resting', committedAt);
  routes.set(route.orderId, route);

  // The source Hub's committed frame already proves that both proposals and both ACKs were admitted.
  if (role.leg === 'source' && role.localIsHub) {
    admitCommittedSourcePullToBook(env, newState, route, outputs, swapOffersCreated, storageChanges);
  }
  return true;
};

const requireCrossPullCloseFillRatio = (fillRatio: number): number => {
  if (!Number.isSafeInteger(fillRatio) || fillRatio < 0 || fillRatio > CROSS_J_MAX_FILL_RATIO) {
    throw haltRuntimeFailure("CROSS_J_CLOSE_PROOF_RATIO_INVALID", `CROSS_J_CLOSE_PROOF_RATIO_INVALID:${fillRatio}`);
  }
  return fillRatio;
};

const claimWritableCrossJRoute = (
  state: EntityState,
  orderId: string,
): CrossJurisdictionSwapRoute => {
  const routes = state.crossJurisdictionSwaps;
  const route = routes
    ? getEntityCollectionValueForWrite(routes, orderId)
    : undefined;
  if (!route) {
    throw haltRuntimeFailure(
      'CROSS_J_PULL_CLOSE_ROUTE_FORK_MISSING',
      `CROSS_J_PULL_CLOSE_ROUTE_FORK_MISSING:${orderId}`,
    );
  }
  return route;
};

const applyCrossPullCloseProgress = (
  state: EntityState,
  orderId: string,
  proof: Extract<AccountTx, { type: 'cross_pull_close' }>['data']['proof'],
  fillRatio: number,
): { writable: CrossJurisdictionSwapRoute; terminal: ReturnType<typeof transitionTargetLegTerminal> } => {
  // Both mirrors project the same committed Account proof after the caller
  // validates its route binding, economics, and Hub authorship.
  const writable = claimWritableCrossJRoute(state, orderId);
  Object.assign(writable, withCrossJurisdictionCloseProofProgress(writable, proof, state.timestamp));
  writable.sourceCloseProof = cloneCrossJurisdictionCloseProof(proof);
  writable.targetCloseProof = cloneCrossJurisdictionCloseProof(proof);
  const terminal = transitionTargetLegTerminal(writable, state.timestamp, fillRatio);
  if (state.crontabState) cancelHook(state.crontabState, `cross-j-expiry:${writable.orderId}`);
  return { writable, terminal };
};

const applyCrossPullCloseFollowup = (
  env: EntityRuntimeContext,
  newState: EntityState,
  counterpartyId: string,
  accountTx: Extract<AccountTx, { type: 'cross_pull_close' }>,
  outputs: EntityInput[],
  storageChanges: RuntimeOverlayRecord[],
): boolean => {
  const { proof, pullId, binary } = accountTx.data;
  const fillRatio = requireCrossPullCloseFillRatio(proof.fillRatio);
  const decoded = decodeHashLadderBinary(binary);
  if (decoded.fillRatio !== fillRatio) {
    throw haltRuntimeFailure("CROSS_J_CLOSE_BINARY_RATIO_MISMATCH", `CROSS_J_CLOSE_BINARY_RATIO_MISMATCH: pull=${accountTx.data.pullId} binary=${decoded.fillRatio} proof=${fillRatio}`);
  }
  const route = newState.crossJurisdictionSwaps?.get(proof.orderId);
  const role = route && crossJurisdictionPullRole(route, pullId, newState.entityId, counterpartyId);
  if (!route || !role || (role.leg === 'source' && role.localIsHub && !route.targetPull?.pullId)) {
    throw haltRuntimeFailure('CROSS_J_PULL_CLOSE_ROUTE_MISSING', `CROSS_J_PULL_CLOSE_ROUTE_MISSING: pull=${pullId} order=${proof.orderId}`);
  }
  const sourceHub = role.leg === 'source' && role.localIsHub;
  if (assertTerminalPullReplay(route, fillRatio, binary, proof)) {
    if (sourceHub) removeOrRouteCrossJurisdictionBookOrder(env, newState, route, outputs, 'settled', storageChanges);
    return true;
  }
  assertCrossPullCloseAllowed(route, fillRatio, role.leg, role.localIsHub, proof);
  const { writable, terminal } = applyCrossPullCloseProgress(newState, route.orderId, proof, fillRatio);
  if (sourceHub) removeOrRouteCrossJurisdictionBookOrder(env, newState, writable, outputs, terminal, storageChanges);
  crossJFollowupLog.debug(role.leg === 'source' ? 'pull.close.source_hub_committed' : 'pull.close.settled', {
    route: shortOrder(writable.orderId, 12),
    ratio: fillRatio,
  });
  return true;
};

const applyCommittedFillProgress = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  fill: CrossJurisdictionFillProgressData,
  ratio: number,
): void => {
  const currentRatio = committedCrossJurisdictionRatio(route);
  if (fill.cancelRemainder && ratio <= currentRatio) {
    transitionCrossJurisdictionRouteStatus(route, 'clear_requested', state.timestamp);
    route.clearingPolicy = 'cancel_and_clear';
    return;
  }
  const preserveExact = ratio === currentRatio && route.fillNumerator !== undefined && route.fillDenominator !== undefined;
  const nextRoute = applyCrossJurisdictionFillProgress(route, {
    fillSeq: fill.fillSeq,
    cumulativeFillRatio: ratio,
    fillNumerator: preserveExact ? route.fillNumerator : BigInt(ratio),
    fillDenominator: preserveExact ? route.fillDenominator : BigInt(CROSS_J_MAX_FILL_RATIO),
    cumulativeExecutionSourceAmount: fill.cumulativeExecutionSourceAmount,
    cumulativeExecutionTargetAmount: fill.cumulativeExecutionTargetAmount,
  }, state.timestamp, 'CROSS_J_FILL_PROGRESS_INVALID');
  applyCrossJurisdictionExecutionProgress(nextRoute, fill, route);
  transitionCrossJurisdictionRouteStatus(route, nextRoute.status, state.timestamp);
  Object.assign(route, nextRoute);
  if (isCrossJurisdictionFillTerminal(route, { nextRatio: ratio, cancelRemainder: fill.cancelRemainder })) {
    transitionCrossJurisdictionRouteStatus(route, 'clear_requested', state.timestamp);
    route.clearingPolicy = fill.cancelRemainder || ratio < CROSS_J_MAX_FILL_RATIO
      ? 'cancel_and_clear'
      : 'full_fill';
  }
};

const requestClearFromSourceHub = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  cancelRemainder: boolean,
  outputs: EntityOutput[],
): void => {
  const signerId = String(state.config.validators[0] || '').trim().toLowerCase();
  if (!signerId) throw haltRuntimeFailure("CROSS_J_SELF_SIGNER_MISSING", `CROSS_J_SELF_SIGNER_MISSING:${route.orderId}:${state.entityId}`);
  outputs.push({
    entityId: state.entityId,
    signerId,
    entityTxs: [{
      type: 'requestCrossJurisdictionClear',
      data: {
        orderId: route.orderId,
        cancelRemainder,
      },
    }],
  });
};

/**
 * Source-Hub view of Hub-internal fill progress. The route mirror is what the
 * proposer reveals against; a terminal fill (or cancel) requests the clear.
 * Returns false for an exact duplicate (durable sibling delivery may retry).
 */
export const applySourceHubCrossJurisdictionFillProgress = (
  env: EntityRuntimeContext,
  newState: EntityState,
  fill: CrossJurisdictionFillProgressData,
  outputs: EntityOutput[],
  storageChanges: RuntimeOverlayRecord[],
): boolean => {
  const routes = newState.crossJurisdictionSwaps;
  const route = routes
    ? getEntityCollectionValueForWrite(routes, fill.orderId)
    : undefined;
  if (!route) {
    throw haltRuntimeFailure("CROSS_J_FILL_ROUTE_MISSING", `CROSS_J_FILL_ROUTE_MISSING: entity=${shortId(newState.entityId)} ` +
      `offer=${shortOrder(fill.orderId, 12)} ratio=${fill.cumulativeFillRatio} cancel=${Boolean(fill.cancelRemainder)}`);
  }
  if (normalizeEntityRef(newState.entityId) !== normalizeEntityRef(route.source.counterpartyEntityId)) {
    throw haltRuntimeFailure("CROSS_J_FILL_SOURCE_HUB_REQUIRED", `CROSS_J_FILL_SOURCE_HUB_REQUIRED: order=${fill.orderId} entity=${newState.entityId}`);
  }
  if (
    fill.routeHash &&
    route.routeHash &&
    fill.routeHash.toLowerCase() !== route.routeHash.toLowerCase()
  ) {
    throw haltRuntimeFailure("CROSS_J_FILL_ROUTE_HASH_MISMATCH", `CROSS_J_FILL_ROUTE_HASH_MISMATCH: order=${fill.orderId} got=${fill.routeHash} expected=${route.routeHash}`);
  }
  if (isCrossJurisdictionTerminalStatus(route.status)) return false;
  // Once the clear is requested the ladder reveal is the only remaining
  // authority: a late fill must never re-open or raise the ratio.
  if (route.status === 'clear_requested' || route.status === 'clearing') return false;
  if (
    !Number.isSafeInteger(fill.fillSeq) ||
    !Number.isSafeInteger(fill.cumulativeFillRatio) ||
    fill.cumulativeFillRatio < 0 ||
    fill.cumulativeFillRatio > CROSS_J_MAX_FILL_RATIO
  ) {
    throw haltRuntimeFailure("CROSS_J_FILL_NOTICE_INVALID", `CROSS_J_FILL_NOTICE_INVALID: order=${fill.orderId} seq=${String(fill.fillSeq)} ratio=${String(fill.cumulativeFillRatio)}`);
  }
  const ratio = fill.cumulativeFillRatio;
  const currentSeq = Math.max(0, Math.floor(Number(route.fillSeq ?? 0) || 0));
  const incomingSeq = fill.fillSeq;
  const isCancel = Boolean(fill.cancelRemainder) && incomingSeq === currentSeq;
  if (incomingSeq === currentSeq && ratio !== committedCrossJurisdictionRatio(route)) {
    throw haltRuntimeFailure("CROSS_J_FILL_NOTICE_STALE_CONFLICT", `CROSS_J_FILL_NOTICE_STALE_CONFLICT: order=${fill.orderId} seq=${incomingSeq} ratio=${ratio}`);
  }
  const committedAmounts = getCrossJurisdictionCommittedFillAmounts(route);
  if (
    incomingSeq === currentSeq &&
    ((route.executionSourceAmount ?? committedAmounts.filledSourceAmount) !== fill.cumulativeExecutionSourceAmount ||
      (route.executionTargetAmount ?? committedAmounts.filledTargetAmount) !== fill.cumulativeExecutionTargetAmount)
  ) {
    throw rejectFailure('CROSS_J_EXECUTION_NOTICE_CONFLICT', `CROSS_J_EXECUTION_NOTICE_CONFLICT:${fill.orderId}:${incomingSeq}`);
  }
  if (!isCancel && incomingSeq <= currentSeq) return false;

  const previousStatus = route.status;
  applyCommittedFillProgress(newState, route, fill, ratio);
  route.updatedAt = newState.timestamp;
  crossJFollowupLog.debug('fill.applied', {
    entity: shortId(newState.entityId),
    offer: shortOrder(fill.orderId, 12),
    previousStatus,
    status: route.status,
    ratio,
    fillSeq: route.fillSeq,
    cancel: fill.cancelRemainder,
  });

  if (!isCrossJurisdictionFillTerminal(route, { nextRatio: ratio, cancelRemainder: fill.cancelRemainder })) return true;
  // The book owner already removed its row for a terminal progress; only a
  // local book still needs the removal and the admission close here.
  if (resolveLocalBookOwner(newState, route).isCurrent) {
    removeOrRouteCrossJurisdictionBookOrder(env, newState, route, outputs, 'fill_closed', storageChanges);
  }
  const sourceAccountId = findAccountKey(newState, route.source.entityId);
  const sourceAccount = sourceAccountId ? newState.accounts.get(sourceAccountId) : undefined;
  if (sourceAccount && (sourceAccount.status ?? 'active') !== 'active') {
    if (
      sourceAccount.status === 'disputed'
      && sourceAccount.activeDispute
      && ratio > 0
      && route.sourcePull
      && !isSourceRevealUnderway(newState, route)
    ) {
      const wakeSigner = getEntityLeaderState(newState).activeValidatorId || newState.config.validators[0];
      if (wakeSigner) {
        outputs.push({ entityId: newState.entityId, signerId: wakeSigner, entityTxs: [] });
      }
    }
    addMessage(
      newState,
      `🌉 Cross-j clear ${route.orderId} deferred: source Account ${sourceAccountId?.slice(-4) ?? ''} is not active`,
    );
    return true;
  }
  requestClearFromSourceHub(newState, route, Boolean(fill.cancelRemainder), outputs);
  return true;
};

/**
 * Book-owner entry point for a matched or cancelled cross-j order. Applies the
 * progress to the admitted route and book row, then hands the same progress
 * to the source Hub: locally when it is this Entity, otherwise as a durable
 * sibling output. Nothing here touches an Account frame.
 */
export const applyCrossJurisdictionOrderbookFill = (
  env: EntityRuntimeContext,
  newState: EntityState,
  instruction: CrossJurisdictionFillInstruction,
  outputs: EntityOutput[],
  storageChanges: RuntimeOverlayRecord[],
): void => {
  const data = buildCrossJurisdictionFillProgressData(instruction);
  applyCrossJurisdictionBookFillToState(env, newState, instruction.accountId, data, storageChanges);
  const sourceHub = normalizeEntityRef(instruction.route.source.counterpartyEntityId);
  if (sourceHub === normalizeEntityRef(newState.entityId)) {
    applySourceHubCrossJurisdictionFillProgress(env, newState, data, outputs, storageChanges);
    return;
  }
  outputs.push(buildCrossJurisdictionFillNoticeOutput(instruction));
};

export function applyCommittedCrossJurisdictionAccountTxFollowup(
  env: EntityRuntimeContext,
  newState: EntityState,
  counterpartyId: string,
  accountTx: AccountTx,
  outputs: EntityInput[],
  committedAt: number,
  swapOffersCreated: SwapOfferEvent[],
  storageChanges: RuntimeOverlayRecord[],
): boolean {
  if (accountTx.type === 'cross_pull_lock') {
    return queueBookAdmissionOnCommittedPull(
      env,
      newState,
      counterpartyId,
      accountTx,
      outputs,
      committedAt,
      swapOffersCreated,
      storageChanges,
    );
  }
  if (accountTx.type === 'cross_pull_close') {
    return applyCrossPullCloseFollowup(env, newState, counterpartyId, accountTx, outputs, storageChanges);
  }
  return false;
}
