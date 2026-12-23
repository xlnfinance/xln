import { LIMITS } from '../../config/constants';
import { entityLog } from './entity-log';
import {
  FinancialDataCorruptionError,
  rejectUnexpectedKeys,
  validateArray,
  validateMapInstance,
  validateNumber,
  validateObject,
  validateString,
} from '../../protocol/boundary/validation-primitives';
import { toFrameHash } from '../../protocol/hashes';
import { toEntityHeight } from '../../protocol/units';
import type { EntityTx } from '../../types/entity-tx';
import { requireKnownEntityTxType } from '../tx/processing/catalog';
import type { EntityInput, EntityReplica, EntityState } from '../types';
import {
  validateCompactSignatureBundles,
  validateEntityLeaderVote,
  validateProposedEntityFrame,
} from './frame/validation';
import { getEntityInputPhaseCombinationError } from './input/phase-views';
import { validateJPrefixAttestation } from './j-prefix/prefix-validation';
import { validateEntityBftMessageShape } from './leader/bft-votes';
import { calculateQuorumPower, isSingleSignerBoard } from './config-validation';

const validateHashPrecommits = (reference: unknown, bundles: unknown, context: string): void => {
  const frame = validateObject(reference, `${context}.hashPrecommitFrame`);
  rejectUnexpectedKeys(frame, ['height', 'frameHash'], `${context}.hashPrecommitFrame`);
  toEntityHeight(validateNumber(frame['height'], `${context}.hashPrecommitFrame.height`));
  toFrameHash(validateString(frame['frameHash'], `${context}.hashPrecommitFrame.frameHash`));
  if (bundles !== undefined) validateCompactSignatureBundles(bundles, `${context}.hashPrecommits`);
};

const validateJPrefixAttestations = (value: unknown, context: string): void => {
  const attestations = validateMapInstance(value, context);
  if (attestations.size === 0 || attestations.size > LIMITS.MAX_VALIDATORS) {
    throw new FinancialDataCorruptionError(`${context} size out of range: ${attestations.size}`);
  }
  for (const [signerId, attestation] of attestations) {
    validateString(signerId, `${context}.signer`);
    validateJPrefixAttestation(attestation, `${context}[${String(signerId)}]`);
  }
};

/**
 * The one shape check of every consensus lane of an EntityInput: the peer
 * transport, Runtime admission and the Entity transition all run it. The input
 * merge reads these fields after the Runtime frame started to mutate, so a lane
 * missing here lets any connected peer halt the Runtime with
 * `leaderTimeoutVote: {}` or `hashPrecommits: Map(signer => 123)`.
 */
export const validateEntityInputPayload = (input: Record<string, unknown>, context: string): void => {
  if (input['entityTxs'] !== undefined) {
    const txs = validateArray(input['entityTxs'], `${context}.entityTxs`);
    if (txs.length > LIMITS.MEMPOOL_SIZE) {
      throw new FinancialDataCorruptionError(`${context}.entityTxs overflow: ${txs.length} > ${LIMITS.MEMPOOL_SIZE}`);
    }
    txs.forEach((tx, index) => requireKnownEntityTxType(tx, `${context}.entityTxs_${index}`));
  }
  if (input['proposedFrame'] !== undefined) {
    validateProposedEntityFrame(input['proposedFrame'], `${context}.proposedFrame`);
  }
  if (input['hashPrecommitFrame'] !== undefined || input['hashPrecommits'] !== undefined) {
    validateHashPrecommits(input['hashPrecommitFrame'], input['hashPrecommits'], context);
  }
  if (input['jPrefixAttestations'] !== undefined) {
    validateJPrefixAttestations(input['jPrefixAttestations'], `${context}.jPrefixAttestations`);
  }
  if (input['leaderTimeoutVote'] !== undefined) {
    validateEntityLeaderVote(input['leaderTimeoutVote'], `${context}.leaderTimeoutVote`);
  }
  if (input['bftMessage'] !== undefined) {
    const message = validateEntityBftMessageShape(input['bftMessage'], `${context}.bftMessage`);
    if (message['frame'] !== undefined) validateProposedEntityFrame(message['frame'], `${context}.bftMessage.frame`);
  }
};

/** Reject malformed transport data before it can enter the Entity mempool. */
export const isEntityInputWellFormed = (input: EntityInput): boolean => {
  try {
    if (!input.entityId || typeof input.entityId !== 'string') {
      entityLog.warn('input.rejected', { reason: 'ENTITY_ID_INVALID', entityId: String(input.entityId) });
      return false;
    }
    const phaseError = getEntityInputPhaseCombinationError(input);
    if (phaseError) {
      entityLog.warn('input.rejected', { reason: 'PHASE_COMBINATION_INVALID', detail: phaseError });
      return false;
    }
    validateEntityInputPayload({ ...input }, 'EntityInput');
    return true;
  } catch (error) {
    entityLog.warn('input.rejected', { reason: 'SHAPE_INVALID', detail: String(error) });
    return false;
  }
};

const isCrossJurisdictionLocalRuntimeTx = (tx: EntityTx): boolean =>
  tx.type === 'runtimeOutput' && tx.data.protocol === 'cross-j';

export { calculateQuorumPower, isSingleSignerBoard };

export const isSingleSignerEntity = (state: EntityState): boolean =>
  isSingleSignerBoard(state.config);

export const getEntityMempoolAdmissionError = (
  replica: EntityReplica,
  input: EntityInput,
  trustedLocalCrossJurisdiction = false,
): string | null => {
  if (!Array.isArray(input.entityTxs) || input.entityTxs.length === 0) return null;
  const incoming = input.entityTxs.length;
  if (trustedLocalCrossJurisdiction) {
    if (!input.entityTxs.every(isCrossJurisdictionLocalRuntimeTx)) {
      return 'trusted local cross-j lane contains a non-cross-j runtime transaction';
    }
    return null;
  }
  const existing = Array.isArray(replica.mempool) ? replica.mempool.length : 0;
  if (incoming > LIMITS.MEMPOOL_SIZE) {
    return `entityTxs overflow: ${incoming} > ${LIMITS.MEMPOOL_SIZE}`;
  }
  const next = existing + incoming;
  if (next > LIMITS.MEMPOOL_SIZE) {
    return `entity mempool admission overflow: ${existing} + ${incoming} > ${LIMITS.MEMPOOL_SIZE}`;
  }
  return null;
};

export const validateVotingPower = (power: bigint): boolean => {
  if (power >= 0n && power <= BigInt(Number.MAX_SAFE_INTEGER)) return true;
  entityLog.error('voting_power.out_of_range', { power: power.toString() });
  return false;
};
