import { describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { safeStringify } from '../../protocol/serialization';
import { writeInheritedChildSecrets } from '../../support/process/child-secrets';

import {
  buildCustodyDaemonLaunch,
  buildCustodyServiceLaunch,
  decodeDaemonControlCliResult,
  discoverHubIds,
  isPublicDaemonHealthReady,
  runDaemonControl,
  stopManagedChild,
  waitForCustodyRouteableState,
  waitForHttpReady,
  type ManagedChild,
} from '../../node/orchestrator/bootstrap/custody-bootstrap';
import { buildAggregatedHubHealth } from '../../node/orchestrator/health/aggregated-health-projections';
import { findHealthyHub } from '../../node/orchestrator/health/health-model';
import { listConnectedMarketHubEntityIds } from '../../node/orchestrator/hub/market-client';
import { buildPublicHubDiscoveryPayload, getDebugEntityEntries } from '../../node/orchestrator/hub/public-discovery';
import type { HubChild } from '../../node/orchestrator/orchestrator-types';
import { createRelayStore, type RelayStore } from '../../node/network/relay/store';
import type { Profile } from '../../entity/profile';

test('daemon control setup result accepts only the public identity projection', () => {
  const identity = {
    entityId: `0x${'11'.repeat(32)}`,
    signerId: `0x${'22'.repeat(20)}`,
    privateKeyHex: `0x${'33'.repeat(32)}`,
    entitySeed: `0x${'44'.repeat(64)}`,
    consensusConfig: {
      mode: 'proposer-based',
      shares: { [`0x${'22'.repeat(20)}`]: 1n },
      threshold: 1n,
      validators: [`0x${'22'.repeat(20)}`],
    },
    position: { x: 0, y: 0, z: 0 },
    name: 'Custody',
  };
  const publicIdentity = { entityId: identity.entityId, signerId: identity.signerId, name: identity.name };
  expect(decodeDaemonControlCliResult({ ok: true, command: 'setup-custody', result: publicIdentity }))
    .toEqual({
      ok: true,
      command: 'setup-custody',
      result: { entityId: identity.entityId, signerId: identity.signerId, name: 'Custody' },
    });
  expect(() => decodeDaemonControlCliResult({
    ok: true,
    command: 'setup-custody',
    result: identity,
  })).toThrow('DAEMON_CONTROL_RESULT_IDENTITY_FIELDS_INVALID');
});

test('custody daemon and service receive every secret through the stdin pipe, never the environment', () => {
  const options = {
    apiBaseUrl: 'http://127.0.0.1:8080',
    daemonPort: 8088,
    custodyPort: 8087,
    relayUrl: 'ws://127.0.0.1:8080/relay',
    rpcUrl: 'http://127.0.0.1:8545',
    walletUrl: 'https://localhost:8080/ui/',
    dbRoot: '/tmp/custody',
    seed: 'custody-startup-signer-seed',
    signerLabel: 'custody-1',
    profileName: 'Custody',
    jurisdictionId: 'arrakis',
  };
  const auth = { seed: 'ab'.repeat(32), audience: 'custody-daemon-8088' };
  const identity = { entityId: `0x${'11'.repeat(32)}`, signerId: `0x${'22'.repeat(20)}`, name: 'Custody' };
  const daemon = buildCustodyDaemonLaunch(options, '/tmp/custody/jurisdictions.json', auth);
  const service = buildCustodyServiceLaunch(
    options, identity, auth, false, [], 'Ethereum Sepolia', '/tmp/custody/jurisdictions.json',
  );

  for (const launch of [daemon, service]) {
    const environment = Object.values(launch.env).join('\n');
    expect(environment).not.toContain(options.seed);
    expect(environment).not.toContain(auth.seed);
  }
  expect(service.env['CUSTODY_JURISDICTION_NAME']).toBe('Ethereum Sepolia');
  expect(service.env['XLN_JURISDICTIONS_PATH']).toBe('/tmp/custody/jurisdictions.json');
  // Without a reverse proxy X-Real-IP is whatever the caller writes. A public wallet address is served through one.
  expect(service.env).not.toHaveProperty('CUSTODY_TRUST_PROXY');
  for (const walletUrl of ['https://xln.finance/ui/', 'https://wallet.example/ui/']) {
    expect(buildCustodyServiceLaunch({ ...options, walletUrl }, identity, auth, false).env['CUSTODY_TRUST_PROXY']).toBe('1');
  }
  expect(daemon.secrets['runtimeSeed']).toBe(`${options.seed}:runtime`);
  expect(daemon.secrets['radapterAuthSeed']).toBe(auth.seed);
  expect(daemon.secrets['startupSignersJson']).toContain(options.seed);
  expect(service.secrets).toEqual({ daemonRuntimeSeed: `${options.seed}:runtime`, daemonAuthSeed: auth.seed });
});

const publicHealth = (runtime: boolean, phase: 'starting' | 'ready'): Record<string, unknown> => ({
  timestamp: 1,
  uptime: 2,
  coreOk: true,
  systemOk: true,
  degraded: [],
  failures: [],
  system: { runtime, p2p: true, relay: true },
  source: { height: 0 },
  bootstrap: {},
  boot: { phase, startedAt: 'now', completedAt: phase === 'ready' ? 'now' : null, error: null },
  relay: {},
  hubMesh: {},
  marketMaker: {},
  custody: {},
  bootstrapReserves: {},
  disk: {},
  storage: {},
  hubs: [],
});

test('public daemon health waits for completed runtime boot without private health fields', () => {
  expect(isPublicDaemonHealthReady(publicHealth(true, 'ready'))).toBe(true);
  expect(isPublicDaemonHealthReady(publicHealth(true, 'starting'))).toBe(false);
  expect(isPublicDaemonHealthReady(publicHealth(false, 'ready'))).toBe(false);
  expect(isPublicDaemonHealthReady({ ...publicHealth(true, 'ready'), privateAdapter: {} })).toBe(false);
  expect(isPublicDaemonHealthReady(null)).toBe(false);
});

test('waitForHttpReady rejects when the spawned child exited behind a stale ready listener', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json' },
    }),
  });

  const exitedChild = {
    name: 'custody-daemon',
    proc: { exitCode: 1 },
    stdoutLines: [],
    stderrLines: ['Failed to start server. Is port already in use?'],
  } as unknown as ManagedChild;

  try {
    await expect(
      waitForHttpReady(`http://127.0.0.1:${server.port}/api/health`, exitedChild, 100),
    ).rejects.toThrow(/custody-daemon exited early/);
  } finally {
    server.stop(true);
  }
});

