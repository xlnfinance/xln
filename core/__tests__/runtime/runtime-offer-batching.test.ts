import { expect, setSystemTime, test } from 'bun:test';
import { createEmptyEnv, hasRuntimeWork, waitForRuntimeProcessingIdle } from '../../runtime';
import { waitForPromiseBeforeTimeout } from '../../runtime/loop/loop-drain';
import { createRuntimeFrameTransaction, publishRuntimeFrameTransaction } from '../../runtime/frame/transaction';
import { createRuntimeLifecycleApi, type RuntimeLoopConfig } from '../../runtime/loop/loop-lifecycle';
import { enqueueRuntimeInput } from '../../runtime/mempool/input-queue';
import { resolveNextWallClockWakeTimestamp } from '../../runtime/mempool/work';
import { yieldRuntimeIoTurn } from '../../runtime/replica/platform';
import type { RuntimeInput } from '../../runtime/types';
import { sleep } from '../../support/boundary-guards';
import { getPerfMs, getWallClockMs } from '../../support/time';
import type { EntityTx } from '../../types/entity-tx';

const trader = '0x' + '1'.repeat(64);
const hub = '0x' + '2'.repeat(64);
const signerId = '0x' + '3'.repeat(40);

function offer(offerId: string): EntityTx {
  return {
    type: 'placeSwapOffer',
    data: {
      counterpartyEntityId: hub, offerId, giveTokenId: 2, giveTokenDecimals: 18, giveAmount: 10_000_000n,
      wantTokenId: 1, wantTokenDecimals: 18, wantAmount: 25_000_000n, maxFee: 0n, minNetReceive: 25_000_000n,
    },
  };
}

function command(...entityTxs: EntityTx[]): RuntimeInput {
  return { runtimeTxs: [], entityInputs: [{ entityId: trader, signerId, entityTxs }] };
}

function peerAck(): RuntimeInput {
  return command({
    type: 'accountInput',
    data: {
      kind: 'ack', fromEntityId: hub, toEntityId: trader,
      domain: { chainId: 31337, depositoryAddress: '0x' + '4'.repeat(40) },
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 20 },
      ack: { height: 1, frameHash: '0x' + '5'.repeat(64), frameHanko: '0x1234' },
    },
  });
}

// Exercise real ingress, wakeups, queue timestamps and shutdown. The frame
// processor only detaches and records the FIFO selected by the scheduler.
function recorder(config?: RuntimeLoopConfig) {
  const env = createEmptyEnv(null);
  const frames: RuntimeInput[] = [];
  const first = Promise.withResolvers<number>();
  const loop = createRuntimeLifecycleApi({
    hasRuntimeWork,
    waitForRuntimeProcessingIdle,
    getNextWallClockWakeTimestamp: resolveNextWallClockWakeTimestamp,
    async processRuntime(runtime) {
      frames.push(runtime.runtimeMempool);
      runtime.runtimeMempool = { runtimeTxs: [], entityInputs: [] };
      first.resolve(getPerfMs());
    },
  });
  loop.startRuntimeLoop(env, config);
  return {
    env, frames, loop,
    async firstFrame(timeoutMs: number): Promise<number> {
      expect(await waitForPromiseBeforeTimeout(first.promise, timeoutMs)).toBe(true);
      return first.promise;
    },
    async stop(timeoutMs = 1_500): Promise<void> {
      expect(await loop.stopRuntimeLoopAndWait(env, timeoutMs)).toBe(true);
      expect(env.infrastructure?.halted).not.toBe(true);
    },
  };
}

test('a peer ACK wakes an offer batch before its deadline and preserves FIFO order', async () => {
  const run = recorder({ offerBatchMs: 600 });
  try {
    const inputs = [command(offer('one')), command(offer('two')), peerAck(), command(offer('three'))];
    const started = getPerfMs();
    enqueueRuntimeInput(run.env, inputs[0]!);
    await yieldRuntimeIoTurn();
    expect(run.frames).toHaveLength(0);
    enqueueRuntimeInput(run.env, inputs[1]!);
    await yieldRuntimeIoTurn();
    expect(run.frames).toHaveLength(0);
    // The ACK is inside the FIFO, so checking just the first or last row fails.
    enqueueRuntimeInput(run.env, inputs[2]!);
    enqueueRuntimeInput(run.env, inputs[3]!);
    expect(await run.firstFrame(400) - started).toBeLessThan(600);
    expect(run.frames.map(frame => frame.entityInputs)).toEqual([inputs.flatMap(input => input.entityInputs)]);
  } finally {
    await run.stop();
  }
});

