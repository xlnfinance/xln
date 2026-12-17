import { describe, expect, test } from 'bun:test';
import {
  buildPublicHubDiscoveryPayload,
  getDebugEntityEntries,
  parseDebugEntityLimit,
  shareHubListing,
} from '../../../node/orchestrator/hub/public-discovery';
import { maybeHandleOrchestratorDebugApi } from '../../../node/orchestrator/debug-api';
import type { HubChild, MarketMakerChild } from '../../../node/orchestrator/orchestrator-types';
import { createRelayStore } from '../../../node/network/relay/store';
import type { Profile } from '../../../entity/profile';

const RUNTIME_ID = '0x' + '11'.repeat(20);
const TESTNET_HUB_ID = '0x' + 'aa'.repeat(32);
const TRON_HUB_ID = '0x' + 'bb'.repeat(32);

const makeHubChild = (): HubChild => ({
  name: 'H1',
  region: 'local',
  seed: 'h1-seed',
  authSeed: 'h1-auth',
  signerLabel: 'h1',
  apiPort: 8082,
  publicPort: 9082,
  dbPath: '/tmp/xln-h1',
  deployTokens: true,
  proc: { exitCode: null } as unknown as NonNullable<HubChild['proc']>,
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
});
