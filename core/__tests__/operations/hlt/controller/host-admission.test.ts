import { expect, test } from 'bun:test';
import { HostAdmissionQueue, HostWaveTracker } from '../../../../scripts/operations/hlt/lanes/host-batch';

test('out-of-order waves enter each Runtime queue before the host acknowledges them', async () => {
  const host = new HostAdmissionQueue();
  const queued: number[] = [];
  const second = host.submit(1, () => { queued.push(1); });
  expect(queued).toEqual([]);
  const first = host.submit(0, () => { queued.push(0); });
  await Promise.all([first, second]);
  expect(queued).toEqual([0, 1]);
  expect(host.nextWave).toBe(2);
  expect(host.busy).toBeFalse();
  await expect(host.submit(0, () => { queued.push(-1); })).rejects.toThrow('WAVE_REPLAY');
  expect(queued).toEqual([0, 1]);
});

test('setup retains its active wave while awaiting commitment and rejects a concurrent duplicate', async () => {
  const host = new HostAdmissionQueue();
  const gate = Promise.withResolvers<void>();
  const queued: number[] = [];
  const first = host.submit(0, () => { queued.push(0); return gate.promise; });
  const next = host.submit(1, () => { queued.push(1); });
  await expect(host.submit(0, () => { queued.push(-1); })).rejects.toThrow('WAVE_REPLAY:wave=0:next=0');
  expect(queued).toEqual([0]);
  expect(host.busy).toBeTrue();
  expect(host.nextWave).toBe(0);
  gate.resolve();
  await Promise.all([first, next]);
  expect(queued).toEqual([0, 1]);
  expect(host.busy).toBeFalse();
});

test('a partial enqueue fails the current, waiting and future waves without retrying the prefix', async () => {
  const host = new HostAdmissionQueue();
  const failed = new Error('RUNTIME_MEMPOOL_FULL');
  const queued: number[] = [];
  const later = host.submit(1, () => { queued.push(3); });
  const current = host.submit(0, () => {
    queued.push(1);
    throw failed;
  });
  const future = host.submit(2, () => { queued.push(4); });
  const results = await Promise.allSettled([current, later, future]);
  for (const result of results) {
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') expect(result.reason).toBe(failed);
  }
  expect(host.nextWave).toBe(0);
  expect(queued).toEqual([1]);
});

test('a decode failure before the missing wave was staged releases its waiting successors', async () => {
  const host = new HostAdmissionQueue();
  const later = host.submit(1, () => { throw new Error('unreachable'); });
  const original = host.fail(new Error('HLT_HOST_RUNTIME_INPUT_BATCH_INVALID'));
  expect(host.fail(new Error('later'))).toBe(original);
  await expect(later).rejects.toThrow('HLT_HOST_RUNTIME_INPUT_BATCH_INVALID');
});

test('a later wave failing first cancels the earlier wait and preserves the original error', async () => {
  const waves = new HostWaveTracker();
  const earlier = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  waves.signal.addEventListener('abort', () => earlier.reject(new Error('secondary')), { once: true });
  waves.track(earlier.promise, performance.now());
  waves.track(later.promise, performance.now());
  const result = waves.finish();
  later.reject(new Error('first failure'));
  await expect(result).rejects.toThrow('first failure');
  expect(waves.signal.aborted).toBeTrue();
  await expect(waves.finish()).rejects.toThrow('first failure');
});

test('disconnecting a pending wave fails the FIFO and releases all its successors', async () => {
  const host = new HostAdmissionQueue();
  const controller = new AbortController();
  const admitted: number[] = [];
  const second = host.submit(1, () => { admitted.push(1); }, controller.signal);
  const third = host.submit(2, () => { admitted.push(2); });
  const settled = Promise.allSettled([second, third]);
  controller.abort();
  for (const result of await settled) {
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') expect(result.reason.message).toContain('WAVE_ABORTED:1');
  }
  await expect(host.submit(0, () => { admitted.push(0); })).rejects.toThrow('WAVE_ABORTED:1');
  expect(admitted).toEqual([]);
});

test('a completed request can disconnect without cancelling the following waves', async () => {
  const host = new HostAdmissionQueue();
  const controller = new AbortController();
  const first = host.submit(0, () => {}, controller.signal);
  controller.abort();
  await first;
  await host.submit(1, () => {});
  expect(host.nextWave).toBe(2);
});
