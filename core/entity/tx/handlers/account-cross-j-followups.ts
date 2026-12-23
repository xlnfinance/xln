import { haltRuntimeFailure, rejectFailure } from "../../../protocol/errors/failure-taxonomy";
import { normalizeEntityRef } from '../account-key';
import { crossJurisdictionPullRole } from '../j-events-htlc/cross-jurisdiction-helpers';
import type { AccountTx } from '../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../types';
import {
  cloneCrossJurisdictionRoute,
  getCrossJurisdictionCommittedProofRatio,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../../extensions/cross-j/index';
import { isCrossJSourceClaimDue } from '../../../extensions/cross-j/deadlines';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/market';
import { crossJurisdictionRouteOffer } from '../../../extensions/cross-j/orderbook';
import { decodeHashLadderBinary } from '../../../protocol/htlc/hash-ladder';
import { createStructuredLogger, shortOrder } from '../../../support/logger';
import { addMessage } from '../../frame-events';
import { getEntityCollectionValueForWrite } from '../../state/persistent-collection-map';
import { buildCrossJurisdictionBookAdmissionOutput } from '../j-events-htlc/cross-j-outputs';
import { armCrossJurisdictionRoute, storeCrossJurisdictionRoute } from './cross-j/route-lifetime';
import type { SwapOfferEvent } from './account';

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
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  outputs: EntityInput[],
  swapOffersCreated: SwapOfferEvent[],
): void => {
  addMessage(state, `🌉 Cross-j swap ${route.orderId} committed by both Account legs`);
  // The user decides when its ACK arrives. A pair that opened too late to trade never enters the book, and its Pulls
  // close like those of any other order: the user asks this Hub, or starts a dispute.
  if (isCrossJSourceClaimDue(route, state.timestamp)) return;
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
): boolean => {
  const { crossJurisdiction: binding, crossJurisdictionRoute: carriedRoute, pullId } = accountTx.data;
  if (!carriedRoute) {
    if (!binding) return false;
    throw haltRuntimeFailure('CROSS_J_COMMITTED_PULL_ROUTE_MISSING', `CROSS_J_COMMITTED_PULL_ROUTE_MISSING:${pullId}`);
  }
  const carried = cloneCrossJurisdictionRoute(carriedRoute);
  const existing = newState.crossJurisdictionSwaps?.get(carried.orderId);
  if (existing?.routeHash && carried.routeHash && existing.routeHash.toLowerCase() !== carried.routeHash.toLowerCase()) {
    throw haltRuntimeFailure('CROSS_J_COMMITTED_PULL_ROUTE_CONFLICT', `CROSS_J_COMMITTED_PULL_ROUTE_CONFLICT:${carried.orderId}`);
  }
  const route = existing ? cloneCrossJurisdictionRoute({ ...existing, ...carried }) : carried;
  const role = crossJurisdictionPullRole(route, pullId, newState.entityId, counterpartyId);
  if (!role) {
    storeCrossJurisdictionRoute(newState, route);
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
): boolean => {
  const { pullId, binary, crossJurisdiction: { orderId } } = accountTx.data;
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
): boolean {
  if (accountTx.type === 'cross_pull_lock') {
    return queueBookAdmissionOnCommittedPull(newState, counterpartyId, accountTx, outputs, committedAt, swapOffersCreated);
  }
  if (accountTx.type === 'cross_pull_close') {
    return applyCrossPullCloseFollowup(newState, counterpartyId, accountTx);
  }
  return false;
}
