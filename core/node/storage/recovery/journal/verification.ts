import { getCachedSignerPrivateKey } from '../../../../account/crypto';
import { safeStringify } from '../../../../protocol/serialization';
import type { RuntimeInputApplyResult } from '../../../../runtime/frame/apply';
import type { RuntimeReplica , RoutedEntityInput } from '../../../../runtime/types';
import type { EntityInfraContext } from '../../../../types/entity/infra-context';
import { computeStoragePostStateHash } from '../..';
import { computeRuntimePostStateComponentDigests } from '../../hashes';
import { computeCanonicalStateHashFromEnv } from '../../canonical-hash';
import {
  applyCertifiedEntityHeadPlan,
  buildRuntimeCheckpointHeadPlan,
} from '../../../../entity/consensus/certified-head-plan';
import {
  buildStorageLiveReplicaMetaCommitment,
  buildStorageReplicaMetaCommitmentFromCheckpointPlan,
  inspectStorageReplicaMetaEntries,
  summarizeStorageReplicaMetaEntries,
  summarizeStorageReplicaMetaFields,
  summarizeStorageReplicaMetaHeads,
} from '../../replica/replicas';
import type { PersistedFrameJournal } from '../../types';
import {
  buildStorageRuntimeMachineSnapshot,
  buildReplayVerifiableRuntimePostStateView,
  projectReplayVerifiableRuntimePostStateView,
} from '../../wal/snapshot';
import {
  assertRecoveryRuntimeMachineMatches,
  listRecoveryRuntimeMachineMismatchFields,
} from '../machine';
import { canonicalConsensusValuesEqual, encodeCanonicalConsensusBytes } from '../../../../protocol/serialization/binary-codec';
import { accountProposalEvidenceRank, accountProposalOutputIdentity, buildRouteOutputKey } from '../../../../runtime/delivery/identity';
import { keccakBytesHash } from '../../../../protocol/crypto/keccak-text';
import {
  prepareRuntimeOutputRows,
  type RuntimeOutputCommitment,
} from '../../wal/outbox-payload';
import { timePerfPhase } from '../../../../support/performance/profile';

/**
 * Replay regenerates only this frame's outputs, so only they need the signer
 * the live route chose. A retained output keeps the signer it was committed
 * with; the peer may have re-announced a new signer since, and hinting from it
 * made replay throw a conflict on every restart.
 */
export const collectCurrentOutputSignerHints = (
  outputs: readonly RoutedEntityInput[],
  height: number,
): Map<string, string> => {
  const hints = new Map<string, string>();
  for (const output of outputs) {
    if (output.sourceRuntimeFrame?.height !== height) continue;
    // Account delivery has one persisted shape: a raw atomic AccountInput.
    const carriesAccountInput = (output.entityTxs ?? []).some(tx => tx.type === 'accountInput');
    if (!carriesAccountInput) continue;
    const entityId = String(output.entityId || '').trim().toLowerCase();
    const signerId = String(output.signerId || '').trim().toLowerCase();
    if (!entityId || !signerId) {
      throw new Error(`RECOVERY_OUTPUT_SIGNER_HINT_INVALID:height=${height}`);
    }
    const existing = hints.get(entityId);
    if (existing && existing !== signerId) {
      throw new Error(
        `RECOVERY_OUTPUT_SIGNER_HINT_CONFLICT:height=${height}:` +
        `entity=${entityId}:left=${existing}:right=${signerId}`,
      );
    }
    hints.set(entityId, signerId);
  }
  return hints;
};

type PriorOutput = { output: RoutedEntityInput; index: number };

const financialEvidence = (output: RoutedEntityInput): RoutedEntityInput => ({ ...output, runtimeId: '' });

const withRuntimeRoute = (previous: RoutedEntityInput, runtimeId: string): RoutedEntityInput =>
  previous.runtimeId === runtimeId ? previous : { ...previous, runtimeId };

type RecordedOutput = RoutedEntityInput & {
  runtimeId: string;
  sourceRuntimeFrame: NonNullable<RoutedEntityInput['sourceRuntimeFrame']>;
};

function assertRecordedRoutes(rows: readonly RoutedEntityInput[], height: number): asserts rows is readonly RecordedOutput[] {
  for (const row of rows) {
    if (!row.sourceRuntimeFrame || row.sourceRuntimeFrame.height > height || !row.runtimeId) {
      throw new Error(`RECOVERY_OUTBOX_SOURCE_FRAME_INVALID:height=${height}`);
    }
  }
}

