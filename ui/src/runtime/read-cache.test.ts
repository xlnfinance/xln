import { expect, test } from 'bun:test';
import {
  clearAdapterReadCache,
  createAdapterReadCache,
  getAdapterReadCache,
  syncAdapterReadCache,
} from './read-cache';
import { isAdapterReadEffectCurrent } from './hooks';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const deferred = <T,>(): Deferred<T> => {
  let resolve: ((value: T) => void) | undefined;
  let reject: ((reason?: unknown) => void) | undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  if (!resolve || !reject) throw new Error('DEFERRED_INIT_FAILED');
  return { promise, resolve, reject };
};

test('coalesces rapid height ticks onto one in-flight read and reports original height for catch-up', async () => {
  const cache = createAdapterReadCache(8);
  const h1 = deferred<string>();
  let calls = 0;

  const flight1 = cache.read('balance', 1, 'connected', () => {
    calls += 1;
    return h1.promise;
  });
  const flight2 = cache.read('balance', 2, 'connected', async () => {
    calls += 1;
    return 'should-join-1';
  });
  const flight3 = cache.read('balance', 3, 'connected', async () => {
    calls += 1;
    return 'should-join-1-too';
  });
  expect(calls).toBe(1);
  expect(flight1.height).toBe(1);
  expect(flight2.height).toBe(1);
  expect(flight3.height).toBe(1);

  h1.resolve('v1');
  expect(await Promise.all([flight1.promise, flight2.promise, flight3.promise])).toEqual(['v1', 'v1', 'v1']);
  expect(cache.get<string>('balance', 1)).toEqual({ hit: true, value: 'v1' });
  expect(cache.get<string>('balance', 3)).toEqual({ hit: false });

  // Catch-up read at height 3 runs once and caches under height 3.
  const catchUp = cache.read('balance', 3, 'connected', async () => {
    calls += 1;
    return 'v3';
  });
  expect(catchUp.height).toBe(3);
  expect(await catchUp.promise).toBe('v3');
  expect(calls).toBe(2);
  expect(cache.get<string>('balance', 3)).toEqual({ hit: true, value: 'v3' });
});

test('resets cache and fences in-flight reads on height rollback (H10 -> H2 -> H10)', async () => {
  const cache = createAdapterReadCache(8);
  await cache.read('balance', 10, 'connected', async () => 'old-10').promise;
  expect(cache.get<string>('balance', 10)).toEqual({ hit: true, value: 'old-10' });

  const oldFlight = deferred<string>();
  const pendingOld = cache.read('claims', 10, 'connected', () => oldFlight.promise);

  // Height rolls back on remote reconnect: get() misses on height mismatch, observeHeight() resets cache & generation.
  expect(cache.get<string>('balance', 2)).toEqual({ hit: false });
  cache.observeHeight(2);
  expect(await cache.read('balance', 2, 'connected', async () => 'v2').promise).toBe('v2');
  expect(cache.size()).toBe(1);
  expect(cache.get<string>('balance', 2)).toEqual({ hit: true, value: 'v2' });

  oldFlight.resolve('pre-rollback-claims');
  expect(await pendingOld.promise).toBe('pre-rollback-claims');
  expect(cache.get<string>('claims', 10)).toEqual({ hit: false });

  const fresh = await cache.read('balance', 10, 'connected', async () => 'new-10').promise;
  expect(fresh).toBe('new-10');
  expect(cache.get<string>('balance', 10)).toEqual({ hit: true, value: 'new-10' });
});

test('reset clears cached values and fences pre-reconnect in-flight reads', async () => {
  const cache = createAdapterReadCache(8);
  const oldFlight = deferred<string>();
  const pending = cache.read('balance', 5, 'connected', () => oldFlight.promise);
  cache.reset();
  oldFlight.resolve('stale-before-reconnect');
  expect(await pending.promise).toBe('stale-before-reconnect');
  expect(cache.get<string>('balance', 5)).toEqual({ hit: false });
});

test('invalidate advances epoch, deduplicates concurrent fresh reads, and keeps caching across later heights', async () => {
  const cache = createAdapterReadCache(8);
  let calls = 0;

  expect(await cache.read('orders', 5, 'connected', async () => `r${++calls}`).promise).toBe('r1');
  expect(cache.get<string>('orders', 5)).toEqual({ hit: true, value: 'r1' });

  cache.invalidate('orders');
  expect(cache.get<string>('orders', 5)).toEqual({ hit: false });

  const refresh = deferred<string>();
  const first = cache.read('orders', 5, 'connected', () => {
    calls += 1;
    return refresh.promise;
  });
  const second = cache.read('orders', 5, 'connected', async () => {
    calls += 1;
    return 'should-join';
  });
  expect(calls).toBe(2);
  refresh.resolve('r2');
  expect(await Promise.all([first.promise, second.promise])).toEqual(['r2', 'r2']);
  expect(cache.get<string>('orders', 5)).toEqual({ hit: true, value: 'r2' });

  expect(await cache.read('orders', 6, 'connected', async () => `r${++calls}`).promise).toBe('r3');
  expect(calls).toBe(3);
  expect(cache.get<string>('orders', 6)).toEqual({ hit: true, value: 'r3' });
});

test('pre-invalidation in-flight response never repopulates invalidated cache', async () => {
  const cache = createAdapterReadCache(8);
  const slow = deferred<string>();

  const pending = cache.read('claims', 10, 'connected', () => slow.promise);
  cache.invalidate('claims');
  slow.resolve('stale');
  expect(await pending.promise).toBe('stale');
  expect(cache.get<string>('claims', 10)).toEqual({ hit: false });
});

