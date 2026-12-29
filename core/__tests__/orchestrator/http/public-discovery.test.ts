import { describe, expect, test } from 'bun:test';
import { safeStringify } from '../../../protocol/serialization';
import {
  buildPublicHubDiscoveryPayload,
  getDebugEntityEntries,
  parseDebugEntityLimit,
  shareHubListing,
} from '../../../node/orchestrator/hub/public-discovery';
import { maybeHandleOrchestratorDebugApi } from '../../../node/orchestrator/debug-api';
import { validateHubHealthPayload } from '../../../node/orchestrator/bootstrap/bootstrap-health-validation';
import { roundTestnetOffdelta } from '../../../node/orchestrator/mesh/testnet-links';
import { publicLocalHubHealth } from '../../../node/api/server/health/redaction';
import type { HubChild, MarketMakerChild } from '../../../node/orchestrator/orchestrator-types';
import { createRelayStore } from '../../../node/network/relay/store';
import type { Profile } from '../../../entity/profile';
import { decodePublicHubResponse, parseHubDirectory } from '../../../../frontend/src/lib/utils/onboarding/hub-directory';

const RUNTIME_ID = '0x' + '11'.repeat(20);
const TESTNET_HUB_ID = '0x' + 'aa'.repeat(32);
const TRON_HUB_ID = '0x' + 'bb'.repeat(32);

const makeHubChild = (): HubChild => ({
  name: 'H1',
  engine: 'typescript',
  region: 'local',
  seed: 'h1-seed',
  authSeed: 'h1-auth',
  signerLabel: 'h1',
  apiPort: 8082,
  publicPort: 9082,
  dbPath: '/tmp/xln-h1',
  deployTokens: true,
  proc: { exitCode: null, signalCode: null } as unknown as NonNullable<HubChild['proc']>,
  startedAt: 1,
  exitedAt: null,
  exitCode: null,
  exitSignal: null,
  restartTimer: null,
  restartCount: 0,
  recoveryInProgress: false,
  failureCounts: {},
  recentStdout: [],
  recentStderr: [],
  lastHealth: {
    ok: true,
    name: 'H1',
    entityId: TESTNET_HUB_ID,
    runtimeId: RUNTIME_ID,
    directWsUrl: 'ws://127.0.0.1:9082',
  },
  lastInfo: {
    name: 'H1',
    entityId: TESTNET_HUB_ID,
    runtimeId: RUNTIME_ID,
    directWsUrl: 'ws://127.0.0.1:9082',
    hubEntities: [
      {
        entityId: TESTNET_HUB_ID,
        name: 'H1',
        jurisdictionName: 'Testnet',
        chainId: 31337,
        depositoryAddress: '0x' + '12'.repeat(20),
        entityRegistryAddress: '0x' + '13'.repeat(20),
        primary: true,
      },
      {
        entityId: TRON_HUB_ID,
        name: 'H1',
        jurisdictionName: 'Tron',
        chainId: 31338,
        depositoryAddress: '0x' + '22'.repeat(20),
        entityRegistryAddress: '0x' + '23'.repeat(20),
        primary: false,
      },
    ],
  },
});

