import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveSignerAddressSync, signDigest } from '../../account/crypto';
import {
  deriveEncryptionKeyPair,
  encryptPayload,
  pubKeyToHex,
} from '../../protocol/crypto/p2p-crypto';
import { createEmptyEnv } from '../../runtime';
import { createHelloChallengeRegistry } from '../../node/network/p2p/auth/hello-challenge';
import { createDirectRuntimeWsRoute } from '../../node/network/p2p/direct-runtime-bun';
import { RuntimeP2P } from '../../node/network/p2p/p2p';
import {
  deserializeWsMessage,
  hashHelloMessage,
  hashRuntimeWsFrame,
  MAX_WS_PREAUTH_MESSAGE_BYTES,
  serializeWsMessage,
  type RuntimeWsMessage,
} from '../../node/network/p2p/ws-protocol';
import { createMarketSubscriptionStack } from '../../node/network/relay/market/subscriptions';
import { sendSnapshot } from '../../node/network/relay/market/subscription-lifecycle';
import type { MarketSocket, MarketSubscriptionContext } from '../../node/network/relay/market/subscription-types';
import type { MarketWireRequest } from '../../node/network/relay/market/wire';
import { MarketSubscriptionLimiter } from '../../node/network/relay/market/subscription-limiter';
import { routeRelayMessage } from './relay/route-relay-message';
import { closeRelayClientsForReset } from '../../node/network/relay/reset';
import { openRelayIncidentJournal } from '../../node/network/relay/incident-journal';
import { createRelayStore } from '../../node/network/relay/store';
import { handleSharedRelayMessage } from '../../node/network/relay/ws-handler';
import {
  buildCryptographicProfileFixture,
  certifySingleSignerProfileFixture,
  deriveSingleSignerFixtureEntityId,
} from '../helpers/cryptographic-profile';

const SERVER_RUNTIME_ID = '0x9999999999999999999999999999999999999999';

const signEnvelope = (
  seed: string,
  runtimeId: string,
  targetRuntimeId: string,
  height = 1,
) => {
  const payload = {
    sourceRuntimeId: runtimeId,
    sourceRuntimeHeight: height,
    sourceRuntimeTimestamp: height * 1000,
    entityInputs: [{
      entityId: `0x${'45'.repeat(32)}`,
      runtimeId: targetRuntimeId,
      signerId: targetRuntimeId,
      entityTxs: [],
    }],
  };
  return {
    ...payload,
    sourceSignature: signDigest(seed, '1', hashHelloMessage(runtimeId, pubKeyToHex(deriveEncryptionKeyPair(seed).publicKey), height, `env-${height}`, '')),
  };
};

