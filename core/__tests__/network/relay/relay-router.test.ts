import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Wallet, getBytes } from 'ethers';
import { verifyProfileSignature } from '../../../entity/profile/profile-signing';
import { DaemonControlClient } from '../../../node/orchestrator/daemon-control';
import { verifyDuringHubStartup } from '../../../node/orchestrator/hub/node/profile-verifier';
import type { Profile } from '../../../entity/profile';
import { reserveRelayUpgrade, type RelaySlot } from '../../../node/network/relay/admission';
import { gossipReadFloor } from '../../../node/network/relay/reads/read-budget';
import { forgetRelaySocketRuntimeId } from '../../../node/network/relay/router';
import { createHelloChallengeRegistry } from '../../../node/network/p2p/auth/hello-challenge';
import { handleSharedRelayMessage, handleSharedRelayPong } from '../../../node/network/relay/ws-handler';
import { routeRelayMessage } from './route-relay-message';
import {
  createRelayStore,
  getProfileBatchPage,
  pushDebugEvent,
  storeVerifiedGossipProfile,
  storeVerifiedJurisdictionAnnouncement,
} from '../../../node/network/relay/store';
import { deserializeWsMessage, hashHelloMessage, hashRuntimeWsFrame, type RuntimeWsMessage } from '../../../node/network/p2p/ws-protocol';
import { deriveSignerAddressSync, signDigest } from '../../../account/crypto';
import { DEFAULT_GOSSIP_BATCH_LIMIT } from '../../../node/network/p2p/gossip/profile-batch';
import {
  buildCryptographicProfileFixture,
  certifySingleSignerProfileFixture,
  deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';
import { encodeBinaryPayload } from '../../../protocol/serialization/binary-codec';
import { XLN_PROTOCOL_VERSION } from '../../../protocol/version';
import { createJurisdictionGossipAnnouncement } from '../../../protocol/gossip-announcement';

const SERVER_RUNTIME_ID = '0x9999999999999999999999999999999999999999';
const SEED_A = 'relay-router-test-seed-a';
const SEED_B = 'relay-router-test-seed-b';
const SEED_C = 'relay-router-test-seed-c';
const RUNTIME_A = deriveSignerAddressSync(SEED_A, '1');
const RUNTIME_B = deriveSignerAddressSync(SEED_B, '2');
const KEY_A = '0x' + '11'.repeat(32);
const KEY_B = '0x' + '22'.repeat(32);
const JURISDICTION_SIGNER_KEY = `0x${'33'.repeat(32)}`;
const JURISDICTION_SIGNER = new Wallet(JURISDICTION_SIGNER_KEY).address.toLowerCase();
const ENTITY_A = deriveSingleSignerFixtureEntityId(SEED_A, '1');
const ENTITY_B = deriveSingleSignerFixtureEntityId(SEED_B, '2');
const ENTITY_C = deriveSingleSignerFixtureEntityId(SEED_C, '3');
let helloNonceCounter = 0;
const makeHelloNonce = (): string => `nonce_${helloNonceCounter++}`;

type FakeWs = { label: string; data?: { relaySlot?: RelaySlot }; readyState?: number; close?: (code?: number, reason?: string) => void };

const helloAuth = (runtimeId: string, seed: string, key: string, signerId = '1') => {
  const timestamp = Date.now();
  const nonce = makeHelloNonce();
  const signature = signDigest(seed, signerId, hashHelloMessage(runtimeId, key, timestamp, nonce));
  return { nonce, signature, timestamp };
};

const signedHello = (runtimeId: string, seed: string, key: string, signerId = '1') => ({
  type: 'hello',
  from: runtimeId,
  fromEncryptionPubKey: key,
  auth: helloAuth(runtimeId, seed, key, signerId),
});

const TEST_RELAY_AUDIENCE = 'wss://relay.test/relay';
const relayIdentity = new Map([
  [RUNTIME_A.toLowerCase(), { seed: SEED_A, signerId: '1' }],
  [RUNTIME_B.toLowerCase(), { seed: SEED_B, signerId: '2' }],
]);
type TestAuthState = {
  pending: Map<object, { challenge: string; audience: string }>;
  sessions: Map<object, { challenge: string; audience: string }>;
};
const relayAuthStates = new Map<object, TestAuthState>();
let relayAuthCounter = 0;
let relayAuthClock = 0;
afterEach(() => relayAuthStates.clear());
const relayRoute = async (
  config: Parameters<typeof routeRelayMessage>[0],
  ws: Parameters<typeof routeRelayMessage>[1],
  rawMessage: Parameters<typeof routeRelayMessage>[2],
): Promise<boolean> => {
  const configKey = config as object;
  const state = relayAuthStates.get(configKey) ?? {
    pending: new Map(),
    sessions: new Map(),
  };
  relayAuthStates.set(configKey, state);
  const consumeHelloChallenge = (socket: object, claim: unknown) => {
    const binding = state.pending.get(socket);
    state.pending.delete(socket);
    const received = claim as { challenge?: unknown; audience?: unknown } | null;
    return binding && received?.challenge === binding.challenge && received.audience === binding.audience
      ? binding
      : null;
  };
  let message = rawMessage;
  const identity = message.from ? relayIdentity.get(message.from.toLowerCase()) : undefined;
  if (message.type === 'hello' && identity) {
    relayAuthCounter += 1;
    const binding = { challenge: `relay-test-${relayAuthCounter}`, audience: TEST_RELAY_AUDIENCE };
    const timestamp = relayAuthClock = Math.max(Date.now(), relayAuthClock + 1);
    state.pending.set(ws as object, binding);
    state.sessions.set(ws as object, binding);
    message = {
      ...message,
      timestamp,
      audience: binding.audience,
      auth: {
        nonce: binding.challenge,
        timestamp,
        signature: signDigest(
          identity.seed,
          identity.signerId,
          hashHelloMessage(
            message.from!,
            message.fromEncryptionPubKey!,
            timestamp,
            binding.challenge,
            binding.audience,
          ),
        ),
      },
    };
  } else if (identity) {
    const binding = state.sessions.get(ws as object);
    if (binding) {
      const timestamp = relayAuthClock = Math.max(Date.now(), relayAuthClock + 1);
      message = {
        ...message,
        auth: {
          nonce: binding.challenge,
          timestamp,
          signature: signDigest(
            identity.seed,
            identity.signerId,
            hashRuntimeWsFrame(message, binding.audience, binding.challenge, timestamp),
          ),
        },
      };
    }
  }
  return routeRelayMessage({ ...config, consumeHelloChallenge }, ws, message);
};

const buildProfile = (
  entityId: string,
  runtimeId: string,
  runtimeEncPubKey: string,
  overrides: Readonly<{
    lastUpdated?: number;
    name?: string;
    isHub?: boolean;
    certified?: boolean;
  }> = {},
): Profile => {
  const signer = entityId === ENTITY_A
    ? { seed: SEED_A, signerId: '1' }
    : entityId === ENTITY_B
      ? { seed: SEED_B, signerId: '2' }
      : { seed: SEED_C, signerId: '3' };
  const profile = buildCryptographicProfileFixture({
    entityId,
    signingSeed: signer.seed,
    signerId: signer.signerId,
    runtimeId,
    runtimeEncPubKey,
    name: overrides.name ?? (entityId === ENTITY_A ? 'alice' : entityId === ENTITY_B ? 'hub-b' : 'leaf-c'),
    lastUpdated: overrides.lastUpdated,
    isHub: overrides.isHub,
  });
  return overrides.certified === false
    ? profile
    : certifySingleSignerProfileFixture(profile, signer.seed, signer.signerId);
};

const buildJurisdictionAnnouncement = (
  scope: 'community' | 'official' = 'community',
  key = 'community-chain',
) => createJurisdictionGossipAnnouncement({
  scope,
  key,
  name: 'Community Chain',
  rpcUrl: 'https://community.example/rpc',
  blockTimeMs: 1_000,
  currency: 'ETH',
  explorer: 'https://community.example/explorer',
  chainId: 42_161,
  deployer: JURISDICTION_SIGNER,
  foundationRecipient: JURISDICTION_SIGNER,
  entityRegistryDeploymentBlock: 7,
  contracts: {
    account: `0x${'01'.repeat(20)}`,
    depositoryOps: `0x${'02'.repeat(20)}`,
    hashLadderRegistry: `0x${'03'.repeat(20)}`,
    hankoVerifier: `0x${'05'.repeat(20)}`,
    entityRegistryOps: `0x${'04'.repeat(20)}`,
    entityRegistry: `0x${'06'.repeat(20)}`,
    depository: `0x${'07'.repeat(20)}`,
    clauseEvaluator: `0x${'08'.repeat(20)}`,
  },
  stablecoin: { symbol: 'USDT', address: `0x${'09'.repeat(20)}`, tokenId: 1, decimals: 6 },
}, getBytes(JURISDICTION_SIGNER_KEY), scope === 'official' ? JURISDICTION_SIGNER : undefined);

test('a dropped hello_ack keeps waiters asleep until the reconnect is admitted', async () => {
  const store = createRelayStore('test');
  const id = RUNTIME_A.toLowerCase();
  store.missedRelayTargets.set(id, new Set([RUNTIME_B.toLowerCase()]));
  const closed: number[] = [];
  const socket = { send: () => 0, close: (code?: number) => { closed.push(code ?? 0); } };
  const config = { store, send: () => 0 };
  await relayRoute(config, socket, signedHello(RUNTIME_A, SEED_A, KEY_A));
  expect(closed).toEqual([1013]);
  expect(store.clients.has(id)).toBe(false);
  expect(store.missedRelayTargets.has(id)).toBe(true);

  const next = { send: () => -1 };
  await relayRoute({ ...config, send: next.send }, next, signedHello(RUNTIME_A, SEED_A, KEY_A));
  expect(store.clients.get(id)?.ws).toBe(next);
  expect(store.missedRelayTargets.has(id)).toBe(false);
});

test('offline destinations reclaim disconnected senders and a full table disconnects nobody', async () => {
  const store = createRelayStore(SERVER_RUNTIME_ID);
  const closed: number[] = [];
  const socket = { send: () => 1, readyState: 1, close: (code?: number) => { closed.push(code ?? 0); } };
  const config = { store, send: socket.send };
  await relayRoute(config, socket, signedHello(RUNTIME_A, SEED_A, KEY_A));
  const sender = RUNTIME_A.toLowerCase();
  const target = RUNTIME_B.toLowerCase();
  const pending = store.missedRelayTargets;
  const request = () => relayRoute(config, socket, {
    type: 'entity_inputs', id: makeHelloNonce(), from: RUNTIME_A, fromEncryptionPubKey: KEY_A,
    to: RUNTIME_B, payload: new Uint8Array([1]), encrypted: true, entityId: ENTITY_B, txs: 1,
  });
  pending.set('gone', new Set(['disconnected']));
  for (let i = 1; i < 10_000; i++) pending.set(String(i), new Set([sender]));
  await request();
  expect(closed).toEqual([]);
  expect(pending.size).toBe(10_000);
  expect(pending.has('gone')).toBe(false);
  expect(pending.get('1')).toEqual(new Set([sender]));
  expect(pending.get(target)).toEqual(new Set([sender]));

  pending.set(target, new Set(Array.from({ length: 256 }, (_, i) => 'gone-' + i)));
  await request();
  expect(closed).toEqual([]);
  expect(pending.get(target)).toEqual(new Set([sender]));

  pending.delete(target);
  pending.set('also-live', new Set([sender]));
  store.clients.get(sender)!.waitingFor!.add('1');
  await request();
  expect(closed).toEqual([]);
  expect(pending.size).toBe(10_000);
  expect(pending.has('1')).toBe(false);
  expect(store.clients.get(sender)?.waitingFor).not.toContain('1');
  expect(pending.get('2')).toEqual(new Set([sender]));
  expect(pending.get(target)).toEqual(new Set([sender]));

  const live = Array.from({ length: 256 }, (_, i) => 'live-' + i);
  for (const id of live) store.clients.set(id, store.clients.get(sender)!);
  pending.delete('also-live');
  pending.set(target, new Set(live));
  await request();
  expect(closed).toEqual([]);
  expect(pending.get(target)).toEqual(new Set(live));
});

const missedInput = (from: string, to: string) => ({
  type: 'entity_inputs',
  id: 'missed-input',
  from,
  to,
  fromEncryptionPubKey: from === RUNTIME_A ? KEY_A : KEY_B,
  encrypted: true,
  payload: new Uint8Array([1]),
});

test('closing a sender removes only its outgoing waits and preserves its own waiting peers', async () => {
  const store = createRelayStore('test');
  const a = { readyState: 1, send: () => 1 };
  const b = { readyState: 1, send: () => 1 };
  const ready: RuntimeWsMessage[] = [];
  const config = {
    store,
    send: (_ws: unknown, raw: Uint8Array) => {
      const message = deserializeWsMessage(raw);
      if (message.type === 'peer_ready') ready.push(message);
      return message.type === 'entity_inputs' ? 0 : 1;
    },
  };
  await relayRoute(config, a, signedHello(RUNTIME_A, SEED_A, KEY_A));
  await relayRoute(config, b, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));
  await relayRoute(config, a, missedInput(RUNTIME_A, SERVER_RUNTIME_ID));
  await relayRoute(config, b, missedInput(RUNTIME_B, SERVER_RUNTIME_ID));
  await relayRoute(config, b, missedInput(RUNTIME_B, RUNTIME_A));
  expect(store.missedRelayTargets.get(SERVER_RUNTIME_ID)).toEqual(new Set([RUNTIME_A, RUNTIME_B]));

  expect(forgetRelaySocketRuntimeId(store, a)).toBe(RUNTIME_A);
  expect(store.missedRelayTargets.get(SERVER_RUNTIME_ID)).toEqual(new Set([RUNTIME_B]));
  expect(store.missedRelayTargets.get(RUNTIME_A)).toEqual(new Set([RUNTIME_B]));
  await relayRoute(config, { ...a }, signedHello(RUNTIME_A, SEED_A, KEY_A));
  expect(ready).toEqual([{ type: 'peer_ready', from: RUNTIME_A, to: RUNTIME_B }]);
  expect(store.clients.get(RUNTIME_B)?.waitingFor).toEqual(new Set([SERVER_RUNTIME_ID]));
  forgetRelaySocketRuntimeId(store, b);
  expect(store.missedRelayTargets.size).toBe(0);
});

