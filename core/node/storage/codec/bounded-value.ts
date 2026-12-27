/** Bounded physical rows for large authoritative WAL and checkpoint values. */

import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import { exactKeys, record } from '../../../support/boundary-guards';
import type { RuntimeDbLike } from '../types';
import { keyBoundedValueChunk } from './bounded-key';
import { decodeBuffer, decodeValidatedBuffer, encodeBuffer, readRawOrNull, writeBatch } from './codec';

export const MAX_PHYSICAL_STORAGE_VALUE_BYTES = 10_000;
// 2x the 256 MiB peer mempool ceiling (and well above LIMITS.MAX_FRAME_SIZE_BYTES = 100 MB)
// to leave headroom for local continuations and frame metadata while capping corrupt manifests.
export const MAX_BOUNDED_LOGICAL_VALUE_BYTES = 512 * 1024 * 1024;
export const BOUNDED_STORAGE_DELETE_BATCH_SIZE = 256;
const BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES = 9_000;

type BoundedValueManifest = Readonly<{
  kind: 'boundedValue';
  version: 1;
  byteLength: number;
  chunkCount: number;
  digest: string;
}>;

export type BoundedStorageRow = Readonly<{ key: Buffer; value: Buffer }>;

const validateManifest = (value: unknown): BoundedValueManifest => {
  const manifest = record(value, 'STORAGE_BOUNDED_MANIFEST_REQUIRED');
  exactKeys(manifest, ['kind', 'version', 'byteLength', 'chunkCount', 'digest'], 'STORAGE_BOUNDED_MANIFEST');
  if (manifest['kind'] !== 'boundedValue' || manifest['version'] !== 1) {
    throw new Error('STORAGE_BOUNDED_MANIFEST_VERSION_INVALID');
  }
  const { byteLength, chunkCount, digest } = manifest;
  if (
    typeof byteLength !== 'number'
    || !Number.isSafeInteger(byteLength)
    || byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES
    || byteLength > MAX_BOUNDED_LOGICAL_VALUE_BYTES
  ) {
    throw new Error(`STORAGE_BOUNDED_MANIFEST_BYTE_LENGTH_INVALID:${String(byteLength)}`);
  }
  const expectedChunks = Math.ceil(byteLength / BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES);
  if (chunkCount !== expectedChunks) {
    throw new Error(`STORAGE_BOUNDED_MANIFEST_CHUNK_COUNT_INVALID:${String(chunkCount)}:${expectedChunks}`);
  }
  // The writer knows one spelling, so any other is damage. Rust `decode_manifest`.
  if (typeof digest !== 'string' || !/^0x[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`STORAGE_BOUNDED_MANIFEST_DIGEST_INVALID:${String(digest)}`);
  }
  return { kind: 'boundedValue', version: 1, byteLength, chunkCount: expectedChunks, digest };
};

const maybeManifest = (value: unknown): BoundedValueManifest | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof Map) return null;
  if ((value as Record<string, unknown>)['kind'] !== 'boundedValue') return null;
  return validateManifest(value);
};

const BOUNDED_VALUE_KIND_MARKER = Buffer.from('boundedValue', 'utf8');

/** Exact continuation keys owned by a raw row when it encodes a bounded manifest. */
export const listBoundedValueChunkKeysForRow = (
  ownerKey: Buffer,
  rawValue: Buffer,
): Buffer[] => {
  if (rawValue.byteLength === 0 || rawValue.byteLength > 256) return [];
  if (!rawValue.includes(BOUNDED_VALUE_KIND_MARKER)) return [];
  const manifest = maybeManifest(decodeBuffer(rawValue));
  if (!manifest) return [];
  const keys: Buffer[] = [];
  for (let index = 0; index < manifest.chunkCount; index += 1) {
    keys.push(keyBoundedValueChunk(ownerKey, index));
  }
  return keys;
};

const assertPhysicalBudget = (value: Buffer, label: string): void => {
  if (value.byteLength >= MAX_PHYSICAL_STORAGE_VALUE_BYTES) {
    throw new Error(
      `STORAGE_PHYSICAL_VALUE_TOO_LARGE:${label}:${value.byteLength}:` + `${MAX_PHYSICAL_STORAGE_VALUE_BYTES}`,
    );
  }
};

/**
 * Values below 10 KB stay as their canonical MessagePack bytes. Larger values
 * become one small manifest plus static owner+index continuation rows. This is
 * one canonical size-based layout.
 */
