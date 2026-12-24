import { expect, test } from 'bun:test';

import { decodeGossipProfileBatchRequest, selectFromDirectory, selectProfileBatch } from '../../../node/network/p2p/gossip/profile-batch';
import { RuntimeP2P } from '../../../node/network/p2p/p2p';
import type { Profile } from '../../../entity/profile';
import { createEmptyEnv } from '../../../runtime';

const profile = (index: number): Profile => ({
  entityId: `entity-${index}`,
  runtimeId: `runtime-${index}`,
  wsUrl: null,
  relays: [],
  lastUpdated: index,
  metadata: { isHub: false },
}) as Profile;

test('gossip batch caps explicit ids and never exceeds the server limit', () => {
  const profiles = Array.from({ length: 8 }, (_, index) => profile(index));
  const selected = selectProfileBatch(
    profiles,
    { ids: profiles.map(item => item.entityId), limit: 100 },
    3,
  );

  expect(selected).toHaveLength(3);
  expect(selected.map(item => item.entityId)).toEqual(['entity-2', 'entity-1', 'entity-0']);
});

test('gossip_request rejects an uncapped ids array at decode', () => {
  const ids = Array.from({ length: 1001 }, (_, index) => `0x${index.toString(16).padStart(64, '0')}`);
  expect(() => decodeGossipProfileBatchRequest({ ids })).toThrow('P2P_GOSSIP_REQUEST_IDS_INVALID');
});

const ALICE = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BOB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CAROL = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const H1 = '0x1111111111111111111111111111111111111111111111111111111111111111';
const H2 = '0x2222222222222222222222222222222222222222222222222222222222222222';

const routedProfile = (
  entityId: string,
  isHub: boolean,
  peers: string[],
): Profile => ({
  entityId,
  entityEncryptionPublicKey: `0x${entityId.slice(2, 66)}`,
  runtimeId: entityId.slice(0, 42),
  name: entityId.slice(0, 6),
  avatar: '',
  bio: '',
  website: '',
  lastUpdated: 1,
  runtimeEncPubKey: `0x${entityId.slice(2, 66)}`,
  publicAccounts: peers,
  wsUrl: null,
  relays: [],
  metadata: { routingFeePPM: 10, baseFee: 0n, isHub },
  accounts: peers.map(counterpartyId => ({
    counterpartyId,
    domain: { chainId: 31_337, depositoryAddress: '0x1111111111111111111111111111111111111111' },
    tokenCapacities: { 1: { outCapacity: 1_000_000n, inCapacity: 1_000_000n } },
  })),
});

test('routeTo returns the profile chains that route source to target (and nothing else)', () => {
  const profiles = [
    routedProfile(ALICE, false, [H1]),
    routedProfile(BOB, false, [H1]),
    routedProfile(CAROL, false, [H2]),
    routedProfile(H1, true, []),
    routedProfile(H2, true, []),
  ];
  const selected = selectProfileBatch(profiles, {
    routeTo: { source: ALICE, target: BOB, tokenId: 1, amount: 10n, maxRoutes: 50 },
  });
  expect(selected.map(item => item.entityId).sort()).toEqual([H1, BOB].sort());
});

test('routeTo with unknown route still returns the target profile', () => {
  const profiles = [routedProfile(ALICE, false, [H1]), routedProfile(CAROL, false, [H2]), routedProfile(H1, true, [])];
  const selected = selectProfileBatch(profiles, { routeTo: { source: ALICE, target: CAROL } });
  expect(selected.map(item => item.entityId)).toEqual([CAROL]);
});

test('routeTo decodes from the wire with a decimal amount and rejects unknown keys', () => {
  const decoded = decodeGossipProfileBatchRequest({
    routeTo: { source: ALICE.toUpperCase(), target: BOB, tokenId: 1, amount: '123', maxRoutes: 500 },
  });
  expect(decoded.routeTo).toEqual({ source: ALICE, target: BOB, tokenId: 1, amount: 123n, maxRoutes: 50 });
  expect(() => decodeGossipProfileBatchRequest({ routeTo: { source: ALICE, target: BOB, extra: 1 } })).toThrow();
  expect(() => decodeGossipProfileBatchRequest({ routeTo: { source: ALICE, target: BOB, amount: -1 } })).toThrow();
});

