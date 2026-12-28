import { verifyAccountSignature } from '../../../account/crypto';
import type { EntityFrame } from '../../types';
import { recomputeEntityFrameHash, isCanonicalEntityFrameDigest } from '../frame';
import { earliestNextFrameTimestamp, getPrevFrameHash } from '../frame/lineage';
import { getEntityFrameShapeError } from '../frame/application';
import { buildEntityHashesToSign, getEntityHashManifestMismatch } from '../input/hanko-witness';
import { getFrameAuthorityState } from '../authority/board-activation';
import { isSingleSignerBoard } from '../replica-validation';
import {
  buildFrameVoteBody,
  computeAuthorityBoardHash,
  effectiveProposalPrepareSigner,
  effectiveProposalView,
  hashEntityBftVoteBody,
  hasValidCommitQC,
} from '../leader/bft-votes';
import {
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import {
  findCounterpartyBoardActivationConflict,
  validateProposedFrameLeader,
} from './policy';
import { TIMING } from '../../../config/constants';

const getProposalEnvelopeError = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): string | null => {
  const state = context.workingReplica.state;
  if (!Number.isSafeInteger(frame.height) || frame.height !== state.height + 1) {
    return 'PROPOSAL_HEIGHT_INVALID';
  }
  if (!Number.isSafeInteger(frame.timestamp) || frame.timestamp < earliestNextFrameTimestamp(state)) {
    return 'PROPOSAL_TIMESTAMP_INVALID';
  }
  // The proposer signs the frame clock but does not own the receiver's time.
  // Without this bound it could advance expiry transitions before the local
  // Runtime clock, despite valid authority, nonce and old-state lineage.
  if (frame.timestamp - context.env.state.timestamp > TIMING.TIMESTAMP_DRIFT_MS) {
    return 'PROPOSAL_TIMESTAMP_FUTURE';
  }
  if (![frame.hash, frame.stateRoot, frame.authorityRoot].every(isCanonicalEntityFrameDigest)) {
    return 'PROPOSAL_DIGEST_NON_CANONICAL';
  }
  if (frame.parentFrameHash !== getPrevFrameHash(state)) {
    return 'PROPOSAL_PARENT_MISMATCH';
  }
  // Proposal policy is not enough on its own: a proposer that ignores
  // `withoutCounterpartyBoardActivationConflicts` would otherwise commit a frame
  // whose counterparty rows resolve against a different certified board on each
  // engine, silently and without a halt. Refuse the shape here too.
  if (findCounterpartyBoardActivationConflict(state.entityId, frame.txs)) {
    return 'PROPOSAL_COUNTERPARTY_BOARD_ACTIVATION_MIXED';
  }
  // The same rules the proposer asserts locally. Here a break is one board
  // member's proposal: reject it instead of halting every co-validator.
  const shapeError = getEntityFrameShapeError(state, frame.entityContext, frame.txs);
  if (shapeError) return `PROPOSAL_FRAME_SHAPE_INVALID:${shapeError}`;
  return null;
};

const getUniqueProposerFrameSignature = (
  frame: EntityFrame,
): string | null => {
  const proposer = frame.leader.proposerSignerId.trim().toLowerCase();
  let matched: string[] | undefined;
  for (const [rawSignerId, signatures] of frame.collectedSigs ?? new Map()) {
    if (rawSignerId.trim().toLowerCase() !== proposer) continue;
    if (matched) return null;
    matched = signatures;
  }
  if (!Array.isArray(matched) || typeof matched[0] !== 'string') return null;
  return matched[0];
};

const getProposalAuthenticationError = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): string | null => {
  const { env, workingReplica: { state } } = context;
  const envelopeError = getProposalEnvelopeError(context, frame);
  if (envelopeError) return envelopeError;
  if (!validateProposedFrameLeader(env, state, frame)) return 'PROPOSAL_LEADER_INVALID';
  if (recomputeEntityFrameHash(state.entityId, frame) !== frame.hash) return 'PROPOSAL_FRAME_HASH_MISMATCH';
  const manifestHead = buildEntityHashesToSign(state.entityId, frame.height, frame.hash);
  if (getEntityHashManifestMismatch(manifestHead, frame.hashesToSign?.slice(0, 1))) return 'PROPOSAL_FRAME_MANIFEST_INVALID';

  const { config } = getFrameAuthorityState(env, state, frame.txs);
  if (isSingleSignerBoard(config)) {
    const signature = getUniqueProposerFrameSignature(frame);
    if (!signature) return 'PROPOSAL_PROPOSER_SIGNATURE_REQUIRED';
    return verifyAccountSignature(env, frame.leader.proposerSignerId, frame.hash, signature)
      ? null
      : 'PROPOSAL_PROPOSER_SIGNATURE_INVALID';
  }
  if (frame.commitQC) return hasValidCommitQC(env, config, state.entityId, frame) ? null : 'COMMIT_QC_INVALID';
  const { prepareSignature } = frame.leader;
  if (!prepareSignature) return 'PROPOSAL_PREPARE_SIGNATURE_REQUIRED';
  const prepareDigest = hashEntityBftVoteBody(buildFrameVoteBody(
    'prepare', state.entityId, computeAuthorityBoardHash(env, config), frame, effectiveProposalView(frame),
  ));
  return verifyAccountSignature(env, effectiveProposalPrepareSigner(frame), prepareDigest, prepareSignature)
    ? null
    : 'PROPOSAL_PREPARE_SIGNATURE_INVALID';
};

/**
 * Authenticate the immutable proposal body before executing any nested tx.
 *
 * The proposer signature is index zero because the canonical manifest always
 * starts with the Entity frame hash. Secondary hashes are derived only after
 * isolated replay and are verified by the ordinary precommit path.
 */
export const preauthenticateEntityProposal = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): ApplyEntityInputResult | null => {
  const error = getProposalAuthenticationError(context, frame);
  return error ? rejectEntityConsensusInput(context, error) : null;
};