test('later offers do not reset the first deadline or rewrite the ingress timestamp', async () => {
  const run = recorder({ offerBatchMs: 600 });
  try {
    const a = command(offer('early'));
    const b = command(offer('late'));
    const started = getPerfMs();
    enqueueRuntimeInput(run.env, a);
    await sleep(320);
    expect(run.frames).toHaveLength(0);
    enqueueRuntimeInput(run.env, b);
    const queuedAt = run.env.runtimeMempool.queuedAt;
    expect(queuedAt).toBeDefined();
    // A sliding deadline would take 600 ms more. A missing delay flushes now.
    const flushed = await run.firstFrame(480);
    expect(flushed - started).toBeGreaterThanOrEqual(570);
    expect(run.frames).toEqual([{
      runtimeTxs: [], entityInputs: [...a.entityInputs, ...b.entityInputs], queuedAt,
    }]);
  } finally {
    await run.stop();
  }
});

test('the offer window overlaps the frame interval and starts at the first ingress', async () => {
  const run = recorder({ offerBatchMs: 600 });
  try {
    if (!run.env.infrastructure) throw new Error('TEST_RUNTIME_INFRASTRUCTURE_MISSING');
    run.env.runtimeConfig = { minFrameDelayMs: 450, loopIntervalMs: 1 };
    run.env.infrastructure.lastFrameStartedAt = getPerfMs();
    const first = command(offer('during-frame-delay'));
    const second = command(offer('near-deadline'));
    const started = getPerfMs();
    enqueueRuntimeInput(run.env, first);
    await sleep(320);
    expect(run.frames).toHaveLength(0);
    enqueueRuntimeInput(run.env, second);
    const queuedAt = run.env.runtimeMempool.queuedAt;
    const elapsed = await run.firstFrame(510) - started;
    expect(elapsed).toBeGreaterThanOrEqual(570);
    expect(run.frames).toEqual([{
      runtimeTxs: [], entityInputs: [...first.entityInputs, ...second.entityInputs], queuedAt,
    }]);
  } finally {
    await run.stop();
  }
});

test.each([false, true])('a deferred prefix cannot inherit a new window (same input object %s)', async reuse => {
  const run = recorder({ offerBatchMs: 600 });
  try {
    const older = command(offer('deferred'));
    const newer = reuse ? older : command(offer('during-frame'));
    enqueueRuntimeInput(run.env, older);
    const frame = createRuntimeFrameTransaction(run.env);
    enqueueRuntimeInput(run.env, newer);
    publishRuntimeFrameTransaction(frame);
    await run.firstFrame(400);
    expect(run.frames.map(input => input.entityInputs)).toEqual([[...older.entityInputs, ...newer.entityInputs]]);
  } finally {
    await run.stop();
  }
});

const unrelated: ReadonlyArray<readonly [string, RuntimeInput]> = [
  ['Runtime work', { runtimeTxs: [{ type: 'checkpointBarrier', data: {} }], entityInputs: [] }],
  ['a local wake', command()],
  ['a routed offer', {
    runtimeTxs: [],
    entityInputs: [{ entityId: trader, signerId, from: hub, entityTxs: [offer('remote')] }],
  }],
  ['a validator precommit accompanying an offer', {
    runtimeTxs: [],
    entityInputs: [{
      entityId: trader, signerId, hashPrecommits: new Map([[signerId, ['0x1234']]]),
      entityTxs: [offer('vote')],
    }],
  }],
  ['a mixed Entity command', command(offer('second'), {
    type: 'proposeCancelSwap', data: { counterpartyEntityId: hub, offerId: 'first' },
  })],
];

