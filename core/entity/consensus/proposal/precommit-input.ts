import type { EntityCandidate, EntityFrame } from '../../types';
import { getEntityHashManifestMismatch } from '../input/hanko-witness';
import {
  commitEntityConsensusInput,
  deferEntityConsensusInput,
  noopEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import {
  getValidatorExecutionForFrame,
  normalizePrecommitBundles,
  verifyHashPrecommitSignatures,
} from '../leader/certificates';
import { entityLog } from '../entity-log';
import { tryFinalizeCommit } from '../leader/bft-round';

/** Checks the arrived signatures against this seat's own manifest and adds them to the frame. */
const mergeIncomingPrecommits = (
  context: ApplyEntityInputContext,
  proposal: EntityFrame,
  execution: EntityCandidate,
): ApplyEntityInputResult | null => {
  const { env, entityInput: { hashPrecommits, hashPrecommitFrame: reference } } = context;
  const { hashesToSign, state: { config } } = execution;
  if (getEntityHashManifestMismatch(hashesToSign, proposal.hashesToSign)) {
    return rejectEntityConsensusInput(context, 'PRECOMMIT_LOCAL_MANIFEST_MISMATCH');
  }
  if (
    hashPrecommits?.size &&
    (!reference ||
      reference.height !== proposal.height ||
      reference.frameHash.toLowerCase() !== proposal.hash.toLowerCase())
  ) {
    entityLog.warn('precommit.frame_mismatch', {
      receivedHeight: reference?.height,
      receivedHash: reference?.frameHash,
      activeHeight: proposal.height,
      activeHash: proposal.hash,
    });
    return rejectEntityConsensusInput(context, 'PRECOMMIT_FRAME_MISMATCH');
  }
  let collectedSigs: Map<string, string[]>;
  try {
    collectedSigs = normalizePrecommitBundles(config, proposal.collectedSigs ?? new Map(), 'COLLECTED_PRECOMMITS_REJECTED');
    proposal.collectedSigs = collectedSigs;
  } catch (error) {
    entityLog.error('precommit.collected_bundle_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return rejectEntityConsensusInput(context, 'COLLECTED_PRECOMMITS_REJECTED');
  }
  let incoming: Map<string, string[]>;
  try {
    incoming = normalizePrecommitBundles(config, hashPrecommits ?? new Map(), 'PRECOMMIT_REJECTED');
  } catch (error) {
    entityLog.error('precommit.bundle_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return rejectEntityConsensusInput(context, 'PRECOMMIT_BUNDLE_REJECTED');
  }
  for (const [signerId, signatures] of incoming) {
    if (!verifyHashPrecommitSignatures(env, signerId, hashesToSign, signatures, 'PRECOMMIT_REJECTED')) {
      return rejectEntityConsensusInput(context, 'PRECOMMIT_SIGNATURE_REJECTED');
    }
    const existing = collectedSigs.get(signerId);
    if (
      existing &&
      (existing.length !== signatures.length ||
        existing.some((signature, index) => signature !== signatures[index]))
    ) {
      return rejectEntityConsensusInput(context, 'PRECOMMIT_SIGNER_EQUIVOCATION');
    }
    collectedSigs.set(signerId, signatures);
  }
  return null;
};

export const handleHashPrecommits = async (
  context: ApplyEntityInputContext,
): Promise<ApplyEntityInputResult | null> => {
  const { entityInput, workingReplica } = context;
  const hasIncoming = Boolean(entityInput.hashPrecommits?.size);
  const proposal = workingReplica.proposal ?? workingReplica.lockedFrame;
  const reference = entityInput.hashPrecommitFrame;
  // The certified head binds this frame even while its successor is in flight.
  // A late precommit grants no authority and must not restart delivery.
  if (
    hasIncoming && reference?.height === workingReplica.state.height &&
    reference.frameHash === workingReplica.state.prevFrameHash
  ) return noopEntityConsensusInput(context, 'PRECOMMIT_ALREADY_APPLIED');
  if (!proposal) {
    if (!hasIncoming) return null;
    // Same catch-up shape as stale j-prefix: the Entity height already moved on,
    // so commit as a no-op so reliable ingress can terminalize the delivery.
    if (reference && workingReplica.state.height > reference.height) {
      return commitEntityConsensusInput(context);
    }
    return rejectEntityConsensusInput(context, 'PRECOMMIT_FRAME_NOT_ACTIVE');
  }
  const execution = getValidatorExecutionForFrame(workingReplica, proposal);
  if (!execution) {
    if (!hasIncoming) return null;
    if (!workingReplica.proposal && workingReplica.lockedFrame) {
      return deferEntityConsensusInput(context, 'PRECOMMIT_EXECUTION_WAIT');
    }
    throw new Error(
      `ENTITY_VALIDATOR_EXECUTION_MISSING:${proposal.height}:${proposal.hash}`,
    );
  }
  return mergeIncomingPrecommits(context, proposal, execution) ?? tryFinalizeCommit(context, proposal, execution);
};
