/** Native Rust H1 settlement authority for the real HLT. */

import { safeStringify } from "../../../../protocol/serialization";
import { parseProfile } from "../../../../entity/profile";
import { decodeMarketSnapshotPayload } from "../../../../node/network/relay/market/wire";
import type { LoadBookSnapshot } from "../boundary/worker-book-boundary";
import type { HubSettlementCounters, LoadIdentity } from "../boundary/worker-boundary";
import type { PaymentSettlementSample } from "../boundary/worker-payment-boundary";
import {
  configureLanePopulationP2P,
  readLaneQuiescence,
  waitForLaneHostReadiness,
  waitForLaneQuiescence,
  type LaneQuiescence,
  type LaneRuntime,
} from "../lanes/lane-runtimes";
import { provisionParallelLoadTraderAccounts } from "../lanes/worker-lanes";
import type { SameLoadNativeAuthority } from "../workload/worker-same-lanes";
import { readRustBilateralHeads, type BilateralHeads } from "./rust-h1-bilateral";
import {
  attachRustH1,
  diffRustH1EconomicMetrics,
  fetchNativeJson,
  type RustH1Handle,
  type RustH1EconomicPhaseMetrics,
  type RustH1Metrics,
} from "./rust-h1";

/** Preserve every baseline production session while proving all load users fit inside it. */
export const rustH1SessionPopulationIntact = (
  current: number,
  baseline: number,
  loadUsers: number,
): boolean => current === baseline && current >= loadUsers;

/** Wait for telemetry to observe every newly connected load Runtime exactly once. */
export const rustH1SessionPopulationReady = (
  current: number,
  existing: number,
  loadUsers: number,
): boolean => current === existing + loadUsers;

export const rustPaymentSettlementComplete = (options: Readonly<{
  metrics: RustH1Metrics;
  expectedPayments: number;
  baselineOpenSessions: number;
  loadUsers: number;
}>): boolean => {
  const { metrics } = options;
  return metrics.acceptedPayments === options.expectedPayments &&
    metrics.completedPayments === options.expectedPayments &&
    metrics.paybookOpen === 0 &&
    metrics.pendingBatches === 0 &&
    metrics.activeShards === 0 &&
    metrics.entityTxsPending === 0 &&
    metrics.outboxTargetsPending === 0 &&
    metrics.outboxRowsPending === 0 &&
    metrics.outboxBytesPending === 0 &&
    rustH1SessionPopulationIntact(
      metrics.openSessions,
      options.baselineOpenSessions,
      options.loadUsers,
    );
};

export const waitForRustH1Metrics = async (
  rust: RustH1Handle,
  predicate: (metrics: RustH1Metrics) => boolean,
  code: string,
): Promise<RustH1Metrics> => {
  const deadline = Date.now() + 5_000;
  while (Date.now() <= deadline) {
    const metrics = rust.metrics();
    if (metrics && predicate(metrics)) return metrics;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`${code}:${safeStringify(rust.metrics())}:${rust.errorTail()}`);
};

/**
 * One native population adapter shared by the pure same-chain and mixed HLTs.
 * It only connects sovereign Runtimes and admits canonical EntityInputs; swap
 * planning and matching remain solely in prepareParallelSameLoad and H1.
 */
