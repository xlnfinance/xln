/**
 * Pure aggregation for production swap-load evidence.
 * Counters are cumulative and monotonic, so retries or replay cannot inflate
 * completed economic swaps without being detected as malformed evidence.
 */

import {
  PRODUCTION_SWAP_LOAD_LATENCY_BUCKETS_MS,
  type ProductionSwapLoadConfig,
  type ProductionSwapLoadObservation,
} from './schema';

import type { BilateralHeads } from './rust/rust-h1-bilateral';
import type { LoadSustainedReport } from './boundary/worker-boundary';
import { isProductionEquivalentHltEnvironment } from './boundary/environment-manifest';

/** Optional same-J live threshold. Never inferred from submitted orders or matcher speed. */
export const readSettledSwapTarget = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error('HLT_SETTLED_SWAP_TARGET_INVALID');
  }
  return Number(raw);
};

type SettledSwapRun = Pick<LoadSustainedReport,
  'engine' | 'configuredUsers' | 'configuredRounds' | 'cadenceMs' | 'environment' |
  'walBytesBefore' | 'walBytesAfter' | 'durableBefore' | 'durableAfter' |
  'tradeCountAfter' | 'tradeCountBefore' | 'fullySettledElapsedMs'>;

type NativeSwapHead = Readonly<{ height: number; postStateHash: string }>;
type NativeSettledSwapRun = Omit<SettledSwapRun, 'engine' | 'durableBefore' | 'durableAfter'> & Readonly<{
  engine: 'rust';
  durableBefore: NativeSwapHead;
  durableAfter: NativeSwapHead;
  bilateralHeads: BilateralHeads;
}>;

const nonzeroDigest = (hash: string | undefined | null): boolean =>
  typeof hash === 'string' && /^0x[0-9a-f]{64}$/.test(hash) && !/^0x0{64}$/.test(hash);

/** Run after strict ledger, bilateral head, queue and trade-delta validation. */
export const assertSettledSwapTarget = (
  report: SettledSwapRun | NativeSettledSwapRun,
  target: number,
  userHosts: readonly (number | undefined)[],
): void => {
  const hosts = new Map<number, number>();
  for (const pid of userHosts) {
    if (!pid) throw new Error('HLT_SETTLED_SWAP_HOST_MISSING');
    hosts.set(pid, (hosts.get(pid) ?? 0) + 1);
  }
  const windowMs = report.configuredRounds * report.cadenceMs;
  const completed = report.tradeCountAfter - report.tradeCountBefore;
  if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(report.fullySettledElapsedMs) ||
      report.fullySettledElapsedMs <= 0 || report.configuredUsers < 1_000 || windowMs !== 20_000 ||
      userHosts.length !== report.configuredUsers || [...hosts.values()].some(count => count !== 200) ||
      completed < 1_000) throw new Error('HLT_SETTLED_SWAP_POPULATION_INVALID');
  if (report.engine === 'rust') {
    const source = report.environment.provenance;
    if (!('bilateralHeads' in report) || !nonzeroDigest(source?.rustBinarySha256) ||
        source?.gitDirtyFiles !== 0 || !/^[0-9a-f]{40}$/.test(source.gitSha) ||
        report.bilateralHeads.accounts !== report.configuredUsers ||
        report.bilateralHeads.firstRuntimeHeight < report.durableAfter.height ||
        report.bilateralHeads.runtimeHeight < report.bilateralHeads.firstRuntimeHeight ||
        !nonzeroDigest(report.bilateralHeads.headsHash) || !nonzeroDigest(report.bilateralHeads.accountsRoot) ||
        !nonzeroDigest(report.bilateralHeads.runtimeFrameHash) || !nonzeroDigest(report.durableBefore.postStateHash) ||
        !nonzeroDigest(report.durableAfter.postStateHash) ||
        report.durableBefore.postStateHash === report.durableAfter.postStateHash) {
      throw new Error('HLT_RUST_SETTLED_SWAP_EVIDENCE_INVALID');
    }
  } else if (report.engine !== 'ts' || report.durableAfter.canonicalStateHash === report.durableBefore.canonicalStateHash) {
    throw new Error('HLT_SETTLED_SWAP_DURABILITY_UNPROVEN');
  }
  if (!isProductionEquivalentHltEnvironment(report.environment) ||
      !report.environment.provenance?.standLockToken || report.walBytesAfter <= report.walBytesBefore ||
      report.durableAfter.height <= report.durableBefore.height) {
    throw new Error('HLT_SETTLED_SWAP_DURABILITY_UNPROVEN');
  }
  const elapsed = Math.max(windowMs, report.fullySettledElapsedMs);
  if (elapsed > windowMs + 5_000) throw new Error(`HLT_SETTLED_SWAP_DRAIN_EXCEEDED:${elapsed}`);
  if (BigInt(completed) * 1_000n < BigInt(target) * BigInt(elapsed)) {
    throw new Error(`HLT_SETTLED_SWAP_BELOW_TARGET:completed=${completed}:elapsedMs=${elapsed}:target=${target}`);
  }
};