test('relay sinceSeq cursor returns exactly what was stored after the cursor, regardless of profile clocks', async () => {
  const { createRelayStore, getProfileBatchPage, storeVerifiedGossipProfile } = await import('../../../node/network/relay/store');
  const store = createRelayStore('0x' + '1'.repeat(40));
  const older = { ...routedProfile(ALICE, false, [H1]), lastUpdated: 10 };
  const newer = { ...routedProfile(BOB, false, [H1]), lastUpdated: 1_000 };
  storeVerifiedGossipProfile(store, newer);
  const cursorAfterNewer = store.gossipSeq;
  storeVerifiedGossipProfile(store, older);
  expect(getProfileBatchPage(store, { set: 'default', sinceSeq: cursorAfterNewer }).profiles.map(p => p.entityId)).toEqual([ALICE]);
  expect(getProfileBatchPage(store, { set: 'default', sinceSeq: store.gossipSeq })).toEqual({
    profiles: [], cursor: store.gossipSeq, hasMore: false,
  });
});

test('a page follows the order of receipt when an old profile is announced again, and an id is found without the rest', async () => {
  const { createRelayStore, getProfileBatchPage, storeVerifiedGossipProfile } = await import('../../../node/network/relay/store');
  const store = createRelayStore('0x' + '1'.repeat(40));
  for (const id of [ALICE, BOB, CAROL]) storeVerifiedGossipProfile(store, routedProfile(id, id === CAROL, []));
  storeVerifiedGossipProfile(store, { ...routedProfile(ALICE, false, []), lastUpdated: 2 });
  expect(getProfileBatchPage(store, { ids: [BOB.toUpperCase().replace('0X', '0x')] }).profiles.map(p => p.entityId)).toEqual([BOB]);
  const withoutScan = {
    all: () => { throw new Error('TEST_DIRECTORY_SCANNED'); },
    get: (id: string) => store.gossipProfiles.get(id)?.profile,
    graph: () => { throw new Error('TEST_GRAPH_BUILT'); },
  };
  expect(selectFromDirectory(withoutScan, { ids: [BOB], depth: 3 }).map(p => p.entityId)).toEqual([BOB]);
  const pages: string[][] = [];
  for (let cursor = 0, more = true; more;) {
    const page = getProfileBatchPage(store, { set: 'default', sinceSeq: cursor, limit: 1 });
    pages.push(page.profiles.map(p => p.entityId));
    cursor = page.cursor!;
    more = page.hasMore!;
  }
  expect(pages).toEqual([[BOB], [CAROL], [ALICE]]);
  expect(getProfileBatchPage(store, { set: 'hubs', sinceSeq: 0 })).toMatchObject({
    profiles: [{ entityId: CAROL }], cursor: store.gossipSeq, hasMore: false,
  });
});

