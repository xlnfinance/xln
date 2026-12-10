import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityInput } from '../../entity/types';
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
  'crossJurisdictionSalvage',
  'crossJurisdictionForceSiblingDispute',
  'orderbookSweepCrossJurisdiction',
  'admitCrossJurisdictionBookOrder',
  'removeCrossJurisdictionBookOrder',
  'crossJurisdictionBookOrderRemoved',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const isCrossJurisdictionIntraRuntimeTx = (tx: EntityTx | { type?: unknown } | null | undefined): boolean => {
  if (!isRecord(tx) || !Object.hasOwn(tx, 'type')) return false;
  const txType = tx['type'];
  return typeof txType === 'string' && CROSS_J_INTRA_RUNTIME_ENTITY_TX_TYPES.has(txType);
};

export const entityInputHasCrossJurisdictionIntraRuntimeTx = (
  input: Pick<EntityInput, 'entityTxs'> | null | undefined,
): boolean => {
  if (!isRecord(input)) return false;
  const txs = Array.isArray(input.entityTxs) ? input.entityTxs : [];
  const hasRuntimeOutputCrossJ = txs.some(
    (tx) =>
      isRecord(tx) &&
      Object.hasOwn(tx, 'type') &&
      tx['type'] === 'runtimeOutput' &&
      isRecord(tx['data']) &&
      Object.hasOwn(tx['data'], 'protocol') &&
      tx['data']['protocol'] === 'cross-j',
  );
  if (hasRuntimeOutputCrossJ) return true;
  const safeTxs = txs.filter(
    (tx): tx is EntityTx =>
      isRecord(tx) && (tx['type'] !== 'runtimeOutput' || isRecord(tx['data'])),
  );
  return getEffectiveEntityInputTxs({ entityTxs: safeTxs }).some(isCrossJurisdictionIntraRuntimeTx);
};

const normalizeRuntimeRef = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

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
  if (!isRecord(tx) || !Object.hasOwn(tx, 'data')) return null;
  const data = tx['data'];
  if (!isRecord(data) || !Object.hasOwn(data, 'route')) return null;
  const route = data['route'];
  return isRecord(route) ? (route as unknown as CrossJurisdictionSwapRoute) : null;
};

/** Exact signed Profile owners needed to prove the two sibling Runtime cohorts. */
export const crossJurisdictionRouteProfileEntityIds = (
  route: CrossJurisdictionSwapRoute,
): string[] => {
  if (!isRecord(route)) return [];
  const source = isRecord(route.source) ? route.source : null;
  const target = isRecord(route.target) ? route.target : null;
  return [...new Set([
    normalizeEntityRef(source?.['entityId']),
    normalizeEntityRef(target?.['counterpartyEntityId']),
    normalizeEntityRef(source?.['counterpartyEntityId']),
    normalizeEntityRef(target?.['entityId']),
  ].filter(Boolean))];
};

/** Board signer committed by the route for one exact cross-j Entity owner. */
export const crossJurisdictionRouteSigner = (
  route: CrossJurisdictionSwapRoute,
  entityId: string,
): string | null => {
  if (!isRecord(route)) return null;
  const source = isRecord(route.source) ? route.source : null;
  const target = isRecord(route.target) ? route.target : null;
  const targetEntity = normalizeEntityRef(entityId);
  if (!targetEntity) return null;
  if (normalizeEntityRef(source?.['entityId']) === targetEntity) {
    return normalizeEntityRef(route.sourceSignerId) || null;
  }
  if (normalizeEntityRef(source?.['counterpartyEntityId']) === targetEntity) {
    return normalizeEntityRef(route.sourceHubSignerId) || null;
  }
  if (normalizeEntityRef(target?.['entityId']) === targetEntity) {
    return normalizeEntityRef(route.targetHubSignerId) || null;
  }
  if (normalizeEntityRef(target?.['counterpartyEntityId']) === targetEntity) {
    return normalizeEntityRef(route.targetSignerId) || null;
  }
  return null;
};

export const isCrossJurisdictionSiblingPair = (
  route: CrossJurisdictionSwapRoute,
  sourceEntityId: string,
  targetEntityId: string,
): boolean => {
  if (!isRecord(route)) return false;
  const source = normalizeEntityRef(sourceEntityId);
  const target = normalizeEntityRef(targetEntityId);
  if (!source || !target || source === target) return false;
  const routeSource = isRecord(route.source) ? route.source : null;
  const routeTarget = isRecord(route.target) ? route.target : null;
  const sourceUser = normalizeEntityRef(routeSource?.['entityId']);
  const targetUser = normalizeEntityRef(routeTarget?.['counterpartyEntityId']);
  const sourceHub = normalizeEntityRef(routeSource?.['counterpartyEntityId']);
  const targetHub = normalizeEntityRef(routeTarget?.['entityId']);
  return (
    (source === sourceUser && target === targetUser) ||
    (source === targetUser && target === sourceUser) ||
    (source === sourceHub && target === targetHub) ||
    (source === targetHub && target === sourceHub)
  );
};

export const isCrossJurisdictionRouteParticipant = (
  route: CrossJurisdictionSwapRoute,
  entityId: string,
): boolean => {
  if (!isRecord(route)) return false;
  const participant = normalizeEntityRef(entityId);
  const source = isRecord(route.source) ? route.source : null;
  const target = isRecord(route.target) ? route.target : null;
  return Boolean(participant) && [
    source?.['entityId'],
    source?.['counterpartyEntityId'],
    target?.['entityId'],
    target?.['counterpartyEntityId'],
    route.bookOwnerEntityId,
    route.hubEntityId,
  ].some(candidate => normalizeEntityRef(candidate) === participant);
};

export const resolveCrossJurisdictionRuntimeTopology = (
  route: CrossJurisdictionSwapRoute,
  resolveRuntimeId: CrossJurisdictionRouteRuntimeResolver,
): CrossJurisdictionRuntimeTopology | null => {
  if (!isRecord(route) || typeof resolveRuntimeId !== 'function') return null;
  const source = isRecord(route.source) ? route.source : null;
  const target = isRecord(route.target) ? route.target : null;
  const sourceUserId = normalizeEntityRef(source?.['entityId']);
  const targetUserId = normalizeEntityRef(target?.['counterpartyEntityId']);
  const sourceHubId = normalizeEntityRef(source?.['counterpartyEntityId']);
  const targetHubId = normalizeEntityRef(target?.['entityId']);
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

  const bookOwnerId = normalizeEntityRef(route.bookOwnerEntityId || source?.['counterpartyEntityId'] || route.hubEntityId);
  if (bookOwnerId) {
    const bookOwnerSignerId = bookOwnerId === sourceHubId
      ? sourceHubSignerId
      : bookOwnerId === targetHubId
        ? targetHubSignerId
        : '';
    if (!bookOwnerSignerId) return null;
    const bookOwnerRuntimeId = normalizeRuntimeRef(resolveRuntimeId(bookOwnerId, bookOwnerSignerId));
    if (!bookOwnerRuntimeId || bookOwnerRuntimeId !== sourceHubRuntimeId) return null;
  }

  return {
    sourceUserRuntimeId,
    targetUserRuntimeId,
    sourceHubRuntimeId,
    targetHubRuntimeId,
    userRuntimeId: sourceUserRuntimeId,
    hubRuntimeId: sourceHubRuntimeId,
  };
};
