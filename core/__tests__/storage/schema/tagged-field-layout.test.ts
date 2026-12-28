import { expect, test } from 'bun:test';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { MAX_BOUNDED_LOGICAL_VALUE_BYTES } from '../../../node/storage/codec/bounded-value';
import {
  encodeTaggedField,
  readTaggedField,
  readTaggedManifest,
} from '../../../node/storage/schema/nodes/tagged-field-layout';
import type { RuntimeDbLike } from '../../../node/storage/types';
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';

const makeFieldKeys = () => ({
  field: (tag: number) => Buffer.from([0x01, tag]),
  chunk: (tag: number, index: number) => Buffer.from([0x02, tag, index]),
});

const makeMemoryDb = (rows: readonly { key: Buffer; value: Buffer }[]) => {
  const store = new Map(rows.map(row => [row.key.toString('hex'), row.value]));
  const reads: Buffer[] = [];
  const db = {
    get: async (key: Buffer) => {
      reads.push(key);
      return store.get(key.toString('hex'));
    },
  } as unknown as RuntimeDbLike;
  return { db, store, reads };
};

test('readTaggedManifest rejects byteLength above MAX_BOUNDED_LOGICAL_VALUE_BYTES', () => {
  const oversized = MAX_BOUNDED_LOGICAL_VALUE_BYTES + 1;
  const manifest = encodeBuffer({
    v: 1,
    fields: [{
      tag: 1,
      valueHash: `0x${'ab'.repeat(32)}`,
      byteLength: oversized,
      chunkCount: Math.ceil(oversized / 9_999),
    }],
    trees: [],
  });
  expect(() => readTaggedManifest(manifest, {
    label: 'ENTITY',
    version: { v: 1 },
    scalarField: tag => (tag === 1 ? 'profile' : undefined),
    namespaces: [],
  })).toThrow('STORAGE_ENTITY_MANIFEST_FIELD_BYTES_TOO_LARGE');
});

test('readTaggedField rejects chunk length mismatch even when total concatenated length matches', async () => {
  const keys = makeFieldKeys();
  const payload = 'x'.repeat(12_000);
  const encoded = encodeTaggedField(keys, 1, payload);
  expect(encoded.descriptor.chunkCount).toBe(2);
  const [chunk0, chunk1] = encoded.rows;
  if (!chunk0 || !chunk1) throw new Error('EXPECTED_TWO_CHUNKS');
  const combined = Buffer.concat([chunk0.value, chunk1.value]);
  // Move one byte from chunk 0 to chunk 1 so total length and digest stay valid.
  const { db } = makeMemoryDb([
    { key: chunk0.key, value: combined.subarray(0, chunk0.value.byteLength - 1) },
    { key: chunk1.key, value: combined.subarray(chunk0.value.byteLength - 1) },
  ]);
  await expect(readTaggedField(db, 'ENTITY', keys, {
    ...encoded.descriptor,
    valueHash: computeIntegrityDigest(combined),
  })).rejects.toThrow('STORAGE_ENTITY_FIELD_CHUNK_BYTES_MISMATCH:1:0:');
});

test('readTaggedField rejects missing chunk 0 without reading later chunks or allocating full buffer', async () => {
  const keys = makeFieldKeys();
  const { db, reads } = makeMemoryDb([]);
  const hugeBytes = 200_000;
  await expect(readTaggedField(db, 'ACCOUNT', keys, {
    tag: 2,
    valueHash: `0x${'00'.repeat(32)}`,
    byteLength: hugeBytes,
    chunkCount: Math.ceil(hugeBytes / 9_999),
  })).rejects.toThrow('STORAGE_ACCOUNT_FIELD_ROW_MISSING:2:0');
  expect(reads).toHaveLength(1);
});

test('readTaggedField round-trips valid single-row and multi-chunk fields', async () => {
  const keys = makeFieldKeys();
  const single = encodeTaggedField(keys, 1, { hello: 'world' });
  const multi = encodeTaggedField(keys, 2, 'a'.repeat(15_000));
  expect(single.descriptor.chunkCount).toBe(0);
  expect(multi.descriptor.chunkCount).toBeGreaterThan(1);
  const { db } = makeMemoryDb([...single.rows, ...multi.rows]);
  expect(await readTaggedField(db, 'ENTITY', keys, single.descriptor)).toEqual({ hello: 'world' });
  expect(await readTaggedField(db, 'ENTITY', keys, multi.descriptor)).toBe('a'.repeat(15_000));
});

test('readTaggedField rejects zero and non-integer byteLength on direct call', async () => {
  const keys = makeFieldKeys();
  const { db } = makeMemoryDb([]);
  await expect(readTaggedField(db, 'ENTITY', keys, {
    tag: 1,
    valueHash: `0x${'00'.repeat(32)}`,
    byteLength: 0,
    chunkCount: 0,
  })).rejects.toThrow('STORAGE_ENTITY_FIELD_BYTES_INVALID:1:0');
  await expect(readTaggedField(db, 'ENTITY', keys, {
    tag: 1,
    valueHash: `0x${'00'.repeat(32)}`,
    byteLength: 1.5,
    chunkCount: 0,
  })).rejects.toThrow('STORAGE_ENTITY_FIELD_BYTES_INVALID:1:1.5');
});
