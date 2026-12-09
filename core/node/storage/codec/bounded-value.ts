/** Bounded physical rows for large authoritative WAL and checkpoint values. */

import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import { exactKeys, record } from '../../../support/boundary-guards';
import type { RuntimeDbLike } from '../types';
import { keyBoundedValueChunk } from './bounded-key';
import { decodeBuffer, decodeValidatedBuffer, encodeBuffer, readRawOrNull, writeBatch } from './codec';

export const MAX_PHYSICAL_STORAGE_VALUE_BYTES = 10_000;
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

const formatInvalidValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'object' && value !== null) return Object.prototype.toString.call(value);
  return String(value);
};

const validateManifest = (value: unknown): BoundedValueManifest => {
  const manifest = record(value, 'STORAGE_BOUNDED_MANIFEST_REQUIRED');
  exactKeys(manifest, ['kind', 'version', 'byteLength', 'chunkCount', 'digest'], 'STORAGE_BOUNDED_MANIFEST');
  if (manifest['kind'] !== 'boundedValue' || manifest['version'] !== 1) {
    throw new Error('STORAGE_BOUNDED_MANIFEST_VERSION_INVALID');
  }
  const rawByteLength = manifest['byteLength'];
  if (typeof rawByteLength !== 'number' || !Number.isSafeInteger(rawByteLength) || rawByteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES) {
    throw new Error(`STORAGE_BOUNDED_MANIFEST_BYTE_LENGTH_INVALID:${formatInvalidValue(rawByteLength)}`);
  }
  const byteLength = rawByteLength;
  const expectedChunks = Math.ceil(byteLength / BOUNDED_VALUE_CHUNK_PAYLOAD_BYTES);
  const rawChunkCount = manifest['chunkCount'];
  if (typeof rawChunkCount !== 'number' || !Number.isSafeInteger(rawChunkCount) || rawChunkCount !== expectedChunks) {
    throw new Error(`STORAGE_BOUNDED_MANIFEST_CHUNK_COUNT_INVALID:${formatInvalidValue(rawChunkCount)}:${expectedChunks}`);
  }
  const chunkCount = rawChunkCount;
  const rawDigest = manifest['digest'];
  if (typeof rawDigest !== 'string') {
    throw new Error(`STORAGE_BOUNDED_MANIFEST_DIGEST_INVALID:${formatInvalidValue(rawDigest)}`);
  }
  const digest = rawDigest.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`STORAGE_BOUNDED_MANIFEST_DIGEST_INVALID:${digest}`);
  }
  return { kind: 'boundedValue', version: 1, byteLength, chunkCount, digest };
};

