import { expect, test } from 'bun:test';
import {
  MAX_DEBUG_EVENT_BYTES,
  MAX_DEBUG_TIMELINE_BYTES,
  clearDebugTimeline,
  createRelayStore,
  pushDebugEvent,
  registerClient,
  setDebugIncidentState,
  storeVerifiedGossipProfile,
} from '../../../node/network/relay/store';
import { classifyWebSocketSendResult, type WebSocketSendResult } from '../../../node/network/websocket-send-result';
import type { Profile } from '../../../entity/profile';
import {
  buildCryptographicProfileFixture,
  certifySingleSignerProfileFixture,
  deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';

test('websocket send result classifier covers the complete server/client matrix', () => {
  const matrix = [
    { result: false, expected: 'dropped' },
    { result: 0, expected: 'dropped' },
    { result: -1, expected: 'backpressured' },
    { result: true, expected: 'accepted' },
    { result: 1, expected: 'accepted' },
    { result: 4096, expected: 'accepted' },
    { result: undefined, expected: 'accepted' },
  ] as const;

  for (const { result, expected } of matrix) {
    expect(classifyWebSocketSendResult(result)).toBe(expected);
  }
  expect(() => classifyWebSocketSendResult(-2)).toThrow('WEBSOCKET_SEND_RESULT_INVALID');
  expect(() => classifyWebSocketSendResult(Number.NaN)).toThrow('WEBSOCKET_SEND_RESULT_INVALID');
  expect(() => classifyWebSocketSendResult(Number.POSITIVE_INFINITY)).toThrow('WEBSOCKET_SEND_RESULT_INVALID');
  const timer = setTimeout(() => {}, 0);
  try {
    // An async test bridge once returned its timer from send(). Its printed
    // value looked like accepted bytes while its actual type was an object.
    expect(typeof timer).toBe('object');
    expect(Number(timer)).toBeGreaterThan(0);
    expect(() => classifyWebSocketSendResult(timer as unknown as WebSocketSendResult))
      .toThrow('WEBSOCKET_SEND_RESULT_INVALID');
  } finally {
    clearTimeout(timer);
  }
});

test('relay incidents group repeated root errors and reopen after a new occurrence', () => {
  const store = createRelayStore('relay-test');
  const runtimeId = '0x1111111111111111111111111111111111111111';
  const event = {
    event: 'debug_event',
    from: runtimeId,
    details: {
      payload: {
        category: 'system',
        level: 'error',
        message: 'RUNTIME_LOOP_ERROR',
        data: {
          message: 'RUNTIME_FRAME_STORAGE_NOT-COMMITTED:Database is not open',
        },
      },
    },
  };
  pushDebugEvent(store, event);
  pushDebugEvent(store, event);

  expect(store.debugIncidents.size).toBe(1);
  const incident = Array.from(store.debugIncidents.values())[0]!;
  expect(incident).toMatchObject({
    state: 'unread',
    source: 'system',
    code: 'RUNTIME_FRAME_STORAGE_NOT_COMMITTED',
    runtimeId,
    count: 2,
  });

  setDebugIncidentState(store, incident.fingerprint, 'resolved');
  expect(store.debugIncidents.get(incident.fingerprint)?.state).toBe('resolved');
  pushDebugEvent(store, event);
  expect(store.debugIncidents.get(incident.fingerprint)).toMatchObject({
    state: 'unread',
    count: 3,
  });
});

test('debug timeline enforces per-event and aggregate byte limits', () => {
  const store = createRelayStore('relay-test');
  // Peers size these fields and this runs in catch handlers, where a throw
  // exited the process: oversized text is bounded, never thrown.
  pushDebugEvent(store, {
    event: 'debug_event',
    reason: 'x'.repeat(MAX_DEBUG_EVENT_BYTES),
    details: { blob: 'x'.repeat(MAX_DEBUG_EVENT_BYTES) },
  });
  expect(store.debugEvents).toHaveLength(1);
  expect(store.debugEventByteLengths[0]).toBeLessThanOrEqual(MAX_DEBUG_EVENT_BYTES);
  expect(store.debugEvents[0]?.reason).toEndWith(`...[+${MAX_DEBUG_EVENT_BYTES - 8_192} chars]`);
  clearDebugTimeline(store);
  const wide = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`k${index}`, 'z'.repeat(8_000)]));
  pushDebugEvent(store, { event: 'debug_event', details: wide });
  expect(store.debugEvents[0]?.details).toEqual({ droppedBytes: expect.any(Number) });
  clearDebugTimeline(store);

  for (let index = 0; index < 150; index += 1) {
    pushDebugEvent(store, {
      event: 'debug_event',
      reason: `BOUNDED_${index}`,
      details: { blob: 'y'.repeat(60 * 1024) },
    });
  }
  expect(store.debugEventBytes).toBeLessThanOrEqual(MAX_DEBUG_TIMELINE_BYTES);
  expect(store.debugEvents.length).toBeLessThan(150);
  expect(store.debugEvents.length).toBe(store.debugEventByteLengths.length);
  expect(store.debugEvents.at(-1)?.reason).toBe('BOUNDED_149');

  const lastId = store.debugId;
  clearDebugTimeline(store);
  expect(store.debugEvents).toHaveLength(0);
  expect(store.debugEventByteLengths).toHaveLength(0);
  expect(store.debugEventBytes).toBe(0);
  expect(store.debugId).toBe(lastId);
});

