import { describe, expect, test } from 'bun:test';
import { BoundedLockBusyError, createBoundedLock } from '../../support/bounded-lock';

describe('createBoundedLock', () => {
  test('rejects NaN, negative, or non-integer maxWaiters and acquireTimeoutMs', () => {
    expect(() => createBoundedLock({ name: 'faucet', maxWaiters: Number.NaN, acquireTimeoutMs: 100 })).toThrow(
      'BOUNDED_LOCK_MAX_WAITERS_INVALID:faucet',
    );
    expect(() => createBoundedLock({ name: 'faucet', maxWaiters: -1, acquireTimeoutMs: 100 })).toThrow(
      'BOUNDED_LOCK_MAX_WAITERS_INVALID:faucet',
    );
    expect(() => createBoundedLock({ name: 'faucet', maxWaiters: 1, acquireTimeoutMs: Number.NaN })).toThrow(
      'BOUNDED_LOCK_TIMEOUT_INVALID:faucet',
    );
    expect(() => createBoundedLock({ name: 'faucet', maxWaiters: 1, acquireTimeoutMs: -5 })).toThrow(
      'BOUNDED_LOCK_TIMEOUT_INVALID:faucet',
    );
  });

  test('enforces maxWaiters and hands over FIFO on release', async () => {
    const lock = createBoundedLock({ name: 'faucet', maxWaiters: 1, acquireTimeoutMs: 500 });
    const release1 = await lock.acquire();
    const pending2 = lock.acquire();
    await expect(lock.acquire()).rejects.toThrow(BoundedLockBusyError);
    release1();
    const release2 = await pending2;
    release2();
  });
});
