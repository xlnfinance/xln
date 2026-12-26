import { storageFailure } from '../../../protocol/errors/failure-taxonomy';
import { countOp, countOpWithSite } from '../../../support/performance/op-counters';
import { decodeValidatedBuffer, readRawOrNull, writeBatch } from '../codec/codec';
import { prefixUpperBound } from '../keys';
import type { NamespaceBytes, RuntimeDbLike } from '../types';

const STORAGE_BATCH_CHUNK_SIZE = 256;

const storageKeyToBuffer = (rawKey: Buffer | Uint8Array | string): Buffer => {
  if (Buffer.isBuffer(rawKey)) return rawKey;
  if (rawKey instanceof Uint8Array) return Buffer.from(rawKey);
  return Buffer.from(String(rawKey));
};

export type KeyRangeOptions = {
  prefix?: Buffer;
  gte?: Buffer;
  lt?: Buffer;
  reverse?: boolean;
  limit?: number;
};

const keyIteratorOptions = (range: KeyRangeOptions): Omit<KeyRangeOptions, 'prefix'> => {
  const order = {
    ...(range.reverse ? { reverse: true } : {}),
    ...(range.limit === undefined ? {} : { limit: range.limit }),
  };
  if (range.prefix) {
    const upperBound = prefixUpperBound(range.prefix);
    return upperBound ? { gte: range.prefix, lt: upperBound, ...order } : { gte: range.prefix, ...order };
  }
  return {
    ...(range.gte ? { gte: range.gte } : {}),
    ...(range.lt ? { lt: range.lt } : {}),
    ...order,
  };
};

export const readValidatedOrNull = async <T>(
  db: RuntimeDbLike,
  key: Buffer,
  validator: (value: unknown) => T,
): Promise<T | null> => {
  // Sampled synchronously so the call site survives the async read below.
  countOpWithSite('storage.readValidated', 0, 1);
  const raw = await db.get(key);
  if (raw === undefined) return null;
  countOp('storage.readValidated.bytes', raw.byteLength);
  return decodeValidatedBuffer(raw, validator);
};

export { readRawOrNull };

const READ_MANY_CHUNK_SIZE = 64;

/**
 * Batch-reads keys in one underlying transaction when `getMany` is supported
 * (browser-level IndexedDB and classic-level LevelDB both implement it),
 * falling back to bounded parallel `get` calls for minimal test/view wrappers.
 */
export const readRawMany = async (
  db: Pick<RuntimeDbLike, 'get' | 'getMany'>,
  keys: readonly Buffer[],
): Promise<Array<Buffer | null>> => {
  if (keys.length === 0) return [];
  const results: Array<Buffer | null> = new Array(keys.length);
  if (typeof db.getMany === 'function') {
    const getMany = db.getMany.bind(db);
    for (let start = 0; start < keys.length; start += STORAGE_BATCH_CHUNK_SIZE) {
      const end = Math.min(keys.length, start + STORAGE_BATCH_CHUNK_SIZE);
      const values = await getMany(keys.slice(start, end));
      for (let offset = 0; offset < values.length; offset += 1) {
        const value = values[offset];
        results[start + offset] = value === undefined ? null : Buffer.isBuffer(value) ? value : Buffer.from(value);
      }
    }
    return results;
  }
  for (let start = 0; start < keys.length; start += READ_MANY_CHUNK_SIZE) {
    const end = Math.min(keys.length, start + READ_MANY_CHUNK_SIZE);
    const slice = keys.slice(start, end);
    const values = await Promise.all(slice.map(key => readRawOrNull(db, key)));
    for (let offset = 0; offset < values.length; offset += 1) {
      results[start + offset] = values[offset] ?? null;
    }
  }
  return results;
};

