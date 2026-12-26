import type { Profile } from '../../../../../entity/profile';
import { getJurisdictionStackId } from '../../../../../jurisdiction/machine/jurisdiction-stack';
import { toUnixMs } from '../../../../../protocol/units';
import type { RelayStore } from '../../store';
import { aggregateMarketSnapshots, type RelayTradeObservationStore } from '../aggregate';
import {
  buildEntityMarketCapEntries,
  buildShareMarketPairs,
  MARKET_CAP_STALE_AFTER_MS,
  numberedEntity,
  type EntityMarketCapEntry,
  type MarketCapCatalog,
  type MarketCapToken,
} from './market-cap';
import {
  buildMarketCapFacets,
  buildMarketCapJurisdictionLeaders,
  decodeMarketCapQuery,
  selectMarketCapEntries,
  type MarketCapPublicResponse,
} from './market-cap-wire';
import type { MarketPairCatalogPayload, MarketSnapshotPayload } from '../snapshot';

const MARKET_CAP_REFRESH_MS = 1_000;
const MARKET_CAP_FETCH_BATCH = 40;

type MarketCapControllerOptions = Readonly<{
  relayStore: RelayStore;
  getConnectedHubEntityIds(): string[];
  fetchPairCatalog(hubEntityId: string): Promise<MarketPairCatalogPayload>;
  fetchTokenCatalog(hubEntityId: string): Promise<MarketCapToken[]>;
  fetchSnapshots(hubEntityId: string, pairIds: string[], depth: number): Promise<MarketSnapshotPayload[]>;
}>;

export type MarketCapController = Readonly<{
  handle(url: URL): Promise<MarketCapPublicResponse>;
  clear(): void;
}>;

const profileJurisdiction = (profile: Profile): Readonly<{
  jurisdictionRef: string;
  entityRegistryAddress: string;
}> | null => {
  const jurisdiction = profile.metadata.jurisdiction;
  if (
    !jurisdiction
    || !Number.isSafeInteger(jurisdiction.chainId)
    || !jurisdiction.depositoryAddress
    || !jurisdiction.entityRegistryAddress
  ) return null;
  return {
    jurisdictionRef: getJurisdictionStackId({
      chainId: jurisdiction.chainId,
      depositoryAddress: jurisdiction.depositoryAddress,
    }),
    entityRegistryAddress: jurisdiction.entityRegistryAddress.toLowerCase(),
  };
};

const fetchActiveSnapshots = async (
  hubEntityId: string,
  activePairIds: readonly string[],
  fetchSnapshots: MarketCapControllerOptions['fetchSnapshots'],
): Promise<MarketSnapshotPayload[]> => {
  const batches: string[][] = [];
  for (let offset = 0; offset < activePairIds.length; offset += MARKET_CAP_FETCH_BATCH) {
    batches.push(activePairIds.slice(offset, offset + MARKET_CAP_FETCH_BATCH));
  }
  const results = await Promise.all(batches.map(batch => fetchSnapshots(hubEntityId, batch, 1)));
  return results.flat();
};