for (const [name, input] of unrelated) {
  test(name + ' interrupts the offer wait without dropping either input', async () => {
    const run = recorder({ offerBatchMs: 600 });
    try {
      const queued = command(offer('first'));
      enqueueRuntimeInput(run.env, queued);
      await yieldRuntimeIoTurn();
      expect(run.frames).toHaveLength(0);
      enqueueRuntimeInput(run.env, input);
      await run.firstFrame(400);
      expect(run.frames).toHaveLength(1);
      expect(run.frames[0]?.runtimeTxs).toEqual(input.runtimeTxs);
      expect(run.frames[0]?.entityInputs).toEqual([...queued.entityInputs, ...input.entityInputs]);
    } finally {
      await run.stop();
    }
  });
}

test('stop interrupts an offer wait, retaining untouched inputs until explicit resume', async () => {
  const run = recorder({ offerBatchMs: 600 });
  try {
    const submitted = command(offer('resume'));
    enqueueRuntimeInput(run.env, submitted);
    await yieldRuntimeIoTurn();
    expect(run.frames).toHaveLength(0);
    const pending = structuredClone(run.env.runtimeMempool);
    await run.stop(400);
    expect(run.env.infrastructure?.lifecyclePhase).toBe('quiescing');
    await sleep(640);
    expect(run.frames).toHaveLength(0);
    expect(run.env.runtimeMempool).toEqual(pending);
    run.loop.resumeRuntimeLoop(run.env, { offerBatchMs: 600 });
    await run.firstFrame(400);
    expect(run.frames).toEqual([pending]);
    expect(run.env.runtimeMempool.entityInputs).toHaveLength(0);
  } finally {
    await run.stop();
  }
});

for (const config of [undefined, { offerBatchMs: 0 }]) {
  test('an isolated offer runs immediately ' + (config ? 'with zero batching' : 'by default'), async () => {
    const run = recorder(config);
    try {
      const submitted = command(offer('now'));
      enqueueRuntimeInput(run.env, submitted);
      await yieldRuntimeIoTurn();
      expect(run.frames.map(frame => frame.entityInputs)).toEqual([submitted.entityInputs]);
    } finally {
      await run.stop();
    }
  });
}

test('a malformed offer wait is rejected before the loop starts', () => {
  for (const offerBatchMs of [-1, 0.1, Number.NaN, Number.POSITIVE_INFINITY, 1_001]) {
    expect(() => recorder({ offerBatchMs })).toThrow('RUNTIME_OFFER_BATCH_MS_INVALID');
  }
});

for (const key of ['maxEntityInputsPerFrame', 'maxEntityTxsPerFrame'] as const) {
  test(`a full frame skips the remaining offer wait at ${key}`, async () => {
    const run = recorder({ offerBatchMs: 600, [key]: 2 });
    try {
      const first = command(offer('first'));
      const second = command(offer('second'));
      enqueueRuntimeInput(run.env, first);
      await yieldRuntimeIoTurn();
      expect(run.frames).toHaveLength(0);
      enqueueRuntimeInput(run.env, second);
      await run.firstFrame(400);
      expect(run.frames[0]?.entityInputs).toEqual([...first.entityInputs, ...second.entityInputs]);
    } finally {
      await run.stop();
    }
  });
}

test('a deadline that passed while the computer slept is served within seconds of its waking', async () => {
  const env = createEmptyEnv(null);
  const served = Promise.withResolvers<void>();
  let dueAt: number | null = getWallClockMs() + 3_600_000;
  const loop = createRuntimeLifecycleApi({
    waitForRuntimeProcessingIdle,
    hasRuntimeWork: () => dueAt !== null && dueAt <= getWallClockMs(),
    getNextWallClockWakeTimestamp: () => dueAt,
    async processRuntime() {
      dueAt = null;
      served.resolve();
    },
  });
  loop.startRuntimeLoop(env);
  try {
    await yieldRuntimeIoTurn();
    // The system clock moved on; timers and `performance` stood still.
    setSystemTime(dueAt + 1);
    expect(await waitForPromiseBeforeTimeout(served.promise, 8_000)).toBe(true);
  } finally {
    setSystemTime();
    expect(await loop.stopRuntimeLoopAndWait(env, 1_500)).toBe(true);
  }
}, 12_000);
