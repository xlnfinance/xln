import { LIMITS } from '../../config/constants';
import { log } from '../../support/diagnostics';
import { safeStringify } from '../../protocol/serialization';
import type { EntityTx } from '../../types/entity-tx';
import type { EntityInput, EntityReplica, EntityState } from '../types';
import { validateProposedEntityFrame } from './frame/validation';
import { getEntityInputPhaseCombinationError } from './input/phase-views';
import { validateEntityBftMessageShape } from './leader/bft-votes';
import { calculateQuorumPower, isSingleSignerBoard } from './config-validation';

const hasWellFormedEntityTxs = (input: EntityInput): boolean => {
  if (!input.entityTxs) return true;
  if (!Array.isArray(input.entityTxs)) {
    log.error(`❌ EntityTxs must be array, got: ${typeof input.entityTxs}`);
    return false;
  }
  if (input.entityTxs.length > LIMITS.MEMPOOL_SIZE) {
    log.error(`❌ Too many transactions: ${input.entityTxs.length} > ${LIMITS.MEMPOOL_SIZE}`);
    return false;
  }
  for (let index = 0; index < input.entityTxs.length; index += 1) {
    if (!(index in input.entityTxs)) {
      log.error(`❌ Sparse transaction hole at index ${index}`);
      return false;
    }
    const tx = input.entityTxs[index];
    if (
      !tx ||
      typeof tx !== 'object' ||
      typeof tx.type !== 'string' ||
      tx.type.trim().length === 0 ||
      !tx.data ||
      typeof tx.data !== 'object'
    ) {
      log.error(`❌ Invalid transaction: ${safeStringify(tx)}`);
      return false;
    }
  }
  return true;
};

const hasWellFormedHashPrecommits = (input: EntityInput): boolean => {
  if (!input.hashPrecommits) return true;
  if (!(input.hashPrecommits instanceof Map)) {
    log.error(`❌ HashPrecommits must be Map, got: ${typeof input.hashPrecommits}`);
    return false;
  }
  if (input.hashPrecommits.size > LIMITS.MAX_VALIDATORS) {
    log.error(`❌ Too many hashPrecommits: ${input.hashPrecommits.size} > ${LIMITS.MAX_VALIDATORS}`);
    return false;
  }
  const reference = input.hashPrecommitFrame;
  if (
    !reference ||
    !Number.isSafeInteger(reference.height) ||
    reference.height < 0 ||
    typeof reference.frameHash !== 'string' ||
    reference.frameHash.trim().length === 0
  ) {
    log.error(`❌ Invalid hashPrecommitFrame: ${safeStringify(reference)}`);
    return false;
  }
  for (const [signerId, sigs] of input.hashPrecommits) {
    if (typeof signerId === 'string' && Array.isArray(sigs)) continue;
    log.error(`❌ Invalid hashPrecommit format: ${signerId} -> ${typeof sigs}`);
    return false;
  }
  return true;
};

const hasWellFormedJPrefixAttestations = (input: EntityInput): boolean => {
  if (!input.jPrefixAttestations) return true;
  if (!(input.jPrefixAttestations instanceof Map) || input.jPrefixAttestations.size === 0) {
    log.error('❌ J-prefix attestations must be a non-empty Map');
    return false;
  }
  if (input.jPrefixAttestations.size > LIMITS.MAX_VALIDATORS) {
    log.error(`❌ Too many J-prefix attestations: ${input.jPrefixAttestations.size}`);
    return false;
  }
  for (const [signerId, attestation] of input.jPrefixAttestations) {
    if (typeof signerId === 'string' && attestation && typeof attestation === 'object') continue;
    log.error('❌ Invalid J-prefix attestation entry');
    return false;
  }
  return true;
};

