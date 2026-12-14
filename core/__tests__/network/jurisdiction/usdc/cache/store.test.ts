import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { Level } from 'level';
import { decodeBuffer } from '../../../../../storage/codec/codec';
import {
  CacheIntegrityError,
  openStore,
  type Block,
  type Network,
} from '../../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/cache/store';

const eth = 11155111;
const arb = 421614;
const limits = { [eth]: 1_000_000, [arb]: 1_000_000 };
const block = (height: number, tag = '01'): Block => ({ height, blockHash: '0x' + tag.repeat(32) });

// Deterministic receipt vectors. Incompressible hashes force multi-row storage
// while logsBloom and transaction indices use their usual RPC representation.
const receipts = ({ height, blockHash }: Block, length: number) =>
  Array.from({ length }, (_, index) => ({
    blockHash,
    blockNumber: '0x' + height.toString(16),
    transactionIndex: '0x' + index.toString(16),
    type: '0x2',
    status: '0x1',
    logsBloom: '0x' + '00'.repeat(256),
    logs: [],
    cumulativeGasUsed: '0x' + (21_000 * (index + 1)).toString(16),
    transactionHash:
      '0x' +
      createHash('sha256')
        .update(blockHash + ':' + index)
        .digest('hex'),
  }));

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'xln-receipts-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

