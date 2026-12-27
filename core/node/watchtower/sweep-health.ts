import { safeStringify } from '../../protocol/serialization';
import { errorMessage } from '../../support/boundary-guards';
import type { SerialLock } from '../../support/locks/serial-lock';
import type { createStructuredLogger } from '../../support/logger';
import { createRepeatFilter } from '../../support/repeat-log';

type SweepHealthSnapshot = {
  healthy: boolean;
  consecutiveFailures: number;
  lastError?: string;
  itemErrors?: number;
};

export type SweepHealthTracker = {
  failure(error: string): void;
  success(itemErrors?: number): void;
  snapshot(): SweepHealthSnapshot;
};

export const createSweepHealthTracker = (failureThreshold = 3): SweepHealthTracker => {
  const threshold = Math.max(1, Math.floor(failureThreshold));
  let consecutiveFailures = 0;
  let lastError = '';
  let itemErrors = 0;
  return {
    failure: error => {
      consecutiveFailures += 1;
      lastError = error;
      itemErrors = 0;
    },
    success: (failedItems = 0) => {
      consecutiveFailures = 0;
      lastError = '';
      itemErrors = failedItems;
    },
    snapshot: () => ({
      healthy: consecutiveFailures < threshold,
      consecutiveFailures,
      ...(lastError ? { lastError } : {}),
      ...(itemErrors > 0 ? { itemErrors } : {}),
    }),
  };
};

export { createSerialLock, type SerialLock } from '../../support/locks/serial-lock';

type SweepOutcome = {
  items: number;
  itemErrors: number;
  fields: Record<string, number>;
};

export type IntervalSweep = {
  enabled: boolean;
  intervalMs: number;
  health: () => SweepHealthSnapshot;
  rearm: () => void;
  close: () => void;
  drain: () => Promise<void>;
};

type IntervalSweepOptions = {
  intervalMs: number;
  resolveDelayMs?: () => Promise<number>;
  lock: SerialLock;
  run: () => Promise<SweepOutcome>;
  prune: () => Promise<unknown>;
  log: ReturnType<typeof createStructuredLogger>;
  events: { complete: string; failed: string; errorsCode: string };
};

const SWEEP_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const MIN_SWEEP_INTERVAL_MS = 250;
// Appointment windows are positive whole seconds. When their length is
// unknown, schedule for half the shortest valid window.
const UNKNOWN_WINDOW_DELAY_MS = 500;
const WINDOW_LOOKUP_TIMEOUT_MS = 1_000;

/**
 * Targets two sweep attempts inside the shortest active
 * `lastResortWindowSeconds` while leaving the configured ceiling unchanged
 * whenever every window is >= 2 * intervalMs.
 */
export const adaptiveWatchtowerDelayMs = (
  baseIntervalMs: number,
  minWindowSeconds: number | null,
): number => {
  const ceiling = Math.max(MIN_SWEEP_INTERVAL_MS, Math.floor(Number(baseIntervalMs)));
  if (minWindowSeconds === null || !Number.isFinite(minWindowSeconds) || minWindowSeconds <= 0) {
    return ceiling;
  }
  return Math.max(MIN_SWEEP_INTERVAL_MS, Math.min(ceiling, Math.floor((minWindowSeconds * 1_000) / 2)));
};

export const disabledIntervalSweep = (intervalMs: number): IntervalSweep => ({
  enabled: false,
  intervalMs,
  health: createSweepHealthTracker().snapshot,
  rearm: () => {},
  close: () => {},
  drain: async () => {},
});

type WindowLookup = { stale: boolean; release?: () => void };

