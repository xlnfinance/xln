import { buildRecoveryJournalFromStorageFrame } from '../queries/history';
import {
  buildStorageLiveReplicaMetaCommitment,
  buildStorageReplicaMetaCommitmentFromCheckpointPlan,
} from '../replica/replicas';
import { computeCanonicalStateHashFromEnv } from '../canonical-hash';
import { buildRuntimeCheckpointHeadPlan } from '../../../entity/consensus/certified-head-plan';
import { buildReplayVerifiableRuntimePostStateView } from '../wal/snapshot';
import { computeRuntimePostStateComponentDigests } from '../hashes';
import {
  computeStorageFrameHash,
  computeStoragePostStateHash,
  type RuntimeFrame,
} from '..';
import type { RuntimeReplica } from '../../../runtime/types';
import type { PersistedStorageReadApi } from '../read/persisted-read';
import type { RuntimeStorageApiDeps } from '../runtime-storage-deps';
import type { LoadedRuntimeStorage } from './load';

export type PersistedFrameVerification = {
  expectedStateHash: string;
  actualStateHash: string;
  expectedCanonicalStateHash: string;
  actualCanonicalStateHash: string;
  ok: boolean;
};

export type RuntimeChainVerification = PersistedFrameVerification & {
  latestHeight: number;
  checkpointHeight: number;
  selectedSnapshotHeight: number;
  restoredHeight: number;
};

/**
 * Bind each frame record replay/verify reads to its own hash and to its parent.
 */
export const assertFrameRecordLinked = (frame: RuntimeFrame, parentHash: string | null): string => {
  const actualHash = computeStorageFrameHash(frame);
  if (frame.frameHash !== actualHash) {
    throw new Error(
      `STORAGE_RESTORE_FRAME_HASH_MISMATCH:height=${frame.height}:expected=${actualHash}:actual=${frame.frameHash ?? 'none'}`,
    );
  }
  if (parentHash !== null && frame.prevFrameHash !== parentHash) {
    throw new Error(
      `STORAGE_RESTORE_FRAME_CHAIN_BROKEN:height=${frame.height}:expectedPrev=${parentHash}:actualPrev=${frame.prevFrameHash ?? 'none'}`,
    );
  }
  return actualHash;
};

/** Rebuild every value that a frame's post-state hash commits from the replayed Runtime. */
export const computeReplayedPostState = (
  env: RuntimeReplica,
  frame: Pick<RuntimeFrame,
    'height' | 'timestamp' | 'materializedState' | 'runtimeOutputCount' | 'runtimeOutputsDigest'>,
) => {
  const lineage = frame.materializedState === true
    ? buildRuntimeCheckpointHeadPlan(env)
    : null;
  const replicaMeta = lineage
    ? buildStorageReplicaMetaCommitmentFromCheckpointPlan(env, lineage)
    : buildStorageLiveReplicaMetaCommitment(env);
  const runtimeComponentDigests = computeRuntimePostStateComponentDigests(
    buildReplayVerifiableRuntimePostStateView(env),
  );
  const hash = computeStoragePostStateHash({
    height: frame.height,
    timestamp: frame.timestamp,
    replicaMetaDigest: replicaMeta.digest,
    runtimeComponentDigests,
    runtimeOutputCount: frame.runtimeOutputCount,
    runtimeOutputsDigest: frame.runtimeOutputsDigest,
  });
  return { lineage, replicaMeta, runtimeComponentDigests, hash };
};

export const verifyPersistedFrameState = (
  env: RuntimeReplica,
  frame: Pick<RuntimeFrame,
    'height' | 'timestamp' | 'postStateHash' | 'materializedState' | 'runtimeOutputCount' |
    'runtimeOutputsDigest' | 'canonicalStateHash'>,
): PersistedFrameVerification => {
  const expectedStateHash = frame.postStateHash;
  const actualStateHash = computeReplayedPostState(env, frame).hash;
  const expectedCanonicalStateHash = String(frame.canonicalStateHash || '');
  const actualCanonicalStateHash = expectedCanonicalStateHash
    ? computeCanonicalStateHashFromEnv(env)
    : '';
  return {
    expectedStateHash,
    actualStateHash,
    expectedCanonicalStateHash,
    actualCanonicalStateHash,
    ok:
      expectedStateHash === actualStateHash &&
      expectedCanonicalStateHash === actualCanonicalStateHash,
  };
};

