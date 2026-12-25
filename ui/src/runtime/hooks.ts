import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RuntimeAdapter, RuntimeAdapterReadQuery } from '@xln/core/node/api/runtime-adapter/types';
import { getAdapter } from './adapter';
import { useApp } from './store';
import { createActivityPageReader } from './financial/activity-reader';
import { createSubmissionGuard } from './submission';

export type ReadState<T> = {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
};

/** A read that asks the network. Its answer changes without a new frame too, so it is repeated. */
export function useChainRead<T>(path: 'j-fee' | 'j-gas', entityId: string | null): ReadState<T> {
  const query = useMemo(() => ({ entityId: entityId?.toLowerCase() ?? '' }), [entityId]);
  const read = useAdapterRead<T>(entityId ? path : null, query);
  useEffect(() => {
    if (!entityId) return;
    const timer = setInterval(() => {
      read.refresh();
    }, 10_000);
    return () => clearInterval(timer);
  }, [entityId, read.refresh]);
  return read;
}

/** The one way a form sends a command: `busy` names the action in flight, and a failure is always shown. */
export function useSubmission<Action extends string>(onError?: (message: string) => void) {
  const [busy, setBusy] = useState<Action | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const [submit] = useState(() =>
    createSubmissionGuard<Action>(
      setBusy,
      message => (onErrorRef.current ?? (text => useApp.getState().toast(text, 'danger')))(message),
    ),
  );
  return { busy, submit };
}

type SharedInFlight = { key: string; height: number; promise: Promise<unknown> };
type SharedCacheEntry = { height: number; value: unknown };
let sharedState: {
  adapter: RuntimeAdapter;
  cache: Map<string, SharedCacheEntry>;
  inFlight: Map<string, SharedInFlight>;
} | null = null;

function getSharedAdapterState(adapter: RuntimeAdapter) {
  if (!sharedState || sharedState.adapter !== adapter) {
    sharedState = { adapter, cache: new Map(), inFlight: new Map() };
  }
  return sharedState;
}

/**
 * Adapter read that refreshes on every committed runtime frame. Activity
 * retains its page and reads only new frames instead of rescanning history.
 *
 * Single code path for embedded and remote: both come through
 * RuntimeAdapter.read plus the onChange tick mirrored in the store.
 * Non-activity reads share one per-adapter cache + in-flight map so multiple
 * callers and route transitions reuse the committed height in 0ms.
 */
export function useAdapterRead<T>(path: string | null, query?: RuntimeAdapterReadQuery): ReadState<T> {
  const height = useApp(s => s.height);
  const status = useApp(s => s.adapterStatus);
  const vaultId = useApp(s => s.activeVaultId);
  const queryKey = useMemo(() => JSON.stringify(query ?? null), [query]);
  const readKey = JSON.stringify([vaultId, path, queryKey]);
  const readCached = (): { hit: boolean; value: T | null } => {
    const adapter = getAdapter();
    if (!path || path === 'activity' || !adapter || status !== 'connected') return { hit: false, value: null };
    const entry = getSharedAdapterState(adapter).cache.get(readKey);
    return entry && entry.height === height ? { hit: true, value: entry.value as T } : { hit: false, value: null };
  };
  const initial = readCached();
  const [resolvedKey, setResolvedKey] = useState<string | null>(() => (initial.hit ? readKey : null));
  const [data, setData] = useState<T | null>(() => initial.value);
  const [error, setError] = useState<string | null>(null);
  const [manualTick, setManualTick] = useState(0);
  const [catchUpTick, setCatchUpTick] = useState(0);
  const generation = useRef(0);
  const localInFlight = useRef<{ adapter: RuntimeAdapter; key: string; height: number; promise: Promise<T> } | null>(null);

  const activityReader = useMemo(
    () => (path === 'activity' ? createActivityPageReader(query) : null),
    // A new query or explicit refresh starts a fresh authoritative page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [readKey, manualTick, status],
  );

  useEffect(() => {
    const adapter = getAdapter();
    if (!path || !adapter || status !== 'connected') {
      return;
    }
    const gen = ++generation.current;
    let cancelled = false;
    const shared = getSharedAdapterState(adapter);
    // Repeated effects, concurrent callers, and route switches join the same
    // height-keyed cache and in-flight read; manual refresh bypasses the cache.
    if (!activityReader && manualTick === 0) {
      const cached = shared.cache.get(readKey);
      if (cached && cached.height === height) {
        setData(cached.value as T);
        setResolvedKey(readKey);
        setError(null);
        return;
      }
    }
    const requestKey = JSON.stringify([readKey, manualTick, status]);
    let request: { key: string; height: number; promise: Promise<T> } | null = null;
    if (activityReader) {
      const existing = localInFlight.current;
      if (existing && existing.adapter === adapter && existing.key === requestKey) {
        request = existing;
      } else {
        const promise = activityReader(adapter, height) as Promise<T>;
        const next = { adapter, key: requestKey, height, promise };
        localInFlight.current = next;
        const release = () => {
          if (localInFlight.current === next) localInFlight.current = null;
        };
        void promise.then(release, release);
        request = next;
      }
    } else {
      const existing = shared.inFlight.get(requestKey);
      if (existing) {
        request = existing as { key: string; height: number; promise: Promise<T> };
      } else {
        const promise = adapter.read<T>(path, query).then(result => {
          const prev = shared.cache.get(readKey);
          if (!prev || height >= prev.height) shared.cache.set(readKey, { height, value: result });
          return result;
        });
        const next: SharedInFlight = { key: requestKey, height, promise };
        shared.inFlight.set(requestKey, next);
        const release = () => {
          if (shared.inFlight.get(requestKey) === next) shared.inFlight.delete(requestKey);
        };
        void promise.then(release, release);
        request = { key: requestKey, height, promise };
      }
    }
    const requestedHeight = request.height;
    request.promise
      .then(result => {
        if (cancelled || gen !== generation.current) return;
        setData(result);
        setResolvedKey(readKey);
        setError(null);
        if (requestedHeight !== height) setCatchUpTick(t => t + 1);
      })
      .catch((readError: unknown) => {
        if (cancelled || gen !== generation.current) return;
        setData(null);
        setResolvedKey(readKey);
        setError(readError instanceof Error ? readError.message : String(readError));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, queryKey, readKey, height, status, manualTick, catchUpTick]);

  const refresh = useCallback(() => {
    const adapter = getAdapter();
    if (adapter && sharedState?.adapter === adapter) sharedState.cache.delete(readKey);
    setManualTick(t => t + 1);
  }, [readKey]);

  const active = Boolean(path) && status === 'connected';
  const current = active && resolvedKey === readKey;
  return { data: current ? data : null, error: current ? error : null, loading: active && !current, refresh };
}
