import { getRecentBrowserErrors, submitClientReport } from '@xln/frontend/lib/debug/browser-telemetry';
import { getAdapter } from './adapter';

export type PerfAppSnapshot = { booting: boolean; chainSync: unknown; vaultCount: number };
let readAppSnapshot: (() => PerfAppSnapshot) | null = null;
export function registerPerfAppSnapshotReader(reader: () => PerfAppSnapshot): void {
  readAppSnapshot = reader;
}

/**
 * Owner SLA thresholds:
 * - >= 500 ms: automatically investigated (`perf_investigate`) with step waterfall.
 * - >= 1,000 ms (or still running at 1s / 10s / 60s): hard debug dump (`perf_hard_debug` /
 *   `action_stalled`) capturing browser/runtime/locks/network environment into the shared
 *   durable server pool (`/api/debug/events/ingest` -> `/api/debug/reports`).
 */
export const PERF_INVESTIGATE_MS = 500;
export const PERF_HARD_DEBUG_MS = 1_000;
const STALL_DUMP_SCHEDULE_MS = [1_000, 10_000, 60_000] as const;

export type PerfSpan = { step: string; startMs: number; durationMs: number };

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

async function collectEnvSnapshot(phase: string): Promise<Record<string, unknown>> {
  const app = readAppSnapshot ? readAppSnapshot() : null;
  const adapter = getAdapter();
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & {
    connection?: { effectiveType?: string; rtt?: number; downlink?: number };
    deviceMemory?: number;
  }) : undefined;
  const perfMem = typeof performance !== 'undefined'
    ? (performance as Performance & { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } }).memory
    : undefined;
  let heldLocks: string[] = [];
  let pendingLocks: string[] = [];
  if (typeof navigator !== 'undefined' && typeof navigator.locks?.query === 'function') {
    try {
      const locks = await Promise.race([
        navigator.locks.query(),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 250)),
      ]);
      if (locks) {
        heldLocks = (locks.held ?? []).map(lock => `${lock.mode}:${lock.name ?? 'anon'}`).slice(0, 16);
        pendingLocks = (locks.pending ?? []).map(lock => `${lock.mode}:${lock.name ?? 'anon'}`).slice(0, 16);
      }
    } catch {
      // Ignore lock query errors in restricted sandboxes.
    }
  }
  return {
    phase,
    online: nav?.onLine ?? null,
    userAgent: nav?.userAgent?.slice(0, 200) ?? '',
    deviceMemoryGB: nav?.deviceMemory ?? null,
    heapUsedMB: perfMem?.usedJSHeapSize ? Math.round(perfMem.usedJSHeapSize / 1_048_576) : null,
    connection: nav?.connection
      ? { effectiveType: nav.connection.effectiveType, rtt: nav.connection.rtt, downlink: nav.connection.downlink }
      : null,
    adapter: adapter
      ? {
          mode: adapter.mode,
          status: adapter.status,
          height: adapter.currentHeight,
          commandReady: adapter.commandReady,
          commandReadyReason: adapter.commandReadyReason,
        }
      : null,
    booting: app?.booting ?? false,
    chainSync: app?.chainSync ?? null,
    vaultCount: app?.vaultCount ?? 0,
    heldLocks,
    pendingLocks,
    recentErrors: getRecentBrowserErrors(),
  };
}

export async function withPerfWatchdog<T>(
  action: string,
  fn: (mark: (step: string) => void) => Promise<T>,
  options?: { initialPhase?: string },
): Promise<T> {
  const startedAt = nowMs();
  let currentPhase = options?.initialPhase ?? 'start';
  let phaseStartedAt = startedAt;
  const spans: PerfSpan[] = [];
  let finished = false;

  const mark = (step: string): void => {
    const t = nowMs();
    if (currentPhase && currentPhase !== step) {
      spans.push({ step: currentPhase, startMs: Math.round(phaseStartedAt - startedAt), durationMs: Math.round(t - phaseStartedAt) });
    }
    currentPhase = step;
    phaseStartedAt = t;
  };

  const timers = STALL_DUMP_SCHEDULE_MS.map(delayMs => {
    const timer = setTimeout(() => {
      if (finished) return;
      const elapsed = Math.round(nowMs() - startedAt);
      const snapshotPhase = currentPhase;
      const snapshotSpans = [
        ...spans,
        { step: snapshotPhase, startMs: Math.round(phaseStartedAt - startedAt), durationMs: Math.round(nowMs() - phaseStartedAt) },
      ];
      void collectEnvSnapshot(snapshotPhase).then(env => {
        if (finished) return;
        submitClientReport({
          kind: 'action_stalled',
          severity: delayMs >= 10_000 ? 'error' : 'warn',
          action,
          phase: snapshotPhase,
          durationMs: elapsed,
          tier: delayMs >= 60_000 ? 'hard_debug_60s' : delayMs >= 10_000 ? 'hard_debug_10s' : 'hard_debug_1s',
          message: `ACTION_STALLED:${action}:${elapsed}ms:phase=${snapshotPhase}`,
          spans: snapshotSpans,
          env,
        });
      });
    }, delayMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    return timer;
  });

  try {
    const result = await fn(mark);
    const totalMs = Math.round(nowMs() - startedAt);
    spans.push({ step: currentPhase, startMs: Math.round(phaseStartedAt - startedAt), durationMs: Math.round(nowMs() - phaseStartedAt) });
    if (totalMs >= PERF_INVESTIGATE_MS) {
      const hard = totalMs >= PERF_HARD_DEBUG_MS;
      const env = hard ? await collectEnvSnapshot(currentPhase) : { phase: currentPhase, online: typeof navigator !== 'undefined' ? navigator.onLine : null };
      submitClientReport({
        kind: hard ? 'perf_hard_debug' : 'perf_investigate',
        severity: hard ? 'error' : 'warn',
        action,
        phase: currentPhase,
        durationMs: totalMs,
        tier: hard ? 'hard_debug_1s' : 'investigate_500ms',
        message: `${hard ? 'SLOW_ACTION_HARD_DEBUG' : 'SLOW_ACTION_INVESTIGATE'}:${action}:${totalMs}ms:phase=${currentPhase}`,
        spans,
        env,
      });
    }
    return result;
  } catch (error) {
    const totalMs = Math.round(nowMs() - startedAt);
    spans.push({ step: currentPhase, startMs: Math.round(phaseStartedAt - startedAt), durationMs: Math.round(nowMs() - phaseStartedAt) });
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    const env = await collectEnvSnapshot(currentPhase);
    submitClientReport({
      kind: 'perf_hard_debug',
      severity: 'error',
      action,
      phase: currentPhase,
      durationMs: totalMs,
      tier: 'action_failed',
      message: `ACTION_FAILED:${action}:${totalMs}ms:phase=${currentPhase}:${message}`,
      ...(stack ? { stack } : {}),
      spans,
      env,
    });
    throw error;
  } finally {
    finished = true;
    for (const timer of timers) clearTimeout(timer);
  }
}
