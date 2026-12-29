import { describe, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { createMarketMakerChildPoller } from '../../../node/orchestrator/market-maker/health/market-maker-child-poll';
import type { MarketMakerChild, MarketMakerHealthPayload } from '../../../node/orchestrator/orchestrator-types';

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
};

const createChild = (): MarketMakerChild => {
  const proc = { exitCode: null, signalCode: null } as ChildProcess;
  return {
    name: 'MM',
    seed: 'mm-seed',
    authSeed: 'mm-auth',
    signerLabel: 'mm',
    apiPort: 21040,
    publicPort: 443,
    dbPath: '/tmp/mm-child-poll-test',
    proc,
    startedAt: Date.now(),
    exitedAt: null,
    exitCode: null,
    exitSignal: null,
    restartTimer: null,
    restartCount: 1,
    failureCounts: {},
    lastHealth: null,
    lastInfo: null,
    lastStartupPhase: null,
    recentStdout: [],
    recentStderr: [],
  };
};

describe('market maker child poller', () => {
  test('uses one cached health request for identity, phase and readiness', async () => {
    const child = createChild();
    const health = createDeferred<MarketMakerHealthPayload | null>();
    const calls: string[] = [];

    const poller = createMarketMakerChildPoller({
      child,
      host: '127.0.0.1',
      healthTimeoutMs: 30_000,
      fullHealthTimeoutMs: 50,
      fetchJson: async (url: string): Promise<Record<string, unknown> | null> => {
        calls.push(url);
        if (url.endsWith('/api/health')) {
          return await health.promise as Record<string, unknown> | null;
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const firstPoll = poller.pollHealth();
    const concurrentPoll = poller.pollHealth();

    health.resolve({
      runtimeId: 'runtime-health',
      entityId: 'entity-health',
      startupPhase: 'health-late',
      marketMaker: {
        enabled: true,
        ok: false,
        entityId: 'entity-health',
        expectedOffersPerHub: 60,
        hubs: [],
      },
    });
    await Promise.all([firstPoll, concurrentPoll]);

    expect(child.lastHealth?.runtimeId).toBe('runtime-health');
    expect(child.lastInfo).toMatchObject({
      runtimeId: 'runtime-health',
      entityId: 'entity-health',
      startupPhase: 'health-late',
    });
    expect(child.lastStartupPhase).toBe('health-late');
    expect(calls).toEqual(['http://127.0.0.1:21040/api/health']);
  });
});

test('failed health poll invalidates previously healthy cached evidence', async () => {
  const child = createChild();
  child.lastHealth = { marketMaker: { enabled: true, ok: true } };
  const poller = createMarketMakerChildPoller({
    child, host: '127.0.0.1', healthTimeoutMs: 30, fullHealthTimeoutMs: 30,
    fetchJson: async () => null,
  });
  await poller.pollHealthOnce();
  expect(child.lastHealth).toBeNull();
});

test('malformed health payload is rejected and clears cached health', async () => {
  const child = createChild();
  child.lastHealth = { marketMaker: { enabled: true, ok: true, entityId: null, expectedOffersPerHub: 1, hubs: [] } };
  const poller = createMarketMakerChildPoller({
    child, host: '127.0.0.1', healthTimeoutMs: 30, fullHealthTimeoutMs: 30,
    fetchJson: async () => ({ entityId: 999 }),
  });
  await poller.pollHealthOnce();
  expect(child.lastHealth).toBeNull();
});

test('a late answer from a replaced child process never reaches its successor', async () => {
  const child = createChild();
  const answer = createDeferred<Record<string, unknown> | null>();
  const requests: Array<[string, number | undefined]> = [];
  const poller = createMarketMakerChildPoller({
    child, host: '127.0.0.1', healthTimeoutMs: 30, fullHealthTimeoutMs: 50,
    fetchJson: async (url, timeoutMs) => {
      requests.push([url, timeoutMs]);
      return await answer.promise;
    },
  });
  const poll = poller.pollHealthOnce();
  child.proc = { exitCode: null, signalCode: null } as ChildProcess;
  answer.resolve({ runtimeId: 'runtime-old', startupPhase: 'offers-ready' });
  await poll;
  expect(requests).toEqual([['http://127.0.0.1:21040/api/health', 30]]);
  expect(child.lastHealth).toBeNull();
  expect(child.lastInfo).toBeNull();
  expect(child.lastStartupPhase).toBeNull();
});

test('health without a startup phase keeps the last reported phase', async () => {
  const child = createChild();
  const answers = [{ startupPhase: 'bootstrap-cross' }, { runtimeId: 'runtime-health' }];
  const poller = createMarketMakerChildPoller({
    child, host: '127.0.0.1', healthTimeoutMs: 30, fullHealthTimeoutMs: 50,
    fetchJson: async () => answers.shift() ?? null,
  });
  await poller.pollHealthOnce();
  await poller.pollHealthOnce();
  expect(child.lastInfo).toMatchObject({ runtimeId: 'runtime-health', startupPhase: 'bootstrap-cross' });
  expect(child.lastStartupPhase).toBe('bootstrap-cross');
});

test('a market maker that a signal killed is not asked for its health', async () => {
  const child = createChild();
  child.proc = { exitCode: null, signalCode: 'SIGKILL' } as ChildProcess;
  let requests = 0;
  const poller = createMarketMakerChildPoller({
    child, host: '127.0.0.1', healthTimeoutMs: 30, fullHealthTimeoutMs: 50,
    fetchJson: async () => { requests += 1; return null; },
  });
  await poller.pollHealthOnce();
  expect(await poller.fetchFullHealthForResponse()).toBeNull();
  expect(requests).toBe(0);
});
