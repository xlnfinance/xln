import {
  buildCrossJurisdictionCloseProof,
  cloneCrossJurisdictionCloseProof,
  getCrossJurisdictionCommittedProofRatio,
  isCrossJurisdictionTerminalStatus,
  sameCrossJurisdictionCloseProof,
  transitionCrossJurisdictionRouteStatus,
  withCrossJurisdictionCloseProofProgress,
} from '../../../../extensions/cross-j/index';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import { crossJurisdictionPullRole } from '../../j-events-htlc/cross-jurisdiction-helpers';
import { haltRuntimeFailure, rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { verifyHashLadderBinary } from '../../../../protocol/htlc/hash-ladder';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import { findAccountKey } from '../../account-key';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import type { ApplyEntityTxOptions } from '../../apply';
import type { AccountTxTarget } from '../account';

type CrossPullCloseTx = Extract<EntityTx, { type: 'crossPullClose' }>;
type PullResult = { newState: EntityState; outputs: EntityInput[]; accountTxs: AccountTxTarget[] };

/** Everything in the proof follows from the route and the ratio that the disclosed witness opens. */
const targetCloseError = (route: CrossJurisdictionSwapRoute, tx: CrossPullCloseTx): string | null => {
  const { binary, proof } = tx.data;
  if (!route.targetPull) return 'pull commitments missing';
  const { fillRatio } = verifyHashLadderBinary(route.targetPull, binary);
  // The Source Hub sees fills first, so the close may run ahead of this copy, never behind it.
  const known = getCrossJurisdictionCommittedProofRatio(route);
  if (fillRatio < known) return `ratio ${fillRatio} < informed ${known}`;
  const expected = buildCrossJurisdictionCloseProof({ ...route, cumulativeFillRatio: fillRatio }, binary);
  return sameCrossJurisdictionCloseProof(expected, proof) ? null : 'proof mismatch';
};

/**
 * The Target half of a paired close. The Source Hub sends it beside its own `cross_pull_close`,
 * so this Hub only repeats the same proof on the Target Account.
 */
export const handleCrossPullCloseEntityTx = (
  env: EntityRuntimeContext,
  state: EntityState,
  tx: CrossPullCloseTx,
  options?: ApplyEntityTxOptions,
): PullResult => {
  const newState = prepareEntityTxState(state, options?.mutableFrameState);
  const { counterpartyEntityId, pullId, binary, proof } = tx.data;
  const routes = newState.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, proof.orderId);
  // A repeat may come after this Entity has forgotten the order.
  if (!route) throw rejectFailure('CROSS_J_PULL_CLOSE_ROUTE_UNKNOWN', `CROSS_J_PULL_CLOSE_ROUTE_UNKNOWN:${proof.orderId}`);
  const accountId = findAccountKey(newState, counterpartyEntityId);
  if (!accountId) throw haltRuntimeFailure("CROSS_J_PULL_CLOSE_ACCOUNT_MISSING", `CROSS_J_PULL_CLOSE_ACCOUNT_MISSING:${counterpartyEntityId}`);
  const role = crossJurisdictionPullRole(route, pullId, newState.entityId, counterpartyEntityId);
  if (!role?.localIsHub || role.leg !== 'target') {
    throw haltRuntimeFailure('CROSS_J_PULL_CLOSE_ROUTE_MISSING', `CROSS_J_PULL_CLOSE_ROUTE_MISSING:${pullId}`);
  }
  if (isCrossJurisdictionTerminalStatus(route.status)) {
    addMessage(newState, `❌ Cross-j target pull close ${pullId.slice(0, 8)} blocked: route ${route.status}`);
    return { newState, outputs: [], accountTxs: [] };
  }
  // The sibling Hub wrote this close, so wrong data is our own broken invariant.
  const error = targetCloseError(route, tx);
  if (error) throw haltRuntimeFailure("CROSS_J_PULL_CLOSE_PROOF_INVALID", `CROSS_J_PULL_CLOSE_PROOF_INVALID:${pullId}:${error}`);
  Object.assign(route, withCrossJurisdictionCloseProofProgress(route, proof, route.updatedAt));
  route.closeProof = cloneCrossJurisdictionCloseProof(proof);
  transitionCrossJurisdictionRouteStatus(route, 'clearing', newState.timestamp || env.state.timestamp);
  routes?.set(route.orderId, route);
  const signerId = newState.config.validators[0];
  return {
    newState,
    outputs: signerId ? [{ entityId: newState.entityId, signerId, entityTxs: [] }] : [],
    accountTxs: [{ accountId, tx: { type: 'cross_pull_close', data: { pullId, binary, proof } } }],
  };
};