// Only a reissued proposal can occupy a slot before the next retained row.
// Other rows in the gap may already have been delivered. Use current IDs to
// locate prior slots only. Replay must independently regenerate their contents.
const selectReissuedSlots = (
  prior: ReadonlyMap<string, PriorOutput>,
  current: readonly RecordedOutput[],
  left: number,
  right?: number,
): RoutedEntityInput[] => {
  const slots: RoutedEntityInput[] = [];
  for (const row of current) {
    const key = accountProposalOutputIdentity(financialEvidence(row));
    const slot = key === null ? undefined : prior.get(key);
    if (!slot || slot.index <= left || (right !== undefined && slot.index >= right) ||
        accountProposalEvidenceRank(row) < accountProposalEvidenceRank(slot.output)) {
      // A bounded gap must consist entirely of replacements. After the last
      // retained row, the first fresh key starts the append-only suffix.
      return right === undefined ? slots : [];
    }
    slots.push(withRuntimeRoute(slot.output, row.runtimeId));
    left = slot.index;
  }
  return slots;
};

/** Transport retirement is external; retained rows must be exact prior verified outputs. */
export const selectRetainedRecoveryOutbox = (
  previous: readonly RoutedEntityInput[],
  recorded: readonly RoutedEntityInput[],
  height: number,
): RoutedEntityInput[] => {
  assertRecordedRoutes(recorded, height);
  const prior = new Map<string, PriorOutput>();
  for (const [index, output] of previous.entries()) {
    const key = buildRouteOutputKey(financialEvidence(output));
    if (prior.has(key)) throw new Error(`RECOVERY_OUTBOX_PRIOR_IDENTITY_AMBIGUOUS:height=${height}`);
    prior.set(key, { output, index });
  }
  const retained: RoutedEntityInput[] = [];
  let priorIndex = -1;
  let gapStart = 0;
  for (const [position, output] of recorded.entries()) {
    if (output.sourceRuntimeFrame.height === height) continue;
    const verified = prior.get(buildRouteOutputKey(financialEvidence(output)));
    if (!verified || !canonicalConsensusValuesEqual(financialEvidence(verified.output), financialEvidence(output))) {
      throw new Error(`RECOVERY_OUTBOX_RETAINED_OUTPUT_UNPROVEN:height=${height}`);
    }
    if (verified.index <= priorIndex) throw new Error(`RECOVERY_OUTBOX_RETAINED_ORDER_INVALID:height=${height}`);
    if (gapStart < position) {
      retained.push(...selectReissuedSlots(prior, recorded.slice(gapStart, position), priorIndex, verified.index));
    }
    gapStart = position + 1;
    priorIndex = verified.index;
    // Reuse prior verified evidence; recorded bytes cannot manufacture a new
    // financial output by declaring an older source frame or changing a signature.
    // Verified route rebinding changes only the transport destination; the
    // frame's committed route map and complete digest are checked during replay.
    retained.push(withRuntimeRoute(verified.output, output.runtimeId));
  }
  if (gapStart < recorded.length && priorIndex + 1 < previous.length) {
    retained.push(...selectReissuedSlots(prior, recorded.slice(gapStart), priorIndex));
  }
  return retained;
};

// Mismatch messages reach logs and incident journals. They carry counts,
// digests and the first differing position only: a Hub frame holds up to
// 10_000 outputs, and WAL inputs and contexts must not be copied into logs.
const firstDifferentIndex = (left: readonly unknown[], right: readonly unknown[]): number | null => {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (index >= left.length || index >= right.length) return index;
    if (!canonicalConsensusValuesEqual(left[index], right[index])) return index;
  }
  return null;
};

export const assertRecoveryOutboxMatches = (
  expectedOutputs: readonly RoutedEntityInput[],
  actualOutputs: readonly RoutedEntityInput[],
  expectedCommitment: RuntimeOutputCommitment,
  height: number,
): RuntimeOutputCommitment => {
  const persisted = prepareRuntimeOutputRows(height, expectedOutputs).commitment;
  const actual = prepareRuntimeOutputRows(height, actualOutputs).commitment;
  if (
    persisted.count === expectedCommitment.count &&
    persisted.digest === expectedCommitment.digest &&
    actual.count === expectedCommitment.count &&
    actual.digest === expectedCommitment.digest
  ) return actual;
  throw new Error(
    `RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH:height=${height}:` +
    safeStringify({
      expectedCommitment,
      persisted,
      actual,
      firstDifferentIndex: firstDifferentIndex(expectedOutputs, actualOutputs),
    }),
  );
};