/** A referenced/iterated row must exist; absence is corruption, not an empty value. */
export const readRequiredRaw = async (db: Pick<RuntimeDbLike, 'get'>, key: Buffer): Promise<Buffer> => {
  const raw = await db.get(key);
  if (raw === undefined) throw new Error(`STORAGE_REFERENCED_ROW_MISSING:${key.toString('hex')}`);
  return raw;
};

export async function* iterateKeys(db: RuntimeDbLike, range: KeyRangeOptions): AsyncGenerator<Buffer> {
  if (typeof db.keys !== 'function') throw storageFailure('STORAGE_KEY_ITERATION_UNSUPPORTED');
  for await (const rawKey of db.keys(keyIteratorOptions(range))) {
    yield storageKeyToBuffer(rawKey);
  }
}

export const firstKey = async (db: RuntimeDbLike, range: KeyRangeOptions): Promise<Buffer | undefined> => {
  for await (const key of iterateKeys(db, { ...range, limit: 1 })) return key;
  return undefined;
};

const READS_PER_PROGRESS_MARK = 256;

/**
 * The same store for a scan inside a frame commit. The write deadline measures
 * idle time, so completed reads must reach it: a long scan is not a hung disk.
 */
export const withReadProgress = (db: RuntimeDbLike, onProgress: () => void): RuntimeDbLike => {
  let reads = 0;
  const completed = (): void => {
    reads += 1;
    if (reads % READS_PER_PROGRESS_MARK === 0) onProgress();
  };
  return {
    get: async key => {
      const value = await db.get(key);
      completed();
      return value;
    },
    ...(typeof db.getMany === 'function'
      ? (() => {
          const getMany = db.getMany.bind(db);
          return {
            getMany: async (keys: Buffer[]) => {
              const values = await getMany(keys);
              for (let i = 0; i < values.length; i += 1) completed();
              return values;
            },
          };
        })()
      : {}),
    batch: () => db.batch(),
    async *keys(range) {
      for await (const key of iterateKeys(db, range ?? {})) {
        completed();
        yield key;
      }
    },
  };
};

/**
 * Every row under `prefix`, in key order. Values are requested together: on
 * IndexedDB one awaited get per row cost a full round trip each.
 */
export const readPrefixRows = async (
  db: RuntimeDbLike,
  prefix: Buffer,
): Promise<Array<Readonly<{ key: Buffer; value: Buffer }>>> => {
  const keys: Buffer[] = [];
  for await (const key of iterateKeys(db, { prefix })) keys.push(key);
  const values = await readRawMany(db, keys);
  return keys.map((key, index) => {
    const value = values[index];
    if (!value) throw new Error(`STORAGE_REFERENCED_ROW_MISSING:${key.toString('hex')}`);
    return { key, value };
  });
};

export const countKeys = async (db: RuntimeDbLike, range: KeyRangeOptions): Promise<number> => {
  let count = 0;
  for await (const _key of iterateKeys(db, range)) count += 1;
  return count;
};

export const measurePrefixBytes = async (db: RuntimeDbLike, prefix: Buffer): Promise<NamespaceBytes> => {
  let count = 0;
  let bytes = 0;
  let maxValueBytes = 0;
  let pending: Buffer[] = [];
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const chunk = pending;
    pending = [];
    const values = await readRawMany(db, chunk);
    for (let i = 0; i < chunk.length; i += 1) {
      const key = chunk[i];
      if (!key) continue;
      const value = values[i];
      if (!value) throw new Error(`STORAGE_REFERENCED_ROW_MISSING:${key.toString('hex')}`);
      bytes += key.byteLength + value.byteLength;
      if (value.byteLength > maxValueBytes) maxValueBytes = value.byteLength;
      count += 1;
    }
  };
  for await (const key of iterateKeys(db, { prefix })) {
    pending.push(key);
    if (pending.length >= STORAGE_BATCH_CHUNK_SIZE) await flush();
  }
  await flush();
  return { count, bytes, maxValueBytes };
};

