import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { decodeHltProbe } from '../../../qa/hlt/probe';
import { readHltProbeHistory, recordHltProbe } from '../../../qa/hlt/probe-record';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'xln-probe-'));
  roots.push(dir);
  const env = { XLN_HLT_DURATION_S: '2', XLN_HLT_USERS: '1000' };
  const store = (code: number | null, startedAt = 1_000) => recordHltProbe(dir, code, startedAt, env, dir);
  const read = (code: number | null) => store(code).record;
  const write = (value: unknown) => writeFileSync(join(dir, 'hlt-rust-h1-live.json'), safeStringify(value));
  const log = [0, 0, 500, 10_000, 10_000].map((matchedSwaps, second) =>
    '[H1] ' + safeStringify({ sampledAtUnixMicros: second * 1_000_000, matchedSwaps, resolvingSwapOffers: 0,
      raw: 'excluded-from-record' }));
  writeFileSync(join(dir, 'server.log'), log.join('\n') + '\n[H1] {"truncated"');
  return { dir, store, read, write };
}

const before = { height: 2, sampledAtUnixMicros: 1_000_000, matchedSwaps: 0, orderbookTradeCount: 0,
  resolvingSwapOffers: 0, zeroFillSwapCancels: 0, queueRejections: 0 };
const receipt = {
  engine: 'rust', workload: 'same', diagnosticOnly: true, releaseEvidence: false, evidence: 'diagnostic',
  completionAuthority: 'committed_trade_count_and_bilateral_account_heads',
  users: 1_000, workers: 8, offerBatchMs: 0, offeredWindowMs: 2_000, submittedSwapOrders: 20_000,
  processedSwapOrders: 20_000, matchedEconomicSwaps: 10_000, matchedElapsedMs: 1_950, fullySettledElapsedMs: 2_080,
  swapOperationLedger: { accepted: 20_000, accounts: 1_000 }, bilateralHeads: { accounts: 1_000, runtimeHeight: 10 },
  metricsBefore: before, metrics: { ...before, height: 10, sampledAtUnixMicros: 3_000_000, lastMatchedAtUnixMicros: 2_950_000,
    matchedSwaps: 10_000, orderbookTradeCount: 10_000, pendingBatches: 0, activeShards: 0, outboxFailures: 0,
    outboxRowsPending: 0, entityTxsPending: 0 },
  postReadbackSample: { height: 10, sampledAtUnixMicros: 4_000_000 },
  laneQuiescence: { runtimes: 1_000, openHubPeers: 1_000, pendingRuntimeWork: 0, accountMempoolTxs: 0, pendingAccountFrames: 0 },
  environment: { provenance: { gitSha: 'a'.repeat(40), gitDirtyFiles: 0, raw: 'excluded-from-record' } },
};

test('probe history publishes only the verified projection and the economic sample window', () => {
  const { write, store } = fixture();
  write(receipt);
  const { path } = store(0);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const text = readFileSync(path, 'utf8');
  expect(text).not.toContain('excluded-from-record');
  const record = decodeHltProbe(JSON.parse(text));
  expect(record.revision).toBe(receipt.environment.provenance.gitSha);
  expect(record.result).toEqual({ kind: 'completed', accounts: 1_000, settled: 10_000, matchedMs: 1_950, settledMs: 2_080 });
  expect(record.samples.map(s => [s.ms, s.matched])).toEqual([[0, 0], [1_000, 500], [2_000, 10_000]]);
});

test('only a verified receipt can supply a missing final hub sample', () => {
  const { dir, write, read } = fixture();
  write(receipt);
  writeFileSync(join(dir, 'hlt-probe-baseline.json'), safeStringify({ start: 1_000_000, initial: 0 }));
  writeFileSync(join(dir, 'server.log'), '[H1] ' + safeStringify(before));
  expect(read(0).samples.at(-1)).toEqual({ ms: 2_000, matched: 10_000, resolving: 0 });
  expect(read(1).samples).toEqual([{ ms: 0, matched: 0, resolving: 0 }]);
});

test('only a known clean checkout can attribute a run to its Git revision', () => {
  const { write, read } = fixture();
  for (const gitDirtyFiles of [8, -1, undefined, null, '0']) {
    write({ ...receipt, environment: { provenance: { ...receipt.environment.provenance, gitDirtyFiles } } });
    const record = read(0);
    expect(record.result.kind).toBe('completed');
    expect(record.revision).toBe('unknown');
  }
});