// Only inspect or damage the physical bytes after the sole owner has closed.
const inspect = async (operation: (db: Level<Buffer, Buffer>) => Promise<void>) => {
  const db = new Level<Buffer, Buffer>(directory, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  try {
    await db.open();
    await operation(db);
  } finally {
    await db.close();
  }
};

const sample = block(256);
const many = receipts(sample, 640);

test('one compressed ordered MessagePack set spans bounded rows, validates key and hash on reopen', async () => {
  const store = await openStore(directory, limits);
  await store.put(eth, sample, many);
  const bytes = store.stats()[eth];
  await store.close();
  await inspect(async db => {
    const rows = await db.iterator().all();
    expect(rows.length).toBeGreaterThan(2);
    for (const [part, [key, value]] of rows.entries()) {
      expect(key.readUInt32BE()).toBe(eth);
      expect(key[4]).toBe(1);
      expect(key.readBigUInt64BE(5)).toBe(BigInt(sample.height));
      expect(key.readUInt16BE(13)).toBe(part);
      expect(value.length).toBeLessThanOrEqual(9_000);
    }
    const value = Buffer.concat(rows.map(([, part]) => part));
    expect('0x' + value.subarray(0, 32).toString('hex')).toBe(sample.blockHash);
    expect(value.length - 72).toBe(bytes);
    expect(decodeBuffer(zstdDecompressSync(value.subarray(72)))).toEqual(many);
  });
  const reopened = await openStore(directory, { ...limits, [eth]: bytes });
  try {
    expect(reopened.stats()[eth]).toBe(bytes);
    expect(await reopened.lookup(eth, block(256, '02'))).toBeNull();
    expect(await reopened.lookup(arb, sample)).toBeNull();
    expect(await reopened.lookup(eth, sample)).toEqual(many);
  } finally {
    await reopened.close();
  }
});

const older = block(255);
const newer = block(65_536);
const replacement = block(256, '02');
const changed = receipts(replacement, 420);
const last = receipts(newer, 640);

const raceReplacement = async (network: Network, bounded: typeof limits, originalSize: number) => {
  const store = await openStore(directory, bounded);
  try {
    // All operations are submitted together. A read which yielded after row
    // zero must finish with its own continuations before the replacement.
    const [before, write, stale, after] = await Promise.all([
      store.lookup(network, sample),
      store.put(network, replacement, changed),
      store.lookup(network, sample),
      store.lookup(network, replacement),
    ]);
    expect(before).toEqual(many);
    expect(write).toEqual({ stored: true, evictions: 0 });
    expect(stale).toBeNull();
    expect(after).toEqual(changed);
    expect(store.stats()[network]).toBeLessThan(originalSize);
    expect(await store.put(network, older, [])).toEqual({ stored: true, evictions: 0 });
    return store.stats();
  } finally {
    await store.close();
  }
};

const raceEviction = async (network: Network, independent: Network, bounded: typeof limits, prior: typeof limits) => {
  const store = await openStore(directory, bounded);
  try {
    expect(store.stats()).toEqual(prior);
    const [before, write, after, unaffected] = await Promise.all([
      store.lookup(network, replacement),
      store.put(network, newer, last),
      store.lookup(network, replacement),
      store.lookup(independent, sample),
    ]);
    expect(before).toEqual(changed);
    expect(write).toEqual({ stored: true, evictions: 2 });
    expect(after).toBeNull();
    expect(unaffected).toEqual(many);
    expect(await store.put(network, sample, many)).toEqual({ stored: false, evictions: 0 });
    expect(store.stats()[independent]).toBe(prior[independent]);
    return store.stats();
  } finally {
    await store.close();
  }
};

const race = async (network: Network, independent: Network) => {
  const initial = await openStore(directory, limits);
  await initial.put(network, sample, many);
  await initial.put(independent, sample, many);
  const originalSize = initial.stats()[network];
  await initial.close();
  const bounded = { ...limits, [network]: originalSize + 1_000 };
  const replaced = await raceReplacement(network, bounded, originalSize);
  const evicted = await raceEviction(network, independent, bounded, replaced);
  await inspect(async db => {
    for await (const key of db.keys()) {
      const expected = key.readUInt32BE() === network ? newer : sample;
      expect(key.readBigUInt64BE(5)).toBe(BigInt(expected.height));
    }
  });
  const again = await openStore(directory, bounded);
  try {
    expect(again.stats()).toEqual(evicted);
    expect(await again.lookup(network, newer)).toEqual(last);
    expect(await again.lookup(network, older)).toBeNull();
  } finally {
    await again.close();
  }
};

test('Ethereum replacement and eviction serialize with reads and preserve Arbitrum', () => race(eth, arb));
test('Arbitrum replacement and eviction serialize with reads and preserve Ethereum', () => race(arb, eth));

test('shrinking at restart prunes in numeric order and recomputes exact totals at capacity', async () => {
  const store = await openStore(directory, limits);
  await store.put(eth, block(65_536), []);
  const single = store.stats()[eth];
  await store.put(eth, block(255), []);
  await store.put(eth, block(256), []);
  await store.close();
  const bounded = { ...limits, [eth]: single * 2 };
  for (let i = 0; i < 2; i++) {
    const reopened = await openStore(directory, bounded);
    try {
      expect(reopened.stats()[eth]).toBe(single * 2);
      expect(await reopened.lookup(eth, block(255))).toBeNull();
      expect(await reopened.lookup(eth, block(256))).toEqual([]);
      expect(await reopened.lookup(eth, block(65_536))).toEqual([]);
      expect((await reopened.put(eth, block(255), [])).stored).toBe(false);
    } finally {
      await reopened.close();
    }
  }
});

for (const damage of ['compressed length', 'raw length', 'payload', 'hash', 'owner', 'part', 'extra part']) {
  test(`reopen rejects damaged ${damage} before any miss or allocation from unchecked lengths`, async () => {
    const store = await openStore(directory, limits);
    await store.put(eth, sample, many);
    await store.close();
    await inspect(async db => {
      const rows = await db.iterator().all();
      const [key, value] = rows[0]!;
      if (damage === 'owner') return db.del(key);
      if (damage === 'part') return db.del(rows[1]![0]);
      if (damage === 'extra part') {
        key.writeUInt16BE(rows.length, 13);
        return db.put(key, value);
      }
      if (damage === 'compressed length') value.writeUInt32BE(0xffff_ffff, 32);
      if (damage === 'raw length') value.writeUInt32BE(0xffff_ffff, 36);
      if (damage === 'payload') value[90] = value[90]! ^ 1;
      if (damage === 'hash') value[0] = value[0]! ^ 1;
      await db.put(key, value);
    });
    await expect(openStore(directory, limits)).rejects.toBeInstanceOf(CacheIntegrityError);
  });
}

test('forged Zstd size with a recomputed envelope digest is fatal even on a different branch', async () => {
  const store = await openStore(directory, limits);
  await store.put(eth, sample, []);
  await store.close();
  await inspect(async db => {
    const [key, value] = (await db.iterator().all())[0]!;
    value[76] = 0xa0; // Single segment with 32-bit content size.
    value.writeUInt32LE(0xffff_ffff, 77);
    createHash('sha256').update(key).update(value.subarray(0, 40)).update(value.subarray(72)).digest().copy(value, 40);
    await db.put(key, value);
  });
  const reopened = await openStore(directory, limits);
  try {
    for (const hash of ['01', '02'])
      await expect(reopened.lookup(eth, block(256, hash))).rejects.toBeInstanceOf(CacheIntegrityError);
  } finally {
    await reopened.close();
  }
});

test('decode rejects a well-encoded receipt with inconsistent coordinates', async () => {
  const store = await openStore(directory, limits);
  try {
    await store.put(eth, sample, receipts(block(255), 1));
    await expect(store.lookup(eth, sample)).rejects.toBeInstanceOf(CacheIntegrityError);
  } finally {
    await store.close();
  }
});
