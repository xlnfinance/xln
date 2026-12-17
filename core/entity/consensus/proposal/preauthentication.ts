import { verifyAccountSignature } from '../../../account/crypto';
import type { EntityFrame } from '../../types';
import { createEntityFrameHashFromStateRoot, isCanonicalEntityFrameDigest } from '../frame';
import { earliestNextFrameTimestamp, getPrevFrameHash } from '../frame/lineage';
import { getEntityFrameShapeError } from '../frame/application';
import { buildEntityHashesToSign } from '../input/hanko-witness';
import { getEntityFrameConsensusConfig } from '../authority/board-handover';
import { isSingleSignerBoard } from '../replica-validation';
import {
  buildEntityBftVoteBody,
  computeAuthorityBoardHash,
  hashEntityBftVoteBody,
  verifyEntityBftQC,
} from '../leader/bft-votes';
import { effectiveProposalPrepareSigner, effectiveProposalView } from '../leader/bft-round';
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

const reject = (
  context: ApplyEntityInputContext,
  code: string,
): ApplyEntityInputResult => rejectEntityConsensusInput(context, code);

const hasCanonicalProposalEnvelope = (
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
  if (
    !isCanonicalEntityFrameDigest(frame.hash) ||
    !isCanonicalEntityFrameDigest(frame.stateRoot) ||
    !isCanonicalEntityFrameDigest(frame.authorityRoot)
  ) {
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

const hasExactFrameManifestHead = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): boolean => {
  const [expected] = buildEntityHashesToSign(
    context.workingReplica.state.entityId,
    frame.height,
    frame.hash,
  );
  const received = frame.hashesToSign?.[0];
  return Boolean(
    expected &&
    received &&
    received.hash === expected.hash &&
    received.type === expected.type &&
    received.context === expected.context,
  );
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
  const envelopeError = hasCanonicalProposalEnvelope(context, frame);
  if (envelopeError) return reject(context, envelopeError);
  if (!validateProposedFrameLeader(context.env, context.workingReplica.state, frame)) {
    return reject(context, 'PROPOSAL_LEADER_INVALID');
  }
  const recomputedHash = createEntityFrameHashFromStateRoot(
    frame.parentFrameHash,
    frame.height,
    frame.timestamp,
    frame.txs,
    frame.events,
    context.workingReplica.state.entityId,
    frame.stateRoot,
    frame.authorityRoot,
    frame.entityContext,
    frame.jPrefixCertificate,
  );
  if (recomputedHash !== frame.hash) {
    return reject(context, 'PROPOSAL_FRAME_HASH_MISMATCH');
  }
  if (!hasExactFrameManifestHead(context, frame)) {
    return reject(context, 'PROPOSAL_FRAME_MANIFEST_INVALID');
  }
  const authorityConfig = getEntityFrameConsensusConfig(
    context.env,
    context.workingReplica.state,
    frame.txs,
  );
  if (isSingleSignerBoard(authorityConfig)) {
    const signature = getUniqueProposerFrameSignature(frame);
    if (!signature) {
      return reject(context, 'PROPOSAL_PROPOSER_SIGNATURE_REQUIRED');
    }
    if (!verifyAccountSignature(
      context.env,
      frame.leader.proposerSignerId,
      frame.hash,
      signature,
    )) {
      return reject(context, 'PROPOSAL_PROPOSER_SIGNATURE_INVALID');
    }
    return null;
  }
  const boardHash = computeAuthorityBoardHash(context.env, authorityConfig);
  if (frame.commitQC) {
    if (
      frame.commitQC.entityId.toLowerCase() !== context.workingReplica.state.entityId.toLowerCase() ||
      frame.commitQC.parentFrameHash !== frame.parentFrameHash ||
      frame.commitQC.height !== frame.height ||
      frame.commitQC.frameHash.toLowerCase() !== frame.hash.toLowerCase() ||
      !verifyEntityBftQC(context.env, authorityConfig, boardHash, frame.commitQC, 'commit')
    ) {
      return reject(context, 'COMMIT_QC_INVALID');
    }
    return null;
  }
  const prepareSignature = frame.leader.prepareSignature;
  if (!prepareSignature) {
    return reject(context, 'PROPOSAL_PREPARE_SIGNATURE_REQUIRED');
  }
  const prepareSigner = effectiveProposalPrepareSigner(frame);
  const prepareDigest = hashEntityBftVoteBody(
    buildEntityBftVoteBody(
      'prepare',
      context.workingReplica.state.entityId,
      boardHash,
      frame.parentFrameHash,
      frame.height,
      effectiveProposalView(frame),
      frame.hash,
    ),
  );
  if (!verifyAccountSignature(context.env, prepareSigner, prepareDigest, prepareSignature)) {
    return reject(context, 'PROPOSAL_PREPARE_SIGNATURE_INVALID');
  }
  return null;
};
