import { Level } from 'level';
import { createStructuredLogger } from '../../support/logger';
import { nodeProcess } from '../../support/process/runtime-process';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';
import { safeStringify } from '../../protocol/serialization';
import type { RuntimeReplica } from '../../runtime/types';
import {
  clearRuntimeDbWriteCache,
  readStorageHead,
  seedFreshStorageEpoch,
  seedFreshWalEpoch,
  storageHeadsEqual,
  verifyStorageTailIntegrity,
} from './';
import { resolveStorageRuntimeConfig } from './database/config';
import {
  cutOffRuntimeHistoryUnlocked,
  formatArchivedWalEpochPath,
  sweepDeletingArchiveDirs,
  type CutOffRuntimeHistoryOptions,
  type CutOffRuntimeHistoryResult,
} from './database/epoch-archive';
import { verifyLiveStorageIntegrity } from './read/integrity/live';
import { assertTypeScriptStorageNamespaces } from './read/integrity/native-authority';
import { assertStorageSafetyOverridesAllowed } from './commit/safety';
import {
  fsyncStorageParentDirectory,
  writeDurableFile,
} from './fs-durability';
import { takeReaderTurn, takeWriterTurn, type LocalTurn, type LocalTurnLimits } from './database/local-turn';
import { withReadProgress } from './database/level';
import { readStorageFrameRecord } from './read/read';
import { resolveDbNamespace, resolveDbPath } from './runtime-db-path';

type RuntimeLifecycleState = NonNullable<RuntimeReplica['infrastructure']>;
type RuntimeDbHandleRole = 'storage-current' | 'runtime-wal' | 'infra';

const storageLog = createStructuredLogger('runtime.storage');
const closingRuntimeDbHandles = new Set<string>();
type HeldWriterLockScope = {
  run<T>(locks: Set<string>, fn: () => T): T;
  getStore(): Set<string> | undefined;
};

// Server only, loaded without a static import: the browser bundle replaces
// node:async_hooks with an empty stub, so `new AsyncLocalStorage()` would throw.
const heldWriterLocks: HeldWriterLockScope | undefined = (() => {
  const getBuiltinModule = (nodeProcess as { getBuiltinModule?: (id: string) => unknown } | undefined)
    ?.getBuiltinModule;
  const hooks = getBuiltinModule?.('node:async_hooks') as
    | { AsyncLocalStorage?: new () => HeldWriterLockScope }
    | undefined;
  return hooks?.AsyncLocalStorage ? new hooks.AsyncLocalStorage() : undefined;
})();

const runtimeDbHandleKey = (env: RuntimeReplica, role: RuntimeDbHandleRole): string => {
  if (role === 'storage-current') return resolveStorageDbPath(env, 'current');
  if (role === 'runtime-wal') return resolveRuntimeWalDbPath(env);
  return resolveDbPath(env, 'infra');
};

const assertRuntimeDbNotClosing = (env: RuntimeReplica, role: RuntimeDbHandleRole): void => {
  if (closingRuntimeDbHandles.has(runtimeDbHandleKey(env, role))) {
    throw new Error(`STORAGE_HANDLE_STATUS_CONFLICT:role=${role}:status=closing`);
  }
};

const formatStorageError = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const createRuntimeLevel = (path: string): Level<Buffer, Buffer> =>
  new Level<Buffer, Buffer>(path, {
    valueEncoding: 'buffer',
    keyEncoding: 'binary',
  });

/** The caller has already forgotten the handle, so nobody can open the path again until it is free. */
const closeRuntimeDbHandle = async (
  env: RuntimeReplica,
  role: RuntimeDbHandleRole,
  db: Level<Buffer, Buffer>,
): Promise<void> => {
  const key = runtimeDbHandleKey(env, role);
  closingRuntimeDbHandles.add(key);
  clearRuntimeDbWriteCache(db);
  try {
    await db.close();
  } catch (error) {
    storageLog.warn('storage_db.close_failed', { role, error: formatStorageError(error) });
    throw error;
  } finally {
    clearRuntimeDbWriteCache(db);
    closingRuntimeDbHandles.delete(key);
  }
};

/** Every caller awaits one opening. A browser that blocks storage answers false; any other failure may be retried. */
const openRuntimeDbHandleOnce = async (
  state: RuntimeLifecycleState,
  role: RuntimeDbHandleRole,
  field: 'storageDbOpenPromise' | 'runtimeWalDbOpenPromise',
  open: () => Promise<void>,
): Promise<boolean> => {
  state[field] ??= (async () => {
    try {
      await open();
      return true;
    } catch (error) {
      if (error instanceof Error && (error.name === 'SecurityError' || error.name === 'InvalidStateError')) {
        storageLog.warn('storage_db.blocked', { role, error: formatStorageError(error) });
        return false;
      }
      state[field] = null;
      throw error;
    }
  })();
  try {
    return await state[field];
  } catch (error) {
    storageLog.error('storage_db.open_failed', { role, error: formatStorageError(error) });
    throw error;
  }
};

export type RuntimeStorageDbDeps = {
  ensureRuntimeInfrastructure(env: RuntimeReplica): RuntimeLifecycleState;
};

export {
  deriveRuntimeIdFromSeed,
  normalizeDbNamespace,
  resolveDbNamespace,
  resolveDbPath,
} from './runtime-db-path';

export type StorageDbRole = 'current';

type StorageEpochRotationMarker = {
  version: 2;
  snapshotHeight: number;
  epochStartHeight: number;
  walPath: string;
  walArchivePath: string;
  nextWalPath: string;
  currentPath: string;
  nextCurrentPath: string;
  createdAt: number;
};

const storageEpochRecoveryPromises = new Map<string, Promise<void>>();
/**
 * An interrupted rotation can only be inherited from a previous process. Once
 * this process has resolved that inheritance for a namespace, the answer
 * cannot change under it — this process is the single writer. Recording the
 * completion keeps the filesystem probes off the per-frame path.
 */
const storageEpochRecoveryCompleted = new Set<string>();

export const resolveStorageDbPath = (env: RuntimeReplica, role: StorageDbRole = 'current'): string => {
  const base = resolveDbPath(env, 'core');
  return `${base}-storage-${role}`;
};

export const resolveRuntimeWalDbPath = (env: RuntimeReplica): string => {
  const base = resolveDbPath(env, 'core');
  return `${base}-wal`;
};

export const STORAGE_WRITER_LOCK_TTL_MS = 30_000;

export type StorageWriterLockBoundary =
  | 'after-candidate-sync'
  | 'after-canonical-link';

export type StorageWriterLockOptions = LocalTurnLimits & {
  onBoundary?: (boundary: StorageWriterLockBoundary) => void | Promise<void>;
};

export const resolveStorageWriterLockPath = (env: RuntimeReplica): string => {
  const base = resolveDbPath(env, 'core');
  return `${base}-writer.lock`;
};

const retainedStorageWriterLocks = new Map<string, StorageWriterLockBody>();
/** Locks of reads that were given up. The writer that waited takes the lock over and keeps or releases it as its own. */
const abandonedStorageReadLocks = new Map<string, StorageWriterLockBody>();

