import { describe, expect, test } from 'bun:test';

import {
  BOUNDED_STORAGE_DELETE_BATCH_SIZE,
  MAX_BOUNDED_LOGICAL_VALUE_BYTES,
  MAX_PHYSICAL_STORAGE_VALUE_BYTES,
  deleteBoundedStorageValues,
  prepareBoundedStorageValueRows,
  readBoundedEncodedValue,
  readBoundedValidatedValue,
} from '../../../node/storage/codec/bounded-value';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { keyBoundedValueChunk } from '../../../node/storage/keys';
import type { RuntimeDbLike } from '../../../node/storage/types';

const makeMemoryDb = (rows: ReadonlyArray<Readonly<{ key: Buffer; value: Buffer }>>) => {
  const store = new Map(rows.map(row => [row.key.toString('hex'), Buffer.from(row.value)]));
  const db: RuntimeDbLike = {
    get: async (key: Buffer) => {
      const value = store.get(key.toString('hex'));
      if (value) return Buffer.from(value);
      return undefined;
    },
    batch: () => {
      const ops: Array<Readonly<{ type: 'put'; key: Buffer; value: Buffer } | Readonly<{
        type: 'del'; key: Buffer;
      }>>> = [];
      return {
        put: (key: Buffer, value: Buffer) => {
          ops.push({ type: 'put', key: Buffer.from(key), value: Buffer.from(value) });
        },
        del: (key: Buffer) => {
          ops.push({ type: 'del', key: Buffer.from(key) });
        },
        write: async () => {
          for (const op of ops) {
            if (op.type === 'put') store.set(op.key.toString('hex'), op.value);
            else store.delete(op.key.toString('hex'));
          }
        },
      };
    },
  };
  return { db, store };
};

