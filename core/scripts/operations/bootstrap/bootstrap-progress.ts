export type CausalProgressState = {
  signature: string;
  lastProgressAtMs: number;
};

export type MmHealthProbeFailureDecision = {
  action: 'continue' | 'fatal';
  msSinceProgress: number;
};

const requireTimestamp = (value: number, code: string): number => {
  if (!Number.isFinite(value) || value < 0) throw new Error(code);
  return value;
};

export const trackCausalProgress = (
  previous: CausalProgressState | null,
  signature: string,
  nowMs: number,
): CausalProgressState => {
  const now = requireTimestamp(nowMs, 'CAUSAL_PROGRESS_NOW_INVALID');
  if (signature.length === 0) throw new Error('CAUSAL_PROGRESS_SIGNATURE_EMPTY');
  if (previous === null) return { signature, lastProgressAtMs: now };
  if (now < previous.lastProgressAtMs) throw new Error('CAUSAL_PROGRESS_CLOCK_REGRESSION');
  if (previous.signature === signature) return previous;
  return { signature, lastProgressAtMs: now };
};

export const evaluateMmHealthProbeFailure = ({
  nowMs,
  lastProgressAtMs,
  noProgressFatalMs,
}: {
  nowMs: number;
  lastProgressAtMs: number;
  noProgressFatalMs: number;
}): MmHealthProbeFailureDecision => {
  const now = requireTimestamp(nowMs, 'MM_HEALTH_PROBE_NOW_INVALID');
  const lastProgress = requireTimestamp(lastProgressAtMs, 'MM_HEALTH_PROBE_PROGRESS_AT_INVALID');
  if (!Number.isFinite(noProgressFatalMs) || noProgressFatalMs <= 0) {
    throw new Error('MM_HEALTH_PROBE_FATAL_WINDOW_INVALID');
  }
  if (now < lastProgress) throw new Error('MM_HEALTH_PROBE_CLOCK_REGRESSION');
  const msSinceProgress = now - lastProgress;
  return {
    action: msSinceProgress >= noProgressFatalMs ? 'fatal' : 'continue',
    msSinceProgress,
  };
};

type StallDepthRow = { depthReady?: boolean; offers?: number; blockers?: unknown[] };

// Only these measurements may enter the short CI annotation. The debug response also
// contains account identifiers and queued inputs, which the operator can inspect locally.
export type MarketMakerStallInfo = {
  startupPhase?: string;
  runtimeBacklog?: {
    processing?: boolean;
    runtimeTxs?: number;
    entityInputs?: number;
    inFlightEntityInputs?: number;
    jInputs?: number;
  };
  liveWork?: { height?: number; inbox?: number; outputs?: number; outbox?: number; jurisdictionMempool?: number };
};

export const formatMarketMakerStall = (
  market: {
    startupPhase?: string | null;
    hubs?: StallDepthRow[];
    expectedOffersPerHub?: number;
    cross?: { expectedRoutes?: number; routes?: StallDepthRow[] };
  } | undefined,
  live: MarketMakerStallInfo | null,
): string => {
  const count = (value: unknown): string =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '?';
  const phaseName = (phase: unknown): string => {
    if (typeof phase !== 'string') return '?';
    if (phase.startsWith('import-jurisdiction-')) return 'import-jurisdiction-secondary';
    if (phase.startsWith('import-replica-')) return 'import-replica-secondary';
    return /^(boot|runtime-ready|import-jurisdiction|import-replica|token-catalog|j-catchup|bootstrap-(same-chain|cross|degraded)|offers-ready)$/.test(phase)
      ? phase : '?';
  };
  const same = market?.hubs;
  const cross = market?.cross;
  const depth = (rows: StallDepthRow[] | undefined): string => count(rows?.filter(row => row.depthReady === true).length);
  const offers = same?.slice(0, 3).map(row => count(row.offers)).join(',') || '?';
  const firstBlocker = [...(same ?? []), ...(cross?.routes ?? [])].flatMap(row => row.blockers ?? [])[0];
  const reason = firstBlocker && typeof firstBlocker === 'object' && 'reason' in firstBlocker ? firstBlocker.reason : undefined;
  let blocker = same && cross?.routes ? '-' : '?';
  if (firstBlocker !== undefined) {
    blocker = typeof reason === 'string' && /^(missing-account|inactive-account|height-zero|pending-frame|mempool)$/.test(reason)
      ? reason : '?';
  }
  const status = `mmPhase=${phaseName(market?.startupPhase)} ` +
    `cachedSameDepth=${depth(same)}/${count(same?.length)} cachedCrossDepth=${depth(cross?.routes)}/${count(cross?.expectedRoutes)} ` +
    `sameOffers=${offers}/${count(market?.expectedOffersPerHub)} firstBlocker=${blocker}`;
  if (!live) return `${status} liveWork=unavailable`;
  const backlog = live.runtimeBacklog;
  const work = live.liveWork;
  const writer = typeof backlog?.processing === 'boolean' ? Number(backlog.processing) : '?';
  return `${status} livePhase=${phaseName(live.startupPhase)} height=${count(work?.height)} writer=${writer} runtimeTx=${count(backlog?.runtimeTxs)} ` +
    `entityIn=${count(backlog?.entityInputs)} inFlight=${count(backlog?.inFlightEntityInputs)} jIn=${count(backlog?.jInputs)} ` +
    `inbox=${count(work?.inbox)} outputs=${count(work?.outputs)} outbox=${count(work?.outbox)} jMempool=${count(work?.jurisdictionMempool)}`;
};