export const createRustSameLoadNativeAuthority = (options: Readonly<{
  portBase: number;
  hubIdentity: LoadIdentity;
  requireRust: () => RustH1Handle;
  replaceRust: (rust: RustH1Handle) => void;
  observeExistingOpenSessions: (count: number) => void;
}>): SameLoadNativeAuthority => ({
  provisionPopulation: async (runtimes, receiveWindows, faucetAmounts) => {
    const current = options.requireRust();
    const expectedRuntimeId = current.ready.runtimeId;
    const existingMetrics = await waitForRustH1Metrics(
      current,
      () => true,
      'HLT_RUST_PRE_POPULATION_METRICS_MISSING',
    );
    options.observeExistingOpenSessions(existingMetrics.openSessions);
    await current.stop();
    const connected = await connectRustH1({
      portBase: options.portBase,
      lanes: runtimes,
      expectedRuntimeId,
      expectedEntityId: options.hubIdentity.entityId,
    });
    options.replaceRust(connected);
    await provisionParallelLoadTraderAccounts({
      hubIdentity: options.hubIdentity,
      runtimes,
      receiveWindows,
      faucetBatchUsers: 500,
      ...(faucetAmounts === undefined ? {} : { faucetAmounts }),
      commitHubInput: async (commandId, input) => {
        if (input.runtimeTxs.length !== 0) {
          throw new Error(`HLT_RUST_LOCAL_RUNTIME_TXS_FORBIDDEN:${commandId}`);
        }
        await options.requireRust().submitLocalEntityInputs(commandId, input.entityInputs);
      },
    });
  },
  readTradeCheckpoint: async () => {
    const metrics = await waitForRustH1Metrics(
      options.requireRust(),
      () => true,
      'HLT_RUST_SETUP_METRICS_MISSING',
    );
    return {
      tradeCount: metrics.orderbookTradeCount,
      matchedSwaps: metrics.matchedSwaps,
    };
  },
});

