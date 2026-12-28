import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, ZeroHash, keccak256, toUtf8Bytes } from 'ethers';

import { Depository__factory } from '../../../../jurisdictions/typechain-types/index.ts';
import { deserializeTaggedJson, safeStringify } from '../../../protocol/serialization';
import { encryptTowerPayloadForWatchSeed } from '../../../node/storage/recovery/bundle/crypto';
import type { TowerAppointmentV1 } from '../../../node/storage/recovery/bundle/types';
import { startStandaloneWatchtowerServer, type StandaloneWatchtowerServer } from '../../../node/watchtower/standalone-server';
import { createStructuredLogger, registerStructuredLogSink } from '../../../support/logger';
import {
  adaptiveWatchtowerDelayMs,
  createSweepHealthTracker,
  createSerialLock,
  startIntervalSweep,
} from '../../../node/watchtower/sweep-health';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describe('watchtower sweep health', () => {
  test('fails health after consecutive sweep errors and recovers only on success', () => {
    const health = createSweepHealthTracker(3);
    health.failure('rpc-1');
    health.failure('rpc-2');
    expect(health.snapshot()).toEqual({
      healthy: true,
      consecutiveFailures: 2,
      lastError: 'rpc-2',
    });
    health.failure('rpc-3');
    expect(health.snapshot().healthy).toBe(false);
    health.success();
    expect(health.snapshot()).toEqual({ healthy: true, consecutiveFailures: 0 });
  });
});

type FakeRpc = { url: string; maxConcurrentCalls: () => number; release: () => void; calls: () => number };

