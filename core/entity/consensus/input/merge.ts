import type { EntityTx } from '../../../types/entity-tx';
import type { JPrefixAttestation, JurisdictionEventData } from '../../../types/jurisdiction-events';
import type { EntityConsensusInput } from './types';
import { safeStringify } from '../../../protocol/serialization';
import { createStructuredLogger, shortHash, shortId } from '../../../support/logger';
import { hashEntityLeaderVoteBody } from '../leader';
import { hashJPrefixAttestation } from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { getEffectiveEntityInputTxs } from '../output/envelope';
import { accountInputProposal } from '../../../account/consensus/flush';
import { txFingerprint } from '../../../protocol/state/tx-multiset';
import { AccountInputReplayIndex } from './account-replays';

const entityInputMergeLog = createStructuredLogger('entity.input.merge');

const jPrefixAttestationHash = (attestation: JPrefixAttestation): string => {
  const { signature: _signature, ...unsigned } = attestation;
  return hashJPrefixAttestation(unsigned);
};

const mergeJEventTxs = (txs: EntityTx[]): EntityTx[] => {
  const merged: EntityTx[] = [];
  const seenSignedObservations = new Set<string>();

  for (const tx of txs) {
    if (tx.type !== 'j_event' || !tx.data) {
      merged.push(tx);
      continue;
    }

    const data = tx.data as JurisdictionEventData;
    const signedObservationKey = safeStringify({
      from: String(data.from || '').toLowerCase(),
      jurisdictionRef: String(data.jurisdictionRef || '').toLowerCase(),
      baseHeight: data.baseHeight,
      scannedThroughHeight: data.scannedThroughHeight,
      tipBlockHash: String(data.tipBlockHash || '').toLowerCase(),
      eventHistoryRoot: String(data.eventHistoryRoot || '').toLowerCase(),
      rangeHash: String(data.rangeHash || '').toLowerCase(),
      signature: String(data.signature || '').toLowerCase(),
    });
    if (seenSignedObservations.has(signedObservationKey)) continue;
    seenSignedObservations.add(signedObservationKey);
    merged.push(tx);
  }

  return merged;
};

const mergeExactAccountInputReplays = (txs: EntityTx[]): EntityTx[] => {
  const seen = new AccountInputReplayIndex();
  return txs.filter(tx => tx.type !== 'accountInput' || seen.admit(tx));
};

export const prioritizeScheduledWakeTransactions = (txs: EntityTx[]): EntityTx[] => {
  const wakes = txs.filter(tx => tx.type === 'scheduledWake');
  const [firstWake] = wakes;
  if (!firstWake) return txs;
  const canonicalWake = safeStringify(firstWake);
  if (wakes.some(wake => safeStringify(wake) !== canonicalWake)) {
    throw new Error('SCHEDULED_WAKE_CONFLICTING_INPUTS');
  }
  // The wake was computed from frame-start state. Run it before user/network
  // txs so a tx that replaces the same hook cannot invalidate or consume it.
  return [firstWake, ...txs.filter(tx => tx.type !== 'scheduledWake')];
};

type ConsensusInputOrder = Readonly<{
  targetHeight: number;
  priority: number;
}>;

export type EntityCommitPriorityPredicate = (input: EntityConsensusInput) => boolean;

const hasCrossJurisdictionSourcePullProposal = (input: EntityConsensusInput): boolean =>
  getEffectiveEntityInputTxs(input).some(tx =>
    tx.type === 'accountInput' &&
    accountInputProposal(tx.data)?.frame.accountTxs.some(accountTx =>
      accountTx.type === 'cross_pull_lock' && accountTx.data.leg === 'source') === true);

const consensusInputOrder = (
  input: EntityConsensusInput,
  hasVerifiedCommit: EntityCommitPriorityPredicate,
): ConsensusInputOrder | null => {
  if (input.proposedFrame && hasVerifiedCommit(input)) {
    return { targetHeight: input.proposedFrame.height, priority: 0 };
  }
  if (input.leaderTimeoutVote) {
    return { targetHeight: input.leaderTimeoutVote.targetHeight, priority: 1 };
  }
  if (input.proposedFrame) {
    return { targetHeight: input.proposedFrame.height, priority: 2 };
  }
  return null;
};

/**
 * Reorder only the slots belonging to one Entity/signer/height consensus race.
 * A due signed view change wins over every unverified network frame envelope.
 * `hankos` are proposer-supplied bytes until consensus replays the frame and
 * verifies the actual board quorum, so they must never influence pre-cap
 * scheduling. A later valid commit remains authoritative. Unrelated lanes
 * retain their exact order.
 */
