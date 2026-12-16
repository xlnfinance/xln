import { expect, test } from 'bun:test';

import { deriveEncryptionKeyPair, pubKeyToHex } from '../../../../protocol/crypto/p2p-crypto';
import { safeStringify } from '../../../../protocol/serialization';
import {
  decodeSovereignRuntimeSeeds,
  encodeSovereignRuntimeSeeds,
} from '../../../../scripts/operations/hlt/lanes/sovereign-runtime-sharding';
import {
  HLT_PROFILE_PLAN,
  assertHltLivePaymentCardinality,
  assertRustLiveMixedCardinality,
  classifyHltLivePaymentRun,
  classifyRustLiveSameRun,
  diffRustH1EconomicMetrics,
  isRustLiveMixedTpsAuthority,
  parseHltEngineSelection,
  parseMetricsLine,
  hltLivePaymentRateEvidence,
  rustLiveSameRateEvidence,
  summarizeRustH1WorkerExecution,
  type RustH1Metrics,
  type RustAccountPhaseMetric,
} from '../../../../scripts/operations/hlt/rust/rust-h1';
import {
  decodeNativeProfileResponse,
  rustH1SessionPopulationIntact,
  rustH1SessionPopulationReady,
  rustSameBaselineIdle,
  rustPaymentSettlementComplete,
  rustMixedOpenOffersMatch,
  rustSampleAfterReadback,
} from '../../../../scripts/operations/hlt/rust/rust-h1-settlement';
import { hltLanePortsPerSlot } from '../../../../scripts/operations/hlt/lanes/lane-port-capacity';
import { hltWorkloadFingerprint } from '../../../../scripts/operations/hlt/workload/workload-fingerprint';

const accountPhase = (
  kind: RustAccountPhaseMetric['kind'],
  value = 0,
): RustAccountPhaseMetric => ({
  kind,
  invocations: value,
  coordinatorWallMicros: value,
  coordinatorPreDispatchMicros: value,
  runLanesWallMicros: value,
  coordinatorPostJoinMicros: value,
  workerSamples: value,
  workerWorkSumMicros: value,
  workerCriticalPathMicros: value,
  workerPhaseSpanMicros: value,
  coordinatorDispatchJoinMicros: value,
  workerBarrierWaitSumMicros: value,
  coordinatorFoldMicros: value,
  touchedRows: value,
  touchedShards: value,
  workersWithWork: value,
  shardHandleClones: value,
  candidateBaseReads: value,
  continuationRounds: value,
  restartRounds: value,
});