async function waitForWindow(current: WindowLookup, done: Promise<void>, waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    done,
    new Promise<void>(resolve => {
      current.release = resolve;
      timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  delete current.release;
}

/** Timer chain: the next tick is scheduled only after this one finished. */
export const startIntervalSweep = (options: IntervalSweepOptions): IntervalSweep => {
  const { events, log } = options;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextFireAt = Infinity;
  let nextPruneAt = Date.now() + SWEEP_PRUNE_INTERVAL_MS;
  const health = createSweepHealthTracker();
  // A protected Account is looked at on every sweep. The line is news only when its numbers change.
  const repeats = createRepeatFilter();

  // Only the first waiter subscribes to a store read. A permanently pending
  // read must not retain a new Promise.race handler on every sweep.
  let pendingRearmFireAt = Infinity;
  let lookup: WindowLookup | undefined;
  let lastDelayMs: number | undefined;
  const unknownWindowMs = Math.min(options.intervalMs, UNKNOWN_WINDOW_DELAY_MS);

  const resolveNextDelayMs = async (from: number): Promise<number> => {
    const resolveDelayMs = options.resolveDelayMs;
    if (!resolveDelayMs) return options.intervalMs;
    const cadenceLimitMs = lastDelayMs ?? unknownWindowMs;
    if (lookup) return cadenceLimitMs;

    const current: WindowLookup = { stale: false };
    lookup = current;
    const done = Promise.resolve().then(resolveDelayMs).then(candidate => {
      if (!closed && !current.stale && Number.isFinite(candidate)) {
        lastDelayMs = Math.max(MIN_SWEEP_INTERVAL_MS, Math.min(options.intervalMs, Math.floor(candidate)));
      }
    }, () => {
      // Keep the most recent cadence for this set of appointments.
    }).finally(() => {
      lookup = undefined;
      if (activeLookup === done) activeLookup = null;
    });
    activeLookup = done;

    // A slow successful read can inform the next sweep even after we stop
    // waiting. Never spend more than the remaining sweep budget on this read.
    const target = Math.min(from + cadenceLimitMs, pendingRearmFireAt);
    const waitMs = Math.min(WINDOW_LOOKUP_TIMEOUT_MS, target - Date.now());
    if (waitMs > 0) await waitForWindow(current, done, waitMs);
    return lastDelayMs ?? unknownWindowMs;
  };

  const arm = (delayMs: number): void => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    nextFireAt = Date.now() + delayMs;
    timer = setTimeout(tick, delayMs);
    timer.unref?.();
  };

  const sweepOnce = async (): Promise<void> => {
    const now = Date.now();
    if (now >= nextPruneAt) {
      nextPruneAt = now + SWEEP_PRUNE_INTERVAL_MS;
      await options.prune();
    }
    const outcome = await options.run();
    const repeated = repeats.next('sweep', safeStringify([outcome.itemErrors, outcome.fields]));
    if (repeated !== null && Object.values(outcome.fields).some(value => value > 0)) {
      if (outcome.itemErrors > 0) log.warn(events.complete, { ...outcome.fields, repeated });
      else log.info(events.complete, { ...outcome.fields, repeated });
    }
    // One appointment or target is the sender's input: its failure is a
    // receipt and a log line. The tower is unhealthy only when the sweep cannot
    // run at all or when every item it had failed.
    if (outcome.items > 0 && outcome.itemErrors >= outcome.items) {
      health.failure(`${events.errorsCode}:${outcome.itemErrors}`);
    } else {
      health.success(outcome.itemErrors);
    }
  };

  let running = false;
  let activeTick: Promise<void> | null = null;
  let activeLookup: Promise<void> | null = null;

  const runTick = async (): Promise<void> => {
    let sweepStartedAt = Date.now();
    try {
      await options.lock(async () => {
        sweepStartedAt = Date.now();
        await sweepOnce();
      });
    } catch (error) {
      const message = errorMessage(error);
      health.failure(message);
      const repeated = repeats.next('sweep', message);
      if (repeated !== null) log.error(events.failed, { error: message, repeated });
    } finally {
      if (!closed) {
        const cadenceMs = await resolveNextDelayMs(sweepStartedAt);
        const now = Date.now();
        const targetFireAt = Math.min(sweepStartedAt + cadenceMs, pendingRearmFireAt);
        pendingRearmFireAt = Infinity;
        running = false;
        const remainingMs = Math.max(0, targetFireAt - now);
        if (!closed && (timer === null || now + remainingMs < nextFireAt)) {
          arm(remainingMs);
        }
      } else {
        pendingRearmFireAt = Infinity;
        running = false;
      }
    }
  };

  const tick = async (): Promise<void> => {
    if (closed || running) return;
    running = true;
    pendingRearmFireAt = Infinity;
    timer = null;
    nextFireAt = Infinity;
    const current = runTick().finally(() => {
      if (activeTick === current) activeTick = null;
    });
    activeTick = current;
    await current;
  };

  const rearm = (): void => {
    if (closed || !options.resolveDelayMs) return;
    const requestedAt = Date.now();
    // An appointment may shorten the window to one second. An older read
    // cannot establish a safe cadence for this new set of appointments.
    lastDelayMs = undefined;
    if (lookup) {
      lookup.stale = true;
      lookup.release?.();
    }
    void resolveNextDelayMs(requestedAt).then(delayMs => {
      if (closed) return;
      const targetAt = requestedAt + delayMs;
      if (running) {
        pendingRearmFireAt = Math.min(pendingRearmFireAt, targetAt);
        return;
      }
      if (targetAt < nextFireAt) {
        arm(Math.max(0, targetAt - Date.now()));
      }
    });
  };

  arm(options.intervalMs);
  rearm();
  return {
    enabled: true,
    intervalMs: options.intervalMs,
    health: health.snapshot,
    rearm,
    close: () => {
      closed = true;
      lookup?.release?.();
      pendingRearmFireAt = Infinity;
      nextFireAt = Infinity;
      if (timer) clearTimeout(timer);
    },
    drain: async () => {
      while (activeTick || activeLookup) {
        const pending: Promise<void>[] = [];
        if (activeTick) pending.push(activeTick);
        if (activeLookup) pending.push(activeLookup);
        await Promise.all(pending);
      }
    },
  };
};