test('waitForHttpReady rejects at once when the child was killed by a signal', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('starting', { status: 503 }),
  });
  const killedChild = {
    name: 'custody-service',
    proc: { exitCode: null, signalCode: 'SIGKILL' },
    stdoutLines: [],
    stderrLines: [],
  } as unknown as ManagedChild;

  try {
    await expect(
      waitForHttpReady(`http://127.0.0.1:${server.port}/api/me`, killedChild, 1_500),
    ).rejects.toThrow(/custody-service exited early with code=null signal=SIGKILL/);
  } finally {
    server.stop(true);
  }
});

test('waitForCustodyRouteableState accepts hub-side custody capacity for non-routing custody', async () => {
  const custodyId = '0xcustody';
  const hubIds = ['0xhub1', '0xhub2', '0xhub3'];
  const debugEntity = (entityId: string, accounts: unknown[], isHub: boolean): Record<string, unknown> => ({
    entityId,
    name: entityId,
    isHub,
    online: true,
    lastUpdated: 1,
    accounts,
    publicAccounts: [],
    metadata: {},
  });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(safeStringify({
      entities: [
        debugEntity(hubIds[0], [{ counterpartyId: custodyId, tokenCapacities: { 1: { inCapacity: 0n, outCapacity: 10n } } }], true),
        debugEntity(hubIds[1], [{ counterpartyId: custodyId, tokenCapacities: { 1: { inCapacity: 0n, outCapacity: 10n } } }], true),
        debugEntity(hubIds[2], [{ counterpartyId: custodyId, tokenCapacities: { 1: { inCapacity: 0n, outCapacity: 10n } } }], true),
        debugEntity(custodyId, [], false),
      ],
    }), {
      headers: { 'content-type': 'application/json' },
    }),
  });

  try {
    await expect(
      waitForCustodyRouteableState(`http://127.0.0.1:${server.port}`, custodyId, hubIds, [1], 100),
    ).resolves.toMatchObject({ entityId: custodyId });
  } finally {
    server.stop(true);
  }
});