test('a route graph outlives the announcements of others, but a new Account of either end is found at once', async () => {
  const { createRelayStore, getProfileBatchPage, storeVerifiedGossipProfile } = await import('../../../node/network/relay/store');
  const store = createRelayStore('0x' + '1'.repeat(40));
  let clock = 0;
  const announce = (id: string, isHub: boolean, peers: string[]) =>
    storeVerifiedGossipProfile(store, { ...routedProfile(id, isHub, peers), lastUpdated: clock += 1 });
  const route = (now: number, tokenId?: number) => getProfileBatchPage(store, {
    routeTo: { source: ALICE, target: CAROL, ...(tokenId === undefined ? {} : { tokenId }) },
  }, now).profiles.map(p => p.entityId).sort();
  const graph = (tokenId = 1) => store.routeGraphs.get(tokenId)?.graph;
  announce(BOB, true, []);
  announce(ALICE, false, []);
  announce(CAROL, false, []);
  expect(route(1_000)).toEqual([CAROL]);
  announce(ALICE, false, [BOB]);
  expect(route(1_001)).toEqual([CAROL]);
  announce(CAROL, false, [BOB]);
  expect(route(1_002)).toEqual([BOB, CAROL].sort());

  const built = graph();
  announce(BOB, true, []);
  expect(route(6_001)).toEqual([BOB, CAROL].sort());
  expect(graph()).toBe(built!);
  route(6_002);
  expect(graph()).not.toBe(built!);

  const main = graph();
  for (const tokenId of [7, 8, 9, 10]) route(6_003, tokenId);
  // Three places for other tokens; a recent graph is not pushed out, and the default token keeps its own.
  expect([...store.routeGraphs.keys()].sort((a, b) => a - b)).toEqual([1, 7, 8, 9]);
  expect(graph()).toBe(main!);
  const seven = graph(7);
  announce(BOB, true, []);
  route(6_004, 7);
  expect(graph(7)).toBe(seven!);
  announce(BOB, true, []);
  route(11_003, 10);
  expect(store.routeGraphs.size).toBe(4);
  expect(graph(10)).toBeDefined();
  expect(graph()).toBe(main!);
});

test('relay sequence pages cannot skip profiles beyond one batch', async () => {
  const { createRelayStore, getProfileBatchPage, storeVerifiedGossipProfile } = await import('../../../node/network/relay/store');
  const count = 1_005;
  const store = createRelayStore('0x' + '1'.repeat(40), { maxGossipProfilesPerRuntime: count });
  for (let index = 0; index < count; index += 1) {
    const entityId = `0x${index.toString(16).padStart(64, '0')}`;
    storeVerifiedGossipProfile(store, { ...routedProfile(entityId, false, []), lastUpdated: index + 1 });
  }
  const first = getProfileBatchPage(store, { set: 'default', sinceSeq: 0 });
  if (first.cursor === undefined) throw new Error('TEST_GOSSIP_CURSOR_MISSING');
  const second = getProfileBatchPage(store, { set: 'default', sinceSeq: first.cursor });
  expect(first.profiles).toHaveLength(1_000);
  expect(first.hasMore).toBe(true);
  expect(second.profiles).toHaveLength(5);
  expect(second.cursor).toBe(store.gossipSeq);
  expect(second.hasMore).toBe(false);
  expect(new Set([...first.profiles, ...second.profiles].map(item => item.entityId)).size).toBe(count);
});

test('an invalid profile page fails only the matching request and keeps its cursor', async () => {
  const p2p = new RuntimeP2P({
    env: createEmptyEnv('gossip-page-error'),
    runtimeId: `0x${'12'.repeat(20)}`,
    onEntityInputs: () => {},
    onGossipProfiles: () => {},
  });
  const client = { gossipCursor: 42 };
  const replies: boolean[] = [];
  const internals = p2p as unknown as {
    profilePageRequests: Map<string, { client: object; resolve: (ok: boolean) => void }>;
    handleGossipResponse: (from: string, data: unknown, client: object, id: string) => Promise<void>;
  };
  internals.profilePageRequests.set('page', { client, resolve: ok => replies.push(ok) });
  const invalid = { profiles: [], jurisdictions: [], cursor: -1 };
  await internals.handleGossipResponse('other', invalid, {}, 'page');
  expect(replies).toEqual([]);
  await internals.handleGossipResponse('relay', invalid, client, 'page');
  expect(replies).toEqual([false]);
  expect(client.gossipCursor).toBe(42);
});