export const prioritizeEntityConsensusInputs = <T extends EntityConsensusInput>(
  inputs: readonly T[],
  hasVerifiedCommit: EntityCommitPriorityPredicate = () => false,
): T[] => {
  const result = [...inputs];
  const positionsByRound = new Map<string, number[]>();
  result.forEach((input, index) => {
    const order = consensusInputOrder(input, hasVerifiedCommit);
    if (!order) return;
    const key = `${input.entityId.trim().toLowerCase()}:` +
      `${input.signerId.trim().toLowerCase()}:${order.targetHeight}`;
    const positions = positionsByRound.get(key) ?? [];
    positions.push(index);
    positionsByRound.set(key, positions);
  });
  for (const positions of positionsByRound.values()) {
    if (positions.length < 2) continue;
    const ordered = positions
      .flatMap((position, stableIndex) => {
        const input = result[position];
        const order = input ? consensusInputOrder(input, hasVerifiedCommit) : null;
        return input && order ? [{ input, stableIndex, priority: order.priority }] : [];
      })
      .sort((left, right) => left.priority - right.priority || left.stableIndex - right.stableIndex)
      .map(entry => entry.input);
    positions.forEach((position, index) => {
      const nextInput = ordered[index];
      if (nextInput !== undefined) result[position] = nextInput;
    });
  }
  return result;
};

export const entityInputMergeKey = (input: EntityConsensusInput): string => {
  const base = `${input.entityId.toLowerCase()}:${String(input.signerId || '').toLowerCase()}`;
  const runtimeOutput = input.entityTxs?.find(tx => tx.type === 'runtimeOutput');
  if (runtimeOutput) {
    // One authenticated Runtime output stays one envelope. An Account ACK or
    // another effect from the same sender must not inherit its authority.
    return `${base}:runtime-output:${String(input.from || '').toLowerCase()}:` +
      `${String(input.runtimeId || '').toLowerCase()}:${safeStringify(input.sourceRuntimeFrame)}:` +
      txFingerprint(runtimeOutput);
  }
  const atomicCrossJ = input.atomicCrossJurisdictionPair;
  if (atomicCrossJ) {
    const sourceFrame = input.sourceRuntimeFrame;
    if (!sourceFrame) throw new Error('ENTITY_INPUT_ATOMIC_CROSS_J_SOURCE_FRAME_MISSING');
    return `${base}:cross-j-atomic:${atomicCrossJ.phase}:${atomicCrossJ.pairKey}:` +
      `${sourceFrame.height}:${sourceFrame.timestamp}`;
  }
  if (input.jPrefixAttestations) {
    if (input.jPrefixAttestations.size !== 1) throw new Error('ENTITY_INPUT_J_PREFIX_MUST_BE_SPLIT');
    const entry = input.jPrefixAttestations.entries().next().value;
    if (!entry) throw new Error('ENTITY_INPUT_J_PREFIX_MISSING');
    const [rawSignerId, attestation] = entry;
    return `${base}:j-prefix:${rawSignerId.toLowerCase()}:` +
      `${attestation.targetEntityHeight}:${jPrefixAttestationHash(attestation)}`;
  }
  const vote = input.leaderTimeoutVote;
  if (input.bftMessage) {
    const msg = input.bftMessage;
    if (msg.kind === 'vote') {
      const v = msg.vote;
      return `${base}:bft-vote:${v.phase}:${v.height}:${v.view}:${v.voterId.toLowerCase()}:${v.frameHash.toLowerCase()}`;
    }
    if (msg.kind === 'synced') {
      return `${base}:bft-synced:${msg.signerId.toLowerCase()}:${msg.height}:${msg.askedAt}:${msg.watchedTo}`;
    }
    if (msg.kind === 'sync') {
      return `${base}:bft-sync:${msg.signerId.toLowerCase()}:${'height' in msg ? `${msg.height}:${msg.askedAt}` : 'ask'}`;
    }
    const q = msg.qc;
    return `${base}:bft-qc:${q.phase}:${q.height}:${q.view}:${q.frameHash.toLowerCase()}`;
  }
  if (!vote && input.hashPrecommits && input.hashPrecommits.size > 0) {
    const reference = input.hashPrecommitFrame;
    if (!reference) throw new Error('ENTITY_INPUT_PRECOMMIT_FRAME_REFERENCE_MISSING');
    return `${base}:precommit:${reference.height}:${reference.frameHash.toLowerCase()}`;
  }
  if (!vote) {
    // `from` is the authenticated runtime provenance used by ingress policy.
    // Combining transaction envelopes from different runtimes erases that
    // provenance and can make one sender appear to have authored another
    // sender's cross-j output. Local inputs still share the same empty-origin
    // lane and retain the normal same-frame merge behavior.
    // A source pull may depend on a target ACK for a sibling Entity in this
    // same Runtime batch. Keep that consumer in a separate Entity frame so the
    // producer can commit and its trusted local event can run first.
    const causalLane = hasCrossJurisdictionSourcePullProposal(input) ? ':cross-j-source-consumer' : '';
    return input.entityTxs?.length
      ? `${base}:tx-origin:${String(input.from || '').trim().toLowerCase()}${causalLane}`
      : base;
  }
  // Each timeout vote is its own signed consensus message. Collapsing several
  // voters into the target replica's route key drops quorum evidence before
  // Entity consensus can validate it.
  return `${base}:leader:${vote.targetHeight}:${vote.voterId.toLowerCase()}:${hashEntityLeaderVoteBody(vote)}`;
};