describe('bounded physical storage values', () => {
  test('IndexedDB structured cloning keeps each continuation below the physical row budget', () => {
    const encoded = encodeBuffer({ bytes: Buffer.alloc(40_000, 0x5a) });
    const rows = prepareBoundedStorageValueRows(Buffer.from([0x10, 1]), encoded);
    const chunks = rows.slice(1).map(row => structuredClone(row.value));
    // IndexedDB clones the entire backing ArrayBuffer, including bytes outside
    // a typed-array view. A 9 KB slice of a large frame must not store that frame.
    expect(chunks.every(chunk => chunk.buffer.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES)).toBe(true);
    expect(Buffer.concat(chunks)).toEqual(encoded);
  });

  test('keeps small MessagePack values raw and reconstructs large values from static owner pages', async () => {
    const ownerKey = Buffer.from([0x10, 0, 0, 0, 1]);
    const small = encodeBuffer({ value: 'small' });
    expect(prepareBoundedStorageValueRows(ownerKey, small)).toEqual([{ key: ownerKey, value: small }]);

    const expected = { bytes: Buffer.alloc(27_000, 0x5a), label: 'large' };
    const encoded = encodeBuffer(expected);
    const rows = prepareBoundedStorageValueRows(ownerKey, encoded);
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.every(row => row.value.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES)).toBe(true);
    expect(rows[1]?.key).toEqual(keyBoundedValueChunk(ownerKey, 0));
    const { db } = makeMemoryDb(rows);

    expect(await readBoundedEncodedValue(db, ownerKey)).toEqual(encoded);
    const decoded = await readBoundedValidatedValue(db, ownerKey, value => value as typeof expected);
    expect(decoded).toEqual(expected);
  });

  test('fails loudly on a missing or tampered continuation page', async () => {
    const ownerKey = Buffer.from([0x03, 0, 0, 0, 2]);
    const rows = prepareBoundedStorageValueRows(ownerKey, encodeBuffer({ bytes: Buffer.alloc(20_000, 0x11) }));
    const missing = makeMemoryDb(rows.filter((_, index) => index !== 1));
    await expect(readBoundedEncodedValue(missing.db, ownerKey)).rejects.toThrow('STORAGE_BOUNDED_CHUNK_MISSING');

    const tamperedRows = rows.map(row => ({ key: row.key, value: Buffer.from(row.value) }));
    const bytes = Buffer.from(tamperedRows[1]!.value);
    bytes[0] = bytes[0]! ^ 0xff;
    tamperedRows[1] = { key: tamperedRows[1]!.key, value: bytes };
    const tampered = makeMemoryDb(tamperedRows);
    await expect(readBoundedEncodedValue(tampered.db, ownerKey)).rejects.toThrow('STORAGE_BOUNDED_DIGEST_MISMATCH');
  });

  // Parity: a_manifest_digest_has_one_spelling (storage/native/tests.rs).
  test('a manifest digest has the one spelling that the writer uses', async () => {
    const ownerKey = Buffer.from([0x03, 0, 0, 0, 3]);
    const rows = prepareBoundedStorageValueRows(ownerKey, encodeBuffer({ bytes: Buffer.alloc(20_000, 0x11) }));
    const manifest = decodeBuffer(rows[0]!.value) as { digest: string };
    for (const digest of [`0x${manifest.digest.slice(2).toUpperCase()}`, manifest.digest.slice(2)]) {
      const respelled = { key: ownerKey, value: encodeBuffer({ ...manifest, digest }) };
      await expect(readBoundedEncodedValue(makeMemoryDb([respelled, ...rows.slice(1)]).db, ownerKey))
        .rejects.toThrow('DIGEST');
    }
  });

  test('a manifest number is a number, as Rust reads it', async () => {
    const ownerKey = Buffer.from([0x03, 0, 0, 0, 4]);
    const rows = prepareBoundedStorageValueRows(ownerKey, encodeBuffer({ bytes: Buffer.alloc(20_000, 0x11) }));
    const manifest = decodeBuffer(rows[0]!.value) as { byteLength: number; chunkCount: number };
    for (const [field, reason] of [['byteLength', 'BYTE_LENGTH'], ['chunkCount', 'CHUNK_COUNT']] as const) {
      const retyped = { key: ownerKey, value: encodeBuffer({ ...manifest, [field]: String(manifest[field]) }) };
      await expect(readBoundedEncodedValue(makeMemoryDb([retyped, ...rows.slice(1)]).db, ownerKey))
        .rejects.toThrow(reason);
    }
  });

  test('deletes the owner and every continuation in one committed batch', async () => {
    const ownerKey = Buffer.from([0x02, 0, 0, 0, 3]);
    const rows = prepareBoundedStorageValueRows(ownerKey, encodeBuffer({ bytes: Buffer.alloc(23_000, 0x22) }));
    const { db, store } = makeMemoryDb(rows);
    let committed = 0;
    const result = await deleteBoundedStorageValues(db, [ownerKey], () => {
      committed += 1;
      expect(store.size).toBe(0);
    });

    expect(result.removedKeys).toBe(rows.length);
    expect(result.removedBytes).toBeGreaterThan(23_000);
    expect(committed).toBe(1);
  });

  test('bulk deletion commits once per bounded owner group', async () => {
    const ownerKeys = Array.from(
      { length: BOUNDED_STORAGE_DELETE_BATCH_SIZE + 1 },
      (_, index) => Buffer.from([0x02, index >>> 8, index & 0xff]),
    );
    const rows = ownerKeys.flatMap((ownerKey, index) =>
      prepareBoundedStorageValueRows(ownerKey, encodeBuffer({ index })),
    );
    const { db, store } = makeMemoryDb(rows);
    let commits = 0;
    const result = await deleteBoundedStorageValues(db, ownerKeys, () => {
      commits += 1;
    });

    expect(result.removedKeys).toBe(ownerKeys.length);
    expect(store.size).toBe(0);
    expect(commits).toBe(2);
  });

  test('rejects manifests above the logical cap and missing chunk 0 before allocating large buffers', async () => {
    const { LIMITS } = await import('../../../config/constants');
    expect(MAX_BOUNDED_LOGICAL_VALUE_BYTES).toBeGreaterThanOrEqual(LIMITS.MAX_FRAME_SIZE_BYTES);
    const ownerKey = Buffer.from([0x03, 0, 0, 0, 9]);
    const digest = `0x${'ab'.repeat(32)}`;
    for (const byteLength of [MAX_BOUNDED_LOGICAL_VALUE_BYTES + 1, Number.MAX_SAFE_INTEGER]) {
      const chunkCount = Math.ceil(byteLength / 9_000);
      const manifestRow = {
        key: ownerKey,
        value: encodeBuffer({ kind: 'boundedValue', version: 1, byteLength, chunkCount, digest }),
      };
      await expect(readBoundedEncodedValue(makeMemoryDb([manifestRow]).db, ownerKey))
        .rejects.toThrow(`STORAGE_BOUNDED_MANIFEST_BYTE_LENGTH_INVALID:${byteLength}`);
    }
    const largeLength = 50 * 1024 * 1024;
    const largeManifest = {
      key: ownerKey,
      value: encodeBuffer({
        kind: 'boundedValue',
        version: 1,
        byteLength: largeLength,
        chunkCount: Math.ceil(largeLength / 9_000),
        digest,
      }),
    };
    const originalAlloc = Buffer.alloc;
    let allocatedLarge = false;
    Buffer.alloc = ((size: number, ...rest: unknown[]) => {
      if (size === largeLength) allocatedLarge = true;
      return Reflect.apply(originalAlloc, Buffer, [size, ...rest]);
    }) as typeof Buffer.alloc;
    try {
      await expect(readBoundedEncodedValue(makeMemoryDb([largeManifest]).db, ownerKey))
        .rejects.toThrow('STORAGE_BOUNDED_CHUNK_MISSING');
    } finally {
      Buffer.alloc = originalAlloc;
    }
    expect(allocatedLarge).toBe(false);
    expect(() => prepareBoundedStorageValueRows(ownerKey, { byteLength: MAX_BOUNDED_LOGICAL_VALUE_BYTES + 1 } as Buffer))
      .toThrow(`STORAGE_BOUNDED_VALUE_TOO_LARGE:${MAX_BOUNDED_LOGICAL_VALUE_BYTES + 1}:${MAX_BOUNDED_LOGICAL_VALUE_BYTES}`);
  });
});