/** A JSON-RPC node whose `eth_call` (Depository._accounts) blocks until released. */
const startBlockingRpc = (): FakeRpc => {
  const depository = Depository__factory.createInterface();
  const idleAccount = depository.encodeFunctionResult('_accounts', [
    0n, 0n, 0n, 0, 0, ZeroHash, ZeroHash, false, 0n, ZeroHash, false, ZeroHash, ZeroHash, ZeroHash, false,
  ]);
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  let released = false;
  const waiters: Array<() => void> = [];
  const result = async (method: string): Promise<unknown> => {
    if (method === 'eth_blockNumber') return '0x10';
    if (method === 'eth_getBlockByNumber') return { timestamp: '0x10' };
    if (method !== 'eth_call') throw new Error(`UNEXPECTED_RPC_METHOD:${method}`);
    calls += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (!released) await new Promise<void>(resolve => waiters.push(resolve));
    inFlight -= 1;
    return idleAccount;
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      const body = deserializeTaggedJson(await request.text()) as { id: number; method: string };
      return new Response(safeStringify({ jsonrpc: '2.0', id: body.id, result: await result(body.method) }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  cleanups.push(() => { server.stop(true); });
  return {
    url: `http://127.0.0.1:${server.port}/`,
    maxConcurrentCalls: () => maxInFlight,
    calls: () => calls,
    release: () => {
      released = true;
      for (const resolve of waiters.splice(0)) resolve();
    },
  };
};

const idleLastResortAppointment = async (rpcUrl: string, label = 'idle'): Promise<TowerAppointmentV1> => {
  const runtimeId = Wallet.createRandom().address.toLowerCase();
  const lookupKey = keccak256(toUtf8Bytes(`tower:operator-lock:${label}:${rpcUrl}`));
  return {
    type: 'tower_appointment',
    version: 1,
    towerMode: 'delayed_last_resort',
    lookupKey,
    slot: 0,
    bundle: {
      version: 1,
      runtimeId,
      lookupKey,
      height: 1,
      createdAt: 1_717_171_716_000,
      bundleHash: keccak256(toUtf8Bytes('bundle:operator-lock')),
      iv: '0x1234',
      ciphertext: '0xabcd',
    },
    lastResortPayload: {
      triggerHint: 'chain:31337:acct:operator-lock',
      // The account has no dispute, so the sweep skips before decrypting.
      encryptedRemedy: await encryptTowerPayloadForWatchSeed('{}', `0x${'ee'.repeat(32)}`),
      watch: {
        rpcUrl,
        chainId: 31337,
        depositoryAddress: `0x${'11'.repeat(20)}`,
        watchedEntityId: `0x${'aa'.repeat(32)}`,
        counterentity: `0x${'bb'.repeat(32)}`,
      },
      actionKind: 'counter_dispute_only',
      appointmentSequence: 1,
      proofNonce: 1,
      proofBodyHash: `0x${'dd'.repeat(32)}`,
      responseMode: 'last_resort',
      lastResortWindowSeconds: 8,
    },
    ownerProof: { runtimeId, signedAt: Date.now(), signature: '0xdead' },
  };
};

const startTower = (rpcUrl: string, scheduled: boolean): StandaloneWatchtowerServer => {
  const dbPath = mkdtempSync(join(tmpdir(), 'xln-watchtower-sweep-lock-'));
  const server = startStandaloneWatchtowerServer({
    host: '127.0.0.1',
    port: 0,
    towerId: 'tower-sweep-lock',
    dbPath: join(dbPath, 'tower.level'),
    towerPrivateKey: Wallet.createRandom().privateKey,
    enableLastResortAgent: scheduled,
    allowAnyDepositoryDev: true,
    enableOperatorApi: true,
    sweepIntervalMs: 1_000,
    allowedRpcUrls: [rpcUrl],
  });
  cleanups.push(async () => {
    await server.close();
    rmSync(dbPath, { recursive: true, force: true });
  });
  return server;
};

const postOperatorSweep = (tower: StandaloneWatchtowerServer): Promise<Response> =>
  fetch(`http://127.0.0.1:${tower.server.port}/api/watchtower/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({}),
  });

test('the operator sweep waits for the running scheduled sweep', async () => {
  const rpc = startBlockingRpc();
  // Both sweeps accept this RPC regardless of how the allowlist reaches them.
  const previousAllowlist = process.env['XLN_WATCHTOWER_ALLOWED_RPC_URLS'];
  process.env['XLN_WATCHTOWER_ALLOWED_RPC_URLS'] = rpc.url;
  cleanups.push(() => {
    if (previousAllowlist === undefined) delete process.env['XLN_WATCHTOWER_ALLOWED_RPC_URLS'];
    else process.env['XLN_WATCHTOWER_ALLOWED_RPC_URLS'] = previousAllowlist;
  });
  const tower = startTower(rpc.url, true);
  await tower.store.upsertAppointment(await idleLastResortAppointment(rpc.url));

  // The scheduled sweep is now blocked inside the RPC call.
  while (rpc.calls() === 0) await Bun.sleep(25);
  const operatorSweep = postOperatorSweep(tower);
  await Bun.sleep(300);
  // Two concurrent sweeps could send the same counter-dispute twice from one
  // wallet nonce lane; the operator call must queue behind the running one.
  expect(rpc.maxConcurrentCalls()).toBe(1);
  rpc.release();
  expect((await operatorSweep).status).toBe(200);
  expect(rpc.maxConcurrentCalls()).toBe(1);
});

test('the operator sweep uses the configured RPC allowlist', async () => {
  const rpc = startBlockingRpc();
  rpc.release();
  const tower = startTower(rpc.url, false);
  await tower.store.upsertAppointment(await idleLastResortAppointment(rpc.url));

  const response = await postOperatorSweep(tower);
  expect(response.status).toBe(200);
  // Only the private key was forwarded before, so this RPC was refused.
  expect(await response.json()).toEqual({ ok: true, scanned: 1, submitted: 0, skipped: 1, errors: 0 });
});

test('idle last-resort appointment skips block-number and timestamp RPCs', async () => {
  const methods: string[] = [];
  const depository = Depository__factory.createInterface();
  const idleAccount = depository.encodeFunctionResult('_accounts', [
    0n, 0n, 0n, 0, 0, ZeroHash, ZeroHash, false, 0n, ZeroHash, false, ZeroHash, ZeroHash, ZeroHash, false,
  ]);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      const body = deserializeTaggedJson(await request.text()) as { id: number; method: string };
      methods.push(body.method);
      if (body.method !== 'eth_call') throw new Error(`UNEXPECTED_IDLE_RPC:${body.method}`);
      return new Response(safeStringify({ jsonrpc: '2.0', id: body.id, result: idleAccount }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  cleanups.push(() => { server.stop(true); });
  const rpcUrl = `http://127.0.0.1:${server.port}/`;
  const tower = startTower(rpcUrl, false);
  await tower.store.upsertAppointment(await idleLastResortAppointment(rpcUrl, 'skip-block-reads'));

  const response = await postOperatorSweep(tower);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, scanned: 1, submitted: 0, skipped: 1, errors: 0 });
  expect(methods).toEqual(['eth_call']);
});