const rustMetrics = (overrides: Partial<RustH1Metrics> = {}): RustH1Metrics => ({
  sampledAtUnixMicros: 1_000_000, windowMs: 100, height: 1, frames: 0, acceptedBatches: 0, acceptedEntityInputs: 0,
  pendingBatches: 0, pendingBatchesHighWater: 0, backpressureEvents: 0,
  backpressureWaitMicros: 0, backpressureWaitMaxMicros: 0,
  acceptedConnections: 0, authenticatedSessions: 0, rejectedSessions: 0,
  openSessions: 0, queueRejections: 0, outputsPublished: 0, outboxTargetsPending: 0,
  outboxRowsPending: 0, outboxBytesPending: 0, outboxFailures: 0, retainedWalBytes: 0,
  acceptedPayments: 0,
  completedPayments: 0, matchedSwaps: 0, zeroFillSwapCancels: 0, paybookOpen: 0,
  orderbookTradeCount: 0, openBookOrders: 0, openSwapOffers: 0, resolvingSwapOffers: 0,
  openSwapOfferIds: [], openSwapOfferIdsTruncated: false, lastSessionError: null,
  lastCompletedAtUnixMicros: 0, lastAcceptedAtUnixMicros: 0, lastMatchedAtUnixMicros: 0,
  postStateHash: `0x${'00'.repeat(32)}`, paybookFeesEarned: '0',
  applyMicros: 0, projectionMicros: 0, storageMicros: 0, publicationMicros: 0,
  totalFrames: 0, totalOutputsPublished: 0, totalEnvelopesPublished: 0,
  totalApplyMicros: 0, totalProjectionMicros: 0, totalStorageMicros: 0,
  totalPublicationMicros: 0, totalRuntimeEntityInputs: 0, totalAccountInputs: 0,
  runtimeEntityInputFrameBuckets: [0, 0, 0, 0, 0, 0, 0],
  totalCanonicalInputBytes: 0, totalEntityTxsSelected: 0, entityTxsPending: 0,
  totalProjectionInputMicros: 0,
  totalProjectionMachineMicros: 0, totalProjectionMetaMicros: 0,
  totalProjectionContextMicros: 0, totalProjectionCheckpointMicros: 0,
  totalProjectionEncodeMicros: 0,
  totalStoragePrepareValidateMicros: 0, totalStorageBatchBuildMicros: 0,
  totalStorageDbWriteSyncMicros: 0, totalStorageDirectorySyncMicros: 0,
  totalStoragePostCommitMicros: 0, totalBarrierWaitForPreviousCommitMicros: 0,
  totalCommitterBusyMicros: 0, totalCommitterIdleMicros: 0,
  accountCoordinatorWallMicros: 0,
  accountCoordinatorPreDispatchMicros: 0, accountRunLanesWallMicros: 0,
  accountCoordinatorPostJoinMicros: 0,
  accountCoordinatorFoldMicros: 0, accountWorkerWorkSumMicros: 0,
  accountWorkerWorkMaxMicros: 0, accountWorkerCriticalPathMicros: 0,
  accountWorkerPhaseSpanMicros: 0, accountCoordinatorDispatchJoinMicros: 0,
  accountWorkerBarrierWaitSumMicros: 0,
  accountWorkerBarrierWaitMaxMicros: 0, accountWorkersWithWork: 0,
  accountTouchedShards: 0, activeShards: 0, workerItems: [0, 0], workerNanos: [0, 0],
  workerFoldLeaves: [0, 0], workerFoldNanos: [0, 0],
  entityWorkerItems: [0, 0], entityWorkerNanos: [0, 0],
  accountPhaseMetrics: [
    accountPhase('inbound'),
    accountPhase('outboundReset'),
    accountPhase('outboundFailedHtlcFollowup'),
    accountPhase('outboundSettlementHankoAttach'),
  ],
  ...overrides,
});

test('engine selection defaults to ts/smoke and rejects unknown values', () => {
  expect(parseHltEngineSelection({})).toEqual({ engine: 'ts', profile: 'smoke' });
  expect(parseHltEngineSelection({ XLN_HLT_ENGINE: 'rust', XLN_HLT_PROFILE: 'heavy' }))
    .toEqual({ engine: 'rust', profile: 'heavy' });
  expect(() => parseHltEngineSelection({ XLN_HLT_ENGINE: 'shadow' }))
    .toThrow('HLT_ENGINE_INVALID:shadow');
  expect(() => parseHltEngineSelection({ XLN_HLT_PROFILE: 'mega' }))
    .toThrow('HLT_PROFILE_INVALID:mega');
});

test('mixed Rust drain retains baseline peers in addition to all load users', () => {
  expect(rustH1SessionPopulationReady(5_001, 1, 5_000)).toBe(true);
  expect(rustH1SessionPopulationReady(5_000, 1, 5_000)).toBe(false);
  expect(rustH1SessionPopulationIntact(5_001, 5_001, 5_000)).toBe(true);
  expect(rustH1SessionPopulationIntact(5_000, 5_001, 5_000)).toBe(false);
  expect(rustH1SessionPopulationIntact(5_001, 5_001, 5_002)).toBe(false);
});

test('Rust payment settlement fails closed while any authority queue remains', () => {
  const settled = rustMetrics({
    acceptedPayments: 20_000,
    completedPayments: 20_000,
    openSessions: 1_000,
  });
  const complete = (metrics: RustH1Metrics): boolean => rustPaymentSettlementComplete({
    metrics,
    expectedPayments: 20_000,
    baselineOpenSessions: 1_000,
    loadUsers: 1_000,
  });
  expect(complete(settled)).toBe(true);
  for (const field of ['pendingBatches', 'activeShards', 'entityTxsPending'] as const) {
    expect(complete({ ...settled, [field]: 1 })).toBe(false);
  }
});

