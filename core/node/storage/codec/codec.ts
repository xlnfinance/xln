import {
  decodeBinaryPayload,
  decodeValidatedBinaryPayload,
  encodeBinaryPayload,
  packPreorderedBinaryPayload,
  XLN_BINARY_MSGPACK_MAGIC,
} from '../../../protocol/serialization/binary-codec';
import { countOp, countOpWithSite } from '../../../support/performance/op-counters';
import type { RuntimeDbLike } from '../types';

/**
 * Every encoder here returns a freshly framed array that nothing else references, so the
 * row is a Buffer view of those bytes. Copying them again cost one pass per stored frame.
 */
const ownedBuffer = (bytes: Uint8Array, counter = 'storage.encode'): Buffer => {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Skip this helper too, so sampled call sites still start at the exported encoder.
  countOpWithSite(counter, buffer.byteLength, 2);
  return buffer;
};

export const encodeBuffer = (
  value: unknown,
  options: { omitSymbolKeys?: boolean } = {},
): Buffer => ownedBuffer(encodeBinaryPayload(value, options));

/** Row bytes that are only ever decoded back into objects may skip the canonical walk. */
export const encodeBufferAsIs = (value: unknown): Buffer => ownedBuffer(packPreorderedBinaryPayload(value));

export const encodeBufferPrepared = (
  value: unknown,
  options: { omitSymbolKeys?: boolean } = {},
): Buffer => ownedBuffer(encodeBinaryPayload(value, options), 'storage.encodePrepared');

const requireStorageMsgpack = (buffer: Buffer): void => {
  if (buffer[0] !== XLN_BINARY_MSGPACK_MAGIC) {
    throw new Error(`STORAGE_CODEC_MSGPACK_REQUIRED:magic=${buffer[0] ?? 'none'}`);
  }
};

export const decodeBuffer = (buffer: Buffer): unknown => {
  requireStorageMsgpack(buffer);
  return decodeBinaryPayload(buffer);
};

export const readRawOrNull = async (db: Pick<RuntimeDbLike, 'get'>, key: Buffer): Promise<Buffer | null> =>
  (await db.get(key)) ?? null;

export const decodeValidatedBuffer = <T>(
  buffer: Buffer,
  validator: (value: unknown) => T,
): T => {
  requireStorageMsgpack(buffer);
  return decodeValidatedBinaryPayload(buffer, validator);
};

const storageSyncWritesEnabled = (): boolean => {
  const raw = String(typeof process !== 'undefined' ? process.env['XLN_STORAGE_SYNC_WRITES'] ?? '' : '').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
};

export const writeBatch = async (
  batch: { write: (options?: { sync?: boolean }) => Promise<void> },
  options: { sync?: boolean } = {},
): Promise<void> => {
  const sync = options.sync ?? storageSyncWritesEnabled();
  const startedAt = performance.now();
  try {
    await batch.write(sync ? { sync: true } : undefined);
  } finally {
    countOp(
      `storage.batchWrite.${sync ? 'sync' : 'async'}`,
      0,
      Math.round((performance.now() - startedAt) * 1_000),
    );
  }
};
import { Buffer } from '../../../support/platform-crypto';