test('a sweep is unhealthy only when every item failed', async () => {
  const runSweeps = async (items: number, itemErrors: number) => {
    const sweep = startIntervalSweep({
      intervalMs: 1,
      lock: createSerialLock(),
      log: createStructuredLogger('watchtower.sweep_health_test'),
      events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
      prune: async () => undefined,
      run: async () => ({ items, itemErrors, fields: {} }),
    });
    cleanups.push(() => sweep.close());
    await Bun.sleep(60);
    sweep.close();
    return sweep.health();
  };
  expect(await runSweeps(3, 1)).toEqual({ healthy: true, consecutiveFailures: 0, itemErrors: 1 });
  expect(await runSweeps(2, 2)).toMatchObject({ healthy: false, lastError: 'TEST_ERRORS:2' });
  expect(await runSweeps(0, 0)).toEqual({ healthy: true, consecutiveFailures: 0 });
});

test('sweeps with the same outcome give one line until the outcome changes', async () => {
  const lines: unknown[] = [];
  cleanups.push(registerStructuredLogSink(event => {
    if (event.scope === 'watchtower.sweep_repeat_test') lines.push([event.message, event['submitted'], event['error']]);
  }));
  let sweeps = 0;
  const sweep = startIntervalSweep({
    intervalMs: 1,
    lock: createSerialLock(),
    log: createStructuredLogger('watchtower.sweep_repeat_test'),
    events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
    prune: async () => undefined,
    run: async () => {
      sweeps += 1;
      if (sweeps > 6) throw new Error('store closed');
      return { items: 1, itemErrors: 0, fields: { scanned: 1, submitted: sweeps === 4 ? 1 : 0 } };
    },
  });
  cleanups.push(() => sweep.close());
  while (sweeps < 10) await Bun.sleep(5);
  expect(lines).toEqual([
    ['test.complete', 0, undefined],
    ['test.complete', 1, undefined],
    ['test.complete', 0, undefined],
    ['test.failed', undefined, 'store closed'],
  ]);
});

test('one appointment whose RPC the tower refuses does not make the tower unhealthy', async () => {
  const rpc = startBlockingRpc();
  rpc.release();
  const tower = startTower(rpc.url, true);
  await tower.store.upsertAppointment(await idleLastResortAppointment(rpc.url, 'healthy'));
  // Stored before ingress refused unlisted RPCs; every sweep errors on it.
  await tower.store.upsertAppointment(await idleLastResortAppointment('https://unlisted.example/rpc', 'refused'));

  type Health = { ok: boolean; sweep: { consecutiveFailures: number; itemErrors?: number } };
  const readHealth = async (): Promise<Health> =>
    await (await fetch(`http://127.0.0.1:${tower.server.port}/healthz`)).json() as Health;
  let health = await readHealth();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && (health.sweep.itemErrors ?? 0) === 0) {
    await Bun.sleep(200);
    health = await readHealth();
  }
  expect(health.sweep.itemErrors).toBe(1);
  // Wallets refuse to appoint a tower whose /healthz is not ok; three such
  // sweeps used to flip it for every user.
  await Bun.sleep(3_500);
  const later = await fetch(`http://127.0.0.1:${tower.server.port}/healthz`);
  expect(later.status).toBe(200);
  expect(await later.json()).toMatchObject({ ok: true, sweep: { healthy: true, consecutiveFailures: 0, itemErrors: 1 } });
}, 30_000);

