import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import type { RelayMarketSnapshotPayload } from '@xln/core/node/network/relay/market/aggregate';

/**
 * Accept any live snapshot matching the subscribed market pair with at least one
 * identified hub source. Multi-hub merged books carry sources.length > 1; a
 * single-hub caller can still pass `expectedHubId` when strictly scoped.
 */
export function selectRelaySnapshot(
  snapshot: RelayMarketSnapshotPayload | null,
  hubId: string,
  pairId: string,
  allowMultiHub = false,
  expectedJurisdictionRef?: string,
): RelayMarketSnapshotPayload | null {
  if (!snapshot || snapshot.pairId !== pairId || snapshot.sources.length === 0) return null;
  if (expectedJurisdictionRef && snapshot.jurisdictionRef !== expectedJurisdictionRef) return null;
  if (allowMultiHub) return snapshot;
  return snapshot.sources.length === 1 && snapshot.sources[0]?.hubEntityId === hubId
    ? snapshot
    : null;
}

/** Gossip summaries have no signer. Only a replica served by this Runtime owns readable Accounts. */
export function selectOrderbookSource(input: {
  hubId: string;
  runtimeId: string;
  summaries: readonly RuntimeAdapterEntitySummary[];
  crossMarket: boolean;
}): 'hosted' | 'relay' {
  if (input.crossMarket) return 'relay';
  return input.summaries.some(
    summary =>
      summary.entityId.toLowerCase() === input.hubId &&
      Boolean(summary.signerId) &&
      summary.runtimeId?.toLowerCase() === input.runtimeId.toLowerCase(),
  )
    ? 'hosted'
    : 'relay';
}

/**
 * Selects which connected hub should receive a clicked level in a merged book.
 * Always prefers the currently selected hub if it quotes that level so we never
 * switch balances/limits unnecessarily. Returns null when only unconnected hubs quote it.
 */
export function resolvePickedLevelHub(
  sourceHubEntityIds: readonly string[],
  connectedHubIds: readonly string[],
  currentHubId: string,
): { hubId: string; switched: boolean } | null {
  if (sourceHubEntityIds.length === 0) return { hubId: currentHubId, switched: false };
  const sources = new Set(sourceHubEntityIds.map(id => id.trim().toLowerCase()).filter(Boolean));
  const current = currentHubId.trim().toLowerCase();
  if (current && sources.has(current)) return { hubId: currentHubId, switched: false };
  const matched = connectedHubIds.find(id => sources.has(id.trim().toLowerCase()));
  return matched ? { hubId: matched, switched: true } : null;
}
