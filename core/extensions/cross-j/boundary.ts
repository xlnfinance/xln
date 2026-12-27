import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../entity/types';
import type { EntityTx } from '../../types/entity-tx';
import { getEffectiveEntityInputTxs } from '../../entity/consensus/output/envelope';
import { normalizeEntityRef } from '../../support/boundary-guards';

/**
 * Cross-j Entity effects travel only as one committed Runtime output. The
 * admissible Entity edges are the two sibling pairs committed by the route:
 *
 *   source user <-> target user
 *   source hub  <-> target hub / canonical book owner
 *
 * The two same-jurisdiction edges are bilateral Account machines, never Entity
 * messages. A raw cross-j EntityTx is never network-deliverable; Runtime wraps
 * it after the source Entity frame commits and authenticates the source Runtime.
 */
const CROSS_J_INTRA_RUNTIME_ENTITY_TX_TYPES = new Set<string>([
  'prepareCrossJurisdictionSwap',
  'materializeCrossJurisdictionSwap',
  'registerCrossJurisdictionSwap',
  'crossJurisdictionFillNotice',
  'requestCrossJurisdictionClear',
  'materializeCrossJurisdictionClear',
  'crossPullClose',
  'crossJurisdictionForceSiblingDispute',
  'orderbookSweepCrossJurisdiction',
  'admitCrossJurisdictionBookOrder',
  'removeCrossJurisdictionBookOrder',
]);

export const isCrossJurisdictionIntraRuntimeTx = (tx: EntityTx | { type?: unknown } | null | undefined): boolean =>
  CROSS_J_INTRA_RUNTIME_ENTITY_TX_TYPES.has(String(tx?.type || ''));

export const entityInputHasCrossJurisdictionIntraRuntimeTx = (
  input: Pick<EntityInput, 'entityTxs'> | null | undefined,
): boolean => input ? (
  (input.entityTxs ?? []).some(tx => tx.type === 'runtimeOutput' && tx.data.protocol === 'cross-j') ||
  getEffectiveEntityInputTxs(input).some(isCrossJurisdictionIntraRuntimeTx)
) : false;

const normalizeRuntimeRef = (value: unknown): string => String(value || '').trim().toLowerCase();

export type CrossJurisdictionRouteRuntimeResolver = (
  entityId: string,
  signerId: string,
) => string | null | undefined;

export type CrossJurisdictionRuntimeTopology = {
  sourceUserRuntimeId: string;
  targetUserRuntimeId: string;
  sourceHubRuntimeId: string;
  targetHubRuntimeId: string;
  userRuntimeId: string;
  hubRuntimeId: string;
};

export const extractCrossJurisdictionRouteFromTx = (
  tx: EntityTx | { data?: unknown } | null | undefined,
): CrossJurisdictionSwapRoute | null => {
  const data = (tx as { data?: unknown } | null | undefined)?.data;
  if (!data || typeof data !== 'object') return null;
  const route = (data as { route?: unknown }).route;
  if (!route || typeof route !== 'object' || Array.isArray(route)) return null;
  if (!('source' in route) || !('target' in route)) return null;
  return route as CrossJurisdictionSwapRoute;
};

/** Exact signed Profile owners needed to prove the two sibling Runtime cohorts. */
export const crossJurisdictionRouteProfileEntityIds = (
  route: CrossJurisdictionSwapRoute,
): string[] => [...new Set([
  normalizeEntityRef(route.source?.entityId),
  normalizeEntityRef(route.target?.counterpartyEntityId),
  normalizeEntityRef(route.source?.counterpartyEntityId),
  normalizeEntityRef(route.target?.entityId),
].filter(Boolean))];

/** Board signer committed by the route for one exact cross-j Entity owner. */
export const crossJurisdictionRouteSigner = (
  route: CrossJurisdictionSwapRoute,
  entityId: string,
): string | null => {
  const target = normalizeEntityRef(entityId);
  if (!target) return null;
  if (normalizeEntityRef(route.source.entityId) === target) return normalizeEntityRef(route.sourceSignerId) || null;
  if (normalizeEntityRef(route.source.counterpartyEntityId) === target) {
    return normalizeEntityRef(route.sourceHubSignerId) || null;
  }
  if (normalizeEntityRef(route.target.entityId) === target) return normalizeEntityRef(route.targetHubSignerId) || null;
  if (normalizeEntityRef(route.target.counterpartyEntityId) === target) {
    return normalizeEntityRef(route.targetSignerId) || null;
  }
  return null;
};

