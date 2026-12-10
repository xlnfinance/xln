import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { BoundedLockBusyError, createBoundedLock } from '../../support/bounded-lock';

describe('bounded-lock security hardening', () => {
  it('preserves FIFO handoff, idempotent release, and maxWaiters rejection', async () => {
    const lock = createBoundedLock({ name: 'fifo', maxWaiters: 2, acquireTimeoutMs: 1_000 });
    const order: string[] = [];
    const r1 = await lock.acquire();
    const p2 = lock.acquire().then((rel) => {
      order.push('second');
      return rel;
    });
    const p3 = lock.acquire().then((rel) => {
      order.push('third');
      return rel;
    });
    await assert.rejects(
      () => lock.acquire(),
      (err: unknown) => err instanceof BoundedLockBusyError && err.code === 'LOCK_QUEUE_FULL',
    );
    r1();
    r1();
    const r2 = await p2;
    r2();
    const r3 = await p3;
    r3();
    assert.deepEqual(order, ['second', 'third']);
  });

  it('rejects null/non-object options and invalid name, maxWaiters, or acquireTimeoutMs', () => {
    assert.throws(() => createBoundedLock(null as unknown as { name: string; maxWaiters: number; acquireTimeoutMs: number }), /BOUNDED_LOCK_OPTIONS_INVALID/);
    for (const badName of ['', '   ', 123, Symbol('x')] as unknown as string[]) {
      assert.throws(() => createBoundedLock({ name: badName, maxWaiters: 1, acquireTimeoutMs: 100 }), /BOUNDED_LOCK_NAME_INVALID/);
    }
    for (const badMax of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1' as unknown as number]) {
      assert.throws(() => createBoundedLock({ name: 'k', maxWaiters: badMax, acquireTimeoutMs: 100 }), /BOUNDED_LOCK_MAX_WAITERS_INVALID/);
    }
    for (const badTimeout of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, '100' as unknown as number]) {
      assert.throws(() => createBoundedLock({ name: 'k', maxWaiters: 1, acquireTimeoutMs: badTimeout }), /BOUNDED_LOCK_ACQUIRE_TIMEOUT_INVALID/);
    }
  });

  it('rejects prototype-inherited options fields', () => {
    const proto = { name: 'inherited', maxWaiters: 2, acquireTimeoutMs: 500 };
    const opts = Object.create(proto);
    assert.throws(() => createBoundedLock(opts), /BOUNDED_LOCK_NAME_INVALID/);
  });

  it('snapshots options so post-creation mutation cannot bypass queue or timeout bounds', async () => {
    const opts = { name: 'snap', maxWaiters: 0, acquireTimeoutMs: 1_000 };
    const lock = createBoundedLock(opts);
    opts.maxWaiters = 100;
    opts.acquireTimeoutMs = 1;
    const release = await lock.acquire();
    await assert.rejects(
      () => lock.acquire(),
      (err: unknown) => err instanceof BoundedLockBusyError && err.code === 'LOCK_QUEUE_FULL',
    );
    release();
  });

  it('safely formats Symbol and null-prototype lockName in BoundedLockBusyError', () => {
    const errSym = new BoundedLockBusyError(Symbol('s') as unknown as string, 'LOCK_QUEUE_FULL');
    assert.match(errSym.message, /^LOCK_QUEUE_FULL:Symbol\(s\)$/);
    const errNull = new BoundedLockBusyError(Object.create(null) as unknown as string, 'LOCK_ACQUIRE_TIMEOUT');
    assert.match(errNull.message, /^LOCK_ACQUIRE_TIMEOUT:\[unformattable\]$/);
  });

  it('removes timed-out waiter cleanly without evicting subsequent waiters', async () => {
    const lock = createBoundedLock({ name: 'timeout-safe', maxWaiters: 2, acquireTimeoutMs: 25 });
    const release = await lock.acquire();
    const w1 = lock.acquire();
    await new Promise((r) => setTimeout(r, 15));
    const w2 = lock.acquire();
    await assert.rejects(
      () => w1,
      (err: unknown) => err instanceof BoundedLockBusyError && err.code === 'LOCK_ACQUIRE_TIMEOUT',
    );
    release();
    const r2 = await w2;
    r2();
  });
});
