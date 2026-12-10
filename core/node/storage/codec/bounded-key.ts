import { Buffer } from '../../../support/platform-crypto';

/**
 * Static continuation rows for any oversized WAL or checkpoint value.
 * A continuation is addressed only by its permanent owner key and page index.
 * Content digests verify bytes in the owner manifest; they never address rows.
 * The explicit owner-key length makes prefixes unambiguous for variable keys.
 */
export const KEY_BOUNDED_VALUE_CHUNK = 0x11;

const formatInvalidValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'object' && value !== null) return Object.prototype.toString.call(value);
  return String(value);
};

const boundedOwnerLengthBytes = (ownerKeyLength: number): Buffer => {
  if (!Number.isSafeInteger(ownerKeyLength) || ownerKeyLength < 1 || ownerKeyLength > 0xffff) {
    throw new Error(`STORAGE_BOUNDED_OWNER_KEY_BYTES_INVALID:${formatInvalidValue(ownerKeyLength)}`);
  }
  const length = Buffer.allocUnsafe(2);
  length.writeUInt16BE(ownerKeyLength);
  return length;
};

const keyBoundedValueChunkPrefix = (ownerKey: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from([KEY_BOUNDED_VALUE_CHUNK]),
    boundedOwnerLengthBytes(ownerKey.byteLength),
    ownerKey,
  ]);

export const keyBoundedValueChunk = (ownerKey: Buffer, chunkIndex: number): Buffer => {
  if (!Buffer.isBuffer(ownerKey)) {
    throw new Error(`STORAGE_BOUNDED_OWNER_KEY_BYTES_INVALID:${formatInvalidValue(ownerKey)}`);
  }
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 0xffff_ffff) {
    throw new Error(`STORAGE_BOUNDED_CHUNK_INDEX_INVALID:${formatInvalidValue(chunkIndex)}`);
  }
  const index = Buffer.allocUnsafe(4);
  index.writeUInt32BE(chunkIndex);
  return Buffer.concat([keyBoundedValueChunkPrefix(ownerKey), index]);
};

export const parseBoundedValueChunkKey = (
  key: Buffer,
): Readonly<{ ownerKey: Buffer; chunkIndex: number }> => {
  if (!Buffer.isBuffer(key)) {
    throw new Error(`STORAGE_BOUNDED_CHUNK_KEY_INVALID:${formatInvalidValue(key)}`);
  }
  const ownerKeyLength = key.byteLength >= 3 ? key.readUInt16BE(1) : 0;
  if (key[0] !== KEY_BOUNDED_VALUE_CHUNK || ownerKeyLength < 1 || key.byteLength !== ownerKeyLength + 7) {
    throw new Error(`STORAGE_BOUNDED_CHUNK_KEY_INVALID:${key.toString('hex')}`);
  }
  return {
    ownerKey: key.subarray(3, 3 + ownerKeyLength),
    chunkIndex: key.readUInt32BE(3 + ownerKeyLength),
  };
};

/**
 * Exactly the continuation rows of owners with this byte length whose first
 * byte lies in `[firstOwnerTag, lastOwnerTag]`: the owner length precedes the
 * owner bytes, so no other owner's continuation sorts inside the range.
 */
export const keyBoundedValueChunkOwnerRange = (
  ownerKeyLength: number,
  firstOwnerTag: number,
  lastOwnerTag: number,
): Readonly<{ gte: Buffer; lt: Buffer }> => {
  if (
    !Number.isSafeInteger(firstOwnerTag) || !Number.isSafeInteger(lastOwnerTag) ||
    firstOwnerTag < 0 || lastOwnerTag < firstOwnerTag || lastOwnerTag >= 0xff
  ) {
    throw new Error(`STORAGE_BOUNDED_OWNER_TAG_RANGE_INVALID:${formatInvalidValue(firstOwnerTag)}:${formatInvalidValue(lastOwnerTag)}`);
  }
  const prefix = Buffer.concat([
    Buffer.from([KEY_BOUNDED_VALUE_CHUNK]),
    boundedOwnerLengthBytes(ownerKeyLength),
  ]);
  return {
    gte: Buffer.concat([prefix, Buffer.from([firstOwnerTag])]),
    lt: Buffer.concat([prefix, Buffer.from([lastOwnerTag + 1])]),
  };
};
