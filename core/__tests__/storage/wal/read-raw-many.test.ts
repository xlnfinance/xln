import { expect, test } from 'bun:test';

import { measurePrefixBytes, readRawMany } from '../../../node/storage/database/level';
import type { RuntimeDbLike } from '../../../node/storage/types';

test('readRawMany chunks getMany calls and normalizes Uint8Array results to Buffer', async () => {
  const chunkSizes: number[] = [];
  const keys = Array.from({ length: 300 }, (_, i) => Buffer.from([1, i >> 8, i & 0xff]));
  const db: Pick<RuntimeDbLike, 'get' | 'getMany'> = {
    get: async () => undefined,
    getMany: async slice => {
      chunkSizes.push(slice.length);
      return slice.map((key, idx) => (idx === 1 ? undefined : Buffer.from(Uint8Array.from(key))));
    },
  };
  const values = await readRawMany(db, keys);
  expect(chunkSizes).toEqual([256, 44]);
  expect(values.length).toBe(300);
  expect(values[0]).toBeInstanceOf(Buffer);
  expect(values[0]?.equals(keys[0] ?? Buffer.alloc(0))).toBe(true);
  expect(values[1]).toBeNull();
  expect(values[257]).toBeNull();
  expect(values[299]?.equals(keys[299] ?? Buffer.alloc(0))).toBe(true);
});

test('measurePrefixBytes streams keys in bounded chunks without retaining all rows', async () => {
  const rows = new Map<string, Buffer>();
  const prefix = Buffer.from([0x22]);
  for (let i = 0; i < 300; i += 1) {
    const key = Buffer.from([0x22, i >> 8, i & 0xff]);
    rows.set(key.toString('hex'), Buffer.alloc(10, i & 0xff));
  }
  const chunkSizes: number[] = [];
  const db: RuntimeDbLike = {
    get: async key => rows.get(key.toString('hex')),
    getMany: async slice => {
      chunkSizes.push(slice.length);
      return slice.map(key => rows.get(key.toString('hex')));
    },
    batch: () => {
      throw new Error('UNUSED');
    },
    async *keys() {
      for (const hex of rows.keys()) yield Buffer.from(hex, 'hex');
    },
  };
  const stats = await measurePrefixBytes(db, prefix);
  expect(chunkSizes).toEqual([256, 44]);
  expect(stats).toEqual({ count: 300, bytes: 300 * 13, maxValueBytes: 10 });
});
