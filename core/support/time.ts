type RuntimePerformance = Pick<Performance, 'now'>;
type RuntimeGlobal = typeof globalThis & { performance?: RuntimePerformance };

/**
 * External wall clock for orchestration and diagnostics, never consensus.
 * `performance.timeOrigin + performance.now()` is no substitute: browsers stop it while the computer sleeps.
 */
export const getWallClockMs = (): number => Date.now();

/** Monotonic clock for measuring infrastructure latency. */
export const getPerfMs = (): number => {
  const perf = typeof globalThis !== 'undefined'
    ? (globalThis as RuntimeGlobal).performance
    : undefined;
  if (perf && typeof perf.now === 'function') return perf.now();
  if (typeof process !== 'undefined' && typeof process.hrtime === 'function') {
    const [seconds, nanoseconds] = process.hrtime();
    return seconds * 1_000 + Math.floor(nanoseconds / 1_000_000);
  }
  return 0;
};