const hasWellFormedProposedFrame = (input: EntityInput): boolean => {
  if (!input.proposedFrame) return true;
  const frame = input.proposedFrame;
  validateProposedEntityFrame(frame, 'EntityInput.proposedFrame');
  if (!Number.isSafeInteger(frame.height) || frame.height < 0) {
    log.error(`❌ Invalid frame height: ${frame.height}`);
    return false;
  }
  if (!Array.isArray(frame.txs)) {
    log.error('❌ Frame txs must be array');
    return false;
  }
  if (!frame.hash || typeof frame.hash !== 'string') {
    log.error(`❌ Invalid frame hash: ${frame.hash}`);
    return false;
  }
  if (
    !frame.leader ||
    typeof frame.leader.proposerSignerId !== 'string' ||
    !Number.isSafeInteger(frame.leader.view) ||
    frame.leader.view < 0
  ) {
    log.error('❌ Invalid frame leader metadata');
    return false;
  }
  return true;
};

const hasWellFormedLeaderTimeoutVote = (input: EntityInput): boolean => {
  if (!input.leaderTimeoutVote) return true;
  const vote = input.leaderTimeoutVote;
  const valid =
    Boolean(vote && typeof vote === 'object') &&
    typeof vote.entityId === 'string' &&
    vote.entityId.trim().length > 0 &&
    typeof vote.voterId === 'string' &&
    vote.voterId.trim().length > 0 &&
    typeof vote.signature === 'string' &&
    vote.signature.trim().length > 0 &&
    Number.isSafeInteger(vote.targetHeight) &&
    vote.targetHeight >= 0 &&
    Number.isSafeInteger(vote.fromView) &&
    vote.fromView >= 0 &&
    Number.isSafeInteger(vote.toView) &&
    vote.toView > vote.fromView;
  if (!valid) log.error('❌ Invalid leader timeout vote');
  return valid;
};

const hasWellFormedBftMessage = (input: EntityInput): boolean => {
  if (!input.bftMessage) return true;
  validateEntityBftMessageShape(input.bftMessage, 'EntityInput.bftMessage');
  return true;
};

/** Reject malformed transport data before it can enter the Entity mempool. */
export const isEntityInputWellFormed = (input: EntityInput): boolean => {
  try {
    if (!input.entityId || typeof input.entityId !== 'string') {
      log.error(`❌ Invalid entityId: ${input.entityId}`);
      return false;
    }
    const phaseError = getEntityInputPhaseCombinationError(input);
    if (phaseError) {
      log.error(`❌ Invalid EntityInput phase combination: ${phaseError}`);
      return false;
    }
    return (
      hasWellFormedEntityTxs(input) &&
      hasWellFormedHashPrecommits(input) &&
      hasWellFormedJPrefixAttestations(input) &&
      hasWellFormedProposedFrame(input) &&
      hasWellFormedLeaderTimeoutVote(input) &&
      hasWellFormedBftMessage(input)
    );
  } catch (error) {
    log.error(`❌ Input validation error: ${error}`);
    return false;
  }
};

const isCrossJurisdictionLocalRuntimeTx = (tx: EntityTx): boolean =>
  Boolean(
    tx &&
    typeof tx === 'object' &&
    tx.type === 'runtimeOutput' &&
    tx.data &&
    typeof tx.data === 'object' &&
    tx.data.protocol === 'cross-j',
  );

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
  if (typeof trustedLocalCrossJurisdiction !== 'boolean') {
    return 'trustedLocalCrossJurisdiction flag must be boolean';
  }
  if (trustedLocalCrossJurisdiction) {
    for (let index = 0; index < input.entityTxs.length; index += 1) {
      if (!(index in input.entityTxs) || !isCrossJurisdictionLocalRuntimeTx(input.entityTxs[index] as EntityTx)) {
        return 'trusted local cross-j lane contains a non-cross-j runtime transaction';
      }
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
  try {
    if (typeof power !== 'bigint') {
      log.error(`❌ Voting power must be bigint, got: ${typeof power}`);
      return false;
    }
    if (power < 0n) {
      log.error(`❌ Negative voting power: ${power}`);
      return false;
    }
    if (power > BigInt(Number.MAX_SAFE_INTEGER)) {
      log.error(`❌ Voting power overflow: ${power} > ${Number.MAX_SAFE_INTEGER}`);
      return false;
    }
    return true;
  } catch (error) {
    log.error(`❌ Voting power validation error: ${error}`);
    return false;
  }
};