test('stopManagedChild escalates to SIGKILL when a child ignores SIGTERM', async () => {
  const proc = spawn('node', [
    '-e',
    "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('sigterm-resistant child did not become ready')), 2000);
    proc.stdout.on('data', chunk => {
      if (chunk.toString('utf8').includes('ready')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    proc.once('exit', () => {
      clearTimeout(timer);
      rejectReady(new Error('sigterm-resistant child exited before ready'));
    });
  });
  const child = {
    name: 'sigterm-resistant-child',
    proc,
    stdoutLines: [],
    stderrLines: [],
  } as unknown as ManagedChild;

  await ready;
  await expect(
    stopManagedChild(child, { terminateTimeoutMs: 100, killTimeoutMs: 1500 }),
  ).resolves.toBeUndefined();
  expect(proc.signalCode).toBe('SIGKILL');
});

test('stopManagedChild fails loudly when neither signal reaches a live child', async () => {
  const signals: NodeJS.Signals[] = [];
  const proc = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    pid: 4242,
    kill: (signal: NodeJS.Signals) => {
      signals.push(signal);
      throw new Error(`${signal}_FAILED`);
    },
  });
  const child = {
    name: 'unreachable-child',
    proc,
    stdoutLines: ['still running'],
    stderrLines: ['signal transport unavailable'],
  } as unknown as ManagedChild;

  await expect(
    stopManagedChild(child, { terminateTimeoutMs: 10, killTimeoutMs: 10 }),
  ).rejects.toThrow(/MANAGED_CHILD_STOP_TIMEOUT[\s\S]*SIGTERM_FAILED[\s\S]*SIGKILL_FAILED/);
  expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
});

test('a failed daemon-control secret handshake rejects once and leaves no unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    // `bun` cannot be resolved: the spawn fails and so does the secret write.
    await expect(runDaemonControl(['setup-custody'], { PATH: '' }, { seed: 'daemon-control-seed' }))
      .rejects.toBeInstanceOf(Error);
    await Bun.sleep(50);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('writeInheritedChildSecrets absorbs a late EPIPE emitted after child exit cleaned up listeners', async () => {
  const pipe = Object.assign(new EventEmitter(), {
    end: (_payload: string, _cb?: () => void) => {
      // Simulate child exiting before emitErrorCloseNT(EPIPE) fires on stdin.
      child.emit('exit', 1, null);
    },
  });
  const child = Object.assign(new EventEmitter(), {
    pid: 424242,
    exitCode: null,
    signalCode: null,
    kill: () => true,
    stdio: [pipe],
  }) as unknown as ChildProcess;

  await expect(writeInheritedChildSecrets(child, { seed: 'late-epipe-seed' }))
    .rejects.toThrow('CHILD_SECRET_CHILD_EXITED_DURING_WRITE:code=1 signal=null');
  expect(() => {
    pipe.emit('error', Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' }));
  }).not.toThrow();
});

test('writeInheritedChildSecrets rejects when the pipe is already destroyed or errored before end()', async () => {
  const pipe = Object.assign(new EventEmitter(), {
    destroyed: true,
    errored: new Error('EPIPE: failed during spawn'),
    end: () => {},
  });
  const child = Object.assign(new EventEmitter(), {
    pid: 424243,
    exitCode: null,
    signalCode: null,
    kill: () => true,
    stdio: [pipe],
  }) as unknown as ChildProcess;

  await expect(writeInheritedChildSecrets(child, { seed: 'early-epipe-seed' }))
    .rejects.toThrow('CHILD_SECRET_PIPE_WRITE_FAILED:EPIPE: failed during spawn');
});

describe('the hubs that the exchange opens its Accounts with', () => {
  const testnet = { name: 'Testnet', chainId: 31337, depositoryAddress: `0x${'11'.repeat(20)}` };
  const tron = { name: 'Tron', chainId: 31338, depositoryAddress: `0x${'22'.repeat(20)}` };
  const hubId = (digit: string) => `0x${digit.repeat(64)}`;
  const child = (digit: string, name = `H${digit}`): HubChild => ({
    name,
    proc: { exitCode: null, signalCode: null },
    lastHealth: { entityId: hubId(digit) },
    lastInfo: {
      entityId: hubId(digit),
      runtimeId: `0x${digit.repeat(40)}`,
      hubEntities: [[tron, `${digit}a`], [testnet, digit]].map(([network, id]) => {
        const { name: jurisdictionName, chainId, depositoryAddress } = network as typeof testnet;
        return { entityId: hubId(id as string).slice(0, 66), name, jurisdictionName, chainId, depositoryAddress };
      }),
    },
  }) as unknown as HubChild;
  const announce = (relayStore: RelayStore, name: string, digit: string, lastUpdated: number): void => {
    relayStore.gossipProfiles.set(hubId(digit), {
      profile: { entityId: hubId(digit), runtimeId: `0x${digit.repeat(40)}`, name, lastUpdated,
        accounts: [], publicAccounts: [], metadata: { isHub: true, jurisdiction: testnet } } as unknown as Profile,
      timestamp: lastUpdated, seq: ++relayStore.gossipSeq,
    });
  };

  test('are those of its own installation, whatever a stranger publishes, in an order that a restart keeps', async () => {
    const relayStore = createRelayStore('exchange-hubs');
    // The relay sets no limit to the date of a profile, so a stranger can always be the newest. Nor to its name.
    announce(relayStore, 'H1', '9', Number.MAX_SAFE_INTEGER);
    announce(relayStore, 'H0', '8', 1);
    // An installation may run more hubs than the exchange uses.
    const more = [child('4'), child('7', 'H10')];
    let hubChildren = [...more, child('3'), child('1')];
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: async request => {
        const url = new URL(request.url);
        if (url.pathname === '/api/hubs') return new Response(safeStringify(buildPublicHubDiscoveryPayload({
          hubChildren, relayStore, defaultJurisdiction: null, includeOffline: url.searchParams.get('includeOffline') === '1',
        })));
        return new Response(safeStringify({ entities: getDebugEntityEntries({ requestUrl: url, relayStore, hubChildren, limit: 5000 })
          .map(entry => ({ ...entry, apiPort: null, exitCode: null, dbPath: null })) }));
      },
    });
    const discover = (timeoutMs: number) =>
      discoverHubIds(`http://127.0.0.1:${server.port}`, timeoutMs, { key: 'arrakis', ...testnet });
    try {
      // H2 has not reported yet: the exchange waits for it and takes nobody else in its place.
      await expect(discover(100)).rejects.toThrow('CUSTODY_HUBS_NOT_READY:missing=H2');
      hubChildren = [...more, child('3'), child('1'), child('2')];
      expect(await discover(1_000)).toEqual([hubId('1'), hubId('2'), hubId('3')]);
    } finally {
      server.stop(true);
    }
  });

  test('marks hubs offline after 3 consecutive health failures or SIGKILL while tolerating 1 transient miss (node-2-2)', () => {
    const relayStore = createRelayStore('health-staleness');
    const makeHub = (digit: string, overrides: Partial<HubChild> & { signalCode?: NodeJS.Signals | null } = {}): HubChild => {
      const id = hubId(digit);
      const rt = `0x${digit.repeat(40)}`;
      relayStore.clients.set(rt, {} as never);
      return {
        name: `H${digit}`,
        engine: overrides.engine ?? 'typescript',
        proc: { exitCode: null, signalCode: overrides.signalCode ?? null },
        exitSignal: null,
        recentStderr: [],
        lastHealth: { entityId: id, runtimeId: rt, directWsUrl: 'wss://hub.example/ws' },
        lastInfo: {
          entityId: id,
          runtimeId: rt,
          hubEntities: [{
            entityId: id,
            name: `H${digit}`,
            jurisdictionName: testnet.name,
            chainId: testnet.chainId,
            depositoryAddress: testnet.depositoryAddress,
          }],
        },
        consecutiveHealthFailures: overrides.consecutiveHealthFailures ?? 0,
      } as unknown as HubChild;
    };

    const stale = makeHub('2', { consecutiveHealthFailures: 3 });
    const live = makeHub('1', { engine: 'rust', consecutiveHealthFailures: 1 });
    const hubChildren = [stale, makeHub('3', { signalCode: 'SIGKILL' }), live];
    announce(relayStore, 'H2', '2', 1);
    const payload = buildPublicHubDiscoveryPayload({
      hubChildren,
      relayStore,
      defaultJurisdiction: null,
      includeOffline: true,
    });
    const byName = new Map(payload.hubs.map(h => [h.name, h.online]));
    expect(byName.get('H1')).toBe(true);
    expect(byName.get('H2')).toBe(false);
    expect(byName.get('H3')).toBe(false);
    const debug = getDebugEntityEntries({
      requestUrl: new URL('http://localhost/api/debug/entities?online=true'),
      relayStore,
      hubChildren,
      limit: 10,
    });
    expect(debug.map(entry => entry.entityId)).toEqual([hubId('1')]);
    const health = buildAggregatedHubHealth(hubChildren, new Set<string>(), 'localhost');
    expect(health.map(h => h.online)).toEqual([false, false, true]);
    expect(listConnectedMarketHubEntityIds(hubChildren)).toEqual([hubId('1')]);
    expect(findHealthyHub(hubChildren)).toBe(live);
    expect(findHealthyHub(hubChildren, 'typescript')).toBeNull();

    stale.consecutiveHealthFailures = 0;
    expect(findHealthyHub(hubChildren, 'typescript')).toBe(stale);
    expect(listConnectedMarketHubEntityIds(hubChildren)).toEqual([hubId('1'), hubId('2')]);
  });
});
