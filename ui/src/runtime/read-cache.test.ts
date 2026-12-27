import { expect, test } from 'bun:test';
import { createAdapterReadCache } from './read-cache';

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

test('isolates in-flight reads by height and refuses stale height overwrites', async () => {
  const cache = createAdapterReadCache(8);
  const h1 = deferred<string>();
  const h2 = deferred<string>();
  let calls = 0;

  const p1 = cache.read('balance', 1, 'connected', () => {
    calls += 1;
    return h1.promise;
  });
  const p2 = cache.read('balance', 2, 'connected', () => {
    calls += 1;
    return h2.promise;
  });
  expect(calls).toBe(2);

  h2.resolve('v2');
  expect(await p2).toBe('v2');
  expect(cache.get<string>('balance', 2)).toEqual({ hit: true, value: 'v2' });

  h1.resolve('v1');
  expect(await p1).toBe('v1');
  expect(cache.get<string>('balance', 2)).toEqual({ hit: true, value: 'v2' });
  expect(cache.get<string>('balance', 1)).toEqual({ hit: false });
});

test('invalidate advances epoch, deduplicates concurrent fresh reads, and keeps caching across later heights', async () => {
  const cache = createAdapterReadCache(8);
  let calls = 0;

  expect(await cache.read('orders', 5, 'connected', async () => `r${++calls}`)).toBe('r1');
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
  expect(await Promise.all([first, second])).toEqual(['r2', 'r2']);
  expect(cache.get<string>('orders', 5)).toEqual({ hit: true, value: 'r2' });

  expect(await cache.read('orders', 6, 'connected', async () => `r${++calls}`)).toBe('r3');
  expect(calls).toBe(3);
  expect(cache.get<string>('orders', 6)).toEqual({ hit: true, value: 'r3' });
});

test('pre-invalidation in-flight response never repopulates invalidated cache', async () => {
  const cache = createAdapterReadCache(8);
  const slow = deferred<string>();

  const pending = cache.read('claims', 10, 'connected', () => slow.promise);
  cache.invalidate('claims');
  slow.resolve('stale');
  expect(await pending).toBe('stale');
  expect(cache.get<string>('claims', 10)).toEqual({ hit: false });
});

test('bounds cache size with LRU eviction while keeping accessed keys hot', async () => {
  const cache = createAdapterReadCache(3);
  await cache.read('a', 1, 'connected', async () => 'A');
  await cache.read('b', 1, 'connected', async () => 'B');
  await cache.read('c', 1, 'connected', async () => 'C');
  expect(cache.size()).toBe(3);

  // Touch 'a' so 'b' becomes least-recently used.
  expect(cache.get<string>('a', 1)).toEqual({ hit: true, value: 'A' });
  await cache.read('d', 1, 'connected', async () => 'D');
  expect(cache.size()).toBe(3);
  expect(cache.get<string>('b', 1)).toEqual({ hit: false });
  expect(cache.get<string>('a', 1)).toEqual({ hit: true, value: 'A' });
  expect(cache.get<string>('c', 1)).toEqual({ hit: true, value: 'C' });
  expect(cache.get<string>('d', 1)).toEqual({ hit: true, value: 'D' });
});
