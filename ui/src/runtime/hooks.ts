import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RuntimeAdapter, RuntimeAdapterReadQuery } from '@xln/core/node/api/runtime-adapter/types';
import { getAdapter } from './adapter';
import { useApp } from './store';
import { createActivityPageReader } from './financial/activity-reader';
import { getAdapterReadCache } from './read-cache';
import { createSubmissionGuard } from './submission';

export type ReadState<T> = {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
  /** Monotonic counter incremented every time an adapter read settles (success or error), even for identical errors. */
  settledTick?: number;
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

/**
 * True only when a deferred read effect still matches the live store height,
 * connection status, and adapter instance.
 */
export const isAdapterReadEffectCurrent = (
  live: { height: number; adapterStatus: string },
  expected: { height: number; status: string },
  adapter: Pick<RuntimeAdapter, 'status'> | null,
  expectedAdapter: Pick<RuntimeAdapter, 'status'> | null,
): boolean =>
  adapter !== null
  && adapter === expectedAdapter
  && adapter.status === 'connected'
  && live.adapterStatus === expected.status
  && live.height === expected.height;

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
  const activeAdapter = getAdapter();
  const sharedGen = activeAdapter && status === 'connected' ? getAdapterReadCache(activeAdapter).generation() : -1;
  const [state, setState] = useState<{
    resolved: { key: string; gen: number } | null;
    data: T | null;
    error: string | null;
    settledTick: number;
  }>(() => {
    if (!path || path === 'activity' || !activeAdapter || status !== 'connected') {
      return { resolved: null, data: null, error: null, settledTick: 0 };
    }
    const cache = getAdapterReadCache(activeAdapter);
    const cached = cache.get<T>(readKey, height);
    return cached.hit
      ? { resolved: { key: readKey, gen: cache.generation() }, data: cached.value, error: null, settledTick: 0 }
      : { resolved: null, data: null, error: null, settledTick: 0 };
  });
  const [manualTick, setManualTick] = useState(0);
  const [catchUpTick, setCatchUpTick] = useState(0);
  const generation = useRef(0);
  const localInFlight = useRef<{ adapter: RuntimeAdapter; key: string; gen: number; height: number; promise: Promise<T> } | null>(null);

  const activityReader = useMemo(
    () => (path === 'activity' ? createActivityPageReader(query) : null),
    // A new query, explicit refresh, or cache generation starts a fresh authoritative page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [readKey, manualTick, status, sharedGen],
  );

  useEffect(() => {
    const adapter = getAdapter();
    if (!path || !adapter || status !== 'connected') {
      return;
    }
    // Deferred effects from an earlier committed height, status, or adapter
    // instance must never touch the cache or start a read.
    if (!isAdapterReadEffectCurrent(useApp.getState(), { height, status }, adapter, activeAdapter)) {
      return;
    }
    const gen = ++generation.current;
    let cancelled = false;
    const shared = getAdapterReadCache(adapter);
    // Defensive sync so standalone hook usage outside `adapter.ts` attach()
    // also fences stale hits after a height rollback (including activity reads).
    shared.observeHeight(height);
    const cacheGen = shared.generation();
    if (cacheGen !== sharedGen) {
      // Standalone rollback bumped generation inside this effect; re-render so
      // sharedGen and activityReader refresh before issuing a read.
      setCatchUpTick(t => t + 1);
      return;
    }
    // Repeated effects, concurrent callers, and route switches join the same
    // height- and epoch-keyed LRU cache and in-flight read.
    if (!activityReader) {
      const cached = shared.get<T>(readKey, height);
      if (cached.hit) {
        setState(prev => ({ data: cached.value, resolved: { key: readKey, gen: cacheGen }, error: null, settledTick: prev.settledTick + 1 }));
        return;
      }
      const request = shared.read<T>(readKey, height, status, () => adapter.read<T>(path, query));
      const requestGen = shared.generation();
      request.promise
        .then(result => {
          if (cancelled || gen !== generation.current) return;
          setState(prev => ({ data: result, resolved: { key: readKey, gen: requestGen }, error: null, settledTick: prev.settledTick + 1 }));
          if (request.height !== height) setCatchUpTick(t => t + 1);
        })
        .catch((readError: unknown) => {
          if (cancelled || gen !== generation.current) return;
          setState(prev => ({
            data: null,
            resolved: { key: readKey, gen: requestGen },
            error: readError instanceof Error ? readError.message : String(readError),
            settledTick: prev.settledTick + 1,
          }));
          if (request.height !== height) setCatchUpTick(t => t + 1);
        });
      return () => {
        cancelled = true;
      };
    }
    // The incremental activity page reader mutates page state and must
    // serialize overlapping height ticks rather than racing concurrently.
    const requestKey = JSON.stringify([readKey, cacheGen, manualTick, status]);
    let request: { key: string; gen: number; height: number; promise: Promise<T> };
    const existing = localInFlight.current;
    if (existing && existing.adapter === adapter && existing.key === requestKey && existing.gen === cacheGen) {
      request = existing;
    } else {
      const promise = activityReader(adapter, height) as Promise<T>;
      const next = { adapter, key: requestKey, gen: cacheGen, height, promise };
      localInFlight.current = next;
      const release = () => {
        if (localInFlight.current === next) localInFlight.current = null;
      };
      void promise.then(release, release);
      request = next;
    }
    const requestedHeight = request.height;
    request.promise
      .then(result => {
        if (cancelled || gen !== generation.current) return;
        setState(prev => ({ data: result, resolved: { key: readKey, gen: cacheGen }, error: null, settledTick: prev.settledTick + 1 }));
        if (requestedHeight !== height) setCatchUpTick(t => t + 1);
      })
      .catch((readError: unknown) => {
        if (cancelled || gen !== generation.current) return;
        setState(prev => ({
          data: null,
          resolved: { key: readKey, gen: cacheGen },
          error: readError instanceof Error ? readError.message : String(readError),
          settledTick: prev.settledTick + 1,
        }));
        if (requestedHeight !== height) setCatchUpTick(t => t + 1);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, queryKey, readKey, height, status, manualTick, catchUpTick, sharedGen]);

  const refresh = useCallback(() => {
    const adapter = getAdapter();
    if (adapter && path && path !== 'activity') getAdapterReadCache(adapter).invalidate(readKey);
    setManualTick(t => t + 1);
  }, [path, readKey]);

  const active = Boolean(path) && status === 'connected';
  const current = active && state.resolved !== null && state.resolved.key === readKey && state.resolved.gen === sharedGen;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: active && !current,
    refresh,
    settledTick: state.settledTick,
  };
}