const journalRoots: string[] = [];
const incidentJournalPath = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-wave3-incidents-'));
  journalRoots.push(root);
  return join(root, 'incidents.jsonl');
};
afterEach(() => {
  for (const root of journalRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Wave 3 networking hardening regressions', () => {
  test('P0-1: pre-auth malformed frames and bad hellos never reach the durable incident journal', async () => {
    const incidentPath = incidentJournalPath();
    const store = createRelayStore(SERVER_RUNTIME_ID, { incidentJournal: openRelayIncidentJournal(incidentPath) });
    const helloChallenges = createHelloChallengeRegistry();
    const shared = {
      store,
      helloChallenges,
      getRouterConfig: () => ({
        store,
        send: () => true,
        consumeHelloChallenge: (ws, claim) => helloChallenges.consume(ws, claim as { challenge?: string; audience?: string }),
      }),
    };
    const ws = { readyState: 1, send: () => true, close: () => {} };
    helloChallenges.issue(ws, 'wss://relay.test/relay');

    // Malformed wire bytes pre-auth
    handleSharedRelayMessage(shared, ws, 'not-valid-wire-json');
    handleSharedRelayMessage(shared, ws, new Uint8Array([0]));
    // Invalid runtimeId pre-auth hello
    await routeRelayMessage(shared.getRouterConfig(), ws, {
      type: 'hello', from: 'bad-id', fromEncryptionPubKey: `0x${'11'.repeat(32)}`, timestamp: Date.now(),
    });
    // Missing auth on non-hello frame pre-auth
    await routeRelayMessage(shared.getRouterConfig(), ws, { type: 'ping', from: '0x1111111111111111111111111111111111111111' });

    expect(store.debugEvents.length).toBeGreaterThanOrEqual(4);
    expect(openRelayIncidentJournal(incidentPath).incidents).toEqual([]);
  });

  test('P0-3 & P1: evicted/reset relay socket cannot ws_rebind and mid-verify disconnect aborts storeAnnouncedProfiles', async () => {
    const seedA = 'wave3-relay-rebind-a';
    const runtimeA = deriveSignerAddressSync(seedA, '1').toLowerCase();
    const keyA = pubKeyToHex(deriveEncryptionKeyPair(seedA).publicKey);
    const store = createRelayStore(SERVER_RUNTIME_ID);
    const challenges = new Map<object, { challenge: string; audience: string }>();
    const sent: RuntimeWsMessage[] = [];
    const closed: Array<{ code?: number; reason?: string }> = [];
    const ws = {
      readyState: 1,
      send: () => true,
      close: (code?: number, reason?: string) => {
        ws.readyState = 3;
        closed.push({ code, reason });
      },
    };
    const challenge = { challenge: 'ch-1', audience: 'wss://relay.test/relay' };
    challenges.set(ws, challenge);
    let releaseVerify: () => void = () => {};
    const verifyGate = new Promise<void>(resolve => {
      releaseVerify = resolve;
    });
    const config = {
      store,
      send: (_socket: unknown, raw: Uint8Array) => {
        sent.push(deserializeWsMessage(raw));
        return true;
      },
      consumeHelloChallenge: (socket: object) => challenges.get(socket) ?? null,
      verifyProfile: async () => {
        await verifyGate;
        return { valid: true };
      },
    };
    const tsHello = Date.now();
    await routeRelayMessage(config, ws, {
      type: 'hello',
      from: runtimeA,
      fromEncryptionPubKey: keyA,
      timestamp: tsHello,
      audience: challenge.audience,
      auth: {
        nonce: challenge.challenge,
        timestamp: tsHello,
        signature: signDigest(seedA, '1', hashHelloMessage(runtimeA, keyA, tsHello, challenge.challenge, challenge.audience)),
      },
    });
    expect(store.clients.get(runtimeA)?.ws).toBe(ws);

    // Start gossip_announce while verifyProfile awaits, then reset relay clients mid-flight.
    const profile = certifySingleSignerProfileFixture(
      buildCryptographicProfileFixture({
        entityId: deriveSingleSignerFixtureEntityId(seedA, '1'),
        signingSeed: seedA,
        name: 'Profile A',
        lastUpdated: 10,
      }),
      seedA,
    );
    const tsGossip = tsHello + 1;
    const gossipMsg: RuntimeWsMessage = {
      type: 'gossip_announce',
      id: 'g-1',
      from: runtimeA,
      fromEncryptionPubKey: keyA,
      to: SERVER_RUNTIME_ID,
      payload: { profiles: [profile], jurisdictions: [] },
    };
    const announcePromise = routeRelayMessage(config, ws, {
      ...gossipMsg,
      auth: {
        nonce: challenge.challenge,
        timestamp: tsGossip,
        signature: signDigest(seedA, '1', hashRuntimeWsFrame(gossipMsg, challenge.audience, challenge.challenge, tsGossip)),
      },
    });
    closeRelayClientsForReset(store);
    releaseVerify();
    await announcePromise;
    expect(store.gossipProfiles.size).toBe(0);

    // A later authenticated frame on the reset/evicted socket must not rebind it into store.clients.
    const pingTs = tsGossip + 1;
    const pingMsg: RuntimeWsMessage = {
      type: 'ping',
      id: 'ping-after-reset',
      from: runtimeA,
      fromEncryptionPubKey: keyA,
    };
    await routeRelayMessage(config, ws, {
      ...pingMsg,
      auth: {
        nonce: challenge.challenge,
        timestamp: pingTs,
        signature: signDigest(seedA, '1', hashRuntimeWsFrame(pingMsg, challenge.audience, challenge.challenge, pingTs)),
      },
    });
    expect(store.clients.has(runtimeA)).toBe(false);
    expect(store.debugEvents.some(event => event.reason === 'RELAY_SESSION_NOT_REGISTERED')).toBe(true);
    expect(closed.some(entry => entry.reason === 'relay-session-evicted')).toBe(true);
  });

  test('P0-2 & P1: direct-runtime serializes async inbound frames, caps queue overflow, and handles bad sessionPubKey', async () => {
    const serverSeed = 'wave3-direct-server';
    const clientSeed = 'wave3-direct-client';
    const serverRuntimeId = deriveSignerAddressSync(serverSeed, '1').toLowerCase();
    const clientRuntimeId = deriveSignerAddressSync(clientSeed, '1').toLowerCase();
    const serverKeys = deriveEncryptionKeyPair(serverSeed);
    const clientKeys = deriveEncryptionKeyPair(clientSeed);
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstBlocked = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const route = createDirectRuntimeWsRoute({
      runtimeId: serverRuntimeId,
      runtimeSeed: serverSeed,
      onEntityInputs: async (_from, envelope) => {
        const tag = String(envelope.sourceRuntimeHeight);
        order.push(`start:${tag}`);
        if (tag === '1') await firstBlocked;
        order.push(`end:${tag}`);
      },
    });
    route.setReady(true);

    // 1. Low-order all-zero X25519 sessionPubKey rejects cleanly without throwing
    const badChallenge = { challenge: '', audience: '' };
    const badClosed: Array<{ code?: number; reason?: string }> = [];
    const badWs = {
      readyState: 1,
      send: (raw: string | Uint8Array) => {
        const msg = deserializeWsMessage(raw);
        if (msg.type === 'hello_challenge') {
          badChallenge.challenge = msg.challenge ?? '';
          badChallenge.audience = msg.audience ?? '';
        }
        return true;
      },
      close: (code?: number, reason?: string) => {
        badWs.readyState = 3;
        badClosed.push({ code, reason });
      },
    };
    route.websocket.open(badWs);
    const badTs = Date.now();
    const zeroSessionKey = `0x${'00'.repeat(32)}`;
    const clientPubHex = pubKeyToHex(clientKeys.publicKey);
    await route.websocket.message(badWs, serializeWsMessage({
      type: 'hello',
      from: clientRuntimeId,
      fromEncryptionPubKey: clientPubHex,
      sessionPubKey: zeroSessionKey,
      timestamp: badTs,
      audience: badChallenge.audience,
      auth: {
        nonce: badChallenge.challenge,
        timestamp: badTs,
        signature: signDigest(
          clientSeed,
          '1',
          hashHelloMessage(clientRuntimeId, clientPubHex, badTs, badChallenge.challenge, badChallenge.audience, zeroSessionKey),
        ),
      },
    }));
    expect(badClosed).toContainEqual({ code: 4003, reason: 'invalid-session-pubkey' });

    // 2. Concurrent frames 1 and 2 on good socket run strictly sequentially in wire order
    const goodChallenge = { challenge: '', audience: '' };
    const goodClosed: Array<{ code?: number; reason?: string }> = [];
    const goodWs = {
      readyState: 1,
      send: (raw: string | Uint8Array) => {
        const msg = deserializeWsMessage(raw);
        if (msg.type === 'hello_challenge') {
          goodChallenge.challenge = msg.challenge ?? '';
          goodChallenge.audience = msg.audience ?? '';
        }
        return true;
      },
      close: (code?: number, reason?: string) => {
        goodWs.readyState = 3;
        goodClosed.push({ code, reason });
      },
    };
    route.websocket.open(goodWs);
    const ts0 = Date.now();
    await route.websocket.message(goodWs, serializeWsMessage({
      type: 'hello',
      from: clientRuntimeId,
      fromEncryptionPubKey: clientPubHex,
      timestamp: ts0,
      audience: goodChallenge.audience,
      auth: {
        nonce: goodChallenge.challenge,
        timestamp: ts0,
        signature: signDigest(
          clientSeed,
          '1',
          hashHelloMessage(clientRuntimeId, clientPubHex, ts0, goodChallenge.challenge, goodChallenge.audience),
        ),
      },
    }));

    const buildEntityMsg = (height: number): Uint8Array => {
      const envPayload = signEnvelope(clientSeed, clientRuntimeId, serverRuntimeId, height);
      const base: RuntimeWsMessage = {
        type: 'entity_inputs',
        id: `m-${height}`,
        from: clientRuntimeId,
        fromEncryptionPubKey: clientPubHex,
        to: serverRuntimeId,
        encrypted: true,
        payload: encryptPayload(envPayload, serverKeys.publicKey),
        timestamp: ts0 + height,
      };
      const ts = ts0 + height;
      return serializeWsMessage({
        ...base,
        auth: {
          nonce: goodChallenge.challenge,
          timestamp: ts,
          signature: signDigest(clientSeed, '1', hashRuntimeWsFrame(base, goodChallenge.audience, goodChallenge.challenge, ts)),
        },
      });
    };

    const p1 = route.websocket.message(goodWs, buildEntityMsg(1));
    const p2 = route.websocket.message(goodWs, buildEntityMsg(2));
    await Bun.sleep(10);
    expect(order).toEqual(['start:1']);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);

    // 3. Overflow >1024 queued frames OR byte cap >maxPendingInboundBytes closes cleanly with 4008
    const overflowClosed: Array<{ code?: number; reason?: string }> = [];
    const overflowWs = {
      readyState: 1,
      send: () => true,
      close: (code?: number, reason?: string) => {
        overflowWs.readyState = 3;
        overflowClosed.push({ code, reason });
      },
    };
    route.websocket.open(overflowWs);
    const pending: Array<Promise<void>> = [];
    for (let index = 0; index < 1030; index += 1) {
      pending.push(route.websocket.message(overflowWs, 'not-json-keeps-queue-moving').catch(() => undefined));
    }
    await Promise.allSettled(pending);
    expect(overflowClosed.some(entry => entry.code === 4008 && entry.reason === 'inbound-queue-overflow')).toBe(true);

    // Pre-auth >64 KiB string/binary frames reject at enqueue before allocating/queuing.
    const preauthClosed: Array<{ code?: number; reason?: string }> = [];
    const preauthWs = {
      readyState: 1,
      send: () => true,
      close: (code?: number, reason?: string) => {
        preauthWs.readyState = 3;
        preauthClosed.push({ code, reason });
      },
    };
    route.websocket.open(preauthWs);
    await route.websocket.message(preauthWs, 'x'.repeat(MAX_WS_PREAUTH_MESSAGE_BYTES + 1));
    expect(preauthClosed).toEqual([{ code: 4008, reason: 'preauth-message-too-large' }]);

    // A single valid authenticated binary frame (>32 MiB) on an idle queue is delivered cleanly (not closed 4008).
    const largeTs = ts0 + 50;
    const largeDebugBase: RuntimeWsMessage = {
      type: 'debug_event',
      id: 'large-auth-debug',
      from: clientRuntimeId,
      fromEncryptionPubKey: clientPubHex,
      payload: { data: new Uint8Array(33 * 1024 * 1024) },
      timestamp: largeTs,
    };
    const largeDebugFrame = serializeWsMessage({
      ...largeDebugBase,
      auth: {
        nonce: goodChallenge.challenge,
        timestamp: largeTs,
        signature: signDigest(clientSeed, '1', hashRuntimeWsFrame(largeDebugBase, goodChallenge.audience, goodChallenge.challenge, largeTs)),
      },
    });
    expect(largeDebugFrame.byteLength).toBeGreaterThan(32 * 1024 * 1024);
    await route.websocket.message(goodWs, largeDebugFrame);
    expect(goodClosed).toEqual([]);
    // Prove largeDebugFrame actually decoded, authenticated, and advanced lastAuthTimestamp to largeTs:
    // a follow-up frame at largeTs must now fail replay check with 4003 session-auth-invalid.
    const replayPing: RuntimeWsMessage = {
      type: 'ping',
      id: 'replay-check',
      from: clientRuntimeId,
      fromEncryptionPubKey: clientPubHex,
      timestamp: largeTs,
    };
    await route.websocket.message(goodWs, serializeWsMessage({
      ...replayPing,
      auth: {
        nonce: goodChallenge.challenge,
        timestamp: largeTs,
        signature: signDigest(clientSeed, '1', hashRuntimeWsFrame(replayPing, goodChallenge.audience, goodChallenge.challenge, largeTs)),
      },
    }));
    expect(goodClosed).toEqual([{ code: 4003, reason: 'session-auth-invalid' }]);

    // Authenticated queue backlog >32 MiB closes cleanly with 4008 inbound-queue-overflow.
    const byteClientSeed = 'wave3-direct-client-bytecap';
    const byteRuntimeId = deriveSignerAddressSync(byteClientSeed, '1').toLowerCase();
    const bytePubHex = pubKeyToHex(deriveEncryptionKeyPair(byteClientSeed).publicKey);
    const byteChallenge = { challenge: '', audience: '' };
    const byteClosed: Array<{ code?: number; reason?: string }> = [];
    const byteWs = {
      readyState: 1,
      send: (raw: string | Uint8Array) => {
        const msg = deserializeWsMessage(raw);
        if (msg.type === 'hello_challenge') {
          byteChallenge.challenge = msg.challenge ?? '';
          byteChallenge.audience = msg.audience ?? '';
        }
        return true;
      },
      close: (code?: number, reason?: string) => {
        byteWs.readyState = 3;
        byteClosed.push({ code, reason });
      },
    };
    route.websocket.open(byteWs);
    const byteHelloTs = Date.now();
    await route.websocket.message(byteWs, serializeWsMessage({
      type: 'hello',
      from: byteRuntimeId,
      fromEncryptionPubKey: bytePubHex,
      timestamp: byteHelloTs,
      audience: byteChallenge.audience,
      auth: {
        nonce: byteChallenge.challenge,
        timestamp: byteHelloTs,
        signature: signDigest(
          byteClientSeed,
          '1',
          hashHelloMessage(byteRuntimeId, bytePubHex, byteHelloTs, byteChallenge.challenge, byteChallenge.audience),
        ),
      },
    }));
    const bigPayload = Buffer.alloc(12 * 1024 * 1024, 0x41);
    const bytePending: Array<Promise<void>> = [];
    for (let index = 0; index < 4; index += 1) {
      bytePending.push(route.websocket.message(byteWs, bigPayload).catch(() => undefined));
    }
    await Promise.allSettled(bytePending);
    expect(byteClosed.some(entry => entry.code === 4008 && entry.reason === 'inbound-queue-overflow')).toBe(true);
  });

  test('P1: market snapshot tick deduplicates fetchSnapshots and removes dropped subscribers; p2p setReady isolates failing peers', async () => {
    let fetchCalls = 0;
    const hubEntityId = `0x${'ab'.repeat(32)}`;
    const sentA: string[] = [];
    const wsA: MarketSocket = {
      send: (payload: string) => {
        sentA.push(payload);
        return true;
      },
    };
    const wsDropped: MarketSocket = {
      send: (payload: string) => (payload.includes('"market_snapshot"') ? 0 : true),
    };
    const stack = createMarketSubscriptionStack<MarketSocket>({
      maxSubscriptions: 10,
      maxSubscriptionsPerIp: 10,
      maxCellsPerSubscription: 10,
      getClientIp: () => '127.0.0.1',
      getConnectedHubEntityIds: () => [hubEntityId],
      fetchSnapshots: async () => {
        fetchCalls += 1;
        return [{
          format: 'exact-price-levels',
          hubEntityId,
          jurisdictionRef: `stack:1:0x${'11'.repeat(20)}`,
          pairId: '1/2',
          depth: 10,
          displayDecimals: 6,
          priceScale: '1000000000000000000',
          bucketWidthTicks: null,
          minTradeSize: null,
          bids: [],
          asks: [],
          spread: null,
          spreadPercent: '0',
          lastTradePrice: null,
          tradeCount: 0,
          source: 'orderbookExt',
          entityHeight: 1,
          entityStateHash: `0x${'11'.repeat(32)}`,
          hubUpdatedAt: 100,
          updatedAt: 100,
        }];
      },
    });
    const req: MarketWireRequest = { type: 'market_subscribe', id: 's1', pairs: ['1/2'], depth: 10 };
    await stack.handleMessage(wsA, req);
    await stack.handleMessage(wsDropped, req);
    // wsDropped returned 0 ('dropped') on its market_snapshot send, so it was removed while wsA stayed active.
    expect(stack.snapshot().total).toBe(1);
    stack.clear();
    expect(sentA.some(msg => msg.includes('"market_snapshot"'))).toBe(true);

    // Tick-scoped fetchCache deduplicates fetchSnapshots across two subscribers sharing (hub, sortedPairs, depth).
    fetchCalls = 0;
    const context: MarketSubscriptionContext<MarketSocket> = {
      options: {
        maxSubscriptions: 10,
        maxSubscriptionsPerIp: 10,
        maxCellsPerSubscription: 10,
        getClientIp: () => '127.0.0.1',
        getConnectedHubEntityIds: () => [hubEntityId],
        fetchSnapshots: async () => {
          fetchCalls += 1;
          return [];
        },
      },
      subscriptions: new Map(),
      limiter: new MarketSubscriptionLimiter(10, 10, 10),
      publisherTimer: null,
      publisherInFlight: false,
      tradeObservations: new Map(),
      inFlightFetches: new Map(),
      snapshotRequestsInFlight: new Map(),
    };
    const subA = { followsConnectedHubs: true, hubIds: new Set([hubEntityId]), pairIds: new Set(['2/1', '1/2']), depth: 10, seq: 0 };
    const subB = { followsConnectedHubs: true, hubIds: new Set([hubEntityId]), pairIds: new Set(['1/2', '2/1']), depth: 10, seq: 0 };
    const tickCache = new Map();
    await sendSnapshot(context, wsA, subA, tickCache);
    await sendSnapshot(context, wsA, subB, tickCache);
    expect(fetchCalls).toBe(1);

    // Direct tick dedup via sendSnapshot/publishSnapshots
    const env = createEmptyEnv('wave3-p2p-setready-isolation');
    const runtimeId = deriveSignerAddressSync('wave3-p2p-seed', '1').toLowerCase();
    const p2p = new RuntimeP2P({
      env,
      runtimeId,
      onEntityInputs: () => undefined,
      onGossipProfiles: () => undefined,
    });
    const peerCalls: string[] = [];
    const internals = p2p as unknown as {
      directClients: Map<string, { setReady: (ready: boolean) => void; close: () => void; getUrl: () => string }>;
    };
    internals.directClients.set(`0x${'11'.repeat(20)}`, {
      setReady: () => {
        throw new Error('WS_READINESS_SEND_FAILED');
      },
      close: () => {},
      getUrl: () => 'ws://127.0.0.1:9001/ws',
    });
    internals.directClients.set(`0x${'22'.repeat(20)}`, {
      setReady: ready => peerCalls.push(`ok:${String(ready)}`),
      close: () => {},
      getUrl: () => 'ws://127.0.0.1:9002/ws',
    });
    expect(() => p2p.setReady(true)).not.toThrow();
    expect(peerCalls).toEqual(['ok:true']);
  });

  test('Codex P1: coalesces concurrent market_snapshot_request, rejects per-socket overlap, and closes auth malformed relay frames', async () => {
    const hubEntityId = `0x${'ab'.repeat(32)}`;
    let releaseFetch: () => void = () => {};
    let fetchCount = 0;
    const stack = createMarketSubscriptionStack<MarketSocket>({
      maxSubscriptions: 10,
      maxSubscriptionsPerIp: 10,
      maxCellsPerSubscription: 10,
      getClientIp: () => '127.0.0.1',
      getConnectedHubEntityIds: () => [hubEntityId],
      fetchSnapshots: async () => {
        fetchCount += 1;
        await new Promise<void>(resolve => {
          releaseFetch = resolve;
        });
        return [];
      },
    });
    const sentOne: string[] = [];
    const sentTwo: string[] = [];
    const wsOne: MarketSocket = { send: payload => { sentOne.push(payload); return true; } };
    const wsTwo: MarketSocket = { send: payload => { sentTwo.push(payload); return true; } };
    const subPromiseOne = stack.handleMessage(wsOne, { type: 'market_subscribe', id: 's1', pairs: ['1/2'], depth: 10 });
    const subPromiseTwo = stack.handleMessage(wsTwo, { type: 'market_subscribe', id: 's2', pairs: ['1/2'], depth: 10 });
    await Bun.sleep(5);
    expect(fetchCount).toBe(1);
    releaseFetch();
    await Promise.all([subPromiseOne, subPromiseTwo]);

    fetchCount = 0;
    const reqOne = stack.handleMessage(wsOne, { type: 'market_snapshot_request', id: 'r1' });
    const reqTwo = stack.handleMessage(wsTwo, { type: 'market_snapshot_request', id: 'r2' });
    const reqDup = stack.handleMessage(wsOne, { type: 'market_snapshot_request', id: 'r1-dup' });
    const subOverlap = stack.handleMessage(wsOne, { type: 'market_subscribe', id: 's1-replace', replace: true, pairs: ['1/2'], depth: 10 });
    await Bun.sleep(5);
    expect(fetchCount).toBe(1);
    expect(sentOne.filter(msg => msg.includes('"E_RATE_LIMITED"')).length).toBe(2);
    releaseFetch();
    await Promise.all([reqOne, reqTwo, reqDup, subOverlap]);

    // Unsubscribe mid-flight must NOT clear the in-flight socket lock early before the fetch finishes.
    const unsubOverlap = stack.handleMessage(wsOne, { type: 'market_snapshot_request', id: 'r1-unsub' });
    await Bun.sleep(5);
    await stack.handleMessage(wsOne, { type: 'market_unsubscribe', id: 'u1-mid' });
    const countBeforeReSub = sentOne.length;
    await stack.handleMessage(wsOne, { type: 'market_subscribe', id: 's1-during-unsub', pairs: ['1/2'], depth: 10 });
    expect(sentOne.slice(countBeforeReSub).some(msg => msg.includes('"E_RATE_LIMITED"'))).toBe(true);
    releaseFetch();
    await unsubOverlap;

    // Completing the request clears the per-socket in-flight token cleanly without permanent lockup.
    const sentBeforeRetry = sentOne.length;
    const postSub = stack.handleMessage(wsOne, { type: 'market_subscribe', id: 's1-after', replace: true, pairs: ['1/2'], depth: 10 });
    await Bun.sleep(5);
    releaseFetch();
    await postSub;
    const postReq = stack.handleMessage(wsOne, { type: 'market_snapshot_request', id: 'r1-after' });
    await Bun.sleep(5);
    releaseFetch();
    await postReq;
    expect(sentOne.slice(sentBeforeRetry).some(msg => msg.includes('"E_RATE_LIMITED"'))).toBe(false);
    expect(sentOne.slice(sentBeforeRetry).some(msg => msg.includes('"market_snapshot_sent"'))).toBe(true);
    stack.clear();

    // Authenticated malformed relay wire frame writes at most one incident and closes socket with 1008.
    const incidentPath = incidentJournalPath();
    const store = createRelayStore(SERVER_RUNTIME_ID, { incidentJournal: openRelayIncidentJournal(incidentPath) });
    const helloChallenges = createHelloChallengeRegistry();
    const challengeAuth = { challenge: 'ch-auth', audience: 'wss://relay.test/relay' };
    const authSeed = 'wave3-auth-malformed-peer';
    const authRuntimeId = deriveSignerAddressSync(authSeed, '1').toLowerCase();
    const authKey = pubKeyToHex(deriveEncryptionKeyPair(authSeed).publicKey);
    const closedAuth: Array<{ code?: number; reason?: string }> = [];
    const authWs = {
      readyState: 1,
      send: () => true,
      close: (code?: number, reason?: string) => {
        authWs.readyState = 3;
        closedAuth.push({ code, reason });
      },
    };
    const routerConfig = {
      store,
      send: () => true,
      consumeHelloChallenge: (socket: object) => (socket === authWs ? challengeAuth : null),
    };
    const tsAuth = Date.now();
    await routeRelayMessage(routerConfig, authWs, {
      type: 'hello',
      from: authRuntimeId,
      fromEncryptionPubKey: authKey,
      timestamp: tsAuth,
      audience: challengeAuth.audience,
      auth: {
        nonce: challengeAuth.challenge,
        timestamp: tsAuth,
        signature: signDigest(authSeed, '1', hashHelloMessage(authRuntimeId, authKey, tsAuth, challengeAuth.challenge, challengeAuth.audience)),
      },
    });
    const shared = {
      store,
      helloChallenges,
      getRouterConfig: () => routerConfig,
    };
    handleSharedRelayMessage(shared, authWs, 'bad-json-1');
    handleSharedRelayMessage(shared, authWs, 'bad-json-2');
    expect(openRelayIncidentJournal(incidentPath).incidents).toMatchObject([{ count: 1 }]);
    expect(closedAuth).toEqual([
      { code: 1008, reason: 'invalid-relay-message' },
      { code: 1008, reason: 'invalid-relay-message' },
    ]);
  });

  test('Codex P1 runtime hardening: low-order encryption keys, setReady dropped sockets, and gossip announce retry defer', async () => {
    const serverSeed = 'wave3-p1-direct-server';
    const goodSeed = 'wave3-p1-good-client';
    const badKeySeed = 'wave3-p1-badkey-client';
    const serverRuntimeId = deriveSignerAddressSync(serverSeed, '1').toLowerCase();
    const goodRuntimeId = deriveSignerAddressSync(goodSeed, '1').toLowerCase();
    const badKeyRuntimeId = deriveSignerAddressSync(badKeySeed, '1').toLowerCase();
    const goodPubHex = pubKeyToHex(deriveEncryptionKeyPair(goodSeed).publicKey);
    const route = createDirectRuntimeWsRoute({
      runtimeId: serverRuntimeId,
      runtimeSeed: serverSeed,
      onEntityInputs: () => undefined,
    });

    // 1. Low-order all-zero fromEncryptionPubKey rejects at hello with 4003 invalid-encryption-pubkey
    const lowOrderKey = `0x${'00'.repeat(32)}`;
    const badKeyChallenge = { challenge: '', audience: '' };
    const badKeyClosed: Array<{ code?: number; reason?: string }> = [];
    const badKeyWs = {
      readyState: 1,
      send: (raw: string | Uint8Array) => {
        const msg = deserializeWsMessage(raw);
        if (msg.type === 'hello_challenge') {
          badKeyChallenge.challenge = msg.challenge ?? '';
          badKeyChallenge.audience = msg.audience ?? '';
        }
        return true;
      },
      close: (code?: number, reason?: string) => {
        badKeyWs.readyState = 3;
        badKeyClosed.push({ code, reason });
      },
    };
    route.websocket.open(badKeyWs);
    const lowOrderTs = Date.now();
    await route.websocket.message(badKeyWs, serializeWsMessage({
      type: 'hello',
      from: badKeyRuntimeId,
      fromEncryptionPubKey: lowOrderKey,
      timestamp: lowOrderTs,
      audience: badKeyChallenge.audience,
      auth: {
        nonce: badKeyChallenge.challenge,
        timestamp: lowOrderTs,
        signature: signDigest(badKeySeed, '1', hashHelloMessage(badKeyRuntimeId, lowOrderKey, lowOrderTs, badKeyChallenge.challenge, badKeyChallenge.audience)),
      },
    }));
    expect(badKeyClosed).toEqual([{ code: 4003, reason: 'invalid-encryption-pubkey' }]);

    // 2. setReady iterates healthy peers cleanly even if one peer socket drops mid-send
    const droppedChallenge = { challenge: '', audience: '' };
    let dropReadiness = false;
    const droppedWs = {
      readyState: 1,
      send: (raw: string | Uint8Array) => {
        const msg = deserializeWsMessage(raw);
        if (msg.type === 'hello_challenge') {
          droppedChallenge.challenge = msg.challenge ?? '';
          droppedChallenge.audience = msg.audience ?? '';
          return true;
        }
        return dropReadiness ? 0 : true;
      },
      close: () => { droppedWs.readyState = 3; },
    };
    route.websocket.open(droppedWs);
    const droppedTs = Date.now();
    await route.websocket.message(droppedWs, serializeWsMessage({
      type: 'hello',
      from: goodRuntimeId,
      fromEncryptionPubKey: goodPubHex,
      timestamp: droppedTs,
      audience: droppedChallenge.audience,
      auth: {
        nonce: droppedChallenge.challenge,
        timestamp: droppedTs,
        signature: signDigest(goodSeed, '1', hashHelloMessage(goodRuntimeId, goodPubHex, droppedTs, droppedChallenge.challenge, droppedChallenge.audience)),
      },
    }));
    dropReadiness = true;
    droppedWs.readyState = 3;
    expect(() => route.setReady(true)).not.toThrow();
    expect(route.hasOpenSession(goodRuntimeId)).toBe(false);

    // 2b. Open-socket dropped delivery_ready is retried on drain and on repeat setReady
    const openChallenge = { challenge: '', audience: '' };
    let dropOpenReadiness = false;
    const openReadinessPayloads: boolean[] = [];
    const openWs = {
      readyState: 1,
      send: (raw: string | Uint8Array) => {
        const msg = deserializeWsMessage(raw);
        if (msg.type === 'hello_challenge') {
          openChallenge.challenge = msg.challenge ?? '';
          openChallenge.audience = msg.audience ?? '';
          return true;
        }
        if (dropOpenReadiness) return 0;
        if (msg.type === 'delivery_ready' && typeof msg.payload === 'boolean') {
          openReadinessPayloads.push(msg.payload);
        }
        return true;
      },
      close: () => { openWs.readyState = 3; },
    };
    route.websocket.open(openWs);
    const openTs = Date.now();
    await route.websocket.message(openWs, serializeWsMessage({
      type: 'hello',
      from: goodRuntimeId,
      fromEncryptionPubKey: goodPubHex,
      timestamp: openTs,
      audience: openChallenge.audience,
      auth: {
        nonce: openChallenge.challenge,
        timestamp: openTs,
        signature: signDigest(goodSeed, '1', hashHelloMessage(goodRuntimeId, goodPubHex, openTs, openChallenge.challenge, openChallenge.audience)),
      },
    }));
    openReadinessPayloads.length = 0;
    dropOpenReadiness = true;
    expect(() => route.setReady(false)).not.toThrow();
    expect(route.hasOpenSession(goodRuntimeId)).toBe(true);
    expect(openReadinessPayloads).toEqual([]);
    dropOpenReadiness = false;
    route.websocket.drain(openWs);
    expect(openReadinessPayloads).toEqual([false]);

    openReadinessPayloads.length = 0;
    dropOpenReadiness = true;
    expect(() => route.setReady(true)).not.toThrow();
    expect(openReadinessPayloads).toEqual([]);
    dropOpenReadiness = false;
    expect(() => route.setReady(true)).not.toThrow();
    expect(openReadinessPayloads).toEqual([true]);

    // 3. p2p direct gossip announce dropped returns deferred retryable DeliveryResult instead of fatal throw
    const env = createEmptyEnv('wave3-p2p-profile-announce-defer');
    const localSeed = 'wave3-p2p-announce-seed';
    const localId = deriveSignerAddressSync(localSeed, '1').toLowerCase();
    const targetId = `0x${'33'.repeat(20)}`;
    const entityProfile = certifySingleSignerProfileFixture(
      buildCryptographicProfileFixture({
        entityId: deriveSingleSignerFixtureEntityId(localSeed, '1'),
        signingSeed: localSeed,
        name: 'Profile Direct Defer',
        lastUpdated: 10,
      }),
      localSeed,
    );
    const p2p = new RuntimeP2P({
      env,
      runtimeId: localId,
      onEntityInputs: () => undefined,
      onGossipProfiles: () => undefined,
      getLocalProfiles: async () => [entityProfile],
    });
    const fakeInternals = p2p as unknown as {
      getDirectPeerEndpoint: (id: string) => string | null;
      directClientUrls: Map<string, string>;
      signedLocalProfiles: Map<string, { profile: typeof entityProfile }>;
      directClients: Map<string, { isOpen: () => boolean; canDeliver: () => boolean; retryInitialConnect: () => void; sendGossipAnnounce: () => boolean; sendEntityInputsRaw: () => boolean; close: () => void }>;
    };
    fakeInternals.getDirectPeerEndpoint = () => 'ws://127.0.0.1:9123/ws';
    fakeInternals.signedLocalProfiles.set(entityProfile.entityId.toLowerCase(), { profile: entityProfile });
    fakeInternals.directClientUrls.set(targetId, 'ws://127.0.0.1:9123/ws');
    fakeInternals.directClients.set(targetId, {
      isOpen: () => true,
      canDeliver: () => true,
      retryInitialConnect: () => {},
      sendGossipAnnounce: () => false,
      sendEntityInputsRaw: () => false,
      close: () => {},
    });
    const res = p2p.enqueueEntityInputsDelivery(targetId, {
      sourceRuntimeId: localId,
      sourceRuntimeHeight: 1,
      sourceRuntimeTimestamp: 1000,
      entityInputs: [{
        entityId: `0x${'44'.repeat(32)}`,
        runtimeId: targetId,
        signerId: targetId,
        entityTxs: [{
          type: 'runtimeOutput',
          data: {
            sourceEntityId: entityProfile.entityId,
            targetEntityId: `0x${'44'.repeat(32)}`,
            entityTxs: [{ type: 'jFlush' }],
          } as never,
        }],
      }],
    });
    expect(res.outcome).toBe('deferred');
    expect(res.retryable).toBe(true);
    expect(res.fatal).toBe(false);
    expect(res.code).toBe('P2P_DIRECT_PROFILE_ANNOUNCE_NOT_SENT');
  });
});