export const prepareBoundedStorageValueRows = (ownerKey: Buffer, encodedValue: Buffer): BoundedStorageRow[] => {
  if (encodedValue.byteLength > MAX_BOUNDED_LOGICAL_VALUE_BYTES) {
    throw new Error(`STORAGE_BOUNDED_VALUE_TOO_LARGE:${encodedValue.byteLength}:${MAX_BOUNDED_LOGICAL_VALUE_BYTES}`);
  }
  if (encodedValue.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES) {
    return [{ key: ownerKey, value: encodedValue }];
  }
  const chunkCount = Math.ceil(encodedValue.byteLength / BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES);
  const manifest: BoundedValueManifest = {
    kind: 'boundedValue',
    version: 1,
    byteLength: encodedValue.byteLength,
    chunkCount,
    digest: computeIntegrityDigest(encodedValue).toLowerCase(),
  };
  const ownerValue = encodeBuffer(manifest);
  assertPhysicalBudget(ownerValue, 'manifest');
  const rows: BoundedStorageRow[] = [{ key: ownerKey, value: ownerValue }];
  // IndexedDB clones a view's entire backing buffer. Each raw chunk must own
  // its bytes or every 9 KB row stores the entire frame. The manifest still
  // binds the same length, count and digest; no persisted byte format changes.
  for (let index = 0; index < chunkCount; index += 1) {
    const start = index * BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES;
    const value = Buffer.alloc(Math.min(BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES, encodedValue.byteLength - start));
    encodedValue.copy(value, 0, start, start + value.byteLength);
    rows.push({ key: keyBoundedValueChunk(ownerKey, index), value });
  }
  return rows;
};

export const boundedStorageRowsBytes = (rows: readonly BoundedStorageRow[]): number =>
  rows.reduce((total, row) => total + row.key.byteLength + row.value.byteLength, 0);

const readManifestValue = async (
  db: Pick<RuntimeDbLike, 'get'>,
  ownerKey: Buffer,
  manifest: BoundedValueManifest,
): Promise<Buffer> => {
  // Read and validate chunk 0 before allocating the full logical buffer so a
  // corrupted manifest pointing at absent chunks fails without multi-MB allocation.
  const firstChunk = await readRawOrNull(db, keyBoundedValueChunk(ownerKey, 0));
  if (!firstChunk) throw new Error(`STORAGE_BOUNDED_CHUNK_MISSING:${ownerKey.toString('hex')}:0`);
  const firstExpectedBytes = Math.min(BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES, manifest.byteLength);
  if (firstChunk.byteLength !== firstExpectedBytes) {
    throw new Error(`STORAGE_BOUNDED_CHUNK_BYTES_INVALID:0:${firstChunk.byteLength}:${firstExpectedBytes}`);
  }
  const encoded = Buffer.alloc(manifest.byteLength);
  firstChunk.copy(encoded, 0);
  // Bound reads to one chunk: existing IndexedDB rows can retain a full-frame
  // backing buffer. Parallel reads retain one such allocation per continuation.
  for (let index = 1; index < manifest.chunkCount; index += 1) {
    const chunkRaw = await readRawOrNull(db, keyBoundedValueChunk(ownerKey, index));
    if (!chunkRaw) throw new Error(`STORAGE_BOUNDED_CHUNK_MISSING:${ownerKey.toString('hex')}:${index}`);
    const remaining = manifest.byteLength - index * BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES;
    const expectedBytes = Math.min(BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES, remaining);
    if (chunkRaw.byteLength !== expectedBytes) {
      throw new Error(`STORAGE_BOUNDED_CHUNK_BYTES_INVALID:${index}:${chunkRaw.byteLength}:${expectedBytes}`);
    }
    chunkRaw.copy(encoded, index * BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES);
  }
  const digest = computeIntegrityDigest(encoded).toLowerCase();
  if (digest !== manifest.digest) {
    throw new Error(
      `STORAGE_BOUNDED_DIGEST_MISMATCH:${ownerKey.toString('hex')}:` +
      `${manifest.digest}:${digest}`,
    );
  }
  return encoded;
};

type StorageReader = Pick<RuntimeDbLike, 'get'>;

/** The owner row, its decoded value, and the manifest when the value is chunked. */
const readOwnerRow = async (db: StorageReader, ownerKey: Buffer) => {
  const raw = await readRawOrNull(db, ownerKey);
  if (!raw) return null;
  const decoded = decodeBuffer(raw);
  return { raw, decoded, manifest: maybeManifest(decoded) };
};

export const readBoundedEncodedValue = async (db: StorageReader, ownerKey: Buffer): Promise<Buffer | null> => {
  const row = await readOwnerRow(db, ownerKey);
  return row?.manifest ? readManifestValue(db, ownerKey, row.manifest) : row?.raw ?? null;
};

/**
 * Logical bytes plus their decoded value. A single-row value is read and
 * decoded once; a chunked value decodes once after its digest is verified.
 */
export const readBoundedDecodedValue = async (
  db: StorageReader,
  ownerKey: Buffer,
): Promise<Readonly<{ encoded: Buffer; decoded: unknown }> | null> => {
  const row = await readOwnerRow(db, ownerKey);
  if (!row?.manifest) return row && { encoded: row.raw, decoded: row.decoded };
  const encoded = await readManifestValue(db, ownerKey, row.manifest);
  return { encoded, decoded: decodeBuffer(encoded) };
};

export type BoundedDecodedValueMeta = Readonly<{
  encoded: Buffer;
  decoded: unknown;
  rawOwnerBytes: number;
  maxPhysicalBytes: number;
  chunkCount: number;
}>;

