import { Level } from 'level';
import { createStructuredLogger } from '../../../support/logger';
import { nodeProcess } from '../../../support/process/runtime-process';
import type { RuntimeReplica } from '../../../runtime/types';
import type { RuntimeDbLike } from '../types';
import { fsyncStorageParentDirectory } from '../fs-durability';
import { resolveDbPath } from '../runtime-db-path';

const resolveWalDbPath = (env: RuntimeReplica): string => `${resolveDbPath(env, 'core')}-wal`;

// The wallet loads this module in a browser too, so the Node modules load only where files are touched.
const nodePath = () => import('node:path');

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
  const { join } = await nodePath();
  let total = 0;
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await measureDirectoryBytes(fullPath);
    } else if (entry.isFile()) {
      try {
        total += (await fs.stat(fullPath)).size;
      } catch (error) {
        // LevelDB can replace a listed file when a reader opens the archive.
        // The missing file contributes zero bytes. Losing its directory is still an error.
        if ((error as { code?: unknown })?.code !== 'ENOENT') throw error;
        if (!(await fs.stat(dirPath)).isDirectory()) throw error;
      }
    }
  }
  return total;
};

export const formatArchivedWalEpochPath = (
  walPath: string,
  startHeight: number,
  endHeight: number,
): string => `${walPath}-epoch-${startHeight}-${endHeight}`;

type ArchivedDbHandle = {
  db: Level<Buffer, Buffer> | null;
  openPromise: Promise<Level<Buffer, Buffer> | null>;
  refs: number;
  closing: boolean;
  waiters: Array<() => void>;
};

const archivedDbHandles = new Map<string, ArchivedDbHandle>();

const acquireArchivedDb = async (epochPath: string): Promise<{ handle: ArchivedDbHandle; db: Level<Buffer, Buffer> }> => {
  while (true) {
    const existing = archivedDbHandles.get(epochPath);
    if (existing) {
      if (existing.closing) {
        await new Promise<void>(resolve => existing.waiters.push(resolve));
        continue;
      }
      existing.refs += 1;
      try {
        const db = await existing.openPromise;
        if (!db) throw new Error(`STORAGE_EPOCH_ARCHIVE_MISSING:${epochPath}`);
        return { handle: existing, db };
      } catch (error) {
        releaseArchivedDb(epochPath, existing);
        throw error;
      }
    }
    const handle: ArchivedDbHandle = {
      db: null,
      openPromise: Promise.resolve(null),
      refs: 1,
      closing: false,
      waiters: [],
    };
    handle.openPromise = (async (): Promise<Level<Buffer, Buffer>> => {
      // Construct Level only after CURRENT exists: abstract-level queues
      // db.open() in a microtask inside the constructor, and classic-level
      // calls CreateDir even with createIfMissing: false.
      const fs = await import('fs/promises');
      const { join } = await nodePath();
      try {
        await fs.stat(join(epochPath, 'CURRENT'));
      } catch (error) {
        if ((error as { code?: unknown })?.code === 'ENOENT') {
          throw new Error(`STORAGE_EPOCH_ARCHIVE_MISSING:${epochPath}`, { cause: error });
        }
        throw error;
      }
      const db = new Level<Buffer, Buffer>(epochPath, {
        valueEncoding: 'buffer',
        keyEncoding: 'binary',
        createIfMissing: false,
      });
      handle.db = db;
      await db.open();
      return db;
    })();
    archivedDbHandles.set(epochPath, handle);
    try {
      const db = await handle.openPromise;
      if (!db) throw new Error(`STORAGE_EPOCH_ARCHIVE_MISSING:${epochPath}`);
      return { handle, db };
    } catch (error) {
      handle.refs -= 1;
      if (!handle.closing && archivedDbHandles.get(epochPath) === handle) {
        archivedDbHandles.delete(epochPath);
        for (const resolve of handle.waiters.splice(0)) resolve();
      } else if (handle.closing && handle.refs === 0) {
        for (const resolve of handle.waiters.splice(0)) resolve();
      }
      throw error;
    }
  }
};

const releaseArchivedDb = (epochPath: string, handle: ArchivedDbHandle): void => {
  handle.refs -= 1;
  if (handle.refs === 0) {
    if (handle.closing) {
      for (const resolve of handle.waiters.splice(0)) resolve();
    } else if (archivedDbHandles.get(epochPath) === handle) {
      handle.closing = true;
      void handle.db?.close().catch(() => {}).finally(() => {
        if (archivedDbHandles.get(epochPath) === handle) archivedDbHandles.delete(epochPath);
        for (const resolve of handle.waiters.splice(0)) resolve();
      });
    }
  }
};

