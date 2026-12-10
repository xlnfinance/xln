import type { RuntimeReplica } from '../../../runtime/types';
import { evaluateStorageProgressDeadline } from './progress-deadline';
import type { RuntimeStorageApiDeps } from '../runtime-storage-deps';

export const MAX_STORAGE_WRITE_TIMEOUT_MS = 2_147_483_647;
const STRICT_DECIMAL_UINT_RE = /^\d+$/;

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

export type RuntimeProcessGlobal = {
  env?: Record<string, string | undefined>;
  exit?: (code?: number) => never;
};

export class RuntimeStorageWriteTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly frameHeight: number,
    readonly runtimeId: string,
    readonly step: string,
  ) {
    super(
      `STORAGE_WRITE_TIMEOUT:frame=${safeFormatValue(frameHeight)}:runtime=${safeFormatValue(runtimeId)}:` +
      `timeoutMs=${safeFormatValue(timeoutMs)}:step=${safeFormatValue(step)}`,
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
  const env = runtimeProcess?.env;
  if (!env || typeof env !== 'object' || !Object.hasOwn(env, 'XLN_STORAGE_VERIFY_CANONICAL')) {
    return false;
  }
  const candidate = env['XLN_STORAGE_VERIFY_CANONICAL'];
  if (typeof candidate !== 'string') return false;
  const raw = candidate.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
};

const resolveStorageWriteTimeoutMs = (): number => {
  const env = getRuntimeProcessGlobal()?.env;
  if (!env || typeof env !== 'object' || !Object.hasOwn(env, 'XLN_STORAGE_WRITE_TIMEOUT_MS')) {
    return 0;
  }
  const raw = env['XLN_STORAGE_WRITE_TIMEOUT_MS'];
  if (raw === undefined) return 0;
  if (typeof raw !== 'string') {
    throw new RangeError(`STORAGE_WRITE_TIMEOUT_INVALID:${safeFormatValue(raw)}`);
  }
  const trimmed = raw.trim();
  if (!STRICT_DECIMAL_UINT_RE.test(trimmed)) {
    throw new RangeError(`STORAGE_WRITE_TIMEOUT_INVALID:${raw}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_STORAGE_WRITE_TIMEOUT_MS) {
    throw new RangeError(`STORAGE_WRITE_TIMEOUT_INVALID:${raw}`);
  }
  return parsed;
};

export const waitForRuntimeProcessingIdle = async (
  deps: RuntimeStorageApiDeps,
  env: RuntimeReplica,
  timeoutMs = 5_000,
): Promise<boolean> => {
  if (
    typeof timeoutMs !== 'number'
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs <= 0
    || timeoutMs > MAX_STORAGE_WRITE_TIMEOUT_MS
  ) {
    throw new RangeError(`STORAGE_IDLE_TIMEOUT_INVALID:${safeFormatValue(timeoutMs)}`);
  }
  const startedAt = Date.now();
  while (true) {
    const pending = env?.infrastructure?.processingPromise;
    if (!pending) return true;
    const elapsed = Math.max(0, Date.now() - startedAt);
    const remaining = timeoutMs - elapsed;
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
    env.activeProcessProgressAt = Date.now();
    env.activeProcessProgressStep = `storage:${safeFormatValue(step)}`;
  };
  if (timeoutMs <= 0) return await operation(markRuntimeProgress);

  return await new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let lastProgressAtMs = Date.now();
    let lastProgressStep = 'start';

    const clearTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const schedule = (delayMs: number): void => {
      clearTimer();
      const boundedDelay = Number.isFinite(delayMs)
        ? Math.min(MAX_STORAGE_WRITE_TIMEOUT_MS, Math.max(0, Math.floor(delayMs)))
        : 0;
      timer = setTimeout(() => {
        if (settled) return;
        let deadline: ReturnType<typeof evaluateStorageProgressDeadline>;
        try {
          deadline = evaluateStorageProgressDeadline(
            lastProgressAtMs,
            Date.now(),
            timeoutMs,
          );
        } catch (error) {
          settled = true;
          reject(error);
          return;
        }
        if (!deadline.stalled) {
          schedule(deadline.remainingMs);
          return;
        }
        settled = true;
        reject(
          new RuntimeStorageWriteTimeoutError(
            timeoutMs,
            env.state.height,
            safeFormatValue(env.runtimeId || ''),
            lastProgressStep,
          ),
        );
      }, boundedDelay);
    };
    const markProgress = (step: string): void => {
      if (settled) return;
      markRuntimeProgress(step);
      lastProgressAtMs = Date.now();
      lastProgressStep = safeFormatValue(step);
      schedule(timeoutMs);
    };

    schedule(timeoutMs);
    Promise.resolve()
      .then(() => operation(markProgress))
      .then(
        value => {
          if (settled) return;
          settled = true;
          clearTimer();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimer();
          reject(error);
        },
      );
  });
};
