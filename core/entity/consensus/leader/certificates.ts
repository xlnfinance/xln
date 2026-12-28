/**
 * Verifies quorum evidence carried across Entity leader changes.
 *
 * A prepared frame is reusable only when its body, signer bundles, parent,
 * leader certificate, and canonical hash all agree. View change may abandon
 * valid sub-quorum votes, but it must never reinterpret or merge conflicting
 * prepared frames.
 */
import { verifyAccountSignature } from '../../../account/crypto';
import { decodeAccountInput } from '../../../account/validation/input-validation';
import {
  FailureDispositionError,
  StorageFailureError,
  rejectFailure,
} from '../../../protocol/errors/failure-taxonomy';
import type { ConsensusConfig, EntityBftQC, EntityCandidate, EntityLeaderCertificate, EntityLeaderTimeoutVote, EntityReplica, EntityState, HashToSign, EntityFrame } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import { entityLog } from '../entity-log';
import { isCanonicalEntityFrameDigest, recomputeEntityFrameHash } from '../frame';
import { getInboundAccountParticipantError } from '../frame/account-input-commitment';
import {
  assertEntityLeaderVoteMatchesState,
  getEntityLeaderState,
  hashEntityLeaderVoteBody,
  leaderVoteCollectionKey,
  type EntityLeaderStateView,
} from './index';
import { calculateQuorumPower } from '../replica-validation';
import { bindEntityCandidateToFrame } from '../candidate-views';
import {
  cloneEntityBftQC,
  computeAuthorityBoardHash,
  sameBftVoteBody,
  verifyEntityBftQC,
} from './bft-votes';

export const normalizePrecommitBundles = (
  config: ConsensusConfig,
  bundles: Map<string, string[]>,
  context: string,
): Map<string, string[]> => {
  const validators = new Map(config.validators.map(validator => [validator.toLowerCase(), validator]));
  const normalized = new Map<string, string[]>();
  for (const [rawSignerId, signatures] of bundles) {
    const signerId = rawSignerId.trim().toLowerCase();
    if (!validators.has(signerId)) {
      throw new Error(`${context}:UNKNOWN_SIGNER:${rawSignerId}`);
    }
    if (normalized.has(signerId)) {
      throw new Error(`${context}:DUPLICATE_SIGNER:${rawSignerId}`);
    }
    if (!Array.isArray(signatures)) {
      throw new Error(`${context}:SIGNATURE_BUNDLE_NOT_ARRAY:${rawSignerId}`);
    }
    normalized.set(signerId, [...signatures]);
  }
  return normalized;
};

export const verifyHashPrecommitSignatures = (
  env: EntityRuntimeContext,
  signerId: string,
  hashesToSign: HashToSign[],
  sigs: string[],
  context: string,
): boolean => {
  if (hashesToSign.length === 0) {
    throw new Error(`${context}:EMPTY_HASH_MANIFEST`);
  }
  if (sigs.length !== hashesToSign.length) {
    entityLog.warn('precommit.signature_count_mismatch', {
      context, signerId, received: sigs.length, expected: hashesToSign.length,
    });
    return false;
  }
  for (let i = 0; i < hashesToSign.length; i++) {
    const hashInfo = hashesToSign[i];
    const sig = sigs[i];
    if (!hashInfo || !sig) {
      entityLog.warn('precommit.signature_missing', { context, signerId, index: i });
      return false;
    }
    if (!verifyAccountSignature(env, signerId, hashInfo.hash, sig)) {
      entityLog.warn('precommit.signature_invalid', {
        context, signerId, index: i, type: hashInfo.type, hash: hashInfo.hash, hashContext: hashInfo.context,
      });
      return false;
    }
  }
  return true;
};

export type SelectedPreparedEvidence = {
  frame: EntityFrame;
  highQC: EntityBftQC;
};