const takeAbandonedReadLock = (lockPath: string): StorageWriterLockBody | null => {
  const lock = abandonedStorageReadLocks.get(lockPath) ?? null;
  abandonedStorageReadLocks.delete(lockPath);
  return lock;
};

type StorageWriterLockBody = {
  owner: string;
  pid?: number;
  runtimeId?: string;
  frameHeight?: number;
  acquiredAt: number;
  expiresAt: number;
};

const parseStorageWriterLock = (raw: string): StorageWriterLockBody => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('STORAGE_WRITER_LOCK_INVALID:json', { cause: error });
  }
  const body = requireBoundaryRecord(parsed, 'STORAGE_WRITER_LOCK_INVALID');
  requireExactBoundaryKeys(
    body,
    ['owner', 'acquiredAt', 'expiresAt'],
    ['pid', 'runtimeId', 'frameHeight'],
    'STORAGE_WRITER_LOCK_FIELDS_INVALID',
  );
  const owner = body['owner'];
  if (typeof owner !== 'string' || !owner.trim()) {
    throw new Error('STORAGE_WRITER_LOCK_OWNER_INVALID');
  }
  const acquiredAt = body['acquiredAt'];
  const expiresAt = body['expiresAt'];
  if (typeof acquiredAt !== 'number' || !Number.isFinite(acquiredAt) ||
      typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new Error('STORAGE_WRITER_LOCK_TIME_INVALID');
  }
  const pid = body['pid'];
  if (pid !== undefined && (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)) {
    throw new Error('STORAGE_WRITER_LOCK_PID_INVALID');
  }
  const runtimeId = body['runtimeId'];
  if (runtimeId !== undefined && (typeof runtimeId !== 'string' || !runtimeId.trim())) {
    throw new Error('STORAGE_WRITER_LOCK_RUNTIME_ID_INVALID');
  }
  const frameHeight = body['frameHeight'];
  const normalizedFrameHeight = frameHeight === undefined
    ? undefined
    : requireBoundaryInteger(frameHeight, 'STORAGE_WRITER_LOCK_FRAME_HEIGHT_INVALID');
  return {
    owner,
    ...(pid === undefined ? {} : { pid }),
    ...(runtimeId === undefined ? {} : { runtimeId }),
    ...(normalizedFrameHeight === undefined ? {} : { frameHeight: normalizedFrameHeight }),
    acquiredAt,
    expiresAt,
  };
};

const storageWriterLockHeldError = (lockPath: string, lock: StorageWriterLockBody | null): Error => {
  const owner = lock?.owner ? ` owner=${lock.owner}` : '';
  const frame = typeof lock?.frameHeight === 'number' ? ` frame=${lock.frameHeight}` : '';
  return new Error(`STORAGE_WRITER_LOCK_HELD: path=${lockPath}${owner}${frame}`);
};

const storageWriterErrorCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code || '')
    : '';

const storageWriterPidIsAlive = (pid: number | undefined): boolean => {
  if (!Number.isFinite(pid) || Number(pid) <= 0) return false;
  try {
    nodeProcess?.kill(Number(pid), 0);
    return true;
  } catch (error) {
    const code = storageWriterErrorCode(error);
    if (code === 'ESRCH') return false;
    // EPERM proves that a process owns the PID even though this runtime cannot
    // signal it. Treating EPERM as death could delete a live contender's
    // candidate before it publishes the canonical hard link.
    if (code === 'EPERM') return true;
    throw new Error(`STORAGE_WRITER_PID_PROBE_FAILED:pid=${pid}:code=${code || 'UNKNOWN'}`, {
      cause: error,
    });
  }
};

/**
 * Owner and candidate tokens this process holds right now. A PID equal to ours
 * is alive only for one of these: containers restart a crashed writer under
 * the same PID, and its leftover lock then refused startup until someone
 * deleted the file by hand.
 */
const liveStorageWriterTokens = new Set<string>();

const storageWriterTokenIsAlive = (pid: number | undefined, token: string): boolean =>
  pid !== undefined && pid === nodeProcess?.pid
    ? liveStorageWriterTokens.has(token)
    : storageWriterPidIsAlive(pid);

let staleStorageLockSequence = 0;

const readStorageWriterLock = async (
  lockPath: string,
  fs: typeof import('fs/promises'),
): Promise<StorageWriterLockBody | null> => {
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    return raw ? parseStorageWriterLock(raw) : null;
  } catch (error) {
    if (storageWriterErrorCode(error) === 'ENOENT') return null;
    throw error;
  }
};

const unlinkStorageFileIfPresent = async (
  filePath: string,
  fs: typeof import('fs/promises'),
): Promise<void> => {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (storageWriterErrorCode(error) !== 'ENOENT') throw error;
  }
};

const cleanupDeadStorageWriterCandidates = async (
  lockPath: string,
  fs: typeof import('fs/promises'),
  path: typeof import('path'),
): Promise<void> => {
  const directory = path.dirname(lockPath);
  const candidatePrefix = `${path.basename(lockPath)}.candidate-`;
  const candidateNames = (await fs.readdir(directory))
    .filter(name => name.startsWith(candidatePrefix))
    .sort();
  let sawDeadCandidate = false;

  for (const candidateName of candidateNames) {
    const candidatePath = path.join(directory, candidateName);
    const suffix = candidateName.slice(candidatePrefix.length);
    const match = /^(\d+)-(\d+)-(\d+)$/.exec(suffix);
    if (!match) {
      throw new Error(`STORAGE_WRITER_CANDIDATE_NAME_INVALID:${candidatePath}`);
    }
    const ownerPid = Number(match[1]);
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
      throw new Error(`STORAGE_WRITER_CANDIDATE_PID_INVALID:${candidatePath}`);
    }
    // Candidate filenames are created before the body is written. The PID in
    // the exclusive filename is therefore the only recovery evidence that is
    // guaranteed to survive a kill at every write boundary. Never inspect or
    // delete a candidate while that owner PID is alive.
    if (storageWriterTokenIsAlive(ownerPid, candidatePath)) continue;
    await unlinkStorageFileIfPresent(candidatePath, fs);
    sawDeadCandidate = true;
  }

  if (sawDeadCandidate) await fsyncStorageParentDirectory(lockPath);
};

const storageWriterLockIsReclaimable = (lock: StorageWriterLockBody | null): lock is StorageWriterLockBody => {
  if (!lock) return false;
  // A recorded local PID is a stronger liveness oracle than the lease clock.
  // Reclaim a SIGKILL orphan immediately; never steal from a live process even
  // if a long persistence operation outlives the advisory TTL.
  if (typeof lock.pid === 'number') return !storageWriterTokenIsAlive(lock.pid, lock.owner);
  return lock.expiresAt <= Date.now();
};

