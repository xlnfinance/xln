import { describe, expect, test } from 'bun:test';
import {
  keyBoundedValueChunk,
  keyBoundedValueChunkOwnerRange,
  parseBoundedValueChunkKey,
} from '../../../node/storage/codec/bounded-key';

describe('bounded-key runtime guards', () => {
  test('round-trips valid chunk keys', () => {
    const owner = Buffer.from([0x01, 0x02, 0x03]);
    const key = keyBoundedValueChunk(owner, 42);
    const parsed = parseBoundedValueChunkKey(key);
    expect(parsed.ownerKey.equals(owner)).toBe(true);
    expect(parsed.chunkIndex).toBe(42);
  });

  test('rejects non-Buffer ownerKey with typed error instead of TypeError', () => {
    expect(() => keyBoundedValueChunk(null as unknown as Buffer, 0)).toThrow('STORAGE_BOUNDED_OWNER_KEY_BYTES_INVALID');
    expect(() => keyBoundedValueChunk('abc' as unknown as Buffer, 0)).toThrow('STORAGE_BOUNDED_OWNER_KEY_BYTES_INVALID');
  });

  test('rejects non-Buffer key in parseBoundedValueChunkKey with typed error', () => {
    expect(() => parseBoundedValueChunkKey(null as unknown as Buffer)).toThrow('STORAGE_BOUNDED_CHUNK_KEY_INVALID');
    expect(() => parseBoundedValueChunkKey('110001' as unknown as Buffer)).toThrow('STORAGE_BOUNDED_CHUNK_KEY_INVALID');
  });

  test('formats Symbol and null-prototype invalid arguments without TypeError', () => {
    const nullProto = Object.create(null);
    const owner = Buffer.from([0x01]);
    expect(() => keyBoundedValueChunk(owner, Symbol('idx') as unknown as number)).toThrow('STORAGE_BOUNDED_CHUNK_INDEX_INVALID');
    expect(() => keyBoundedValueChunk(owner, nullProto as unknown as number)).toThrow('STORAGE_BOUNDED_CHUNK_INDEX_INVALID');
    expect(() => keyBoundedValueChunkOwnerRange(Symbol('len') as unknown as number, 0, 1)).toThrow('STORAGE_BOUNDED_OWNER_KEY_BYTES_INVALID');
    expect(() => keyBoundedValueChunkOwnerRange(1, Symbol('a') as unknown as number, 2)).toThrow('STORAGE_BOUNDED_OWNER_TAG_RANGE_INVALID');
    expect(() => keyBoundedValueChunkOwnerRange(1, 0, nullProto as unknown as number)).toThrow('STORAGE_BOUNDED_OWNER_TAG_RANGE_INVALID');
  });
});