const getCertificateSignedVotes = (certificate: EntityLeaderCertificate): Map<string, EntityLeaderTimeoutVote> => {
  const compact = new Map<string, string>();
  for (const [rawSignerId, signature] of certificate.votes) {
    const signerId = rawSignerId.trim().toLowerCase();
    if (compact.has(signerId)) {
      throw rejectFailure('ENTITY_LEADER_CERT_DUPLICATE_SIGNER', `ENTITY_LEADER_CERT_DUPLICATE_SIGNER:${rawSignerId}`);
    }
    compact.set(signerId, signature);
  }
  if (certificate.preparedVotes) {
    const prepared = new Map<string, EntityLeaderTimeoutVote>();
    for (const [rawSignerId, vote] of certificate.preparedVotes) {
      const signerId = rawSignerId.trim().toLowerCase();
      if (prepared.has(signerId)) {
        throw rejectFailure(
          'ENTITY_LEADER_CERT_DUPLICATE_PREPARED_SIGNER',
          `ENTITY_LEADER_CERT_DUPLICATE_PREPARED_SIGNER:${rawSignerId}`,
        );
      }
      if (vote.voterId.trim().toLowerCase() !== signerId) {
        throw rejectFailure(
          'ENTITY_LEADER_CERT_VOTER_KEY_MISMATCH',
          `ENTITY_LEADER_CERT_VOTER_KEY_MISMATCH:${rawSignerId}:${vote.voterId}`,
        );
      }
      if (compact.get(signerId) !== vote.signature) {
        throw rejectFailure(
          'ENTITY_LEADER_CERT_SIGNATURE_MAP_MISMATCH',
          `ENTITY_LEADER_CERT_SIGNATURE_MAP_MISMATCH:${rawSignerId}`,
        );
      }
      prepared.set(signerId, vote);
    }
    if (prepared.size !== compact.size) {
      throw rejectFailure(
        'ENTITY_LEADER_CERT_PREPARED_VOTE_SET_MISMATCH',
        'ENTITY_LEADER_CERT_PREPARED_VOTE_SET_MISMATCH',
      );
    }
    return prepared;
  }
  return new Map(
    Array.from(compact.entries()).map(([signerId, signature]) => [
      signerId,
      {
        entityId: certificate.entityId,
        targetHeight: certificate.targetHeight,
        previousFrameHash: certificate.previousFrameHash,
        fromView: certificate.fromView,
        toView: certificate.toView,
        previousLeaderId: certificate.previousLeaderId,
        nextLeaderId: certificate.nextLeaderId,
        voterId: signerId,
        signature,
      },
    ]),
  );
};

const MAX_LEADER_CERT_DEPTH = 8;

const isRejectDisposition = (error: unknown): error is FailureDispositionError =>
  error instanceof FailureDispositionError && error.disposition === 'reject';

const rethrowNonRejectFailure = (error: unknown): void => {
  if (error instanceof StorageFailureError || (error instanceof FailureDispositionError && error.disposition !== 'reject')) {
    throw error;
  }
};

const verifyCertificatePreparedFrame = (
  env: EntityRuntimeContext,
  state: EntityLeaderStateView,
  frame: EntityFrame,
  certificate: EntityLeaderCertificate,
  depth: number,
): boolean => {
  try {
    const requiredPrepared = selectPreparedFrameFromCertificate(env, state, certificate, depth);
    if (requiredPrepared) {
      if (requiredPrepared.frame.hash !== frame.hash) return false;
      if (certificate.preparedFrameHash && certificate.preparedFrameHash !== requiredPrepared.frame.hash) return false;
      if (certificate.highQC && !sameBftVoteBody(certificate.highQC, requiredPrepared.highQC)) return false;
    } else if (certificate.preparedFrameHash || certificate.highQC) {
      return false;
    }
    return true;
  } catch (error) {
    if (!isRejectDisposition(error)) throw error;
    entityLog.warn('leader.certificate_prepared_frame_rejected', { error: error.message });
    return false;
  }
};

