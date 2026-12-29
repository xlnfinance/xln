import { haltRuntimeFailure, rejectFailure } from "../../../protocol/errors/failure-taxonomy";
import { normalizeEntityRef } from '../account-key';
import { crossJurisdictionPullRole } from '../j-events-htlc/cross-jurisdiction-helpers';
import type { AccountTx } from '../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityCandidateEffect, EntityInput, EntityState } from '../../types';
import {
  buildCrossJurisdictionPullBinding,
  cloneCrossJurisdictionRoute,
  crossJurisdictionLegPull,
  getCrossJurisdictionCommittedFillAmounts,
  getCrossJurisdictionCommittedProofRatio,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../../extensions/cross-j/index';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/market';
import { crossJurisdictionRouteOffer } from '../../../extensions/cross-j/orderbook';
import { decodeHashLadderBinary } from '../../../protocol/htlc/hash-ladder';
import { createStructuredLogger, shortOrder } from '../../../support/logger';
import { addMessage } from '../../frame-events';
import { getEntityCollectionValueForWrite } from '../../state/persistent-collection-map';
import { buildCrossJurisdictionBookAdmissionOutput } from '../j-events-htlc/cross-j-outputs';
import { armCrossJurisdictionRoute, storeCrossJurisdictionRoute } from './cross-j/route-lifetime';
import type { AccountTxTarget, SwapOfferEvent } from './account';

const crossJFollowupLog = createStructuredLogger('crossj.followup');

/** True when the route is already closed. The same close may come again, another one may not. */
const isTerminalPullReplay = (route: CrossJurisdictionSwapRoute, fillRatio: number): boolean => {
  if (!isCrossJurisdictionTerminalStatus(route.status)) return false;
  const closed = getCrossJurisdictionCommittedProofRatio(route);
  if (closed !== fillRatio) {
    throw haltRuntimeFailure("CROSS_J_TERMINAL_PULL_REPLAY_MISMATCH", `CROSS_J_TERMINAL_PULL_REPLAY_MISMATCH: route=${route.orderId} ratio=${fillRatio} closed=${closed}`);
  }
  return true;
};

const assertCrossPullCloseAllowed = (
  route: CrossJurisdictionSwapRoute,
  fillRatio: number,
  leg: 'source' | 'target',
  hubCommitted: boolean,
): void => {
  // The Account has verified the ladder opening against the committed Pull, so only progress is left to judge:
  // the ratio never rolls back below what this mirror already recorded. A user hears it from the Hub and refuses
  // both closes. A Hub wrote its own close, and there it is a broken invariant.
  const committedRatio = getCrossJurisdictionCommittedProofRatio(route);
  if (fillRatio < committedRatio) {
    const detail = `CROSS_J_PULL_CLOSE_ROLLBACK: route=${route.orderId} ratio=${fillRatio} informed=${committedRatio}`;
    throw hubCommitted
      ? haltRuntimeFailure('CROSS_J_PULL_CLOSE_ROLLBACK', detail)
      : rejectFailure('CROSS_J_PULL_CLOSE_ROLLBACK', detail);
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
): 'settled' | 'cancelled' => {
  if (route.status !== 'clearing') {
    // The Hub-authored atomic Account close is the authoritative transition.
    // Either bilateral participant may still have a resting route projection
    // when that same frame commits, so materialize clearing before settlement.
    transitionCrossJurisdictionRouteStatus(route, 'clearing', updatedAt);
  }
  const terminal = fillRatio > 0 ? 'settled' : 'cancelled';
  transitionCrossJurisdictionRouteStatus(route, terminal, updatedAt);
  return terminal;
};

const admitCommittedSourcePullToBook = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  outputs: EntityInput[],
  swapOffersCreated: SwapOfferEvent[],
): void => {
  addMessage(state, `🌉 Cross-j swap ${route.orderId} committed by both Account legs`);
  if (crossJurisdictionBookOwnerRef(route) === normalizeEntityRef(state.entityId)) {
    swapOffersCreated.push(crossJurisdictionRouteOffer(route));
  } else {
    outputs.push(buildCrossJurisdictionBookAdmissionOutput(route));
  }
};

const queueBookAdmissionOnCommittedPull = (
  newState: EntityState,
  counterpartyId: string,
  accountTx: Extract<AccountTx, { type: 'cross_pull_lock' }>,
  outputs: EntityInput[],
  committedAt: number,
  swapOffersCreated: SwapOfferEvent[],
  accountTxs: AccountTxTarget[],
): boolean => {
  // The Account validated the whole route before it committed this Pull.
  const carried = cloneCrossJurisdictionRoute(accountTx.data.route);
  const existing = newState.crossJurisdictionSwaps?.get(carried.orderId);
  if (existing?.routeHash && carried.routeHash && existing.routeHash.toLowerCase() !== carried.routeHash.toLowerCase()) {
    throw haltRuntimeFailure('CROSS_J_COMMITTED_PULL_ROUTE_CONFLICT', `CROSS_J_COMMITTED_PULL_ROUTE_CONFLICT:${carried.orderId}`);
  }
  const route = existing ? cloneCrossJurisdictionRoute({ ...existing, ...carried }) : carried;
  const pullId = crossJurisdictionLegPull(route, accountTx.data.leg)?.pullId;
  const role = pullId === undefined ? undefined : crossJurisdictionPullRole(route, pullId, newState.entityId, counterpartyId);
  if (pullId === undefined || !role) {
    storeCrossJurisdictionRoute(newState, route);
    return false;
  }
  const mergeMissingPullDescriptors = (base: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute => {
    const updated = cloneCrossJurisdictionRoute(base);
    let changed = false;
    if (!updated.sourcePull && carried.sourcePull) {
      const clonedSource = cloneCrossJurisdictionRoute(carried).sourcePull;
      if (clonedSource) {
        updated.sourcePull = clonedSource;
        changed = true;
      }
    }
    if (!updated.targetPull && carried.targetPull) {
      const clonedTarget = cloneCrossJurisdictionRoute(carried).targetPull;
      if (clonedTarget) {
        updated.targetPull = clonedTarget;
        changed = true;
      }
    }
    if (!updated.routeHash && carried.routeHash) {
      updated.routeHash = carried.routeHash;
      changed = true;
    }
    if (changed) storeCrossJurisdictionRoute(newState, updated);
    return updated;
  };
  if (role.localIsHub && existing?.openingRefusal !== undefined) {
    // Only a wallet that broke the pair signs one half of an order that did not open. The order stays over: it trades in
    // no book and its secret is never revealed, so either Hub frees its locked leg by a zero close.
    const bindingRoute = mergeMissingPullDescriptors(existing);
    accountTxs.push({
      accountId: counterpartyId,
      tx: {
        type: 'cross_pull_close',
        data: { pullId, crossJurisdiction: buildCrossJurisdictionPullBinding(bindingRoute, role.leg), binary: '0x' },
      },
    });
    return true;
  }
  if (!role.localIsHub) {
    // If the opening was already refused here, the permission was intentionally deleted; persist any
    // missing Pull descriptors from the committed lock while keeping cancelled + openingRefusal so
    // cooperative zero-close, disputes, and sweep continue to recognize the live Pull.
    if (existing?.openingRefusal !== undefined) {
      mergeMissingPullDescriptors(existing);
      return true;
    }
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
  storeCrossJurisdictionRoute(newState, route);

  // The source Hub's committed frame already proves that both proposals and both ACKs were admitted. The book waits for
  // it, because a fill ends in a disclosed witness, and one disclosed before the Source answer pays the user on Target
  // with no Source lock behind it (`eager_reveal_loses` in proofs/lean/CrossJ.lean).
  if (role.leg === 'source' && role.localIsHub) {
    admitCommittedSourcePullToBook(newState, route, outputs, swapOffersCreated);
  }
  return true;
};

const applyCrossPullCloseFollowup = (
  newState: EntityState,
  counterpartyId: string,
  accountTx: Extract<AccountTx, { type: 'cross_pull_close' }>,
  candidateEffects: EntityCandidateEffect[],
): boolean => {
  const { pullId, binary, executionAmount, crossJurisdiction: { orderId } } = accountTx.data;
  const { fillRatio } = decodeHashLadderBinary(binary);
  const routes = newState.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, orderId);
  const role = route && crossJurisdictionPullRole(route, pullId, newState.entityId, counterpartyId);
  if (!route || !role) {
    throw haltRuntimeFailure('CROSS_J_PULL_CLOSE_ROUTE_MISSING', `CROSS_J_PULL_CLOSE_ROUTE_MISSING: pull=${pullId} order=${orderId}`);
  }
  if (isTerminalPullReplay(route, fillRatio)) return true;
  assertCrossPullCloseAllowed(route, fillRatio, role.leg, role.localIsHub);
  route.cumulativeFillRatio = fillRatio;
  transitionTargetLegTerminal(route, newState.timestamp, fillRatio);
  armCrossJurisdictionRoute(newState, route);
  if (!role.localIsHub) {
    // The user's mirror is forgotten soon after the close, so the amounts that really moved are told now.
    const { filledSourceAmount, filledTargetAmount } = getCrossJurisdictionCommittedFillAmounts(route);
    candidateEffects.push({
      kind: 'runtimeEvent',
      eventName: 'CrossSwapClosed',
      data: {
        entityId: newState.entityId,
        counterpartyId,
        orderId,
        leg: role.leg,
        sourceEntityId: route.source.entityId,
        sourceJurisdiction: route.source.jurisdiction,
        sourceTokenId: route.source.tokenId,
        sourceAmount: executionAmount ?? filledSourceAmount,
        targetEntityId: route.target.counterpartyEntityId,
        targetJurisdiction: route.target.jurisdiction,
        targetTokenId: route.target.tokenId,
        targetAmount: filledTargetAmount,
      },
    });
  }
  crossJFollowupLog.debug(role.leg === 'source' ? 'pull.close.source_hub_committed' : 'pull.close.settled', {
    route: shortOrder(route.orderId, 12),
    ratio: fillRatio,
  });
  return true;
};

export function applyCommittedCrossJurisdictionAccountTxFollowup(
  newState: EntityState,
  counterpartyId: string,
  accountTx: AccountTx,
  outputs: EntityInput[],
  committedAt: number,
  swapOffersCreated: SwapOfferEvent[],
  accountTxs: AccountTxTarget[],
  candidateEffects: EntityCandidateEffect[] = [],
): boolean {
  if (accountTx.type === 'cross_pull_lock') {
    return queueBookAdmissionOnCommittedPull(
      newState, counterpartyId, accountTx, outputs, committedAt, swapOffersCreated, accountTxs,
    );
  }
  if (accountTx.type === 'cross_pull_close') {
    return applyCrossPullCloseFollowup(newState, counterpartyId, accountTx, candidateEffects);
  }
  return false;
}
