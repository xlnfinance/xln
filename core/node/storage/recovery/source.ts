import type { EntityState } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import {
  loadEntityStatesAtHeightFromStorage,
  verifyStorageSnapshotAtHeight,
  type RuntimeFrame,
  type RuntimeFramePayloads,
} from '..';
import type { PersistedStorageReadApi } from '../read/persisted-read';
import type { RuntimeStorageApiDeps } from '../runtime-storage-deps';

export type PersistedRestoreSource = {
  latestHeight: number;
  latestMaterializedHeight: number;
  targetHeight: number;
  frame: RuntimeFrame;
  payloads: RuntimeFramePayloads;
  selectedSnapshotHeight: number;
  usesLiveMaterializedCheckpoint: boolean;
  restoredStates: Map<string, EntityState>;
};

/** Restore the newest retained height unless the caller asks for an older one. */
export const clampRestoreHeight = (latestHeight: number, requested?: number): number =>
  Math.max(1, Math.min(latestHeight, Number.isFinite(Number(requested)) ? Math.floor(Number(requested)) : latestHeight));

export const resolvePersistedRestoreSource = async (
  deps: RuntimeStorageApiDeps,
  reads: PersistedStorageReadApi,
  env: RuntimeReplica,
  targetHeightOverride?: number,
  options: { prunedTargetReturnsNull?: boolean } = {},
): Promise<PersistedRestoreSource | null> => {
  const persisted = await reads.openPersistedStorage(env);
  if (!persisted) return null;
  const { db, head } = persisted;
  const { latestHeight, latestMaterializedHeight } = head;

  const targetHeight = clampRestoreHeight(latestHeight, targetHeightOverride);
  const frame = await reads.readPersistedStorageFrameRecord(env, targetHeight);
  if (!frame) {
    if (
      options.prunedTargetReturnsNull &&
      targetHeight < head.latestSnapshotHeight &&
      await reads.resolvePersistedSnapshotHeight(env, targetHeight) !== targetHeight
    ) {
      return null;
    }
    throw new Error(`STORAGE_RESTORE_FRAME_MISSING: height=${targetHeight}`);
  }
  const payloads = await reads.readPersistedStorageFramePayloads(env, frame);

  const selectedSnapshotHeight = await reads.resolvePersistedSnapshotHeight(
    env,
    targetHeight,
  );
  const usesLiveMaterializedCheckpoint = latestMaterializedHeight === targetHeight;
  // A restore from the live materialized graph never reads the snapshot; only
  // a snapshot-sourced restore authenticates the snapshot it loads.
  if (selectedSnapshotHeight > 0 && !usesLiveMaterializedCheckpoint) {
    await verifyStorageSnapshotAtHeight(db, head, selectedSnapshotHeight);
  }

  const restoredStates = await loadEntityStatesAtHeightFromStorage({
    env,
    tryOpenDb: deps.tryOpenRuntimeWalDb,
    getRuntimeDb: deps.getRuntimeWalDb,
    height: targetHeight,
  });
  return {
    latestHeight,
    latestMaterializedHeight,
    targetHeight,
    frame,
    payloads,
    selectedSnapshotHeight,
    usesLiveMaterializedCheckpoint,
    restoredStates,
  };
};