test('bounds cache size with LRU eviction while keeping accessed keys hot', async () => {
  const cache = createAdapterReadCache(3);
  await cache.read('a', 1, 'connected', async () => 'A').promise;
  await cache.read('b', 1, 'connected', async () => 'B').promise;
  await cache.read('c', 1, 'connected', async () => 'C').promise;
  expect(cache.size()).toBe(3);

  // Touch 'a' so 'b' becomes least-recently used.
  expect(cache.get<string>('a', 1)).toEqual({ hit: true, value: 'A' });
  await cache.read('d', 1, 'connected', async () => 'D').promise;
  expect(cache.size()).toBe(3);
  expect(cache.get<string>('b', 1)).toEqual({ hit: false });
  expect(cache.get<string>('a', 1)).toEqual({ hit: true, value: 'A' });
  expect(cache.get<string>('c', 1)).toEqual({ hit: true, value: 'C' });
  expect(cache.get<string>('d', 1)).toEqual({ hit: true, value: 'D' });
});

test('observeHeight clears two-key cache on rollback including H0 so old entries never hit', async () => {
  const cache = createAdapterReadCache(8);
  await cache.read('k1', 5, 'connected', async () => 'old-H5').promise;
  await cache.read('k2', 10, 'connected', async () => 'old-H10').promise;
  const genBefore = cache.generation();
  cache.observeHeight(5);
  expect(cache.generation()).toBeGreaterThan(genBefore);
  expect(cache.size()).toBe(0);
  expect(cache.get<string>('k1', 5)).toEqual({ hit: false });
  expect(cache.get<string>('k2', 10)).toEqual({ hit: false });

  await cache.read('k0', 0, 'connected', async () => 'old-H0').promise;
  await cache.read('k5', 5, 'connected', async () => 'at-H5').promise;
  cache.observeHeight(0);
  expect(cache.get<string>('k0', 0)).toEqual({ hit: false });
});

test('syncAdapterReadCache resets cache across disconnect/reconnect even with no mounted hooks', async () => {
  const adapter: { status: 'connected' | 'error' | 'connecting'; currentHeight: number } = {
    status: 'connected',
    currentHeight: 10,
  };
  const cache = getAdapterReadCache(adapter);
  await cache.read('k', 10, 'connected', async () => 'before-disconnect').promise;
  expect(cache.get<string>('k', 10)).toEqual({ hit: true, value: 'before-disconnect' });

  adapter.status = 'error';
  syncAdapterReadCache(adapter);
  adapter.status = 'connecting';
  syncAdapterReadCache(adapter);
  adapter.status = 'connected';
  syncAdapterReadCache(adapter);
  expect(getAdapterReadCache(adapter).get<string>('k', 10)).toEqual({ hit: false });

  clearAdapterReadCache(adapter);
});

test('rejected coalesced read clears inFlight so catch-up read at newer height succeeds', async () => {
  const cache = createAdapterReadCache(8);
  const h1 = deferred<string>();
  const first = cache.read('entity', 1, 'connected', () => h1.promise);
  const joined = cache.read('entity', 2, 'connected', async () => 'unused');
  expect(joined.height).toBe(1);
  h1.reject(new Error('H1_NOT_FOUND'));
  await expect(first.promise).rejects.toThrow('H1_NOT_FOUND');
  await expect(joined.promise).rejects.toThrow('H1_NOT_FOUND');

  // Release handler ran before caller catch-up; fresh H2 read succeeds.
  const catchUp = cache.read('entity', 2, 'connected', async () => 'H2_READY');
  expect(catchUp.height).toBe(2);
  expect(await catchUp.promise).toBe('H2_READY');
});

test('read() at a lower height never triggers a false rollback wipe or generation bump', async () => {
  const cache = createAdapterReadCache(8);
  await cache.read('live', 10, 'connected', async () => 'v10').promise;
  cache.observeHeight(10);
  const genBefore = cache.generation();

  expect(await cache.read('stale-effect', 9, 'connected', async () => 'v9').promise).toBe('v9');
  expect(cache.generation()).toBe(genBefore);
  expect(cache.get<string>('live', 10)).toEqual({ hit: true, value: 'v10' });
});

test('cache generations are globally unique across separate adapter caches', () => {
  const first = createAdapterReadCache(4);
  const second = createAdapterReadCache(4);
  expect(second.generation()).not.toBe(first.generation());
});

test('isAdapterReadEffectCurrent rejects null, replaced, disconnected, status-mismatched, and stale-height effects', () => {
  const active = { status: 'connected' as const };
  const other = { status: 'connected' as const };
  const disconnected = { status: 'error' as const };
  const live = { height: 10, adapterStatus: 'connected' };
  const expected = { height: 10, status: 'connected' };

  expect(isAdapterReadEffectCurrent(live, expected, null, active)).toBe(false);
  expect(isAdapterReadEffectCurrent(live, expected, other, active)).toBe(false);
  expect(isAdapterReadEffectCurrent(live, expected, disconnected, disconnected)).toBe(false);
  expect(isAdapterReadEffectCurrent({ height: 10, adapterStatus: 'connecting' }, expected, active, active)).toBe(false);
  expect(isAdapterReadEffectCurrent({ height: 11, adapterStatus: 'connected' }, expected, active, active)).toBe(false);
  expect(isAdapterReadEffectCurrent(live, expected, active, active)).toBe(true);
});