export const copyKeyRange = (
  sourceDb: RuntimeDbLike,
  targetDb: RuntimeDbLike,
  range: KeyRangeOptions,
  mapKey: (key: Buffer) => Buffer | null = key => key,
  onBatchCommitted?: () => void | Promise<void>,
  writeOptions?: { sync?: boolean },
): Promise<{ bytes: number; count: number }> =>
  copyKeys(sourceDb, targetDb, iterateKeys(sourceDb, range), mapKey, onBatchCommitted, writeOptions);

/** Copy exactly the given source keys in bounded target batches using batched reads. */
export const copyKeys = async (
  sourceDb: RuntimeDbLike,
  targetDb: RuntimeDbLike,
  keys: AsyncIterable<Buffer>,
  mapKey: (key: Buffer) => Buffer | null = key => key,
  onBatchCommitted?: () => void | Promise<void>,
  writeOptions?: { sync?: boolean },
): Promise<{ bytes: number; count: number }> => {
  let bytes = 0;
  let count = 0;
  let pending: Array<{ sourceKey: Buffer; targetKey: Buffer }> = [];

  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const values = await readRawMany(sourceDb, pending.map(item => item.sourceKey));
    const batch = targetDb.batch();
    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      if (!item) continue;
      const value = values[i];
      if (!value) throw new Error(`STORAGE_REFERENCED_ROW_MISSING:${item.sourceKey.toString('hex')}`);
      batch.put(item.targetKey, value);
      bytes += item.targetKey.byteLength + value.byteLength;
      count += 1;
    }
    pending = [];
    await writeBatch(batch, writeOptions);
    await onBatchCommitted?.();
  };

  for await (const key of keys) {
    const targetKey = mapKey(key);
    if (!targetKey) continue;
    pending.push({ sourceKey: key, targetKey });
    if (pending.length >= STORAGE_BATCH_CHUNK_SIZE) await flush();
  }
  await flush();
  return { bytes, count };
};

export const deleteKeys = async (
  db: RuntimeDbLike,
  keys: Buffer[],
  onBatchCommitted?: () => void | Promise<void>,
): Promise<number> => {
  let removedBytes = 0;
  for (let offset = 0; offset < keys.length; offset += STORAGE_BATCH_CHUNK_SIZE) {
    const chunk = keys.slice(offset, offset + STORAGE_BATCH_CHUNK_SIZE);
    const values = await readRawMany(db, chunk);
    const batch = db.batch();
    for (let i = 0; i < chunk.length; i += 1) {
      const key = chunk[i];
      if (!key) continue;
      const value = values[i];
      if (value) removedBytes += key.byteLength + value.byteLength;
      batch.del(key);
    }
    await writeBatch(batch);
    await onBatchCommitted?.();
  }
  return removedBytes;
};

export const deleteKeyRange = async (
  db: RuntimeDbLike,
  range: KeyRangeOptions,
  shouldDelete: (key: Buffer) => boolean | Promise<boolean> = () => true,
  onBatchCommitted?: () => void | Promise<void>,
): Promise<{ removedBytes: number; removedKeys: number }> => {
  let removedBytes = 0;
  let removedKeys = 0;
  let batch = db.batch();
  let batchCount = 0;

  const flush = async (): Promise<void> => {
    if (batchCount <= 0) return;
    await writeBatch(batch);
    await onBatchCommitted?.();
    batch = db.batch();
    batchCount = 0;
  };

  for await (const key of iterateKeys(db, range)) {
    if (!(await shouldDelete(key))) continue;
    const value = await readRawOrNull(db, key);
    if (value) removedBytes += key.byteLength + value.byteLength;
    batch.del(key);
    removedKeys += 1;
    batchCount += 1;
    if (batchCount >= STORAGE_BATCH_CHUNK_SIZE) await flush();
  }
  await flush();
  return { removedBytes, removedKeys };
};
import { Buffer } from '../../../support/platform-crypto';