/** What an Entity knows of an order that may still open: the user's permission, else the stored route. */
export const crossJurisdictionOpeningRoute = (
  state: Pick<EntityState, 'crossJurisdictionAuthorizations' | 'crossJurisdictionSwaps'>,
  orderId: string,
): CrossJurisdictionSwapRoute | undefined =>
  state.crossJurisdictionAuthorizations?.get(orderId) ?? state.crossJurisdictionSwaps?.get(orderId);

export type CrossJurisdictionRouteEdge = Readonly<{
  /** The other Entity of the same side: of the user or of the Hub. */
  sibling: string;
  /** The other party of this Entity's own Account in the order. */
  partner: string;
  isHub: boolean;
}>;

export const crossJurisdictionRouteEdge = (
  { source, target }: CrossJurisdictionSwapRoute,
  entityId: string,
): CrossJurisdictionRouteEdge | undefined => {
  const sourceUser = normalizeEntityRef(source.entityId);
  const sourceHub = normalizeEntityRef(source.counterpartyEntityId);
  const targetUser = normalizeEntityRef(target.counterpartyEntityId);
  const targetHub = normalizeEntityRef(target.entityId);
  switch (normalizeEntityRef(entityId)) {
    case sourceUser: return { sibling: targetUser, partner: sourceHub, isHub: false };
    case targetUser: return { sibling: sourceUser, partner: targetHub, isHub: false };
    case sourceHub: return { sibling: targetHub, partner: sourceUser, isHub: true };
    case targetHub: return { sibling: sourceHub, partner: targetUser, isHub: true };
    default: return undefined;
  }
};

export const isCrossJurisdictionRouteParticipant = (
  route: CrossJurisdictionSwapRoute,
  entityId: string,
): boolean => {
  const participant = normalizeEntityRef(entityId);
  return Boolean(participant) && [
    route.source.entityId,
    route.source.counterpartyEntityId,
    route.target.entityId,
    route.target.counterpartyEntityId,
  ].some(candidate => normalizeEntityRef(candidate) === participant);
};

export const resolveCrossJurisdictionRuntimeTopology = (
  route: CrossJurisdictionSwapRoute,
  resolveRuntimeId: CrossJurisdictionRouteRuntimeResolver,
): CrossJurisdictionRuntimeTopology | null => {
  const sourceUserId = normalizeEntityRef(route.source?.entityId);
  const targetUserId = normalizeEntityRef(route.target?.counterpartyEntityId);
  const sourceHubId = normalizeEntityRef(route.source?.counterpartyEntityId);
  const targetHubId = normalizeEntityRef(route.target?.entityId);
  const sourceUserSignerId = normalizeEntityRef(route.sourceSignerId);
  const targetUserSignerId = normalizeEntityRef(route.targetSignerId);
  const sourceHubSignerId = normalizeEntityRef(route.sourceHubSignerId);
  const targetHubSignerId = normalizeEntityRef(route.targetHubSignerId);
  if (
    !sourceUserId || !targetUserId || sourceUserId === targetUserId ||
    !sourceHubId || !targetHubId || sourceHubId === targetHubId ||
    !sourceUserSignerId || !targetUserSignerId || !sourceHubSignerId || !targetHubSignerId
  ) return null;

  const sourceUserRuntimeId = normalizeRuntimeRef(resolveRuntimeId(sourceUserId, sourceUserSignerId));
  const targetUserRuntimeId = normalizeRuntimeRef(resolveRuntimeId(targetUserId, targetUserSignerId));
  const sourceHubRuntimeId = normalizeRuntimeRef(resolveRuntimeId(sourceHubId, sourceHubSignerId));
  const targetHubRuntimeId = normalizeRuntimeRef(resolveRuntimeId(targetHubId, targetHubSignerId));
  if (!sourceUserRuntimeId || !targetUserRuntimeId || !sourceHubRuntimeId || !targetHubRuntimeId) return null;
  if (sourceUserRuntimeId !== targetUserRuntimeId) return null;
  if (sourceHubRuntimeId !== targetHubRuntimeId) return null;
  if (sourceUserRuntimeId === sourceHubRuntimeId) return null;

  return {
    sourceUserRuntimeId,
    targetUserRuntimeId,
    sourceHubRuntimeId,
    targetHubRuntimeId,
    userRuntimeId: sourceUserRuntimeId,
    hubRuntimeId: sourceHubRuntimeId,
  };
};
