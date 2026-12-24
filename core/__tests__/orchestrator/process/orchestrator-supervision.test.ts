import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, setSystemTime, test } from 'bun:test';
import type { ChildProcess, spawn } from 'node:child_process';

import {
  createManagedRuntimeLeaseManager,
  killManagedProcessIds,
  managedLeaseMatchesProcessBirth,
  parseManagedProcessTable,
  readManagedProcessTable,
  type ManagedProcessOps,
} from '../../../node/orchestrator/process/managed-runtime-leases';
import { createReadinessWaits } from '../../../node/orchestrator/bootstrap/readiness-waits';
import {
  scheduleMarketMakerRecoverySpawn,
  startMarketMaker,
  type MarketMakerStartDeps,
} from '../../../node/orchestrator/market-maker/node/mm-recovery-spawn';
import { MARKET_MAKER_BOOTSTRAP_STALL_TIMEOUT_MS } from '../../../node/orchestrator/orchestrator-config';
import type { HubChild, ManagedRuntimeSpec, MarketMakerChild } from '../../../node/orchestrator/orchestrator-types';
import { closeRelayClientsForReset } from '../../../node/network/relay/reset';
import { createRelayStore } from '../../../node/network/relay/store';
import { safeStringify } from '../../../protocol/serialization';

const fakePsChild = () => {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
};

test('managed process discovery fails closed on spawn error and non-zero exit', async () => {
  const spawnFailed = fakePsChild();
  const spawnFailure = readManagedProcessTable((() => spawnFailed) as unknown as typeof spawn);
  spawnFailed.emit('error', new Error('spawn denied'));
  await expect(spawnFailure).rejects.toThrow('MANAGED_PROCESS_TABLE_SPAWN_FAILED:spawn denied');

  const exited = fakePsChild();
  const exitFailure = readManagedProcessTable((() => exited) as unknown as typeof spawn);
  exited.stderr.end('ps unavailable');
  exited.emit('close', 2, null);
  await expect(exitFailure).rejects.toThrow(
    'MANAGED_PROCESS_TABLE_EXIT_FAILED:code=2:signal=:stderr=ps unavailable',
  );
});

test('managed process table binds a PID to its OS birth time', () => {
  const entries = parseManagedProcessTable(
    '  4321 Wed Jul 22 07:55:36 2026 bun core/node/orchestrator/hub-node.ts --name H1\n',
  );
  expect(entries).toHaveLength(1);
  expect(entries[0]?.pid).toBe(4321);
  expect(entries[0]?.command).toContain('hub-node.ts');
  expect(entries[0]?.processStartedAt).toBe(Date.parse('Wed Jul 22 07:55:36 2026'));
  expect(() => parseManagedProcessTable('4321 malformed-row')).toThrow('MANAGED_PROCESS_TABLE_ROW_INVALID');

  const lease = { pid: 4321, processStartedAt: entries[0]!.processStartedAt };
  expect(managedLeaseMatchesProcessBirth(lease, entries[0]!)).toBe(true);
  expect(managedLeaseMatchesProcessBirth(lease, {
    ...entries[0]!,
    processStartedAt: entries[0]!.processStartedAt + 1_000,
  })).toBe(false);
});

