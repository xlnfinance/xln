import type { EntityState } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import {
  loadEntityStatesAtHeightFromStorage,
  readStorageHead,
  verifyStorageSnapshotAtHeight,
  type RuntimeFrame,
  type RuntimeFramePayloads,
} from '..';
import { readRawOrNull } from '../database/level';
import { findArchivedWalEpochForHeight, withArchivedWalEpochDb } from '../database/epoch-archive';
import { keySnapshotManifest } from '../keys';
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
  const snapshotInLive = selectedSnapshotHeight > 0 &&
    (await readRawOrNull(db, keySnapshotManifest(selectedSnapshotHeight))) !== null;
  let restoredStates: Map<string, EntityState>;
  // A restore from the live materialized graph never reads the snapshot; only
  // a snapshot-sourced restore authenticates the snapshot it loads.
  if (usesLiveMaterializedCheckpoint || selectedSnapshotHeight <= 0 || snapshotInLive) {
    if (selectedSnapshotHeight > 0 && !usesLiveMaterializedCheckpoint) {
      await verifyStorageSnapshotAtHeight(db, head, selectedSnapshotHeight);
    }
    restoredStates = await loadEntityStatesAtHeightFromStorage({
      env,
      tryOpenDb: deps.tryOpenRuntimeWalDb,
      getRuntimeDb: deps.getRuntimeWalDb,
      height: targetHeight,
    });
  } else {
    const epoch = await findArchivedWalEpochForHeight(env, selectedSnapshotHeight);
    if (!epoch) {
      throw new Error(`STORAGE_RESTORE_SNAPSHOT_MISSING:height=${targetHeight}`);
    }
    restoredStates = await withArchivedWalEpochDb(epoch.path, async epochDb => {
      const epochHead = await readStorageHead(epochDb);
      if (!epochHead) throw new Error(`STORAGE_RESTORE_SNAPSHOT_MISSING:height=${targetHeight}`);
      await verifyStorageSnapshotAtHeight(epochDb, epochHead, selectedSnapshotHeight);
      return loadEntityStatesAtHeightFromStorage({
        env,
        tryOpenDb: async () => true,
        getRuntimeDb: () => epochDb,
        height: selectedSnapshotHeight,
      });
    });
  }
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
