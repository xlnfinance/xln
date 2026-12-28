import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import {
  getJPrefixAttestationTemporalDisposition,
  hasCurrentRoundJPrefixAttestation,
  hasDueLocalJPrefixAdvance,
  hasSignedCurrentRoundJPrefixAttestation,
  mergeJPrefixAttestations,
  verifyOutOfRoundJPrefixAttestation,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { isSingleSignerEntity } from '../replica-validation';

import {
  commitEntityConsensusInput,
  deferEntityConsensusInput,
  noopEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { entityLog } from '../entity-log';
import { ensureLocalJPrefixAttestation } from './prefix-round';
import type { EntityReplica } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { JPrefixAttestation } from '../../../types/jurisdiction-events';
import { getLastActivation, getNextAuthority, type NextAuthority } from '../authority/board-activation';

/**
 * Seats learn of a board change from their own watchers, one after another. A
 * vote cast for a later board than the one observed here waits for this
 * watcher. A vote cast for an earlier board has no use any more.
 */
const classifyVoteBoard = (
  env: EntityRuntimeContext,
  next: NextAuthority,
  state: EntityReplica['state'],
  attestation: JPrefixAttestation,
): 'same' | 'later' | 'earlier' => {
  const { height, keepsBoard } = getLastActivation(env, state, attestation.blocks);
  const observed = next.activationHeight;
  if ((keepsBoard ? null : height) === observed) {
    if (observed !== null && attestation.scannedThroughHeight !== observed) {
      throw new Error(`J_PREFIX_ACTIVATION_HEIGHT_MISMATCH:${attestation.scannedThroughHeight}:${observed}`);
    }
    return 'same';
  }
  return height > (observed ?? 0) ? 'later' : 'earlier';
};

const verifyAttestationRound = (
  context: ApplyEntityInputContext,
  next: NextAuthority,
): 'stale' | 'current' | 'future' | 'later' | 'earlier' => {
  const { env, entityInput, workingReplica } = context;
  const incoming = entityInput.jPrefixAttestations;
  if (!incoming) throw new Error('J_PREFIX_ATTESTATIONS_MISSING');
  const authorityReplica = next.replica;
  const authorityConfigs = [
    authorityReplica.state.config,
    ...(workingReplica.certifiedFrameHead ? [workingReplica.certifiedFrameHead.postAuthority.config] : []),
  ];
  const dispositions = new Set(
    [...incoming.values()].map(attestation =>
      getJPrefixAttestationTemporalDisposition(authorityReplica.state, attestation),
    ),
  );
  if (dispositions.size !== 1) throw new Error('J_PREFIX_MIXED_TARGET_HEIGHTS');
  const disposition = dispositions.values().next().value;
  if (!disposition) throw new Error('J_PREFIX_TEMPORAL_DISPOSITION_MISSING');
  if (disposition === 'current') {
    const boards = new Set([...incoming.values()].map(vote => classifyVoteBoard(env, next, workingReplica.state, vote)));
    // A held seat may be stalled for a second reason, which is not looked at: it signs nothing until its hold ends.
    return boards.has('later') ? 'later' : boards.has('earlier') || (next.stalled && !workingReplica.memberSync) ? 'earlier' : disposition;
  }
  // Stale votes are terminal no-ops for Entity state, but they still affect
  // durable delivery bookkeeping. Authenticate them against retained board
  // lineage before allowing Runtime to stop retrying the exact input.
  for (const [rawSignerId, rawAttestation] of incoming) {
    const attestation = verifyOutOfRoundJPrefixAttestation(env, authorityReplica.state, rawAttestation, authorityConfigs);
    if (rawSignerId.trim().toLowerCase() !== attestation.validatorId) {
      throw new Error(`J_PREFIX_MAP_SIGNER_MISMATCH:${rawSignerId}`);
    }
  }
  return disposition;
};

const rebroadcastLocalAttestation = (
  context: ApplyEntityInputContext,
  priorRound: EntityReplica['jPrefixRound'],
  merged: NonNullable<EntityReplica['jPrefixRound']>,
  authorityReplica: EntityReplica,
): void => {
  const { entityInput, entityOutbox, workingReplica } = context;
  const incoming = entityInput.jPrefixAttestations;
  if (!incoming) throw new Error('J_PREFIX_ATTESTATIONS_MISSING');
  for (const signerId of incoming.keys()) {
    const normalizedSignerId = signerId.trim().toLowerCase();
    if (normalizedSignerId !== workingReplica.signerId.trim().toLowerCase()) {
      continue;
    }
    const normalized = merged.attestations.get(normalizedSignerId);
    if (!normalized) continue;
    const previous = priorRound?.attestations.get(normalizedSignerId);
    if (previous && canonicalConsensusValuesEqual(previous, normalized)) {
      continue;
    }
    for (const validatorId of authorityReplica.state.config.validators) {
      if (validatorId.trim().toLowerCase() === normalizedSignerId) continue;
      entityOutbox.push({
        entityId: workingReplica.entityId,
        signerId: validatorId,
        jPrefixAttestations: new Map([[normalizedSignerId, structuredClone(normalized)]]),
      });
    }
  }
};

export const handleJPrefixAttestations = (context: ApplyEntityInputContext): ApplyEntityInputResult | null => {
  const { env, entityInput, workingReplica, entityOutbox } = context;
  const incoming = entityInput.jPrefixAttestations;
  if (!incoming) return null;
  if (!(incoming instanceof Map) || incoming.size === 0) {
    return rejectEntityConsensusInput(context, 'J_PREFIX_ATTESTATION_INVALID');
  }

  const next = getNextAuthority(env, workingReplica);
  const authorityReplica = next.replica;
  let disposition: ReturnType<typeof verifyAttestationRound>;
  try {
    disposition = verifyAttestationRound(context, next);
  } catch (error) {
    entityLog.error('j_prefix.attestation_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return rejectEntityConsensusInput(context, 'J_PREFIX_ATTESTATION_REJECTED');
  }
  if (disposition === 'future') {
    return deferEntityConsensusInput(context, 'J_PREFIX_FUTURE_HEIGHT');
  }
  if (disposition === 'later') return deferEntityConsensusInput(context, 'J_PREFIX_ACTIVATION_WAIT');
  if (disposition === 'earlier') return noopEntityConsensusInput(context, 'J_PREFIX_BOARD_REPLACED');
  if (disposition === 'stale') {
    const firstAttestation = incoming.values().next().value;
    if (!firstAttestation) return rejectEntityConsensusInput(context, 'J_PREFIX_ATTESTATION_INVALID');
    entityLog.debug('j_prefix.attestation_stale_terminal', {
      targetEntityHeight: firstAttestation.targetEntityHeight,
      currentEntityHeight: workingReplica.state.height,
    });
    // A queued vote can become stale after unrelated traffic commits. Preserve
    // the observed J obligation by deriving a fresh vote for the current parent.
    if (
      (next.activationHeight !== null || hasDueLocalJPrefixAdvance(workingReplica.state, workingReplica.jHistory)) &&
      ensureLocalJPrefixAttestation(env, workingReplica, entityOutbox, false)
    ) {
      return null;
    }
    return commitEntityConsensusInput(context);
  }

  const priorRound = workingReplica.jPrefixRound;
  const priorHeads = priorRound?.attestations ?? new Map();
  let merged;
  try {
    merged = mergeJPrefixAttestations(env, authorityReplica.state, priorRound, incoming);
  } catch (error) {
    entityLog.error('j_prefix.attestation_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return rejectEntityConsensusInput(context, 'J_PREFIX_ATTESTATION_REJECTED');
  }
  const changed = !canonicalConsensusValuesEqual(priorHeads, merged.attestations);
  if (changed && (workingReplica.proposal || workingReplica.lockedFrame)) {
    // A signed/locked frame freezes its J round. A later head belongs to the
    // next Entity height or the validator could authorize two maximum prefixes.
    return rejectEntityConsensusInput(context, 'J_PREFIX_ROUND_FROZEN');
  }
  workingReplica.jPrefixRound = merged;
  if (changed) workingReplica.lastConsensusProgressAt = env.state.timestamp;
  const authorityWithMerged = { ...authorityReplica, jPrefixRound: merged };
  const hasCompanionPayload =
    Boolean(entityInput.entityTxs?.length) ||
    Boolean(entityInput.proposedFrame) ||
    Boolean(entityInput.bftMessage) ||
    Boolean(entityInput.hashPrecommits?.size) ||
    Boolean(entityInput.leaderTimeoutVote);
  if (
    !changed &&
    !hasCompanionPayload &&
    merged.attestations.has(workingReplica.signerId.trim().toLowerCase()) &&
    (isSingleSignerEntity(authorityWithMerged.state)
      ? hasCurrentRoundJPrefixAttestation(authorityWithMerged)
      : hasSignedCurrentRoundJPrefixAttestation(authorityWithMerged))
  ) {
    return commitEntityConsensusInput(context);
  }
  // Watchers deliver this validator's already-signed local vote as input.
  // Compare against the pre-merge round: comparing after assignment makes the
  // new vote look like a duplicate and silently suppresses peer fanout.
  rebroadcastLocalAttestation(context, priorRound, merged, authorityReplica);
  return null;
};
