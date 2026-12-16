import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertFreshRustReconnect, assertRustReconnectReport, decodeRustReconnectMarker,
} from '../../../../scripts/operations/hlt/rust/rust-h1-reconnect';
import { safeStringify } from '../../../../protocol/serialization';

const hash = (byte: string) => `0x${byte.repeat(32)}`;
const marker = { users: 1_000, headsHash: hash('ab') };
const beforeReconnect = {
  sampledAtUnixMicros: 10_000, height: 232, openSessions: 1,
  outboxRowsPending: 3_275, outboxTargetsPending: 1_000, outboxBytesPending: 123_456,
  pendingBatches: 0, activeShards: 0, entityTxsPending: 0, resolvingSwapOffers: 0,
  queueRejections: 0, outboxFailures: 0, rejectedSessions: 0,
  totalEnvelopesPublished: 2, totalOutputsPublished: 4, totalAccountInputs: 0, acceptedPayments: 0, completedPayments: 0,
  paybookOpen: 0, orderbookTradeCount: 10_000, matchedSwaps: 0, zeroFillSwapCancels: 0,
};
const afterReconnect = {
  ...beforeReconnect, sampledAtUnixMicros: 20_000, height: 235, openSessions: 1_001,
  outboxRowsPending: 0, outboxTargetsPending: 0, outboxBytesPending: 0,
  totalEnvelopesPublished: 1_002, totalOutputsPublished: 3_279, totalAccountInputs: 400,
};
const report = {
  ...marker, beforeReconnect, afterReconnect,
  bilateralHeads: {
    accounts: 1_000, pages: 4, firstRuntimeHeight: 233, runtimeHeight: 234,
    runtimeFrameHash: hash('02'), accountsRoot: hash('03'), headsHash: marker.headsHash,
  },
  swapOperationLedger: { accounts: 1_000, hosts: 40, accepted: 20_000, repeatedObservations: 19, offersHash: hash('04') },
  laneQuiescence: { runtimes: 1_000, openHubPeers: 1_000, pendingRuntimeWork: 0, pendingAccountFrames: 0, accountMempoolTxs: 0 },
};

test('restart marker must identify the entire original population and exact bilateral digest', () => {
  expect(decodeRustReconnectMarker(marker, marker.users, marker.headsHash)).toEqual(marker);
  for (const invalid of [
    null, {}, { users: marker.users }, { ...marker, extra: true }, { ...marker, headsHash: hash('cd') },
    { ...marker, users: 999 }, { ...marker, users: '1000' }, { ...marker, headsHash: marker.headsHash.toUpperCase() },
  ]) expect(() => decodeRustReconnectMarker(invalid, marker.users, marker.headsHash)).toThrow();
  expect(() => decodeRustReconnectMarker({ ...marker, headsHash: hash('00') }, marker.users)).toThrow();
});

test('an old marker at any stage prevents a new handshake', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hlt-rust-reconnect-'));
  try {
    assertFreshRustReconnect(dir);
    for (const stage of ['users-detached', 'hub-restored', 'reconnected']) {
      const path = join(dir, `hlt-rust-${stage}.json`);
      writeFileSync(path, safeStringify(marker));
      expect(() => assertFreshRustReconnect(dir)).toThrow('STALE');
      rmSync(path);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('reconnected peers may consume many restored rows in fewer envelopes without new trades', () => {
  assertRustReconnectReport(report, marker);
  const idle = { ...afterReconnect, sampledAtUnixMicros: 9_000, openSessions: 1, height: 232 };
  assertRustReconnectReport({ ...report, beforeReconnect: idle }, marker);
  for (const change of [
    { openSessions: 1_000 }, { totalEnvelopesPublished: 2 }, { sampledAtUnixMicros: 10_000 }, { height: 233 },
    { totalOutputsPublished: 3_278 }, { totalAccountInputs: '400' }, { openSessions: undefined },
  ]) {
    expect(() => assertRustReconnectReport({ ...report, afterReconnect: { ...afterReconnect, ...change } }, marker))
      .toThrow();
  }
});

test('replayed inputs must not cause economic effects, leave any pending output or hide a transport failure', () => {
  for (const key of [
    'pendingBatches', 'entityTxsPending', 'activeShards', 'resolvingSwapOffers',
    'outboxRowsPending', 'outboxTargetsPending', 'outboxBytesPending', 'outboxFailures', 'queueRejections',
    'rejectedSessions', 'acceptedPayments', 'completedPayments', 'paybookOpen', 'matchedSwaps', 'zeroFillSwapCancels',
    'orderbookTradeCount',
  ]) {
    expect(() => assertRustReconnectReport({ ...report, afterReconnect: { ...afterReconnect, [key]: 1 } }, marker))
      .toThrow('DRAIN');
  }
  expect(() => assertRustReconnectReport({
    ...report, beforeReconnect: { ...beforeReconnect, outboxFailures: 1_001 },
  }, marker)).toThrow('DRAIN');
  assertRustReconnectReport({
    ...report, beforeReconnect: { ...beforeReconnect, outboxFailures: 1_000 },
  }, marker);
  expect(() => assertRustReconnectReport({
    ...report, beforeReconnect: { ...beforeReconnect, outboxFailures: 1, outboxTargetsPending: 0 },
  }, marker)).toThrow('DRAIN');
});

test('every original user needs a fresh matching head, a live socket and empty queues', () => {
  for (const change of [
    { runtimes: 999 }, { openHubPeers: 999 }, { pendingRuntimeWork: 1 }, { pendingAccountFrames: 1 },
    { accountMempoolTxs: 1 },
  ]) {
    expect(() => assertRustReconnectReport({
      ...report, laneQuiescence: { ...report.laneQuiescence, ...change },
    }, marker)).toThrow('LANES');
  }
  for (const change of [
    { accounts: 999 }, { headsHash: hash('11') }, { firstRuntimeHeight: 231 }, { runtimeHeight: 232 },
  ]) {
    expect(() => assertRustReconnectReport({
      ...report, bilateralHeads: { ...report.bilateralHeads, ...change },
    }, marker)).toThrow();
  }
  expect(() => assertRustReconnectReport({ ...report, swapOperationLedger: undefined }, marker)).toThrow();
});
