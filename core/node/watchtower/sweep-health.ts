import { errorMessage } from '../../support/boundary-guards';
import type { SerialLock } from '../../support/locks/serial-lock';
import type { createStructuredLogger } from '../../support/logger';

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
const RESOLVE_DELAY_TIMEOUT_MS = 1_000;

/**
 * Guarantees at least two sweep attempts inside the shortest active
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
});

/** Timer chain: the next tick is scheduled only after this one finished. */
export const startIntervalSweep = (options: IntervalSweepOptions): IntervalSweep => {
  const { events, log } = options;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextFireAt = Infinity;
  let nextPruneAt = Date.now() + SWEEP_PRUNE_INTERVAL_MS;
  const health = createSweepHealthTracker();

  const resolveNextDelayMs = async (): Promise<number> => {
    const resolveDelayMs = options.resolveDelayMs;
    if (!resolveDelayMs) return options.intervalMs;
    const timeoutMs = Math.min(options.intervalMs, RESOLVE_DELAY_TIMEOUT_MS);
    let delayTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const candidate = await Promise.race([
        Promise.resolve().then(() => resolveDelayMs()),
        new Promise<number>(resolve => {
          delayTimer = setTimeout(() => resolve(options.intervalMs), timeoutMs);
          delayTimer.unref?.();
        }),
      ]);
      if (!Number.isFinite(candidate)) return options.intervalMs;
      return Math.max(MIN_SWEEP_INTERVAL_MS, Math.min(options.intervalMs, Math.floor(candidate)));
    } catch {
      return options.intervalMs;
    } finally {
      if (delayTimer !== undefined) clearTimeout(delayTimer);
    }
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
    if (Object.values(outcome.fields).some(value => value > 0)) {
      if (outcome.itemErrors > 0) log.warn(events.complete, outcome.fields);
      else log.info(events.complete, outcome.fields);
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
  let pendingRearmFireAt = Infinity;

  const tick = async (): Promise<void> => {
    if (closed || running) return;
    running = true;
    pendingRearmFireAt = Infinity;
    timer = null;
    nextFireAt = Infinity;
    let sweepStartedAt = Date.now();
    try {
      await options.lock(async () => {
        sweepStartedAt = Date.now();
        await sweepOnce();
      });
    } catch (error) {
      const message = errorMessage(error);
      health.failure(message);
      log.error(events.failed, { error: message });
    } finally {
      if (!closed) {
        const cadenceMs = await resolveNextDelayMs();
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

  const rearm = (): void => {
    if (closed || !options.resolveDelayMs) return;
    void resolveNextDelayMs().then(delayMs => {
      if (closed) return;
      const targetAt = Date.now() + delayMs;
      if (running) {
        pendingRearmFireAt = Math.min(pendingRearmFireAt, targetAt);
        return;
      }
      if (targetAt < nextFireAt) {
        arm(delayMs);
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
      pendingRearmFireAt = Infinity;
      nextFireAt = Infinity;
      if (timer) clearTimeout(timer);
    },
  };
};
