import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import {
  buildPendingBaseJPrefixAttestation,
  buildPendingJPrefixAttestation,
  getJPrefixAttestationTemporalDisposition,
  hasDueLocalJPrefixAdvance,
  mergeJPrefixAttestations,
  verifyOutOfRoundJPrefixAttestation,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { getValidatorJExpectedBlockHash } from '../../../jurisdiction/machine/local-history';

import {
  commitEntityConsensusInput,
  deferEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { entityLog } from '../entity-log';
import { ensureLocalJPrefixAttestation } from './prefix-round';
import type { EntityReplica } from '../../types';
import { isSingleSignerEntity } from '../replica-validation';
import {
  getPendingBoardHandoverConfig,
  withBoardAuthority,
} from '../authority/board-handover';

const getJPrefixAuthorityReplica = (replica: EntityReplica): EntityReplica => {
  const config = getPendingBoardHandoverConfig(replica.state, replica.mempool);
  return config
    ? { ...replica, state: withBoardAuthority(replica.state, config) }
    : replica;
};

const hasOrphanedWalletVote = (replica: EntityReplica, signerId: string): boolean => {
  const prior = replica.jPrefixRound?.attestations.get(signerId);
  if (!prior || !isSingleSignerEntity(replica.state)) return false;
  const canonicalHash = getValidatorJExpectedBlockHash(replica.state, replica.jHistory, prior.scannedThroughHeight);
  return canonicalHash !== null && canonicalHash !== prior.tipBlockHash;
};

const verifyAttestationRound = (context: ApplyEntityInputContext): 'stale' | 'current' | 'future' => {
  const { env, entityInput, workingReplica } = context;
  const incoming = entityInput.jPrefixAttestations!;
  const authorityReplica = getJPrefixAuthorityReplica(workingReplica);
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
  if (disposition === 'current') return disposition;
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
): void => {
  const { entityInput, entityOutbox, workingReplica } = context;
  const authorityReplica = getJPrefixAuthorityReplica(workingReplica);
  const incoming = entityInput.jPrefixAttestations!;
  for (const [signerId, attestation] of incoming) {
    const normalizedSignerId = signerId.trim().toLowerCase();
    if (normalizedSignerId !== workingReplica.signerId.trim().toLowerCase()) {
      continue;
    }
    const previous = priorRound?.attestations.get(normalizedSignerId);
    if (previous && canonicalConsensusValuesEqual(previous, attestation)) {
      continue;
    }
    for (const validatorId of authorityReplica.state.config.validators) {
      if (validatorId.trim().toLowerCase() === normalizedSignerId) continue;
      entityOutbox.push({
        entityId: workingReplica.entityId,
        signerId: validatorId,
        jPrefixAttestations: new Map([[normalizedSignerId, structuredClone(attestation)]]),
      });
    }
  }
};

export const handleJPrefixAttestations = (
  context: ApplyEntityInputContext,
  voteOnly = false,
): ApplyEntityInputResult | null => {
  const { env, entityInput, workingReplica, entityOutbox } = context;
  const incoming = entityInput.jPrefixAttestations;
  if (!incoming) return null;
  if (!(incoming instanceof Map) || incoming.size === 0) {
    return rejectEntityConsensusInput(context, 'J_PREFIX_ATTESTATION_INVALID');
  }

  let disposition: 'stale' | 'current' | 'future';
  try {
    disposition = verifyAttestationRound(context);
  } catch (error) {
    entityLog.error('j_prefix.attestation_rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return rejectEntityConsensusInput(context, 'J_PREFIX_ATTESTATION_REJECTED');
  }
  if (voteOnly && disposition !== 'current') {
    return rejectEntityConsensusInput(context, 'J_PREFIX_WALLET_VOTE_STALE');
  }
  if (disposition === 'future') {
    return deferEntityConsensusInput(context, 'J_PREFIX_FUTURE_HEIGHT');
  }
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
      hasDueLocalJPrefixAdvance(workingReplica.state, workingReplica.jHistory) &&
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
    const authorityReplica = getJPrefixAuthorityReplica(workingReplica);
    let currentRound = authorityReplica === workingReplica ? priorRound : undefined;
    if (voteOnly) {
      // Runtime applies J observations and rewinds before this input. An HTTP
      // preflight against the old tip cannot authorize a vote on the new fork.
      const local = buildPendingJPrefixAttestation(authorityReplica) ?? buildPendingBaseJPrefixAttestation(authorityReplica);
      const vote = incoming.get(workingReplica.signerId.toLowerCase());
      if (!local || !vote) return rejectEntityConsensusInput(context, 'J_PREFIX_WALLET_VOTE_NOT_PENDING');
      const { signature: _signature, ...unsigned } = vote;
      if (!canonicalConsensusValuesEqual(local, unsigned)) {
        return rejectEntityConsensusInput(context, 'J_PREFIX_WALLET_VOTE_HISTORY_CHANGED');
      }
      // Rewind can also discard scans above a still-canonical vote. Require
      // a replacement hash at the signed tip before retiring that vote.
      if (currentRound && hasOrphanedWalletVote(authorityReplica, vote.validatorId)) currentRound = undefined;
    }
    merged = mergeJPrefixAttestations(env, authorityReplica.state, currentRound, incoming);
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
  // Watchers deliver this validator's already-signed local vote as input.
  // Compare against the pre-merge round: comparing after assignment makes the
  // new vote look like a duplicate and silently suppresses peer fanout.
  rebroadcastLocalAttestation(context, priorRound);
  return voteOnly ? commitEntityConsensusInput(context) : null;
};
