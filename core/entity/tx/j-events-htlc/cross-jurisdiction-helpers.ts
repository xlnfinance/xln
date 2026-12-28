import { normalizeEntityRef } from '../account-key';
import {
  cloneCrossJurisdictionRoute,
  isCrossJurisdictionRouteTransitionAllowed,
  isCrossJurisdictionTerminalStatus,
} from '../../../extensions/cross-j';
import {
  getJurisdictionStackId,
  isJurisdictionStackRef,
} from '../../../jurisdiction/machine/jurisdiction-runtime';
import { safeStringify } from '../../../protocol/serialization';
import { uncommittedAccountTxs } from '../../../account/input/mempool';
import type { AccountReplica } from '../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { findLiveSourcePull } from '../../../extensions/cross-j/pull-binding';
import { halt } from '../processing/failures';
import { crossJurisdictionRouteSigner } from '../../../extensions/cross-j/boundary';
import type { EntityState } from '../../types';

/** A pull belongs to one bilateral Account. Its role is fixed by the published route. */
export const crossJurisdictionPullRole = (
  route: CrossJurisdictionSwapRoute,
  pullId: string,
  entityId: string,
  counterpartyId: string,
): { leg: 'source' | 'target'; localIsHub: boolean } | undefined => {
  const local = normalizeEntityRef(entityId);
  const peer = normalizeEntityRef(counterpartyId);
  const roles = [
    ['source', route.sourcePull, route.source.counterpartyEntityId, route.source.entityId],
    ['target', route.targetPull, route.target.entityId, route.target.counterpartyEntityId],
  ] as const;
  for (const [leg, pull, hubId, userId] of roles) {
    if (pull?.pullId !== pullId) continue;
    const hub = normalizeEntityRef(hubId);
    const user = normalizeEntityRef(userId);
    if (local === hub && peer === user) return { leg, localIsHub: true };
    if (local === user && peer === hub) return { leg, localIsHub: false };
  }
  return undefined;
};

/** This Entity's side of the Account with the Source Pull, or undefined when it is no party of that leg. */
export const sourceAccountOf = (
  state: Pick<EntityState, 'entityId' | 'accounts'>,
  { source }: CrossJurisdictionSwapRoute,
): AccountReplica | undefined => {
  const self = normalizeEntityRef(state.entityId);
  const user = normalizeEntityRef(source.entityId);
  const hub = normalizeEntityRef(source.counterpartyEntityId);
  if (self !== user && self !== hub) return undefined;
  return state.accounts.get(self === user ? hub : user);
};

/**
 * The route of an order that lives in this Account as a source Pull, or undefined when no such Pull is live.
 * The Entity record owns the route, so a live Pull without its exact record is corrupted committed state.
 */
export const liveSourceOrderRoute = (
  state: Pick<EntityState, 'accounts' | 'crossJurisdictionSwaps'>,
  accountId: string,
  orderId: string,
): CrossJurisdictionSwapRoute | undefined => {
  const account = state.accounts.get(accountId);
  const binding = account && findLiveSourcePull(account.state, orderId)?.crossJurisdiction;
  if (!binding) return undefined;
  const route = state.crossJurisdictionSwaps?.get(orderId);
  if (route?.routeHash?.toLowerCase() !== binding.routeHash.toLowerCase()) {
    throw halt('CROSS_J_LIVE_ORDER_ROUTE_MISSING', orderId);
  }
  return route;
};

export const mergeCrossJurisdictionRoute = (
  existing: CrossJurisdictionSwapRoute | undefined,
  next: CrossJurisdictionSwapRoute,
): CrossJurisdictionSwapRoute => ({
  ...cloneCrossJurisdictionRoute(existing ?? next),
  ...cloneCrossJurisdictionRoute(next),
});

/** The route hash does not cover the Pulls: one order is the same only when its Pulls are the same too. */
export const isSameCrossJurisdictionOpening = (
  left: CrossJurisdictionSwapRoute,
  right: CrossJurisdictionSwapRoute,
): boolean => {
  const opening = (route: CrossJurisdictionSwapRoute): string => {
    const { routeHash, sourcePull, targetPull } = cloneCrossJurisdictionRoute(route);
    return safeStringify([normalizeEntityRef(routeHash), sourcePull, targetPull]);
  };
  return opening(left) === opening(right);
};

export const validateCrossJurisdictionRouteTransition = (
  existing: CrossJurisdictionSwapRoute | undefined,
  next: CrossJurisdictionSwapRoute,
): string | null => {
  if (!existing) return null;
  if (existing.routeHash && next.routeHash && existing.routeHash.toLowerCase() !== next.routeHash.toLowerCase()) {
    return 'route hash mismatch';
  }
  if (isCrossJurisdictionTerminalStatus(existing.status)) {
    return `terminal state ${existing.status}`;
  }
  if (!isCrossJurisdictionRouteTransitionAllowed(existing.status, next.status)) {
    return `invalid transition ${existing.status}->${next.status}`;
  }
  return null;
};

export const validateCrossJurisdictionLocalBinding = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): string | null => {
  const local = normalizeEntityRef(state.entityId);
  const { jurisdiction, validators } = state.config;
  if (!jurisdiction) return 'local jurisdiction unknown';

  const leg = [route.source, route.target].find(({ entityId, counterpartyEntityId }) =>
    normalizeEntityRef(entityId) === local || normalizeEntityRef(counterpartyEntityId) === local);
  if (!leg) return null;

  const expected = String(leg.jurisdiction || '').trim();
  if (!expected) return 'route jurisdiction missing';
  if (!isJurisdictionStackRef(expected)) return `route jurisdiction must be stack ref, got ${expected}`;
  if (getJurisdictionStackId(jurisdiction).toLowerCase() !== expected.toLowerCase()) {
    return `route jurisdiction ${expected} does not match local jurisdiction ${jurisdiction.name}`;
  }
  const signer = crossJurisdictionRouteSigner(route, local);
  if (signer && validators.length > 0 && !validators.some(validator => normalizeEntityRef(validator) === signer)) {
    return `route signer ${signer} is not a validator for local entity`;
  }
  return null;
};

export const accountHasCrossPullCloseQueued = (
  account: AccountReplica,
  pullId: string,
): boolean => uncommittedAccountTxs(account).some(tx => tx.type === 'cross_pull_close' && tx.data.pullId === pullId);