test('native drain requires a new publisher sample after the full readback, even at idle height', () => {
  const previous = { height: 7, sampledAtUnixMicros: 1_000_000 };
  const fresh = { ...previous, sampledAtUnixMicros: 1_002_000 };
  const line = safeStringify({ status: 'metrics', ...rustMetrics(fresh) });
  expect(parseMetricsLine(line)).toMatchObject(fresh);
  expect(rustSampleAfterReadback({ ...previous }, previous, 1_001, 7)).toBe(false);
  expect(rustSampleAfterReadback({ ...fresh, sampledAtUnixMicros: 1_001_999 }, previous, 1_001, 7)).toBe(false);
  expect(rustSampleAfterReadback(fresh, previous, 1_001, 7)).toBe(true);
  expect(rustSampleAfterReadback(fresh, previous, 1_001, 8)).toBe(false);
  expect(rustSampleAfterReadback({ ...fresh, height: 8 }, previous, 1_001, 8)).toBe(true);
  for (const sampledAtUnixMicros of [undefined, null, '1000000', 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = safeStringify({ status: 'metrics', sampledAtUnixMicros });
    expect(() => parseMetricsLine(invalid)).toThrow('HLT_RUST_H1_METRIC_INVALID:sampledAtUnixMicros');
  }
});

test('profile plan encodes the canonical medium packing and heavy target', () => {
  expect(HLT_PROFILE_PLAN['medium']).toEqual({ users: 1_000, runtimesPerProcess: 200 });
  expect(HLT_PROFILE_PLAN['heavy'].users).toBe(10_000);
});

test('lane TCP namespace scales independently from Account shard cardinality', () => {
  expect(hltLanePortsPerSlot(4_096)).toBe(4_096);
  expect(hltLanePortsPerSlot(5_000)).toBe(8_192);
  expect(hltLanePortsPerSlot(10_000)).toBe(16_384);
  expect(() => hltLanePortsPerSlot(32_769)).toThrow('HLT_USERS_OUTSIDE_LANE_PORT_CAPACITY');
});

test('1,000 ephemeral Runtime seeds fit the private child pipe without JSON fan-out', () => {
  const seeds = Array.from({ length: 1_000 }, (_, index) =>
    index.toString(16).padStart(64, '0'),
  );
  const encoded = encodeSovereignRuntimeSeeds(seeds);
  expect(Buffer.byteLength(safeStringify({ authSeed: 'a'.repeat(64), laneSeedsBase64: encoded })))
    .toBeLessThan(64 * 1_024);
  expect(decodeSovereignRuntimeSeeds(encoded)).toEqual(seeds);
  expect(() => encodeSovereignRuntimeSeeds(['not-a-seed'])).toThrow('HLT_SOVEREIGN_HOST_LANE_SEED_INVALID:0');
  expect(() => decodeSovereignRuntimeSeeds(`${encoded.slice(0, -1)}!`))
    .toThrow('HLT_SOVEREIGN_HOST_LANE_SEEDS_INVALID');
});

test('live payment TPS authority rejects smoke-sized populations and rates', () => {
  expect(() => assertHltLivePaymentCardinality({ users: 999, payments: 20_000, offeredPerSecond: 1_000, durationSeconds: 20 }))
    .toThrow('HLT_LIVE_PAYMENT_CARDINALITY_TOO_SMALL');
  expect(() => assertHltLivePaymentCardinality({ users: 1_000, payments: 999, offeredPerSecond: 1_000, durationSeconds: 20 }))
    .toThrow('HLT_LIVE_PAYMENT_CARDINALITY_TOO_SMALL');
  expect(() => assertHltLivePaymentCardinality({ users: 1_000, payments: 19_980, offeredPerSecond: 999, durationSeconds: 20 }))
    .toThrow('HLT_LIVE_PAYMENT_CARDINALITY_TOO_SMALL');
  expect(() => assertHltLivePaymentCardinality({ users: 1_000, payments: 1_000, offeredPerSecond: 1_000, durationSeconds: 1 }))
    .toThrow('HLT_LIVE_PAYMENT_CARDINALITY_TOO_SMALL');
  expect(assertHltLivePaymentCardinality({ users: 1_000, payments: 20_000, offeredPerSecond: 1_000, durationSeconds: 20 }))
    .toBeUndefined();
});

test('live H1 permits smaller diagnostics but never exposes rate fields for them', () => {
  const smoke = { users: 1_000, payments: 5_000, offeredPerSecond: 1_000, durationSeconds: 5 };
  expect(classifyHltLivePaymentRun(smoke)).toBe('functional-smoke');
  expect(hltLivePaymentRateEvidence('functional-smoke', {
    offeredPerSecond: 1_000,
    deliveredPayments: 5_000,
    deliveredElapsedMs: 6_000,
  })).toEqual({});
  expect(classifyHltLivePaymentRun({ ...smoke, users: 999 })).toBe('functional-smoke');
  expect(classifyHltLivePaymentRun({
    users: 100,
    payments: 2_000,
    offeredPerSecond: 100,
    durationSeconds: 20,
  })).toBe('functional-smoke');
  expect(() => classifyHltLivePaymentRun({ ...smoke, durationSeconds: 4 }))
    .toThrow('HLT_LIVE_PAYMENT_COUNTS_INVALID');
  expect(classifyHltLivePaymentRun({
    users: 1_000,
    payments: 20_000,
    offeredPerSecond: 1_000,
    durationSeconds: 20,
  })).toBe('tps-authority');
  expect(hltLivePaymentRateEvidence('tps-authority', {
    offeredPerSecond: 1_000,
    deliveredPayments: 20_000,
    deliveredElapsedMs: 20_000,
  })).toEqual({ offeredPaymentRate: 1_000, deliveredTps: 1_000 });
});

test('Rust same-chain five-second smoke exposes counts but no rate fields', () => {
  const smoke = {
    users: 1_000,
    orders: 5_000,
    offeredOrdersPerSecond: 1_000,
    durationSeconds: 5,
  };
  expect(classifyRustLiveSameRun(smoke, 6_000)).toBe('functional-smoke');
  expect(rustLiveSameRateEvidence('functional-smoke', {
    offeredOrdersPerSecond: 1_000,
    matchedEconomicSwaps: 2_500,
    matchedElapsedMs: 5_500,
    fullySettledElapsedMs: 6_000,
  })).toEqual({});
  expect(() => classifyRustLiveSameRun({ ...smoke, users: 998, orders: 4_990 }, 6_000))
    .toThrow('HLT_RUST_SAME_CARDINALITY_INVALID');
  expect(classifyRustLiveSameRun({
    users: 1_000,
    orders: 20_000,
    offeredOrdersPerSecond: 1_000,
    durationSeconds: 20,
  }, 25_000)).toBe('tps-authority');
  expect(rustLiveSameRateEvidence('tps-authority', {
    offeredOrdersPerSecond: 1_000,
    matchedEconomicSwaps: 10_000,
    matchedElapsedMs: 20_000,
    fullySettledElapsedMs: 25_000,
  })).toEqual({ offeredOrderRate: 1_000, matchedTps: 500, fullySettledTps: 400 });
});

test('Rust same-chain late drains reject authority even when all pairs settled', () => {
  const counts = { users: 4_000, orders: 80_000, offeredOrdersPerSecond: 4_000, durationSeconds: 20 };
  expect(classifyRustLiveSameRun(counts, 25_000)).toBe('tps-authority');
  expect(() => classifyRustLiveSameRun(counts, Number.NaN)).toThrow('HLT_RUST_SAME_SETTLEMENT_TIME_INVALID');
  for (const fullySettledElapsedMs of [25_001, 37_768]) {
    const evidence = classifyRustLiveSameRun(counts, fullySettledElapsedMs);
    expect(evidence).toBe('drain-exceeded');
    expect(rustLiveSameRateEvidence(evidence, {
      offeredOrdersPerSecond: 4_000, matchedEconomicSwaps: 40_000, matchedElapsedMs: 20_000, fullySettledElapsedMs,
    })).toEqual({});
  }
});

test('Rust mixed authority forbids repeated operations per user', () => {
  expect(isRustLiveMixedTpsAuthority({ users: 10, ratePerUser: 1, durationSeconds: 1 })).toBe(false);
  expect(isRustLiveMixedTpsAuthority({ users: 5_000, ratePerUser: 1, durationSeconds: 20 })).toBe(true);
  expect(assertRustLiveMixedCardinality({ users: 5_000, ratePerUser: 1, durationSeconds: 20 }))
    .toBeUndefined();
  expect(() => assertRustLiveMixedCardinality({ users: 5_000, ratePerUser: 2, durationSeconds: 20 }))
    .toThrow('HLT_RUST_MIXED_CARDINALITY_INVALID');
  expect(() => assertRustLiveMixedCardinality({ users: 4_998, ratePerUser: 1, durationSeconds: 20 }))
    .toThrow('HLT_RUST_MIXED_CARDINALITY_INVALID');
  expect(() => assertRustLiveMixedCardinality({ users: 5_000, ratePerUser: 1, durationSeconds: 1 }))
    .toThrow('HLT_RUST_MIXED_CARDINALITY_INVALID');
});

test('Rust live telemetry isolates the economic phase and proves worker distribution', () => {
  const before = rustMetrics({
    totalFrames: 10, totalApplyMicros: 100, accountCoordinatorWallMicros: 50,
    totalRuntimeEntityInputs: 20, totalAccountInputs: 40, totalCanonicalInputBytes: 4_000,
    runtimeEntityInputFrameBuckets: [0, 1, 2, 3, 4, 0, 0],
    totalEntityTxsSelected: 60, entityTxsPending: 0, zeroFillSwapCancels: 3,
    accountWorkerWorkSumMicros: 40, accountTouchedShards: 8,
    workerItems: [100, 100], workerNanos: [1_000, 1_100],
    workerFoldLeaves: [10, 11], workerFoldNanos: [100, 110],
    entityWorkerItems: [20, 20], entityWorkerNanos: [200, 210],
    accountPhaseMetrics: [
      accountPhase('inbound', 1),
      accountPhase('outboundReset'),
      accountPhase('outboundFailedHtlcFollowup'),
      accountPhase('outboundSettlementHankoAttach'),
    ],
  });
  const after = rustMetrics({
    totalFrames: 14, totalOutputsPublished: 8, totalEnvelopesPublished: 4,
    totalApplyMicros: 260, totalProjectionMicros: 30, totalStorageMicros: 40,
    totalPublicationMicros: 20, accountCoordinatorWallMicros: 150,
    totalRuntimeEntityInputs: 28, totalAccountInputs: 56, totalCanonicalInputBytes: 5_600,
    runtimeEntityInputFrameBuckets: [0, 2, 3, 4, 5, 0, 0],
    totalEntityTxsSelected: 84, entityTxsPending: 0, zeroFillSwapCancels: 5,
    totalProjectionInputMicros: 2, totalProjectionMachineMicros: 3,
    totalProjectionMetaMicros: 4, totalProjectionContextMicros: 5,
    totalProjectionCheckpointMicros: 6, totalProjectionEncodeMicros: 10,
    totalStoragePrepareValidateMicros: 2, totalStorageBatchBuildMicros: 4,
    totalStorageDbWriteSyncMicros: 20, totalStorageDirectorySyncMicros: 8,
    totalStoragePostCommitMicros: 1, totalBarrierWaitForPreviousCommitMicros: 12,
    totalCommitterBusyMicros: 50, totalCommitterIdleMicros: 30,
    accountCoordinatorFoldMicros: 10, accountWorkerWorkSumMicros: 120,
    accountWorkerBarrierWaitSumMicros: 12, accountTouchedShards: 24,
    workerItems: [106, 105], workerNanos: [1_600, 1_650],
    workerFoldLeaves: [14, 16], workerFoldNanos: [160, 170],
    entityWorkerItems: [24, 23], entityWorkerNanos: [260, 255],
    accountPhaseMetrics: [
      accountPhase('inbound', 4),
      accountPhase('outboundReset', 2),
      accountPhase('outboundFailedHtlcFollowup', 1),
      accountPhase('outboundSettlementHankoAttach'),
    ],
  });
  const economic = diffRustH1EconomicMetrics(before, after);
  expect(economic).toEqual({
    frames: 4, outputsPublished: 8, envelopesPublished: 4,
    applyMicros: 160, projectionMicros: 30, storageMicros: 40, publicationMicros: 20,
    runtimeEntityInputs: 8, accountInputs: 16, canonicalInputBytes: 1_600,
    runtimeEntityInputFrameBuckets: [0, 1, 1, 1, 1, 0, 0],
    entityTxsSelected: 24, entityTxsPending: 0, zeroFillSwapCancels: 2,
    projectionInputMicros: 2, projectionMachineMicros: 3, projectionMetaMicros: 4,
    projectionContextMicros: 5, projectionCheckpointMicros: 6, projectionEncodeMicros: 10,
    storagePrepareValidateMicros: 2, storageBatchBuildMicros: 4,
    storageDbWriteSyncMicros: 20, storageDirectorySyncMicros: 8,
    storagePostCommitMicros: 1, barrierWaitForPreviousCommitMicros: 12,
    committerBusyMicros: 50, committerIdleMicros: 30,
    accountCoordinatorWallMicros: 100, accountCoordinatorPreDispatchMicros: 0,
    accountRunLanesWallMicros: 0, accountCoordinatorPostJoinMicros: 0,
    accountCoordinatorFoldMicros: 10,
    accountWorkerWorkSumMicros: 80, accountWorkerCriticalPathMicros: 0,
    accountWorkerPhaseSpanMicros: 0, accountCoordinatorDispatchJoinMicros: 0,
    accountWorkerBarrierWaitSumMicros: 12,
    accountTouchedShards: 16, workersWithWork: 2,
    workerItems: [6, 5], workerNanos: [600, 550],
    workerFoldLeaves: [4, 5], workerFoldNanos: [60, 60],
    entityWorkerItems: [4, 3], entityWorkerNanos: [60, 45],
    accountPhaseMetrics: [
      accountPhase('inbound', 3),
      accountPhase('outboundReset', 2),
      accountPhase('outboundFailedHtlcFollowup', 1),
      accountPhase('outboundSettlementHankoAttach'),
    ],
  });
  expect(() => diffRustH1EconomicMetrics(after, before))
    .toThrow('HLT_RUST_H1_WORKER_METRIC_REGRESSION');
  expect(summarizeRustH1WorkerExecution(economic, 2, 4)).toMatchObject({
    configuredWorkers: 2,
    activeAccountWorkers: 2,
    activeEntityWorkers: 2,
    frames: 4,
    framesPerMillionOperations: 1_000_000,
    accountInputsPerMillionOperations: 4_000_000,
    canonicalInputBytesPerOperation: 400,
    minWorkerItems: 5,
    maxWorkerItems: 6,
  });
  expect(() => summarizeRustH1WorkerExecution(economic, 3, 4))
    .toThrow('HLT_RUST_H1_WORKER_COVERAGE_CARDINALITY');
});

test('worker-count A/B requires one deterministic workload fingerprint', () => {
  const workload = { users: ['entity-a', 'entity-b'], rounds: 20, cadenceMs: 1_000 };
  const fingerprint = hltWorkloadFingerprint('payments', workload);
  expect(fingerprint).toMatch(/^0x[0-9a-f]{64}$/);
  expect(hltWorkloadFingerprint('payments', workload)).toBe(fingerprint);
  expect(hltWorkloadFingerprint('payments', { ...workload, rounds: 21 })).not.toBe(fingerprint);
});

/**
 * Byte-pinned TS<->Rust transport identity interop. The pinned public key is
 * asserted identically in rscore/crates/runtime/src/transport/tests.rs for
 * Rust `encryption_identity("transport-test-seed")`; any divergence in the
 * domain string, hash or clamping fails this test.
 */
test('transport encryption identity matches the pinned Rust vector', () => {
  const keyPair = deriveEncryptionKeyPair('transport-test-seed');
  expect(pubKeyToHex(keyPair.publicKey)).toBe(
    '0x953809ce01c5b3abacd9d9526a454e983aa2231c3e284e526cf433b82b5ddf7c',
  );
  expect(Buffer.from(keyPair.privateKey).toString('hex')).toBe(
    'b821ec130f8f2d23e5825cdb543b3e5a845ff262eefbea1b8f9becd74afe8c5c',
  );
});

test('native H1 profile client decodes the canonical profile bundle, never the wrapper as a profile', () => {
  const entityId = `0x${'11'.repeat(32)}`;
  const profile = {
    entityId,
    entityEncryptionPublicKey: `0x${'22'.repeat(32)}`,
    name: 'H1', avatar: '', bio: '', website: '', lastUpdated: 1,
    runtimeId: `0x${'33'.repeat(20)}`,
    runtimeEncPubKey: `0x${'44'.repeat(32)}`,
    publicAccounts: [], wsUrl: 'ws://127.0.0.1:22001', relays: [],
    metadata: { isHub: true, routingFeePPM: 1, baseFee: '0' },
    accounts: [],
  };
  expect(decodeNativeProfileResponse({
    ok: true, entityId, found: true, profile, peers: [],
  }, entityId)).toMatchObject({ entityId, name: 'H1', runtimeId: profile.runtimeId });
  expect(() => decodeNativeProfileResponse(profile, entityId))
    .toThrow('HLT_RUST_H1_PROFILE_NOT_FOUND');
});


test('Rust mixed cancellation waits for committed IDs and preserves baseline offers', () => {
  const baseline = new Set(['baseline-maker']);
  const resting = ['resting-ask', 'resting-bid'];
  const queued = rustMetrics({
    acceptedPayments: 50, completedPayments: 50, matchedSwaps: 20,
    openSwapOfferIds: [...baseline, ...resting], openSwapOffers: 3, openBookOrders: 3,
  });
  expect(rustMixedOpenOffersMatch(queued, new Set([...baseline, ...resting]))).toBe(true);
  expect(rustMixedOpenOffersMatch(queued, baseline)).toBe(false);
  const committed = { ...queued, openSwapOfferIds: [...baseline], openSwapOffers: 1, openBookOrders: 1 };
  expect(rustMixedOpenOffersMatch(committed, baseline)).toBe(true);
  expect(rustMixedOpenOffersMatch({ ...committed, openSwapOfferIds: ['other-offer'] }, baseline)).toBe(false);
  expect(rustMixedOpenOffersMatch({ ...committed, openSwapOfferIdsTruncated: true }, baseline)).toBe(false);
  expect(rustMixedOpenOffersMatch({ ...committed, openBookOrders: 2 }, baseline)).toBe(false);
  expect(rustMixedOpenOffersMatch({ ...queued, openSwapOfferIds: ['baseline-maker', 'resting-ask', 'resting-ask'] },
    new Set([...baseline, ...resting]))).toBe(false);
});

test('funding ACKs cannot leak past the Rust same-J baseline even with every peer online', () => {
  const ready = rustMetrics({ openSessions: 1001 });
  expect(rustSameBaselineIdle(ready, 1, 1000)).toBe(true);
  expect(rustSameBaselineIdle({ ...ready, activeShards: 880, outboxRowsPending: 500 }, 1, 1000)).toBe(false);
  for (const field of ['pendingBatches', 'activeShards', 'entityTxsPending', 'outboxTargetsPending',
    'outboxBytesPending', 'outboxRowsPending', 'outboxFailures', 'resolvingSwapOffers']) {
    expect(rustSameBaselineIdle({ ...ready, [field]: 1 }, 1, 1000)).toBe(false);
  }
});

test('Rust same-J immediately reports failed startup even after all sessions reconnect', () => {
  for (const counts of [{ rejectedSessions: 4, queueRejections: 0 }, { rejectedSessions: 0, queueRejections: 1 }]) {
    const connected = rustMetrics({ openSessions: 1201, ...counts });
    expect(() => rustSameBaselineIdle(connected, 1, 1200)).toThrow(
      `HLT_RUST_STARTUP_REJECTED:sessions=${counts.rejectedSessions}:queue=${counts.queueRejections}`,
    );
  }
});
