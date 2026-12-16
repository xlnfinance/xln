/** Keep the original sovereign users alive across a native H1 replacement. */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys,
} from '../../../../protocol/boundary-validation';
import { safeStringify } from '../../../../protocol/serialization';
import { stopLanePopulationP2P, waitForLaneQuiescence, type LaneRuntime } from '../lanes/lane-runtimes';
import { readSameSwapOperationLedger, type SameSwapOperationLedger } from '../lanes/worker-same-ledger';
import type { SettlementAccountPair } from '../settlement-reader';
import { attachRustH1, type RustH1Handle, type RustH1Metrics } from './rust-h1';
import { readRustBilateralHeads, type BilateralHeads } from './rust-h1-bilateral';
import {
  connectRustH1, rustH1SessionPopulationIntact, rustMixedOpenOffersMatch,
  rustSampleAfterReadback, waitForRustH1Metrics,
} from './rust-h1-settlement';

export type RustReconnectMarker = Readonly<{ users: number; headsHash: string }>;
const detached = 'hlt-rust-users-detached.json';
const restored = 'hlt-rust-hub-restored.json';
const reconnected = 'hlt-rust-reconnected.json';
const code = 'HLT_RUST_RECONNECT';

const digest = (value: unknown): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value) || /^0x0{64}$/.test(value)) {
    throw new Error(`${code}_HASH`);
  }
  return value;
};

export const decodeRustReconnectMarker = (
  raw: unknown, expectedUsers: number, expectedHeadsHash?: string,
): RustReconnectMarker => {
  const row = requireBoundaryRecord(raw, code);
  requireExactBoundaryKeys(row, ['users', 'headsHash'], [], code);
  const users = requireBoundaryInteger(row['users'], code, 1);
  const headsHash = digest(row['headsHash']);
  if (users !== expectedUsers || (expectedHeadsHash !== undefined && headsHash !== expectedHeadsHash)) {
    throw new Error(`${code}_MARKER_MISMATCH`);
  }
  return { users, headsHash };
};

export const assertFreshRustReconnect = (workDir: string): void => {
  for (const name of [detached, restored, reconnected]) {
    if (existsSync(join(workDir, name))) throw new Error(`${code}_STALE:${name}`);
  }
};