test('adaptiveWatchtowerDelayMs guarantees two sweeps inside short last-resort windows', () => {
  expect(adaptiveWatchtowerDelayMs(30_000, null)).toBe(30_000);
  expect(adaptiveWatchtowerDelayMs(30_000, 60)).toBe(30_000);
  expect(adaptiveWatchtowerDelayMs(30_000, 30)).toBe(15_000);
  expect(adaptiveWatchtowerDelayMs(30_000, 10)).toBe(5_000);
  expect(adaptiveWatchtowerDelayMs(30_000, 1)).toBe(500);
  expect(adaptiveWatchtowerDelayMs(30_000, 0.1)).toBe(250);
});

test('RC4: completing sweep never clobbers an earlier rearm deadline scheduled mid-sweep', async () => {
  const times: number[] = [];
  let releaseFirstRun: (() => void) | null = null;
  let firstRunEntered: (() => void) | null = null;
  const firstRunStarted = new Promise<void>(resolve => { firstRunEntered = resolve; });
  let delay = 1_000;
  let firstRun = true;
  const sweep = startIntervalSweep({
    intervalMs: 5_000,
    events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
    log: createStructuredLogger('test.watchtower.rearm'),
    lock: createSerialLock(),
    prune: async () => undefined,
    resolveDelayMs: async () => delay,
    run: async () => {
      times.push(Date.now());
      if (firstRun) {
        firstRun = false;
        firstRunEntered?.();
        await new Promise<void>(resolve => { releaseFirstRun = resolve; });
      }
      return { items: 1, itemErrors: 0, fields: {} };
    },
  });
  cleanups.push(() => sweep.close());
  // Wait for sweep #1 to enter (triggered by initial rearm at delay=1_000ms).
  await firstRunStarted;
  // Schedule an urgent rearm (delay=1_000ms) while sweep #1 runs.
  delay = 1_000;
  sweep.rearm();
  await Bun.sleep(50);
  // Switch delay to 5_000ms and let sweep #1 finish. The earlier 1_000ms rearm MUST survive.
  delay = 5_000;
  releaseFirstRun?.();
  await Bun.sleep(1_350);
  sweep.close();
  expect(times.length).toBeGreaterThanOrEqual(2);
});

test('RC5: adaptive watchtower scheduling runs overdue sweep promptly relative to sweep start time', async () => {
  const completions: number[] = [];
  const starts: number[] = [];
  let first = true;
  const sweep = startIntervalSweep({
    intervalMs: 5_000,
    events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
    log: createStructuredLogger('test.watchtower.cadence'),
    lock: createSerialLock(),
    prune: async () => undefined,
    resolveDelayMs: async () => 1_000,
    run: async () => {
      starts.push(Date.now());
      if (first) {
        first = false;
        // Exceed the 1_000ms cadence so the next sweep is immediately overdue.
        await Bun.sleep(1_150);
      }
      completions.push(Date.now());
      return { items: 1, itemErrors: 0, fields: {} };
    },
  });
  cleanups.push(() => sweep.close());
  await Bun.sleep(1_050);
  // Give sweep #1 time to finish (1_150ms) and sweep #2 to start promptly (<350ms later, not 1_000ms later).
  await Bun.sleep(1_450);
  sweep.close();
  expect(starts.length).toBeGreaterThanOrEqual(2);
  expect(starts[1]! - completions[0]!).toBeLessThan(350);
});

test('RC6: mid-sweep rearm never spawns overlapping ticks or a zero-delay spin loop', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const starts: number[] = [];
  const completions: number[] = [];
  let firstEntered: (() => void) | null = null;
  let releaseFirst: (() => void) | null = null;
  const firstStarted = new Promise<void>(resolve => { firstEntered = resolve; });
  let first = true;
  const sweep = startIntervalSweep({
    intervalMs: 5_000,
    events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
    log: createStructuredLogger('test.watchtower.no_overlap'),
    lock: createSerialLock(),
    prune: async () => undefined,
    resolveDelayMs: async () => 1_000,
    run: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      starts.push(Date.now());
      if (first) {
        first = false;
        firstEntered?.();
        await new Promise<void>(resolve => { releaseFirst = resolve; });
      } else {
        await Bun.sleep(100);
      }
      completions.push(Date.now());
      inFlight -= 1;
      return { items: 1, itemErrors: 0, fields: {} };
    },
  });
  cleanups.push(() => sweep.close());
  await firstStarted;
  // Simulate multiple appointments arriving during a slow sweep (> cadenceMs).
  sweep.rearm();
  sweep.rearm();
  await Bun.sleep(1_200);
  releaseFirst?.();
  // Let overdue sweep #2 finish and fast sweep #3 fire with a normal ~900ms gap.
  await Bun.sleep(1_400);
  sweep.close();
  expect(maxInFlight).toBe(1);
  expect(starts.length).toBeGreaterThanOrEqual(3);
  expect(starts[2]! - completions[1]!).toBeGreaterThanOrEqual(650);
});