const digestEntityContexts = (contexts: ReadonlyMap<string, EntityInfraContext>): Map<string, string> =>
  new Map([...contexts].map(([key, context]) => [key, keccakBytesHash(encodeCanonicalConsensusBytes(context))]));

const assertReplayEntityContexts = (
  frame: PersistedFrameJournal,
  height: number,
  result: RuntimeInputApplyResult,
): void => {
  const expectedContexts = frame.entityContexts ?? new Map<string, EntityInfraContext>();
  const expectedEntityContexts = timePerfPhase('recovery.verify.entityContexts.expected', () =>
    keccakBytesHash(encodeCanonicalConsensusBytes(expectedContexts)));
  const actualEntityContexts = timePerfPhase('recovery.verify.entityContexts.actual', () =>
    keccakBytesHash(encodeCanonicalConsensusBytes(result.entityContexts)));
  if (actualEntityContexts === expectedEntityContexts) return;
  const expectedByKey = digestEntityContexts(expectedContexts);
  const actualByKey = digestEntityContexts(result.entityContexts);
  const firstDifferentKey = [...new Set([...expectedByKey.keys(), ...actualByKey.keys()])]
    .sort().find(key => expectedByKey.get(key) !== actualByKey.get(key)) ?? null;
  throw new Error(
    `RECOVERY_JOURNAL_ENTITY_CONTEXTS_MISMATCH:height=${height}:` +
    `expectedDigest=${expectedEntityContexts}:actualDigest=${actualEntityContexts}:` +
    `expectedCount=${expectedByKey.size}:actualCount=${actualByKey.size}:` +
    `firstDifferentKey=${firstDifferentKey ?? 'none'}`,
  );
};

const replicaMetaMismatchInputs = (env: RuntimeReplica, frame: PersistedFrameJournal, result: RuntimeInputApplyResult) => ({
  entityInputs: frame.runtimeInput.entityInputs.map(input => ({
    entityId: input.entityId,
    signerId: input.signerId,
    entityTxCount: input.entityTxs?.length ?? 0,
    proposalHeight: input.proposedFrame?.height ?? null,
    hashPrecommits: input.hashPrecommits?.size ?? 0,
    hasSignerKey: input.signerId ? getCachedSignerPrivateKey(env, input.signerId) !== null : false,
  })),
  appliedEntityInputCount: result.appliedRuntimeInput.entityInputs.length,
  appliedRuntimeTxCount: result.appliedRuntimeInput.runtimeTxs.length,
  entityOutboxCount: result.entityOutbox.length,
});

/** Commitments derived from the replayed transition, including the regenerated outbox. */
export type VerifiedRecoveryCommitments = Readonly<Pick<PersistedFrameJournal,
  'height' | 'timestamp' | 'postStateHash' | 'canonicalStateHash' | 'runtimeOutputCount' | 'runtimeOutputsDigest'
>>;