test('transient delivery failures do not become unresolved incidents', () => {
  const store = createRelayStore('relay-test');
  pushDebugEvent(store, {
    event: 'delivery',
    status: 'rejected',
    reason: 'ENTITY_INPUT_TARGET_NOT_CONNECTED',
  });
  expect(store.debugIncidents.size).toBe(0);
});

const makeProfile = (
  suffix: string,
  updatedAt = 1,
  options: { isHub?: boolean; runtimeId?: string } = {},
): Profile => {
  const signingSeed = `relay-store-profile:${suffix}`;
  const entityId = deriveSingleSignerFixtureEntityId(signingSeed);
  const profile = buildCryptographicProfileFixture({
    entityId,
    signingSeed,
    name: `Entity ${suffix}`,
    lastUpdated: updatedAt,
    ...options,
  });
  return certifySingleSignerProfileFixture(profile, signingSeed);
};

test('a full list makes room from Runtimes that are not connected, and one Runtime cannot fill it', () => {
  const socket = { readyState: 1, send: () => true };
  const store = createRelayStore('relay-test', { maxGossipProfiles: 3, maxGossipProfilesPerRuntime: 2 });
  const hub = makeProfile('hub', 1, { isHub: true });
  const online = makeProfile('online', 2);
  const oldWallet = makeProfile('old', 3);
  registerClient(store, online.runtimeId, socket);
  for (const profile of [hub, online, oldWallet]) expect(storeVerifiedGossipProfile(store, profile)).toBe(true);

  // The oldest wallet that is not connected leaves. The older hub and the connected wallet stay.
  const newcomer = makeProfile('new', 4);
  registerClient(store, newcomer.runtimeId, socket);
  expect(storeVerifiedGossipProfile(store, newcomer)).toBe(true);
  expect([...store.gossipProfiles.keys()].sort()).toEqual(
    [hub.entityId, online.entityId, newcomer.entityId].sort(),
  );
  // Only the hub that is not connected can make room now.
  const next = makeProfile('next', 5);
  registerClient(store, next.runtimeId, socket);
  expect(storeVerifiedGossipProfile(store, next)).toBe(true);
  expect(store.gossipProfiles.has(hub.entityId)).toBe(false);
  // Every Runtime of the full list is connected.
  expect(storeVerifiedGossipProfile(store, makeProfile('late', 6))).toBe(false);
  expect(store.debugEvents.at(-1)?.reason).toBe('GOSSIP_PROFILE_CAP_EXCEEDED');

  const crowd = createRelayStore('relay-test', { maxGossipProfilesPerRuntime: 2 });
  const { runtimeId } = online;
  const admitted = ['one', 'two', 'three'].map(name =>
    storeVerifiedGossipProfile(crowd, makeProfile(name, 1, { runtimeId })));
  expect(admitted).toEqual([true, true, false]);
  expect(crowd.debugEvents.at(-1)?.reason).toBe('GOSSIP_PROFILE_RUNTIME_LIMIT');
  expect(storeVerifiedGossipProfile(crowd, makeProfile('one', 2, { runtimeId }))).toBe(true);
  expect(storeVerifiedGossipProfile(crowd, makeProfile('other Runtime'))).toBe(true);
});

test('connected Sybil Runtimes holding multiple profiles yield excess slots to a newcomer', () => {
  const socket = { readyState: 1, send: () => true };
  const store = createRelayStore('relay-test', { maxGossipProfiles: 3, maxGossipProfilesPerRuntime: 3 });
  const sybilA = makeProfile('sybil-a-1', 1);
  const sybilA2 = makeProfile('sybil-a-2', 2, { runtimeId: sybilA.runtimeId });
  const solo = makeProfile('solo-1', 3);
  registerClient(store, sybilA.runtimeId, socket);
  registerClient(store, solo.runtimeId, socket);
  for (const p of [sybilA, sybilA2, solo]) expect(storeVerifiedGossipProfile(store, p)).toBe(true);

  const newcomer = makeProfile('newcomer-1', 4);
  registerClient(store, newcomer.runtimeId, socket);
  expect(storeVerifiedGossipProfile(store, newcomer)).toBe(true);
  // Oldest excess profile of sybilA leaves; sybilA retains one route and solo retains its only route.
  expect(store.gossipProfiles.has(sybilA.entityId)).toBe(false);
  expect(store.gossipProfiles.has(sybilA2.entityId)).toBe(true);
  expect(store.gossipProfiles.has(solo.entityId)).toBe(true);
  expect(store.gossipProfiles.has(newcomer.entityId)).toBe(true);
});