test('a sender hears that the recipient is back in a new session: the old one may have died with its message', async () => {
  const store = createRelayStore('test');
  const [a, b] = [{ readyState: 1, send: () => 1 }, { readyState: 1, send: () => 1 }];
  const ready: RuntimeWsMessage[] = [];
  const config = {
    store,
    send: (_ws: unknown, raw: Uint8Array) => {
      const message = deserializeWsMessage(raw);
      if (message.type === 'peer_ready') ready.push(message);
      return 1;
    },
  };
  await relayRoute(config, a, signedHello(RUNTIME_A, SEED_A, KEY_A));
  await relayRoute(config, b, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));
  // The socket takes the bytes, but the browser behind it is already dead.
  await relayRoute(config, a, missedInput(RUNTIME_A, RUNTIME_B));
  expect(ready).toEqual([]);
  forgetRelaySocketRuntimeId(store, b);
  await relayRoute(config, { ...b }, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));
  expect(ready).toEqual([{ type: 'peer_ready', from: RUNTIME_B, to: RUNTIME_A }]);
  forgetRelaySocketRuntimeId(store, a);
  expect(store.missedRelayTargets.size).toBe(0);
});

test('a late close preserves waits owned by the replacement socket', async () => {
  const store = createRelayStore('test');
  const config = { store, send: () => 1 };
  const old = { readyState: 1, send: () => 1 };
  const next = { ...old };
  await relayRoute(config, old, signedHello(RUNTIME_A, SEED_A, KEY_A));
  await relayRoute(config, old, missedInput(RUNTIME_A, SERVER_RUNTIME_ID));
  expect(store.missedRelayTargets.has(SERVER_RUNTIME_ID)).toBe(true);
  const pending = relayRoute(config, old, missedInput(RUNTIME_A, RUNTIME_B));
  old.readyState = 3;
  await relayRoute(config, next, signedHello(RUNTIME_A, SEED_A, KEY_A));
  await pending;
  expect(store.missedRelayTargets.size).toBe(0);
  await relayRoute(config, next, missedInput(RUNTIME_A, RUNTIME_B));
  expect(forgetRelaySocketRuntimeId(store, old)).toBeNull();
  expect(store.clients.get(RUNTIME_A)?.ws).toBe(next);
  expect(store.missedRelayTargets.get(RUNTIME_B)).toEqual(new Set([RUNTIME_A]));
  forgetRelaySocketRuntimeId(store, next);
  expect(store.missedRelayTargets.size).toBe(0);
});

