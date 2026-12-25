import { needsSigningBoundaries } from './watcher-replica';
import { BLOCKCHAIN } from '../../../../config/constants';
import type { EmptyRpcRange } from '../../../../types/jurisdiction-events';
import type { EntityReplica } from '../../../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../../../../runtime/types';
import { hasEmptyRpcCoverage, recordValidatorJHistory } from '../../../machine/local-history';

type ObserveJRangeTx = Extract<RuntimeTx, { type: 'observeJRange' }>;

// A carried page can share a WAL input with a later page that used different
// filters. Preserve only its own interval, clipped at finality and the overlap.
const pageCoverage = (
  carried: ObserveJRangeTx['data'] | undefined,
  data: ObserveJRangeTx['data'],
  finalized: number,
): EmptyRpcRange[] => {
  const first = data.coveredFrom ?? data.headers?.[0]?.jHeight ?? data.scannedThroughHeight;
  const previous = (carried?.emptyRpcRanges ?? []).flatMap(range => {
    const from = Math.max(finalized + 1, range.from);
    const to = Math.min(first - 1, range.to);
    return from <= to ? [{ ...range, from, to }] : [];
  });
  return [...previous, ...(data.emptyRpcRanges ?? [])];
};

export const buildScanTipObservation = (
  env: RuntimeReplica,
  replicaKey: string,
  replica: EntityReplica,
  current: EntityReplica['jHistory'],
  data: ObserveJRangeTx['data'],
) => {
  // Join only touching pages. Validate overlaps before compacting the WAL
  // input to the boundaries this signer actually needs.
  const prior = env.infrastructure?.carriedJScanTips?.get(replicaKey)?.data;
  const ranges = pageCoverage(prior, data, replica.state.lastFinalizedJHeight);
  if (ranges.length) data = { ...data, emptyRpcRanges: ranges };
  const carried = prior?.coveredFrom !== undefined
    ? [...(prior.headers ?? []), { jHeight: prior.scannedThroughHeight, jBlockHash: prior.tipBlockHash }]
    : prior?.headers ?? [];
  if (prior?.coveredFrom !== undefined && data.coveredFrom !== undefined &&
      prior.coveredFrom <= data.scannedThroughHeight + 1 && prior.scannedThroughHeight + 1 >= data.coveredFrom) {
    data = { ...data, coveredFrom: Math.min(prior.coveredFrom, data.coveredFrom) };
  }
  const allHeaders = [
    ...carried.filter(
      header => header.jHeight > replica.state.lastFinalizedJHeight && header.jHeight <= data.scannedThroughHeight,
    ),
    ...(data.headers ?? []),
  ];
  const checked = recordValidatorJHistory(current, { ...data, headers: allHeaders }, replica.state);
  const unique = [...new Map(allHeaders.map(header => [header.jHeight, header])).values()];
  const base = replica.state.lastFinalizedJHeight;
  const step = BLOCKCHAIN.JBLOCK_LIVENESS_INTERVAL;
  const lastEvent = [...checked.eventBlocks.keys()].reduce((height, next) =>
    next <= data.scannedThroughHeight ? Math.max(next, height) : height, base);
  const needed = new Set([base + 1, base + step, lastEvent + 1, data.scannedThroughHeight - data.scannedThroughHeight % step]);
  const headers = data.coveredFrom === undefined ? unique : unique.filter(header =>
    needsSigningBoundaries(replica) && header.jHeight < data.scannedThroughHeight && needed.has(header.jHeight));
  const { headers: _inputHeaders, ...body } = data;
  const completeData = { ...body, ...(headers.length ? { headers } : {}) };
  const scannedHistory = data.coveredFrom === undefined ? checked : recordValidatorJHistory(current, completeData, replica.state);
  const addsHeader = (height: number): boolean =>
    scannedHistory.blockHashes.get(height) !== current?.blockHashes.get(height);
  const changed =
    !current ||
    current.scannedThroughHeight !== scannedHistory.scannedThroughHeight ||
    current.contiguousThroughHeight !== scannedHistory.contiguousThroughHeight ||
    current.tipBlockHash !== scannedHistory.tipBlockHash ||
    addsHeader(data.scannedThroughHeight) ||
    headers.some(header => addsHeader(header.jHeight)) ||
    ranges.some(({ from, to, scopeHash }) => !hasEmptyRpcCoverage(current, from, to, scopeHash));
  const scanTipObservation: ObserveJRangeTx | null = changed
    ? { type: 'observeJRange', data: completeData }
    : null;
  return { scannedHistory, scanTipObservation };
};