const maybeManifest = (value: unknown): BoundedValueManifest | null => {
  if (
    typeof value !== 'object' || value === null || Array.isArray(value) ||
    value instanceof Map || value instanceof Set || value instanceof Uint8Array
  ) return null;
  if (!Object.prototype.hasOwnProperty.call(value, 'kind')) return null;
  if ((value as Record<string, unknown>)['kind'] !== 'boundedValue') return null;
  return validateManifest(value);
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
  if (!Buffer.isBuffer(ownerKey) || ownerKey.byteLength < 1 || ownerKey.byteLength > 0xffff) {
    throw new Error('STORAGE_BOUNDED_OWNER_KEY_BYTES_INVALID');
  }
  if (!Buffer.isBuffer(encodedValue)) {
    throw new Error('STORAGE_BOUNDED_VALUE_BUFFER_REQUIRED');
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
  const encoded = Buffer.alloc(manifest.byteLength);
  // Bound reads to one chunk: existing IndexedDB rows can retain a full-frame
  // backing buffer. Parallel reads retain one such allocation per continuation.
  for (let index = 0; index < manifest.chunkCount; index += 1) {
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

const readEncodedValue = async (
  db: Pick<RuntimeDbLike, 'get'>,
  ownerKey: Buffer,
): Promise<Buffer | null> => {
  const raw = await readRawOrNull(db, ownerKey);
  if (!raw) return null;
  const manifest = maybeManifest(decodeBuffer(raw));
  return manifest ? readManifestValue(db, ownerKey, manifest) : raw;
};

export const readBoundedEncodedValue = (
  db: Pick<RuntimeDbLike, 'get'>,
  ownerKey: Buffer,
): Promise<Buffer | null> => readEncodedValue(db, ownerKey);

/**
 * Logical bytes plus their decoded value. A single-row value is read and
 * decoded once; a chunked value decodes once after its digest is verified.
 */
export const readBoundedDecodedValue = async (
  db: Pick<RuntimeDbLike, 'get'>,
  ownerKey: Buffer,
): Promise<Readonly<{ encoded: Buffer; decoded: unknown }> | null> => {
  const raw = await readRawOrNull(db, ownerKey);
  if (!raw) return null;
  const decoded = decodeBuffer(raw);
  const manifest = maybeManifest(decoded);
  if (!manifest) return { encoded: raw, decoded };
  const encoded = await readManifestValue(db, ownerKey, manifest);
  return { encoded, decoded: decodeBuffer(encoded) };
};

/** Continuation rows the owner row names; zero for a single-row or absent value. */
export const readBoundedChunkCount = async (
  db: Pick<RuntimeDbLike, 'get'>,
  ownerKey: Buffer,
): Promise<number> => {
  const raw = await readRawOrNull(db, ownerKey);
  return raw ? maybeManifest(decodeBuffer(raw))?.chunkCount ?? 0 : 0;
};

export const readBoundedValidatedValue = async <T>(
  db: RuntimeDbLike,
  ownerKey: Buffer,
  validator: (value: unknown) => T,
): Promise<T | null> => {
  const raw = await readRawOrNull(db, ownerKey);
  if (!raw) return null;
  const decoded = decodeBuffer(raw);
  const manifest = maybeManifest(decoded);
  if (!manifest) return validator(decoded);
  return decodeValidatedBuffer(await readManifestValue(db, ownerKey, manifest), validator);
};

type BoundedStorageDeletePlan = Readonly<{
  keys: readonly Buffer[];
  removedBytes: number;
}>;

const prepareBoundedStorageDelete = async (
  db: RuntimeDbLike,
  ownerKey: Buffer,
): Promise<BoundedStorageDeletePlan | null> => {
  const ownerValue = await readRawOrNull(db, ownerKey);
  if (!ownerValue) return null;
  const manifest = maybeManifest(decodeBuffer(ownerValue));
  const chunkKeys = manifest
    ? Array.from({ length: manifest.chunkCount }, (_, index) => keyBoundedValueChunk(ownerKey, index))
    : [];
  const chunkValues = await Promise.all(chunkKeys.map(key => readRawOrNull(db, key)));
  const missingIndex = chunkValues.findIndex(value => value === null);
  if (missingIndex >= 0) {
    throw new Error(`STORAGE_BOUNDED_CHUNK_MISSING_ON_DELETE:${ownerKey.toString('hex')}:${missingIndex}`);
  }
  let removedBytes = ownerKey.byteLength + ownerValue.byteLength;
  for (const [index, key] of chunkKeys.entries()) {
    const value = chunkValues[index];
    if (!value) throw new Error(`STORAGE_BOUNDED_CHUNK_MISSING_ON_DELETE:${ownerKey.toString('hex')}:${index}`);
    removedBytes += key.byteLength + value.byteLength;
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
}>> => {
  const previous = await prepareBoundedStorageDelete(db, ownerKey);
  const puts = encodedValue === null
    ? []
    : prepareBoundedStorageValueRows(ownerKey, encodedValue);
  const replacementKeys = new Set(puts.map(row => row.key.toString('hex')));
  const dels = (previous?.keys ?? []).filter(key => !replacementKeys.has(key.toString('hex')));
  return { puts, dels };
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
  if (!Array.isArray(ownerKeys)) {
    throw new Error('STORAGE_BOUNDED_OWNER_KEYS_ARRAY_REQUIRED');
  }
  for (let i = 0; i < ownerKeys.length; i += 1) {
    if (!(i in ownerKeys) || !Buffer.isBuffer(ownerKeys[i])) {
      throw new Error(`STORAGE_BOUNDED_OWNER_KEY_INVALID:${i}`);
    }
  }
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

/** Delete one logical value and every continuation in one LevelDB batch. */
export const deleteBoundedStorageValue = (
  db: RuntimeDbLike,
  ownerKey: Buffer,
  onCommitted?: () => void | Promise<void>,
): Promise<{ removedBytes: number; removedKeys: number }> => {
  return deleteBoundedStorageValues(db, [ownerKey], onCommitted);
};
