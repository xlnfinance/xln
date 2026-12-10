/**
 * Verifies quorum evidence carried across Entity leader changes.
 *
 * A prepared frame is reusable only when its body, signer bundles, parent,
 * leader certificate, and canonical hash all agree. View change may abandon
 * valid sub-quorum votes, but it must never reinterpret or merge conflicting
 * prepared frames.
 */
import { verifyAccountSignature } from '../../../account/crypto';
import { log } from '../../../support/diagnostics';
import type { ConsensusConfig, EntityBftQC, EntityCandidate, EntityLeaderCertificate, EntityLeaderTimeoutVote, EntityReplica, EntityState, HashToSign, EntityFrame } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import { entityLog } from '../entity-log';
import { createEntityFrameHashFromStateRoot } from '../frame';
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

const safeFormatSigner = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  try {
    return String(value).slice(0, 64);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

export const normalizePrecommitBundles = (
  config: ConsensusConfig,
  bundles: Map<string, string[]>,
  context: string,
): Map<string, string[]> => {
  if (!config || !Array.isArray(config.validators)) {
    throw new Error(`${context}:VALIDATORS_INVALID`);
  }
  if (!(bundles instanceof Map)) {
    throw new Error(`${context}:BUNDLES_NOT_MAP`);
  }
  const validators = new Map<string, string>();
  for (let i = 0; i < config.validators.length; i += 1) {
    const validator = config.validators[i];
    if (typeof validator !== 'string' || !validator.trim()) continue;
    validators.set(validator.trim().toLowerCase(), validator);
  }
  const normalized = new Map<string, string[]>();
  for (const [rawSignerId, signatures] of bundles) {
    if (typeof rawSignerId !== 'string') {
      throw new Error(`${context}:UNKNOWN_SIGNER:${safeFormatSigner(rawSignerId)}`);
    }
    const signerId = rawSignerId.trim().toLowerCase();
    if (!signerId || !validators.has(signerId)) {
      throw new Error(`${context}:UNKNOWN_SIGNER:${safeFormatSigner(rawSignerId)}`);
    }
    if (normalized.has(signerId)) {
      throw new Error(`${context}:DUPLICATE_SIGNER:${safeFormatSigner(rawSignerId)}`);
    }
    if (!Array.isArray(signatures)) {
      throw new Error(`${context}:SIGNATURE_BUNDLE_NOT_ARRAY:${safeFormatSigner(rawSignerId)}`);
    }
    const copy: string[] = [];
    for (let i = 0; i < signatures.length; i += 1) {
      if (!(i in signatures) || typeof signatures[i] !== 'string' || signatures[i]!.trim().length === 0) {
        throw new Error(`${context}:SIGNATURE_ENTRY_INVALID:${safeFormatSigner(rawSignerId)}:${i}`);
      }
      copy.push(signatures[i]!);
    }
    normalized.set(signerId, copy);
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
  if (!Array.isArray(hashesToSign) || hashesToSign.length === 0) {
    throw new Error(`${context}:EMPTY_HASH_MANIFEST`);
  }
  if (typeof signerId !== 'string' || signerId.trim().length === 0) {
    return false;
  }
  if (!Array.isArray(sigs) || sigs.length !== hashesToSign.length) {
    log.error(
      `❌ ${context}: signature count mismatch from ${signerId}: got ${Array.isArray(sigs) ? sigs.length : 'not-array'}, expected ${hashesToSign.length}`,
    );
    return false;
  }
  for (let i = 0; i < hashesToSign.length; i++) {
    if (!(i in hashesToSign) || !(i in sigs)) {
      log.error(`❌ ${context}: missing signature[${i}] from ${signerId}`);
      return false;
    }
    const hashInfo = hashesToSign[i];
    const sig = sigs[i];
    if (!hashInfo || typeof hashInfo.hash !== 'string' || hashInfo.hash.length === 0 || typeof sig !== 'string' || sig.trim().length === 0) {
      log.error(`❌ ${context}: missing signature[${i}] from ${signerId}`);
      return false;
    }
    if (!verifyAccountSignature(env, signerId, hashInfo.hash, sig)) {
      log.error(
        `❌ ${context}: invalid ${hashInfo.type} signature[${i}] from ${signerId} ` +
          `hash=${hashInfo.hash.slice(0, 30)}... context=${hashInfo.context}`,
      );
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
    if (compact.has(signerId)) throw new Error(`ENTITY_LEADER_CERT_DUPLICATE_SIGNER:${rawSignerId}`);
    compact.set(signerId, signature);
  }
  if (certificate.preparedVotes) {
    const prepared = new Map<string, EntityLeaderTimeoutVote>();
    for (const [rawSignerId, vote] of certificate.preparedVotes) {
      const signerId = rawSignerId.trim().toLowerCase();
      if (prepared.has(signerId)) throw new Error(`ENTITY_LEADER_CERT_DUPLICATE_PREPARED_SIGNER:${rawSignerId}`);
      if (vote.voterId.trim().toLowerCase() !== signerId) {
        throw new Error(`ENTITY_LEADER_CERT_VOTER_KEY_MISMATCH:${rawSignerId}:${vote.voterId}`);
      }
      if (compact.get(signerId) !== vote.signature) {
        throw new Error(`ENTITY_LEADER_CERT_SIGNATURE_MAP_MISMATCH:${rawSignerId}`);
      }
      prepared.set(signerId, vote);
    }
    if (prepared.size !== compact.size) throw new Error('ENTITY_LEADER_CERT_PREPARED_VOTE_SET_MISMATCH');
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

export const verifyEntityLeaderCertificate = (
  env: EntityRuntimeContext,
  state: EntityLeaderStateView,
  frame: EntityFrame,
): boolean => {
  const committedLeader = getEntityLeaderState(state);
  const proposedLeaderId = frame.leader.proposerSignerId.toLowerCase();
  const certificate = frame.leader.certificate;
  if (!certificate) {
    return proposedLeaderId === committedLeader.activeValidatorId && frame.leader.view === committedLeader.view;
  }
  try {
    assertEntityLeaderVoteMatchesState(state, certificate);
  } catch (error) {
    entityLog.warn('leader.certificate.stale', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  if (proposedLeaderId !== certificate.nextLeaderId || frame.leader.view !== certificate.toView) return false;
  const validSigners: string[] = [];
  let signedVotes: Map<string, EntityLeaderTimeoutVote>;
  try {
    signedVotes = getCertificateSignedVotes(certificate);
  } catch (error) {
    entityLog.warn('leader.certificate_vote_map_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  for (const [rawSignerId, vote] of signedVotes) {
    const signerId = rawSignerId.toLowerCase();
    if (!state.config.validators.some(validator => validator.toLowerCase() === signerId)) return false;
    if (vote.voterId.toLowerCase() !== signerId) return false;
    if (leaderVoteCollectionKey(vote) !== leaderVoteCollectionKey(certificate)) return false;
    if (!verifyAccountSignature(env, signerId, hashEntityLeaderVoteBody(vote), vote.signature)) return false;
    validSigners.push(signerId);
  }
  try {
    if (calculateQuorumPower(state.config, validSigners) < state.config.threshold) return false;
  } catch (error) {
    entityLog.warn('leader.certificate_power_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  // BFT view-change safety (B2): when a leader certificate carries a prepared
  // quorum from an earlier view, the new leader may only propose/relay that
  // exact prepared frame hash — never a conflicting fresh frame that omits
  // `relayCertificate`. Adversarial counterexample: V1 commits F0 with {V1, V2},
  // then Byzantine V2 collects {V2(with F0), V3(empty)} and proposes F1 != F0
  // with `certificate` and no `relayCertificate`; honest V3 must reject F1.
  try {
    const requiredPrepared = selectPreparedFrameFromCertificate(env, state, certificate);
    if (requiredPrepared) {
      if (requiredPrepared.frame.hash !== frame.hash) return false;
      if (certificate.preparedFrameHash && certificate.preparedFrameHash !== requiredPrepared.frame.hash) return false;
      if (certificate.highQC && !sameBftVoteBody(certificate.highQC, requiredPrepared.highQC)) return false;
    } else if (certificate.preparedFrameHash || certificate.highQC) {
      return false;
    }
    return true;
  } catch (error) {
    entityLog.warn('leader.certificate_prepared_frame_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
};

const validatePreparedFrameEvidence = (
  env: EntityRuntimeContext,
  state: EntityLeaderStateView,
  certificate: EntityLeaderCertificate,
  evidence: EntityFrame,
  highQC: EntityBftQC,
): void => {
  if (evidence.height !== certificate.targetHeight) {
    throw new Error(`ENTITY_PREPARED_HEIGHT_MISMATCH:${evidence.height}:${certificate.targetHeight}`);
  }
  const expectedParent = state.height === 0 ? 'genesis' : String(state.prevFrameHash || '');
  if (evidence.parentFrameHash !== expectedParent) {
    throw new Error(`ENTITY_PREPARED_PARENT_MISMATCH:${evidence.parentFrameHash}:${expectedParent}`);
  }
  const recomputedHash = createEntityFrameHashFromStateRoot(
    evidence.parentFrameHash,
    evidence.height,
    evidence.timestamp,
    evidence.txs,
    evidence.events,
    state.entityId,
    evidence.stateRoot,
    evidence.authorityRoot,
    evidence.entityContext,
    evidence.jPrefixCertificate,
  );
  if (recomputedHash !== evidence.hash) {
    throw new Error(`ENTITY_PREPARED_FRAME_HASH_MISMATCH:${recomputedHash}:${evidence.hash}`);
  }
  if (evidence.leader.relayCertificate) {
    throw new Error(`ENTITY_PREPARED_RELAY_CERTIFICATE_NESTED:${evidence.hash}`);
  }
  const evidenceView = highQC.view;
  if (evidenceView >= certificate.toView) {
    throw new Error(`ENTITY_PREPARED_VIEW_NOT_LOWER:${evidence.hash}:${evidenceView}:${certificate.toView}`);
  }
  if (!verifyEntityLeaderCertificate(env, state, evidence)) {
    throw new Error(`ENTITY_PREPARED_LEADER_INVALID:${evidence.hash}:${evidence.leader.view}`);
  }
  const boardHash = computeAuthorityBoardHash(env, state.config);
  if (
    highQC.entityId.toLowerCase() !== state.entityId.toLowerCase() ||
    highQC.parentFrameHash !== expectedParent ||
    highQC.height !== evidence.height ||
    highQC.frameHash.toLowerCase() !== evidence.hash.toLowerCase() ||
    !verifyEntityBftQC(env, state.config, boardHash, highQC, 'prepare')
  ) {
    throw new Error(`ENTITY_PREPARED_HIGH_QC_INVALID:${evidence.hash}:${highQC.view}`);
  }
};

export const selectPreparedFrameFromCertificate = (
  env: EntityRuntimeContext,
  state: EntityLeaderStateView,
  certificate: EntityLeaderCertificate,
): SelectedPreparedEvidence | null => {
  const candidates: SelectedPreparedEvidence[] = [];
  for (const vote of getCertificateSignedVotes(certificate).values()) {
    if (Boolean(vote.highQC) !== Boolean(vote.preparedFrame)) {
      throw new Error(`ENTITY_PREPARED_HIGH_QC_EVIDENCE_INCOMPLETE:${certificate.toView}`);
    }
    if (!vote.highQC || !vote.preparedFrame) continue;
    validatePreparedFrameEvidence(env, state, certificate, vote.preparedFrame, vote.highQC);
    candidates.push({ frame: vote.preparedFrame, highQC: cloneEntityBftQC(vote.highQC) });
  }
  if (candidates.length === 0) return null;
  const highestView = Math.max(...candidates.map(entry => entry.highQC.view));
  const atHighest = candidates.filter(entry => entry.highQC.view === highestView);
  const firstHighest = atHighest[0];
  if (!firstHighest) return null;
  const selectedHash = firstHighest.frame.hash.toLowerCase();
  if (atHighest.some(entry => entry.frame.hash.toLowerCase() !== selectedHash)) {
    throw new Error(`ENTITY_PREPARED_CONFLICTING_QUORUMS:view=${highestView}`);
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
    entityLog.warn('leader.relay_certificate_rejected', {
      error: error instanceof Error ? error.message : String(error),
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
