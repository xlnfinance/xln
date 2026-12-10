export type BootstrapProgressDeadlineEvaluation = Readonly<{
  progressed: boolean;
  signature: string;
  lastProgressAt: number;
  idleMs: number;
  stalled: boolean;
}>;

const safeFormatValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

/** Observe causal state before deciding whether its idle deadline expired. */
export const evaluateBootstrapProgressDeadline = (
  previous: Readonly<{ signature: string; lastProgressAt: number }>,
  currentSignature: string,
  now: number,
  timeoutMs: number,
): BootstrapProgressDeadlineEvaluation => {
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
    throw new Error(`BOOTSTRAP_PROGRESS_PREVIOUS_INVALID:${safeFormatValue(previous)}`);
  }
  if (!Object.hasOwn(previous, 'signature') || typeof previous.signature !== 'string') {
    throw new Error(`BOOTSTRAP_PROGRESS_SIGNATURE_INVALID:${safeFormatValue((previous as { signature?: unknown }).signature)}`);
  }
  if (typeof currentSignature !== 'string') {
    throw new Error(`BOOTSTRAP_PROGRESS_SIGNATURE_INVALID:${safeFormatValue(currentSignature)}`);
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error(`BOOTSTRAP_PROGRESS_NOW_INVALID:${safeFormatValue(now)}`);
  }
  if (!Object.hasOwn(previous, 'lastProgressAt') || !Number.isSafeInteger(previous.lastProgressAt) || previous.lastProgressAt < 0) {
    throw new Error(`BOOTSTRAP_PROGRESS_LAST_AT_INVALID:${safeFormatValue((previous as { lastProgressAt?: unknown }).lastProgressAt)}`);
  }
  if (now < previous.lastProgressAt) {
    throw new Error(
      `BOOTSTRAP_PROGRESS_CLOCK_REGRESSION:previous=${previous.lastProgressAt}:now=${now}`,
    );
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`BOOTSTRAP_PROGRESS_TIMEOUT_INVALID:${safeFormatValue(timeoutMs)}`);
  }
  const progressed = currentSignature !== previous.signature;
  const lastProgressAt = progressed ? now : previous.lastProgressAt;
  const idleMs = now - lastProgressAt;
  return {
    progressed,
    signature: currentSignature,
    lastProgressAt,
    idleMs,
    stalled: idleMs >= timeoutMs,
  };
};

/** Track each contiguous Runtime-work segment, including remotely delivered follow-ups. */
export const updateBootstrapWorkStartedAt = (
  previousStartedAt: number | null,
  hasWork: boolean,
  now: number,
  activeProcessProgressAt?: number,
): number | null => {
  if (typeof hasWork !== 'boolean') {
    throw new Error(`BOOTSTRAP_WORK_HAS_WORK_INVALID:${safeFormatValue(hasWork)}`);
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error(`BOOTSTRAP_WORK_NOW_INVALID:${safeFormatValue(now)}`);
  }
  if (!hasWork) return null;
  if (activeProcessProgressAt !== undefined) {
    if (!Number.isSafeInteger(activeProcessProgressAt) || activeProcessProgressAt < 0) {
      throw new Error(`BOOTSTRAP_PROCESS_PROGRESS_AT_INVALID:${safeFormatValue(activeProcessProgressAt)}`);
    }
    if (activeProcessProgressAt > now) {
      throw new Error(
        `BOOTSTRAP_PROCESS_PROGRESS_CLOCK_INVALID:progress=${activeProcessProgressAt}:now=${now}`,
      );
    }
  }
  if (previousStartedAt === null) return activeProcessProgressAt ?? now;
  if (!Number.isSafeInteger(previousStartedAt) || previousStartedAt < 0) {
    throw new Error(`BOOTSTRAP_WORK_STARTED_AT_INVALID:${safeFormatValue(previousStartedAt)}`);
  }
  if (now < previousStartedAt) {
    throw new Error(`BOOTSTRAP_WORK_CLOCK_INVALID:started=${previousStartedAt}:now=${now}`);
  }
  // Each completed operational process phase starts one bounded window. This
  // is not semantic bootstrap progress: a phase that runs for the full timeout
  // still fails even if unrelated work remains continuously queued.
  return Math.max(previousStartedAt, activeProcessProgressAt ?? previousStartedAt);
};

/**
 * A detached bootstrap batch is not semantic progress, but it owns a separate
 * bounded execution window. This prevents the semantic idle deadline from
 * killing a Runtime frame that is still completing deterministically.
 */
export const isBootstrapWorkWithinDeadline = (
  workStartedAt: number | null,
  now: number,
  timeoutMs: number,
): boolean => {
  if (workStartedAt === null) return false;
  if (!Number.isSafeInteger(workStartedAt) || workStartedAt < 0) {
    throw new Error(`BOOTSTRAP_WORK_STARTED_AT_INVALID:${safeFormatValue(workStartedAt)}`);
  }
  if (!Number.isSafeInteger(now) || now < workStartedAt) {
    throw new Error(`BOOTSTRAP_WORK_CLOCK_INVALID:started=${workStartedAt}:now=${safeFormatValue(now)}`);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`BOOTSTRAP_WORK_TIMEOUT_INVALID:${safeFormatValue(timeoutMs)}`);
  }
  return now - workStartedAt < timeoutMs;
};
