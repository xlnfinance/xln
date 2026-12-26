import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { submitClientReport } from '@xln/frontend/lib/debug/browser-telemetry';

/**
 * High-resolution microsecond frontend event & screen-latency ring buffer.
 * Tracks route transitions -> first paint (`requestAnimationFrame`), wallet boot
 * sub-steps, and financial actions with zero polling intervals.
 *
 * Inspect live in DevTools via `window.__xlnPerf.summary()` or `.slowScreens()`.
 */
export const SCREEN_SLA_US = 1_000_000;
const MAX_EVENTS = 512;

export type PerfBenchEvent = Readonly<{
  tsUs: number;
  kind: 'screen' | 'action' | 'span' | 'event';
  name: string;
  durationUs: number;
  detail?: string;
}>;

export type PerfBenchSummaryRow = Readonly<{
  name: string;
  kind: PerfBenchEvent['kind'];
  count: number;
  lastUs: number;
  maxUs: number;
  avgUs: number;
}>;

export type XlnPerfHandle = Readonly<{
  events: () => readonly PerfBenchEvent[];
  summary: () => readonly PerfBenchSummaryRow[];
  slowScreens: (thresholdUs?: number) => readonly PerfBenchEvent[];
  clear: () => void;
}>;

const nowUs = (): number =>
  Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1_000);

const ring: PerfBenchEvent[] = [];

export function recordPerfEvent(
  kind: PerfBenchEvent['kind'],
  name: string,
  durationUs: number,
  detail?: string,
): void {
  const entry: PerfBenchEvent = {
    tsUs: nowUs(),
    kind,
    name,
    durationUs: Math.max(0, Math.round(durationUs)),
    ...(detail ? { detail } : {}),
  };
  if (ring.length >= MAX_EVENTS) ring.shift();
  ring.push(entry);
}

export function getPerfEvents(): readonly PerfBenchEvent[] {
  return [...ring];
}

export function summarizePerfEvents(): readonly PerfBenchSummaryRow[] {
  const buckets = new Map<string, { kind: PerfBenchEvent['kind']; count: number; totalUs: number; maxUs: number; lastUs: number }>();
  for (const ev of ring) {
    const key = `${ev.kind}:${ev.name}`;
    const prev = buckets.get(key);
    if (!prev) {
      buckets.set(key, { kind: ev.kind, count: 1, totalUs: ev.durationUs, maxUs: ev.durationUs, lastUs: ev.durationUs });
    } else {
      prev.count += 1;
      prev.totalUs += ev.durationUs;
      prev.maxUs = Math.max(prev.maxUs, ev.durationUs);
      prev.lastUs = ev.durationUs;
    }
  }
  return [...buckets.entries()]
    .map(([key, b]) => ({
      name: key.slice(b.kind.length + 1),
      kind: b.kind,
      count: b.count,
      lastUs: b.lastUs,
      maxUs: b.maxUs,
      avgUs: Math.round(b.totalUs / b.count),
    }))
    .sort((a, b) => b.maxUs - a.maxUs);
}

export function slowScreenEvents(thresholdUs = SCREEN_SLA_US): readonly PerfBenchEvent[] {
  return ring.filter(ev => ev.kind === 'screen' && ev.durationUs >= thresholdUs);
}

export function clearPerfEvents(): void {
  ring.length = 0;
}

declare global {
  interface Window {
    __xlnPerf?: XlnPerfHandle;
  }
}

export function installXlnPerfHandle(): void {
  if (typeof window === 'undefined') return;
  if (window.__xlnPerf) return;
  window.__xlnPerf = {
    events: getPerfEvents,
    summary: summarizePerfEvents,
    slowScreens: slowScreenEvents,
    clear: clearPerfEvents,
  };
}

/** Measures each route change through commit + first paint in microseconds (zero intervals). */
export function RoutePerfTracker(): null {
  const location = useLocation();
  const routeKey = location.pathname;
  const startedUsRef = useRef<number>(nowUs());
  const lastRouteRef = useRef<string>('');

  if (lastRouteRef.current !== routeKey) {
    lastRouteRef.current = routeKey;
    startedUsRef.current = nowUs();
  }

  useEffect(() => {
    installXlnPerfHandle();
    const startUs = startedUsRef.current;
    let wentHidden = typeof document !== 'undefined' && document.visibilityState !== 'visible';
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') wentHidden = true;
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    let cleanupRaf2: (() => void) | undefined;
    const raf1 = requestAnimationFrame(() => {
      const raf2 = requestAnimationFrame(() => {
        if (wentHidden || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return;
        const durationUs = nowUs() - startUs;
        recordPerfEvent('screen', routeKey, durationUs);
        if (durationUs >= SCREEN_SLA_US) {
          submitClientReport({
            kind: 'perf_investigate',
            severity: 'warn',
            action: `screen:${routeKey}`,
            phase: 'first_paint',
            durationMs: Math.round(durationUs / 1_000),
            tier: 'investigate_500ms',
            message: `SLOW_SCREEN:${routeKey}:${durationUs}us`,
            spans: [{ step: 'route_to_paint', startMs: 0, durationMs: Math.round(durationUs / 1_000) }],
            env: { route: routeKey, durationUs },
          });
        }
      });
      cleanupRaf2 = () => cancelAnimationFrame(raf2);
    });
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      cancelAnimationFrame(raf1);
      cleanupRaf2?.();
    };
  }, [routeKey]);

  return null;
}