test('malformed persisted runtime lease fails closed instead of being ignored', () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-managed-lease-invalid-'));
  const spec: ManagedRuntimeSpec = {
    role: 'hub', name: 'H1', script: 'core/node/orchestrator/hub-node.ts', apiPort: 21001, dbPath: '/tmp/h1',
  };
  try {
    const manager = createManagedRuntimeLeaseManager({ controlPlaneDir: directory, ownerId: 'owner' });
    writeFileSync(manager.leasePathFor(spec), safeStringify({
      role: 'hub', name: 'H1', script: 'core/node/orchestrator/hub-node.ts', apiPort: 21001, dbPath: '/tmp/h1',
      ownerId: 'owner', orchestratorPid: 1, pid: 2, cwd: '/tmp', startedAt: 1, processStartedAt: 1, updatedAt: 1,
      unexpected: true,
    }));
    expect(() => manager.readLease(spec)).toThrow('MANAGED_RUNTIME_LEASE_INVALID');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('managed lease accepts the canonical native H1 executable identity', () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-managed-rust-h1-'));
  const spec: ManagedRuntimeSpec = {
    role: 'hub', name: 'H1', script: 'rscore/target/release/xlnrs',
    apiPort: 21001, dbPath: '/tmp/h1',
  };
  try {
    const manager = createManagedRuntimeLeaseManager({ controlPlaneDir: directory, ownerId: 'owner' });
    writeFileSync(manager.leasePathFor(spec), safeStringify({
      ...spec, ownerId: 'owner', orchestratorPid: 1, pid: 2, cwd: '/tmp',
      startedAt: 1, processStartedAt: 1, updatedAt: 1,
    }));
    expect(manager.readLease(spec)?.script).toBe('rscore/target/release/xlnrs');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a stale native H1 from an overridden binary is reaped through its birth-verified lease', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-managed-rust-override-'));
  const spec: ManagedRuntimeSpec = {
    role: 'hub', name: 'H1', script: 'rscore/target/release/xlnrs', apiPort: 21001, dbPath: '/tmp/h1',
  };
  const processStartedAt = Date.parse('Wed Jul 22 07:55:36 2026');
  const signals: Array<[number, NodeJS.Signals | 0]> = [];
  let alive = true;
  const ops: ManagedProcessOps = {
    kill: (pid, signal) => {
      signals.push([pid, signal]);
      if (signal === 0 && !alive) {
        const error = new Error('missing') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      }
      if (signal === 'SIGTERM') alive = false;
      return true;
    },
    sleep: async () => {},
  };
  try {
    const manager = createManagedRuntimeLeaseManager({ controlPlaneDir: directory, ownerId: 'owner', processOps: ops });
    writeFileSync(manager.leasePathFor(spec), safeStringify({
      ...spec, ownerId: 'previous-owner', orchestratorPid: 1, pid: 4242, cwd: '/tmp',
      startedAt: 1, processStartedAt, updatedAt: 1,
    }));
    await manager.reapStale(spec, 0, [{
      pid: 4242,
      processStartedAt,
      command: '/opt/xln/bin/xlnrs live --name H1 --api-port 21001 --db-path /tmp/h1',
    }]);
    expect(signals).toContainEqual([4242, 'SIGTERM']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('managed stale process termination verifies the PID after SIGKILL', async () => {
  let alive = true;
  const signals: Array<NodeJS.Signals | 0> = [];
  const ops: ManagedProcessOps = {
    kill: (_pid, signal) => {
      signals.push(signal);
      if (signal === 0 && !alive) {
        const error = new Error('missing') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      }
      if (signal === 'SIGKILL') alive = false;
      return true;
    },
    sleep: async () => {},
  };

  await killManagedProcessIds([1234], 'test child', ops);
  expect(signals).toEqual(['SIGTERM', 0, 'SIGKILL', 0]);
});

test('managed stale process termination throws if the PID survives SIGKILL', async () => {
  const ops: ManagedProcessOps = {
    kill: () => true,
    sleep: async () => {},
  };
  await expect(killManagedProcessIds([4321], 'stuck child', ops)).rejects.toThrow(
    'MANAGED_RUNTIME_PROCESS_TERMINATION_FAILED:stuck child:pids=4321',
  );
});

test('relay reset force-terminates a socket when graceful close throws', () => {
  const store = createRelayStore('reset-test');
  let terminated = 0;
  store.clients.set('runtime-a', {
    runtimeId: 'runtime-a',
    lastSeen: 0,
    topics: new Set(),
    ws: {
      send: () => {},
      close: () => { throw new Error('close failed'); },
      terminate: () => { terminated += 1; },
    },
  });

  store.missedRelayTargets.set('target', new Set(['runtime-a']));
  closeRelayClientsForReset(store, { warn: () => {} });
  expect(store.missedRelayTargets.size).toBe(0);
  expect(terminated).toBe(1);
  expect(store.clients.size).toBe(0);
});

test('relay reset retains and reports a socket that cannot be terminated', () => {
  const store = createRelayStore('reset-test');
  store.clients.set('runtime-b', {
    runtimeId: 'runtime-b',
    lastSeen: 0,
    topics: new Set(),
    ws: {
      send: () => {},
      close: () => { throw new Error('close failed'); },
      terminate: () => { throw new Error('terminate failed'); },
    },
  });

  store.missedRelayTargets.set('target', new Set(['runtime-b']));
  expect(() => closeRelayClientsForReset(store, { warn: () => {} }))
    .toThrow('RELAY_RESET_CLIENT_CLOSE_FAILED:runtime-b');
  expect(store.missedRelayTargets.get('target')).toEqual(new Set(['runtime-b']));
  expect(store.clients.has('runtime-b')).toBe(true);
});

const marketMakerStart = (overrides: Partial<MarketMakerStartDeps> = {}) => {
  const marketMakerChild = { proc: null, restartTimer: null } as unknown as MarketMakerChild;
  const failures: string[] = [];
  let starts = 0;
  const deps: MarketMakerStartDeps = {
    marketMakerChild,
    shouldAbortSpawn: () => false,
    spawnMarketMaker: async () => {
      starts += 1;
      marketMakerChild.proc = { pid: 7 } as ChildProcess;
    },
    waitForMarketMakerSelfReady: async () => {},
    rememberControlledStop: () => {},
    stopProcess: async () => {},
    onSpawnFailed: reason => { failures.push(reason); },
    ...overrides,
  };
  return { deps, failures, marketMakerChild, starts: () => starts };
};

test('a market maker that cannot start is reported, never thrown, even when its process does not stop', async () => {
  const { deps, failures, marketMakerChild } = marketMakerStart({
    waitForMarketMakerSelfReady: async () => { throw new Error('MM_SELF_READY_TIMEOUT'); },
    stopProcess: async () => { throw new Error('CHILD_STOP_TIMEOUT pid=7'); },
  });
  expect(await startMarketMaker(deps)).toBe(false);
  expect(failures).toEqual(['MM_SELF_READY_TIMEOUT; CHILD_STOP_TIMEOUT pid=7']);
  expect(marketMakerChild.proc).toBeNull();
});

test('a market maker start that a reset replaced leaves the process of the reset alone', async () => {
  let replaced = false;
  const { deps, failures, marketMakerChild, starts } = marketMakerStart({
    shouldAbortSpawn: () => replaced,
    waitForMarketMakerSelfReady: async () => {
      replaced = true;
      throw new Error('MM_SELF_READY_EXITED_EARLY');
    },
  });
  expect(await startMarketMaker(deps)).toBe(false);
  expect(failures).toEqual([]);
  expect(marketMakerChild.proc?.pid).toBe(7);
  expect(await startMarketMaker(deps)).toBe(false);
  expect(starts()).toBe(1);
});

test('two failures of the market maker plan one next start', async () => {
  const { deps, marketMakerChild, starts } = marketMakerStart();
  await new Promise<void>(resolve => {
    const next = { ...deps, fencingGraceMs: 0, backoffMs: 0, onSpawned: resolve };
    scheduleMarketMakerRecoverySpawn(next);
    scheduleMarketMakerRecoverySpawn(next);
  });
  // A second start would be due before this timer.
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(starts()).toBe(1);
  expect(marketMakerChild.restartTimer).toBeNull();
});

test('a reset ends without a market maker that stands still or is down, but not without a Hub', async () => {
  const startedAt = Date.now();
  const marketMakerChild = {
    proc: { pid: 7 }, exitCode: null, exitSignal: null, lastStartupPhase: 'bootstrap-cross', lastHealth: { height: 3 },
  } as unknown as MarketMakerChild;
  let exitedHub: HubChild | null = null;
  let polls = 0;
  const { waitForMarketMakerReady } = createReadinessWaits({
    args: { mmEnabled: true },
    marketMakerChild,
    pollMarketMakerHealth: async () => {
      polls += 1;
      setSystemTime(startedAt + polls * MARKET_MAKER_BOOTSTRAP_STALL_TIMEOUT_MS);
    },
    computeAggregatedHealth: () => ({ marketMaker: { ok: false } }),
    getExitedHubChild: () => exitedHub,
  } as unknown as Parameters<typeof createReadinessWaits>[0]);
  try {
    // One poll sees the last progress. Two more bring the market maker past its own limit for a stalled start.
    await waitForMarketMakerReady();
    expect(polls).toBe(3);

    marketMakerChild.exitCode = 1;
    await waitForMarketMakerReady();
    expect(polls).toBe(4);

    exitedHub = { name: 'H2', exitCode: 1, recentStderr: [] } as unknown as HubChild;
    await expect(waitForMarketMakerReady()).rejects.toThrow('HUB_EXITED_DURING_MM_READY name=H2 code=1');
  } finally {
    setSystemTime();
  }
});