test('a full gossip response rewinds the relay-session cursor before continuing pagination', async () => {
  const p2p = new RuntimeP2P({
    env: createEmptyEnv('gossip-cursor-rewind'),
    runtimeId: `0x${'12'.repeat(20)}`,
    onEntityInputs: () => {},
    onGossipProfiles: () => {},
  });
  const client = { gossipCursor: 5_000 };
  let incrementalRequests = 0;
  const internals = p2p as unknown as {
    handleGossipResponse: (from: string, payload: unknown, client: { gossipCursor: number }) => Promise<void>;
    requestSeedGossip: (mode: 'incremental' | 'full') => void;
  };
  internals.requestSeedGossip = mode => {
    if (mode === 'incremental') incrementalRequests += 1;
  };

  await internals.handleGossipResponse('relay', {
    profiles: [],
    jurisdictions: [],
    cursor: 41,
    hasMore: true,
  }, client);
  expect(client.gossipCursor).toBe(41);
  expect(incrementalRequests).toBe(1);
});

test('seed readiness refreshes again when a profile announces after the first cursor drain', async () => {
  const p2p = new RuntimeP2P({
    env: createEmptyEnv('gossip-late-profile'),
    runtimeId: `0x${'12'.repeat(20)}`,
    onEntityInputs: () => {},
    onGossipProfiles: () => {},
  });
  let found = false;
  let requests = 0;
  let waits = 0;
  const internals = p2p as unknown as {
    getActiveClient: () => object;
    hasProfileForEntity: () => boolean;
    requestSeedGossip: (mode: 'incremental' | 'full') => void;
    waitForActiveDelay: () => Promise<boolean>;
  };
  internals.getActiveClient = () => ({});
  internals.hasProfileForEntity = () => found;
  internals.requestSeedGossip = mode => {
    if (mode === 'incremental') requests += 1;
  };
  internals.waitForActiveDelay = async () => {
    waits += 1;
    if (waits === 2) found = true;
    return true;
  };

  await expect(p2p.refreshSeedProfilesAndWait([ALICE], 1_000)).resolves.toBe(true);
  expect(requests).toBe(2);
});

test('explicit gossip lookup never advances the directory cursor', async () => {
  const { createRelayStore, getProfileBatchPage, storeVerifiedGossipProfile } = await import('../../../node/network/relay/store');
  const store = createRelayStore('0x' + '1'.repeat(40));
  storeVerifiedGossipProfile(store, routedProfile(ALICE, false, []));
  expect(getProfileBatchPage(store, { ids: [ALICE] })).toEqual({ profiles: [expect.objectContaining({ entityId: ALICE })] });
});

test('ids with depth pulls the neighbourhood along publicAccounts, bounded by depth', () => {
  const profiles = [
    routedProfile(ALICE, false, [H1]),
    routedProfile(H1, true, [H2]),
    routedProfile(H2, true, [BOB]),
    routedProfile(BOB, false, []),
  ];
  const ids = (depth: number) => selectProfileBatch(profiles, { ids: [ALICE], depth }).map(p => p.entityId).sort();
  expect(ids(1)).toEqual([ALICE]);
  expect(ids(2)).toEqual([ALICE, H1].sort());
  expect(ids(3)).toEqual([ALICE, H1, H2].sort());
  expect(() => decodeGossipProfileBatchRequest({ ids: [ALICE], depth: 4 })).toThrow();
});

test('prefix lookup pages by entityId with an exclusive after cursor', () => {
  const ids = ['0xaa01', '0xaa02', '0xaa03', '0xab01'].map(p => p + '0'.repeat(66 - p.length));
  const profiles = ids.map(id => routedProfile(id, false, []));
  const page1 = selectProfileBatch(profiles, { prefix: '0xaa', limit: 2 }).map(p => p.entityId);
  expect(page1).toEqual([ids[0], ids[1]]);
  const page2 = selectProfileBatch(profiles, { prefix: '0xaa', limit: 2, after: page1[1] }).map(p => p.entityId);
  expect(page2).toEqual([ids[2]]);
  expect(decodeGossipProfileBatchRequest({ prefix: '0xAA01', limit: 100 }).prefix).toBe('0xaa01');
  expect(() => decodeGossipProfileBatchRequest({ prefix: '0xa' })).toThrow();
});