describe('the price of a gossip read', () => {
  const fillDirectory = (store: ReturnType<typeof createRelayStore>, count: number): string[] => {
    const template = buildProfile(ENTITY_B, RUNTIME_B, KEY_B);
    const ids = Array.from({ length: count }, (_, index) => `0x${(index + 1).toString(16).padStart(64, '0')}`);
    for (const [index, entityId] of ids.entries()) {
      // The first one lists all others, as a hub does, so that a lookup of one id can return a full page.
      storeVerifiedGossipProfile(store, { ...template, entityId, publicAccounts: index === 0 ? ids.slice(1) : [] });
    }
    return ids;
  };
  const openReader = (store = createRelayStore(SERVER_RUNTIME_ID)) => {
    let answered = 0;
    let refused = 0;
    const config = {
      store,
      send: (_ws: FakeWs, raw: Uint8Array) => {
        // Pages are megabytes: only small frames are decoded here.
        const message = raw.byteLength > 20_000 ? null : deserializeWsMessage(raw);
        if (!message || message.type === 'gossip_response') answered += 1;
        else if (message.error === 'GOSSIP_REQUEST_RATE_LIMITED') refused += 1;
      },
    };
    const connect = async (peer: string | null) => {
      const slot = peer === null ? undefined : reserveRelayUpgrade(store, new Request('http://relay.test/relay'), peer);
      if (slot instanceof Response) throw new Error('TEST_RELAY_SLOT_REFUSED');
      const ws: FakeWs = { label: peer ?? 'reader', readyState: 1, ...(slot ? { data: { relaySlot: slot } } : {}) };
      await relayRoute(config, ws, signedHello(RUNTIME_A, SEED_A, KEY_A));
      return {
        ask: (payload: Record<string, unknown>) => relayRoute(config, ws, {
          type: 'gossip_request', id: 'read', from: RUNTIME_A, fromEncryptionPubKey: KEY_A, to: SERVER_RUNTIME_ID, payload,
        }),
        announce: () => relayRoute(config, ws, {
          type: 'gossip_announce', id: 'own', from: RUNTIME_A, fromEncryptionPubKey: KEY_A,
          payload: { profiles: [buildProfile(ENTITY_A, RUNTIME_A, KEY_A)], jurisdictions: [] },
        }),
        close: () => { forgetRelaySocketRuntimeId(store, ws); slot?.release(); },
      };
    };
    return { store, connect, seen: () => ({ answered, refused }) };
  };

  test.each([
    ['a page of the directory', () => ({ set: 'default', sinceSeq: 0 })],
    ['the neighbours of one id', (ids: string[]) => ({ ids: [ids[0]], depth: 2 })],
  ] as const)('%s costs what it returns, and a spent budget is refused before the work', async (_name, request) => {
    const relay = openReader();
    const ids = fillDirectory(relay.store, 500);
    const socket = await relay.connect(null);
    // 60,000 profiles a minute are 120 pages of 500. Announcing has its own budget: a long read never ends a session.
    for (let page = 0; page < 125; page += 1) await socket.ask(request(ids));
    expect(relay.seen().answered).toBeGreaterThan(100);
    expect(relay.seen().answered).toBeLessThanOrEqual(120);
    expect(relay.seen().answered + relay.seen().refused).toBe(125);
    await socket.announce();
    expect(relay.store.gossipProfiles.has(ENTITY_A)).toBe(true);
  }, 20_000);

  test('a read that returns nothing still costs what it looks at', () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const [source, target] = fillDirectory(store, 1_000);
    const price = (request: Parameters<typeof gossipReadFloor>[0]) => gossipReadFloor(request, store, 0);
    expect(price({ set: 'hubs', sinceSeq: 1_000 })).toBe(20);
    expect(price({ set: 'hubs', sinceSeq: 0 })).toBe(22);
    expect(price({ ids: [ENTITY_A] })).toBe(20);
    const route = { routeTo: { source: source!, target: target! } };
    // The first asker pays for the graph, by the size of the directory; nobody pays for one that is not built.
    expect(price(route)).toBe(1_700);
    getProfileBatchPage(store, route, 0);
    expect(price(route)).toBe(1_200);
    expect(price({ routeTo: { ...route.routeTo, tokenId: 2 } })).toBe(1_700);
    expect(price({ routeTo: { source: ENTITY_A, target: target! } })).toBe(1_200);
    for (const scan of [{ prefix: '0xffff' }, { ids: [], limit: 256 }, { ids: [ENTITY_A], set: 'default' as const }]) {
      expect(price(scan)).toBe(1_200);
    }
  });

  test('a route search is charged by the steps it took', async () => {
    const relay = openReader();
    const domain = { chainId: 31_337, depositoryAddress: '0x1111111111111111111111111111111111111111' };
    const template = buildProfile(ENTITY_B, RUNTIME_B, KEY_B);
    const ids = Array.from({ length: 22 }, (_, index) => `0x${(index + 1).toString(16).padStart(64, '0')}`);
    const hubs = ids.slice(2);
    for (const [index, entityId] of ids.entries()) {
      const isHub = index >= 2;
      relay.store.gossipSeq += 1;
      relay.store.gossipProfiles.set(entityId, {
        timestamp: 1,
        seq: relay.store.gossipSeq,
        profile: {
          ...template,
          entityId,
          metadata: { ...template.metadata, isHub, routingFeePPM: 1 + (index % 7), jurisdiction: { name: 'test', ...domain } },
          accounts: (isHub ? hubs.filter(hub => hub !== entityId) : hubs.slice(index, index + 1)).map(counterpartyId => ({
            counterpartyId, domain, tokenCapacities: { 1: { outCapacity: 10n ** 12n, inCapacity: 10n ** 12n } },
          })),
        },
      });
    }
    const socket = await relay.connect(null);
    // Between 20 linked hubs one search costs more than the floor, which alone would allow 50 of them.
    for (let index = 0; index < 50; index += 1) {
      await socket.ask({ routeTo: { source: ids[0], target: ids[1], amount: '1000' } });
    }
    expect(relay.seen().answered).toBeGreaterThan(1);
    expect(relay.seen().answered).toBeLessThan(40);
    expect(relay.seen().answered + relay.seen().refused).toBe(50);
  }, 20_000);

  test('a first read of a directory above 10,000 profiles fits into one minute', async () => {
    const relay = openReader();
    fillDirectory(relay.store, 500);
    const socket = await relay.connect(null);
    for (let page = 0; page < 100; page += 1) await socket.ask({ set: 'default', sinceSeq: 0 });
    expect(relay.seen()).toEqual({ answered: 100, refused: 0 });
  }, 20_000);

  test('a new socket brings no new budget to an address, and spends nothing of another one', async () => {
    const relay = openReader();
    const route = { routeTo: { source: ENTITY_A, target: ENTITY_B } };
    const spend = async (peer: string) => {
      const before = relay.seen().answered;
      const socket = await relay.connect(peer);
      for (let index = 0; index < 60; index += 1) await socket.ask(route);
      socket.close();
      return relay.seen().answered - before;
    };
    const stranger: number[] = [];
    for (let reconnect = 0; reconnect < 6; reconnect += 1) stranger.push(await spend('203.0.113.9'));
    expect(stranger).toEqual([50, 50, 50, 50, 0, 0]);
    expect(await spend('198.51.100.7')).toBe(50);
    // The services of the operator share one loopback address.
    for (let reconnect = 0; reconnect < 6; reconnect += 1) expect(await spend('127.0.0.1')).toBe(50);
  });
});