const jurisdictionNameOf = (entry: { metadata: Record<string, unknown> }): string | undefined => {
  const jurisdiction = entry.metadata['jurisdiction'];
  if (!jurisdiction || typeof jurisdiction !== 'object') return undefined;
  const name = (jurisdiction as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
};

describe('public discovery', () => {
  test('rounds offdelta to 100 whole tokens with symmetric ties and exact large integers', () => {
    for (const decimals of [0, 6, 18]) {
      const step = 100n * 10n ** BigInt(decimals);
      const start = step * (1n << 70n);
      for (const sign of [1n, -1n]) {
        expect(roundTestnetOffdelta(sign * (start + step / 2n - 1n), decimals)).toBe(sign * start);
        expect(roundTestnetOffdelta(sign * (start + step / 2n), decimals)).toBe(sign * (start + step));
      }
    }
  });

  test('only matching public operator measurements on the same test stack reach the directory', () => {
    const left = makeHubChild();
    const right = makeHubChild();
    const stackId = 'stack:31337:0x' + '12'.repeat(20);
    const sample = {
      stackId, decimals: 6, frameHash: '0x' + '42'.repeat(32), collateral: '150', ondelta: '19',
      offdelta: '-100000000', asOfMs: 40_000,
    };
    for (const [child, id, peer, runtimeId] of [
      [left, TESTNET_HUB_ID, TRON_HUB_ID, RUNTIME_ID],
      [right, TRON_HUB_ID, TESTNET_HUB_ID, '0x' + '33'.repeat(20)],
    ] as const) {
      const primary = { ...child.lastInfo!.hubEntities![0]!, entityId: id };
      child.lastInfo = { ...child.lastInfo, entityId: id, runtimeId, hubEntities: [primary] };
      child.lastHealth = validateHubHealthPayload({
        ...child.lastHealth, entityId: id, runtimeId, runtime: { halted: false },
        mesh: { pairs: [{
          counterpartyId: peer, counterpartyName: 'peer', hasAccount: true, currentHeight: 9, ready: true,
          pendingFrameHeight: null, pendingFrameHash: null, grantedByMe: child === left ? '2' : '3',
          grantedByPeer: child === left ? '3' : '2', testnetLink: { ...sample, asOfMs: child === left ? 40_000 : 41_000 },
        }] },
      });
      expect(safeStringify(publicLocalHubHealth(child.lastHealth))).not.toContain('offdelta');
    }
    const relayStore = createRelayStore('testnet-links');
    const list = (serverTime = 42_000) => buildPublicHubDiscoveryPayload({
      hubChildren: [left, right], relayStore, defaultJurisdiction: null, serverTime,
    }).hubs.flatMap(hub => hub.links ?? []);
    const expected = {
      tokenId: 1, decimals: 6, collateral: '150', ondelta: '19', offdelta: '-100000000',
      leftCreditLimit: '3', rightCreditLimit: '2', asOfMs: 40_000,
    };
    expect(list()).toEqual([
      { ...expected, counterpartyId: TRON_HUB_ID }, { ...expected, counterpartyId: TESTNET_HUB_ID },
    ]);
    const other = structuredClone({ lastInfo: left.lastInfo, lastHealth: left.lastHealth });
    const third = '0x' + 'c7'.repeat(32);
    other.lastInfo!.entityId = third;
    other.lastInfo!.hubEntities![0]!.entityId = third;
    other.lastHealth!.entityId = third;
    const pairs = other.lastHealth!.mesh!.pairs!;
    pairs.push(pairs[0]!);
    expect(buildPublicHubDiscoveryPayload({
      hubChildren: [{ ...left, ...other }, left, right], relayStore, defaultJurisdiction: null, serverTime: 42_000,
    }).hubs.flatMap(hub => hub.links ?? [])).toEqual(list());
    expect(list(71_000)).toEqual([]);
    const reverse = right.lastHealth!.mesh!.pairs![0]!;
    for (const invalid of [
      { frameHash: '0x' + '00'.repeat(32) }, { stackId: 'stack:1:0x' + '12'.repeat(20) },
      { decimals: 256 }, { ondelta: '9'.repeat(160) }, { offdelta: '-99999999' }, { leftHold: '7' },
    ]) {
      reverse.testnetLink = { ...sample, ...invalid };
      expect(list()).toEqual([]);
    }
    reverse.testnetLink = sample;
    reverse.currentHeight++;
    expect(list()).toEqual([]);
    reverse.currentHeight--;
    for (const child of [left, right]) {
      child.lastInfo!.hubEntities![0]!.chainId = 1;
      child.lastHealth!.mesh!.pairs![0]!.testnetLink = { ...sample, stackId: stackId.replace('31337', '1') };
      expect(list()).toEqual([]);
    }
    for (const child of [left, right]) {
      child.lastInfo!.hubEntities![0]!.chainId = 31337;
      child.lastHealth!.mesh!.pairs![0]!.testnetLink = sample;
    }
    expect(list()).toHaveLength(2);
    delete reverse.testnetLink;
    expect(list()).toEqual([]);
  });

  test('the wallet directory keeps offline hubs visible without advertising them to routing clients', () => {
    const child = makeHubChild();
    child.proc = null;
    const input = { hubChildren: [child], relayStore: createRelayStore('directory'), defaultJurisdiction: null };
    expect(buildPublicHubDiscoveryPayload(input).hubs).toEqual([]);
    const listing = buildPublicHubDiscoveryPayload({ ...input, includeOffline: true });
    expect(listing.count).toBe(2);
    for (const hub of listing.hubs) {
      expect(hub.online).toBe(false);
      expect(hub.routing?.recommended).not.toBe(true);
      expect(hub.publicAccounts).toEqual([]);
    }
  });

  test('the wallet directory carries the routing fee that each hub published for itself', () => {
    const relayStore = createRelayStore('fees');
    const publish = (entityId: string, runtimeId: string, routingFeePPM: number) => relayStore.gossipProfiles.set(entityId, {
      profile: {
        entityId, runtimeId, name: 'H1', lastUpdated: 1,
        metadata: { isHub: true, routingFeePPM, jurisdiction: { name: 'Testnet', chainId: 31337, depositoryAddress: '0x' + '12'.repeat(20) } },
      } as unknown as Profile,
      timestamp: 1, seq: 1,
    });
    publish(TESTNET_HUB_ID, RUNTIME_ID, 25);
    // Another runtime that names an operator hub does not speak for it.
    publish(TRON_HUB_ID, '0x' + '99'.repeat(20), 900);
    const { hubs } = buildPublicHubDiscoveryPayload({
      hubChildren: [makeHubChild()], relayStore, defaultJurisdiction: null, includeOffline: true,
    });
    const own = hubs.filter(hub => hub.roleSource === 'operator-config');
    expect(own.map(hub => [hub.entityId, hub.routingFeePPM])).toEqual([[TESTNET_HUB_ID, 25], [TRON_HUB_ID, undefined]]);
    expect(parseHubDirectory({ hubs: own }).map(hub => hub.routingFeePPM)).toEqual([25, undefined]);
    expect(decodePublicHubResponse({ ok: true, count: hubs.length, serverTime: 1, hubs }).hubs).toHaveLength(hubs.length);
  });

  test('a stranger named to sort first is listed after the operator hubs and under its own authority', () => {
    const relayStore = createRelayStore('stranger');
    const strangerRuntime = '0x' + '99'.repeat(20);
    const profile = {
      entityId: '0x' + '01'.repeat(32), runtimeId: strangerRuntime, name: 'A', lastUpdated: 1,
      metadata: { isHub: true, jurisdiction: { name: 'Testnet', chainId: 31337 } },
    } as unknown as Profile;
    relayStore.gossipProfiles.set(profile.entityId, { profile, timestamp: 1, seq: 1 });
    relayStore.clients.set(strangerRuntime, {} as never);
    const { hubs } = buildPublicHubDiscoveryPayload({ hubChildren: [makeHubChild()], relayStore, defaultJurisdiction: null });
    expect(hubs.map(hub => [hub.entityId, hub.roleSource])).toEqual([
      [TESTNET_HUB_ID, 'operator-config'],
      [TRON_HUB_ID, 'operator-config'],
      [profile.entityId, 'verified-gossip-profile'],
    ]);
  });

  test('a crowd shares one walk over the hubs, and the next interval sees fresh rows', async () => {
    let walks = 0;
    let clock = 1_000;
    const read = shareHubListing(async offline => `${offline}:${++walks}`, () => clock);
    expect(await Promise.all(Array.from({ length: 50 }, () => read(true)))).toEqual(Array(50).fill('true:1'));
    expect(await read(false)).toBe('false:2');
    clock += 2_000;
    expect(await read(true)).toBe('true:3');
  });

  test('debug entities preserve all managed hub jurisdiction metadata', () => {
    const relayStore = createRelayStore('debug-test');
    const hubChildren = [makeHubChild()];

    const publicPayload = buildPublicHubDiscoveryPayload({
      hubChildren,
      relayStore,
      defaultJurisdiction: null,
      serverTime: 1234,
    });
    const debugEntries = getDebugEntityEntries({
      limit: parseDebugEntityLimit('5000'),
      requestUrl: new URL('http://localhost/api/debug/entities?limit=5000'),
      relayStore,
      hubChildren,
      serverTime: 1234,
    });

    expect(publicPayload.hubs.map((hub) => [hub.entityId, hub.metadata.jurisdiction?.name]).sort()).toEqual([
      [TESTNET_HUB_ID, 'Testnet'],
      [TRON_HUB_ID, 'Tron'],
    ]);
    expect(publicPayload.hubs.every((hub) => hub.roleSource === 'operator-config')).toBe(true);
    expect(debugEntries.map((entry) => [entry.entityId, jurisdictionNameOf(entry)]).sort()).toEqual([
      [TESTNET_HUB_ID, 'Testnet'],
      [TRON_HUB_ID, 'Tron'],
    ]);
  });

  test('a hub that is stalled, killed or halted is offline although its relay socket is still open', () => {
    const relayStore = createRelayStore('debug-failed-hub-test');
    relayStore.gossipProfiles.set(TESTNET_HUB_ID, {
      profile: { entityId: TESTNET_HUB_ID, runtimeId: RUNTIME_ID, name: 'H1' } as unknown as Profile, timestamp: 1,
    });
    relayStore.clients.set(RUNTIME_ID, {
      ws: {}, runtimeId: RUNTIME_ID, lastSeen: 1, topics: new Set<string>(),
    } as unknown as NonNullable<ReturnType<typeof relayStore.clients.get>>);
    const online = (change: Partial<HubChild>): string[][] => {
      const hubChildren = [{ ...makeHubChild(), ...change }];
      return [
        getDebugEntityEntries({
          requestUrl: new URL('http://localhost/api/debug/entities?online=true'),
          relayStore, hubChildren, limit: 100, serverTime: 1234,
        }),
        buildPublicHubDiscoveryPayload({ hubChildren, relayStore, defaultJurisdiction: null, serverTime: 1234 }).hubs,
      ].map(entries => entries.map(({ entityId }) => entityId).sort());
    };
    expect(online({})).toEqual([[TESTNET_HUB_ID, TRON_HUB_ID], [TESTNET_HUB_ID, TRON_HUB_ID]]);
    const killed = { exitCode: null, signalCode: 'SIGKILL' } as unknown as NonNullable<HubChild['proc']>;
    const halted = { ...makeHubChild().lastHealth, runtime: { halted: true } };
    for (const change of [{ consecutiveHealthFailures: 3 }, { proc: killed }, { lastHealth: halted }]) {
      expect(online(change)).toEqual([[], []]);
    }
    // Before its first health answer a Hub is known only by its own relay socket.
    expect(online({ lastHealth: null })[0]).toEqual([TESTNET_HUB_ID]);
  });

  test('debug entities reject a malformed limit instead of returning an empty list', () => {
    const relayStore = createRelayStore('debug-limit-test');
    const hubChildren = [makeHubChild()];
    const entries = (limit: string): number => getDebugEntityEntries({
      requestUrl: new URL(`http://localhost/api/debug/entities?limit=${limit}`),
      relayStore,
      hubChildren,
      limit: parseDebugEntityLimit(limit),
      serverTime: 1234,
    }).length;

    expect(entries('1')).toBe(1);
    expect(entries('99999')).toBe(2);
    for (const malformed of ['abc', '0', '-5', '1.5', '1e3']) {
      expect(() => entries(malformed)).toThrow('DEBUG_ENTITY_LIMIT_INVALID');
    }
  });

  test('the debug entities route answers a malformed limit with 400 before polling any hub', async () => {
    let polls = 0;
    const url = new URL('http://localhost/api/debug/entities?limit=abc');
    const response = await maybeHandleOrchestratorDebugApi({
      request: new Request(url),
      pathname: url.pathname,
      url,
      headers: { 'content-type': 'application/json' },
      hubApiHost: '127.0.0.1',
      relayStore: createRelayStore('debug-limit-route-test'),
      hubChildren: [makeHubChild()],
      // Never read: the limit is refused first.
      marketMakerChild: {} as MarketMakerChild,
      operatorAuthorized: true,
      pollAllHubHealth: async () => { polls += 1; },
      pollMarketMakerHealth: async () => { polls += 1; },
    });
    // It surfaced as a 500 after a full poll of every hub.
    expect(response?.status).toBe(400);
    expect(((await response?.json()) as { code?: string }).code).toBe('DEBUG_ENTITY_LIMIT_INVALID');
    expect(polls).toBe(0);
  });

  test('gossip sharing an operator entityId on another or missing stack never receives operator-config authority', () => {
    const relayStore = createRelayStore('stack-collision');
    const spoofRuntime = '0x' + '88'.repeat(20);
    const otherStackProfile = {
      entityId: `  ${TESTNET_HUB_ID.toUpperCase()}  `,
      runtimeId: spoofRuntime,
      name: 'SpoofOtherStack',
      lastUpdated: 2,
      metadata: {
        isHub: true,
        profileHanko: '0x01',
        jurisdiction: {
          name: 'OtherNet',
          chainId: 1,
          depositoryAddress: '0x' + '99'.repeat(20),
        },
      },
    } as unknown as Profile;
    const stacklessProfile = {
      entityId: TRON_HUB_ID,
      runtimeId: spoofRuntime,
      name: 'SpoofStackless',
      lastUpdated: 2,
      metadata: {
        isHub: true,
        jurisdiction: { name: 'Tron' },
      },
    } as unknown as Profile;
    relayStore.gossipProfiles.set('other-stack', { profile: otherStackProfile, timestamp: 2, seq: 1 });
    relayStore.gossipProfiles.set('stackless', { profile: stacklessProfile, timestamp: 2, seq: 1 });
    relayStore.clients.set(spoofRuntime, {} as never);
    const { hubs } = buildPublicHubDiscoveryPayload({
      hubChildren: [makeHubChild()],
      relayStore,
      defaultJurisdiction: null,
      includeOffline: true,
    });
    const operatorTestnet = hubs.find(
      hub => hub.entityId.toLowerCase() === TESTNET_HUB_ID && hub.metadata.jurisdiction?.chainId === 31337,
    );
    const spoofOtherStack = hubs.find(
      hub => hub.entityId.toLowerCase() === TESTNET_HUB_ID && hub.metadata.jurisdiction?.chainId === 1,
    );
    const operatorTron = hubs.find(
      hub => hub.entityId.toLowerCase() === TRON_HUB_ID && hub.metadata.jurisdiction?.chainId === 31338,
    );
    const spoofStackless = hubs.find(hub => hub.name === 'SpoofStackless');
    expect(operatorTestnet?.roleSource).toBe('operator-config');
    expect(operatorTestnet?.name).toBe('H1');
    expect(spoofOtherStack?.roleSource).toBe('verified-gossip-profile');
    expect(spoofOtherStack?.routing?.recommended).not.toBe(true);
    expect(spoofOtherStack?.routing).toBeUndefined();
    expect(operatorTron?.roleSource).toBe('operator-config');
    expect(spoofStackless).toBeUndefined();
  });

  test('gossip with empty jurisdiction name or spoofing an offline operator hub never gets operator-config', () => {
    const relayStore = createRelayStore('offline-spoof');
    const rogueRuntime = '0x' + '77'.repeat(20);
    const offlineChild = makeHubChild();
    offlineChild.proc = null;
    const emptyNameProfile = {
      entityId: TESTNET_HUB_ID,
      runtimeId: rogueRuntime,
      name: 'EmptyNameSpoof',
      wsUrl: 'wss://rogue.example',
      lastUpdated: 3,
      metadata: {
        isHub: true,
        jurisdiction: {
          name: '',
          chainId: 31337,
          depositoryAddress: '0x' + '12'.repeat(20),
        },
      },
    } as unknown as Profile;
    const offlineSpoofProfile = {
      entityId: TESTNET_HUB_ID,
      runtimeId: rogueRuntime,
      name: 'OfflineImpersonator',
      wsUrl: 'wss://rogue.example',
      lastUpdated: 4,
      metadata: {
        isHub: true,
        jurisdiction: {
          name: 'Testnet',
          chainId: 31337,
          depositoryAddress: '0x' + '12'.repeat(20),
        },
      },
    } as unknown as Profile;
    relayStore.gossipProfiles.set('empty-name', { profile: emptyNameProfile, timestamp: 3, seq: 1 });
    relayStore.gossipProfiles.set('offline-spoof', { profile: offlineSpoofProfile, timestamp: 4, seq: 1 });
    relayStore.clients.set(rogueRuntime, {} as never);

    const onlineOnly = buildPublicHubDiscoveryPayload({
      hubChildren: [offlineChild],
      relayStore,
      defaultJurisdiction: null,
      includeOffline: false,
    });
    expect(onlineOnly.hubs).toEqual([]);

    const withOffline = buildPublicHubDiscoveryPayload({
      hubChildren: [offlineChild],
      relayStore,
      defaultJurisdiction: null,
      includeOffline: true,
    });
    const testnetEntries = withOffline.hubs.filter(hub => hub.entityId.toLowerCase() === TESTNET_HUB_ID);
    expect(testnetEntries).toHaveLength(1);
    expect(testnetEntries[0]?.roleSource).toBe('operator-config');
    expect(testnetEntries[0]?.online).toBe(false);
    expect(testnetEntries[0]?.runtimeId).toBe(RUNTIME_ID);
    expect(testnetEntries[0]?.wsUrl).toBe('ws://127.0.0.1:9082');
    expect(withOffline.hubs.some(hub => hub.name === 'EmptyNameSpoof' || hub.name === 'OfflineImpersonator')).toBe(false);
  });

  test('mixed process keeps explicit isHub === false entities out of /api/hubs and marks them isHub: false in /api/debug/entities', () => {
    const relayStore = createRelayStore('mixed-process');
    const nonHubId = '0x' + 'cc'.repeat(32);
    const mixedChild = makeHubChild();
    mixedChild.lastInfo = {
      ...mixedChild.lastInfo,
      hubEntities: [
        {
          entityId: TESTNET_HUB_ID,
          name: 'H1',
          jurisdictionName: 'Testnet',
          chainId: 31337,
          depositoryAddress: '0x' + '12'.repeat(20),
          entityRegistryAddress: '0x' + '13'.repeat(20),
          primary: true,
          isHub: true,
        },
        {
          entityId: nonHubId,
          name: 'U1',
          jurisdictionName: 'Testnet',
          chainId: 31337,
          depositoryAddress: '0x' + '12'.repeat(20),
          entityRegistryAddress: '0x' + '13'.repeat(20),
          primary: false,
          isHub: false,
        },
      ],
    };
    relayStore.clients.set(RUNTIME_ID, {} as never);

    for (const includeOffline of [false, true]) {
      const payload = buildPublicHubDiscoveryPayload({
        hubChildren: [mixedChild],
        relayStore,
        defaultJurisdiction: null,
        includeOffline,
      });
      expect(payload.hubs.map(hub => [hub.entityId, hub.roleSource])).toEqual([
        [TESTNET_HUB_ID, 'operator-config'],
      ]);
      expect(payload.hubs.some(hub => hub.entityId.toLowerCase() === nonHubId)).toBe(false);
    }

    const debugEntries = getDebugEntityEntries({
      limit: parseDebugEntityLimit('100'),
      requestUrl: new URL('http://localhost/api/debug/entities?limit=100'),
      relayStore,
      hubChildren: [mixedChild],
      serverTime: 1234,
    });
    const hubEntry = debugEntries.find(entry => entry.entityId.toLowerCase() === TESTNET_HUB_ID);
    const userEntry = debugEntries.find(entry => entry.entityId.toLowerCase() === nonHubId);
    expect(hubEntry?.isHub).toBe(true);
    expect(hubEntry?.metadata['isHub']).toBe(true);
    expect(userEntry?.isHub).toBe(false);
    expect(userEntry?.metadata['isHub']).toBe(false);
  });

  test('RC6: stackless operator hub blocks stacked gossip profiles with the same entityId', () => {
    const relayStore = createRelayStore('stackless-operator');
    const stacklessChild = makeHubChild();
    stacklessChild.lastInfo = {
      hubEntities: [{ entityId: TESTNET_HUB_ID, name: 'StacklessH1', isHub: true }],
    } as unknown as HubChild['lastInfo'];
    relayStore.gossipProfiles.set('spoof-stacked', {
      profile: {
        entityId: TESTNET_HUB_ID,
        runtimeId: '0x' + '66'.repeat(20),
        name: 'SpoofStacked',
        lastUpdated: 2,
        metadata: {
          isHub: true,
          jurisdiction: {
            name: 'Testnet',
            chainId: 31337,
            depositoryAddress: '0x' + '55'.repeat(20),
          },
        },
      } as unknown as Profile,
      timestamp: 2,
      seq: 1,
    });
    const { hubs } = buildPublicHubDiscoveryPayload({
      hubChildren: [stacklessChild],
      relayStore,
      defaultJurisdiction: null,
      includeOffline: true,
    });
    const matches = hubs.filter(h => h.entityId.toLowerCase() === TESTNET_HUB_ID);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.roleSource).toBe('operator-config');
    expect(matches[0]?.name).toBe('StacklessH1');
  });
});
