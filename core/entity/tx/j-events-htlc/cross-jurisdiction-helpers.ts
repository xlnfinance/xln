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
import type { AccountTx } from '../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { findLiveSourcePull } from '../../../extensions/cross-j/pull-binding';
import { haltRuntimeFailure } from '../../../protocol/errors/failure-taxonomy';
import * as crossJurisdictionBoundary from '../../../extensions/cross-j/boundary';
import type { EntityState } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';

/** A pull belongs to one bilateral Account. Its role is fixed by the published route. */
export const crossJurisdictionPullRole = (
  route: CrossJurisdictionSwapRoute,
  pullId: string,
  entityId: string,
  counterpartyId: string,
): { leg: 'source' | 'target'; localIsHub: boolean } | undefined => {
  const local = normalizeEntityRef(entityId);
  const peer = normalizeEntityRef(counterpartyId);
  if (route.sourcePull?.pullId === pullId) {
    const hub = normalizeEntityRef(route.source.counterpartyEntityId);
    const user = normalizeEntityRef(route.source.entityId);
    if (local === hub && peer === user) return { leg: 'source', localIsHub: true };
    if (local === user && peer === hub) return { leg: 'source', localIsHub: false };
  }
  if (route.targetPull?.pullId === pullId) {
    const hub = normalizeEntityRef(route.target.entityId);
    const user = normalizeEntityRef(route.target.counterpartyEntityId);
    if (local === hub && peer === user) return { leg: 'target', localIsHub: true };
    if (local === user && peer === hub) return { leg: 'target', localIsHub: false };
  }
  return undefined;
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
    throw haltRuntimeFailure('CROSS_J_LIVE_ORDER_ROUTE_MISSING', `CROSS_J_LIVE_ORDER_ROUTE_MISSING:${orderId}`);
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

export const isCrossJurisdictionRouteParticipant = (
  entityId: string,
  route: CrossJurisdictionSwapRoute,
): boolean => crossJurisdictionBoundary.isCrossJurisdictionRouteParticipant(route, entityId);

export const canonicalizeCrossJurisdictionRouteForKnownEntities = (
  env: EntityRuntimeContext,
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): CrossJurisdictionSwapRoute => {
  void env;
  void state;
  // Jurisdiction labels are part of route identity and may be local aliases for
  // the same chain/depository. Rewriting them after signing changes routeHash
  // and breaks prepared pull commitments. Identity binding is enforced below.
  return route;
};

const jurisdictionIdentityKey = (jurisdiction: { name?: string; chainId?: number; depositoryAddress?: string } | undefined | null): string => {
  if (!jurisdiction) return '';
  return getJurisdictionStackId(jurisdiction);
};

const routeJurisdictionMatchesLocal = (
  state: EntityState,
  routeJurisdictionName: string,
): boolean => {
  const local = state.config?.jurisdiction;
  if (!local) return false;
  const localKey = jurisdictionIdentityKey(local);
  return Boolean(localKey && localKey.toLowerCase() === routeJurisdictionName.trim().toLowerCase());
};

const routeSignerHintForLocalEntity = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): string | null => {
  const local = normalizeEntityRef(state.entityId);
  if (normalizeEntityRef(route.source.entityId) === local) return normalizeEntityRef(route.sourceSignerId);
  if (normalizeEntityRef(route.source.counterpartyEntityId) === local) return normalizeEntityRef(route.sourceHubSignerId);
  if (normalizeEntityRef(route.target.entityId) === local) return normalizeEntityRef(route.targetHubSignerId);
  if (normalizeEntityRef(route.target.counterpartyEntityId) === local) return normalizeEntityRef(route.targetSignerId);
  return null;
};

export const validateCrossJurisdictionLocalBinding = (
  env: EntityRuntimeContext,
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): string | null => {
  void env;
  const local = normalizeEntityRef(state.entityId);
  if (!state.config?.jurisdiction) return 'local jurisdiction unknown';

  const sourceParticipant =
    normalizeEntityRef(route.source.entityId) === local ||
    normalizeEntityRef(route.source.counterpartyEntityId) === local;
  const targetParticipant =
    normalizeEntityRef(route.target.entityId) === local ||
    normalizeEntityRef(route.target.counterpartyEntityId) === local;
  if (!sourceParticipant && !targetParticipant) return null;

  const expected = sourceParticipant
    ? String(route.source.jurisdiction || '').trim()
    : String(route.target.jurisdiction || '').trim();
  if (!expected) return 'route jurisdiction missing';
  if (!isJurisdictionStackRef(expected)) return `route jurisdiction must be stack ref, got ${expected}`;
  if (!routeJurisdictionMatchesLocal(state, expected)) {
    return `route jurisdiction ${expected} does not match local jurisdiction ${state.config.jurisdiction.name}`;
  }
  const signerHint = routeSignerHintForLocalEntity(state, route);
  if (signerHint) {
    const validators = new Set((state.config.validators || []).map(normalizeEntityRef).filter(Boolean));
    if (validators.size > 0 && !validators.has(signerHint)) {
      return `route signer ${signerHint} is not a validator for local entity`;
    }
  }
  return null;
};

type AccountStateFromEntity = EntityState['accounts'] extends ReadonlyMap<string, infer T> ? T : never;

export const accountHasCrossPullCloseQueued = (
  account: AccountStateFromEntity,
  pullId: string,
): boolean => {
  const isResolve = (tx: AccountTx): boolean =>
    tx.type === 'cross_pull_close' && tx.data.pullId === pullId;
  return account.mempool.some(isResolve) ||
    Boolean(account.pendingFrame?.accountTxs?.some(isResolve));
};