export const HLT_W4_TPS_POLICY = Object.freeze({
  ts: Object.freeze({ releaseFloor: 700, performanceTarget: 2_000 }),
  rust: Object.freeze({ releaseFloor: 5_000, performanceTarget: 8_000 }),
});

export const assertHltW4ReleaseTpsFloor = (options: Readonly<{
  engine: 'ts' | 'rust';
  accountWorkers: number | 'unknown';
  productionEquivalent: boolean;
  deliveredTps: number;
}>): void => {
  if (!options.productionEquivalent || options.accountWorkers !== 4) return;
  const floor = HLT_W4_TPS_POLICY[options.engine].releaseFloor;
  if (options.deliveredTps < floor) {
    throw new Error(
      `HLT_W4_RELEASE_TPS_REGRESSION:engine=${options.engine}:` +
      `actual=${options.deliveredTps.toFixed(1)}:floor=${floor}`,
    );
  }
};

/** The five-second drain starts at the offered-window end, never after settlement. */
export const assertHltPaymentDrainWindow = (offeredWindowMs: number, drainCompleteElapsedMs: number): void => {
  if (!Number.isSafeInteger(offeredWindowMs) || offeredWindowMs <= 0 ||
      !Number.isSafeInteger(drainCompleteElapsedMs) || drainCompleteElapsedMs < 0) {
    throw new Error('HLT_PAYMENT_DRAIN_TIMING_INVALID');
  }
  if (drainCompleteElapsedMs > offeredWindowMs + 5_000) {
    throw new Error(`HLT_PAYMENT_DRAIN_EXCEEDED:elapsedMs=${drainCompleteElapsedMs}:deadlineMs=${offeredWindowMs + 5_000}`);
  }
};

export type ProductionSwapLoadStepResult = Readonly<{
  offeredRate: number;
  completedTps: number;
  offered: number;
  completed: number;
  rejected: number;
  duplicates: number;
  lost: number;
  latencyMs: Readonly<{ p50: number; p95: number; p99: number }>;
  queueSlopePerSecond: number;
  rssGrowthBytesPerSecond: number;
  averageCpuCores: number;
  peakRssBytes: number;
  peakRamBps: number;
  diskGrowthBytes: number;
  startHeight: number;
  endHeight: number;
  startRoot: string;
  endRoot: string;
  stagesMs: Readonly<Record<string, number>>;
  status: 'green' | 'warning' | 'hard-stop';
}>;