export const createMarketCapController = (options: MarketCapControllerOptions): MarketCapController => {
  const observations: RelayTradeObservationStore = new Map();
  let refreshPromise: Promise<void> | null = null;
  let entries: EntityMarketCapEntry[] = [];
  let updatedAt = 0;

  const refresh = async (): Promise<void> => {
    const now = Date.now();
    if (updatedAt > 0 && now - updatedAt < MARKET_CAP_REFRESH_MS) {
      return;
    }
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      const hubEntityIds = Array.from(new Set(options.getConnectedHubEntityIds())).sort();
      const profiles = Array.from(options.relayStore.gossipProfiles.values()).map(entry => entry.profile);
      const profileById = new Map(profiles.map(profile => [profile.entityId.toLowerCase(), profile]));
      const entityNumbers = profiles.flatMap(profile => numberedEntity(profile)?.entityNumber ?? []);
      const settledHubData = await Promise.allSettled(hubEntityIds.map(async hubEntityId => {
        const profile = profileById.get(hubEntityId);
        const jurisdiction = profile ? profileJurisdiction(profile) : null;
        if (!jurisdiction) throw new Error(`MARKET_CAP_HUB_PROFILE_MISSING:${hubEntityId}`);
        const [pairCatalog, tokens] = await Promise.all([
          options.fetchPairCatalog(hubEntityId),
          options.fetchTokenCatalog(hubEntityId),
        ]);
        if (pairCatalog.hubEntityId !== hubEntityId) throw new Error(`MARKET_CAP_CATALOG_HUB_MISMATCH:${hubEntityId}`);
        if (pairCatalog.jurisdictionRef !== jurisdiction.jurisdictionRef) {
          throw new Error(`MARKET_CAP_CATALOG_JURISDICTION_MISMATCH:${hubEntityId}`);
        }
        const catalog: MarketCapCatalog = {
          jurisdictionRef: jurisdiction.jurisdictionRef,
          entityRegistryAddress: jurisdiction.entityRegistryAddress,
          tokens,
        };
        const activeBooks = new Set(pairCatalog.pairIds);
        const activePairIds = Array.from(buildShareMarketPairs(catalog, entityNumbers).values())
          .flatMap(pair => [pair.controlPairId, pair.dividendPairId])
          .filter((pair): pair is string => pair !== null && activeBooks.has(pair));
        const snapshots = await fetchActiveSnapshots(
          hubEntityId,
          Array.from(new Set(activePairIds)).sort(),
          options.fetchSnapshots,
        );
        return { catalog, snapshots };
      }));
      const rejectedHubs = settledHubData.flatMap((result, index) =>
        result.status === 'rejected' ? [{ hubEntityId: hubEntityIds[index] ?? 'unknown', reason: result.reason }] : [],
      );
      for (const failure of rejectedHubs) {
        console.warn('MARKET_CAP_HUB_DEGRADED', {
          hubEntityId: failure.hubEntityId,
          error: failure.reason instanceof Error ? failure.reason.message : String(failure.reason),
        });
      }
      if (hubEntityIds.length > 0 && rejectedHubs.length === hubEntityIds.length) {
        if (rejectedHubs.length === 1 && rejectedHubs[0]) throw rejectedHubs[0].reason;
        throw new AggregateError(
          rejectedHubs.map(item => (item.reason instanceof Error ? item.reason : new Error(String(item.reason)))),
          'MARKET_CAP_ALL_HUBS_UNAVAILABLE',
        );
      }
      const hubData = settledHubData.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
      const snapshotsByMarket = new Map<string, MarketSnapshotPayload[]>();
      for (const snapshot of hubData.flatMap(entry => entry.snapshots)) {
        const key = `${snapshot.jurisdictionRef}:${snapshot.pairId}`;
        const values = snapshotsByMarket.get(key) ?? [];
        values.push(snapshot);
        snapshotsByMarket.set(key, values);
      }
      const observedAt = Date.now();
      const markets = Array.from(snapshotsByMarket.values()).map(snapshots =>
        aggregateMarketSnapshots(snapshots, 1, observedAt, observations)
      );
      entries = buildEntityMarketCapEntries({
        profiles,
        onlineRuntimeIds: new Set(options.relayStore.clients.keys()),
        catalogs: hubData.map(entry => entry.catalog),
        markets,
        now: toUnixMs(observedAt),
      });
      updatedAt = observedAt;
    })().finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  };

  return {
    handle: async url => {
      await refresh();
      const query = decodeMarketCapQuery(url.searchParams);
      const selected = selectMarketCapEntries(entries, query);
      return {
        format: 'entity-market-cap',
        generatedAt: updatedAt,
        staleAfterMs: MARKET_CAP_STALE_AFTER_MS,
        connectedHubCount: new Set(options.getConnectedHubEntityIds()).size,
        numberedEntityCount: entries.length,
        freshCount: entries.filter(entry => entry.status === 'fresh').length,
        staleCount: entries.filter(entry => entry.status === 'stale').length,
        noPriceCount: entries.filter(entry => entry.status === 'no-price').length,
        facets: buildMarketCapFacets(entries),
        jurisdictionLeaders: buildMarketCapJurisdictionLeaders(entries),
        returned: selected.length,
        entries: selected,
      };
    },
    clear: () => {
      observations.clear();
      entries = [];
      updatedAt = 0;
    },
  };
};