const mergePrecommitBundles = (
  existing: Map<string, string[]> | undefined,
  incoming: Map<string, string[]>,
): Map<string, string[]> | null => {
  const normalize = (bundles: Map<string, string[]>): Map<string, string[]> | null => {
    const normalized = new Map<string, string[]>();
    for (const [rawSignerId, signatures] of bundles) {
      const signerId = rawSignerId.trim().toLowerCase();
      if (normalized.has(signerId)) {
        return null;
      }
      normalized.set(signerId, [...signatures]);
    }
    return normalized;
  };
  const merged = existing ? normalize(existing) : new Map<string, string[]>();
  const normalizedIncoming = normalize(incoming);
  if (!merged || !normalizedIncoming) return null;
  for (const [signerId, signatures] of normalizedIncoming) {
    const previous = merged.get(signerId);
    if (previous) {
      const exactDuplicate = previous.length === signatures.length &&
        previous.every((signature, index) => signature === signatures[index]);
      if (!exactDuplicate) return null;
      continue;
    }
    merged.set(signerId, [...signatures]);
  }
  return merged;
};

const isExactTransactionReplay = (
  existing: EntityConsensusInput,
  incoming: EntityConsensusInput,
): boolean => {
  const existingAtomic = existing.atomicCrossJurisdictionPair;
  const incomingAtomic = incoming.atomicCrossJurisdictionPair;
  if (Boolean(existingAtomic) !== Boolean(incomingAtomic)) return false;
  if (existingAtomic && incomingAtomic && (
    existingAtomic.phase !== incomingAtomic.phase ||
    existingAtomic.pairKey !== incomingAtomic.pairKey
  )) return false;
  // Exact at-least-once delivery is one input, not two transactions. Keep the
  // authenticated provenance and source Runtime frame in the identity so two
  // independently certified effects can never collapse merely because their
  // nested transaction bytes happen to match.
  return String(existing.from || '').trim().toLowerCase() ===
      String(incoming.from || '').trim().toLowerCase() &&
    String(existing.runtimeId || '').trim().toLowerCase() ===
      String(incoming.runtimeId || '').trim().toLowerCase() &&
    safeStringify(existing.sourceRuntimeFrame) === safeStringify(incoming.sourceRuntimeFrame) &&
    // `existing` grows with every merged input. Reading all of it for each arrival made a burst quadratic.
    (existing.entityTxs?.length ?? 0) === (incoming.entityTxs?.length ?? 0) &&
    safeStringify(existing.entityTxs ?? []) === safeStringify(incoming.entityTxs ?? []);
};

const applyCausalEntityInputOrder = (
  inputs: EntityConsensusInput[],
  hasVerifiedCommit: EntityCommitPriorityPredicate,
): EntityConsensusInput[] => {
  const ready: EntityConsensusInput[] = [];
  const sourcePullConsumers: EntityConsensusInput[] = [];
  for (const input of inputs) {
    (hasCrossJurisdictionSourcePullProposal(input) ? sourcePullConsumers : ready).push(input);
  }
  // This is the only cross-input reorder: a source Pull consumes a target ACK
  // produced earlier in the same Runtime frame. Independent lanes retain the
  // exact accepted input order; IDs and payload bytes never decide position.
  return prioritizeEntityConsensusInputs([...ready, ...sourcePullConsumers], hasVerifiedCommit);
};