describe('relay-router gossip fanout', () => {
  test('rejects oversized gossip before signature verification and closes the session', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sent: RuntimeWsMessage[] = [];
    let verifies = 0;
    let closed: { code?: number; reason?: string } | null = null;
    const ws: FakeWs = {
      label: 'oversize-gossip',
      close: (code, reason) => { closed = { code, reason }; },
    };
    const config = {
      store,
      verifyProfile: async () => {
        verifies += 1;
        return { valid: false };
      },
      send: (_ws: FakeWs, raw: Uint8Array) => sent.push(deserializeWsMessage(raw)),
    };
    await relayRoute(config, ws, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, ws, {
      type: 'gossip_announce',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      payload: {
        profiles: Array.from({ length: DEFAULT_GOSSIP_BATCH_LIMIT + 1 }, () => ({})),
        jurisdictions: [],
      },
    });

    expect(verifies).toBe(0);
    expect(sent.at(-1)).toEqual({ type: 'error', error: 'GOSSIP_ANNOUNCE_RATE_LIMITED' });
    expect(closed).toEqual({ code: 4003, reason: 'relay-gossip-rate-limited' });
    expect(store.clients.has(RUNTIME_A)).toBeFalse();
  });

  test('relay diagnostics use structured logging without decrypting envelopes or forwarding peer errors', () => {
    const routerSource = readFileSync(join(process.cwd(), 'core/node/network/relay/router.ts'), 'utf8');

    expect(routerSource).toContain("const relayRouterLog = createStructuredLogger('relay.router');");
    expect(routerSource).not.toContain('console.');
    expect(routerSource).not.toContain('safeStringify(msg)');
    // Sealed financial frames route without a local decryption hook.
    // Peer control/error frames cannot masquerade as relay responses.
    expect(routerSource).not.toContain('localDeliver');
    expect(routerSource).not.toContain("type === 'entity_inputs' ||");
    expect(routerSource).not.toContain("type === 'error' ||");
  });

  test('records a nonzero message size for tagged BigInt payloads', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const ws: FakeWs = { label: 'bigint' };
    const config = {
      store,
      send: () => {},
    };
    await relayRoute(config, ws, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, ws, {
      type: 'debug_event',
      id: 'bigint-probe',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      payload: { amount: 1n },
    });

    const event = store.debugEvents.find((candidate) => candidate.msgType === 'debug_event');
    expect(event?.size).toBeGreaterThan(0);
  });

  test('bounds pre-auth metadata and records authenticated debug payload size only', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const ws: FakeWs = { label: 'bounded-debug' };
    const sent: RuntimeWsMessage[] = [];
    const config = {
      store,
      send: (_ws: FakeWs, raw: Uint8Array) => sent.push(deserializeWsMessage(raw)),
    };

    await expect(routeRelayMessage(config, ws, {
      type: 'ping',
      from: 'x'.repeat(128),
    })).resolves.toBeUndefined();
    await relayRoute(config, ws, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, ws, {
      type: 'debug_event',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      payload: { message: 'p'.repeat(1024 * 1024) },
    });

    const debugEvent = store.debugEvents.find(event => event.event === 'debug_event');
    expect(debugEvent?.details).toMatchObject({
      payloadBytes: expect.any(Number),
    });
    expect(debugEvent?.details).not.toHaveProperty('payload');
    expect(store.debugEvents.every(event => event.reason !== 'DEBUG_EVENT_TOO_LARGE')).toBe(true);
  });

  test('stores announced profiles without pushing them; peers pull by set/ids', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const wsA: FakeWs = { label: 'A' };
    const wsB: FakeWs = { label: 'B' };

    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsB, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));

    expect(sentBySocket.get(wsA)).toContainEqual({ type: 'hello_ack', to: RUNTIME_A.toLowerCase() });
    expect(sentBySocket.get(wsB)).toContainEqual({ type: 'hello_ack', to: RUNTIME_B.toLowerCase() });

    await relayRoute(config, wsA, {
      type: 'gossip_announce',
      id: 'announce-1',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      to: SERVER_RUNTIME_ID,
      payload: {
        profiles: [
          buildProfile(ENTITY_A, RUNTIME_A, KEY_A, { lastUpdated: 123, name: 'alice' }),
        ],
        jurisdictions: [],
      },
    });

    // Profiles are pull-only: nobody receives a gossip_update for a profile.
    const isGossipUpdate = (message: unknown) => !!message && typeof message === 'object'
      && (message as { type?: string }).type === 'gossip_update';
    expect((sentBySocket.get(wsB) ?? []).some(isGossipUpdate)).toBeFalse();
    expect((sentBySocket.get(wsA) ?? []).some(isGossipUpdate)).toBeFalse();
    expect(store.gossipProfiles.get(ENTITY_A)?.profile?.name).toBe('alice');

    await relayRoute(config, wsB, {
      type: 'gossip_request',
      id: 'req-1',
      from: RUNTIME_B,
      fromEncryptionPubKey: KEY_B,
      to: SERVER_RUNTIME_ID,
      payload: { ids: [ENTITY_A] },
    });
    const response = (sentBySocket.get(wsB) ?? []).find(message =>
      !!message && typeof message === 'object' && (message as { type?: string }).type === 'gossip_response',
    ) as { payload?: { profiles?: Array<{ entityId?: string }> } } | undefined;
    expect(response?.payload?.profiles?.[0]?.entityId).toBe(ENTITY_A);
  });

  test('verifies and broadcasts signed community jurisdiction discovery', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const wsA: FakeWs = { label: 'jurisdiction-source' };
    const wsB: FakeWs = { label: 'jurisdiction-target' };
    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsB, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));
    const announcement = buildJurisdictionAnnouncement();

    await relayRoute(config, wsA, {
      type: 'gossip_announce',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      payload: { profiles: [], jurisdictions: [announcement] },
    });

    expect(store.gossipJurisdictions.size).toBe(1);
    expect(sentBySocket.get(wsB)?.some((message) =>
      (message as { payload?: { jurisdictions?: unknown[] } }).payload?.jurisdictions?.length === 1,
    )).toBeTrue();

    await relayRoute(config, wsA, {
      type: 'gossip_announce',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      payload: {
        profiles: [],
        jurisdictions: [{ ...announcement, rpcUrl: 'https://attacker.example/rpc' }],
      },
    });
    expect(store.gossipJurisdictions.size).toBe(1);
    expect(store.debugEvents.some((event) => event.reason === 'GOSSIP_JURISDICTION_DROPPED_INVALID')).toBeTrue();
  });

  test('community discovery capacity cannot block an official Foundation announcement', () => {
    const community = buildJurisdictionAnnouncement();
    const store = createRelayStore(SERVER_RUNTIME_ID, {
      officialFoundationSignerId: JURISDICTION_SIGNER,
    });
    for (let index = 0; index < 128; index += 1) {
      store.gossipJurisdictions.set(`community-${index}`, community);
    }
    const official = buildJurisdictionAnnouncement('official', 'official-chain');

    expect(storeVerifiedJurisdictionAnnouncement(store, official)).toEqual(official);
    expect(store.gossipJurisdictions.size).toBe(129);
    expect(() => storeVerifiedJurisdictionAnnouncement(
      store,
      buildJurisdictionAnnouncement('community', 'community-over-cap'),
    )).toThrow('RELAY_JURISDICTION_GOSSIP_CAP_EXCEEDED');
  });

  test('accepts one reconnect batch above a single jurisdiction authority-scope cap', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID, {
      officialFoundationSignerId: JURISDICTION_SIGNER,
    });
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const wsA: FakeWs = { label: 'full-scope-source' };
    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    const announcement = buildJurisdictionAnnouncement();

    await relayRoute(config, wsA, {
      type: 'gossip_announce',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      payload: {
        profiles: [],
        jurisdictions: Array.from({ length: 129 }, () => announcement),
      },
    });

    expect(store.gossipJurisdictions.size).toBe(1);
    expect(store.debugEvents.some(event => event.reason === 'GOSSIP_ANNOUNCE_RATE_LIMITED')).toBeFalse();
  });

  test('serves batched gossip by ids and set filters', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const wsA: FakeWs = { label: 'A' };
    const wsB: FakeWs = { label: 'B' };

    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsB, signedHello(RUNTIME_B, SEED_B, KEY_B));

    await relayRoute(config, wsA, {
      type: 'gossip_announce',
      id: 'announce-a',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      to: SERVER_RUNTIME_ID,
      payload: {
        profiles: [buildProfile(ENTITY_A, RUNTIME_A, KEY_A, { lastUpdated: 100, name: 'leaf-a' })],
        jurisdictions: [],
      },
    });
    // A Runtime announces only its own Entities' profiles.
    await relayRoute(config, wsB, {
      type: 'gossip_announce',
      id: 'announce-b',
      from: RUNTIME_B,
      fromEncryptionPubKey: KEY_B,
      to: SERVER_RUNTIME_ID,
      payload: {
        profiles: [
          buildProfile(ENTITY_B, RUNTIME_B, KEY_B, {
            lastUpdated: 200,
            name: 'hub-b',
            isHub: true,
          }),
          buildProfile(ENTITY_C, RUNTIME_B, KEY_B, { lastUpdated: 300, name: 'leaf-c' }),
        ],
        jurisdictions: [],
      },
    });

    await relayRoute(config, wsA, {
      type: 'gossip_request',
      id: 'request-1',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      to: SERVER_RUNTIME_ID,
      payload: {
        ids: [ENTITY_A],
        set: 'hubs',
      },
    });

    const responses = (sentBySocket.get(wsA) ?? []).filter(
      (message) => (message as { type?: string }).type === 'gossip_response',
    ) as Array<{ payload?: { profiles?: Array<{ entityId?: string }> } }>;
    const lastResponse = responses.at(-1);

    expect(lastResponse).toBeDefined();
    expect(lastResponse?.payload?.profiles?.map((profile) => profile.entityId)).toEqual([ENTITY_B, ENTITY_A]);
  });

  test('duplicate authenticated hello preserves the live writer and rejects the newcomer', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    let replacementClose: { code?: number; reason?: string } | null = null;
    let freshCloseCount = 0;
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const wsA: FakeWs & { close: (code?: number, reason?: string) => void } = {
      label: 'A',
      close: (code?: number, reason?: string) => {
        replacementClose = { code, reason };
      },
    };
    const fresh: FakeWs & { close: () => void } = {
      label: 'fresh',
      close: () => { freshCloseCount += 1; },
    };

    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, fresh, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsA, {
      type: 'gossip_announce',
      id: 'original-followup',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      to: SERVER_RUNTIME_ID,
      payload: { profiles: [], jurisdictions: [] },
    });

    expect(store.clients.get(RUNTIME_A)?.ws).toBe(wsA);
    expect(replacementClose).toBeNull();
    expect(freshCloseCount).toBe(1);
    expect(sentBySocket.get(fresh)?.at(-1)).toEqual({ type: 'error', error: `DUPLICATE_RUNTIME_CONNECTION:${RUNTIME_A.toLowerCase()}` });
    expect(sentBySocket.get(wsA)).toEqual([{ type: 'hello_ack', to: RUNTIME_A.toLowerCase() }]);
  });

  test('a refused wallet is accepted later only when its first connection gives no sign of life', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const config = { store, send: () => true };
    let pings = 0;
    const first = {
      label: 'before sleep', readyState: 1, send: () => true,
      ping: () => { pings += 1; },
      terminate: () => { first.readyState = 3; },
    };
    const dial = async (ws: FakeWs): Promise<boolean> => {
      await relayRoute(config, ws, signedHello(RUNTIME_A, SEED_A, KEY_A));
      return store.clients.get(RUNTIME_A.toLowerCase())?.ws === (ws as unknown);
    };
    const timers = new Map<unknown, () => void>();
    const clock = [
      spyOn(globalThis, 'setTimeout').mockImplementation(((work: () => void) => {
        const id = {};
        timers.set(id, work);
        return id;
      }) as never),
      spyOn(globalThis, 'clearTimeout').mockImplementation(((id: unknown) => { timers.delete(id); }) as never),
    ];
    try {
      expect(await dial(first)).toBe(true);
      // The live first wallet answers the question and stays.
      expect(await dial({ label: 'second device', readyState: 1 })).toBe(false);
      expect([pings, timers.size]).toEqual([1, 1]);
      handleSharedRelayPong(first);
      expect([timers.size, first.readyState]).toEqual([0, 1]);
      // The dead one does not answer in time, and the next try is accepted.
      expect(await dial({ label: 'after sleep', readyState: 1 })).toBe(false);
      for (const expire of [...timers.values()]) expire();
      expect(first.readyState).toBe(3);
      expect(await dial({ label: 'after sleep, next try', readyState: 1 })).toBe(true);
    } finally {
      for (const spy of clock) spy.mockRestore();
    }
  });

  test('allows signed reconnect after the previous runtime socket is closed', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const stale: FakeWs = { label: 'stale', readyState: 1 };
    const fresh: FakeWs = { label: 'fresh', readyState: 1 };

    await relayRoute(config, stale, signedHello(RUNTIME_A, SEED_A, KEY_A));
    expect(store.clients.get(RUNTIME_A)?.ws).toBe(stale);

    stale.readyState = 3;
    await relayRoute(config, fresh, signedHello(RUNTIME_A, SEED_A, KEY_A));

    expect(store.clients.get(RUNTIME_A)?.ws).toBe(fresh);
    expect((sentBySocket.get(fresh)?.at(-1) as { type?: string; error?: string } | undefined)?.type).not.toBe('error');
  });

  test('never forwards gossip responses or recovery frames between clients', async () => {
    // Receivers treat relay-session frames as relay-authored. Forwarding let any
    // client forge a gossip response or a recovery error to another Runtime and
    // kill its relay session; no production sender uses these routes.
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const sender: FakeWs = { label: 'sender', readyState: 1 };
    const target: FakeWs = { label: 'target', readyState: 1 };
    await relayRoute(config, sender, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, target, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));

    const peerTypes = ['gossip_response', 'recovery_bundle_request', 'recovery_bundle_response'] as const;
    for (const type of peerTypes) {
      await relayRoute(config, sender, {
        type,
        id: `peer-${type}`,
        from: RUNTIME_A,
        fromEncryptionPubKey: KEY_A,
        to: RUNTIME_B,
        payload: { forged: true },
      });
    }

    expect(sentBySocket.get(target)).toEqual([{ type: 'hello_ack', to: RUNTIME_B.toLowerCase() }]);
    expect(sentBySocket.get(sender)?.slice(1)).toEqual(peerTypes.map(type => ({
      type: 'error',
      error: 'RELAY_PEER_FRAME_NOT_ROUTABLE',
      inReplyTo: `peer-${type}`,
      to: RUNTIME_B,
    })));
  });

  test('rejects every routable message before authenticated hello', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const attacker: FakeWs = { label: 'unauthenticated', readyState: 1 };
    const target: FakeWs = { label: 'target', readyState: 1 };
    await relayRoute(config, target, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));

    const routableTypes = [
      'entity_inputs',
      'gossip_response',
      'recovery_bundle_request',
      'recovery_bundle_response',
    ] as const;
    for (const [index, type] of routableTypes.entries()) {
      await relayRoute(config, attacker, {
        type,
        id: `unauthenticated-${index}`,
        from: RUNTIME_A,
        fromEncryptionPubKey: KEY_A,
        to: RUNTIME_B,
        payload: type === 'entity_inputs' ? new Uint8Array([1, 2, 3]) : { forged: true },
        ...(type === 'entity_inputs' ? { encrypted: true } : {}),
      });
    }

    expect(sentBySocket.get(target)).toEqual([{ type: 'hello_ack', to: RUNTIME_B.toLowerCase() }]);
    expect(sentBySocket.get(attacker)).toHaveLength(routableTypes.length);
    for (const [index, response] of (sentBySocket.get(attacker) ?? []).entries()) {
      expect(response).toMatchObject({
        type: 'error',
        error: 'Relay session authentication missing',
      });
    }
    expect(store.debugEvents.filter(event => event.reason === 'RELAY_SESSION_AUTH_INVALID')).toHaveLength(
      routableTypes.length,
    );
  });

  test('relay_never_forwards_error_frames', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const closes: string[] = [];
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const attacker: FakeWs = { label: 'A', readyState: 1, close: () => closes.push('A') };
    const victim: FakeWs = { label: 'B', readyState: 1, close: () => closes.push('B') };
    await relayRoute(config, attacker, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, victim, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));
    const attackerFramesBefore = (sentBySocket.get(attacker) ?? []).length;

    // A fresh relay registration is all the attacker needs; the "rejection"
    // names an output id of the victim. It must never reach the victim socket.
    for (const [index, inReplyTo] of ['victim-output-7', undefined].entries()) {
      await relayRoute(config, attacker, {
        type: 'error',
        id: `forged-rejection-${index}`,
        from: RUNTIME_A,
        fromEncryptionPubKey: KEY_A,
        to: RUNTIME_B,
        ...(inReplyTo ? { inReplyTo } : {}),
        error: 'P2P_INBOUND_ENTITY_INPUT_REJECTED:forged',
      });
    }

    expect(sentBySocket.get(victim)).toEqual([{ type: 'hello_ack', to: RUNTIME_B.toLowerCase() }]);
    // Dropped for audit, not answered: an error reply to an error would loop.
    expect((sentBySocket.get(attacker) ?? []).length).toBe(attackerFramesBefore);
    expect(closes).toEqual([]);
    expect(store.clients.has(RUNTIME_A)).toBe(true);
    expect(store.clients.has(RUNTIME_B)).toBe(true);
    const dropped = store.debugEvents.filter(event => event.reason === 'RELAY_ERROR_FRAME_NOT_ROUTABLE');
    expect(dropped).toHaveLength(2);
    expect(dropped[0]).toMatchObject({ event: 'error', status: 'rejected', msgType: 'error', from: RUNTIME_A, to: RUNTIME_B });
    expect(dropped[0]?.details).toMatchObject({ inReplyTo: 'victim-output-7' });
    expect(dropped[1]?.details).toMatchObject({ inReplyTo: null });
  });

  test('authenticated relay forwards sealed user envelopes only to the bound live recipient', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const wsA: FakeWs = { label: 'A', readyState: 1 };
    const wsB: FakeWs = { label: 'B', readyState: 1 };
    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsB, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));

    // A registered user receives the exact ciphertext. The relay itself has
    // no local financial ingress and must reject an unregistered destination.
    for (const [index, to] of [RUNTIME_B, SERVER_RUNTIME_ID].entries()) {
      await relayRoute(config, wsA, {
        type: 'entity_inputs',
        id: `relayed-account-input-${index}`,
        from: RUNTIME_A,
        fromEncryptionPubKey: KEY_A,
        to,
        payload: new TextEncoder().encode('encrypted-account-input'),
        encrypted: true,
        entityId: ENTITY_B,
        txs: 1,
      });
      if (to === RUNTIME_B) {
        expect(sentBySocket.get(wsB)?.at(-1)).toMatchObject({
          type: 'entity_inputs', from: RUNTIME_A, to: RUNTIME_B, encrypted: true,
          payload: new TextEncoder().encode('encrypted-account-input'),
        });
      } else {
        expect(sentBySocket.get(wsA)?.at(-1)).toMatchObject({
          type: 'error', error: 'RELAY_RECIPIENT_UNAVAILABLE',
          inReplyTo: `relayed-account-input-${index}`, to,
        });
      }
    }

    expect(sentBySocket.get(wsB)).toHaveLength(2);
    expect(store.debugEvents.filter(event => event.event === 'delivery')).toMatchObject([
      { msgType: 'entity_inputs', status: 'delivered', delivery: { outcome: 'delivered', code: 'DELIVERY_ACCEPTED' } },
    ]);
    expect(store.clients.has(RUNTIME_A)).toBe(true);
    expect(store.clients.has(RUNTIME_B)).toBe(true);
  });

  test('closes and forgets an authenticated relay socket after one invalid frame signature', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const closes: Array<{ code?: number; reason?: string }> = [];
    const sender: FakeWs = {
      label: 'sender',
      readyState: 1,
      close: (code, reason) => closes.push({ code, reason }),
    };
    const config = {
      store,
      send: () => true,
    };
    await relayRoute(config, sender, signedHello(RUNTIME_A, SEED_A, KEY_A));
    expect(store.clients.get(RUNTIME_A.toLowerCase())?.ws).toBe(sender);

    await routeRelayMessage(config, sender, {
      type: 'ping',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      auth: { nonce: 'wrong', timestamp: Date.now(), signature: `0x${'00'.repeat(65)}` },
    });

    expect(closes).toEqual([{ code: 4003, reason: 'relay-session-auth-invalid' }]);
    expect(store.clients.has(RUNTIME_A.toLowerCase())).toBe(false);
  });

  test('closes a pre-auth relay socket immediately on invalid hello signature', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const closes: Array<{ code?: number; reason?: string }> = [];
    const sent: RuntimeWsMessage[] = [];
    const ws: FakeWs = {
      label: 'bad-hello',
      readyState: 1,
      close: (code, reason) => closes.push({ code, reason }),
    };
    const config = {
      store,
      send: (_ws: FakeWs, raw: Uint8Array) => sent.push(deserializeWsMessage(raw)),
    };
    await relayRoute(config, ws, {
      type: 'hello',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      auth: { nonce: 'invalid-nonce', timestamp: Date.now(), signature: `0x${'00'.repeat(65)}` },
    });

    expect(closes).toEqual([{ code: 4003, reason: 'hello-auth-invalid' }]);
    expect(store.clients.has(RUNTIME_A.toLowerCase())).toBe(false);
    expect(sent.at(-1)?.type).toBe('error');
  });

  test('drops stale gossip profile before invoking verifyProfile', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    let verifies = 0;
    const ws: FakeWs = { label: 'stale-gossip', readyState: 1 };
    const config = {
      store,
      verifyProfile: async () => {
        verifies += 1;
        return { valid: true };
      },
      send: () => true,
    };
    await relayRoute(config, ws, signedHello(RUNTIME_A, SEED_A, KEY_A));
    const freshProfile = {
      entityId: `0x${'11'.repeat(32)}`,
      runtimeId: RUNTIME_A,
      name: 'Hub One',
      capabilities: ['hub'],
      lastUpdated: 2000,
    };
    // First valid profile enters catalog (1 verify call).
    await relayRoute(config, ws, {
      type: 'gossip_announce',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      payload: { profiles: [freshProfile], jurisdictions: [] },
    });
    expect(verifies).toBe(1);

    // Replayed/older profile is dropped by precheck before signature verification.
    await relayRoute(config, ws, {
      type: 'gossip_announce',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      payload: { profiles: [{ ...freshProfile, lastUpdated: 1999 }], jurisdictions: [] },
    });
    expect(verifies).toBe(1);
  });

  test('runtime_input is not a relay protocol message', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const answers: unknown[] = [];
    const closes: string[] = [];
    const wsA = {
      label: 'A',
      readyState: 1,
      send: (raw: string | Uint8Array) => { answers.push(deserializeWsMessage(raw)); return true; },
      close: (_code?: number, reason?: string) => { closes.push(reason ?? ''); },
    };
    const wsB: FakeWs = { label: 'B', readyState: 1 };

    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsB, signedHello(RUNTIME_B, SEED_B, KEY_B, '2'));
    const targetFrames = sentBySocket.get(wsB)?.length;
    handleSharedRelayMessage({ store, helloChallenges: createHelloChallengeRegistry(), getRouterConfig: () => config }, wsA, encodeBinaryPayload({
      v: XLN_PROTOCOL_VERSION,
      type: 'runtime_input',
      id: 'plaintext-runtime-input',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      to: RUNTIME_B,
      payload: { runtimeTxs: [], entityInputs: [] },
    }));

    expect(answers).toEqual([{ type: 'error', error: 'Invalid relay message' }]);
    expect(closes).toEqual(['invalid-relay-message']);
    expect(sentBySocket.get(wsB)).toHaveLength(targetFrames ?? 0);
    expect(store.debugEvents.at(-1)).toMatchObject({
      reason: 'INVALID_RELAY_MESSAGE',
      details: { error: 'WS_MESSAGE_TYPE_INVALID:runtime_input' },
    });
  });

  test('rejects unsigned hello by default', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const wsA: FakeWs = { label: 'A' };

    await routeRelayMessage(config, wsA, {
      type: 'hello',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      timestamp: Date.now(),
    });

    expect(store.clients.has(RUNTIME_A)).toBe(false);
    expect(sentBySocket.get(wsA)?.at(-1)).toMatchObject({
      type: 'error',
      error: 'Hello challenge missing, expired, or already consumed',
    });
  });

  test('a verifier HTTP 500 rejects the profile without blaming its signer or retrying the response', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    let calls = 0;
    const profile = buildProfile(ENTITY_A, RUNTIME_A, KEY_A);
    const service = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: async () => ++calls === 1
        ? new Response('private verifier diagnostic', { status: 500 })
        : Response.json(await verifyProfileSignature(profile)),
    });
    try {
      const authority = new DaemonControlClient({ baseUrl: service.url.origin });
      const config = {
        store, send: () => {},
        verifyProfile: (profile: Profile) => verifyDuringHubStartup(() => authority.verifyProfile(profile), () => true),
      };
      const ws: FakeWs = { label: 'A' };
      await relayRoute(config, ws, signedHello(RUNTIME_A, SEED_A, KEY_A));
      const announce = (id: string) => relayRoute(config, ws, {
        type: 'gossip_announce', id, from: RUNTIME_A, fromEncryptionPubKey: KEY_A, to: SERVER_RUNTIME_ID,
        payload: { profiles: [profile], jurisdictions: [] },
      });
      await announce('outage');
      expect(calls).toBe(1);
      expect(store.gossipProfiles.size).toBe(0);
      const errors = store.debugEvents.filter(event => event.event === 'error');
      expect(errors.map(event => event.reason)).toEqual(['GOSSIP_PROFILE_AUTHORITY_UNAVAILABLE']);
      expect(errors[0]?.details).toMatchObject({ message: 'PROFILE_AUTHORITY_HTTP:500' });
      await announce('recovered');
      expect(calls).toBe(2);
      expect(store.gossipProfiles.size).toBe(1);
    } finally {
      service.stop(true);
    }
  });

  test('drops unsigned gossip profiles when no verifier override is installed', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const sentBySocket = new Map<FakeWs, unknown[]>();
    const config = {
      store,
      send: (ws: FakeWs, raw: Uint8Array) => {
        const bucket = sentBySocket.get(ws) ?? [];
        bucket.push(deserializeWsMessage(raw));
        sentBySocket.set(ws, bucket);
      },
    };
    const wsA: FakeWs = { label: 'A' };

    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsA, {
      type: 'gossip_announce',
      id: 'announce-unsigned',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      to: SERVER_RUNTIME_ID,
      payload: {
        profiles: [buildProfile(ENTITY_A, RUNTIME_A, KEY_A, { certified: false })],
        jurisdictions: [],
      },
    });

    expect(store.gossipProfiles.size).toBe(0);
    expect(store.debugEvents.some(event => event.reason === 'GOSSIP_PROFILE_SIGNATURE_INVALID')).toBe(true);
  });

  test('drops a gossip profile that claims another runtime than its announcer', async () => {
    // Anyone can self-sign a lazy Entity profile. Unbound, it claimed a victim
    // Runtime's id with another key or endpoint (Rust RUNTIME_BINDING).
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const config = { store, send: () => {}, verifyProfile: async () => ({ valid: true }) };
    const wsA: FakeWs = { label: 'A' };

    await relayRoute(config, wsA, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsA, {
      type: 'gossip_announce',
      id: 'announce-foreign-runtime',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      to: SERVER_RUNTIME_ID,
      payload: {
        profiles: [
          buildProfile(ENTITY_A, RUNTIME_A, KEY_A),
          buildProfile(ENTITY_B, RUNTIME_B, KEY_A),
        ],
        jurisdictions: [],
      },
    });

    expect([...store.gossipProfiles.keys()]).toEqual([ENTITY_A.toLowerCase()]);
    expect(store.debugEvents.some(event => event.reason === 'GOSSIP_PROFILE_RUNTIME_BINDING')).toBe(true);
  });

  test('bounds missed relay targets per sender and frees them on disconnect without blocking honest peers', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const closedBySocket = new Map<FakeWs, Array<{ code?: number; reason?: string }>>();
    const config = {
      store,
      send: () => 1,
    };
    const makeSocket = (label: string): FakeWs => ({
      label,
      readyState: 1,
      close(code?: number, reason?: string) {
        const list = closedBySocket.get(this) ?? [];
        list.push({ code, reason });
        closedBySocket.set(this, list);
      },
    });
    const wsAbuser = makeSocket('abuser');
    const wsHonest = makeSocket('honest');
    const targetFor = (index: number) => `0x${index.toString(16).padStart(40, '0')}`;

    await relayRoute(config, wsAbuser, signedHello(RUNTIME_A, SEED_A, KEY_A));
    await relayRoute(config, wsHonest, signedHello(RUNTIME_B, SEED_B, KEY_B));

    for (let i = 1; i <= 256; i++) {
      await relayRoute(config, wsAbuser, {
        type: 'entity_inputs',
        id: `miss-${i}`,
        from: RUNTIME_A,
        fromEncryptionPubKey: KEY_A,
        to: targetFor(i),
        encrypted: true,
        payload: new Uint8Array([1]),
        entityId: ENTITY_B,
        txs: 1,
      });
    }
    expect(closedBySocket.get(wsAbuser) ?? []).toEqual([]);
    expect(store.missedRelayTargets.size).toBe(256);

    await relayRoute(config, wsAbuser, {
      type: 'entity_inputs',
      id: 'miss-257',
      from: RUNTIME_A,
      fromEncryptionPubKey: KEY_A,
      to: targetFor(257),
      encrypted: true,
      payload: new Uint8Array([1]),
      entityId: ENTITY_B,
      txs: 1,
    });
    expect(closedBySocket.get(wsAbuser) ?? []).toEqual([]);
    expect(store.missedRelayTargets.size).toBe(256);

    expect(forgetRelaySocketRuntimeId(store, wsAbuser)).toBe(RUNTIME_A.toLowerCase());
    expect(store.missedRelayTargets.size).toBe(0);

    await relayRoute(config, wsHonest, {
      type: 'entity_inputs',
      id: 'honest-1',
      from: RUNTIME_B,
      fromEncryptionPubKey: KEY_B,
      to: targetFor(999),
      encrypted: true,
      payload: new Uint8Array([1]),
      entityId: ENTITY_B,
      txs: 1,
    });
    expect(closedBySocket.get(wsHonest) ?? []).toEqual([]);
    expect(store.missedRelayTargets.size).toBe(1);
  });

  test('unauthenticated HELLO_AUTH_INVALID failures never persist or evict real incidents', async () => {
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const recorded: string[] = [];
    store.incidentJournal = {
      path: 'memory',
      health: { ok: true, failedWrites: 0, lastError: null },
      debugId: 0,
      incidents: [],
      allocateDebugId: () => store.debugId + 1,
      record: incident => { recorded.push(incident.fingerprint); },
    };
    const real = pushDebugEvent(store, {
      event: 'error',
      runtimeId: RUNTIME_A,
      reason: 'REAL_RELAY_FAILURE',
      details: { message: 'real incident' },
    });
    expect(real).not.toBeNull();
    recorded.length = 0;

    const sent: unknown[] = [];
    const config = {
      store,
      send: (_ws: FakeWs, raw: Uint8Array) => {
        sent.push(deserializeWsMessage(raw));
        return 1;
      },
    };
    for (let i = 1; i <= 5; i += 1) {
      const attackerId = `0x${i.toString(16).padStart(40, '0')}`;
      await routeRelayMessage(config, { label: `bad-${i}` }, {
        type: 'hello',
        from: attackerId,
        fromEncryptionPubKey: KEY_A,
        timestamp: Date.now(),
        auth: { nonce: `bad-${i}`, timestamp: Date.now(), signature: `0x${'00'.repeat(65)}` },
      });
    }

    expect(recorded).toEqual([]);
    expect([...store.debugIncidents.keys()]).toEqual([real!.fingerprint]);
    expect(sent).toHaveLength(5);
    expect(store.debugEvents.filter(event => event.reason === 'HELLO_AUTH_INVALID')).toHaveLength(5);
  });
});
