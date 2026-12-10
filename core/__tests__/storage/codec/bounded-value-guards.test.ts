import { describe, expect, test } from 'bun:test';
import {
  deleteBoundedStorageValues,
  prepareBoundedStorageValueRows,
  readBoundedChunkCount,
} from '../../../node/storage/codec/bounded-value';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import type { RuntimeDbLike } from '../../../node/storage/types';

const makeDb = (entries: Map<string, Buffer>): RuntimeDbLike =>
  ({
    get: async (key: Buffer) => entries.get(key.toString('hex')) ?? null,
    batch: () => ({ del: () => {}, put: () => {}, write: async () => {} }),
  }) as unknown as RuntimeDbLike;

describe('bounded-value runtime guards', () => {
  test('rejects non-Buffer ownerKey/encodedValue and empty ownerKey on small values', () => {
    expect(() => prepareBoundedStorageValueRows(Buffer.alloc(0), Buffer.from([1]))).toThrow('STORAGE_BOUNDED_OWNER_KEY_BYTES_INVALID');
    expect(() => prepareBoundedStorageValueRows(null as unknown as Buffer, Buffer.from([1]))).toThrow('STORAGE_BOUNDED_OWNER_KEY_BYTES_INVALID');
    expect(() => prepareBoundedStorageValueRows(Buffer.from([1]), 'abc' as unknown as Buffer)).toThrow('STORAGE_BOUNDED_VALUE_BUFFER_REQUIRED');
  });

  test('rejects string-coerced byteLength/chunkCount and non-string digest in stored manifest', async () => {
    const owner = Buffer.from([0x01, 0x02]);
    const coercedByteLength = encodeBuffer({
      kind: 'boundedValue',
      version: 1,
      byteLength: '10000',
      chunkCount: 2,
      digest: '0x' + 'a'.repeat(64),
    });
    const db1 = makeDb(new Map([[owner.toString('hex'), coercedByteLength]]));
    await expect(readBoundedChunkCount(db1, owner)).rejects.toThrow('STORAGE_BOUNDED_MANIFEST_BYTE_LENGTH_INVALID');

    const coercedChunkCount = encodeBuffer({
      kind: 'boundedValue',
      version: 1,
      byteLength: 10000,
      chunkCount: '2',
      digest: '0x' + 'a'.repeat(64),
    });
    const db2 = makeDb(new Map([[owner.toString('hex'), coercedChunkCount]]));
    await expect(readBoundedChunkCount(db2, owner)).rejects.toThrow('STORAGE_BOUNDED_MANIFEST_CHUNK_COUNT_INVALID');

    const nonStringDigest = encodeBuffer({
      kind: 'boundedValue',
      version: 1,
      byteLength: 10000,
      chunkCount: 2,
      digest: 12345,
    });
    const db3 = makeDb(new Map([[owner.toString('hex'), nonStringDigest]]));
    await expect(readBoundedChunkCount(db3, owner)).rejects.toThrow('STORAGE_BOUNDED_MANIFEST_DIGEST_INVALID');
  });

  test('rejects non-array and sparse ownerKeys in deleteBoundedStorageValues', async () => {
    const db = makeDb(new Map());
    await expect(deleteBoundedStorageValues(db, null as unknown as Buffer[])).rejects.toThrow('STORAGE_BOUNDED_OWNER_KEYS_ARRAY_REQUIRED');
    const sparse = new Array<Buffer>(2);
    sparse[0] = Buffer.from([0x01]);
    await expect(deleteBoundedStorageValues(db, sparse)).rejects.toThrow('STORAGE_BOUNDED_OWNER_KEY_INVALID');
  });
});