type LoadPersistedRuntime = (
  runtimeId?: string | null,
  runtimeSeed?: string | null,
  targetHeight?: number,
) => Promise<LoadedRuntimeStorage | null>;

export const createRuntimeChainVerifier = (
  deps: RuntimeStorageApiDeps,
  reads: PersistedStorageReadApi,
  loadPersistedRuntime: LoadPersistedRuntime,
) => async (
  runtimeId?: string | null,
  runtimeSeed?: string | null,
  options?: { fromSnapshotHeight?: number },
): Promise<RuntimeChainVerification> => {
  const bootstrapEnv = reads.createPersistedStorageEnv(runtimeId, runtimeSeed);
  const latestHeight = await reads.resolvePersistedLatestHeight(bootstrapEnv);
  if (latestHeight <= 0) {
    throw new Error('REPLAY_INVARIANT_FAILED: no persisted runtime state');
  }
  const requestedFromHeight = Number.isFinite(Number(options?.fromSnapshotHeight))
    ? Math.max(1, Math.floor(Number(options?.fromSnapshotHeight)))
    : latestHeight;
  if (requestedFromHeight > latestHeight) {
    throw new Error(
      `REPLAY_INVARIANT_FAILED: requested height ${requestedFromHeight} exceeds latest ${latestHeight}`,
    );
  }
  const selectedSnapshotHeight = await reads.resolvePersistedSnapshotHeight(
    bootstrapEnv,
    requestedFromHeight,
  );
  const checkpointHeight = await reads.resolvePersistedSnapshotHeight(
    bootstrapEnv,
    latestHeight,
  );
  let verification: PersistedFrameVerification = {
    expectedStateHash: '',
    actualStateHash: '',
    expectedCanonicalStateHash: '',
    actualCanonicalStateHash: '',
    ok: true,
  };
  let restoredHeight = selectedSnapshotHeight;
  let restored: LoadedRuntimeStorage | null = null;
  try {
    await deps.closeRuntimeDb(bootstrapEnv);
    await deps.closeInfraDb(bootstrapEnv);
    restored = await loadPersistedRuntime(
      runtimeId,
      runtimeSeed,
      selectedSnapshotHeight,
    );
    if (!restored) {
      throw new Error(
        `REPLAY_INVARIANT_FAILED: failed to restore checkpoint at height ${selectedSnapshotHeight}`,
      );
    }
    let parentHash: string | null = null;
    for (let height = selectedSnapshotHeight; height <= latestHeight; height += 1) {
      const frame = await reads.readPersistedStorageFrameRecord(restored.env, height);
      if (!frame) {
        throw new Error(`REPLAY_INVARIANT_FAILED: missing persisted frame at height ${height}`);
      }
      parentHash = assertFrameRecordLinked(frame, parentHash);
      if (height > selectedSnapshotHeight) {
        const payloads = await reads.readPersistedStorageFramePayloads(restored.env, frame);
        await deps.replayRecoveryFrameJournals(
          restored.env,
          [buildRecoveryJournalFromStorageFrame(frame, payloads)],
        );
      }
      if (height < requestedFromHeight) continue;
      verification = verifyPersistedFrameState(restored.env, frame);
      restoredHeight = height;
      if (!verification.ok) break;
    }
  } finally {
    if (restored) {
      await deps.closeRuntimeDb(restored.env);
      await deps.closeInfraDb(restored.env);
    }
    await deps.closeRuntimeDb(bootstrapEnv);
    await deps.closeInfraDb(bootstrapEnv);
  }
  return {
    ...verification,
    latestHeight,
    checkpointHeight,
    selectedSnapshotHeight,
    restoredHeight,
  };
};
