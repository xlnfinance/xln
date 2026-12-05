import { normalizeEntityRef } from '../../../support/boundary-guards';
import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import { verifyAccountSignature } from '../../../account/crypto';
import type { ConsensusConfig, EntityReplica, HashToSign, EntityFrame } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityConsensusInput } from '../input/types';
import { createEntityFrameHashFromStateRoot, isCanonicalEntityFrameDigest } from '../frame';
import { getBoardHandoverFrameConfig } from '../authority/board-handover';
import { computeAuthorityBoardHash, verifyEntityBftQC } from '../leader/bft-votes';
import { getEntityHashManifestMismatch } from '../input/hanko-witness';
import { isLockedEntityFrame } from '../frame/phase-views';

const exactReplica = (env: EntityRuntimeContext, input: EntityConsensusInput): EntityReplica | null => {
  const entityId = normalizeEntityRef(input.entityId);
  const signerId = normalizeEntityRef(input.signerId);
  for (const replica of env.state.eReplicas.values()) {
    if (normalizeEntityRef(replica.entityId || replica.state.entityId) !== entityId) continue;
    if (normalizeEntityRef(replica.signerId) !== signerId) continue;
    return replica;
  }
  return null;
};

const locallyValidatedFrame = (replica: EntityReplica, frame: EntityFrame): EntityFrame | null =>
  [replica.lockedFrame, replica.proposal].find(
    candidate => candidate?.height === frame.height && candidate.hash === frame.hash,
  ) ?? null;

const frameBodyAndLeaderMatchesLocalReplay = (
  replica: EntityReplica,
  localFrame: EntityFrame,
  candidate: EntityFrame,
): boolean => {
  if (
    !isCanonicalEntityFrameDigest(candidate.hash) ||
    !isCanonicalEntityFrameDigest(candidate.stateRoot) ||
    !isCanonicalEntityFrameDigest(candidate.authorityRoot)
  )
    return false;
  try {
    const recomputed = createEntityFrameHashFromStateRoot(
      candidate.parentFrameHash,
      candidate.height,
      candidate.timestamp,
      candidate.txs,
      candidate.events,
      replica.state.entityId,
      candidate.stateRoot,
      candidate.authorityRoot,
      candidate.entityContext,
      candidate.jPrefixCertificate,
    );
    if (recomputed !== candidate.hash) return false;
  } catch {
    return false;
  }
  // Leader certificates are not part of the frame hash. Require the exact
  // metadata this validator already accepted; otherwise public frame QC bytes
  // could be attached to a forged proposer/view and steal the capped slot.
  return canonicalConsensusValuesEqual(candidate.leader, localFrame.leader);
};

const signerShares = (config: ConsensusConfig, signerId: string): bigint | null => {
  if (!config.validators.some(validator => normalizeEntityRef(validator) === signerId)) return null;
  const shares = Object.entries(config.shares).find(([candidate]) => normalizeEntityRef(candidate) === signerId)?.[1];
  return typeof shares === 'bigint' && shares > 0n ? shares : null;
};

/**
 * Scheduling precheck only: proves that a real configured quorum signed the
 * claimed manifest. Consensus still replays state and recomputes every hash.
 */
export const hasVerifiedEntityCommitPrecertificate = (
  env: EntityRuntimeContext,
  input: EntityConsensusInput,
): boolean => {
  const frame = input.proposedFrame;
  const replica = frame ? exactReplica(env, input) : null;
  const config = replica?.state.config;
  if (!frame || !replica || !config || !isLockedEntityFrame(frame)) return false;

  // Signatures over proposer-supplied hashes are not a scheduling certificate.
  // An attacker can replay a public quorum bundle over another frame, or strip
  // every secondary hash and its matching signatures from a real commit. Only
  // a manifest this replica already derived by replay is trusted before the
  // runtime frame cap; full consensus validation remains authoritative.
  const localFrame = locallyValidatedFrame(replica, frame);
  if (!localFrame || !frameBodyAndLeaderMatchesLocalReplay(replica, localFrame, frame)) return false;
  const authorityConfig = getBoardHandoverFrameConfig(env, replica.state, localFrame.txs) ?? config;
  if (
    authorityConfig.validators.length > 1 &&
    (!frame.commitQC ||
      frame.commitQC.entityId.toLowerCase() !== replica.state.entityId.toLowerCase() ||
      frame.commitQC.parentFrameHash !== frame.parentFrameHash ||
      frame.commitQC.height !== frame.height ||
      frame.commitQC.frameHash.toLowerCase() !== frame.hash.toLowerCase() ||
      !verifyEntityBftQC(env, authorityConfig, computeAuthorityBoardHash(env, authorityConfig), frame.commitQC, 'commit'))
  ) {
    return false;
  }
  const hashes: HashToSign[] | undefined = localFrame.hashesToSign;
  if (
    !hashes?.length ||
    hashes[0]?.type !== 'entityFrame' ||
    normalizeEntityRef(hashes[0].hash) !== normalizeEntityRef(frame.hash) ||
    getEntityHashManifestMismatch(hashes, frame.hashesToSign)
  ) {
    return false;
  }
  const seen = new Set<string>();
  let power = 0n;
  for (const [rawSignerId, signatures] of frame.collectedSigs) {
    const signerId = normalizeEntityRef(rawSignerId);
    const shares = signerShares(authorityConfig, signerId);
    if (!shares || seen.has(signerId) || !Array.isArray(signatures) || signatures.length !== hashes.length) {
      return false;
    }
    seen.add(signerId);
    if (hashes.some((hash, index) => {
      const signature = signatures[index];
      return !signature || !verifyAccountSignature(env, signerId, hash.hash, signature);
    }))
      return false;
    power += shares;
  }
  return power >= authorityConfig.threshold;
};