export const verifyEntityLeaderCertificate = (
  env: EntityRuntimeContext,
  state: EntityLeaderStateView,
  frame: EntityFrame,
  depth = 0,
): boolean => {
  if (depth > MAX_LEADER_CERT_DEPTH) {
    throw rejectFailure(
      'ENTITY_PREPARED_DEPTH_EXCEEDED',
      `ENTITY_PREPARED_DEPTH_EXCEEDED:${depth}:${MAX_LEADER_CERT_DEPTH}`,
    );
  }
  const committedLeader = getEntityLeaderState(state);
  const proposedLeaderId = frame.leader.proposerSignerId.toLowerCase();
  const certificate = frame.leader.certificate;
  if (!certificate) {
    return proposedLeaderId === committedLeader.activeValidatorId && frame.leader.view === committedLeader.view;
  }
  try {
    assertEntityLeaderVoteMatchesState(state, certificate);
  } catch (error) {
    rethrowNonRejectFailure(error);
    entityLog.warn('leader.certificate.stale', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
  if (proposedLeaderId !== certificate.nextLeaderId || frame.leader.view !== certificate.toView) return false;
  const validSigners: string[] = [];
  let signedVotes: Map<string, EntityLeaderTimeoutVote>;
  try {
    signedVotes = getCertificateSignedVotes(certificate);
  } catch (error) {
    if (!isRejectDisposition(error)) throw error;
    entityLog.warn('leader.certificate_vote_map_rejected', { error: error.message });
    return false;
  }
  for (const [rawSignerId, vote] of signedVotes) {
    const signerId = rawSignerId.toLowerCase();
    if (!state.config.validators.some(validator => validator.toLowerCase() === signerId)) return false;
    if (vote.voterId.toLowerCase() !== signerId) return false;
    let validVote: boolean;
    try {
      validVote = leaderVoteCollectionKey(vote) === leaderVoteCollectionKey(certificate)
        && verifyAccountSignature(env, signerId, hashEntityLeaderVoteBody(vote), vote.signature);
    } catch (error) {
      rethrowNonRejectFailure(error);
      entityLog.warn('leader.certificate_vote_rejected', { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
    if (!validVote) return false;
    validSigners.push(signerId);
  }
  try {
    if (calculateQuorumPower(state.config, validSigners) < state.config.threshold) return false;
  } catch (error) {
    rethrowNonRejectFailure(error);
    entityLog.warn('leader.certificate_power_rejected', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
  // BFT view-change safety (B2): when a leader certificate carries a prepared
  // quorum from an earlier view, the new leader may only propose/relay that
  // exact prepared frame hash — never a conflicting fresh frame that omits
  // `relayCertificate`.
  return verifyCertificatePreparedFrame(env, state, frame, certificate, depth);
};

const assertPreparedFrameShape = (
  state: EntityLeaderStateView,
  evidence: EntityFrame,
  expectedParent: string,
): void => {
  const participantError = getInboundAccountParticipantError(state.entityId, evidence.txs);
  if (participantError) {
    throw rejectFailure(
      `ENTITY_PREPARED_${participantError}`,
      `ENTITY_PREPARED_${participantError}:${evidence.hash}`,
    );
  }
  const owner = state.entityId.trim().toLowerCase();
  const ctx = evidence.entityContext;
  if (
    !ctx
    || ctx.entityId !== owner
    || ctx.height !== evidence.height
    || ctx.parentFrameHash !== expectedParent
    || ctx.proposerReplicaId !== `${owner}:${ctx.proposerSignerId}`
  ) {
    throw rejectFailure(
      'ENTITY_PREPARED_INFRA_CONTEXT_MISMATCH',
      `ENTITY_PREPARED_INFRA_CONTEXT_MISMATCH:${evidence.hash}`,
    );
  }
  for (const tx of evidence.txs) {
    if (tx.type !== 'accountInput') continue;
    try {
      decodeAccountInput(tx.data, 'ENTITY_PREPARED_ACCOUNT_INPUT');
    } catch (error) {
      if (
        error instanceof StorageFailureError
        || (error instanceof FailureDispositionError && error.disposition !== 'reject')
      ) {
        throw error;
      }
      throw new FailureDispositionError(
        'reject',
        'ENTITY_PREPARED_ACCOUNT_INPUT_INVALID',
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }
};

const validatePreparedFrameEvidence = (
  env: EntityRuntimeContext,
  state: EntityLeaderStateView,
  certificate: EntityLeaderCertificate,
  evidence: EntityFrame,
  highQC: EntityBftQC,
  depth: number,
): void => {
  if (evidence.height !== certificate.targetHeight) {
    throw rejectFailure(
      'ENTITY_PREPARED_HEIGHT_MISMATCH',
      `ENTITY_PREPARED_HEIGHT_MISMATCH:${evidence.height}:${certificate.targetHeight}`,
    );
  }
  const expectedParent = state.height === 0 ? 'genesis' : String(state.prevFrameHash || '');
  if (evidence.parentFrameHash !== expectedParent) {
    throw rejectFailure(
      'ENTITY_PREPARED_PARENT_MISMATCH',
      `ENTITY_PREPARED_PARENT_MISMATCH:${evidence.parentFrameHash}:${expectedParent}`,
    );
  }
  if (
    !isCanonicalEntityFrameDigest(evidence.hash)
    || !isCanonicalEntityFrameDigest(evidence.stateRoot)
    || !isCanonicalEntityFrameDigest(evidence.authorityRoot)
  ) {
    throw rejectFailure(
      'ENTITY_PREPARED_DIGEST_NON_CANONICAL',
      `ENTITY_PREPARED_DIGEST_NON_CANONICAL:${evidence.hash}`,
    );
  }
  let recomputedHash: string;
  try {
    recomputedHash = recomputeEntityFrameHash(state.entityId, evidence);
  } catch (error) {
    rethrowNonRejectFailure(error);
    throw new FailureDispositionError(
      'reject',
      'ENTITY_PREPARED_FRAME_HASH_INVALID',
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  if (recomputedHash !== evidence.hash) {
    throw rejectFailure(
      'ENTITY_PREPARED_FRAME_HASH_MISMATCH',
      `ENTITY_PREPARED_FRAME_HASH_MISMATCH:${recomputedHash}:${evidence.hash}`,
    );
  }
  if (evidence.leader.relayCertificate) {
    throw rejectFailure(
      'ENTITY_PREPARED_RELAY_CERTIFICATE_NESTED',
      `ENTITY_PREPARED_RELAY_CERTIFICATE_NESTED:${evidence.hash}`,
    );
  }
  assertPreparedFrameShape(state, evidence, expectedParent);
  const evidenceView = highQC.view;
  if (evidenceView >= certificate.toView) {
    throw rejectFailure(
      'ENTITY_PREPARED_VIEW_NOT_LOWER',
      `ENTITY_PREPARED_VIEW_NOT_LOWER:${evidence.hash}:${evidenceView}:${certificate.toView}`,
    );
  }
  if (!verifyEntityLeaderCertificate(env, state, evidence, depth + 1)) {
    throw rejectFailure(
      'ENTITY_PREPARED_LEADER_INVALID',
      `ENTITY_PREPARED_LEADER_INVALID:${evidence.hash}:${evidence.leader.view}`,
    );
  }
  const boardHash = computeAuthorityBoardHash(env, state.config);
  if (
    highQC.entityId.toLowerCase() !== state.entityId.toLowerCase() ||
    highQC.parentFrameHash !== expectedParent ||
    highQC.height !== evidence.height ||
    highQC.frameHash.toLowerCase() !== evidence.hash.toLowerCase() ||
    !verifyEntityBftQC(env, state.config, boardHash, highQC, 'prepare')
  ) {
    throw rejectFailure(
      'ENTITY_PREPARED_HIGH_QC_INVALID',
      `ENTITY_PREPARED_HIGH_QC_INVALID:${evidence.hash}:${highQC.view}`,
    );
  }
};

export const selectPreparedFrameFromCertificate = (
  env: EntityRuntimeContext,
  state: EntityLeaderStateView,
  certificate: EntityLeaderCertificate,
  depth = 0,
): SelectedPreparedEvidence | null => {
  if (depth > MAX_LEADER_CERT_DEPTH) {
    throw rejectFailure(
      'ENTITY_PREPARED_DEPTH_EXCEEDED',
      `ENTITY_PREPARED_DEPTH_EXCEEDED:${depth}:${MAX_LEADER_CERT_DEPTH}`,
    );
  }
  const candidates: SelectedPreparedEvidence[] = [];
  for (const vote of getCertificateSignedVotes(certificate).values()) {
    if (Boolean(vote.highQC) !== Boolean(vote.preparedFrame)) {
      throw rejectFailure(
        'ENTITY_PREPARED_HIGH_QC_EVIDENCE_INCOMPLETE',
        `ENTITY_PREPARED_HIGH_QC_EVIDENCE_INCOMPLETE:${certificate.toView}`,
      );
    }
    if (!vote.highQC || !vote.preparedFrame) continue;
    validatePreparedFrameEvidence(env, state, certificate, vote.preparedFrame, vote.highQC, depth);
    candidates.push({ frame: vote.preparedFrame, highQC: cloneEntityBftQC(vote.highQC) });
  }
  if (candidates.length === 0) return null;
  const highestView = Math.max(...candidates.map(entry => entry.highQC.view));
  const atHighest = candidates.filter(entry => entry.highQC.view === highestView);
  const firstHighest = atHighest[0];
  if (!firstHighest) return null;
  const selectedHash = firstHighest.frame.hash.toLowerCase();
  if (atHighest.some(entry => entry.frame.hash.toLowerCase() !== selectedHash)) {
    throw rejectFailure(
      'ENTITY_PREPARED_CONFLICTING_QUORUMS',
      `ENTITY_PREPARED_CONFLICTING_QUORUMS:view=${highestView}`,
    );
  }
  return firstHighest;
};

export const verifyEntityRelayCertificate = (
  env: EntityRuntimeContext,
  state: EntityLeaderStateView,
  frame: EntityFrame,
): boolean => {
  const relay = frame.leader.relayCertificate;
  if (!relay) return true;
  if (
    !verifyEntityLeaderCertificate(env, state, {
      ...frame,
      leader: {
        proposerSignerId: relay.nextLeaderId,
        view: relay.toView,
        certificate: relay,
      },
    })
  ) {
    return false;
  }
  try {
    const selected = selectPreparedFrameFromCertificate(env, state, relay);
    return selected?.frame.hash === frame.hash && relay.preparedFrameHash === frame.hash;
  } catch (error) {
    if (!(error instanceof FailureDispositionError && error.disposition === 'reject')) {
      throw error;
    }
    entityLog.warn('leader.relay_certificate_rejected', {
      error: error.message,
    });
    return false;
  }
};

export const expectedCommittedLeaderState = (
  state: EntityLeaderStateView,
  frame: EntityFrame,
): NonNullable<EntityState['leaderState']> => {
  const current = getEntityLeaderState(state);
  const certificate = frame.leader.certificate;
  return certificate
    ? {
        activeValidatorId: certificate.nextLeaderId,
        view: certificate.toView,
        changedAtHeight: frame.height,
      }
    : current;
};

export const getValidatorExecutionForFrame = (
  replica: EntityReplica,
  frame: EntityFrame,
): EntityCandidate | undefined => {
  const execution = replica.candidate;
  if (
    !execution ||
    execution.frameHash !== frame.hash ||
    execution.height !== frame.height ||
    execution.state.height !== frame.height
  ) {
    return undefined;
  }
  return bindEntityCandidateToFrame(execution, frame).candidate;
};
