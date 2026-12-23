import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityInput } from '../../types';
import type { EntityTx } from '../../../types/entity-tx';
import { crossJurisdictionRouteSigner } from '../../../extensions/cross-j/boundary';
import { getCrossJurisdictionExecutedAmounts } from '../../../extensions/cross-j';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/market';
import { normalizeEntityRef } from '../../../support/boundary-guards';

export const buildCrossJurisdictionEntityOutput = (
  entityId: string,
  signerId: string | null | undefined,
  entityTxs: EntityTx[],
): EntityInput => {
  const normalizedEntityId = normalizeEntityRef(entityId);
  const normalizedSignerId = normalizeEntityRef(signerId || '');
  if (!normalizedEntityId || !normalizedSignerId) {
    throw haltRuntimeFailure("CROSS_J_ENTITY_OUTPUT_ROUTE_MISSING", `CROSS_J_ENTITY_OUTPUT_ROUTE_MISSING:${normalizedEntityId || 'entity'}:${normalizedSignerId || 'signer'}`);
  }

  // Cross-J routes commit every destination signer before either Account leg
  // can settle. Runtime resolves transport only after this Entity output is
  // committed; pure Entity replay never consults gossip or private keys.
  return {
    entityId: normalizedEntityId,
    signerId: normalizedSignerId,
    entityTxs,
  };
};

/**
 * Another Entity's book may still trade this order: until it confirms the removal, the traded amounts here
 * are not final, so neither a clear nor a source claim may use them.
 */
export const awaitsCrossJurisdictionBookRemoval = (entityId: string, route: CrossJurisdictionSwapRoute): boolean =>
  (route.status === 'resting' || route.status === 'partially_filled')
  && crossJurisdictionBookOwnerRef(route) !== normalizeEntityRef(entityId);

const crossJurisdictionBookOwnerOutput = (
  route: CrossJurisdictionSwapRoute,
  type: 'admitCrossJurisdictionBookOrder' | 'removeCrossJurisdictionBookOrder',
): EntityInput => {
  const owner = crossJurisdictionBookOwnerRef(route);
  return buildCrossJurisdictionEntityOutput(owner, crossJurisdictionRouteSigner(route, owner), [
    { type, data: { orderId: route.orderId } },
  ]);
};

/** Let the order trade in another Entity's book, which registered the same order. */
export const buildCrossJurisdictionBookAdmissionOutput = (route: CrossJurisdictionSwapRoute): EntityInput =>
  crossJurisdictionBookOwnerOutput(route, 'admitCrossJurisdictionBookOrder');

/** Take the order off another Entity's book. The answer is a fill notice with the final traded amounts. */
export const buildCrossJurisdictionBookRemovalOutput = (route: CrossJurisdictionSwapRoute): EntityInput =>
  crossJurisdictionBookOwnerOutput(route, 'removeCrossJurisdictionBookOrder');

/** What the book traded so far, from its Hub to the source Hub. */
export const buildCrossJurisdictionFillNoticeOutput = (
  route: CrossJurisdictionSwapRoute,
  cancelRemainder: boolean,
): EntityInput => {
  const executed = getCrossJurisdictionExecutedAmounts(route);
  return buildCrossJurisdictionEntityOutput(route.source.counterpartyEntityId, route.sourceHubSignerId, [{
    type: 'crossJurisdictionFillNotice',
    data: {
      orderId: route.orderId,
      fillSeq: route.fillSeq ?? 0,
      cumulativeExecutionSourceAmount: executed.source,
      cumulativeExecutionTargetAmount: executed.target,
      cancelRemainder,
    },
  }]);
};

/** Exact Account protocol output; publication revalidates its bilateral route. */
export const buildAccountEntityOutput = (
  entityId: string,
  signerId: string,
  entityTxs: EntityTx[],
): EntityInput => ({
  entityId: normalizeEntityRef(entityId),
  signerId: normalizeEntityRef(signerId),
  entityTxs,
});