const matchingConsensusEvidence = (
  existing: EntityConsensusInput,
  input: EntityConsensusInput,
): boolean => {
  if (input.leaderTimeoutVote || existing.leaderTimeoutVote) {
    if (safeStringify(input.leaderTimeoutVote) !== safeStringify(existing.leaderTimeoutVote)) {
      return false;
    }
  }
  if (input.bftMessage || existing.bftMessage) {
    if (safeStringify(input.bftMessage) !== safeStringify(existing.bftMessage)) {
      return false;
    }
  }

  if (input.jPrefixAttestations || existing.jPrefixAttestations) {
    if (
      safeStringify(input.jPrefixAttestations) !==
      safeStringify(existing.jPrefixAttestations)
    ) {
      return false;
    }
  }
  return true;
};

export const mergeEntityInputs = (
  inputs: EntityConsensusInput[],
  hasVerifiedCommit: EntityCommitPriorityPredicate = () => false,
): EntityConsensusInput[] => {
  const merged = new Map<string, EntityConsensusInput>();
  const conflicts: EntityConsensusInput[] = [];
  let outputBoundary = 0;
  // Conflicting evidence stays a separate input for the canonical verifier and never moves the lanes around it. The
  // write-ahead log drops an ignored vote, so a replay would otherwise merge the inputs around it in another order.
  // An exact repeat of it is still one input.
  const keepSeparate = (key: string, input: EntityConsensusInput): void => {
    merged.set(`${key}:conflict:${safeStringify(input)}`, { ...input });
  };
  for (const input of inputs) {
    const isRuntimeOutput = input.entityTxs?.some(tx => tx.type === 'runtimeOutput') === true;
    const laneKey = entityInputMergeKey(input);
    const key = isRuntimeOutput ? laneKey : `${outputBoundary}:${laneKey}`;
    // Preserve ACK → output → ACK positions while retaining exact output replay
    // idempotency across the batch. Ordinary lanes cannot merge across effects.
    if (isRuntimeOutput && !merged.has(key)) outputBoundary += 1;

    const existing = merged.get(key);
    if (existing) {

      if (!matchingConsensusEvidence(existing, input)) {
        // A malformed envelope cannot erase a genuine vote or halt before typed rejection.
        keepSeparate(key, input);
        continue;
      }

      const existingFrameHash = existing.proposedFrame?.hash;
      const incomingFrameHash = input.proposedFrame?.hash;
      const existingFrameHeight = existing.proposedFrame?.height;
      const incomingFrameHeight = input.proposedFrame?.height;
      if (
        existingFrameHash &&
        incomingFrameHash &&
        (existingFrameHash !== incomingFrameHash || existingFrameHeight !== incomingFrameHeight)
      ) {
        const existingHasPrecommits = !!existing.hashPrecommits && existing.hashPrecommits.size > 0;
        const incomingHasPrecommits = !!input.hashPrecommits && input.hashPrecommits.size > 0;
        entityInputMergeLog.warn('frame.conflict', {
          entity: shortId(input.entityId),
          signer: shortId(input.signerId || ''),
          existing: shortHash(existingFrameHash),
          incoming: shortHash(incomingFrameHash),
          existingHeight: existingFrameHeight,
          incomingHeight: incomingFrameHeight,
          existingHasPrecommits,
          incomingHasPrecommits,
        });
        if (incomingHasPrecommits && !existingHasPrecommits) {
          merged.set(key, { ...input });
          conflicts.push(existing);
        } else {
          conflicts.push(input);
        }
        continue;
      }

      const precommits = input.hashPrecommits
        ? mergePrecommitBundles(existing.hashPrecommits, input.hashPrecommits)
        : undefined;
      if (precommits === null) {
        // These signatures are still unverified. Never let a forged first
        // bundle erase a later genuine vote or halt the Runtime.
        keepSeparate(key, input);
        continue;
      }

      if (input.entityTxs && !isExactTransactionReplay(existing, input)) {
        existing.entityTxs = mergeJEventTxs([...(existing.entityTxs || []), ...input.entityTxs]);
      }

      if (precommits) existing.hashPrecommits = precommits;

      if (input.proposedFrame) {
        const existingIsCommit = hasVerifiedCommit(existing);
        const incomingIsCommit = hasVerifiedCommit(input);
        if (!existing.proposedFrame || (incomingIsCommit && !existingIsCommit)) {
          existing.proposedFrame = input.proposedFrame;
        }
      }

    } else {
      merged.set(key, { ...input });
    }
  }

  const mergedInputs = Array.from(merged.values());
  return applyCausalEntityInputOrder([...mergedInputs, ...conflicts].map(input => {
    if (!input.entityTxs || input.entityTxs.length === 0) return input;
    return {
      ...input,
      entityTxs: prioritizeScheduledWakeTransactions(
        mergeExactAccountInputReplays(mergeJEventTxs(input.entityTxs)),
      ),
    };
  }), hasVerifiedCommit);
};
