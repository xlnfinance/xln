export type BoundedLockRejection = 'LOCK_QUEUE_FULL' | 'LOCK_ACQUIRE_TIMEOUT';

export class BoundedLockBusyError extends Error {
  readonly code: BoundedLockRejection;

  constructor(lockName: string, code: BoundedLockRejection) {
    super(`${code}:${lockName}`);
    this.name = 'BoundedLockBusyError';
    this.code = code;
  }
}

export type BoundedLock = Readonly<{
  /** Resolves with this holder's release; rejects with BoundedLockBusyError. */
  acquire: () => Promise<() => void>;
}>;

type Waiter = { grant: () => void; timer: ReturnType<typeof setTimeout> | null };

export const createBoundedLock = (options: Readonly<{
  name: string;
  maxWaiters: number;
  acquireTimeoutMs: number;
}>): BoundedLock => {
  if (typeof options.maxWaiters !== 'number' || !Number.isSafeInteger(options.maxWaiters) || options.maxWaiters < 0) {
    throw new Error(`BOUNDED_LOCK_MAX_WAITERS_INVALID:${options.name}`);
  }
  if (
    typeof options.acquireTimeoutMs !== 'number' ||
    !Number.isSafeInteger(options.acquireTimeoutMs) ||
    options.acquireTimeoutMs < 0
  ) {
    throw new Error(`BOUNDED_LOCK_TIMEOUT_INVALID:${options.name}`);
  }

  let held = false;
  const waiters: Waiter[] = [];

  const handOver = (): void => {
    const next = waiters.shift();
    if (!next) {
      held = false;
      return;
    }
    if (next.timer) clearTimeout(next.timer);
    next.grant();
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
    if (waiters.length >= options.maxWaiters) {
      return Promise.reject(new BoundedLockBusyError(options.name, 'LOCK_QUEUE_FULL'));
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { grant: () => resolve(releaseOnce()), timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(new BoundedLockBusyError(options.name, 'LOCK_ACQUIRE_TIMEOUT'));
      }, options.acquireTimeoutMs);
      waiters.push(waiter);
    });
  };

  return { acquire };
};