/** Take the lock file away if it still is the one that the caller judged. */
const removeStorageLockIf = async (
  lockPath: string,
  action: 'release' | 'stale' | 'malformed',
  fs: typeof import('fs/promises'),
  isExpected: (moved: StorageWriterLockBody | null) => boolean,
): Promise<boolean> => {
  staleStorageLockSequence += 1;
  const movedPath = `${lockPath}.${action}-${nodeProcess?.pid ?? 'unknown'}-${Date.now()}-${staleStorageLockSequence}`;
  try {
    await fs.rename(lockPath, movedPath);
  } catch (error) {
    if (storageWriterErrorCode(error) === 'ENOENT') return false;
    throw error;
  }

  const removed = isExpected(await readStorageWriterLock(movedPath, fs));
  if (!removed) {
    // Another contender replaced the path after our observation. Restore its
    // inode only if the canonical path is still empty, then fail closed.
    await fs.link(movedPath, lockPath).catch((error) => {
      if (storageWriterErrorCode(error) !== 'EEXIST') throw error;
    });
  }
  await unlinkStorageFileIfPresent(movedPath, fs);
  return removed;
};

const removeStorageLockIfOwned = (
  lockPath: string,
  expectedOwner: string,
  action: 'release' | 'stale',
  fs: typeof import('fs/promises'),
): Promise<boolean> => removeStorageLockIf(lockPath, action, fs, moved => moved?.owner === expectedOwner);

const tryReclaimExpiredStorageLock = async (
  lockPath: string,
  fs: typeof import('fs/promises'),
): Promise<boolean> => {
  const observed = await readStorageWriterLock(lockPath, fs);
  if (!storageWriterLockIsReclaimable(observed)) return false;
  return removeStorageLockIfOwned(lockPath, observed.owner, 'stale', fs);
};

const acquireStorageRecoveryLock = async (
  env: RuntimeReplica,
  recoveryPath: string,
  fs: typeof import('fs/promises'),
  path: typeof import('path'),
): Promise<StorageWriterLockBody> => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await tryAcquireStorageWriterLock(env, recoveryPath, fs, path);
    } catch (error) {
      if (storageWriterErrorCode(error) !== 'EEXIST') throw error;
      const observed = await readStorageWriterLock(recoveryPath, fs);
      const reclaimed = observed
        ? await tryReclaimExpiredStorageLock(recoveryPath, fs)
        : await removeStorageLockIf(recoveryPath, 'malformed', fs, moved => moved === null);
      if (!reclaimed) {
        throw storageWriterLockHeldError(recoveryPath, await readStorageWriterLock(recoveryPath, fs));
      }
    }
  }
  throw storageWriterLockHeldError(recoveryPath, await readStorageWriterLock(recoveryPath, fs));
};

const storageLockIsOwnedBy = async (
  lockPath: string,
  owner: StorageWriterLockBody,
  fs: typeof import('fs/promises'),
): Promise<boolean> => (await readStorageWriterLock(lockPath, fs))?.owner === owner.owner;

const releaseStorageRecoveryLock = async (
  lockPath: string,
  owner: StorageWriterLockBody,
  fs: typeof import('fs/promises'),
): Promise<void> => {
  liveStorageWriterTokens.delete(owner.owner);
  await removeStorageLockIfOwned(lockPath, owner.owner, 'release', fs);
};

const tryAcquireStorageWriterLock = async (
  env: RuntimeReplica,
  lockPath: string,
  fs: typeof import('fs/promises'),
  path: typeof import('path'),
  options: StorageWriterLockOptions = {},
): Promise<StorageWriterLockBody> => {
  const now = Date.now();
  staleStorageLockSequence += 1;
  const ownerSequence = staleStorageLockSequence;
  const body: StorageWriterLockBody = {
    owner: `${nodeProcess?.pid ?? 'unknown'}:${now}:${Math.max(0, Number(env.state.height || 0))}:${ownerSequence}`,
    ...(typeof nodeProcess?.pid === 'number' ? { pid: nodeProcess.pid } : {}),
    ...(typeof env.runtimeId === 'string' ? { runtimeId: env.runtimeId } : {}),
    frameHeight: Math.max(0, Number(env.state.height || 0)),
    acquiredAt: now,
    expiresAt: now + STORAGE_WRITER_LOCK_TTL_MS,
  };
  const directory = path.dirname(lockPath);
  const candidatePath = `${lockPath}.candidate-${nodeProcess?.pid ?? 'unknown'}-${now}-${ownerSequence}`;
  await fs.mkdir(directory, { recursive: true });
  await cleanupDeadStorageWriterCandidates(lockPath, fs, path);
  liveStorageWriterTokens.add(candidatePath);
  try {
    return await publishStorageWriterCandidate(lockPath, candidatePath, directory, body, fs, options);
  } finally {
    liveStorageWriterTokens.delete(candidatePath);
  }
};