test('a failed window lookup cannot defer the next sweep to a long configured interval', async () => {
  let lookups = 0;
  let runs = 0;
  const sweep = startIntervalSweep({
    intervalMs: 60_000,
    events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
    log: createStructuredLogger('test.watchtower.window_lookup'),
    lock: createSerialLock(),
    prune: async () => undefined,
    resolveDelayMs: async () => {
      // The initial lookup rejects after the timeout. The next one fails immediately.
      if (++lookups === 1) await Bun.sleep(1_100);
      throw new Error('appointment list unavailable');
    },
    run: async () => {
      runs += 1;
      return { items: 1, itemErrors: 0, fields: {} };
    },
  });
  try {
    await Bun.sleep(2_000);
    expect(runs).toBeGreaterThanOrEqual(2);
  } finally {
    sweep.close();
  }
}, 5_000);

test('a slow successful window read restores the long cadence after the first short sweep', async () => {
  let lookups = 0;
  let runs = 0;
  const sweep = startIntervalSweep({
    intervalMs: 30_000,
    events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
    log: createStructuredLogger('test.watchtower.slow_window'),
    lock: createSerialLock(),
    prune: async () => undefined,
    resolveDelayMs: async () => {
      if (++lookups > 1) throw new Error('transient lookup failure');
      await Bun.sleep(700);
      return 30_000;
    },
    run: async () => {
      runs += 1;
      return { items: 1, itemErrors: 0, fields: {} };
    },
  });
  cleanups.push(() => sweep.close());
  await Bun.sleep(2_200);
  expect(lookups).toBe(2);
  expect(runs).toBe(2);
  // A new appointment invalidates the previous 30s result even if reads fail.
  sweep.rearm();
  await Bun.sleep(850);
  expect(runs).toBeGreaterThanOrEqual(3);
}, 5_000);

test('rearm ignores an old long window returned after a new appointment', async () => {
  let lookups = 0;
  let runs = 0;
  const sweep = startIntervalSweep({
    intervalMs: 30_000,
    events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
    log: createStructuredLogger('test.watchtower.stale_window'),
    lock: createSerialLock(),
    prune: async () => undefined,
    resolveDelayMs: async () => {
      if (++lookups > 1) return new Promise<number>(() => {});
      await Bun.sleep(150);
      return 30_000;
    },
    run: async () => {
      runs += 1;
      return { items: 1, itemErrors: 0, fields: {} };
    },
  });
  cleanups.push(() => sweep.close());
  await Bun.sleep(50);
  sweep.rearm();
  await Bun.sleep(1_300);
  expect(lookups).toBe(2);
  expect(runs).toBeGreaterThanOrEqual(2);
});

test('RC11: never-resolving resolveDelayMs bounds cleanly and keeps sweeping', async () => {
  let lookups = 0;
  let runs = 0;
  const sweep = startIntervalSweep({
    intervalMs: 400,
    events: { complete: 'test.complete', failed: 'test.failed', errorsCode: 'TEST_ERRORS' },
    log: createStructuredLogger('test.watchtower.resolve_delay_timeout'),
    lock: createSerialLock(),
    prune: async () => undefined,
    resolveDelayMs: () => {
      lookups += 1;
      return new Promise<number>(() => {});
    },
    run: async () => {
      runs += 1;
      return { items: 1, itemErrors: 0, fields: {} };
    },
  });
  cleanups.push(() => sweep.close());
  const startedAt = Date.now();
  sweep.rearm();
  sweep.rearm();
  await Bun.sleep(1_300);
  sweep.close();
  expect(lookups).toBe(1);
  expect(Date.now() - startedAt).toBeLessThan(2_000);
  expect(runs).toBeGreaterThanOrEqual(1);
});
