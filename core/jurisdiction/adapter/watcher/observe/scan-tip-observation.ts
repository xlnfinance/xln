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
  const first = data.headers?.[0]?.jHeight ?? data.scannedThroughHeight;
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
  // Retain every carried header in the eventual WAL input. Authenticate
  // overlapping hashes through the canonical recorder before deduplicating.
  const prior = env.infrastructure?.carriedJScanTips?.get(replicaKey)?.data;
  const carried = prior?.headers ?? [];
  const ranges = pageCoverage(prior, data, replica.state.lastFinalizedJHeight);
  const headers = [
    ...carried.filter(
      header => header.jHeight > replica.state.lastFinalizedJHeight && header.jHeight <= data.scannedThroughHeight,
    ),
    ...(data.headers ?? []),
  ];
  const completeData = {
    ...data,
    ...(headers.length > 0 ? { headers } : {}),
    ...(ranges.length > 0 ? { emptyRpcRanges: ranges } : {}),
  };
  const scannedHistory = recordValidatorJHistory(current, completeData, replica.state);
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
    ? {
        type: 'observeJRange',
        data: {
          ...completeData,
          ...(headers.length > 0
            ? { headers: [...new Map(headers.map(header => [header.jHeight, header])).values()] }
            : {}),
        },
      }
    : null;
  return { scannedHistory, scanTipObservation };
};