const publish = (path: string, value: unknown): void => {
  if (existsSync(path)) throw new Error(`${code}_STALE:${path}`);
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, safeStringify(value), { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
};

const awaitRestore = async (workDir: string, expected: RustReconnectMarker): Promise<void> => {
  assertFreshRustReconnect(workDir);
  publish(join(workDir, detached), expected);
  const path = join(workDir, restored);
  const deadline = performance.now() + 90_000;
  while (performance.now() < deadline) {
    if (existsSync(path)) {
      decodeRustReconnectMarker(JSON.parse(readFileSync(path, 'utf8')), expected.users, expected.headsHash);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`${code}_RESTORE_TIMEOUT`);
};

const failures = ['queueRejections', 'rejectedSessions'] as const;
// DirectOutboxPublisher::backlog.failures is a gauge of current retry
// targets. A stopped peer can have one retained error, cleared on publish.
const retryGauge = 'outboxFailures';
const pending = [
  'pendingBatches', 'activeShards', 'entityTxsPending', 'outboxRowsPending', 'outboxBytesPending',
  'outboxTargetsPending', 'resolvingSwapOffers', retryGauge,
] as const;
const economic = [
  'acceptedPayments', 'completedPayments', 'paybookOpen', 'orderbookTradeCount', 'matchedSwaps', 'zeroFillSwapCancels',
] as const;
const fields = [
  'height', 'sampledAtUnixMicros', 'openSessions', 'totalEnvelopesPublished', 'totalOutputsPublished', 'totalAccountInputs',
  ...failures, ...pending, ...economic,
] as const;
const sample = (metrics: RustH1Metrics) => Object.fromEntries(fields.map(key => [key, metrics[key]]));

const numericRecord = (raw: unknown, names: readonly string[]) => {
  const row = requireBoundaryRecord(raw, code);
  requireExactBoundaryKeys(row, names, [], code);
  for (const key of names) requireBoundaryInteger(row[key], `${code}_${key}`);
  return row;
};

const assertDrain = (first: unknown, last: unknown, users: number, heads: Record<string, unknown>): void => {
  const before = numericRecord(first, fields);
  const after = numericRecord(last, fields);
  const count = (row: Record<string, unknown>, name: string) => requireBoundaryInteger(row[name], code);
  if (failures.some(key => before[key] !== 0 || after[key] !== 0) || pending.some(key => after[key] !== 0) ||
      count(before, retryGauge) > count(before, 'outboxTargetsPending') ||
      count(before, 'outboxTargetsPending') > Math.min(users, count(before, 'outboxRowsPending')) ||
      economic.some(key => before[key] !== after[key]) ||
      count(after, 'openSessions') < count(before, 'openSessions') + users ||
      count(after, 'sampledAtUnixMicros') <= count(before, 'sampledAtUnixMicros') ||
      count(heads, 'firstRuntimeHeight') < count(before, 'height') ||
      count(after, 'height') < count(heads, 'runtimeHeight') ||
      count(after, 'totalAccountInputs') < count(before, 'totalAccountInputs') ||
      count(after, 'totalOutputsPublished') - count(before, 'totalOutputsPublished') < count(before, 'outboxRowsPending') ||
      count(after, 'totalEnvelopesPublished') < count(before, 'totalEnvelopesPublished') ||
      (before['outboxRowsPending'] !== 0 && before['totalEnvelopesPublished'] === after['totalEnvelopesPublished'])) {
    throw new Error(`${code}_DRAIN`);
  }
};

export const assertRustReconnectReport = (raw: unknown, expected: RustReconnectMarker): void => {
  const row = requireBoundaryRecord(raw, code);
  requireExactBoundaryKeys(row, [
    'users', 'headsHash', 'bilateralHeads', 'swapOperationLedger', 'laneQuiescence', 'beforeReconnect', 'afterReconnect',
  ], [], code);
  const { users, headsHash } = decodeRustReconnectMarker(
    { users: row['users'], headsHash: row['headsHash'] }, expected.users, expected.headsHash,
  );
  const lanes = numericRecord(row['laneQuiescence'], [
    'runtimes', 'openHubPeers', 'pendingRuntimeWork', 'pendingAccountFrames', 'accountMempoolTxs',
  ]);
  if (lanes['runtimes'] !== users || lanes['openHubPeers'] !== users || lanes['pendingRuntimeWork'] !== 0 ||
      lanes['pendingAccountFrames'] !== 0 || lanes['accountMempoolTxs'] !== 0) throw new Error(`${code}_LANES`);
  const heads = requireBoundaryRecord(row['bilateralHeads'], code);
  requireExactBoundaryKeys(heads, [
    'accounts', 'pages', 'firstRuntimeHeight', 'runtimeHeight', 'runtimeFrameHash', 'accountsRoot', 'headsHash',
  ], [], code);
  digest(heads['runtimeFrameHash']);
  digest(heads['accountsRoot']);
  const firstHeight = requireBoundaryInteger(heads['firstRuntimeHeight'], code, 1);
  requireBoundaryInteger(heads['runtimeHeight'], code, firstHeight);
  requireBoundaryInteger(heads['pages'], code, 1);
  if (heads['accounts'] !== users || heads['headsHash'] !== headsHash) throw new Error(`${code}_HEADS`);
  const ledger = requireBoundaryRecord(row['swapOperationLedger'], code);
  requireExactBoundaryKeys(ledger, ['accounts', 'hosts', 'accepted', 'repeatedObservations', 'offersHash'], [], code);
  if (ledger['accounts'] !== users) throw new Error(`${code}_LEDGER`);
  requireBoundaryInteger(ledger['hosts'], code, 1);
  requireBoundaryInteger(ledger['accepted'], code, users);
  requireBoundaryInteger(ledger['repeatedObservations'], code);
  digest(ledger['offersHash']);
  assertDrain(row['beforeReconnect'], row['afterReconnect'], users, heads);
};

type Restart = Readonly<{
  workDir: string;
  portBase: number;
  rust: RustH1Handle;
  lanes: readonly LaneRuntime[];
  pairs: readonly SettlementAccountPair[];
  rounds: number;
  heads: BilateralHeads;
  ledger: SameSwapOperationLedger;
  live: RustH1Metrics;
}>;

const assertIdentity = (rust: RustH1Handle, old: RustH1Handle): void => {
  if (rust.ready.runtimeId !== old.ready.runtimeId || rust.ready.entityId !== old.ready.entityId ||
      rust.ready.signerId !== old.ready.signerId) throw new Error(`${code}_IDENTITY`);
};

const readBeforeReconnect = async (options: Restart): Promise<RustH1Metrics> => {
  const probe = await attachRustH1(options.rust.apiBaseUrl);
  try {
    assertIdentity(probe, options.rust);
    const after = (Date.now() + 1) * 1_000;
    return await waitForRustH1Metrics(probe, metrics =>
      metrics.sampledAtUnixMicros >= after && metrics.height >= options.heads.runtimeHeight,
    `${code}_BEFORE`);
  } finally {
    await probe.stop();
  }
};

const verifyDrain = async (options: Restart, rust: RustH1Handle, before: RustH1Metrics) => {
  const { lanes, pairs, rounds, heads, ledger, live } = options;
  const hubEntityId = rust.ready.entityId;
  const open = new Set(live.openSwapOfferIds);
  const idle = (metrics: RustH1Metrics) => {
    if (failures.some(key => metrics[key] !== 0) || economic.some(key => metrics[key] !== before[key])) {
      throw new Error(`${code}_REPLAY_EFFECT:${safeStringify(sample(metrics))}`);
    }
    return rustH1SessionPopulationIntact(metrics.openSessions, live.openSessions, lanes.length) &&
      pending.every(key => metrics[key] === 0) && rustMixedOpenOffersMatch(metrics, open);
  };
  const drained = await waitForRustH1Metrics(rust, idle, `${code}_OUTBOX`);
  await waitForLaneQuiescence(lanes, rust.ready.runtimeId);
  const bilateralHeads = await readRustBilateralHeads(rust, lanes, drained.height);
  if (bilateralHeads.headsHash !== heads.headsHash) throw new Error(`${code}_HEADS`);
  const swapOperationLedger = await readSameSwapOperationLedger({
    lanes, pairs, rounds, hubEntityId, expectedSubmittedOffers: ledger.accepted,
  });
  if (swapOperationLedger.offersHash !== ledger.offersHash || swapOperationLedger.hosts !== ledger.hosts ||
      swapOperationLedger.repeatedObservations < ledger.repeatedObservations) throw new Error(`${code}_LEDGER`);
  const laneQuiescence = await waitForLaneQuiescence(lanes, rust.ready.runtimeId);
  const readbackUnixMs = Date.now();
  const confirmed = await waitForRustH1Metrics(rust, metrics =>
    rustSampleAfterReadback(metrics, drained, readbackUnixMs, bilateralHeads.runtimeHeight) && idle(metrics),
  `${code}_AFTER`);
  return { bilateralHeads, swapOperationLedger, laneQuiescence,
    beforeReconnect: sample(before), afterReconnect: sample(confirmed) };
};

export const reconnectRustSameUsers = async (options: Restart): Promise<void> => {
  const { rust, portBase, lanes, workDir, heads } = options;
  const marker = { users: lanes.length, headsHash: heads.headsHash };
  await stopLanePopulationP2P(lanes);
  await rust.stop();
  await awaitRestore(workDir, marker);
  const before = await readBeforeReconnect(options);
  const replacement = await connectRustH1({
    portBase, lanes, expectedRuntimeId: rust.ready.runtimeId, expectedEntityId: rust.ready.entityId,
  });
  try {
    assertIdentity(replacement, rust);
    const report = { ...marker, ...await verifyDrain(options, replacement, before) };
    assertRustReconnectReport(report, marker);
    publish(join(workDir, reconnected), report);
  } finally {
    await replacement.stop();
  }
};
