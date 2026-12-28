import { refuse } from '../../processing/failures';

import { handlePrepareDispute } from '../dispute';
import { normalizeEntityRef } from '../../account-key';
import { crossJurisdictionRouteEdge } from '../../../../extensions/cross-j/boundary';
import type { EntityTxHandler } from '../../apply';

/**
 * Sibling-leg dispute fanout (must-close).
 *
 * Invariant: observing DisputeStarted on any live cross-j leg MUST start the
 * sibling Account's dispute clock in the same runtime. The pair is atomic only
 * off chain: two chains cannot commit together, so there each leg settles by
 * its own registry slot and silence settles 0. Clocks start together so that
 * Source and Target can each publish within the beneficiary-side window of
 * their own Account dispute.
 *
 * A command whose route this Entity does not hold, or holds in another role, is
 * refused. A route is forgotten only when neither Account holds its Pull.
 */
export const handleCrossJurisdictionForceSiblingDisputeEntityTx: EntityTxHandler<'crossJurisdictionForceSiblingDispute'> = (newState, { data }, env, options) => {
  const { routeId, observedCounterpartyEntityId } = data;
  const self = normalizeEntityRef(newState.entityId);
  const route = newState.crossJurisdictionSwaps?.get(routeId);
  if (!route) throw refuse('CROSS_J_SIBLING_DISPUTE_ROUTE_MISSING', routeId);
  if (!route.sourcePull || !route.targetPull) throw refuse('CROSS_J_SIBLING_DISPUTE_PULLS_MISSING', routeId);
  const counterpartyEntityId = crossJurisdictionRouteEdge(route, self)?.partner;
  if (!counterpartyEntityId) throw refuse('CROSS_J_SIBLING_DISPUTE_NOT_PARTICIPANT', routeId, `self=${self}`);
  // Fanout evidence names a party of the other leg, never the local Account to dispute. An Entity in both legs is not
  // a cross-j role: reject it rather than guess.
  const observed = normalizeEntityRef(observedCounterpartyEntityId || '');
  const otherLegs = [route.source, route.target]
    .map(leg => [normalizeEntityRef(leg.entityId), normalizeEntityRef(leg.counterpartyEntityId)])
    .filter(parties => !parties.includes(self));
  if (!observed || otherLegs.length !== 1 || !otherLegs[0]?.includes(observed)) {
    throw refuse('CROSS_J_SIBLING_DISPUTE_OBSERVED_LEG_INVALID', routeId, `observed=${observed}`, `self=${self}`, `local=${counterpartyEntityId}`);
  }
  return handlePrepareDispute(
    newState,
    {
      type: 'prepareDispute',
      data: {
        counterpartyEntityId,
        description: `sibling-dispute:${routeId}`,
        crossJurisdictionRouteId: routeId,
      },
    },
    env,
    options,
  );
};
