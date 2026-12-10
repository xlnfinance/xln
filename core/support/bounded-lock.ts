/**
 * FIFO mutex with a bounded waiter queue and an acquire deadline.
 *
 * HTTP routes that hold a lock across chain waits (faucets) must not let
 * callers pile up: an unbounded queue grew one pending request per caller and
 * each waited behind every earlier holder. A full queue or an expired wait is
 * a typed rejection the route answers as retryable 429/503.
 */
export type BoundedLockRejection = 'LOCK_QUEUE_FULL' | 'LOCK_ACQUIRE_TIMEOUT';

const MAX_TIMEOUT_MS = 2_147_483_647;

const formatLockName = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return '[unformattable]';
  }
};

export class BoundedLockBusyError extends Error {
  readonly code: BoundedLockRejection;

  constructor(lockName: string, code: BoundedLockRejection) {
    super(`${code}:${formatLockName(lockName)}`);
    this.name = 'BoundedLockBusyError';
    this.code = code;
  }
}

export type BoundedLock = Readonly<{
  /** Resolves with this holder's release; rejects with BoundedLockBusyError. */
  acquire: () => Promise<() => void>;
}>;

type Waiter = {
  grant: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
};

export const createBoundedLock = (options: Readonly<{
  name: string;
  maxWaiters: number;
  acquireTimeoutMs: number;
}>): BoundedLock => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('BOUNDED_LOCK_OPTIONS_INVALID');
  }
  const name = Object.hasOwn(options, 'name') ? options.name : undefined;
  const maxWaiters = Object.hasOwn(options, 'maxWaiters') ? options.maxWaiters : undefined;
  const acquireTimeoutMs = Object.hasOwn(options, 'acquireTimeoutMs')
    ? options.acquireTimeoutMs
    : undefined;

  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new RangeError('BOUNDED_LOCK_NAME_INVALID');
  }
  if (
    typeof maxWaiters !== 'number' ||
    !Number.isSafeInteger(maxWaiters) ||
    maxWaiters < 0
  ) {
    throw new RangeError('BOUNDED_LOCK_MAX_WAITERS_INVALID');
  }
  if (
    typeof acquireTimeoutMs !== 'number' ||
    !Number.isSafeInteger(acquireTimeoutMs) ||
    acquireTimeoutMs <= 0 ||
    acquireTimeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new RangeError('BOUNDED_LOCK_ACQUIRE_TIMEOUT_INVALID');
  }

  let held = false;
  const waiters: Waiter[] = [];

  const handOver = (): void => {
    while (waiters.length > 0) {
      const next = waiters.shift()!;
      if (next.settled) continue;
      next.settled = true;
      if (next.timer) {
        clearTimeout(next.timer);
        next.timer = null;
      }
      next.grant();
      return;
    }
    held = false;
  };

  const releaseOnce = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      handOver();
    };
  };

  const acquire = (): Promise<() => void> => {
    if (!held) {
      held = true;
      return Promise.resolve(releaseOnce());
    }
    if (waiters.length >= maxWaiters) {
      return Promise.reject(new BoundedLockBusyError(name, 'LOCK_QUEUE_FULL'));
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        grant: () => resolve(releaseOnce()),
        timer: null,
        settled: false,
      };
      waiter.timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.timer = null;
        const idx = waiters.indexOf(waiter);
        if (idx !== -1) {
          waiters.splice(idx, 1);
        }
        reject(new BoundedLockBusyError(name, 'LOCK_ACQUIRE_TIMEOUT'));
      }, acquireTimeoutMs);
      waiters.push(waiter);
    });
  };

  return { acquire };
};