const publishStorageWriterCandidate = async (
  lockPath: string,
  candidatePath: string,
  directory: string,
  body: StorageWriterLockBody,
  fs: typeof import('fs/promises'),
  options: StorageWriterLockOptions,
): Promise<StorageWriterLockBody> => {
  const handle = await fs.open(candidatePath, 'wx');
  try {
    await handle.writeFile(`${safeStringify(body)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  let canonicalLinked = false;
  try {
    await options.onBoundary?.('after-candidate-sync');
    // The canonical path becomes visible only after the complete owner body is
    // fsynced. A crash leaves either no canonical lock or a fully parseable one.
    await fs.link(candidatePath, lockPath);
    canonicalLinked = true;
    const directoryHandle = await fs.open(directory, 'r');
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
    await options.onBoundary?.('after-canonical-link');
  } catch (error) {
    if (canonicalLinked) {
      await removeStorageLockIfOwned(lockPath, body.owner, 'release', fs);
    }
    await unlinkStorageFileIfPresent(candidatePath, fs);
    throw error;
  }
  await unlinkStorageFileIfPresent(candidatePath, fs);
  liveStorageWriterTokens.add(body.owner);
  return body;
};

const releaseStorageWriterLock = async (
  lockPath: string,
  owner: StorageWriterLockBody,
  fs: typeof import('fs/promises'),
): Promise<void> => {
  liveStorageWriterTokens.delete(owner.owner);
  if (!await removeStorageLockIfOwned(lockPath, owner.owner, 'release', fs)) {
    throw new Error(
      `STORAGE_WRITER_LOCK_OWNERSHIP_LOST: path=${lockPath} expected=${owner.owner} ` +
      `actual=${(await readStorageWriterLock(lockPath, fs))?.owner ?? 'missing'}`,
    );
  }
};

type BrowserLockManager = {
  request<T>(
    name: string,
    options: { mode: 'exclusive' },
    callback: (lock: unknown) => Promise<T>,
  ): Promise<T>;
};

const getBrowserLockManager = (): BrowserLockManager | null => {
  const browserNavigator = (globalThis as typeof globalThis & {
    navigator?: { locks?: BrowserLockManager };
  }).navigator;
  return browserNavigator?.locks ?? null;
};

const withBrowserStorageWriterLock = async <T>(env: RuntimeReplica, fn: () => Promise<T>): Promise<T> => {
  const locks = getBrowserLockManager();
  if (!locks) {
    throw new Error(`STORAGE_BROWSER_WRITER_LOCK_UNAVAILABLE: namespace=${resolveDbNamespace({ env })}`);
  }
  const lockName = `xln:storage-writer:${resolveDbNamespace({ env })}`;
  return locks.request(lockName, { mode: 'exclusive' }, async (lock) => {
    if (!lock) throw new Error(`STORAGE_BROWSER_WRITER_LOCK_NOT_GRANTED: namespace=${resolveDbNamespace({ env })}`);
    return fn();
  });
};

const withStorageWriterLockMode = async <T>(
  env: RuntimeReplica,
  fn: () => Promise<T>,
  options: StorageWriterLockOptions = {},
  retainAfterUse = false,
): Promise<T> => {
  if (!nodeProcess) return withBrowserStorageWriterLock(env, fn);

  const lockPath = resolveStorageWriterLockPath(env);
  const turn = takeWriterTurn(lockPath, options);
  if (!turn) throw storageWriterLockHeldError(lockPath, retainedStorageWriterLocks.get(lockPath) ?? null);
  return withDurableStorageLock(env, lockPath, await turn, fn, options, retainAfterUse, true);
};

/** The turn settles who goes first in this process. The durable lock keeps every other process out. */
const withDurableStorageLock = async <T>(
  env: RuntimeReplica,
  lockPath: string,
  turn: LocalTurn,
  fn: () => Promise<T>,
  options: StorageWriterLockOptions,
  retainAfterUse: boolean,
  isWriter = true,
): Promise<T> => {

  // A live Runtime owns one namespace for its whole process lifetime. Reusing
  // that durable ownership avoids fsyncing a candidate lock and its directory
  // for every frame. The PID in the retained body still lets a replacement
  // process reclaim the namespace immediately after SIGKILL.
  if (retainedStorageWriterLocks.has(lockPath)) {
    try {
      return await turn.run(
        isWriter
          ? () => {
              const nextHeld = new Set(heldWriterLocks?.getStore());
              nextHeld.add(lockPath);
              return heldWriterLocks ? heldWriterLocks.run(nextHeld, fn) : fn();
            }
          : fn,
        () => {},
      );
    } finally {
      turn.end();
    }
  }

  let acquired = takeAbandonedReadLock(lockPath);
  const fs = await import('fs/promises');
  try {
    const path = await import('path');
    try {
      acquired ??= await tryAcquireStorageWriterLock(env, lockPath, fs, path, options);
    } catch (error) {
      if (storageWriterErrorCode(error) !== 'EEXIST') throw error;

      const recoveryPath = `${lockPath}.recovery`;
      let recoveryOwner: StorageWriterLockBody | null = null;
      try {
        recoveryOwner = await acquireStorageRecoveryLock(env, recoveryPath, fs, path);

        const existing = await readStorageWriterLock(lockPath, fs);
        if (!await storageLockIsOwnedBy(recoveryPath, recoveryOwner, fs)) {
          throw storageWriterLockHeldError(recoveryPath, await readStorageWriterLock(recoveryPath, fs));
        }
        if (!existing) {
          if (!await removeStorageLockIf(lockPath, 'malformed', fs, moved => moved === null)) {
            throw storageWriterLockHeldError(lockPath, await readStorageWriterLock(lockPath, fs));
          }
        } else {
          if (!storageWriterLockIsReclaimable(existing)) {
            throw storageWriterLockHeldError(lockPath, existing);
          }
          if (!await removeStorageLockIfOwned(lockPath, existing.owner, 'stale', fs)) {
            throw storageWriterLockHeldError(lockPath, await readStorageWriterLock(lockPath, fs));
          }
        }
        try {
          acquired = await tryAcquireStorageWriterLock(env, lockPath, fs, path, options);
        } catch (acquireError) {
          if (storageWriterErrorCode(acquireError) !== 'EEXIST') throw acquireError;
          throw storageWriterLockHeldError(lockPath, await readStorageWriterLock(lockPath, fs));
        }
      } finally {
        if (recoveryOwner) {
          await releaseStorageRecoveryLock(recoveryPath, recoveryOwner, fs);
        }
      }
    }

  const isWriterMode = isWriter;
  return await turn.run(
    isWriterMode
      ? () => {
          const nextHeld = new Set(heldWriterLocks?.getStore());
          nextHeld.add(lockPath);
          return heldWriterLocks ? heldWriterLocks.run(nextHeld, fn) : fn();
        }
      : fn,
    () => {
      if (acquired) abandonedStorageReadLocks.set(lockPath, acquired);
      acquired = null;
    },
  );
  } finally {
    try {
      if (acquired && retainAfterUse) {
        retainedStorageWriterLocks.set(lockPath, acquired);
      } else if (acquired) {
        await releaseStorageWriterLock(lockPath, acquired, fs);
      }
    } finally {
      turn.end();
    }
  }
};

export const withStorageWriterLock = <T>(
  env: RuntimeReplica,
  fn: () => Promise<T>,
  options: StorageWriterLockOptions = {},
): Promise<T> => withStorageWriterLockMode(env, fn, options, false);

export const withRetainedStorageWriterLock = <T>(
  env: RuntimeReplica,
  fn: () => Promise<T>,
  limits: LocalTurnLimits = {},
): Promise<T> => withStorageWriterLockMode(env, fn, limits, true);

export const releaseRetainedStorageWriterLock = async (
  env: RuntimeReplica,
): Promise<void> => {
  if (!nodeProcess) return;
  const lockPath = resolveStorageWriterLockPath(env);
  // closeRuntimeDb drains the frame loop first, so no commit runs or waits here in a normal close. A writer at this
  // point is a fault of the caller and stays loud. Running reads are waited for.
  const waiting = takeWriterTurn(lockPath);
  if (!waiting) throw storageWriterLockHeldError(lockPath, retainedStorageWriterLocks.get(lockPath) ?? null);
  const turn = await waiting;
  try {
    const retained = retainedStorageWriterLocks.get(lockPath) ?? takeAbandonedReadLock(lockPath);
    if (!retained) return;
    const fs = await import('fs/promises');
    await releaseStorageWriterLock(lockPath, retained, fs);
    retainedStorageWriterLocks.delete(lockPath);
  } finally {
    turn.end();
  }
};

/**
 * Pin a multi-read recovery view against snapshot publication and replay
 * pruning. Browser runtimes share the same Web Lock with frame writers; node
 * readers take turns with the commits of their process (database/local-turn.ts) and
 * fail loudly on an external live contender instead of a torn WAL window.
 */
export const withStorageConsistentRead = async <T>(
  env: RuntimeReplica,
  reader: string,
  fn: () => Promise<T>,
  limits: LocalTurnLimits = {},
): Promise<T> => {
  if (!nodeProcess) return withBrowserStorageWriterLock(env, fn);
  const pendingRotation = env.infrastructure?.storageEpochRotatePromise;
  if (pendingRotation) await pendingRotation;
  const lockPath = resolveStorageWriterLockPath(env);
  const recoveryKey = resolveStorageRotationMarkerPath(env);
  let recoveryContentionRetries = 0;
  // Wait for our reader turn before probing crash markers so a live writer
  // holding a rotation marker never triggers a spurious STORAGE_WRITER_LOCK_HELD.
  while (true) {
    const turn = await takeReaderTurn(lockPath, reader, limits);
    let needsRecovery = false;
    try {
      if (!storageEpochRecoveryCompleted.has(recoveryKey)) {
        const hasRot = await storagePathExists(recoveryKey);
        const hasRestore = await storagePathExists(resolveStorageRestoreCleanupMarkerPath(env));
        if (hasRot || hasRestore) {
          needsRecovery = true;
        }
      }
    } catch (error) {
      turn.end();
      throw error;
    }
    if (!needsRecovery) {
      return withDurableStorageLock(env, lockPath, turn, async () => {
        storageEpochRecoveryCompleted.add(recoveryKey);
        return fn();
      }, {}, false, false);
    }
    turn.end();
    try {
      await recoverStorageEpochRotation(env);
    } catch (error) {
      if (
        recoveryContentionRetries < 4 &&
        error instanceof Error &&
        error.message.startsWith('STORAGE_WRITER_LOCK_HELD')
      ) {
        recoveryContentionRetries += 1;
        continue;
      }
      throw error;
    }
  }
};

const resolveStorageRotationMarkerPath = (env: RuntimeReplica): string => {
  const base = resolveDbPath(env, 'core');
  return `${base}-storage-rotation.json`;
};

export type StorageRestoreCleanupMarker = Readonly<{
  version: 1;
  height: number;
  postStateHash: string;
}>;

export const resolveStorageRestoreCleanupMarkerPath = (env: RuntimeReplica): string => {
  const base = resolveDbPath(env, 'core');
  return `${base}-storage-restore-cleanup.json`;
};

const readStorageRestoreCleanupMarker = async (
  env: RuntimeReplica,
): Promise<StorageRestoreCleanupMarker | null> => {
  if (!nodeProcess) return null;
  const fs = await import('fs/promises');
  const markerPath = resolveStorageRestoreCleanupMarkerPath(env);
  let raw: string;
  try {
    raw = await fs.readFile(markerPath, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'ENOENT') return null;
    throw error;
  }
  const parsed = requireBoundaryRecord(JSON.parse(raw), `STORAGE_RESTORE_CLEANUP_MARKER_INVALID:path=${markerPath}`);
  requireExactBoundaryKeys(parsed, ['version', 'height', 'postStateHash'], [], `STORAGE_RESTORE_CLEANUP_MARKER_FIELDS_INVALID:path=${markerPath}`);
  const height = requireBoundaryInteger(parsed['height'], `STORAGE_RESTORE_CLEANUP_MARKER_HEIGHT_INVALID:path=${markerPath}`);
  const postStateHash = parsed['postStateHash'];
  if (parsed['version'] !== 1 || height <= 0 || typeof postStateHash !== 'string' || !postStateHash) {
    throw new Error(`STORAGE_RESTORE_CLEANUP_MARKER_INVALID:path=${markerPath}`);
  }
  return { version: 1, height, postStateHash };
};

export const writeStorageRestoreCleanupMarker = async (
  env: RuntimeReplica,
  marker: StorageRestoreCleanupMarker,
): Promise<void> => {
  if (!nodeProcess) return;
  storageEpochRecoveryCompleted.delete(resolveStorageRotationMarkerPath(env));
  await writeDurableFile(resolveStorageRestoreCleanupMarkerPath(env), `${safeStringify(marker)}\n`);
};

export const removeStorageRestoreCleanupMarker = async (env: RuntimeReplica): Promise<void> => {
  if (!nodeProcess) return;
  const fs = await import('fs/promises');
  const markerPath = resolveStorageRestoreCleanupMarkerPath(env);
  await fs.rm(markerPath, { force: true });
  await fs.rm(`${markerPath}.tmp`, { force: true });
  await fsyncStorageParentDirectory(markerPath);
};

const recoverStorageRestoreCleanupBody = async (env: RuntimeReplica): Promise<void> => {
  const marker = await readStorageRestoreCleanupMarker(env);
  if (!marker) return;
  const walPath = resolveRuntimeWalDbPath(env);
  if (await storagePathExists(walPath)) {
    const existingWal = env.infrastructure?.runtimeWalDb as Level<Buffer, Buffer> | undefined;
    const reuseOpen = existingWal && existingWal.status === 'open';
    const walDb = reuseOpen ? existingWal : createRuntimeLevel(walPath);
    if (!reuseOpen) await walDb.open();
    try {
      const committed = await readStorageFrameRecord(walDb, marker.height);
      if (committed?.postStateHash === marker.postStateHash) {
        await cutOffRuntimeHistoryUnlocked(env, { retainArchivedEpochs: 0 });
      }
    } finally {
      if (!reuseOpen) await walDb.close();
    }
  }
  await removeStorageRestoreCleanupMarker(env);
};

const storageStateFields = (_role: StorageDbRole) => ({
  dbField: 'storageDb',
  openField: 'storageDbOpenPromise',
  openedField: 'storageDbOpened',
} as const);

export const getStorageDb = (
  env: RuntimeReplica,
  deps: RuntimeStorageDbDeps,
  role: StorageDbRole = 'current',
): Level<Buffer, Buffer> => {
  assertRuntimeDbNotClosing(env, `storage-${role}`);
  const state = deps.ensureRuntimeInfrastructure(env);
  const fields = storageStateFields(role);
  const existing = state[fields.dbField] as Level<Buffer, Buffer> | undefined;
  if (existing) return existing;
  const db = createRuntimeLevel(resolveStorageDbPath(env, role));
  state[fields.dbField] = db;
  return db;
};

export const closeStorageDb = async (
  env: RuntimeReplica,
  role: StorageDbRole = 'current',
): Promise<void> => {
  const state = env.infrastructure;
  if (!state) return;
  const fields = storageStateFields(role);
  const db = state[fields.dbField] as Level<Buffer, Buffer> | undefined;
  if (!db) return;
  state[fields.dbField] = null;
  state[fields.openField] = null;
  delete state[fields.openedField];
  if (!state.storageEpochRotatePromise) {
    storageEpochRecoveryCompleted.delete(resolveStorageRotationMarkerPath(env));
  }
  await closeRuntimeDbHandle(env, `storage-${role}`, db);
};

const storagePathExists = async (path: string): Promise<boolean> => {
  if (!nodeProcess) return false;
  const fs = await import('fs/promises');
  try {
    await fs.stat(path);
    return true;
  } catch (error) {
    if (storageWriterErrorCode(error) === 'ENOENT') return false;
    throw new Error(`STORAGE_PATH_STAT_FAILED:path=${path}`, { cause: error });
  }
};

const readStorageRotationMarker = async (env: RuntimeReplica): Promise<StorageEpochRotationMarker | null> => {
  if (!nodeProcess) return null;
  const fs = await import('fs/promises');
  const markerPath = resolveStorageRotationMarkerPath(env);
  let raw: string;
  try {
    raw = await fs.readFile(markerPath, 'utf8');
  } catch (error) {
    if (storageWriterErrorCode(error) === 'ENOENT') return null;
    throw new Error(`STORAGE_EPOCH_MARKER_READ_FAILED:path=${markerPath}`, { cause: error });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`STORAGE_EPOCH_MARKER_INVALID:path=${markerPath}`, { cause: error });
  }
  const marker = requireBoundaryRecord(parsed, `STORAGE_EPOCH_MARKER_INVALID:path=${markerPath}`);
  requireExactBoundaryKeys(
    marker,
    [
      'version',
      'snapshotHeight',
      'epochStartHeight',
      'walPath',
      'walArchivePath',
      'nextWalPath',
      'currentPath',
      'nextCurrentPath',
      'createdAt',
    ],
    [],
    `STORAGE_EPOCH_MARKER_FIELDS_INVALID:path=${markerPath}`,
  );
  if (
    marker['version'] !== 2 ||
    typeof marker['walPath'] !== 'string' || !marker['walPath'] ||
    typeof marker['walArchivePath'] !== 'string' || !marker['walArchivePath'] ||
    typeof marker['nextWalPath'] !== 'string' || !marker['nextWalPath'] ||
    typeof marker['currentPath'] !== 'string' || !marker['currentPath'] ||
    typeof marker['nextCurrentPath'] !== 'string' || !marker['nextCurrentPath'] ||
    !Number.isSafeInteger(marker['snapshotHeight']) || Number(marker['snapshotHeight']) <= 0 ||
    !Number.isSafeInteger(marker['epochStartHeight']) || Number(marker['epochStartHeight']) <= 0 ||
    typeof marker['createdAt'] !== 'number' || !Number.isFinite(marker['createdAt'])
  ) {
    throw new Error(`STORAGE_EPOCH_MARKER_INVALID:path=${markerPath}`);
  }
  return {
    version: 2,
    snapshotHeight: Number(marker['snapshotHeight']),
    epochStartHeight: Number(marker['epochStartHeight']),
    walPath: marker['walPath'],
    walArchivePath: marker['walArchivePath'],
    nextWalPath: marker['nextWalPath'],
    currentPath: marker['currentPath'],
    nextCurrentPath: marker['nextCurrentPath'],
    createdAt: marker['createdAt'],
  };
};

const writeStorageRotationMarker = async (env: RuntimeReplica, marker: StorageEpochRotationMarker): Promise<void> => {
  if (!nodeProcess) return;
  const markerPath = resolveStorageRotationMarkerPath(env);
  await writeDurableFile(markerPath, `${safeStringify(marker)}\n`);
};

const removeStorageRotationMarker = async (env: RuntimeReplica): Promise<void> => {
  if (!nodeProcess) return;
  const fs = await import('fs/promises');
  const markerPath = resolveStorageRotationMarkerPath(env);
  await fs.rm(markerPath, { force: true });
  await fs.rm(`${markerPath}.tmp`, { force: true });
  await fsyncStorageParentDirectory(markerPath);
};

const sweepStaleNextEpochDirs = async (dbPath: string): Promise<void> => {
  const fs = await import('fs/promises');
  const { basename, dirname, join } = await import('node:path');
  const parentDir = dirname(dbPath);
  const prefix = `${basename(dbPath)}-next-`;
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(parentDir, { withFileTypes: true });
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    if (!/^\d+$/.test(entry.name.slice(prefix.length))) continue;
    await fs.rm(join(parentDir, entry.name), { recursive: true, force: true });
  }
};

export const cutOffRuntimeHistory = async (
  env: RuntimeReplica,
  options: CutOffRuntimeHistoryOptions,
): Promise<CutOffRuntimeHistoryResult> => {
  if (!nodeProcess) return { deletedEpochs: [], retainedEpochs: [], freedBytes: 0 };
  return withStorageWriterLock(env, async () => {
    if (await storagePathExists(resolveStorageRotationMarkerPath(env))) {
      throw new Error('STORAGE_CUTOFF_ROTATION_MARKER_PRESENT');
    }
    if (await storagePathExists(resolveStorageRestoreCleanupMarkerPath(env))) {
      throw new Error('STORAGE_CUTOFF_RESTORE_CLEANUP_MARKER_PRESENT');
    }
    return cutOffRuntimeHistoryUnlocked(env, options);
  });
};

const recoverStorageEpochRotationBody = async (env: RuntimeReplica): Promise<void> => {
  const fs = await import('fs/promises');
  const marker = await readStorageRotationMarker(env);
  if (!marker) return;

  const walPath = resolveRuntimeWalDbPath(env);
  const currentPath = resolveStorageDbPath(env, 'current');
  const expectedNextWalPath = `${walPath}-next-${marker.snapshotHeight}`;
  const expectedNextCurrentPath = `${currentPath}-next-${marker.snapshotHeight}`;
  const expectedArchivePath = formatArchivedWalEpochPath(
    walPath,
    marker.epochStartHeight,
    marker.snapshotHeight,
  );
  if (
    marker.walPath !== walPath ||
    marker.walArchivePath !== expectedArchivePath ||
    marker.nextWalPath !== expectedNextWalPath ||
    marker.currentPath !== currentPath ||
    marker.nextCurrentPath !== expectedNextCurrentPath
  ) {
    throw new Error(
      `STORAGE_EPOCH_MARKER_PATH_MISMATCH:` +
      `wal=${marker.walPath}:${walPath}:` +
      `archive=${marker.walArchivePath}:${expectedArchivePath}:` +
      `nextWal=${marker.nextWalPath}:${expectedNextWalPath}:` +
      `current=${marker.currentPath}:${currentPath}:` +
      `nextCurrent=${marker.nextCurrentPath}:${expectedNextCurrentPath}`,
    );
  }

  const walExists = await storagePathExists(marker.walPath);
  const archiveExists = await storagePathExists(marker.walArchivePath);
  const nextWalExists = await storagePathExists(marker.nextWalPath);
  if (!walExists && !archiveExists && !nextWalExists) {
    throw new Error(`STORAGE_EPOCH_RECOVERY_WAL_MISSING:snapshot=${marker.snapshotHeight}`);
  }
  if (walExists && archiveExists && nextWalExists) {
    throw new Error(`STORAGE_EPOCH_RECOVERY_STATE_INVALID:snapshot=${marker.snapshotHeight}`);
  }
  let walSwappedForward = false;
  if (!walExists && nextWalExists) {
    storageLog.warn('storage_epoch.recover_complete_wal', { snapshotHeight: marker.snapshotHeight });
    await fs.rename(marker.nextWalPath, marker.walPath);
    await fsyncStorageParentDirectory(marker.walPath);
    walSwappedForward = true;
  } else if (!walExists && archiveExists) {
    storageLog.warn('storage_epoch.recover_rollback_wal', { snapshotHeight: marker.snapshotHeight });
    await fs.rename(marker.walArchivePath, marker.walPath);
    await fsyncStorageParentDirectory(marker.walPath);
  } else if (walExists && nextWalExists) {
    storageLog.warn('storage_epoch.recover_remove_stale_next_wal', { snapshotHeight: marker.snapshotHeight });
    await fs.rm(marker.nextWalPath, { recursive: true, force: true });
    await fsyncStorageParentDirectory(marker.nextWalPath);
  } else if (walExists && archiveExists && !nextWalExists) {
    walSwappedForward = true;
  }

  const currentExists = await storagePathExists(marker.currentPath);
  const nextCurrentExists = await storagePathExists(marker.nextCurrentPath);
  if (!currentExists && nextCurrentExists) {
    storageLog.warn('storage_epoch.recover_complete_current', { snapshotHeight: marker.snapshotHeight });
    await fs.rename(marker.nextCurrentPath, marker.currentPath);
    await fsyncStorageParentDirectory(marker.currentPath);
  } else if (currentExists && nextCurrentExists && walSwappedForward) {
    storageLog.warn('storage_epoch.recover_replace_stale_current', { snapshotHeight: marker.snapshotHeight });
    await fs.rm(marker.currentPath, { recursive: true, force: true });
    await fs.rename(marker.nextCurrentPath, marker.currentPath);
    await fsyncStorageParentDirectory(marker.currentPath);
  } else if (currentExists && nextCurrentExists) {
    storageLog.warn('storage_epoch.recover_remove_stale_next_current', { snapshotHeight: marker.snapshotHeight });
    await fs.rm(marker.nextCurrentPath, { recursive: true, force: true });
    await fsyncStorageParentDirectory(marker.nextCurrentPath);
  }

  await removeStorageRotationMarker(env);
};

const recoverStorageEpochRotationOnce = async (env: RuntimeReplica): Promise<void> => {
  if (!nodeProcess) return;
  const hasRotationMarker = await storagePathExists(resolveStorageRotationMarkerPath(env));
  const hasRestoreCleanupMarker = await storagePathExists(resolveStorageRestoreCleanupMarkerPath(env));
  if (!hasRotationMarker && !hasRestoreCleanupMarker) return;
  const runBody = async () => {
    if (hasRotationMarker) await recoverStorageEpochRotationBody(env);
    if (hasRestoreCleanupMarker) await recoverStorageRestoreCleanupBody(env);
  };
  const lockPath = resolveStorageWriterLockPath(env);
  if (heldWriterLocks?.getStore()?.has(lockPath)) {
    await runBody();
    return;
  }
  await withStorageWriterLock(env, runBody);
};

const writerStorageEpochRecoveryPromises = new Map<string, Promise<void>>();

const recoverStorageEpochRotation = async (env: RuntimeReplica): Promise<void> => {
  if (!nodeProcess) return;
  const key = resolveStorageRotationMarkerPath(env);
  const lockPath = resolveStorageWriterLockPath(env);
  // A caller that already holds the writer lock must never join a non-writer
  // reader's recovery promise, which can fail with STORAGE_WRITER_LOCK_HELD,
  // yet concurrent opens inside one writer (e.g. Promise.all) must serialize.
  if (heldWriterLocks?.getStore()?.has(lockPath)) {
    if (storageEpochRecoveryCompleted.has(key)) return;
    const existingWriter = writerStorageEpochRecoveryPromises.get(key);
    if (existingWriter) {
      await existingWriter;
      return;
    }
    const writerRecovery = recoverStorageEpochRotationOnce(env);
    writerStorageEpochRecoveryPromises.set(key, writerRecovery);
    try {
      await writerRecovery;
      storageEpochRecoveryCompleted.add(key);
    } finally {
      writerStorageEpochRecoveryPromises.delete(key);
    }
    return;
  }
  if (storageEpochRecoveryCompleted.has(key)) return;
  const existing = storageEpochRecoveryPromises.get(key);
  if (existing) {
    await existing;
    return;
  }
  const recovery = recoverStorageEpochRotationOnce(env);
  storageEpochRecoveryPromises.set(key, recovery);
  try {
    await recovery;
    storageEpochRecoveryCompleted.add(key);
  } finally {
    storageEpochRecoveryPromises.delete(key);
  }
};

const waitForStorageEpochRotation = async (
  env: RuntimeReplica,
  deps: RuntimeStorageDbDeps,
): Promise<void> => {
  const pending = deps.ensureRuntimeInfrastructure(env).storageEpochRotatePromise;
  if (pending) await pending;
};

export const tryOpenStorageDb = async (
  env: RuntimeReplica,
  deps: RuntimeStorageDbDeps,
  role: StorageDbRole = 'current',
): Promise<boolean> => {
  /*
   * INVARIANT: a namespace is opened once per process, at the first frame that
   * needs it, and every later frame reuses that handle. Rotation waits,
   * inherited-rotation recovery and path probes belong to that one opening —
   * a committing frame must not pay for them, and must not even await them.
   */
  const state = deps.ensureRuntimeInfrastructure(env);
  const fields = storageStateFields(role);
  if (state[fields.openedField] === true) return true;
  await waitForStorageEpochRotation(env, deps);
  await recoverStorageEpochRotation(env);
  const opened = await openRuntimeDbHandleOnce(state, `storage-${role}`, fields.openField, async () => {
    const db = getStorageDb(env, deps, role);
    await db.open();
    assertStorageSafetyOverridesAllowed();
  });
  if (opened) state[fields.openedField] = true;
  return opened;
};

export const rotateStorageEpochDb = async (
  env: RuntimeReplica,
  deps: RuntimeStorageDbDeps,
  snapshotHeight: number,
  timestamp = env.state.timestamp,
  onProgress?: (stage: string) => void,
): Promise<boolean> => {
  if (!nodeProcess) return false;
  const state = deps.ensureRuntimeInfrastructure(env);
  if (state.storageEpochRotatePromise) {
    await state.storageEpochRotatePromise;
    return true;
  }
  const rotation = (async () => {
    const walPath = resolveRuntimeWalDbPath(env);
    const currentPath = resolveStorageDbPath(env, 'current');
    const nextWalPath = `${walPath}-next-${snapshotHeight}`;
    const nextCurrentPath = `${currentPath}-next-${snapshotHeight}`;
    const fs = await import('fs/promises');
    const walDb = getRuntimeWalDb(env, deps);
    const currentDb = getStorageDb(env, deps, 'current');

    await sweepDeletingArchiveDirs(walPath);
    await sweepStaleNextEpochDirs(walPath);
    await sweepStaleNextEpochDirs(currentPath);

    const nextWalDb = createRuntimeLevel(nextWalPath);
    let walSeed: Awaited<ReturnType<typeof seedFreshWalEpoch>>;
    await nextWalDb.open();
    try {
      walSeed = await seedFreshWalEpoch({
        sourceWalDb: walDb,
        targetWalDb: nextWalDb,
        snapshotHeight,
        ...(onProgress ? { onProgress } : {}),
      });
    } finally {
      await nextWalDb.close();
    }

    // Reopen and fully verify the seeded WAL before archiving or publishing.
    // `verifyStorageTailIntegrity` already runs `verifyStorageSnapshotIntegrity`,
    // and `withReadProgress` keeps `STORAGE_WRITE_TIMEOUT` alive only on real reads.
    const verifyWalDb = createRuntimeLevel(nextWalPath);
    await verifyWalDb.open();
    const inspectedWalDb = onProgress
      ? withReadProgress(verifyWalDb, () => onProgress('wal-verify-heartbeat'))
      : verifyWalDb;
    try {
      await assertTypeScriptStorageNamespaces(inspectedWalDb);
      await verifyLiveStorageIntegrity(inspectedWalDb);
      await verifyStorageTailIntegrity(inspectedWalDb, { tailFrames: 1 });
    } finally {
      await verifyWalDb.close();
    }
    onProgress?.('wal-verified');

    const walArchivePath = formatArchivedWalEpochPath(
      walPath,
      walSeed.epochStartHeight,
      snapshotHeight,
    );
    if (await storagePathExists(walArchivePath)) {
      await fs.rm(nextWalPath, { recursive: true, force: true });
      throw new Error(`STORAGE_EPOCH_ARCHIVE_EXISTS:${walArchivePath}`);
    }

    const nextCurrentDb = createRuntimeLevel(nextCurrentPath);
    await nextCurrentDb.open();
    try {
      await seedFreshStorageEpoch({
        sourceDb: currentDb,
        targetDb: nextCurrentDb,
        snapshotHeight,
        retainedWalBytes: walSeed.head.retainedWalBytes,
        ...(onProgress ? { onProgress } : {}),
      });
    } finally {
      await nextCurrentDb.close();
    }

    const verifyCurrentDb = createRuntimeLevel(nextCurrentPath);
    await verifyCurrentDb.open();
    try {
      const verifiedCurrentHead = await readStorageHead(verifyCurrentDb);
      if (!verifiedCurrentHead || !storageHeadsEqual(verifiedCurrentHead, walSeed.head)) {
        throw new Error('STORAGE_EPOCH_CURRENT_HEAD_MISMATCH');
      }
    } finally {
      await verifyCurrentDb.close();
    }
    onProgress?.('current-verified');

    await writeStorageRotationMarker(env, {
      version: 2,
      snapshotHeight,
      epochStartHeight: walSeed.epochStartHeight,
      walPath,
      walArchivePath,
      nextWalPath,
      currentPath,
      nextCurrentPath,
      createdAt: Math.max(0, Math.floor(Number(timestamp || 0))),
    });
    await closeRuntimeWalDb(env);
    await closeStorageDb(env, 'current');
    if (await storagePathExists(walPath)) {
      await fs.rename(walPath, walArchivePath);
      await fsyncStorageParentDirectory(walArchivePath);
    }
    await fs.rename(nextWalPath, walPath);
    await fsyncStorageParentDirectory(walPath);
    await fs.rm(currentPath, { recursive: true, force: true });
    await fs.rename(nextCurrentPath, currentPath);
    await fsyncStorageParentDirectory(currentPath);
    await removeStorageRotationMarker(env);
  })();
  state.storageEpochRotatePromise = rotation;
  try {
    await rotation;
  } finally {
    // Always invalidate before clearing the active-rotation flag so any failure
    // mid-rotation forces recovery before a subsequent open can create an empty WAL.
    storageEpochRecoveryCompleted.delete(resolveStorageRotationMarkerPath(env));
    if (state.storageEpochRotatePromise === rotation) {
      state.storageEpochRotatePromise = null;
    }
  }
  // Reopen live handles and run optional retention only after clearing the
  // rotation promise so tryOpenStorageDb/tryOpenRuntimeWalDb cannot self-deadlock.
  await tryOpenRuntimeWalDb(env, deps);
  await tryOpenStorageDb(env, deps, 'current');
  const config = resolveStorageRuntimeConfig(env);
  if (config.retainArchivedEpochs !== undefined) {
    await cutOffRuntimeHistoryUnlocked(env, { retainArchivedEpochs: config.retainArchivedEpochs });
  }
  return true;
};

export const getInfraDb = (
  env: RuntimeReplica,
  deps: RuntimeStorageDbDeps,
): Level<Buffer, Buffer> => {
  assertRuntimeDbNotClosing(env, 'infra');
  const state = deps.ensureRuntimeInfrastructure(env);
  if (!state.infraDb) {
    const path = resolveDbPath(env, 'infra');
    state.infraDb = createRuntimeLevel(path);
  }
  return state.infraDb;
};

export const getRuntimeWalDb = (
  env: RuntimeReplica,
  deps: RuntimeStorageDbDeps,
): Level<Buffer, Buffer> => {
  assertRuntimeDbNotClosing(env, 'runtime-wal');
  const state = deps.ensureRuntimeInfrastructure(env);
  if (!state.runtimeWalDb) {
    state.runtimeWalDb = createRuntimeLevel(resolveRuntimeWalDbPath(env));
  }
  return state.runtimeWalDb as Level<Buffer, Buffer>;
};

export const closeRuntimeWalDb = async (env: RuntimeReplica): Promise<void> => {
  const state = env.infrastructure;
  const db = state?.runtimeWalDb as Level<Buffer, Buffer> | undefined;
  if (!state || !db) return;
  if (state.runtimeWalDbBorrowed) {
    state.runtimeWalDb = null;
    state.runtimeWalDbOpenPromise = null;
    delete state.runtimeWalDbBorrowed;
    return;
  }
  state.runtimeWalDb = null;
  state.runtimeWalDbOpenPromise = null;
  if (!state.storageEpochRotatePromise) {
    storageEpochRecoveryCompleted.delete(resolveStorageRotationMarkerPath(env));
  }
  await closeRuntimeDbHandle(env, 'runtime-wal', db);
};

/**
 * Give a detached replay replica read access to the writer's open WAL handle.
 * LevelDB permits one process handle per path; opening a second handle either
 * deadlocks recovery behind LOCK or fails. Ownership stays with `source`, so
 * closing the replay replica can never interrupt the live Runtime writer.
 */
export const borrowOpenRuntimeWalDb = async (
  source: RuntimeReplica,
  target: RuntimeReplica,
  deps: RuntimeStorageDbDeps,
): Promise<void> => {
  const sourceState = deps.ensureRuntimeInfrastructure(source);
  const sourceOpen = sourceState.runtimeWalDbOpenPromise;
  if (!sourceState.runtimeWalDb || !sourceOpen || !(await sourceOpen)) {
    throw new Error('RUNTIME_WAL_BORROW_SOURCE_NOT_OPEN');
  }
  const targetState = deps.ensureRuntimeInfrastructure(target);
  if (targetState.runtimeWalDb || targetState.runtimeWalDbOpenPromise) {
    throw new Error('RUNTIME_WAL_BORROW_TARGET_ALREADY_BOUND');
  }
  targetState.runtimeWalDb = sourceState.runtimeWalDb;
  targetState.runtimeWalDbOpenPromise = Promise.resolve(true);
  targetState.runtimeWalDbBorrowed = true;
};

export const closeInfraDb = async (env: RuntimeReplica): Promise<void> => {
  const state = env.infrastructure;
  if (!state?.infraDb) return;
  const db = state.infraDb;
  state.infraDb = null;
  state.infraDbOpenPromise = null;
  await closeRuntimeDbHandle(env, 'infra', db);
};

export async function tryOpenRuntimeWalDb(
  env: RuntimeReplica,
  deps: RuntimeStorageDbDeps,
): Promise<boolean> {
  const state = deps.ensureRuntimeInfrastructure(env);
  if (!state.runtimeWalDbOpenPromise) {
    await waitForStorageEpochRotation(env, deps);
    await recoverStorageEpochRotation(env);
  }
  return await openRuntimeDbHandleOnce(state, 'runtime-wal', 'runtimeWalDbOpenPromise', async () => {
    const db = getRuntimeWalDb(env, deps);
    await db.open();
    // The WAL is this device's own committed state. Restore checks the
    // loaded state against its frame's canonical roots and replays later
    // frames against their recorded roots; a full re-verification on
    // every open only re-hashed bytes that those checks already bind.
    await assertTypeScriptStorageNamespaces(db);
  });
}
