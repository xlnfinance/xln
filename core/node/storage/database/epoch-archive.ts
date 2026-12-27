import { dirname, join, basename } from 'node:path';
import { createStructuredLogger } from '../../../support/logger';
import { nodeProcess } from '../../../support/process/runtime-process';
import type { RuntimeReplica } from '../../../runtime/types';
import { fsyncStorageParentDirectory } from '../fs-durability';
import { resolveDbPath } from '../runtime-db-path';

const resolveWalDbPath = (env: RuntimeReplica): string => `${resolveDbPath(env, 'core')}-wal`;

const epochLog = createStructuredLogger('runtime.storage.epoch');

export type ArchivedWalEpoch = Readonly<{
  startHeight: number;
  endHeight: number;
  path: string;
  bytes: number;
}>;

export type CutOffRuntimeHistoryOptions = Readonly<{
  retainArchivedEpochs?: number;
  beforeHeight?: number;
}>;

export type CutOffRuntimeHistoryResult = Readonly<{
  deletedEpochs: readonly ArchivedWalEpoch[];
  retainedEpochs: readonly ArchivedWalEpoch[];
  freedBytes: number;
}>;

const parseArchivedEpochDirName = (
  entryName: string,
  walBaseName: string,
): { startHeight: number; endHeight: number } | null => {
  const prefix = `${walBaseName}-epoch-`;
  if (!entryName.startsWith(prefix)) return null;
  const match = /^(\d+)-(\d+)$/.exec(entryName.slice(prefix.length));
  if (!match) return null;
  const startHeight = Number(match[1]);
  const endHeight = Number(match[2]);
  if (
    !Number.isSafeInteger(startHeight) ||
    !Number.isSafeInteger(endHeight) ||
    startHeight < 1 ||
    endHeight < startHeight
  ) {
    return null;
  }
  return { startHeight, endHeight };
};

const measureDirectoryBytes = async (dirPath: string): Promise<number> => {
  const fs = await import('fs/promises');
  let total = 0;
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await measureDirectoryBytes(fullPath);
    } else if (entry.isFile()) {
      total += (await fs.stat(fullPath)).size;
    }
  }
  return total;
};

export const formatArchivedWalEpochPath = (
  walPath: string,
  startHeight: number,
  endHeight: number,
): string => `${walPath}-epoch-${startHeight}-${endHeight}`;

export const listArchivedWalEpochs = async (
  env: RuntimeReplica,
): Promise<ArchivedWalEpoch[]> => {
  if (!nodeProcess) return [];
  const fs = await import('fs/promises');
  const walPath = resolveWalDbPath(env);
  const parentDir = dirname(walPath);
  const walBaseName = basename(walPath);
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(parentDir, { withFileTypes: true });
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'ENOENT') return [];
    throw error;
  }
  const epochs: ArchivedWalEpoch[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const parsed = parseArchivedEpochDirName(entry.name, walBaseName);
    if (!parsed) continue;
    const path = join(parentDir, entry.name);
    epochs.push({
      startHeight: parsed.startHeight,
      endHeight: parsed.endHeight,
      path,
      bytes: await measureDirectoryBytes(path),
    });
  }
  return epochs.sort((left, right) =>
    left.endHeight !== right.endHeight
      ? left.endHeight - right.endHeight
      : left.startHeight - right.startHeight,
  );
};

/**
 * Deletes only complete archived WAL epoch directories outside retention.
 * Never mutates or partially truncates an epoch directory or the live WAL.
 * Setting `retainArchivedEpochs: 0` deletes all archived epochs and keeps only
 * the live active epoch.
 */
export const cutOffRuntimeHistory = async (
  env: RuntimeReplica,
  options: CutOffRuntimeHistoryOptions,
): Promise<CutOffRuntimeHistoryResult> => {
  if (!nodeProcess) return { deletedEpochs: [], retainedEpochs: [], freedBytes: 0 };
  const { retainArchivedEpochs, beforeHeight } = options;
  if (
    retainArchivedEpochs !== undefined &&
    (!Number.isSafeInteger(retainArchivedEpochs) || retainArchivedEpochs < 0)
  ) {
    throw new Error(`STORAGE_CUTOFF_RETAIN_EPOCHS_INVALID:${String(retainArchivedEpochs)}`);
  }
  if (
    beforeHeight !== undefined &&
    (!Number.isSafeInteger(beforeHeight) || beforeHeight < 0)
  ) {
    throw new Error(`STORAGE_CUTOFF_BEFORE_HEIGHT_INVALID:${String(beforeHeight)}`);
  }
  const epochs = await listArchivedWalEpochs(env);
  if (epochs.length === 0) return { deletedEpochs: [], retainedEpochs: [], freedBytes: 0 };

  const toDeleteSet = new Set<string>();
  if (beforeHeight !== undefined) {
    for (const epoch of epochs) {
      if (epoch.endHeight <= beforeHeight) toDeleteSet.add(epoch.path);
    }
  }
  if (retainArchivedEpochs !== undefined) {
    const surviving = epochs.filter(epoch => !toDeleteSet.has(epoch.path));
    const excess = Math.max(0, surviving.length - retainArchivedEpochs);
    for (const epoch of surviving.slice(0, excess)) {
      toDeleteSet.add(epoch.path);
    }
  }

  const deletedEpochs: ArchivedWalEpoch[] = [];
  const retainedEpochs: ArchivedWalEpoch[] = [];
  let freedBytes = 0;
  const fs = await import('fs/promises');
  for (const epoch of epochs) {
    if (!toDeleteSet.has(epoch.path)) {
      retainedEpochs.push(epoch);
      continue;
    }
    await fs.rm(epoch.path, { recursive: true, force: true });
    deletedEpochs.push(epoch);
    freedBytes += epoch.bytes;
    epochLog.info('storage_epoch.archived_deleted', {
      startHeight: epoch.startHeight,
      endHeight: epoch.endHeight,
      freedBytes: epoch.bytes,
    });
  }
  if (deletedEpochs.length > 0) {
    await fsyncStorageParentDirectory(resolveWalDbPath(env));
  }
  return { deletedEpochs, retainedEpochs, freedBytes };
};
