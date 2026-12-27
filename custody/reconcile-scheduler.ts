import type { Database } from 'bun:sqlite';
import { reconcile } from './reconcile';

export type ReconcileHealthStatus = Readonly<{
  ok: boolean;
  checkedAt: number;
  error: string | null;
}>;

export type ReconcileSchedulerOptions = Readonly<{
  db: Database;
  intervalMs?: number;
  runReconcile?: (db: Database) => { ok: boolean };
  onAlert: (status: ReconcileHealthStatus) => void;
  now?: () => number;
}>;

export const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;

/**
 * Periodically reconciles internal Custody balances against the journal and
 * emits an operator error alert whenever conservation or integrity fails.
 * Non-throwing on mismatch so the loop keeps reporting degraded health.
 */
export const createReconcileScheduler = ({
  db,
  intervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
  runReconcile = reconcile,
  onAlert,
  now = Date.now,
}: ReconcileSchedulerOptions) => {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`CUSTODY_RECONCILE_INTERVAL_INVALID:${intervalMs}`);
  }
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let stopped = false;
  let latest: ReconcileHealthStatus = { ok: false, checkedAt: 0, error: 'NOT_CHECKED' };

  const runOnce = (): ReconcileHealthStatus => {
    if (stopped || running) return latest;
    running = true;
    const prev = latest;
    try {
      const report = runReconcile(db);
      const checkedAt = now();
      if (report.ok) {
        latest = { ok: true, checkedAt, error: null };
      } else {
        latest = { ok: false, checkedAt, error: 'UNRESOLVED_WITHDRAWALS' };
        if (prev.ok || prev.error !== latest.error) onAlert(latest);
      }
    } catch (error) {
      const checkedAt = now();
      const message = error instanceof Error ? error.message : String(error);
      latest = { ok: false, checkedAt, error: message };
      if (prev.ok || prev.error !== latest.error) onAlert(latest);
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