const acquireExclusiveEpochRemoval = async (epochPath: string): Promise<ArchivedDbHandle> => {
  while (true) {
    const existing = archivedDbHandles.get(epochPath);
    if (existing) {
      if (existing.closing) {
        await new Promise<void>(resolve => existing.waiters.push(resolve));
        continue;
      }
      existing.closing = true;
      while (existing.refs > 0) {
        await new Promise<void>(resolve => existing.waiters.push(resolve));
      }
      await existing.openPromise.catch(() => {});
      await existing.db?.close().catch(() => {});
      // Keep the closing sentinel registered in `archivedDbHandles` until after
      // the caller renames `epochPath`, so no reader can reopen the old path.
      return existing;
    }
    const sentinel: ArchivedDbHandle = {
      db: null,
      openPromise: Promise.resolve(null),
      refs: 0,
      closing: true,
      waiters: [],
    };
    archivedDbHandles.set(epochPath, sentinel);
    return sentinel;
  }
};

const releaseExclusiveEpochRemoval = (epochPath: string, sentinel: ArchivedDbHandle): void => {
  if (archivedDbHandles.get(epochPath) === sentinel) archivedDbHandles.delete(epochPath);
  for (const resolve of sentinel.waiters.splice(0)) resolve();
};

export const listArchivedWalEpochs = async (
  env: RuntimeReplica,
  options: Readonly<{ measureBytes?: boolean }> = {},
): Promise<ArchivedWalEpoch[]> => {
  if (!nodeProcess) return [];
  const measureBytes = options.measureBytes !== false;
  const fs = await import('fs/promises');
  const { basename, dirname, join } = await nodePath();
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
      bytes: measureBytes ? await measureDirectoryBytes(path) : 0,
    });
  }
  return epochs.sort((left, right) =>
    left.endHeight !== right.endHeight
      ? left.endHeight - right.endHeight
      : left.startHeight - right.startHeight,
  );
};

export const sweepDeletingArchiveDirs = async (walPath: string): Promise<void> => {
  if (!nodeProcess) return;
  const fs = await import('fs/promises');
  const { basename, dirname, join } = await nodePath();
  const parentDir = dirname(walPath);
  const walBaseName = basename(walPath);
  const prefix = `${walBaseName}-epoch-`;
  const deletingPattern = /^\d+-\d+\.deleting-\d+-\d+$/;
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(parentDir, { withFileTypes: true });
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'ENOENT') return;
    throw error;
  }
  let swept = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(prefix) || !deletingPattern.test(entry.name.slice(prefix.length))) continue;
    await fs.rm(join(parentDir, entry.name), { recursive: true, force: true });
    swept = true;
  }
  if (swept) await fsyncStorageParentDirectory(walPath);
};

export const findArchivedWalEpochForHeight = async (
  env: RuntimeReplica,
  height: number,
): Promise<ArchivedWalEpoch | null> => {
  if (!Number.isSafeInteger(height) || height < 1) return null;
  const epochs = await listArchivedWalEpochs(env, { measureBytes: false });
  let match: ArchivedWalEpoch | null = null;
  for (const epoch of epochs) {
    if (epoch.startHeight <= height && height <= epoch.endHeight) {
      match = epoch;
    }
  }
  return match;
};

export const withArchivedWalEpochDb = async <T>(
  epochPath: string,
  fn: (db: RuntimeDbLike) => Promise<T>,
): Promise<T> => {
  const { handle, db } = await acquireArchivedDb(epochPath);
  try {
    return await fn(db);
  } finally {
    releaseArchivedDb(epochPath, handle);
  }
};

/**
 * Deletes only complete archived WAL epoch directories outside retention.
 * Never mutates or partially truncates an epoch directory or the live WAL.
 * Setting `retainArchivedEpochs: 0` deletes all archived epochs and keeps only
 * the live active epoch. Callers outside `rotateStorageEpochDb` must hold the
 * storage writer lock and ensure no rotation marker exists.
 */
export const cutOffRuntimeHistoryUnlocked = async (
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
  const walPath = resolveWalDbPath(env);
  await sweepDeletingArchiveDirs(walPath);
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
    const removalSentinel = await acquireExclusiveEpochRemoval(epoch.path);
    let deletingPath: string;
    try {
      // Atomic rename first so a SIGKILL mid-rm never leaves a half-deleted
      // directory under a valid `<wal>-epoch-<start>-<end>` name.
      deletingPath = `${epoch.path}.deleting-${process.pid}-${Date.now()}`;
      await fs.rename(epoch.path, deletingPath);
      await fsyncStorageParentDirectory(epoch.path);
    } finally {
      releaseExclusiveEpochRemoval(epoch.path, removalSentinel);
    }
    await fs.rm(deletingPath, { recursive: true, force: true });
    deletedEpochs.push(epoch);
    freedBytes += epoch.bytes;
    epochLog.info('storage_epoch.archived_deleted', {
      startHeight: epoch.startHeight,
      endHeight: epoch.endHeight,
      freedBytes: epoch.bytes,
    });
  }
  if (deletedEpochs.length > 0) {
    await fsyncStorageParentDirectory(walPath);
  }
  return { deletedEpochs, retainedEpochs, freedBytes };
};