/** Decoded logical value alongside physical row sizing for diagnostics and inspectors. */
export const readBoundedDecodedValueWithMeta = async (
  db: StorageReader,
  ownerKey: Buffer,
): Promise<BoundedDecodedValueMeta | null> => {
  const row = await readOwnerRow(db, ownerKey);
  if (!row) return null;
  if (!row.manifest) {
    return {
      encoded: row.raw,
      decoded: row.decoded,
      rawOwnerBytes: row.raw.byteLength,
      maxPhysicalBytes: row.raw.byteLength,
      chunkCount: 0,
    };
  }
  const encoded = await readManifestValue(db, ownerKey, row.manifest);
  const firstChunkBytes = Math.min(BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES, row.manifest.byteLength);
  return {
    encoded,
    decoded: decodeBuffer(encoded),
    rawOwnerBytes: row.raw.byteLength,
    maxPhysicalBytes: Math.max(row.raw.byteLength, firstChunkBytes),
    chunkCount: row.manifest.chunkCount,
  };
};

/** Continuation rows the owner row names; zero for a single-row or absent value. */
export const readBoundedChunkCount = async (db: StorageReader, ownerKey: Buffer): Promise<number> =>
  (await readOwnerRow(db, ownerKey))?.manifest?.chunkCount ?? 0;

export const readBoundedValidatedValue = async <T>(
  db: RuntimeDbLike,
  ownerKey: Buffer,
  validator: (value: unknown) => T,
): Promise<T | null> => {
  const row = await readOwnerRow(db, ownerKey);
  if (!row) return null;
  if (!row.manifest) return validator(row.decoded);
  return decodeValidatedBuffer(await readManifestValue(db, ownerKey, row.manifest), validator);
};

type BoundedStorageDeletePlan = Readonly<{
  keys: readonly Buffer[];
  removedBytes: number;
}>;

const prepareBoundedStorageDelete = async (
  db: RuntimeDbLike,
  ownerKey: Buffer,
): Promise<BoundedStorageDeletePlan | null> => {
  const owner = await readOwnerRow(db, ownerKey);
  if (!owner) return null;
  const chunkKeys = Array.from({ length: owner.manifest?.chunkCount ?? 0 }, (_, index) => keyBoundedValueChunk(ownerKey, index));
  const chunkValues = await Promise.all(chunkKeys.map(key => readRawOrNull(db, key)));
  let removedBytes = chunkKeys.reduce((total, key) => total + key.byteLength, ownerKey.byteLength + owner.raw.byteLength);
  for (const [index, value] of chunkValues.entries()) {
    if (!value) throw new Error(`STORAGE_BOUNDED_CHUNK_MISSING_ON_DELETE:${ownerKey.toString('hex')}:${index}`);
    removedBytes += value.byteLength;
  }
  return { keys: [...chunkKeys, ownerKey], removedBytes };
};

/** Plan one logical replacement/removal inside a caller-owned atomic batch. */
export const prepareBoundedStorageValueMutation = async (
  db: RuntimeDbLike,
  ownerKey: Buffer,
  encodedValue: Buffer | null,
): Promise<Readonly<{
  puts: readonly BoundedStorageRow[];
  dels: readonly Buffer[];
  removedBytes: number;
}>> => {
  const previous = await prepareBoundedStorageDelete(db, ownerKey);
  const puts = encodedValue === null
    ? []
    : prepareBoundedStorageValueRows(ownerKey, encodedValue);
  const replacementKeys = new Set(puts.map(row => row.key.toString('hex')));
  const dels = (previous?.keys ?? []).filter(key => !replacementKeys.has(key.toString('hex')));
  return { puts, dels, removedBytes: previous?.removedBytes ?? 0 };
};

/**
 * Delete logical values in bounded LevelDB batches. Every owner's manifest and
 * continuations share one batch, while range pruning never regresses to one
 * fsync per owner.
 */
export const deleteBoundedStorageValues = async (
  db: RuntimeDbLike,
  ownerKeys: readonly Buffer[],
  onCommitted?: () => void | Promise<void>,
): Promise<{ removedBytes: number; removedKeys: number }> => {
  let removedBytes = 0;
  let removedKeys = 0;
  for (let offset = 0; offset < ownerKeys.length; offset += BOUNDED_STORAGE_DELETE_BATCH_SIZE) {
    const plans = await Promise.all(
      ownerKeys
        .slice(offset, offset + BOUNDED_STORAGE_DELETE_BATCH_SIZE)
        .map(ownerKey => prepareBoundedStorageDelete(db, ownerKey)),
    );
    const presentPlans = plans.filter((plan): plan is BoundedStorageDeletePlan => plan !== null);
    if (presentPlans.length === 0) continue;
    const batch = db.batch();
    for (const plan of presentPlans) {
      for (const key of plan.keys) batch.del(key);
      removedBytes += plan.removedBytes;
      removedKeys += plan.keys.length;
    }
    await writeBatch(batch);
    await onCommitted?.();
  }
  return { removedBytes, removedKeys };
};
