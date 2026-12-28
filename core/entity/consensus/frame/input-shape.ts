import { getEntityFrameJRangeBudgetError } from '../../../jurisdiction/machine/range-budget';
import { safeStringify } from '../../../protocol/serialization';
import type { EntityTx } from '../../../types/entity-tx';
import type { EntityInfraContext } from '../../../types/entity/infra-context';
import { isEntityProtocolTx } from '../../auth/authorization';
import { getScheduledWakeFrameOrderError } from '../../scheduler/wake/scheduled-wake-validation';
import {
  entityTxContainsAccountTransition,
  entityTxContainsCrossJSetup,
} from '../../transition/cross-j-proposer-materialization';
import type { EntityState } from '../../types';
import { getEntityFrameTxByteBudgetError } from '../frame';
import {
  findCounterpartyBoardActivationConflict,
  findCounterpartyCreditPolicyConflict,
} from '../proposal/policy';
import { getInboundAccountParticipantError } from './account-input-commitment';

const getEntityFrameInfraBindingError = (
  entityState: EntityState,
  entityContext: EntityInfraContext,
): string | null => {
  const { entityId, height, parentFrameHash, proposerReplicaId, proposerSignerId } = entityContext;
  const expectedEntityId = entityState.entityId.trim().toLowerCase();
  const expected = {
    entityId: expectedEntityId,
    height: entityState.height + 1,
    parentFrameHash: entityState.height === 0 ? 'genesis' : String(entityState.prevFrameHash || ''),
    proposerReplicaId: `${expectedEntityId}:${proposerSignerId}`,
  };
  if (
    entityId === expected.entityId &&
    height === expected.height &&
    parentFrameHash === expected.parentFrameHash &&
    proposerReplicaId === expected.proposerReplicaId
  ) return null;
  return `ENTITY_INFRA_CONTEXT_BINDING_MISMATCH:${safeStringify({
    actual: { entityId, height, parentFrameHash, proposerReplicaId, proposerSignerId },
    expected,
  })}`;
};

// At frame top level only protocol txs stand alone; everything else must
// arrive inside a signed command, a collective action or a Runtime output
// (assertEntityTxAuthorization).
const getTopLevelEntityTxError = (entityTxs: readonly EntityTx[]): string | null => {
  const stray = entityTxs.find(tx => !isEntityProtocolTx(tx));
  if (!stray) return null;
  return `ENTITY_COMMAND_REQUIRED:${stray.type}`;
};

/**
 * Shape rules of a proposed Entity frame that need no execution. Validators
 * reject a proposal that breaks one (preauthentication): it comes from one
 * board member and must not halt the co-validators. The local proposer
 * asserts the same rules, where a failure is its own bug.
 */
export const getEntityFrameShapeError = (
  entityState: EntityState,
  entityContext: EntityInfraContext,
  entityTxs: EntityTx[],
): string | null =>
  getEntityFrameInfraBindingError(entityState, entityContext) ??
  getEntityFrameTxByteBudgetError(entityTxs) ??
  getEntityFrameJRangeBudgetError(entityTxs) ??
  getScheduledWakeFrameOrderError(entityTxs) ??
  getInboundAccountParticipantError(entityState.entityId, entityTxs) ??
  (entityTxs.some(entityTxContainsCrossJSetup) && entityTxs.some(entityTxContainsAccountTransition)
    ? 'CROSS_J_SETUP_ACCOUNT_TRANSITION_MIXED'
    : null) ??
  (findCounterpartyBoardActivationConflict(entityState.entityId, entityTxs)
    ? 'COUNTERPARTY_BOARD_ACTIVATION_ACCOUNT_INPUT_MIXED'
    : null) ??
  (findCounterpartyCreditPolicyConflict(entityState, entityTxs)
    ? 'COUNTERPARTY_CREDIT_POLICY_ACCOUNT_INPUT_MIXED'
    : null) ??
  getTopLevelEntityTxError(entityTxs);
