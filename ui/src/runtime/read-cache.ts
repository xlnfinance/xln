import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';

export const MAX_ADAPTER_READ_CACHE_ENTRIES = 256;

export type AdapterReadCacheHit<T> = { hit: true; value: T } | { hit: false };

export type AdapterReadFlight<T> = {
  height: number;
  promise: Promise<T>;
};

export type AdapterReadCache = {
  get<T>(readKey: string, height: number): AdapterReadCacheHit<T>;
  observeHeight(height: number): void;
  invalidate(readKey: string): void;
  reset(): void;
  generation(): number;
  read<T>(readKey: string, height: number, status: string, load: () => Promise<T>): AdapterReadFlight<T>;
  size(): number;
};

type CacheEntry = {
  height: number;
  epoch: number;
  value: unknown;
};

type InFlightEntry = {
  readKey: string;
  height: number;
  promise: Promise<unknown>;
};

/**
 * Per-adapter read cache keyed by `readKey`, with single-flight coalescing
 * across rapid height ticks (so slow reads never cancel and flood the server),
 * refresh epoch fencing, height-rollback / reconnect generation reset, and
 * bounded LRU eviction.
 */
let nextCacheGeneration = 0;

export function createAdapterReadCache(maxEntries = MAX_ADAPTER_READ_CACHE_ENTRIES): AdapterReadCache {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    throw new Error(`ADAPTER_READ_CACHE_SIZE_INVALID:${String(maxEntries)}`);
  }
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, InFlightEntry>();
  const epochs = new Map<string, number>();
  let generation = ++nextCacheGeneration;
  let highestObservedHeight = -1;

  const currentEpoch = (readKey: string): number => epochs.get(readKey) ?? 0;

  const clearAll = (nextHighest: number): void => {
    generation = ++nextCacheGeneration;
    cache.clear();
    epochs.clear();
    inFlight.clear();
    highestObservedHeight = nextHighest;
  };

  const syncObservedHeight = (height: number): void => {
    if (highestObservedHeight >= 0 && height < highestObservedHeight) {
      // Remote reconnect rolled back height: fence all prior cached values and in-flight reads.
      clearAll(height);
      return;
    }
    if (height > highestObservedHeight) highestObservedHeight = height;
  };

  const pruneIdleEpochs = (): void => {
    if (epochs.size <= maxEntries) return;
    const activeKeys = new Set<string>();
    for (const entry of inFlight.values()) activeKeys.add(entry.readKey);
    for (const key of epochs.keys()) {
      if (epochs.size <= maxEntries) break;
      if (cache.has(key) || activeKeys.has(key)) continue;
      epochs.delete(key);
    }
  };

  const setCacheEntry = (readKey: string, entry: CacheEntry): void => {
    cache.delete(readKey);
    cache.set(readKey, entry);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
    pruneIdleEpochs();
  };

  return {
    get<T>(readKey: string, height: number): AdapterReadCacheHit<T> {
      const entry = cache.get(readKey);
      if (!entry || entry.height !== height || entry.epoch !== currentEpoch(readKey)) {
        return { hit: false };
      }
      // Refresh LRU recency without mutating the entry itself.
      cache.delete(readKey);
      cache.set(readKey, entry);
      return { hit: true, value: entry.value as T };
    },

    observeHeight(height: number): void {
      syncObservedHeight(height);
    },

    invalidate(readKey: string): void {
      cache.delete(readKey);
      const nextEpoch = currentEpoch(readKey) + 1;
      epochs.delete(readKey);
      epochs.set(readKey, nextEpoch);
      pruneIdleEpochs();
    },

    reset(): void {
      if (cache.size === 0 && epochs.size === 0 && inFlight.size === 0 && highestObservedHeight < 0) return;
      clearAll(-1);
    },

    generation: () => generation,

    read<T>(readKey: string, height: number, status: string, load: () => Promise<T>): AdapterReadFlight<T> {
      // Only observeHeight() declares a rollback; read() only raises the high-water
      // mark so a deferred lower-height effect can never trigger a false wipe.
      if (height > highestObservedHeight) highestObservedHeight = height;
      const gen = generation;
      const epoch = currentEpoch(readKey);
      // Omit `height` from in-flight deduplication so rapid 100ms frame ticks share
      // one live request and catch up cleanly after it resolves, avoiding rate-limit storms.
      const requestKey = JSON.stringify([readKey, gen, epoch, status]);
      const existing = inFlight.get(requestKey);
      if (existing) {
        return { height: existing.height, promise: existing.promise as Promise<T> };
      }
      const promise = load().then(result => {
        if (gen === generation && currentEpoch(readKey) === epoch) {
          const prev = cache.get(readKey);
          if (!prev || height > prev.height || (height === prev.height && epoch >= prev.epoch)) {
            setCacheEntry(readKey, { height, epoch, value: result });
          }
        }
        return result;
      });
      const entry: InFlightEntry = { readKey, height, promise };
      inFlight.set(requestKey, entry);
      const release = () => {
        if (gen === generation && inFlight.get(requestKey) === entry) {
          inFlight.delete(requestKey);
          pruneIdleEpochs();
        }
      };
      void promise.then(release, release);
      return { height, promise };
    },

    size: () => cache.size,
  };
}

type AdapterCacheKey = Pick<RuntimeAdapter, 'status' | 'currentHeight'>;

let sharedAdapterCache: { adapter: AdapterCacheKey; cache: AdapterReadCache } | null = null;

export function getAdapterReadCache(adapter: AdapterCacheKey): AdapterReadCache {
  if (!sharedAdapterCache || sharedAdapterCache.adapter !== adapter) {
    sharedAdapterCache = { adapter, cache: createAdapterReadCache() };
  }
  return sharedAdapterCache.cache;
}

export function syncAdapterReadCache(adapter: AdapterCacheKey): void {
  const cache = getAdapterReadCache(adapter);
  if (adapter.status !== 'connected') {
    cache.reset();
    return;
  }
  cache.observeHeight(adapter.currentHeight);
}

export function clearAdapterReadCache(adapter: AdapterCacheKey | null): void {
  if (!adapter || !sharedAdapterCache || sharedAdapterCache.adapter !== adapter) return;
  sharedAdapterCache.cache.reset();
  sharedAdapterCache = null;
}
