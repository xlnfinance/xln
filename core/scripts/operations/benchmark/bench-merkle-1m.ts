/**
 * Benchmark: 1M+ PersistentRadixValueMap keys (self-branching depth,
 * max encoded node byte size < 10 KB, update latency p50/p95, peak RSS).
 * Run: bun run core/scripts/operations/benchmark/bench-merkle-1m.ts
 */
import { ethers } from 'ethers';
import { PersistentRadixValueMap } from '../../../protocol/state/persistent-radix-value-map';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { MAX_PHYSICAL_STORAGE_VALUE_BYTES } from '../../../node/storage/codec/bounded-value';
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import { safeStringify } from '../../../protocol/serialization';

const TOTAL_KEYS = Number(process.env['XLN_BENCH_MERKLE_KEYS'] ?? '1000000');
const SAMPLE_UPDATES = 500;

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

const options = {
  radix: 16 as const,
  ownKey: (key: string): string => key.toLowerCase(),
  keyBytes: (key: string): Uint8Array => ethers.getBytes(key),
  valueHash: (value: string): string => value,
  ownValue: (value: string): string => value,
};

const tBuild = performance.now();
let peakRssBytes = process.memoryUsage.rss();
const sampleRss = (): void => {
  const rss = process.memoryUsage.rss();
  if (rss > peakRssBytes) peakRssBytes = rss;
};
const entries: Array<readonly [string, string]> = new Array(TOTAL_KEYS);
for (let i = 0; i < TOTAL_KEYS; i += 1) {
  entries[i] = [accountKeyHex(i), computeIntegrityDigest(Buffer.from([i & 0xff, (i >>> 8) & 0xff, (i >>> 16) & 0xff]))];
}
let tree = PersistentRadixValueMap.fromMap(entries, options);
sampleRss();
const root = tree.rootHash();
const buildMs = performance.now() - tBuild;

const emptyTree = PersistentRadixValueMap.fromMap([], options);
const fullDiff = tree.nodeChangesSince(emptyTree);
let maxNodeBytes = 0;
let maxDepth = 0;
for (const node of fullDiff.puts) {
  if (node.path.length > maxDepth) maxDepth = node.path.length;
  const encoded = encodeBuffer(node);
  if (encoded.byteLength > maxNodeBytes) maxNodeBytes = encoded.byteLength;
  if (encoded.byteLength >= MAX_PHYSICAL_STORAGE_VALUE_BYTES) {
    throw new Error(`NODE_EXCEEDED_10KB:${encoded.byteLength}`);
  }
}
sampleRss();

const latencies: number[] = [];
let totalDirty = 0;
for (let m = 0; m < SAMPLE_UPDATES; m += 1) {
  const idx = Math.floor((m * TOTAL_KEYS) / SAMPLE_UPDATES);
  const key = accountKeyHex(idx);
  const nextHash = computeIntegrityDigest(Buffer.from(`upd-${m}`));
  const t0 = performance.now();
  const nextTree = tree.updated(key, nextHash);
  nextTree.rootHash();
  const diff = nextTree.nodeChangesSince(tree);
  latencies.push(performance.now() - t0);
  totalDirty += diff.puts.length + diff.dels.length;
  for (const node of diff.puts) {
    if (node.path.length > maxDepth) maxDepth = node.path.length;
    const encoded = encodeBuffer(node);
    if (encoded.byteLength > maxNodeBytes) maxNodeBytes = encoded.byteLength;
    if (encoded.byteLength >= MAX_PHYSICAL_STORAGE_VALUE_BYTES) {
      throw new Error(`NODE_EXCEEDED_10KB:${encoded.byteLength}`);
    }
  }
  tree = nextTree;
  sampleRss();
}
latencies.sort((a, b) => a - b);
const p = (f: number): number => Number((latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * f))] ?? 0).toFixed(3));

console.log(safeStringify({
  totalKeys: TOTAL_KEYS,
  radix: 16,
  root,
  maxDepth,
  maxNodeBytes,
  within10KbBudget: maxNodeBytes < MAX_PHYSICAL_STORAGE_VALUE_BYTES,
  buildMs: Math.round(buildMs),
  sampleUpdates: SAMPLE_UPDATES,
  avgDirtyNodes: Number((totalDirty / SAMPLE_UPDATES).toFixed(2)),
  updateP50Ms: p(0.50),
  updateP95Ms: p(0.95),
  updateP99Ms: p(0.99),
  peakRssMiB: Number((peakRssBytes / 1024 / 1024).toFixed(1)),
}, 2));