const delta = (end: number, start: number, code: string): number => {
  const value = end - start;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${code}:${start}:${end}`);
  return value;
};

const mergeLatencyHistograms = (
  observations: readonly ProductionSwapLoadObservation[],
): number[] => observations.reduce<number[]>(
  (totals, observation) =>
    totals.map((count, index) => count + observation.latencyHistogram[index]!),
  Array.from({ length: PRODUCTION_SWAP_LOAD_LATENCY_BUCKETS_MS.length }, () => 0),
);

const histogramPercentile = (histogram: readonly number[], ratio: number): number => {
  const total = histogram.reduce((sum, count) => sum + count, 0);
  if (total === 0) return 0;
  const target = Math.ceil(total * ratio);
  let cumulative = 0;
  for (let index = 0; index < histogram.length; index += 1) {
    cumulative += histogram[index]!;
    if (cumulative >= target) return PRODUCTION_SWAP_LOAD_LATENCY_BUCKETS_MS[index]!;
  }
  throw new Error('PRODUCTION_SWAP_LOAD_LATENCY_HISTOGRAM_INVALID');
};

const perSecond = (change: number, elapsedMs: number): number =>
  Math.round(((change / elapsedMs) * 1000) * 1_000) / 1_000;

const mergeStages = (observations: readonly ProductionSwapLoadObservation[]): Readonly<Record<string, number>> => {
  const totals: Record<string, number> = {};
  for (const observation of observations) {
    for (const [stage, elapsedMs] of Object.entries(observation.stagesMs)) {
      totals[stage] = (totals[stage] ?? 0) + elapsedMs;
    }
  }
  return totals;
};

const assertMonotonic = (observations: readonly ProductionSwapLoadObservation[]): void => {
  const fields = [
    'atMs', 'offeredTotal', 'completedTotal', 'rejectedTotal', 'duplicateTotal',
    'lostTotal', 'runtimeHeight', 'cpuUserMicros', 'cpuSystemMicros',
  ] as const;
  for (let index = 1; index < observations.length; index += 1) {
    const previous = observations[index - 1]!;
    const current = observations[index]!;
    for (const field of fields) {
      if (current[field] < previous[field]) throw new Error(`PRODUCTION_SWAP_LOAD_COUNTER_REGRESSION:${field}:index=${index}`);
    }
  }
};

export const summarizeProductionSwapLoadStep = (
  config: ProductionSwapLoadConfig,
  offeredRate: number,
  totalRamBytes: number,
  observations: readonly ProductionSwapLoadObservation[],
): ProductionSwapLoadStepResult => {
  if (observations.length < 2) throw new Error('PRODUCTION_SWAP_LOAD_OBSERVATIONS_INSUFFICIENT');
  if (!Number.isSafeInteger(totalRamBytes) || totalRamBytes <= 0) throw new Error('PRODUCTION_SWAP_LOAD_TOTAL_RAM_INVALID');
  assertMonotonic(observations);
  const first = observations[0]!;
  const last = observations.at(-1)!;
  const elapsedMs = last.atMs - first.atMs;
  if (elapsedMs <= 0) throw new Error('PRODUCTION_SWAP_LOAD_ELAPSED_INVALID');
  const offered = delta(last.offeredTotal, first.offeredTotal, 'PRODUCTION_SWAP_LOAD_OFFERED_REGRESSION');
  const completed = delta(last.completedTotal, first.completedTotal, 'PRODUCTION_SWAP_LOAD_COMPLETED_REGRESSION');
  const rejected = delta(last.rejectedTotal, first.rejectedTotal, 'PRODUCTION_SWAP_LOAD_REJECTED_REGRESSION');
  const duplicates = delta(last.duplicateTotal, first.duplicateTotal, 'PRODUCTION_SWAP_LOAD_DUPLICATE_REGRESSION');
  const lost = delta(last.lostTotal, first.lostTotal, 'PRODUCTION_SWAP_LOAD_LOST_REGRESSION');
  const diskGrowthBytes = delta(last.diskBytes, first.diskBytes, 'PRODUCTION_SWAP_LOAD_DISK_REGRESSION');
  const cpuMicros = delta(
    last.cpuUserMicros + last.cpuSystemMicros,
    first.cpuUserMicros + first.cpuSystemMicros,
    'PRODUCTION_SWAP_LOAD_CPU_REGRESSION',
  );
  const peakRssBytes = Math.max(...observations.map(observation => observation.rssBytes));
  const peakRamBps = Math.ceil((peakRssBytes * 10_000) / totalRamBytes);
  const status = peakRamBps >= config.hardRamBps || duplicates > 0 || lost > 0
    ? 'hard-stop'
    : peakRamBps >= config.warningRamBps || rejected > 0
      ? 'warning'
      : 'green';
  const latencyHistogram = mergeLatencyHistograms(observations);
  return {
    offeredRate,
    completedTps: perSecond(completed, elapsedMs),
    offered,
    completed,
    rejected,
    duplicates,
    lost,
    latencyMs: {
      p50: histogramPercentile(latencyHistogram, 0.5),
      p95: histogramPercentile(latencyHistogram, 0.95),
      p99: histogramPercentile(latencyHistogram, 0.99),
    },
    queueSlopePerSecond: perSecond(last.queueDepth - first.queueDepth, elapsedMs),
    rssGrowthBytesPerSecond: perSecond(last.rssBytes - first.rssBytes, elapsedMs),
    averageCpuCores: Math.round((cpuMicros / (elapsedMs * 1_000)) * 1_000) / 1_000,
    peakRssBytes,
    peakRamBps,
    diskGrowthBytes,
    startHeight: first.runtimeHeight,
    endHeight: last.runtimeHeight,
    startRoot: first.canonicalStateHash,
    endRoot: last.canonicalStateHash,
    stagesMs: mergeStages(observations),
    status,
  };
};

export const assertExactCrashRecovery = (
  before: Pick<ProductionSwapLoadObservation, 'runtimeHeight' | 'canonicalStateHash'>,
  after: Pick<ProductionSwapLoadObservation, 'runtimeHeight' | 'canonicalStateHash'>,
): void => {
  if (before.runtimeHeight !== after.runtimeHeight || before.canonicalStateHash !== after.canonicalStateHash) {
    throw new Error(
      `PRODUCTION_SWAP_LOAD_CRASH_ROOT_MISMATCH:` +
      `before=${before.runtimeHeight}:${before.canonicalStateHash}:` +
      `after=${after.runtimeHeight}:${after.canonicalStateHash}`,
    );
  }
};