test('playback aligns with admission even when the baseline poll was early', () => {
  const { dir, write, read } = fixture();
  const metrics = { ...receipt.metrics, sampledAtUnixMicros: 3_165_000, lastMatchedAtUnixMicros: 3_130_000 };
  write({ ...receipt, metrics });
  writeFileSync(join(dir, 'server.log'), [
    before, { ...before, sampledAtUnixMicros: 1_100_000 },
    { ...before, sampledAtUnixMicros: 2_000_000, matchedSwaps: 500 }, metrics,
  ].map(sample => '[H1] ' + safeStringify(sample)).join('\n'));
  const record = read(0);
  expect(record.result).toMatchObject({ kind: 'completed', matchedMs: 1_950, settledMs: 2_080 });
  expect(record.samples.map(s => [s.ms, s.matched])).toEqual([[0, 0], [820, 500], [1_985, 10_000]]);
});

test('zero process exit cannot certify stale readback, missing accounts or a mismatched ledger', () => {
  const { write, read } = fixture();
  for (const change of [
    { metrics: { ...receipt.metrics, lastMatchedAtUnixMicros: receipt.metrics.sampledAtUnixMicros + 1 } },
    { metrics: { ...receipt.metrics, lastMatchedAtUnixMicros: before.sampledAtUnixMicros } },
    { postReadbackSample: receipt.metrics }, { bilateralHeads: { ...receipt.bilateralHeads, accounts: 999 } },
    { swapOperationLedger: { ...receipt.swapOperationLedger, accepted: 19_999 } },
  ]) {
    write({ ...receipt, ...change });
    expect(read(0).result).toEqual({ kind: 'failed', reason: 'invalid-receipt' });
  }
});

test('failed child retains observed matches but only reports exhaustion from the worker profile', () => {
  const { dir, read, write } = fixture();
  write(receipt);
  expect(read(null).result).toEqual({ kind: 'failed', reason: 'incomplete' });
  const host = join(dir, 'prod-mesh', 'load-lanes', 'host-0000');
  writeFileSync(join(dir, 'hlt-probe-baseline.json'), safeStringify({ start: 1_000_000, initial: 0 }));
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'daemon.log'), 'HLT_BOUNDED_SAME_PROFILE {"oldestAtRejectionMs":2024}\n');
  const record = read(1);
  expect(record.result).toEqual({ kind: 'failed', reason: 'window-full' });
  expect(record.samples[0]).toEqual({ ms: 0, matched: 0, resolving: 0 });
  expect(record.samples[1]?.matched).toBe(500);
});

test('history is newest first and ignores unrelated files and uncommitted writes', () => {
  const { dir, store } = fixture();
  expect(readHltProbeHistory(dir)).toEqual([]);
  const { path } = store(1, 900);
  writeFileSync(path + '.tmp', 'partial');
  writeFileSync(join(dirname(path), 'unrelated.json'), '{}');
  store(1, 1_000);
  expect(readHltProbeHistory(dir).map(r => r.startedAt)).toEqual([1_000, 900]);
  writeFileSync(path, '{');
  let skipped = 0;
  expect(readHltProbeHistory(dir, () => { skipped++; }).map(r => r.startedAt)).toEqual([1_000]);
  expect(skipped).toBe(1);
});

test('a failed probe excludes earlier trades and preserves the final sample when downsampling', () => {
  const { dir, read } = fixture();
  writeFileSync(join(dir, 'hlt-probe-baseline.json'), safeStringify({ start: 1_000_000, initial: 200 }));
  writeFileSync(join(dir, 'server.log'), Array.from({ length: 202 }, (_, i) =>
    '[H1] ' + safeStringify({ sampledAtUnixMicros: 900_000 + i * 100_000, matchedSwaps: 199 + i,
      resolvingSwapOffers: 0 })).join('\n'));
  const record = read(1);
  expect(record.samples).toHaveLength(128);
  expect(record.samples[0]).toEqual({ ms: 0, matched: 0, resolving: 0 });
  expect(record.samples.at(-1)).toEqual({ ms: 20_000, matched: 200, resolving: 0 });
});
