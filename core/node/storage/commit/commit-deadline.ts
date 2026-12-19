import { getPerfMs } from '../../../support/time';
import type { RuntimeReplica } from '../../../runtime/types';
import { evaluateStorageProgressDeadline } from './progress-deadline';
import type { RuntimeStorageApiDeps } from '../runtime-storage-deps';

const monotonicNowMs = (): number => Math.floor(getPerfMs());

export type RuntimeProcessGlobal = {
  env?: Record<string, string | undefined>;
  exit?: (code?: number) => never;
};

export class RuntimeStorageWriteTimeoutError extends Error {
  operationStillRunning?: boolean;
  constructor(
    readonly timeoutMs: number,
    readonly frameHeight: number,
    readonly runtimeId: string,
    readonly step: string,
  ) {
    super(
      `STORAGE_WRITE_TIMEOUT:frame=${frameHeight}:runtime=${runtimeId}:` +
      `timeoutMs=${timeoutMs}:step=${step}`,
    );
    this.name = 'RuntimeStorageWriteTimeoutError';
  }
}

export const getRuntimeProcessGlobal = (): RuntimeProcessGlobal | null => {
  const candidate = (
    globalThis as typeof globalThis & { process?: RuntimeProcessGlobal }
  ).process;
  return candidate && typeof candidate === 'object' ? candidate : null;
};

export const shouldRequireCanonicalStorageAudit = (
  runtimeProcess = getRuntimeProcessGlobal(),
): boolean => {
  const raw = String(
    runtimeProcess?.env?.['XLN_STORAGE_VERIFY_CANONICAL'] || '',
  )
    .trim()
    .toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
};

const resolveStorageWriteTimeoutMs = (): number => {
  const raw = getRuntimeProcessGlobal()?.env?.['XLN_STORAGE_WRITE_TIMEOUT_MS'];
  if (raw === undefined) return 0;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`STORAGE_WRITE_TIMEOUT_INVALID:${raw}`);
  }
  return parsed;
};

export const waitForRuntimeProcessingIdle = async (
  deps: RuntimeStorageApiDeps,
  env: RuntimeReplica,
  timeoutMs = 5_000,
): Promise<boolean> => {
  const startedAt = monotonicNowMs();
  while (true) {
    const pending = env.infrastructure?.processingPromise;
    if (!pending) return true;
    const elapsedMs = Math.max(0, monotonicNowMs() - startedAt);
    const remaining = timeoutMs - elapsedMs;
    if (remaining <= 0) return false;
    const completed = await deps.waitForPromiseBeforeTimeout(
      pending,
      remaining,
    );
    if (!completed) return false;
  }
};

export const withStorageWriteDeadline = async <T>(
  env: RuntimeReplica,
  operation: (markProgress: (step: string) => void) => Promise<T>,
): Promise<T> => {
  const timeoutMs = resolveStorageWriteTimeoutMs();
  const markRuntimeProgress = (step: string): void => {
    // activeProcessProgressAt is compared against Date.now() by bootstrap/watchdog deadlines.
    env.activeProcessProgressAt = Date.now();
    env.activeProcessProgressStep = `storage:${step}`;
  };
  if (timeoutMs <= 0) return await operation(markRuntimeProgress);

  return await new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let operationStillRunning = true;
    let lastProgressAtMs = monotonicNowMs();
    let lastProgressStep = 'start';

    const clearTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const schedule = (delayMs: number): void => {
      clearTimer();
      timer = setTimeout(() => {
        if (settled) return;
        let deadline: ReturnType<typeof evaluateStorageProgressDeadline>;
        try {
          const nowMs = Math.max(lastProgressAtMs, monotonicNowMs());
          deadline = evaluateStorageProgressDeadline(
            lastProgressAtMs,
            nowMs,
            timeoutMs,
          );
        } catch (error) {
          settled = true;
          if (operationStillRunning) {
            if (error && typeof error === 'object' && Object.isExtensible(error)) {
              (error as { operationStillRunning?: boolean }).operationStillRunning = true;
              reject(error);
            } else {
              const wrapped = new Error(
                error instanceof Error ? error.message : String(error),
                { cause: error },
              );
              (wrapped as Error & { operationStillRunning?: boolean }).operationStillRunning = true;
              reject(wrapped);
            }
            return;
          }
          reject(error);
          return;
        }
        if (!deadline.stalled) {
          schedule(deadline.remainingMs);
          return;
        }
        settled = true;
        const timeoutError = new RuntimeStorageWriteTimeoutError(
          timeoutMs,
          env.state.height,
          String(env.runtimeId || ''),
          lastProgressStep,
        );
        if (operationStillRunning) timeoutError.operationStillRunning = true;
        reject(timeoutError);
      }, delayMs);
    };
    const markProgress = (step: string): void => {
      if (settled) return;
      markRuntimeProgress(step);
      lastProgressAtMs = Math.max(lastProgressAtMs, monotonicNowMs());
      lastProgressStep = step;
      schedule(timeoutMs);
    };

    schedule(timeoutMs);
    Promise.resolve()
      .then(() => operation(markProgress))
      .then(
        value => {
          operationStillRunning = false;
          if (settled) return;
          settled = true;
          clearTimer();
          resolve(value);
        },
        (error: unknown) => {
          operationStillRunning = false;
          if (settled) return;
          settled = true;
          clearTimer();
          reject(error);
        },
      );
  });
};
