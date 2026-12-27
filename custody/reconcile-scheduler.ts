import type { Database } from 'bun:sqlite';
import { reconcile, type ReconcileOptions } from './reconcile';

export type ReconcileHealthStatus = Readonly<{
  ok: boolean;
  checkedAt: number;
  error: string | null;
}>;

export type ReconcileSchedulerOptions = Readonly<{
  db: Database;
  intervalMs?: number;
  quickCheckEvery?: number;
  runReconcile?: (db: Database, registryPathOverride?: string, options?: ReconcileOptions) => { ok: boolean };
  onAlert: (status: ReconcileHealthStatus) => void;
  now?: () => number;
}>;

export const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;
const DEFAULT_QUICK_CHECK_EVERY = 10;

/**
 * Periodically reconciles internal Custody balances against the journal and
 * emits an operator error alert whenever conservation or integrity fails.
 * Non-throwing on mismatch so the loop keeps reporting degraded health.
 */
export const createReconcileScheduler = ({
  db,
  intervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
  quickCheckEvery = DEFAULT_QUICK_CHECK_EVERY,
  runReconcile = reconcile,
  onAlert,
  now = Date.now,
}: ReconcileSchedulerOptions) => {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`CUSTODY_RECONCILE_INTERVAL_INVALID:${intervalMs}`);
  }
  if (!Number.isSafeInteger(quickCheckEvery) || quickCheckEvery <= 0) {
    throw new Error(`CUSTODY_RECONCILE_QUICK_CHECK_EVERY_INVALID:${quickCheckEvery}`);
  }
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let stopped = false;
  let tickCount = 0;
  let latest: ReconcileHealthStatus = { ok: false, checkedAt: 0, error: 'NOT_CHECKED' };

  const emitAlert = (status: ReconcileHealthStatus): void => {
    try {
      onAlert(status);
    } catch {
      // Never let an alerting callback overwrite the reconciliation verdict or fire duplicate alerts.
    }
  };

  const runOnce = (): ReconcileHealthStatus => {
    if (stopped || running) return latest;
    running = true;
    const prev = latest;
    const quickCheck = tickCount % quickCheckEvery === 0;
    tickCount += 1;
    try {
      const report = runReconcile(db, undefined, { quickCheck });
      const checkedAt = now();
      if (report.ok) {
        latest = { ok: true, checkedAt, error: null };
      } else {
        latest = { ok: false, checkedAt, error: 'UNRESOLVED_WITHDRAWALS' };
        if (prev.ok || prev.error !== latest.error) emitAlert(latest);
      }
    } catch (error) {
      const checkedAt = now();
      const message = error instanceof Error ? error.message : String(error);
      latest = { ok: false, checkedAt, error: message };
      if (prev.ok || prev.error !== latest.error) emitAlert(latest);
    } finally {
      running = false;
    }
    return latest;
  };

  const start = (): ReconcileHealthStatus => {
    if (stopped) return latest;
    const initial = runOnce();
    if (!timer) {
      timer = setInterval(() => {
        runOnce();
      }, intervalMs);
      timer.unref?.();
    }
    return initial;
  };

  const stop = (): void => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return {
    start,
    stop,
    runOnce,
    status: (): ReconcileHealthStatus => latest,
  };
};
