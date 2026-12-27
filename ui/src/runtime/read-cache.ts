export const MAX_ADAPTER_READ_CACHE_ENTRIES = 256;

export type AdapterReadCacheHit<T> = { hit: true; value: T } | { hit: false };

export type AdapterReadCache = {
  get<T>(readKey: string, height: number): AdapterReadCacheHit<T>;
  invalidate(readKey: string): void;
  read<T>(readKey: string, height: number, status: string, load: () => Promise<T>): Promise<T>;
  size(): number;
};

type CacheEntry = {
  height: number;
  epoch: number;
  value: unknown;
};

type InFlightEntry = {
  readKey: string;
  promise: Promise<unknown>;
};

/**
 * Per-adapter read cache keyed by `readKey`, with height isolation, refresh
 * epoch fencing (so pre-invalidation responses cannot repopulate fresh state),
 * and bounded LRU eviction.
 */
export function createAdapterReadCache(maxEntries = MAX_ADAPTER_READ_CACHE_ENTRIES): AdapterReadCache {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    throw new Error(`ADAPTER_READ_CACHE_SIZE_INVALID:${String(maxEntries)}`);
  }
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, InFlightEntry>();
  const epochs = new Map<string, number>();

  const currentEpoch = (readKey: string): number => epochs.get(readKey) ?? 0;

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

    invalidate(readKey: string): void {
      cache.delete(readKey);
      const nextEpoch = currentEpoch(readKey) + 1;
      epochs.delete(readKey);
      epochs.set(readKey, nextEpoch);
      pruneIdleEpochs();
    },

    read<T>(readKey: string, height: number, status: string, load: () => Promise<T>): Promise<T> {
      const epoch = currentEpoch(readKey);
      const requestKey = JSON.stringify([readKey, height, epoch, status]);
      const existing = inFlight.get(requestKey);
      if (existing) return existing.promise as Promise<T>;
      const promise = load().then(result => {
        if (currentEpoch(readKey) === epoch) {
          const prev = cache.get(readKey);
          if (!prev || height > prev.height || (height === prev.height && epoch >= prev.epoch)) {
            setCacheEntry(readKey, { height, epoch, value: result });
          }
        }
        return result;
      });
      const entry: InFlightEntry = { readKey, promise };
      inFlight.set(requestKey, entry);
      const release = () => {
        if (inFlight.get(requestKey) === entry) inFlight.delete(requestKey);
        pruneIdleEpochs();
      };
      void promise.then(release, release);
      return promise;
    },

    size: () => cache.size,
  };
}