export const verifyRecoveryJournalFrame = (
  env: RuntimeReplica,
  frame: PersistedFrameJournal,
  height: number,
  result: RuntimeInputApplyResult,
  outbox: RuntimeOutputCommitment,
): VerifiedRecoveryCommitments => {
  assertReplayEntityContexts(frame, height, result);
  const expectedRuntimeMachine = frame.runtimeMachine;
  if (expectedRuntimeMachine) {
    timePerfPhase('recovery.verify.runtimeMachine', () =>
      assertRecoveryRuntimeMachineMatches(env, expectedRuntimeMachine, height));
  }
  const lineage = timePerfPhase('recovery.verify.lineage', () => frame.materializedState === true
    ? buildRuntimeCheckpointHeadPlan(env)
    : null);
  const commitment = timePerfPhase('recovery.verify.replicaMeta', () => lineage
    ? buildStorageReplicaMetaCommitmentFromCheckpointPlan(env, lineage)
    : buildStorageLiveReplicaMetaCommitment(env));
  const debugHeight = typeof process === 'undefined'
    ? Number.NaN
    : Number(process.env['XLN_STORAGE_DEBUG_REPLICA_META_HEIGHT']);
  if (debugHeight === height) {
    console.error(`RECOVERY_REPLICA_META_DEBUG:${height}:${safeStringify({
      digest: commitment.digest,
      entries: inspectStorageReplicaMetaEntries(commitment.entries),
      certifiedHeads: [...env.state.eReplicas].map(([key, replica]) => ({
        key,
        certifiedFrameHead: replica.certifiedFrameHead ?? null,
      })),
    })}`);
  }
  if (commitment.digest !== frame.replicaMetaDigest) {
    throw new Error(
      `RECOVERY_JOURNAL_REPLICA_META_DIGEST_MISMATCH:height=${height}:` +
      `expected=${frame.replicaMetaDigest}:actual=${commitment.digest}:` +
      `actualEntries=${safeStringify(summarizeStorageReplicaMetaEntries(commitment.entries))}:` +
      `actualFields=${safeStringify(summarizeStorageReplicaMetaFields(commitment.entries))}:` +
      `actualHeads=${safeStringify(summarizeStorageReplicaMetaHeads(commitment.entries))}:` +
      `runtimeInput=${safeStringify(replicaMetaMismatchInputs(env, frame, result))}`,
    );
  }
  const postState = timePerfPhase('recovery.verify.postState', () => {
    const runtimeComponentDigests = computeRuntimePostStateComponentDigests(
      buildReplayVerifiableRuntimePostStateView(env),
    );
    return {
      runtimeComponentDigests,
      hash: computeStoragePostStateHash({
        height,
        timestamp: env.state.timestamp,
        replicaMetaDigest: commitment.digest,
        runtimeComponentDigests,
        runtimeOutputCount: outbox.count,
        runtimeOutputsDigest: outbox.digest,
      }),
    };
  });
  const postStateHash = postState.hash;
  if (postStateHash !== frame.postStateHash) {
    // Report only fixed field names and digests. Runtime-machine components
    // include encryption seeds; neither their values nor WAL inputs may enter
    // this diagnostic. Snapshot projection is evidence, never a second oracle.
    const recordedSnapshotComponents = expectedRuntimeMachine
      ? computeRuntimePostStateComponentDigests(
          projectReplayVerifiableRuntimePostStateView(expectedRuntimeMachine),
        )
      : null;
    const recordedByKey = new Map(recordedSnapshotComponents?.map(({ key, valueHash }) => [key, valueHash]));
    const actualByKey = new Map(postState.runtimeComponentDigests.map(({ key, valueHash }) => [key, valueHash]));
    throw new Error(
      `RECOVERY_JOURNAL_POST_STATE_HASH_MISMATCH:height=${height}:` +
      `expected=${frame.postStateHash}:actual=${postStateHash}:` +
      `diagnostics=${safeStringify({
        height,
        frameTimestamp: frame.timestamp,
        replayTimestamp: env.state.timestamp,
        runtimeTxTypes: frame.runtimeInput.runtimeTxs.map(tx => tx.type),
        replicaMetaDigest: commitment.digest,
        runtimeOutputCount: frame.runtimeOutputCount,
        runtimeOutputsDigest: frame.runtimeOutputsDigest,
        hasRecordedMachine: Boolean(expectedRuntimeMachine),
        actualComponents: postState.runtimeComponentDigests,
        recordedSnapshotComponents,
        componentMismatches: recordedSnapshotComponents
          ? [...new Set([...recordedByKey.keys(), ...actualByKey.keys()])]
              .sort().filter(key => recordedByKey.get(key) !== actualByKey.get(key))
          : null,
      })}`,
    );
  }
  let canonicalStateHash: string | undefined;
  if (frame.canonicalStateHash !== undefined) {
    canonicalStateHash = timePerfPhase('recovery.verify.runtimeState', () =>
      computeCanonicalStateHashFromEnv(env));
    if (canonicalStateHash !== frame.canonicalStateHash) {
      const actualMachine = buildStorageRuntimeMachineSnapshot(env);
      const fields = frame.runtimeMachine
        ? listRecoveryRuntimeMachineMismatchFields(
            frame.runtimeMachine,
            actualMachine,
          )
        : ['runtimeMachine'];
      throw new Error(
        `RECOVERY_JOURNAL_STATE_HASH_MISMATCH:height=${height}:` +
        `expected=${frame.canonicalStateHash}:actual=${canonicalStateHash}:` +
        `runtimeMachineDiff=${fields.join(',') || 'none'}`,
      );
    }
  }
  if (lineage) applyCertifiedEntityHeadPlan(env, lineage);
  return {
    height: env.state.height,
    timestamp: env.state.timestamp,
    postStateHash,
    ...(canonicalStateHash !== undefined ? { canonicalStateHash } : {}),
    runtimeOutputCount: outbox.count,
    runtimeOutputsDigest: outbox.digest,
  };
};
