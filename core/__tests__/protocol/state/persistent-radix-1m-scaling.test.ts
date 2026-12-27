import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import {
  BOOK_PRICE_PAGE_CAPACITY,
  createBookPricePageTree,
  type BookPricePage,
  type BookPricePageEntry,
} from '../../../books/swap/pages/page';
import {
  encodeBookPricePageKey,
  type BookPricePageKey,
} from '../../../books/swap/pages/key';
import { PersistentRadixValueMap } from '../../../protocol/state/persistent-radix-value-map';
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import { getPerfMs } from '../../../support/time';

const percentile = (sorted: readonly number[], fraction: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;

const deterministicIdBytes = (index: number): Uint8Array => {
  const buf = new Uint8Array(32);
  let x = (index + 1) * 0x9e3779b1;
  for (let i = 0; i < 32; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    const u = x >>> 0;
    buf[i] = (u >>> 24) & 0xff;
    buf[i + 1] = (u >>> 16) & 0xff;
    buf[i + 2] = (u >>> 8) & 0xff;
    buf[i + 3] = u & 0xff;
  }
  return buf;
};

const accountKeyHex = (index: number): string =>
  `0x${Buffer.from(deterministicIdBytes(index)).toString('hex')}`;

const accountTreeOptions = {
  radix: 16 as const,
  ownKey: (key: string): string => key.toLowerCase(),
  keyBytes: (key: string): Uint8Array => ethers.getBytes(key),
  valueHash: (value: string): string => value,
  ownValue: (value: string): string => value,
};

const makePage = (seq: number): BookPricePage => {
  const qtyLots = BigInt(seq + 1);
  const slots: Array<BookPricePageEntry | null> = new Array(BOOK_PRICE_PAGE_CAPACITY).fill(null);
  slots[0] = {
    orderId: `ord-${seq}`,
    ownerId: `0x${'11'.repeat(32)}`,
    qtyLots,
    seq,
  };
  return {
    headSlot: 0,
    nextSlot: 1,
    liveCount: 1,
    totalQtyLots: qtyLots,
    slots,
  };
};

const requestedMax = Number(process.env['XLN_TORTURE_SCALE'] ?? 100_000);
const maxScale = Number.isSafeInteger(requestedMax) && requestedMax >= 10_000 ? requestedMax : 100_000;
const SCALES = maxScale >= 1_000_000 ? [1_000, 10_000, 100_000, 1_000_000] : [1_000, 10_000, maxScale];
const SAMPLE_MUTATIONS = 200;

describe('Patricia radix-16 scaling ladder (1k -> 100k / 1M)', () => {
  test('Account-keyed radix-16 mutations stay O(log N) with bounded dirty nodes and exact cold root', () => {
    const p95ByScale: number[] = [];
    for (const scale of SCALES) {
      const entries: Array<readonly [string, string]> = new Array(scale);
      for (let i = 0; i < scale; i += 1) {
        const key = accountKeyHex(i);
        entries[i] = [key, computeIntegrityDigest(Buffer.from([i & 0xff, (i >>> 8) & 0xff]))];
      }
      let tree = PersistentRadixValueMap.fromMap(entries, accountTreeOptions);
      tree.rootHash();

      const latencies: number[] = [];
      let totalDirty = 0;
      let maxDirty = 0;
      for (let m = 0; m < SAMPLE_MUTATIONS; m += 1) {
        const target = accountKeyHex(Math.floor((m * scale) / SAMPLE_MUTATIONS));
        const nextHash = computeIntegrityDigest(Buffer.from(`mut-${scale}-${m}`));
        const t0 = getPerfMs();
        const nextTree = tree.updated(target, nextHash);
        nextTree.rootHash();
        const diff = nextTree.nodeChangesSince(tree);
        const dt = getPerfMs() - t0;
        latencies.push(dt);
        const dirty = diff.puts.length + diff.dels.length;
        totalDirty += dirty;
        if (dirty > maxDirty) maxDirty = dirty;
        tree = nextTree;
      }
      latencies.sort((a, b) => a - b);
      const p95 = percentile(latencies, 0.95);
      p95ByScale.push(p95);

      expect(maxDirty).toBeLessThanOrEqual(2 * 64 + 2);
      expect(totalDirty / SAMPLE_MUTATIONS).toBeLessThanOrEqual(20);

      if (scale === 10_000) {
        const rebuilt = PersistentRadixValueMap.fromMap(tree.entries(), accountTreeOptions);
        expect(tree.rootHash()).toBe(rebuilt.rootHash());
      }
    }
    const minP95 = Math.max(0.05, p95ByScale[0] ?? 0.05);
    const maxP95 = p95ByScale[p95ByScale.length - 1] ?? 0;
    expect(maxP95 / minP95).toBeLessThanOrEqual(20.0);
  }, 60_000);

  test('BookPricePageTree scales sub-linearly across price levels with bounded dirty nodes', () => {
    const p95ByScale: number[] = [];
    for (const scale of SCALES) {
      const entries: Array<readonly [BookPricePageKey, BookPricePage]> = new Array(scale);
      for (let i = 0; i < scale; i += 1) {
        entries[i] = [{ priceTicks: BigInt(100_000 + i), pageSequence: 0 }, makePage(i)];
      }
      let tree = createBookPricePageTree().foldMutations(
        entries.map(([key, value]) => ({ kind: 'put' as const, key, value })),
      );
      tree.rootHash();

      const latencies: number[] = [];
      let maxDirty = 0;
      for (let m = 0; m < SAMPLE_MUTATIONS; m += 1) {
        const priceTicks = BigInt(100_000 + Math.floor((m * scale) / SAMPLE_MUTATIONS));
        const key: BookPricePageKey = { priceTicks, pageSequence: 0 };
        expect(encodeBookPricePageKey(key).byteLength).toBeGreaterThan(0);
        const t0 = getPerfMs();
        const nextTree = tree.updated(key, makePage(scale + m));
        nextTree.rootHash();
        const diff = nextTree.nodeChangesSince(tree);
        const dt = getPerfMs() - t0;
        latencies.push(dt);
        maxDirty = Math.max(maxDirty, diff.puts.length + diff.dels.length);
        tree = nextTree;
      }
      latencies.sort((a, b) => a - b);
      p95ByScale.push(percentile(latencies, 0.95));
      expect(maxDirty).toBeLessThanOrEqual(2 * 64 + 2);
      if (scale === 10_000) {
        const rebuilt = createBookPricePageTree().foldMutations(
          [...tree.entries()].map(([key, value]) => ({ kind: 'put' as const, key, value })),
        );
        expect(tree.rootHash()).toBe(rebuilt.rootHash());
      }
    }
    const minP95 = Math.max(0.05, p95ByScale[0] ?? 0.05);
    const maxP95 = p95ByScale[p95ByScale.length - 1] ?? 0;
    expect(maxP95 / minP95).toBeLessThanOrEqual(20.0);
  }, 60_000);
});
