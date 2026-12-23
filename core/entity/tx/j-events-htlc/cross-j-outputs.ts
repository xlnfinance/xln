import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityInput } from '../../types';
import type { EntityTx } from '../../../types/entity-tx';
import { crossJurisdictionRouteSigner } from '../../../extensions/cross-j/boundary';
import { buildCrossJurisdictionFillNoticeTx } from '../../../extensions/cross-j/fill-notice';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/market';
import type { CrossJurisdictionFillInstruction } from '../../../extensions/cross-j/orderbook';
import { normalizeEntityRef } from '../../../support/boundary-guards';

export const crossJurisdictionRouteSignerHint = (
  route: CrossJurisdictionSwapRoute,
  entityId: string,
): string | null => crossJurisdictionRouteSigner(route, entityId);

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

/**
 * Take the order off another Entity's book. Naming the source Account asks for a confirmation, which
 * carries the final traded amounts and requests the clear.
 */
export const buildCrossJurisdictionBookRemovalOutput = (
  route: CrossJurisdictionSwapRoute,
  reason: string,
  sourceAccountId?: string,
): EntityInput => {
  const owner = crossJurisdictionBookOwnerRef(route);
  return buildCrossJurisdictionEntityOutput(owner, crossJurisdictionRouteSignerHint(route, owner), [{
    type: 'removeCrossJurisdictionBookOrder',
    data: {
      orderId: route.orderId,
      sourceEntityId: route.source.entityId,
      ...(sourceAccountId ? { sourceAccountId } : {}),
      route,
      reason,
    },
  }]);
};

/** Hub-internal fill progress from the canonical book owner to the source Hub. */
export const buildCrossJurisdictionFillNoticeOutput = (
  instruction: CrossJurisdictionFillInstruction,
): EntityInput => {
  const route = instruction.route;
  const sourceHub = normalizeEntityRef(route.source.counterpartyEntityId);
  const signerId = normalizeEntityRef(route.sourceHubSignerId || '');
  if (!sourceHub || !signerId) {
    throw haltRuntimeFailure("CROSS_J_FILL_NOTICE_SOURCE_HUB_MISSING", `CROSS_J_FILL_NOTICE_SOURCE_HUB_MISSING:${instruction.offerId}`);
  }
  return buildCrossJurisdictionEntityOutput(
    sourceHub,
    signerId,
    [buildCrossJurisdictionFillNoticeTx(instruction)],
  );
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

export const pushCrossJurisdictionEntityOutput = (
  outputs: EntityInput[],
  entityId: string,
  entityTxs: EntityTx[],
  signerId: string | null | undefined,
): void => {
  outputs.push(buildCrossJurisdictionEntityOutput(entityId, signerId, entityTxs));
};