/** Read the same bounded market projection used by TS clients, directly from native H1. */
export const readRustH1LoadBook = async (options: Readonly<{
  portBase: number;
  entityId: string;
  pairId: string;
}>): Promise<LoadBookSnapshot> => {
  const apiBase = `http://127.0.0.1:${String(options.portBase + 10)}`;
  const query = new URLSearchParams({
    hubEntityId: options.entityId,
    pair: options.pairId,
    depth: '100',
  });
  const raw = await fetchNativeJson(`${apiBase}/api/market/snapshots?${query.toString()}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('HLT_RUST_H1_MARKET_RESPONSE_INVALID');
  }
  const rows = (raw as Record<string, unknown>)['snapshots'];
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error(`HLT_RUST_H1_MARKET_SNAPSHOT_CARDINALITY:${Array.isArray(rows) ? rows.length : -1}`);
  }
  const snapshot = decodeMarketSnapshotPayload(rows[0]);
  if (snapshot.hubEntityId !== options.entityId || snapshot.pairId !== options.pairId) {
    throw new Error(`HLT_RUST_H1_MARKET_IDENTITY:${snapshot.hubEntityId}:${snapshot.pairId}`);
  }
  if (snapshot.asks.length === 0) throw new Error('PRODUCTION_SWAP_LOAD_MM_ASK_MISSING');
  const asks = snapshot.asks.map(level => ({
    priceTicks: BigInt(level.price),
    qtyLots: BigInt(level.size),
  }));
  const visibleOrders = (levels: typeof snapshot.asks): number => levels.reduce(
    (sum, level) => sum + (level.orderCount ?? level.orderIds?.length ?? 0),
    0,
  );
  return {
    tradeCount: snapshot.tradeCount,
    bestBidPriceTicks: snapshot.bids[0] ? BigInt(snapshot.bids[0].price) : null,
    bestAskPriceTicks: asks[0]!.priceTicks,
    executableAskPriceTicks: asks.map(level => level.priceTicks),
    executableAsks: asks,
    visibleBidOrders: visibleOrders(snapshot.bids),
    visibleAskOrders: visibleOrders(snapshot.asks),
  };
};

export const decodeNativeProfileResponse = (payload: unknown, entityId: string) => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("HLT_RUST_H1_PROFILE_RESPONSE_INVALID");
  }
  const bundle = payload as Record<string, unknown>;
  if (
    bundle["ok"] !== true || bundle["found"] !== true ||
    String(bundle["entityId"] || "").toLowerCase() !== entityId.toLowerCase() ||
    !Array.isArray(bundle["peers"])
  ) throw new Error(`HLT_RUST_H1_PROFILE_NOT_FOUND:${entityId}:${safeStringify(payload)}`);
  return parseProfile(bundle["profile"]);
};

const fetchNativeProfile = async (apiBase: string, entityId: string) => {
  const response = await fetch(
    `${apiBase}/api/gossip/profile?entityId=${encodeURIComponent(entityId)}`,
  );
  const payload: unknown = await response.json();
  if (!response.ok) {
    throw new Error(`HLT_RUST_H1_PROFILE_REJECTED:${response.status}:${safeStringify(payload)}`);
  }
  return decodeNativeProfileResponse(payload, entityId);
};

/** Connect load lanes to the already-running canonical native H1. */
export const connectRustH1 = async (options: Readonly<{
  portBase: number;
  lanes: readonly LaneRuntime[];
  expectedRuntimeId: string;
  expectedEntityId: string;
}>): Promise<RustH1Handle> => {
  const apiBase = `http://127.0.0.1:${String(options.portBase + 10)}`;
  const rust = await attachRustH1(apiBase);
  if (rust.ready.runtimeId !== options.expectedRuntimeId.toLowerCase()) {
    await rust.stop();
    throw new Error(
      `HLT_RUST_H1_RUNTIME_ID_DRIFT:${options.expectedRuntimeId}:${rust.ready.runtimeId}`,
    );
  }
  const profile = await fetchNativeProfile(apiBase, options.expectedEntityId);
  // Limit simultaneous handshakes across all hosts. A burst of 400 can lose
  // initial connections on a cold listener even if every wallet reconnects.
  // All users are online before the timed window starts.
  const handshakeBatchSize = 100;
  const deadline = Date.now() + Math.max(20_000, Math.ceil(options.lanes.length / 500) * 4_000);
  try {
    for (let start = 0; start < options.lanes.length; start += handshakeBatchSize) {
      const batch = options.lanes.slice(start, start + handshakeBatchSize);
      await configureLanePopulationP2P(batch, { announceProfiles: true });
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('HLT_RUST_CONNECT_TIMEOUT');
      await waitForLaneHostReadiness(batch, options.expectedEntityId, rust.ready.runtimeId, remaining, profile);
    }
  } catch (error) {
    await rust.stop();
    throw error;
  }
  return rust;
};

export type RustPaymentSettlement = Readonly<{
  counters: HubSettlementCounters;
  hubIngressElapsedMs: number;
  deliveredElapsedMs: number;
  settlementSamples: readonly PaymentSettlementSample[];
  metrics: RustH1Metrics;
  economicPhaseMetrics: RustH1EconomicPhaseMetrics;
  laneQuiescence: LaneQuiescence;
}>;

export type RustMixedSettlement = Readonly<{
  metrics: RustH1Metrics;
  economicPhaseMetrics: RustH1EconomicPhaseMetrics;
  laneQuiescence: LaneQuiescence;
  hubIngressElapsedMs: number;
  deliveredElapsedMs: number;
  matchedElapsedMs: number;
  fullySettledElapsedMs: number;
}>;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export const waitForRustPaymentSettlement = async (options: Readonly<{
  rust: RustH1Handle;
  lanes: readonly LaneRuntime[];
  expectedPayments: number;
  economicStartedAt: number;
  metricsBefore: RustH1Metrics;
}>): Promise<RustPaymentSettlement> => {
  const deadline = Date.now() + 20_000;
  const economicStartedAtUnixMicros = Math.floor(
    (performance.timeOrigin + options.economicStartedAt) * 1_000,
  );
  const nativeElapsedMs = (finishedAtUnixMicros: number, field: string): number => {
    if (finishedAtUnixMicros < economicStartedAtUnixMicros) {
      throw new Error(
        `HLT_RUST_PAYMENT_TIMESTAMP_INVALID:${field}:` +
        `started=${economicStartedAtUnixMicros}:finished=${finishedAtUnixMicros}`,
      );
    }
    return Math.max(1, Math.ceil((finishedAtUnixMicros - economicStartedAtUnixMicros) / 1_000));
  };
  const samples: PaymentSettlementSample[] = [];
  let previous = '';
  while (Date.now() <= deadline) {
    const metrics = options.rust.metrics();
    if (metrics) {
      if (metrics.acceptedPayments > options.expectedPayments || metrics.completedPayments > options.expectedPayments) {
        throw new Error(`HLT_RUST_PAYMENT_COUNT_OVERFLOW:${safeStringify(metrics)}`);
      }
      if (metrics.queueRejections > 0 || metrics.outboxFailures > 0) {
        throw new Error(`HLT_RUST_PAYMENT_TRANSPORT_REJECTED:${safeStringify(metrics)}`);
      }
      const fingerprint = `${metrics.height}:${metrics.acceptedPayments}:${metrics.completedPayments}:${metrics.paybookOpen}`;
      if (fingerprint !== previous && (metrics.acceptedPayments > 0 || metrics.completedPayments > 0)) {
        previous = fingerprint;
        const acceptedElapsedMs = metrics.acceptedPayments > 0
          ? nativeElapsedMs(metrics.lastAcceptedAtUnixMicros, 'lastAcceptedAtUnixMicros')
          : 1;
        const completedElapsedMs = metrics.completedPayments > 0
          ? nativeElapsedMs(metrics.lastCompletedAtUnixMicros, 'lastCompletedAtUnixMicros')
          : 1;
        // Rust metrics are emitted periodically, but the sample timeline is
        // economic time. Pin the two authority milestones to their native
        // commit timestamps; using poll time here made a valid 1000/1000 run
        // fail its own report after the zero-loss gate had already passed.
        const elapsedMs = metrics.completedPayments === options.expectedPayments
          ? completedElapsedMs
          : metrics.acceptedPayments === options.expectedPayments
            ? acceptedElapsedMs
            : Math.max(acceptedElapsedMs, completedElapsedMs);
        samples.push({
          elapsedMs,
          runtimeHeight: metrics.height,
          acceptedPayments: metrics.acceptedPayments,
          completedPayments: metrics.completedPayments,
          paybookOpen: metrics.paybookOpen,
        });
      }
      // `openSessions` includes pre-existing production peers, not only load
      // users. The baseline is captured after the population connects, so the
      // exact count plus zero Runtime/Entity/Account queues is the drain gate.
      if (rustPaymentSettlementComplete({
        metrics,
        expectedPayments: options.expectedPayments,
        baselineOpenSessions: options.metricsBefore.openSessions,
        loadUsers: options.lanes.length,
      })) {
        const finalSample = samples.at(-1);
        if (!finalSample) throw new Error('HLT_RUST_PAYMENT_SAMPLE_MISSING');
        const laneQuiescence = await waitForLaneQuiescence(options.lanes, options.rust.ready.runtimeId, 5_000);
        return {
          counters: {
            height: metrics.height,
            paybookOpen: metrics.paybookOpen,
            paybookFeesEarned: BigInt(metrics.paybookFeesEarned),
            acceptedPayments: metrics.acceptedPayments,
            completedPayments: metrics.completedPayments,
            matchedSwaps: 0,
            metricsRuntimeHeight: metrics.height,
          },
          // Metrics emission is periodic. Native timestamps are captured in
          // the exact committed frame, so a 100 ms telemetry window cannot
          // turn a 100 ms economic phase into a fake 200 ms result.
          hubIngressElapsedMs: nativeElapsedMs(
            metrics.lastAcceptedAtUnixMicros,
            'lastAcceptedAtUnixMicros',
          ),
          deliveredElapsedMs: nativeElapsedMs(
            metrics.lastCompletedAtUnixMicros,
            'lastCompletedAtUnixMicros',
          ),
          settlementSamples: samples,
          metrics,
          economicPhaseMetrics: diffRustH1EconomicMetrics(options.metricsBefore, metrics),
          laneQuiescence,
        };
      }
    }
    await sleep(20);
  }
  throw new Error(`HLT_RUST_PAYMENT_NOT_DELIVERED:${safeStringify(options.rust.metrics())}`);
};

/** A queue ACK cannot prove cancellation; require the exact committed offer set. */
export const rustMixedOpenOffersMatch = (
  metrics: Pick<RustH1Metrics, 'openSwapOfferIdsTruncated' | 'openSwapOfferIds' | 'openSwapOffers' | 'openBookOrders'>,
  expected: ReadonlySet<string>,
): boolean => !metrics.openSwapOfferIdsTruncated &&
  metrics.openSwapOffers === expected.size && metrics.openBookOrders === expected.size &&
  metrics.openSwapOfferIds.length === expected.size &&
  new Set(metrics.openSwapOfferIds).size === expected.size &&
  metrics.openSwapOfferIds.every(id => expected.has(id));

type PostReadbackSample = Pick<RustH1Metrics, 'height' | 'sampledAtUnixMicros'>;

/** The native publisher samples on its existing cadence. A new HTTP response
 * can repeat an old snapshot. An idle H1 can legitimately retain its height. */
export const rustSampleAfterReadback = (
  sample: PostReadbackSample, previous: PostReadbackSample, readbackUnixMs: number, minimumHeight: number,
): boolean => sample.height >= minimumHeight && sample.height >= previous.height &&
  sample.sampledAtUnixMicros > previous.sampledAtUnixMicros &&
  sample.sampledAtUnixMicros >= (readbackUnixMs + 1) * 1_000;

// An open connection does not imply that the last funding proposal
// reached both account heads. Do not charge setup ACKs to the first trade.
export const rustSameBaselineIdle = (
  sample: RustH1Metrics, existing: number, users: number,
): boolean => {
  // These counters are cumulative. Waiting for another sample cannot repair startup.
  if (sample.rejectedSessions !== 0 || sample.queueRejections !== 0) {
    throw new Error(`HLT_RUST_STARTUP_REJECTED:sessions=${sample.rejectedSessions}:queue=${sample.queueRejections}`);
  }
  return rustH1SessionPopulationReady(sample.openSessions, existing, users) &&
    sample.pendingBatches === 0 && sample.activeShards === 0 && sample.entityTxsPending === 0 &&
    sample.outboxTargetsPending === 0 && sample.outboxRowsPending === 0 && sample.outboxBytesPending === 0 &&
    sample.outboxFailures === 0 && sample.resolvingSwapOffers === 0;
};

export const readRustSameBaseline = async (
  rust: RustH1Handle, lanes: readonly LaneRuntime[], existing: number | null,
) => {
  if (existing === null) throw new Error('HLT_RUST_SAME_SESSIONS_MISSING');
  await waitForLaneQuiescence(lanes, rust.ready.runtimeId, 5_000);
  const quiescentAt = Date.now();
  const idle = (sample: RustH1Metrics) => rustSameBaselineIdle(sample, existing, lanes.length);
  const first = await waitForRustH1Metrics(rust,
    sample => idle(sample) && sample.sampledAtUnixMicros >= (quiescentAt + 1) * 1_000,
    'HLT_RUST_SAME_METRICS_BASELINE_MISSING');
  const baselineHeads = await readRustBilateralHeads(rust, lanes, first.height);
  const readback = Date.now();
  const metricsBefore = await waitForRustH1Metrics(rust,
    sample => idle(sample) && rustSampleAfterReadback(sample, first, readback, baselineHeads.runtimeHeight),
    'HLT_RUST_SAME_METRICS_BASELINE_STALE');
  if (metricsBefore.totalAccountInputs !== first.totalAccountInputs ||
      metricsBefore.orderbookTradeCount !== first.orderbookTradeCount) {
    throw new Error('HLT_RUST_SAME_BASELINE_MOVED');
  }
  return { metricsBefore, baselineHeads };
};

/**
 * Rust-native mixed drain authority. Swap commands may terminate as matched,
 * rejected/cancelled, or resting; the caller proves that exact partition from
 * the per-offer RAM ledger after this function proves both sides are idle.
 */
export const waitForRustMixedSettlement = async (options: Readonly<{
  rust: RustH1Handle;
  lanes: readonly LaneRuntime[];
  expectedPayments: number;
  expectedMatchedSwaps: number;
  expectedOpenSwapOfferIds: ReadonlySet<string>;
  requireExpectedMatchedSwaps?: boolean;
  confirmBilateral?: true;
  economicStartedAt: number;
  metricsBefore: RustH1Metrics;
}>): Promise<RustMixedSettlement & { bilateralHeads?: BilateralHeads; postReadbackSample: PostReadbackSample }> => {
  // The owner explicitly grants one additional 20-second drain window for
  // the 5,000-user mixed authority run. This changes only the fail deadline;
  // TPS still uses the exact native commit timestamps below.
  const deadline = Date.now() + 40_000;
  const startedUnixMicros = Math.floor((performance.timeOrigin + options.economicStartedAt) * 1_000);
  const elapsed = (finishedUnixMicros: number, field: string): number => {
    if (finishedUnixMicros < startedUnixMicros) {
      throw new Error(`HLT_RUST_MIXED_TIMESTAMP_INVALID:${field}:${startedUnixMicros}:${finishedUnixMicros}`);
    }
    return Math.max(1, Math.ceil((finishedUnixMicros - startedUnixMicros) / 1_000));
  };
  while (Date.now() <= deadline) {
    const metrics = options.rust.metrics();
    if (metrics) {
      const accepted = metrics.acceptedPayments - options.metricsBefore.acceptedPayments;
      const completed = metrics.completedPayments - options.metricsBefore.completedPayments;
      const matched = metrics.matchedSwaps - options.metricsBefore.matchedSwaps;
      const trades = metrics.orderbookTradeCount - options.metricsBefore.orderbookTradeCount;
      if (
        accepted < 0 || completed < 0 || matched < 0 || trades < 0 ||
        accepted > options.expectedPayments || completed > options.expectedPayments ||
        matched > options.expectedMatchedSwaps || trades > options.expectedMatchedSwaps
      ) throw new Error(`HLT_RUST_MIXED_COUNT_OVERFLOW:${safeStringify(metrics)}`);
      if (metrics.queueRejections > options.metricsBefore.queueRejections || metrics.outboxFailures > 0) {
        throw new Error(`HLT_RUST_MIXED_TRANSPORT_REJECTED:${safeStringify(metrics)}`);
      }
      if (
        accepted === options.expectedPayments &&
        completed === options.expectedPayments &&
        (!options.requireExpectedMatchedSwaps || matched === options.expectedMatchedSwaps) &&
        matched === trades &&
        metrics.paybookOpen === options.metricsBefore.paybookOpen &&
        rustMixedOpenOffersMatch(metrics, options.expectedOpenSwapOfferIds) &&
        metrics.resolvingSwapOffers === options.metricsBefore.resolvingSwapOffers &&
        metrics.pendingBatches === 0 &&
        metrics.activeShards === 0 &&
        metrics.entityTxsPending === 0 &&
        metrics.outboxTargetsPending === 0 &&
        metrics.outboxRowsPending === 0 &&
        metrics.outboxBytesPending === 0 &&
        rustH1SessionPopulationIntact(
          metrics.openSessions,
          options.metricsBefore.openSessions,
          options.lanes.length,
        )
      ) {
        const laneQuiescence = await waitForLaneQuiescence(
          options.lanes,
          options.rust.ready.runtimeId,
          5_000,
        );
        const bilateralHeads = options.confirmBilateral
          ? await readRustBilateralHeads(options.rust, options.lanes, metrics.height)
          : undefined;
        // Include the actual drain and bilateral proof. A delayed telemetry
        // confirmation can invalidate this endpoint, never move it earlier.
        const drainedElapsedMs = Math.ceil(performance.now() - options.economicStartedAt);
        const readbackUnixMs = Date.now();
        const stable = await waitForRustH1Metrics(options.rust,
          sample => rustSampleAfterReadback(sample, metrics, readbackUnixMs, bilateralHeads?.runtimeHeight ?? metrics.height),
          'HLT_RUST_SETTLEMENT_STALE_SAMPLE');
        if (stable.queueRejections !== options.metricsBefore.queueRejections || stable.outboxFailures > 0 ||
            stable.rejectedSessions !== options.metricsBefore.rejectedSessions) {
          throw new Error(`HLT_RUST_MIXED_TRANSPORT_REJECTED:${safeStringify(stable)}`);
        }
        if (
          !rustMixedOpenOffersMatch(stable, options.expectedOpenSwapOfferIds) ||
          !rustH1SessionPopulationIntact(stable.openSessions, options.metricsBefore.openSessions, options.lanes.length) ||
          stable.acceptedPayments !== metrics.acceptedPayments || stable.completedPayments !== metrics.completedPayments ||
          stable.paybookOpen !== metrics.paybookOpen || stable.orderbookTradeCount !== metrics.orderbookTradeCount ||
          stable.outboxTargetsPending !== 0 ||
          stable.matchedSwaps !== metrics.matchedSwaps ||
          stable.zeroFillSwapCancels !== metrics.zeroFillSwapCancels ||
          stable.openSwapOffers !== metrics.openSwapOffers ||
          stable.resolvingSwapOffers !== metrics.resolvingSwapOffers ||
          stable.pendingBatches !== 0 || stable.activeShards !== 0 ||
          stable.entityTxsPending !== 0 || stable.outboxRowsPending !== 0 ||
          stable.outboxBytesPending !== 0
        ) continue;
        const matchedElapsedMs = elapsed(stable.lastMatchedAtUnixMicros, 'lastMatchedAtUnixMicros');
        const deliveredElapsedMs = options.expectedPayments === 0
          ? matchedElapsedMs
          : elapsed(stable.lastCompletedAtUnixMicros, 'lastCompletedAtUnixMicros');
        const endpoint = bilateralHeads ? metrics : stable;
        return {
          ...(bilateralHeads ? { bilateralHeads } : {}),
          postReadbackSample: { height: stable.height, sampledAtUnixMicros: stable.sampledAtUnixMicros },
          metrics: endpoint,
          economicPhaseMetrics: diffRustH1EconomicMetrics(options.metricsBefore, endpoint),
          laneQuiescence,
          hubIngressElapsedMs: options.expectedPayments === 0
            ? matchedElapsedMs
            : elapsed(stable.lastAcceptedAtUnixMicros, 'lastAcceptedAtUnixMicros'),
          deliveredElapsedMs,
          matchedElapsedMs,
          fullySettledElapsedMs: Math.max(
            deliveredElapsedMs,
            matchedElapsedMs,
            drainedElapsedMs,
          ),
        };
      }
    }
    await sleep(20);
  }
  const laneQuiescence = await readLaneQuiescence(options.lanes, options.rust.ready.runtimeId);
  throw new Error(`HLT_RUST_MIXED_NOT_SETTLED:${safeStringify({
    metrics: options.rust.metrics(),
    laneQuiescence,
  })}`);
};

/** Exact all-matched same-chain drain over the shared native economic gate. */
export const waitForRustSameSettlement = async (options: Readonly<{
  rust: RustH1Handle;
  lanes: readonly LaneRuntime[];
  expectedMatchedSwaps: number;
  economicStartedAt: number;
  metricsBefore: RustH1Metrics;
}>): Promise<RustMixedSettlement & Readonly<{ bilateralHeads: BilateralHeads; postReadbackSample: PostReadbackSample }>> => {
  const settlement = await waitForRustMixedSettlement({
    ...options,
    expectedPayments: 0,
    expectedOpenSwapOfferIds: new Set(options.metricsBefore.openSwapOfferIds),
    requireExpectedMatchedSwaps: true,
    confirmBilateral: true,
  });
  const matched = settlement.metrics.matchedSwaps - options.metricsBefore.matchedSwaps;
  const trades = settlement.metrics.orderbookTradeCount - options.metricsBefore.orderbookTradeCount;
  const zeroFillCancels = settlement.metrics.zeroFillSwapCancels - options.metricsBefore.zeroFillSwapCancels;
  if (
    matched !== options.expectedMatchedSwaps ||
    trades !== options.expectedMatchedSwaps ||
    zeroFillCancels !== 0 ||
    settlement.metrics.openSwapOffers !== options.metricsBefore.openSwapOffers ||
    settlement.metrics.resolvingSwapOffers !== options.metricsBefore.resolvingSwapOffers
  ) {
    throw new Error(`HLT_RUST_SAME_TERMINAL_PARTITION_INVALID:${safeStringify({
      expectedMatchedSwaps: options.expectedMatchedSwaps,
      matched,
      trades,
      zeroFillCancels,
      openSwapOffersBefore: options.metricsBefore.openSwapOffers,
      openSwapOffersAfter: settlement.metrics.openSwapOffers,
      resolvingSwapOffersBefore: options.metricsBefore.resolvingSwapOffers,
      resolvingSwapOffersAfter: settlement.metrics.resolvingSwapOffers,
    })}`);
  }
  if (!settlement.bilateralHeads) throw new Error('HLT_RUST_SAME_BILATERAL_MISSING');
  return { ...settlement, bilateralHeads: settlement.bilateralHeads };
};
